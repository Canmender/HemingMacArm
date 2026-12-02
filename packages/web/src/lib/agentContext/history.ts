import type { ChatMessage } from "./types.js";
import { DEFAULT_RESERVED_TOKENS, planContext } from "./budget.js";
import { estimateRowsTokens } from "./tokens.js";
import { planTurnBudget } from "./turnBudget.js";
import { SUMMARY_HEADER, SUMMARY_NOTICE, buildSummaryPrompt, deterministicSummary } from "./summary.js";
import { normalizeContextSettings, type ContextSettings } from "./settings.js";
import type { SummaryCache } from "./store.js";

/**
 * @deprecated `/compact` 命令字面量仅保留给旧调用点识别；
 * 压缩结果已统一写 `SummaryCache`，不再有独立的一次性双写桶。
 */
export const COMPACT_COMMAND = "/compact";

/**
 * 触发链路的上下文准备（设计 §4）：预算切分 → 早期对话压缩为一段摘要 →
 * `[system 摘要, ...recent]`。**任何失败都回落「原样发送」**，绝不阻断生成。
 */

export interface PrepareHistoryDeps {
  settings?: ContextSettings;
  cache?: SummaryCache;
  /** 注入侧（系统提示词 + 记忆段 + 技能段）预留 token；缺省按设计上界 900。 */
  reservedTokens?: number;
  /** LLM 摘要：入参即 `buildSummaryPrompt` 的结果，可直接交给 `streamChat`；返回 null/抛错 → 确定性回落。 */
  summarize?: (messages: ChatMessage[]) => Promise<string | null>;
  /** 溢出重试级别：1 = 半预算/半轮数，2 = 四分之一预算/2 轮（设计 §3.4）。 */
  aggressive?: 1 | 2;
  /**
   * 强制折叠（d.183，手动 `/compact`）：即使历史「本来就放得下」也把除最后一轮以外的
   * 全部压成摘要。`aggressive` 是为了让**重试的那次请求真的变短**，`force` 是为了让
   * **用户主动要压缩时立刻生效**——目标相同（变短），触发理由不同，所以拆成两个开关。
   */
  force?: boolean;
  /**
   * 摘要缓存的会话分桶键。计划 Task A 的签名未含此项（可选、缺省空串），
   * 不加也能跑；由触发端传入才能让「每会话 20 条」真正按会话隔离。
   */
  conversationId?: string;
  /**
   * 系统提示词估算 token（P2-T11）：给了就算进同一个预算账，
   * 历史额度 = context - 预留 - 系统 - 本轮工具结果。
   */
  systemTokens?: number;
  /** 本轮已回灌的工具结果估算 token（P2-T11）。 */
  toolTokens?: number;
}

/** 溢出重试的两次收紧（设计 §3.4）：只动预算与轮数，其余照旧。 */
function tighten(settings: ContextSettings, aggressive?: 1 | 2): ContextSettings {
  if (aggressive === 1) {
    return {
      ...settings,
      budgetTokens: Math.max(1, Math.round(settings.budgetTokens * 0.5)),
      keepRecentTurns: Math.max(2, Math.floor(settings.keepRecentTurns / 2)),
    };
  }
  if (aggressive === 2) {
    return {
      ...settings,
      budgetTokens: Math.max(1, Math.round(settings.budgetTokens * 0.25)),
      keepRecentTurns: 2,
    };
  }
  return settings;
}

/** 摘要正文：模型/回落摘要自带骨架标题时去掉，避免与统一抬头重复。 */
function bodyOf(summary: string): string {
  const text = summary.trim();
  return text.startsWith(SUMMARY_HEADER) ? text.slice(SUMMARY_HEADER.length).trim() : text;
}

/**
 * 准备发送给模型的历史（五条分支，测试逐条锁定）：
 * 1. 预算关闭 / rows 为空 → 原样返回；
 * 2. `older` 为空（全放得下）→ 原样返回；
 * 3. 摘要命中缓存 → 直接用（不再发请求）；
 * 4. 未命中：`llmSummary && summarize` 时 await 一次（失败/返回空白 → 确定性摘要），
 *    否则直接用确定性摘要；LLM 摘要成功才写入缓存（确定性摘要零成本，不占缓存额度）；
 * 5. 摘要为空串 → 丢弃摘要只发 recent（不留空的 system 消息）；任何异常 → 原样返回。
 */
