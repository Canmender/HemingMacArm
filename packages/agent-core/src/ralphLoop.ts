/**
 * 轻量 Ralph 外循环（doc01 方向五）。
 *
 * 长任务不该靠「同一个上下文再聊 40 轮」硬扛：越往后历史越像一团浸水的棉被，
 * 模型开始忘掉最初的目标、重复已经做过的修改。Ralph 的答案是每一轮都起一个
 * **全新上下文**，只交接一份有界的 `RoundReport`——目标、已完成、当前验证结果、
 * 下一步阻塞。这里把这个策略做成纯逻辑，宿主只需要提供一个 `runRound`。
 *
 * 红线：这里不碰网络、不碰文件、不假设任何模型；交付的是可测的循环骨架。
 */

export interface RoundVerification {
  passed: boolean;
  details?: string;
}

/** 跨轮交接的唯一载体。刻意保持小且有界，避免把旧对话全文偷偷塞回来。 */
export interface RoundReport {
  goal: string;
  completed: string[];
  verification: RoundVerification;
  blockers: string[];
  nextStep?: string;
}

export interface RalphRoundInput {
  round: number;
  goal: string;
  /** 上一轮的交接报告；第一轮为 null（全新上下文）。 */
  previous: RoundReport | null;
}

export type RalphRoundRunner = (input: RalphRoundInput) => Promise<RoundReport> | RoundReport;

export interface RalphLoopOptions {
  runRound: RalphRoundRunner;
  maxRounds?: number;
  /** 连续多少轮没有任何新完成项且仍有阻塞就停手，避免烧配额。 */
  stalledRounds?: number;
  now?: () => number;
}

export interface RalphLoopResult {
  ok: boolean;
  reason: "verified" | "stalled" | "max-rounds" | "invalid-report";
  rounds: number;
  report: RoundReport | null;
  history: RoundReport[];
  startedAt: number;
  endedAt: number;
}

const DEFAULT_MAX_ROUNDS = 12;
const DEFAULT_STALLED_ROUNDS = 2;

/** 限制交接体积：单条 500 字符、最多 12 条完成项/8 条阻塞/400 字符下一步。 */
export function compactRoundReport(report: RoundReport): RoundReport {
  const clean = (items: string[] | undefined, limit: number, maxChars: number): string[] =>
    (items ?? [])
      .map((s) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, maxChars))
      .filter(Boolean)
      .slice(0, limit);
  const out: RoundReport = {
    goal: String(report.goal ?? "").slice(0, 1000),
    completed: clean(report.completed, 12, 500),
    verification: {
      passed: report.verification?.passed === true,
      ...(report.verification?.details
        ? { details: String(report.verification.details).replace(/\s+/g, " ").trim().slice(0, 500) }
        : {}),
    },
    blockers: clean(report.blockers, 8, 500),
  };
  if (report.nextStep?.trim()) out.nextStep = String(report.nextStep).replace(/\s+/g, " ").trim().slice(0, 400);
  return out;
}

export function createRalphLoop(options: RalphLoopOptions): { run: (goal: string) => Promise<RalphLoopResult> } {
  const maxRounds = Math.max(1, options.maxRounds ?? DEFAULT_MAX_ROUNDS);
  const stalledLimit = Math.max(1, options.stalledRounds ?? DEFAULT_STALLED_ROUNDS);
  const now = options.now ?? Date.now;

  return {
    async run(goal: string): Promise<RalphLoopResult> {
      const startedAt = now();
      const history: RoundReport[] = [];
      let previous: RoundReport | null = null;
      let stalled = 0;
      // 从第 0 条完成项起步：第一轮什么都没做就算一次停滞，别白跑一轮。
      let lastSize = 0;

      for (let round = 1; round <= maxRounds; round += 1) {
        let raw: RoundReport;
        try {
          raw = await options.runRound({ round, goal, previous });
        } catch {
          return {
            ok: false,
            reason: "invalid-report",
            rounds: round - 1,
            report: previous,
            history,
            startedAt,
            endedAt: now(),
          };
        }
        if (!raw || typeof raw !== "object" || typeof raw.goal !== "string") {
          return {
            ok: false,
            reason: "invalid-report",
            rounds: round - 1,
            report: previous,
            history,
            startedAt,
            endedAt: now(),
          };
        }
        const report = compactRoundReport(raw);
        history.push(report);
        previous = report;

        if (report.verification.passed) {
          return { ok: true, reason: "verified", rounds: round, report, history, startedAt, endedAt: now() };
        }
        const size = report.completed.length;
        if (size > lastSize) {
          stalled = 0;
        } else {
          stalled += 1;
        }
        lastSize = size;
        if (stalled >= stalledLimit) {
          return { ok: false, reason: "stalled", rounds: round, report, history, startedAt, endedAt: now() };
        }
      }
      return {
        ok: false,
        reason: "max-rounds",
        rounds: maxRounds,
        report: previous,
        history,
        startedAt,
        endedAt: now(),
      };
    },
  };
}
