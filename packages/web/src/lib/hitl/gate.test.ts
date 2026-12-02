import { describe, it, expect, beforeEach, vi } from "vitest";
import { createHitlGate, toHitlBatch } from "./gate.js";
import { createGuardian } from "./guardian.js";
import { HitlPolicyStore, type HitlPolicy } from "./policy.js";
import type { HitlBatch, HitlCall, HitlMode, HitlVerdict, RiskLevel } from "./types.js";
import { parseWorkspaceRules, type WorkspaceRulesLoad } from "./workspaceRules.js";

/** 用配置对象构造一份「解析成功的加载结果」，模拟默认加载器读到的文件。 */
function rulesLoad(config: unknown, trusted = true): WorkspaceRulesLoad {
  const parsed = parseWorkspaceRules(JSON.stringify(config));
  if (!parsed.ok) throw new Error(parsed.error);
  return {
    ok: true,
    config: parsed.config,
    invalid: parsed.invalid,
    source: "<test>",
    trusted,
    allowActive: trusted,
  };
}

/** 内存存储：每个测试一份，互不干扰。 */
class FakeStorage {
  private readonly map = new Map<string, string>();
  getItem(k: string): string | null {
    return this.map.get(k) ?? null;
  }
  setItem(k: string, v: string): void {
    this.map.set(k, v);
  }
  removeItem(k: string): void {
    this.map.delete(k);
  }
}

function makeCall(id: string, name: string, risk: HitlCall["risk"] = "write"): HitlCall {
  return {
    id,
    name,
    argsJson: "{}",
    displayName: name,
    risk,
    summary: "",
    source: "mcp",
  };
}

const readCall = makeCall("r1", "srv__get_file", "read");
const writeCall = makeCall("w1", "fs__write_file");
const dangerCall = makeCall("d1", "fs__delete_file", "danger");

function batchOf(calls: HitlCall[], streamId = "s1") {
  return {
    streamId,
    conversationId: "c1",
    agentId: "a1",
    agentName: "架构师",
    calls,
  };
}