export async function prepareHistory(
  rows: ChatMessage[],
  deps: PrepareHistoryDeps = {},
): Promise<ChatMessage[]> {
  const source = Array.isArray(rows) ? rows : [];
  try {
    const settings = normalizeContextSettings(deps.settings);
    if (!settings.enabled || !source.length) return source;

    const effective = tighten(settings, deps.aggressive);
    /**
     * P2-T11：历史额度从统一账本算——`planContext` 的 `reservedTokens` 语义是
     * 「从总预算里再扣掉注入侧」，所以这里传 `budget - remaining.history`，
     * 效果等于再扣掉系统提示词与本轮工具结果（不再各算各的）。
     */
    const ledger = planTurnBudget({
      caps: { context: effective.budgetTokens },
      systemTokens: deps.systemTokens,
      toolTokens: deps.toolTokens,
    });
    const reservedForHistory = Math.max(
      0,
      effective.budgetTokens - ledger.remaining.history,
    );
    let plan = planContext(source, {
      budgetTokens: effective.budgetTokens,
      keepRecentTurns: effective.keepRecentTurns,
      reservedTokens: deps.reservedTokens ?? reservedForHistory,
    });
    if (!plan.older.length) {
      // ★ 溢出重试的真实痛点：如果历史本来就全放得下，`older` 为空 → 原样返回 →
      // 重试发出去的请求和上一次**一模一样**，必然再撞同一个 400（纯浪费一次调用）。
      // 重试轮必须真的变短：强制只留最后一轮原文，其余全部压成摘要。
      if (!deps.force && (!deps.aggressive || source.length <= 2)) return source;
      let lastUser = source.length - 1;
      while (lastUser > 0 && source[lastUser].role !== "user") lastUser -= 1;
      const recent = source.slice(lastUser);
      const older = source.slice(0, lastUser);
      if (!older.length) return source;
      plan = {
        recent,
        older,
        usedTokens: estimateRowsTokens(recent),
        overflowTokens: estimateRowsTokens(older),
      };
    }

    // 切点保护：`plan.recent` 的第 0 条不能是 role=tool ——
    // 那条工具结果对应的 assistant(tool_calls) 已经进摘要（被切走了），
    // 只发 tool 消息会被供应商判 400（「tool 消息没有对应的 tool_call」）。
    // 宁可丢掉这几条工具结果，也不能让整轮请求失败。
    const start = plan.recent.findIndex((row) => row.role !== "tool");
    if (start > 0) plan.recent.splice(0, start);

    const cache = deps.cache;
    const conversationId = deps.conversationId ?? "";
    const fingerprint = cache ? cache.fingerprint(conversationId, plan.older) : "";
    // 单一摘要桶：`/compact` 与后台自动压缩都写 `SummaryCache`（键 = 会话 + older 指纹），
    // 不再读 `heming.contextManual.v1` 的一次性覆盖桶，避免两份摘要互相打架。
    let summary = (cache ? cache.get(conversationId, fingerprint) : "") || "";

    // 只有 LLM 现给的摘要才写缓存；缓存/手动的摘要本来就已入库，不重复写。
    let llmCandidate = "";
    if (!summary && effective.llmSummary && deps.summarize) {
      try {
        const text = await deps.summarize(buildSummaryPrompt(plan.older));
        if (typeof text === "string" && text.trim()) {
          llmCandidate = text.trim();
          summary = llmCandidate;
        }
      } catch (err) {
        // 先学习（对照 claude-code autoCompact 对连续失败的观测）：摘要供应商失败不阻断生成，
        // 但必须留一条可观测线索——否则用户只看到「压缩突然变成确定性摘要」却无从排查。
        // 每轮最多一次（historyCache 让同一段历史在工具轮之间不重复摘要），不会刷屏。
        console.warn("[上下文压缩] LLM 摘要失败，改用确定性摘要（不影响本轮生成）", err);
      }
    }

    /**
     * 收缩校验（对照 deepseek-harness `region.ts:418-423`）：摘要必须比它折掉的内容短，
     * 否则「压缩」反而把请求撑大。啰嗦模型可能回吐一段比原文还长的「摘要」
     * （实测 132 token 的历史被折成 719 token），撞 400 后按 aggressive 收紧还是同一套口径，
     * 越收越大。这种摘要一律不采用、也不写缓存，回落确定性摘要（零成本且有界）。
     */
    if (summary) {
      const framed: ChatMessage[] = [
        { role: "system", content: [SUMMARY_HEADER, bodyOf(summary), `> ${SUMMARY_NOTICE}`].join("\n") },
      ];
      if (estimateRowsTokens(framed) >= estimateRowsTokens(plan.older)) summary = "";
    }
    if (summary && llmCandidate) cache?.set(conversationId, fingerprint, summary);
    if (!summary) summary = deterministicSummary(plan.older);
    if (!summary) return plan.recent;

    const content = [SUMMARY_HEADER, bodyOf(summary), `> ${SUMMARY_NOTICE}`].join("\n");
    return [{ role: "system", content }, ...plan.recent];
  } catch {
    return source;
  }
}

