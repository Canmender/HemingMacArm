import { describe, it, expect, vi } from "vitest";
import { createGuardian, guardianRequiresHuman, type GuardianInput } from "./guardian.js";

const input: GuardianInput = { tool: "run_command", summary: "npm test", risk: "danger" };

describe("P2 Guardian 可选审查", () => {
  it("没有审查模型时 fail-closed 问人", async () => {
    const result = await createGuardian().assess(input);
    expect(result.verdict).toBe("ask");
    expect(result.source).toBe("fallback");
    expect(guardianRequiresHuman(input).verdict).toBe("ask");
  });

  it("显式 allow 才自动放行，并重置拒绝计数", async () => {
    const guardian = createGuardian({ review: async () => ({ verdict: "allow", reason: "只读测试命令" }) });
    guardian.recordDenial();
    const result = await guardian.assess(input);
    expect(result.verdict).toBe("allow");
    expect(result.source).toBe("guardian-allow");
    expect(guardian.tripped).toBe(false);
  });

  it("模糊结论 / 抛错都回人工", async () => {
    const vague = createGuardian({ review: async () => ({ verdict: "allow", reason: "  " }) });
    expect((await vague.assess(input)).source).toBe("guardian-ask");
    const broken = createGuardian({ review: async () => { throw new Error("模型离线"); } });
    const result = await broken.assess(input);
    expect(result.source).toBe("fallback");
    expect(result.reason).toContain("模型离线");
  });

  it("连续拒绝达阈值熔断，reset 恢复", async () => {
    const review = vi.fn(async () => ({ verdict: "allow" as const, reason: "低风险" }));
    const guardian = createGuardian({ review, tooManyDenials: 2 });
    expect(guardian.recordDenial()).toBe(false);
    expect(guardian.recordDenial()).toBe(true);
    expect((await guardian.assess(input)).source).toBe("breaker");
    expect(review).not.toHaveBeenCalled();
    guardian.reset();
    expect((await guardian.assess(input)).verdict).toBe("allow");
  });
});