describe("HITL 闸门", () => {
  let storage: FakeStorage;
  let policy: HitlPolicyStore;
  beforeEach(() => {
    storage = new FakeStorage();
    policy = new HitlPolicyStore(storage);
  });

  it("guarded 档下 [read, write] 一批：只读自动放行，只有写操作问用户", async () => {
    const ask = vi.fn(async (_b: HitlBatch): Promise<HitlVerdict[]> => [
      { callId: "w1", decision: "allow" },
    ]);
    const gate = createHitlGate({ policy, ask });

    const outcomes = await gate.review(batchOf([readCall, writeCall]));

    expect(ask).toHaveBeenCalledTimes(1);
    const asked = ask.mock.calls[0][0] as HitlBatch;
    expect(asked.calls.map((c) => c.id)).toEqual(["w1"]);
    expect((asked.auto ?? []).map((c) => c.id)).toEqual(["r1"]);
    // 返回 2 个 outcome，顺序与输入一致
    expect(outcomes).toHaveLength(2);
    expect(outcomes[0].kind).toBe("allow");
    expect(outcomes[1].kind).toBe("allow");
  });

  it("用户拒绝 → 该项 deny，且理由透传", async () => {
    const ask = vi.fn(async (): Promise<HitlVerdict[]> => [
      { callId: "w1", decision: "deny", reason: "不放心" },
    ]);
    const gate = createHitlGate({ policy, ask });

    const outcomes = await gate.review(batchOf([writeCall]));

    expect(outcomes[0].kind).toBe("deny");
    expect(outcomes[0].kind === "deny" && outcomes[0].reason).toBe("不放心");
  });

  it("ask 抛错 → 全部按拒绝处理（闸门故障不得让危险操作静默执行）", async () => {
    const ask = vi.fn(async () => {
      throw new Error("UI 崩了");
    });
    const gate = createHitlGate({ policy, ask });

    const outcomes = await gate.review(batchOf([writeCall]));

    // ★ 「不得让整轮对话失败」= 模型总能收到一条 tool 消息，
    //   **不是「工具总能执行」**——工具不执行时模型照样收到「未执行」的消息。
    //
    // 兜底方向的选择比索引正确性更关键：兜底是 deny 时出错只会「误拒」
    //（用户立刻发现并报告）；兜底是 allow 时出错就是「误放行」，
    // **静默且不可见**。而 UI 恰恰是在这种「坏了」的时刻最不该让危险操作裸奔。
    expect(outcomes[0].kind).toBe("deny");
  });

  it("ask 返回的条数与待确认项不匹配 → 缺失项补齐为 deny（绝不执行未确认项）", async () => {
    const ask = vi.fn(async (): Promise<HitlVerdict[]> => []);
    const gate = createHitlGate({ policy, ask });

    const outcomes = await gate.review(batchOf([writeCall]));

    expect(outcomes[0].kind).toBe("deny");
    expect(outcomes[0].kind === "deny" && outcomes[0].reason).toBe("未收到确认结果");
  });

  it("ask 返回未知 callId → 视为未确认，补 deny", async () => {
    const ask = vi.fn(async (): Promise<HitlVerdict[]> => [
      { callId: "不存在的 id", decision: "allow" },
    ]);
    const gate = createHitlGate({ policy, ask });

    const outcomes = await gate.review(batchOf([writeCall]));

    expect(outcomes[0].kind).toBe("deny");
  });

  it("同一指纹被拒后再次调用：不再弹窗，直接 deny", async () => {
    const ask = vi.fn(async (): Promise<HitlVerdict[]> => [
      { callId: "w1", decision: "deny", reason: "不放心" },
    ]);
    const gate = createHitlGate({ policy, ask });

    const first = await gate.review(batchOf([writeCall]));
    const second = await gate.review(batchOf([writeCall]));

    expect(first[0].kind).toBe("deny");
    expect(second[0].kind).toBe("deny");
    expect(second[0].kind === "deny" && second[0].reason).toBe("本轮已拒绝过相同调用");
    expect(ask).toHaveBeenCalledTimes(1); // 第二次没再问
  });

  it("换一轮（streamId 变了）→ 去重表清空，同一调用会重新问", async () => {
    const ask = vi.fn(async (): Promise<HitlVerdict[]> => [
      { callId: "w1", decision: "deny" },
    ]);
    const gate = createHitlGate({ policy, ask });

    await gate.review(batchOf([writeCall], "s1"));
    await gate.review(batchOf([writeCall], "s2"));

    expect(ask).toHaveBeenCalledTimes(2);
  });

  it("allow-session → 记下会话授权，同一工具下次免问（trusted 档）", async () => {
    policy.set({ mode: "trusted", floor: "read", scope: "global" });
    const ask = vi.fn(async (): Promise<HitlVerdict[]> => [
      { callId: "w1", decision: "allow-session" },
    ]);
    const gate = createHitlGate({ policy, ask });

    const first = await gate.review(batchOf([writeCall]));
    expect(first[0].kind).toBe("allow");
    expect(policy.granted("a1", "fs__write_file", "global")).toBe(true);

    // 第二次同样的调用：策略层直接放行，不再问用户
    const second = await gate.review(batchOf([writeCall]));
    expect(second[0].kind).toBe("allow");
    expect(ask).toHaveBeenCalledTimes(1);
  });

  it("严格档：只读项也要问（auto 放行的与待确认的不混在一起）", async () => {
    policy.set({ mode: "strict", floor: "read", scope: "global" });
    const ask = vi.fn(async (_b: HitlBatch): Promise<HitlVerdict[]> => [
      { callId: "r1", decision: "allow" },
      { callId: "w1", decision: "allow" },
    ]);
    const gate = createHitlGate({ policy, ask });

    await gate.review(batchOf([readCall, writeCall]));

    const asked = ask.mock.calls[0][0] as HitlBatch;
    expect(asked.calls.map((c) => c.id)).toEqual(["r1", "w1"]);
    expect(asked.auto ?? []).toEqual([]);
  });

  it("没有待确认项时根本不问 UI", async () => {
    const ask = vi.fn(async (): Promise<HitlVerdict[]> => []);
    const gate = createHitlGate({ policy, ask });

    const outcomes = await gate.review(batchOf([readCall]));

    expect(ask).not.toHaveBeenCalled();
    expect(outcomes[0].kind).toBe("allow");
  });

  it("任何策略组合下危险操作都进确认队列（不被免问）", async () => {
    // ★ 这是「没有全部放行档」这条红线在**闸门层**的护栏。
    // 免问下限最高只能取到 write（danger 严格高于 write），
    // 所以哪怕用户把下限调到最宽、哪怕档位是 trusted，危险操作也必须弹窗。
    //
    // ★ 矩阵里**故意带上 "danger"**：它已经不是合法的下限值，
    // 但把它喂进去正是这条护栏的用处——
    // 如果有人把 `danger` 重新加回 `FLOORS`，`policy.set` 就会原样存下它，
    // 判定式「风险不高于下限 ⇒ 免问」随即对 danger 恒真 ⇒ 危险操作被静默放行，
    // 这条用例会当场失败。
    const modes: HitlMode[] = ["strict", "guarded", "trusted"];
    const floors: RiskLevel[] = ["read", "write", "danger"];

    for (const mode of modes) {
      for (const floor of floors) {
        policy.set({ mode, floor, scope: "global" });
        // mock 带上 batch 参数（与 `ask` 的签名一致），
        // 这样 `mock.calls[0][0]` 的类型才是 `HitlBatch` 而不是 `undefined`。
        const ask = vi.fn(async (_b: HitlBatch): Promise<HitlVerdict[]> => [
          { callId: "d1", decision: "allow" },
        ]);
        const gate = createHitlGate({ policy, ask });

        await gate.review(batchOf([dangerCall]));

        expect(ask, `${mode} + floor=${floor} 应当问用户`).toHaveBeenCalledTimes(1);
        const asked = ask.mock.calls[0][0] as HitlBatch;
        expect(asked.calls.map((c) => c.id)).toEqual(["d1"]);
        // 危险项绝不能出现在「已自动放行」里
        expect(asked.auto ?? []).toEqual([]);
      }
    }
  });
});

