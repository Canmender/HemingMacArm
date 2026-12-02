/**
 * Guardian 可选智能审查（P2 / 文档01 方向二）。
 *
 * 定位是「原本要问人的 ask，先让只读快速模型看一眼」，不是新的放行权：
 * - 命中 deny / 企业强制人工规则时，调用方不得调用 Guardian；
 * - 模型缺席、报错、答案含糊、连续拒绝达阈值，一律退回人工确认（fail-closed）；
 * - 低风险自动放行也留痕，供审计与后续熔断。
 */
export type GuardianVerdict = "allow" | "ask";

export interface GuardianInput {
  /** 调用的工具名（run_command / file_write / ...）。 */
  tool: string;
  /** 命令正文或写入路径摘要（已脱敏的展示文本即可）。 */
  summary: string;
  risk?: "read" | "write" | "danger";
}

export interface GuardianReview {
  verdict: GuardianVerdict;
  reason: string;
}

export interface GuardianDecision extends GuardianReview {
  source: "guardian-allow" | "guardian-ask" | "fallback" | "breaker";
  at: string;
}

export interface GuardianOptions {
  /** 只读、无工具调用权、独立上下文的快速审查模型；缺省 = 没有 Guardian。 */
  review?: (input: GuardianInput) => Promise<GuardianReview>;
  /** 连续拒绝达到该次数后熔断，退回纯人工确认。默认 3。 */
  tooManyDenials?: number;
  now?: () => string;
}

export function createGuardian(options: GuardianOptions = {}) {
  const threshold = options.tooManyDenials ?? 3;
  const now = options.now ?? (() => new Date().toISOString());
  let consecutiveDenials = 0;

  const ask = (source: GuardianDecision["source"], reason: string): GuardianDecision => ({
    verdict: "ask",
    reason,
    source,
    at: now(),
  });

  return {
    /** 记录一次人工拒绝；达到阈值后熔断所有自动放行，直到 reset。 */
    recordDenial() {
      consecutiveDenials += 1;
      return consecutiveDenials >= threshold;
    },
    reset() {
      consecutiveDenials = 0;
    },
    get tripped() {
      return consecutiveDenials >= threshold;
    },
    async assess(input: GuardianInput): Promise<GuardianDecision> {
      if (consecutiveDenials >= threshold) return ask("breaker", `连续 ${consecutiveDenials} 次拒绝，已退回人工确认`);
      if (!options.review) return ask("fallback", "未配置 Guardian 审查模型，按人工确认处理");
      try {
        const reviewed = await options.review(input);
        // 只认显式 allow，且必须有理由：空理由/异常字段都当作没审明白。
        if (reviewed?.verdict === "allow" && typeof reviewed.reason === "string" && reviewed.reason.trim()) {
          consecutiveDenials = 0;
          return { verdict: "allow", reason: reviewed.reason, source: "guardian-allow", at: now() };
        }
        return ask("guardian-ask", reviewed?.reason?.trim() || "Guardian 未明确放行，按人工确认处理");
      } catch (error) {
        return ask("fallback", `Guardian 审查失败：${error instanceof Error ? error.message : String(error)}`);
      }
    },
  };
}

/** 没有配置模型时的静态判定：永远只问人，供不接 Guardian 的入口复用。 */
export function guardianRequiresHuman(input: GuardianInput): GuardianDecision {
  return {
    verdict: "ask",
    reason: `「${input.tool}」需要人工确认（Guardian 未接入）`,
    source: "fallback",
    at: new Date().toISOString(),
  };
}
