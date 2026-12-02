import type { InjectedItem, MemoryLayer } from "./format.js";
import { tokenize } from "./tokenize.js";

/**
 * 记忆引用判定（可观测性）：**字符串级、确定性、零额外模型调用**。
 *
 * 为什么不用「再问一次模型你用了哪条记忆」：那是第二次 LLM 成本，且答案本身不可复现
 * （同一份注入这次说用了、下次说没用），用户在记忆区看到的「引用」就成了玄学。
 * 这里只做一件事——注入文本的词有没有出现在回答里，出现多少**个不同词**。
 * 判据刻意保守（见 USAGE_MIN_HITS）：宁可漏报「其实用了」，也不要误报「用了这条」，
 * 因为误报会让用户以为记忆系统在瞎认功，比沉默更伤信任。
 *
 * 口径与 agentStream 的来源脚注一致：**与模型是否在正文里复述无关**，
 * 这是一个提示层与回答层的重合度指标，不是因果证明。UI 必须按「疑似引用」呈现。
 */

/** 至少命中这么多**不同词**才算疑似引用（单个大词双词都太容易撞）。 */
export const USAGE_MIN_HITS = 2;
/** 只有 1 个命中词时，词本身长度达到此值（如 `react`、`8787`）也算——长词几乎不会白撞。 */
export const USAGE_STRONG_TOKEN_LEN = 3;

/** 一次疑似引用：`hits` 是命中的词（最多留 6 个，够 UI 解释「凭什么叫命中」）。 */
export interface UsageMatch {
  id: string;
  layer: MemoryLayer;
  hits: string[];
}

/* ------------------------------------------------------------------ 结构化溯源 */

/**
 * 一条结构化溯源角标（G6 / SPEC §3.4）。
 *
 * 与 d.350 的取舍一致：**绝不把来源拼成正文末尾的纯文本脚注**。脚注会污染答案本身
 * （用户复制出来就是一堆「来源：…」），还会让模型自己写好的出处与系统追加的重复。
 * 这里只产结构化数据，由界面在气泡外侧渲染角标，模型正文一个字都不动。
 */
export interface TurnAttributionSource {
  /** 归属类别：注入的记忆条目，还是本轮工具带回的来源。 */
  kind: "memory" | "tool";
  /** 稳定标识（记忆条目 id / 工具来源 id）。 */
  id: string;
  /** 展示标题（记忆用注入文本首行截断；工具用来源自带 title）。 */
  title: string;
  /** 记忆层（`kind === "memory"` 时给出）。 */
  layer?: MemoryLayer;
  /** 工具来源类型（`kind === "tool"` 时给出；缺省按 wiki 处理，与 ToolSource 同口径）。 */
  source?: "wiki" | "archive";
  /** 补充定位信息：记忆为命中的词，工具为来源自带的 detail。 */
  detail?: string;
}

/** 工具来源的最小结构契约（与 `agentStream.ToolSource` 结构兼容，避免反向依赖）。 */
export interface ToolAttributionItem {
  id: string;
  title: string;
  detail?: string;
  kind?: "wiki" | "archive";
}

/** 结构化溯源最多列几条：与答案角标的展示上限同一口径，多了没人看。 */
export const ATTRIBUTION_MAX_SOURCES = 8;
/** 记忆标题只留首行前 48 字：角标是「让我认出来是哪条」，不是正文预览。 */
const ATTRIBUTION_TITLE_MAX = 48;

/** 首行 + 截断：记忆注入行可能很长，角标里只留能认出条目的那半句。 */
function titleOf(content: string, fallback: string): string {
  const line = String(content ?? "").split("\n")[0]!.trim();
  if (!line) return fallback;
  // 按码点截断，避免把 emoji / 中文代理对切成半个。
  const points = [...line];
  return points.length > ATTRIBUTION_TITLE_MAX ? `${points.slice(0, ATTRIBUTION_TITLE_MAX).join("")}…` : line;
}

/**
 * 聚合一回合的结构化溯源（G6 / SPEC §3.4）：确定性、零额外模型调用。
 *
 * 两路来源：
 * 1. **记忆**：复用 {@link matchUsage} 的保守判据，只收「疑似被引用」的注入项；
 *    没被引用的记忆不进角标——否则每条都挂上「来源」等于没有信息量。
 * 2. **工具**：本轮真实成功的工具调用带回的 `sources[]`（被拒/失败的根本没读到内容）。
 *
 * 顺序：先记忆后工具，各自保持输入顺序（工具侧已按调用顺序收集，顺序才可复现）；
 * 同 id 只留第一次出现；总量按 {@link ATTRIBUTION_MAX_SOURCES} 截断。
 */
export function buildTurnAttribution(input: {
  assistantText: string;
  injected?: readonly InjectedItem[];
  toolSources?: readonly ToolAttributionItem[];
}): TurnAttributionSource[] {
  const out: TurnAttributionSource[] = [];
  const seen = new Set<string>();
  const push = (source: TurnAttributionSource) => {
    if (out.length >= ATTRIBUTION_MAX_SOURCES) return;
    const key = `${source.kind}:${source.id}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(source);
  };
  const injected = input.injected ?? [];
  if (injected.length) {
    const byId = new Map<string, InjectedItem>();
    for (const item of injected) if (!byId.has(item.id)) byId.set(item.id, item);
    for (const match of matchUsage(input.assistantText ?? "", [...injected])) {
      const item = byId.get(match.id);
      push({
        kind: "memory",
        id: match.id,
        title: titleOf(item?.content ?? "", match.id),
        layer: match.layer,
        detail: match.hits.join("、"),
      });
    }
  }
  for (const source of input.toolSources ?? []) {
    if (!source || typeof source.id !== "string" || !source.id) continue;
    push({
      kind: "tool",
      id: source.id,
      title: source.title || source.id,
      source: source.kind ?? "wiki",
      ...(source.detail ? { detail: source.detail } : {}),
    });
  }
  return out;
}

/** 情景注入行的日期前缀（`2026-10-16：…`）是排版产物，不是记忆内容。 */
const EPISODIC_DATE_PREFIX = /^\d{4}-\d{2}-\d{2}：/;

/**
 * 判定哪些注入项疑似被回答用到。
 *
 * 只看语义／情景两层：工作层就是刚才那几轮对话，回答必然复述其中的词，
 * 「命中」在这里恒为真，等于没有信息量，还会把真正的长期记忆信号淹掉。
 *
 * 匹配对象是 `content`（**截断后的实际注入文本**）而不是原始条目：
 * 模型看到的只有被预算裁过的那半句，拿全文去比对会把「模型没看到的部分」也算成命中。
 */
export function matchUsage(answer: string, injected: InjectedItem[]): UsageMatch[] {
  const answerTokens = new Set(tokenize(answer ?? ""));
  if (!answerTokens.size) return [];
  const out: UsageMatch[] = [];
  for (const item of injected) {
    if (item.layer === "working" || item.id === "focus") continue;
    const content = item.layer === "episodic" ? item.content.replace(EPISODIC_DATE_PREFIX, "") : item.content;
    const hits: string[] = [];
    for (const token of tokenize(content)) {
      if (!answerTokens.has(token)) continue;
      if (!hits.includes(token)) hits.push(token);
    }
    const strong = hits.length === 1 && hits[0].length >= USAGE_STRONG_TOKEN_LEN;
    if (hits.length < USAGE_MIN_HITS && !strong) continue;
    out.push({ id: item.id, layer: item.layer, hits: hits.slice(0, 6) });
  }
  return out;
}