describe("HITL 闸门：记住的规则", () => {
  let policy: HitlPolicyStore;
  const callAt = (id: string, name: string, path: string, risk: HitlCall["risk"] = "write"): HitlCall => ({
    ...makeCall(id, name, risk),
    argsJson: JSON.stringify({ path }),
  });

  beforeEach(() => {
    policy = new HitlPolicyStore(new FakeStorage());
  });

  it("命中允许规则：不弹窗，直接放行", async () => {
    const call = callAt("w1", "fs__write_file", "notes/a.md");
    policy.rememberRule(call.name, "notes/a.md", "allow");
    const ask = vi.fn(async (): Promise<HitlVerdict[]> => []);
    const gate = createHitlGate({ policy, ask });

    const outcomes = await gate.review(batchOf([call]));

    expect(ask).not.toHaveBeenCalled();
    expect(outcomes[0].kind).toBe("allow");
  });

  it("命中拒绝规则：不弹窗，直接拒绝且 cause=rule", async () => {
    const call = callAt("w1", "fs__write_file", "notes/a.md");
    policy.rememberRule(call.name, "notes/a.md", "deny");
    const ask = vi.fn(async (): Promise<HitlVerdict[]> => []);
    const gate = createHitlGate({ policy, ask });

    const outcomes = await gate.review(batchOf([call]));

    expect(ask).not.toHaveBeenCalled();
    expect(outcomes[0].kind).toBe("deny");
    expect(outcomes[0].kind === "deny" && outcomes[0].cause).toBe("rule");
  });

  it("裁决带 remember：允许/拒绝都落成规则，下次同资源不再问", async () => {
    const allowCall = callAt("w1", "fs__write_file", "notes/a.md");
    const denyCall = callAt("w2", "fs__write_file", "notes/b.md");
    const ask = vi.fn(async (): Promise<HitlVerdict[]> => [
      { callId: "w1", decision: "allow", remember: true },
      { callId: "w2", decision: "deny", reason: "别动这个", remember: true },
    ]);
    const gate = createHitlGate({ policy, ask });

    await gate.review(batchOf([allowCall, denyCall], "s1"));
    expect(policy.ruleFor(allowCall, "a1")).toBe("allow");
    expect(policy.ruleFor(denyCall, "a1")).toBe("deny");

    const again = await gate.review(batchOf([allowCall, denyCall], "s2"));
    expect(again.map((o) => o.kind)).toEqual(["allow", "deny"]);
    expect(ask).toHaveBeenCalledTimes(1);
  });

  it("记住的规则只作用于当前智能体：换个智能体仍会问", async () => {
    const call = callAt("w1", "fs__write_file", "notes/a.md");
    const ask = vi.fn(async (): Promise<HitlVerdict[]> => [
      { callId: "w1", decision: "allow", remember: true },
    ]);
    const gate = createHitlGate({ policy, ask });

    await gate.review(batchOf([call], "s1"));
    const rule = policy.rules()[0];
    expect(rule).toMatchObject({ agentId: "a1", agentName: "架构师" });
    expect(policy.ruleFor(call, "a1")).toBe("allow");
    expect(policy.ruleFor(call, "a2")).toBeNull();

    // 另一个智能体（a2）不受这条规则影响，仍要弹窗
    const otherBatch = { ...batchOf([call], "s2"), agentId: "a2", agentName: "写手" };
    await gate.review(otherBatch);
    expect(ask).toHaveBeenCalledTimes(2);
  });

  it("危险操作即使勾了记住允许，也不落规则（下次仍问）", async () => {
    const danger = callAt("d1", "fs__delete_file", "C:/data/a.txt", "danger");
    const ask = vi.fn(async (): Promise<HitlVerdict[]> => [
      { callId: "d1", decision: "allow", remember: true },
    ]);
    const gate = createHitlGate({ policy, ask });

    const first = await gate.review(batchOf([danger], "s1"));
    expect(first[0].kind).toBe("allow");
    expect(policy.rules()).toEqual([]);

    await gate.review(batchOf([danger], "s2"));
    expect(ask).toHaveBeenCalledTimes(2);
  });

  it("闸门异常补的 deny 标记 cause=gate（不能被说成用户拒绝）", async () => {
    const ask = vi.fn(async () => {
      throw new Error("UI 崩了");
    });
    const gate = createHitlGate({ policy, ask });

    const outcomes = await gate.review(batchOf([writeCall]));
    expect(outcomes[0].kind).toBe("deny");
    expect(outcomes[0].kind === "deny" && outcomes[0].cause).toBe("gate");
  });
});

