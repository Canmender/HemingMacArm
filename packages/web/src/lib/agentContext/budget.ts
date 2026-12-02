import type { ChatMessage } from "./types.js";
import { estimateRowTokens } from "./tokens.js";

/**
 * 预算与切分（设计 §3.2）：从最新往回累计 recent，超预算的更早消息进 older。
 * 两条硬约束：**不拆「user→assistant」对**（切点使 recent 以 assistant 开头时，
 * 把紧邻其前的 user 一并移入），以及 `keepRecentTurns` 轮数上限。
 */

/** 默认总预算（token）。 */
export const DEFAULT_BUDGET_TOKENS = 6000;
/** 默认保留轮数。 */
export const DEFAULT_KEEP_RECENT_TURNS = 8;
/** 注入侧（系统提示词 + 记忆段 + 技能段）预留 token 上界（设计 §3.2）。 */
export const DEFAULT_RESERVED_TOKENS = 900;

export interface PlanInput {
  budgetTokens: number;
  keepRecentTurns: number;
  reservedTokens?: number;
}

export interface PlanResult {
  recent: ChatMessage[];
  older: ChatMessage[];
  usedTokens: number;
  overflowTokens: number;
}

function safeInt(value: unknown, min: number): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.max(min, Math.floor(value)) : min;
}

function rowCost(row: ChatMessage): number {
  // d.412 回归：切点口径必须与 estimateRowsTokens（对外报数/真实预估）一致。
  // 以前只算 content，assistant 行上几万字符的 tool_calls.arguments、图片 contentParts
  // 全被当成「便宜」，于是带工具的对话按预算切开时把超重的行塞进 recent——
  // 实际请求早就超窗口，撞 400 后按 aggressive 收紧切的还是同一套错口径，收不回来。
  // estimateRowTokens 把工具参数/图片/结构开销一并算上，宁可高估不低估。
  return estimateRowTokens(row);
}

/**
 * 切分历史为 `recent`（原文保留）与 `older`（待压缩）。
 *
 * 口径（测试锁定）：
 * - 预算：可用额度 = `budgetTokens - reservedTokens`（负数按 0）；从末尾逐条累计，
 *   放不下即止，更早的全部进 `older`；`usedTokens`/`overflowTokens` 为两侧的估算量。
 * - 原子组保护：切点使 `recent` 以 assistant 开头时，把紧邻其前的 user 一并移入；
 *   这可能让 `usedTokens` 略微超出额度（宁可高估，不拆轮次）。
 * - 轮数上限：**一轮 = 一条 user 消息 + 其后直到下一条 user 之前的全部消息**，
 *   即 `recent` 中的轮数等于其中的 user 条数；先按预算取，再按上限从最旧整轮丢弃
 *   （`keepRecentTurns ≤ 0` 视为 1 轮，至少留下最后一轮上下文）。
 */
export function planContext(rows: ChatMessage[], input: PlanInput): PlanResult {
  const list = Array.isArray(rows) ? rows : [];
  const headroom = Math.max(0, safeInt(input?.budgetTokens, 0) - safeInt(input?.reservedTokens, 0));
  const keep = safeInt(input?.keepRecentTurns, 1);

  if (!list.length) return { recent: [], older: [], usedTokens: 0, overflowTokens: 0 };

  // 每条只估算一次（A87 性能）：旧实现在切分扫描里估算一遍，返回时又对
  // recent / older 各 estimateRowsTokens 一遍——长历史里同一段正文被分词三次。
  // 切成一次 map 后，切点与两侧报数共用同一份成本，口径仍然逐条等价。
  const costs = list.map(rowCost);

  // 1) 从末尾按预算累计（放不下的更早消息全部进 older）
  let cut = list.length;
  let used = 0;
  for (let i = list.length - 1; i >= 0; i--) {
    const cost = costs[i];
    if (used + cost > headroom) break;
    used += cost;
    cut = i;
  }

  // 2) 原子组保护：recent 以 assistant 开头 → 把紧邻其前的 user 一并移入
  while (cut > 0 && cut < list.length && list[cut].role === "assistant") {
    const prev = list[cut - 1];
    if (prev.role !== "user") break;
    cut -= 1;
    used += costs[cut];
  }

  // 3) 轮数上限：从末尾数 user，第 keep 条 user 即最旧保留轮的起点，更早的整轮移入 older
  let limited = cut;
  let seen = 0;
  for (let i = list.length - 1; i >= cut; i--) {
    if (list[i].role !== "user") continue;
    seen += 1;
    if (seen === keep) {
      limited = i;
      break;
    }
  }

  const recent = list.slice(limited);
  const older = list.slice(0, limited);
  // 两侧报数直接复用逐条成本（含原子组多带入的那一条、轮数上限丢掉的整轮），
  // 不再重新分词。数值与 estimateRowsTokens(recent/older) 逐项相同。
  let usedTokens = 0;
  let overflowTokens = 0;
  for (let i = 0; i < costs.length; i += 1) {
    if (i < limited) overflowTokens += costs[i];
    else usedTokens += costs[i];
  }
  return { recent, older, usedTokens, overflowTokens };
}
