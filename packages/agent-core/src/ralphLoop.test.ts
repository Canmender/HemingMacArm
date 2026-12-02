import { describe, expect, it } from "vitest";
import { compactRoundReport, createRalphLoop, type RoundReport } from "./ralphLoop.js";

const report = (completed: string[], passed = false): RoundReport => ({
  goal: "重构支付模块",
  completed,
  verification: { passed, details: passed ? "全部单测通过" : "仍有 2 个失败" },
  blockers: passed ? [] : ["订单号边界未处理"],
  nextStep: passed ? undefined : "补订单号边界测试",
});

describe("Ralph 外循环", () => {
  it("每轮只交接有界 RoundReport，验证通过即收工", async () => {
    const seen: Array<RoundReport | null> = [];
    const loop = createRalphLoop({
      now: () => 100,
      runRound: ({ previous }) => {
        seen.push(previous);
        return report(["拆出 pricing.ts"], false);
      },
    });
    // 第一轮回 commuting 未通过，第二轮通过
    let n = 0;
    const loop2 = createRalphLoop({
      now: () => 100,
      runRound: () => {
        n += 1;
        return n === 1 ? report(["拆出 pricing.ts"], false) : report(["补边界测试"], true);
      },
    });
    const result = await loop2.run("重构支付模块");
    expect(result.ok).toBe(true);
    expect(result.reason).toBe("verified");
    expect(result.rounds).toBe(2);
    expect(result.history.map((r) => r.completed.length)).toEqual([1, 1]);
    expect(result.startedAt).toBe(100);
    expect(result.endedAt).toBe(100);
    // 单轮未通过且连续停滞不会无限跑
    const stalled = await loop.run("重构支付模块");
    expect(stalled.reason).toBe("stalled");
    expect(stalled.rounds).toBe(3);
    expect(seen[0]).toBeNull();
    expect(seen[1]?.completed).toEqual(["拆出 pricing.ts"]);
  });

  it("没有进展就停手，不烧 magpie 配额", async () => {
    let rounds = 0;
    const loop = createRalphLoop({
      maxRounds: 10,
      stalledRounds: 2,
      runRound: () => {
        rounds += 1;
        return report([], false);
      },
    });
    const result = await loop.run("做不完的目标");
    expect(result.ok).toBe(false);
    expect(result.reason).toBe("stalled");
    expect(rounds).toBe(2);
  });

  it("runner 抛错或返回垃圾报告时 fail-closed", async () => {
    const bad = createRalphLoop({
      runRound: () => {
        throw new Error("boom");
      },
    });
    expect((await bad.run("x")).reason).toBe("invalid-report");
    const garbage = createRalphLoop({
      runRound: () => ({}) as unknown as RoundReport,
    });
    expect((await garbage.run("x")).reason).toBe("invalid-report");
  });

  it("compactRoundReport 截断污染内容", () => {
    const out = compactRoundReport({
      goal: "g",
      completed: ["  a  b  ", "", "x".repeat(600)],
      verification: { passed: false, details: "  " + "y".repeat(600) + "  " },
      blockers: ["z".repeat(600)],
      nextStep: "  " + "n".repeat(500),
    });
    expect(out.completed).toEqual(["a b", "x".repeat(500)]);
    expect(out.verification.details?.length).toBe(500);
    expect(out.blockers[0].length).toBe(500);
    expect(out.nextStep?.length).toBe(400);
  });
});