describe("HITL 闸门：工作区权限规则", () => {
  let policy: HitlPolicyStore;
  const callAt = (
    id: string,
    name: string,
    path: string,
    risk: HitlCall["risk"] = "write",
  ): HitlCall => ({
    ...makeCall(id, name, risk),
    argsJson: JSON.stringify({ path }),
  });
  /** run_command 的调用：命令在参数里，路径规则对它无意义。 */
  const commandCall = (id: string, command: string): HitlCall => ({
    ...makeCall(id, "run_command", "danger"),
    argsJson: JSON.stringify({ command }),
  });

  beforeEach(() => {
    policy = new HitlPolicyStore(new FakeStorage());
  });

  it("工作区 deny 压过「记住的允许」", async () => {
    // 用非文件编辑工具名：文件写工具的「记住允许」必须是按目录前缀的，
    // 这里的重点是**优先级**，不是规则形状。
    const call = callAt("w1", "fs__write_file", "src/a.ts");
    policy.rememberRule("fs__write_file", "src/a.ts", "allow");
    // 先确认记忆规则本来会放行——否则这条用例证明不了「压过」。
    expect(policy.ruleFor(call, "a1")).toBe("allow");

    const ask = vi.fn(async (): Promise<HitlVerdict[]> => []);
    const gate = createHitlGate({
      policy,
      ask,
      workspaceRules: async () =>
        rulesLoad({ deny: [{ tool: "fs__write_file", path: "src/**" }] }),
    });

    const outcomes = await gate.review(batchOf([call]));

    expect(ask).not.toHaveBeenCalled();
    expect(outcomes[0].kind).toBe("deny");
    expect(outcomes[0].kind === "deny" && outcomes[0].cause).toBe("rule");
    expect(outcomes[0].kind === "deny" && outcomes[0].reason).toContain("工作区权限规则拒绝");
  });

  it("工作区 ask 规则下，被拒过的同一调用不再重复弹窗（d.412 回归）", async () => {
    const call = callAt("w1", "fs__write_file", "src/a.ts", "write");
    const ask = vi.fn(async (_b: HitlBatch): Promise<HitlVerdict[]> => [
      { callId: "w1", decision: "deny", reason: "不放心" },
    ]);
    const gate = createHitlGate({
      policy,
      ask,
      workspaceRules: async () => rulesLoad({ ask: [{ tool: "fs__write_file" }] }),
    });

    const first = await gate.review(batchOf([call]));
    const second = await gate.review(batchOf([call]));

    expect(first[0].kind).toBe("deny");
    expect(second[0].kind).toBe("deny");
    expect(second[0].kind === "deny" && second[0].reason).toBe("本轮已拒绝过相同调用");
    expect(ask).toHaveBeenCalledTimes(1); // 第二次没再问
  });

  it("工作区 ask 强制询问：策略层本来免问的只读调用也进待确认队列", async () => {
    const read = callAt("r1", "file_read", "src/a.ts", "read");
    const ask = vi.fn(async (_b: HitlBatch): Promise<HitlVerdict[]> => [
      { callId: "r1", decision: "allow" },
    ]);
    const gate = createHitlGate({
      policy,
      ask,
      workspaceRules: async () => rulesLoad({ ask: [{ tool: "file_read", path: "src/**" }] }),
    });

    const outcomes = await gate.review(batchOf([read]));

    expect(ask).toHaveBeenCalledTimes(1);
    const asked = ask.mock.calls[0][0] as HitlBatch;
    expect(asked.calls.map((c) => c.id)).toEqual(["r1"]);
    expect(asked.auto ?? []).toEqual([]);
    expect(outcomes[0].kind).toBe("allow");
  });

  it("工作区 ask 压过 trusted 档的会话授权", async () => {
    policy.set({ mode: "trusted", floor: "write", scope: "global" });
    policy.grant("a1", "fs__write_file", "global");
    const call = makeCall("w1", "fs__write_file");
    const ask = vi.fn(async (_b: HitlBatch): Promise<HitlVerdict[]> => [
      { callId: "w1", decision: "allow" },
    ]);
    const gate = createHitlGate({
      policy,
      ask,
      workspaceRules: async () => rulesLoad({ ask: [{ tool: "fs__write_file" }] }),
    });

    await gate.review(batchOf([call]));

    expect(ask).toHaveBeenCalledTimes(1);
  });

  it("工作区 allow 让 read / write 免问（strict 档也直接放行）", async () => {
    policy.set({ mode: "strict", floor: "read", scope: "global" });
    const read = callAt("r1", "file_read", "src/a.ts", "read");
    const write = callAt("w1", "file_write", "src/a.ts");
    const ask = vi.fn(async (): Promise<HitlVerdict[]> => []);
    const gate = createHitlGate({
      policy,
      ask,
      workspaceRules: async () =>
        rulesLoad({
          allow: [
            { tool: "file_read", path: "src/**" },
            { tool: "file_write", path: "src/**" },
          ],
        }),
    });

    const outcomes = await gate.review(batchOf([read, write]));

    expect(ask).not.toHaveBeenCalled();
    expect(outcomes.map((o) => o.kind)).toEqual(["allow", "allow"]);
  });

  it("未信任工作区：allow 不自动放行，回落为人工确认", async () => {
    const write = callAt("w1", "file_write", "src/a.ts");
    const ask = vi.fn(async (_b: HitlBatch): Promise<HitlVerdict[]> => [
      { callId: "w1", decision: "allow" },
    ]);
    const gate = createHitlGate({
      policy,
      ask,
      workspaceRules: async () =>
        rulesLoad({ allow: [{ tool: "file_write", path: "src/**" }] }, false),
    });

    const outcomes = await gate.review(batchOf([write]));

    expect(ask).toHaveBeenCalledTimes(1);
    const asked = ask.mock.calls[0][0] as HitlBatch;
    expect(asked.calls.map((c) => c.id)).toEqual(["w1"]);
    expect(asked.auto ?? []).toEqual([]);
    // 用户当场允许后才执行
    expect(outcomes[0].kind).toBe("allow");
  });

  it("信任后同一条 allow 规则才生效", async () => {
    const write = callAt("w1", "file_write", "src/a.ts");
    const ask = vi.fn(async (): Promise<HitlVerdict[]> => []);
    const gate = createHitlGate({
      policy,
      ask,
      workspaceRules: async () =>
        rulesLoad({ allow: [{ tool: "file_write", path: "src/**" }] }, true),
    });

    const outcomes = await gate.review(batchOf([write]));

    expect(ask).not.toHaveBeenCalled();
    expect(outcomes[0].kind).toBe("allow");
  });

  it("deny 在未信任与已信任两种状态下都生效", async () => {
    for (const trusted of [false, true]) {
      policy = new HitlPolicyStore(new FakeStorage());
      const call = callAt("w1", "file_write", "src/a.ts");
      const ask = vi.fn(async (): Promise<HitlVerdict[]> => []);
      const gate = createHitlGate({
        policy,
        ask,
        workspaceRules: async () =>
          rulesLoad({ deny: [{ tool: "file_write", path: "src/**" }] }, trusted),
      });

      const outcomes = await gate.review(batchOf([call]));

      expect(ask, `trusted=${trusted}`).not.toHaveBeenCalled();
      expect(outcomes[0].kind, `trusted=${trusted}`).toBe("deny");
    }
  });

  it("danger 的 allow 没有 allowDanger 仍进待确认；写了才放行", async () => {
    const call = commandCall("d1", "pnpm test");
    const ask = vi.fn(async (_b: HitlBatch): Promise<HitlVerdict[]> => [
      { callId: "d1", decision: "allow" },
    ]);

    const plain = createHitlGate({
      policy,
      ask,
      workspaceRules: async () =>
        rulesLoad({ allow: [{ tool: "run_command", command: "pnpm *" }] }),
    });
    const first = await plain.review(batchOf([call]));

    expect(ask).toHaveBeenCalledTimes(1);
    expect(first[0].kind).toBe("allow");

    const explicit = createHitlGate({
      policy,
      ask,
      workspaceRules: async () =>
        rulesLoad({
          allow: [{ tool: "run_command", command: "pnpm *", allowDanger: true }],
        }),
    });
    const second = await explicit.review(batchOf([call]));

    // 显式放行后不再问用户（ask 仍是 1 次：只有上一轮问过）
    expect(ask).toHaveBeenCalledTimes(1);
    expect(second[0].kind).toBe("allow");
  });

  it("加载器抛错 → 整批按拒绝处理（fail-closed，不是退回「没有规则」）", async () => {
    const ask = vi.fn(async (): Promise<HitlVerdict[]> => []);
    const gate = createHitlGate({
      policy,
      ask,
      workspaceRules: async () => {
        throw new Error("桥断了");
      },
    });

    const outcomes = await gate.review(batchOf([readCall, writeCall]));

    expect(ask).not.toHaveBeenCalled();
    for (const outcome of outcomes) {
      expect(outcome.kind).toBe("deny");
      expect(outcome.kind === "deny" && outcome.cause).toBe("rule");
      expect(outcome.kind === "deny" && outcome.reason).toContain("权限规则配置有误，已全部拒绝");
      expect(outcome.kind === "deny" && outcome.reason).toContain("桥断了");
    }
  });

  it("有规则文件但解析失败 → 整批拒绝", async () => {
    const gate = createHitlGate({
      policy,
      ask: vi.fn(async (): Promise<HitlVerdict[]> => []),
      workspaceRules: async () => ({
        ok: false,
        error: "JSON 解析失败：Unexpected token",
        source: "D:/项目/.heming/permissions.json",
      }),
    });

    const outcomes = await gate.review(batchOf([readCall, writeCall]));

    expect(outcomes.map((o) => o.kind)).toEqual(["deny", "deny"]);
    for (const outcome of outcomes) {
      expect(outcome.kind === "deny" && outcome.reason).toContain("权限规则配置有误，已全部拒绝");
    }
  });

  it("denyAll 紧急开关 → 整批拒绝，且不问用户", async () => {
    const ask = vi.fn(async (): Promise<HitlVerdict[]> => []);
    const gate = createHitlGate({
      policy,
      ask,
      workspaceRules: async () => rulesLoad({ denyAll: true }),
    });

    const outcomes = await gate.review(batchOf([readCall, writeCall]));

    expect(ask).not.toHaveBeenCalled();
    expect(outcomes.map((o) => o.kind)).toEqual(["deny", "deny"]);
    for (const outcome of outcomes) {
      expect(outcome.kind === "deny" && outcome.reason).toContain("denyAll");
    }
  });
});

