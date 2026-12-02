import { spillText } from "./store.js";

/**
 * P0-A Spill/Pruner：超长工具结果的可恢复折叠。
 *
 * d.350 取消了「统一截断」，因为砍掉中段会让模型只能猜；但一次 `file_read`
 * 或构建日志动辄几万字，每轮工具循环重发整段仍然会结构性撞上下文上限。
 * 这里的折中不是「砍掉」，而是**搬到本地溢出存储**：
 * - 原文一字不丢，完整内容存进 `spillText`；
 * - 回灌给模型的文本只留头尾 + 一个 `spill-N` handle；
 * - 模型要中段就用现成的 `tool_output_read` 按 offset/limit 读回来。
 *
 * 这是默认关闭的可选能力（触发端显式打开），保证 d.350 的旧契约在没接线时
 * 逐字不变；端到端红线也仍然成立：溢出存储只在本机，绝不上行明文。
 */

/** 超过这个字符数才 spill；8000 与 d.181 的既有口径一致。 */
export const TOOL_RESULT_SPILL_THRESHOLD = 8000;
/** 正文保留的头部字符数。 */
const HEAD_CHARS = 2000;
/** 正文保留的尾部字符数。 */
const TAIL_CHARS = 2000;

export interface SpilledToolResult {
  content: string;
  spilled: boolean;
  handle?: string;
}

/**
 * 折叠一条超长工具结果。未超限（或文本不是字符串）时原样返回同一文本、不改对象形状。
 */
export function spillLongToolResult(
  text: string,
  tool: string,
  threshold = TOOL_RESULT_SPILL_THRESHOLD,
): SpilledToolResult {
  const raw = typeof text === "string" ? text : String(text ?? "");
  if (raw.length <= threshold) return { content: raw, spilled: false };
  let preview;
  try {
    preview = spillText(raw, tool);
  } catch {
    // 本地存储不可用（隐私模式/配额满）→ 原样回灌，绝不因为旁路丢掉工具结果。
    return { content: raw, spilled: false };
  }
  const dropped = raw.length - HEAD_CHARS - TAIL_CHARS;
  const content =
    `${raw.slice(0, HEAD_CHARS)}\n\n…（工具结果过长：共 ${preview.chars} 字符，` +
    `中间省略 ${dropped} 字符；完整内容已保存为 ${preview.id}，` +
    `用 tool_output_read 按 offset/limit 分段读回，比重新调用一次工具更省）…\n\n` +
    raw.slice(raw.length - TAIL_CHARS);
  return { content, spilled: true, handle: preview.id };
}
