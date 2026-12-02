import { describe, expect, it } from "vitest";
import {
  buildRegeneratePlanMap,
  describeRegenerateConfirm,
  planRegenerate,
  type RegenerateMessage,
} from "./regenerate.js";

function user(id: string, text: string, file?: { id: string; name: string }): RegenerateMessage {
  return { id, senderType: "user", payload: file ? { text, file } : { text } };
}

function agent(id: string, text: string): RegenerateMessage {
  return { id, senderType: "agent", payload: { text } };
}

describe("planRegenerate", () => {
  it("最后一轮：删掉提问与回答，重发那句提问", () => {
    const messages = [user("m1", "把登录改成扫码"), agent("m2", "改好了")];
    const result = planRegenerate(messages, "m2");
    expect(result).toEqual({
      ok: true,
      plan: { prompt: "把登录改成扫码", ids: ["m1", "m2"], later: 0 },
    });
  });

  it("夹在中间的回答：把后面的消息一并算进去，later 数给界面提示", () => {
    const messages = [
      user("m1", "第一问"),
      agent("m2", "第一答"),
      user("m3", "第二问"),
      agent("m4", "第二答"),
      user("m5", "第三问"),
    ];
    const result = planRegenerate(messages, "m2");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.plan.prompt).toBe("第一问");
    expect(result.plan.ids).toEqual(["m1", "m2", "m3", "m4", "m5"]);
    expect(result.plan.later).toBe(3);
  });

  it("提问前面还有别的轮次：不动它们", () => {
    const messages = [
      user("m1", "更早的提问"),
      agent("m2", "更早的回答"),
      user("m3", "这一问"),
      agent("m4", "这一答"),
    ];
    const result = planRegenerate(messages, "m4");
    expect(result.ok && result.plan.ids).toEqual(["m3", "m4"]);
  });

  it("中间夹着工具轨迹（非 user 非目标）：往回找到最近那句提问", () => {
    const messages = [user("m1", "跑一下测试"), agent("m2", "…"), agent("m3", "工具结果之后的回答")];
    const result = planRegenerate(messages, "m3");
    expect(result.ok && result.plan.prompt).toBe("跑一下测试");
    expect(result.ok && result.plan.ids).toEqual(["m1", "m2", "m3"]);
  });

  it("提问前后空白：重发的是 trim 过的版本", () => {
    const messages = [user("m1", "  看看这个报错\n\n"), agent("m2", "…")];
    const result = planRegenerate(messages, "m2");
    expect(result.ok && result.plan.prompt).toBe("看看这个报错");
  });

  it("用户消息不能当重答目标", () => {
    const result = planRegenerate([user("m1", "问题"), agent("m2", "回答")], "m1");
    expect(result).toEqual({ ok: false, reason: "重答只对它的回答用：选它下面那条。" });
  });

  it("找不到消息：说清是本地镜像的问题", () => {
    const result = planRegenerate([user("m1", "问题")], "nope");
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toContain("已经不在本地");
  });

  it("前面没有提问（开场白）：不假装能重答", () => {
    const result = planRegenerate([agent("m1", "你好，我是助手")], "m1");
    expect(result).toEqual({
      ok: false,
      reason: "这条前面没有你的提问（开场白或系统消息），没法重答。",
    });
  });

  it("带附件的提问：拒绝，避免重发时把文件丢掉", () => {
    const result = planRegenerate(
      [user("m1", "看看这个文件", { id: "f1", name: "a.csv" }), agent("m2", "…")],
      "m2",
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toContain("附件");
  });

  it("空提问：拒绝", () => {
    const result = planRegenerate([user("m1", "   "), agent("m2", "…")], "m2");
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toContain("空的");
  });
});

describe("buildRegeneratePlanMap", () => {
  /** 对每条消息逐一比对：map 里有 ⇒ 与 planRegenerate 的 plan 深度相等；没有 ⇒ 原函数失败。 */
  function expectAligned(messages: readonly RegenerateMessage[]): void {
    const map = buildRegeneratePlanMap(messages);
    for (const m of messages) {
      const expected = planRegenerate(messages, m.id);
      if (expected.ok) {
        expect(map.get(m.id)).toEqual(expected.plan);
      } else {
        expect(map.has(m.id)).toBe(false);
      }
    }
  }

  it("与逐条 planRegenerate 完全对齐（覆盖所有拒绝分支）", () => {
    expectAligned([
      agent("opening", "开场白"), // 无前置提问
      user("u1", "第一问"),
      agent("a1", "答1"),
      agent("a2", "答2"),
      user("u2", "带附件", { id: "f1", name: "a.csv" }),
      agent("a3", "附件轮的答"), // 附件 → 拒绝
      user("u3", "   "),
      agent("a4", "空提问轮的答"), // 空提问 → 拒绝
      user("u4", "  第四问\n"),
      agent("a5", "答4"),
      user("u5", "第五问"),
      agent("a6", "答5"),
      user("u6", "末问"), // 用户自己不会进 map
    ]);
  });

  it("长对话多轮：O(N) 结果与逐条调用一致", () => {
    const messages: RegenerateMessage[] = [];
    for (let i = 0; i < 400; i += 1) {
      messages.push(user(`u${i}`, i % 7 === 0 ? "  " : `问题 ${i}`));
      for (let j = 0; j < 3; j += 1) messages.push(agent(`a${i}-${j}`, `回答 ${i}-${j}`));
    }
    expectAligned(messages);
  });
});

describe("describeRegenerateConfirm", () => {
  it("最后一轮：只说撤掉这一答", () => {
    const text = describeRegenerateConfirm({ prompt: "q", ids: ["m1", "m2"], later: 0 });
    expect(text).toBe("把这个回答撤掉，用同一句提问重新答一次？");
  });

  it("后面还有消息：把会删几条说具体", () => {
    const text = describeRegenerateConfirm({ prompt: "q", ids: ["m1", "m2", "m3"], later: 3 });
    expect(text).toContain("后面还有 3 条消息");
    expect(text).toContain("继续？");
  });
});