describe("toHitlBatch", () => {
  it("把模型的 tool_call 转成分类好的批次", () => {
    const batch = toHitlBatch(
      // 用非 MCP 名字：MCP 工具（服务__工具）一律先按 write 收口，
      // 这条用例考的是「转换结果」而不是风险策略（策略见 classify.test.ts）。
      [{ id: "call_1", function: { name: "get_file", arguments: '{"path":"a.md"}' } }],
      { agentId: "a1", agentName: "架构师", streamId: "s1", conversationId: "c1" },
    );
    expect(batch.calls[0].id).toBe("call_1");
    expect(batch.calls[0].risk).toBe("read");
    expect(batch.calls[0].summary).toBe("a.md");
    expect(batch.streamId).toBe("s1");
  });

  it("桥给的 meta 覆盖名字启发", () => {
    const batch = toHitlBatch(
      [{ id: "call_1", function: { name: "fs__delete_file", arguments: "{}" } }],
      { agentId: "a1", agentName: "架构师", streamId: "s1", conversationId: "c1" },
      () => ({ risk: "read", displayName: "自定义动作" }),
    );
    expect(batch.calls[0].risk).toBe("read");
    expect(batch.calls[0].displayName).toBe("自定义动作");
  });
});

describe("「完全」档的全放行开关（d.242）", () => {
  it("dangerAuto 返回 true 时，连 danger 调用也免问", async () => {
    const storage = new FakeStorage();
    const policy = new HitlPolicyStore(storage);
    const ask = vi.fn(async (): Promise<HitlVerdict[]> => []);
    const gate = createHitlGate({ policy, ask, dangerAuto: () => true });

    const outcomes = await gate.review(batchOf([dangerCall]));

    expect(ask).not.toHaveBeenCalled();
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0].kind).toBe("allow");
  });

  it("开关关闭（或未注入）时 danger 仍然问人——这是安全默认值", async () => {
    const storage = new FakeStorage();
    const policy = new HitlPolicyStore(storage);
    const ask = vi.fn(async (): Promise<HitlVerdict[]> => [{ callId: "d1", decision: "deny" }]);
    const gate = createHitlGate({ policy, ask, dangerAuto: () => false });

    const outcomes = await gate.review(batchOf([dangerCall]));

    expect(ask).toHaveBeenCalledTimes(1);
    expect(outcomes[0].kind).toBe("deny");
  });

  it("复合命令 ExecPolicy：工作区 allow 的 echo ok* 挡不住 && rm -rf /", async () => {
    const storage = new FakeStorage();
    const policy = new HitlPolicyStore(storage);
    const ask = vi.fn(async (): Promise<HitlVerdict[]> => []);
    const gate = createHitlGate({
      policy,
      ask,
      dangerAuto: () => true,
      workspaceRules: async () =>
        rulesLoad({ allow: [{ tool: "run_command", command: "echo ok*", allowDanger: true }] }),
    });
    const command = makeCall("cmd1", "run_command", "danger");
    command.argsJson = JSON.stringify({ command: "echo ok && rm -rf /" });

    const outcomes = await gate.review(batchOf([command]));

    expect(ask).not.toHaveBeenCalled();
    expect(outcomes[0].kind).toBe("deny");
    expect(outcomes[0].kind === "deny" && outcomes[0].reason).toContain("复合命令安全策略拒绝");
  });

  it("复合命令 ExecPolicy：解释器逃逸即便全放行也必须问", async () => {
    const storage = new FakeStorage();
    const policy = new HitlPolicyStore(storage);
    const ask = vi.fn(async (b: HitlBatch): Promise<HitlVerdict[]> =>
      b.calls.map((c) => ({ callId: c.id, decision: "allow" })),
    );
    const gate = createHitlGate({
      policy,
      ask,
      dangerAuto: () => true,
      workspaceRules: async () =>
        rulesLoad({ allow: [{ tool: "run_command", command: "*", allowDanger: true }] }),
    });
    const command = makeCall("cmd2", "run_command", "danger");
    command.argsJson = JSON.stringify({ command: "echo ok && bash -c 'whoami'" });

    const outcomes = await gate.review(batchOf([command]));

    expect((ask.mock.calls[0][0] as HitlBatch).calls.map((c) => c.id)).toEqual(["cmd2"]);
    expect(outcomes[0].kind).toBe("allow");
  });

  it("工作区 deny 规则仍然优先：全放行也挡不住仓库明写不许做的事", async () => {
    const storage = new FakeStorage();
    const policy = new HitlPolicyStore(storage);
    const ask = vi.fn(async (): Promise<HitlVerdict[]> => []);
    const gate = createHitlGate({
      policy,
      ask,
      dangerAuto: () => true,
      workspaceRules: async () => rulesLoad({ deny: [{ tool: "fs__delete_file" }] }),
    });

    const outcomes = await gate.review(batchOf([dangerCall]));

    expect(ask).not.toHaveBeenCalled();
    expect(outcomes[0].kind).toBe("deny");
  });
});