/**
 * 这次准备里折掉了多少条原始消息（d.217）。
 *
 * `prepareHistory` 的返回值只有「要发出去的 messages」，折叠了几条是内部信息；
 * 界面需要它来解释「它怎么忘了我刚才说的话」。判据与 `compactNow` 完全一致：
 * 头是 system 且以摘要骨架开头，才算「真的折了」——否则返回 0，不编数字。
 */
export function countFoldedMessages(rows: ChatMessage[], prepared: ChatMessage[]): number {
  const head = prepared[0];
  if (!head || head.role !== "system") return 0;
  if (typeof head.content !== "string" || !head.content.startsWith(SUMMARY_HEADER)) return 0;
  const folded = rows.length - (prepared.length - 1);
  return folded > 0 ? folded : 0;
}

/** 手动压缩（d.183）的返回：消息 + 给用户/界面看的统计。 */export interface CompactResult {
  /** 压缩后真正要发出去的 messages（未压缩时与入参同序）。 */
  messages: ChatMessage[];
  /** 是否真的折叠了东西（只有一轮、或全是系统消息时为 false）。 */
  compacted: boolean;
  /** 摘要正文（含固定骨架标题与背景声明；未压缩时为空串）。 */
  summary: string;
  /** 被折叠进摘要的原始消息条数。 */
  foldedCount: number;
  beforeTokens: number;
  afterTokens: number;
}

/**
 * 手动压缩（d.183）：把当前历史的**除最后一轮以外**全部折叠成一段摘要。
 *
 * 与自动压缩的关系：自动压缩由预算触发（`prepareHistory` 的 `older` 非空才折），
 * 这里由**用户按需触发**（输入 `/compact`），所以走 `force`——即使历史本来放得下也折，
 * 让「我现在就想让它轻一点」成为可执行的动作，而不是只能等预算撞墙。
 *
 * 摘要写进同一个 `SummaryCache`：下一轮真实请求命中缓存，不会再花一次摘要调用。
 */
export async function compactNow(
  rows: ChatMessage[],
  deps: PrepareHistoryDeps = {},
): Promise<CompactResult> {
  const source = Array.isArray(rows) ? rows : [];
  const conversationId = String(deps.conversationId ?? "").trim();
  // 摘要只有一个落点：`prepareHistory` 采纳 LLM 摘要后会写进同一个 `SummaryCache`，
  // 下一轮真实请求按指纹命中。没有第二个「一次性覆盖桶」需要抢救（A74 已作废）。
  const messages = await prepareHistory(source, { ...deps, force: true });
  const head = messages[0];
  const compacted =
    head?.role === "system" &&
    typeof head.content === "string" &&
    head.content.startsWith(SUMMARY_HEADER);
  const beforeTokens = estimateRowsTokens(source);
  const afterTokens = estimateRowsTokens(messages);
  /**
   * 压缩本身也要占地方：摘要 + 背景声明约几百 token。对话还短的时候强行折叠，
   * 结果是**发出去的内容反而更多**，而且真实信息被换成摘要——纯亏。
   * 所以「压缩完不比原来省」就当没发生：如实回 `compacted: false` 并带上两个数字，
   * 由界面告诉用户「这段还短，压了不划算」，而不是悄悄把他刚说的话换掉。
   */
  const worthwhile = compacted && afterTokens < beforeTokens;
  // 采纳的摘要由 `prepareHistory` 直接写进同一个 `SummaryCache`（键为被折历史的指纹），
  // 下一轮请求按指纹命中；这里不再写第二个一次性桶。
  return {
    messages: worthwhile ? messages : source,
    compacted: worthwhile,
    summary: worthwhile ? String(messages[0]?.content ?? "") : "",
    foldedCount: worthwhile ? Math.max(0, source.length - (messages.length - 1)) : 0,
    beforeTokens,
    afterTokens: worthwhile ? afterTokens : beforeTokens,
  };
}
