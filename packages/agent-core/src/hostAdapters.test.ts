/**
 * 宿主适配单测（SPEC §3.4 验收③）。
 *
 * 三类断言：
 * 1. **语义对齐**：桌面主进程的 `shell-run.js` 与 core 的 `sandboxPolicy.ts` 对「能不能写/能不能跑」
 *    必须给出同向结论——只读模式既不许写文件也不许执行命令；根外路径两个通道都拒绝；
 *    系统保护路径一律 deny。这两套代码分处两个包，最容易随迭代漂移，所以钉在这里。
 * 2. **宿主时钟/槽位注入**：`ralphLoop` 的 startedAt/endedAt、`agentCoordination` 的并发槽位
 *    都来自宿主注入，验证注入的是"宿主的那一份"而不是模块自己造的状态。
 * 3. **宿主存储注入**：`durableInbox` 换一份存储仍能恢复队列（桌面侧落盘 JSON 文件即走这条）。
 */

import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { createActivationPool, createAgentCoordination, isSpawnError } from "./agentCoordination.js";
import { createDurableInbox, createMemoryInboxStorage } from "./durableInbox.js";
import { createRalphLoop, type RoundReport } from "./ralphLoop.js";
import { classifyWritePath, isProtectedPath, planSandbox } from "./sandboxPolicy.js";

const requireDesktop = createRequire(import.meta.url);

interface ShellRunModule {
  runCommand(params: unknown): Promise<{ ok: boolean; code?: string; error?: string }>;
  MAX_COMMAND_CHARS: number;
}

const shellRun = requireDesktop("../../desktop/shell-run.js") as ShellRunModule;

const REPO = path.join(os.tmpdir(), "heming-host-adapters-repo");
const OUTSIDE = os.tmpdir();

function ensureRepo(): void {
  fs.mkdirSync(path.join(REPO, "src"), { recursive: true });
}

const report = (passed: boolean): RoundReport => ({
  goal: "把 G7 的下沉补齐",
  completed: passed ? ["补宿主适配单测"] : [],
  verification: { passed, details: passed ? "全部通过" : "还差对齐测试" },
  blockers: passed ? [] : ["对齐测试未写"],
  nextStep: passed ? undefined : "写对齐测试",
});

describe("宿主适配：桌面子进程限制 × 沙箱策略（同一个结论）", () => {
  it("只读模式：文件侧 writeRoots 清空，命令侧没有可写根就不许执行", async () => {
    ensureRepo();
    const plan = planSandbox({
      platform: "win32",
      mode: "read-only",
      providers: ["windows-restricted-token"],
      readRoots: [REPO],
      writeRoots: [REPO],
    });
    expect(plan.ok).toBe(true);
    if (plan.ok) expect(plan.plan.writeRoots).toEqual([]);

    // 命令侧同一口径：只剩只读根 → 连工作目录都定不下来，直接拒绝执行。
    const res = await shellRun.runCommand({
      command: "echo hi",
      cwd: REPO,
      roots: [{ name: "repo", path: REPO, mode: "read" }],
    });
    expect(res.ok).toBe(false);
    expect(res.code).toBe("no-write-root");
  });

  it("根外路径：`classifyWritePath` 与 shell 的工作目录校验都拒绝", async () => {
    ensureRepo();
    // 文件侧：可写根之外 → 不是 allow（ask 或 deny 都可以，但绝不能 allow）。
    expect(classifyWritePath(path.join(OUTSIDE, "elsewhere.txt"), [REPO])).not.toBe("allow");

    // 命令侧：工作目录不在任何可写根内 → outside-roots。
    const res = await shellRun.runCommand({
      command: "echo hi",
      cwd: OUTSIDE,
      roots: [{ name: "repo", path: REPO, mode: "write" }],
    });
    expect(res.ok).toBe(false);
    expect(res.code).toBe("outside-roots");
  });

  it("受保护路径：git 钩子与权限文件一律 deny（声明成可写根也不行）", () => {
    ensureRepo();
    const hook = path.join(REPO, ".git", "hooks", "pre-commit");
    const permissions = path.join(REPO, ".heming", "permissions.json");
    expect(isProtectedPath(hook)).toBe(true);
    expect(isProtectedPath(permissions)).toBe(true);
    // 保护优先于根声明：即使在可写根内也拒绝。
    expect(classifyWritePath(hook, [REPO])).toBe("deny");
    expect(classifyWritePath(permissions, [REPO])).toBe("deny");
  });

  it("命令长度上限在两侧同一口径（主进程不信任渲染层校验）", async () => {
    ensureRepo();
    expect(shellRun.MAX_COMMAND_CHARS).toBe(2000);
    const res = await shellRun.runCommand({
      command: "a".repeat(shellRun.MAX_COMMAND_CHARS + 1),
      cwd: REPO,
      roots: [{ name: "repo", path: REPO, mode: "write" }],
    });
    expect(res.ok).toBe(false);
    expect(res.code).toBe("invalid-command");
    expect(res.error).toContain("命令过长");
  });
});

describe("宿主适配：注入的时钟 / 槽位 / 存储才是真状态", () => {
  it("ralphLoop 的时间戳来自宿主时钟，不是模块自己取 now()", async () => {
    let nowCall = 0;
    const stamps: number[] = [];
    const loop = createRalphLoop({
      now: () => {
        const value = 1_000 + nowCall * 500;
        nowCall += 1;
        stamps.push(value);
        return value;
      },
      runRound: ({ previous }) => report(previous !== null),
    });
    const result = await loop.run("把 G7 的下沉补齐");
    expect(result.ok).toBe(true);
    expect(result.reason).toBe("verified");
    expect(result.rounds).toBe(2);
    expect(result.startedAt).toBe(stamps[0]);
    expect(result.endedAt).toBe(stamps[stamps.length - 1]);
  });

  it("agentCoordination 的并发槽位由宿主注入的池子决定（满槽立即失败、不留记录）", () => {
    const coord = createAgentCoordination({ pool: createActivationPool({ slots: 1 }) });
    const root = coord.spawn({ agent: "root" });
    expect(isSpawnError(root)).toBe(false);
    if (isSpawnError(root)) return;
    const child = coord.spawn({ parentId: root.id, agent: "child" });
    expect(isSpawnError(child)).toBe(true);
    expect(coord.snapshot().active).toBe(1);
    expect(coord.snapshot().agents).toHaveLength(1);
  });

  it("durableInbox 换一份宿主存储仍能恢复队列（桌面侧落盘即此路径）", async () => {
    const disk = createMemoryInboxStorage();
    const first = createDurableInbox({ threadId: "t-g7" as never, storage: disk });
    await first.push("steer", "先跑门禁");
    await first.push("followup", "再写交接说明");

    // 宿主把这个字符串写进文件；重启后原样读回。
    const reopened = createDurableInbox({
      threadId: "t-g7" as never,
      storage: createMemoryInboxStorage(disk.text()),
    });
    expect((await reopened.pending()).map((item) => item.text)).toEqual(["先跑门禁", "再写交接说明"]);
    expect(await reopened.take("steer")).toMatchObject({ text: "先跑门禁" });
  });
});