describe("HITL 闸门：Guardian 只读预检（规格 §3.3）", () => {
  let storage: FakeStorage;
  let policy: HitlPolicyStore;
  beforeEach(() => {
    storage = new FakeStorage();
    policy = new HitlPolicyStore(storage);
  });

  it("常规 ask 经 Guardian 显式 allow 后一次性放行：不弹窗、不落盘", async () => {
    const review = vi.fn(async () => ({ verdict: "allow" as const, reason: "只读摘要" }));
    const guardian = createGuardian({ review });
    const ask = vi.fn(async (): Promise<HitlVerdict[]> => []);
    const gate = createHitlGate({ policy, ask, guardian });
    const call = { ...makeCall("w1", "fs__write_file"), summary: "写入 src/a.ts" };

    const outcomes = await gate.review(batchOf([call]));

    expect(outcomes[0].kind).toBe("allow");
    expect(ask).not.toHaveBeenCalled();
    expect(review).toHaveBeenCalledWith({ tool: "fs__write_file", summary: "写入 src/a.ts", risk: "write" });
    // 换一个没有 Guardian 的闸门仍要问人（此处 ask 返回空 → deny）
    // → 证明刚才的自动放行没有落盘成永久允许规则。
    const plain = createHitlGate({ policy, ask });
    expect((await plain.review(batchOf([call])))[0].kind).toBe("deny");
  });

  it("Guardian 未配置 / ask / 抛错：一律退回人工确认", async () => {
    for (const guardian of [
      createGuardian(),
      createGuardian({ review: async () => ({ verdict: "ask" as const, reason: "看不准" }) }),
      createGuardian({ review: async () => { throw new Error("模型离线"); } }),
    ]) {
      const ask = vi.fn(async (b: HitlBatch): Promise<HitlVerdict[]> =>
        b.calls.map((c) => ({ callId: c.id, decision: "allow" as const })),
      );
      const gate = createHitlGate({ policy, ask, guardian });
      const outcomes = await gate.review(batchOf([makeCall("w2", "fs__write_file")]));
      expect(ask).toHaveBeenCalledTimes(1);
      expect(outcomes[0].kind).toBe("allow");
    }
  });

  it("用户拒绝计入 Guardian 熔断；熔断后即使模型说 allow 也只问人", async () => {
    let confident = false;
    const review = vi.fn(async () =>
      confident
        ? ({ verdict: "allow" as const, reason: "看起来安全" })
        : ({ verdict: "ask" as const, reason: "先看人工" }),
    );
    const guardian = createGuardian({ review, tooManyDenials: 1 });
    const ask = vi.fn(async (b: HitlBatch): Promise<HitlVerdict[]> =>
      b.calls.map((c) => ({ callId: c.id, decision: "deny" as const })),
    );
    const gate = createHitlGate({ policy, ask, guardian });

    expect((await gate.review(batchOf([makeCall("w3", "fs__write_file")])))[0].kind).toBe("deny");
    expect(guardian.tripped).toBe(true);
    expect(review).toHaveBeenCalledTimes(1);
    confident = true;

    ask.mockImplementation(async (b: HitlBatch): Promise<HitlVerdict[]> =>
      b.calls.map((c) => ({ callId: c.id, decision: "allow" as const })),
    );
    // 换流避开同指纹去重，专门验证「熔断后只问人、不再交给模型」。
    expect((await gate.review(batchOf([makeCall("w4", "fs__write_file")], "s2")))[0].kind).toBe("allow");
    expect(ask).toHaveBeenCalledTimes(2);
    expect(review).toHaveBeenCalledTimes(1); // 熔断后不再调用模型
  });

  it("硬人工规则不被 Guardian 绕过：workspaceRules ask / deny、execPolicy ask、strict 档", async () => {
    const guardian = createGuardian({ review: async () => ({ verdict: "allow" as const, reason: "无风险" }) });
    const ask = vi.fn(async (b: HitlBatch): Promise<HitlVerdict[]> =>
      b.calls.map((c) => ({ callId: c.id, decision: "allow" as const })),
    );
    const call = makeCall("w1", "fs__write_file");

    const askGate = createHitlGate({
      policy,
      ask,
      guardian,
      workspaceRules: async () => rulesLoad({ ask: [{ tool: "fs__write_file" }] }),
    });
    expect((await askGate.review(batchOf([call])))[0].kind).toBe("allow");
    expect(ask).toHaveBeenCalledTimes(1); // Guardian 没有替它做主

    const denyGate = createHitlGate({
      policy,
      ask,
      guardian,
      workspaceRules: async () => rulesLoad({ deny: [{ tool: "fs__write_file" }] }),
    });
    expect((await denyGate.review(batchOf([call])))[0].kind).toBe("deny");
    expect(ask).toHaveBeenCalledTimes(1); // deny 根本不进人工，也不碰 Guardian

    policy.set({ mode: "strict", floor: "write", scope: "global" });
    const strictGate = createHitlGate({ policy, ask, guardian });
    expect((await strictGate.review(batchOf([makeCall("r9", "file_read", "read")])))[0].kind).toBe("allow");
    expect(ask).toHaveBeenCalledTimes(2);

    policy.set({ mode: "guarded", floor: "write", scope: "global" });
    const cmd = makeCall("cmd1", "run_command", "danger");
    cmd.argsJson = JSON.stringify({ command: "echo ok && bash -c 'whoami'" });
    const execGate = createHitlGate({ policy, ask, guardian });
    expect((await execGate.review(batchOf([cmd])))[0].kind).toBe("allow");
    expect(ask).toHaveBeenCalledTimes(3);
  });

  it("未信任工作区的 allow 回落 ask：Guardian 不得替仓库规则放行", async () => {
    const guardian = createGuardian({ review: async () => ({ verdict: "allow" as const, reason: "无风险" }) });
    const ask = vi.fn(async (b: HitlBatch): Promise<HitlVerdict[]> =>
      b.calls.map((c) => ({ callId: c.id, decision: "allow" as const })),
    );
    const gate = createHitlGate({
      policy,
      ask,
      guardian,
      workspaceRules: async () => rulesLoad({ allow: [{ tool: "fs__write_file" }] }, false),
    });

    expect((await gate.review(batchOf([makeCall("w1", "fs__write_file")])))[0].kind).toBe("allow");
    expect(ask).toHaveBeenCalledTimes(1);
  });
});
