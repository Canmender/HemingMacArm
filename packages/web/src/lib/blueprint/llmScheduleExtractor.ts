/**
 * 百万上下文全量日程识别器：
 * 1. 本地强清洗（剔除营销/物流/游戏/支付通知/纯表情与媒体占位/无意义短水词/重复刷屏），
 *    不做易漏召回的窄关键词剪枝，按会话完整保留时间顺序上下文；
 * 2. 将强清洗后的全部有效对话 + 系统提示词 + 14 天日历锚点 + 用户已有日程日志
 *    一次性送入大上下文模型（仅当超超大文本阈值时才自动切分），
 *    本地确定性校验、去重与稳定 ID 映射。
 */

import {
  normalizeScheduleInvolvement,
  resolveScheduleCategory,
  type EphemeralArrangedLogInput,
  type ScheduleCategory,
  type ScheduleInvolvement,
  type ScheduleKind,
} from "./scheduleEngine.js";
import { assertAsciiApiKey } from "../apiModelClient.js";
import { formatUserAiProfilePrompt, type UserAiProfile } from "../../store/userProfile.js";

export interface RawChatSnippet {
  source: "wechat" | "qq";
  originLabel: string;
  tsSec: number;
  text: string;
  conversationId?: number;
  senderName?: string;
  isSelf?: boolean;
}

export type LlmScheduleTraceEvent =
  | {
      stage: "prompt_ready";
      endpoint: string;
      model: string;
      messageCount: number;
      originalCount?: number;
      batchCount?: number;
      promptPreview: string;
    }
  | {
      stage: "batch_progress";
      completed: number;
      total: number;
      failed: number;
    }
  | {
      stage: "response_received";
      status: number;
      durationMs: number;
      reasoning?: string;
      rawContent: string;
    }
  | {
      stage: "parsed";
      count: number;
      titles: string[];
    };

export interface ExistingScheduleContext {
  dateKey: string;
  timeStr: string;
  title: string;
  summary?: string;
  kind?: ScheduleKind;
  category?: ScheduleCategory;
  involvement?: ScheduleInvolvement;
  assignee?: string;
  status?: "confirmed" | "pending";
  originLabel?: string;
}

export interface LlmExtractorConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
  anchorDate?: string;
  /** 用户自定义身份、姓名、职称与补充提示词（随系统提示词一并送入大模型）。 */
  userProfile?: Partial<UserAiProfile>;
  /** 最大并发批次数，默认 3（绝大多数情况单批即可完成）。 */
  concurrency?: number;
  /** 单批最大消息数，默认 10000（适配百万上下文单次全量送入）。 */
  maxBatchMessages?: number;
  /** 单批最大字符数，默认 240000（约 30万–40万 tokens，留足百万上下文余量）。 */
  maxBatchChars?: number;
  /** 最大总批次数上限，默认 4（仅超大语料兜底切分）。 */
  maxBatches?: number;
  /** 单次请求超时毫秒数，默认 120000（适配大上下文推理耗时）。 */
  timeoutMs?: number;
  /** 最低置信度阈值，默认 0.75（宁缺毋滥，压低误报）。 */
  minConfidence?: number;
  /** 用户当前已有的日程与日志（用于避免重复提取，并作为输出排版风格参考）。 */
  existingSchedules?: ReadonlyArray<ExistingScheduleContext>;
  onTrace?: (event: LlmScheduleTraceEvent) => void;
}

const MARKETING_RE =
  /秒杀|神券|外卖|福利群|砍一刀|特价|领券|优惠券|拼多多|助力|转发抽奖|抽奖|红包封面|满减|立减|折扣|拼团|塔斯汀|瑞幸|美团|饿了么|宠粉|肯德基|麦当劳|蜜雪|直播间|带货|开服|停服维护|抽卡|皮肤|充值|菜鸟驿站|取件码|已签收|快递已|快递到达|支付成功|微信支付凭证|收款到账|转账已收款|验证码为|动态验证码|您的验证码/;

const OUTPUT_NOISE_RE =
  /快递|菜鸟|驿站|取件|外卖|抽奖|秒杀|优惠券|满减|开服|维护更新|直播间|皮肤|充值|拼多多|砍一刀|领红包|验证码|支付凭证/;

const PLACEHOLDER_ONLY_RE =
  /^(?:\[(?:图片|表情|动画表情|语音|视频|文件|撤回了一条消息|系统消息|红包|转账|位置|名片|链接|合并转发|通话|小程序|音乐|视频号)\]\s*)+$/;

const SYSTEM_EVENT_RE =
  /^(?:.*撤回了一条消息|.*拍了拍.*|.*邀请.*加入了群聊|.*通过扫描二维码加入群聊|.*修改群名为.*|以上是打招呼的内容|你已添加了.*|现在可以开始聊天了|开启了朋友验证.*|对方已成功接收文件.*|语音通话已结束.*|视频通话已结束.*)$/;

const SHORT_ACK_RE =
  /^(?:收到|好的|好哒|好滴|好嘞|好吧|行|行吧|可以|ok|OK|Okay|okay|1|2|3|\+1|嗯|嗯嗯|嗯呐|哦|哦哦|噢|啊|呀|谢谢|多谢|感谢|明白|了解|知道了|辛苦了|辛苦|太好了|没问题|哈哈+|呵呵+|嘿嘿+|嘻嘻+|牛|牛逼|厉害|666+|加油|早安|晚安|拜拜|再见|在吗|干嘛|咋了|没事|好的呢|收到啦|收到谢谢|👍|👌|🙏|😂|🤣|❤️|🎉)+[!！。.,，~～?？]*$/i;

const PURE_URL_RE = /^https?:\/\/\S+$/i;
const PURE_SYMBOL_OR_EMOJI_RE = /^[\s\p{P}\p{S}]+$/u;

const WEEKDAY_NAMES = ["星期日", "星期一", "星期二", "星期三", "星期四", "星期五", "星期六"] as const;
const SHORT_WEEKDAY = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"] as const;

export function redactPiiText(text: string): string {
  let phoneIdx = 0;
  let idIdx = 0;
  let mailIdx = 0;
  return text
    .replace(/(?<!\d)(\d{17}[\dXx])(?!\d)/g, () => `<ID_${++idIdx}>`)
    .replace(/(?<!\d)(1[3-9]\d{9})(?!\d)/g, () => `<PHONE_${++phoneIdx}>`)
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, () => `<EMAIL_${++mailIdx}>`);
}

function parseJsonArrayFromLlm(content: string): Array<Record<string, unknown>> {
  const trimmed = content.trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  const raw = fenced ? fenced[1]!.trim() : trimmed;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // 兜底：从包含前后解释文字的响应里截取最外层 JSON 数组或对象
    const arrStart = raw.indexOf("[");
    const arrEnd = raw.lastIndexOf("]");
    if (arrStart !== -1 && arrEnd > arrStart) {
      parsed = JSON.parse(raw.slice(arrStart, arrEnd + 1));
    } else {
      const objStart = raw.indexOf("{");
      const objEnd = raw.lastIndexOf("}");
      if (objStart !== -1 && objEnd > objStart) {
        parsed = JSON.parse(raw.slice(objStart, objEnd + 1));
      } else {
        return [];
      }
    }
  }
  if (Array.isArray(parsed)) {
    return parsed.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === "object"));
  }
  if (parsed && typeof parsed === "object") {
    const obj = parsed as Record<string, unknown>;
    for (const key of ["items", "schedules", "events", "data"]) {
      if (Array.isArray(obj[key])) {
        return (obj[key] as unknown[]).filter((x): x is Record<string, unknown> =>
          Boolean(x && typeof x === "object"),
        );
      }
    }
  }
  return [];
}

/** 格式化本地实时日期时间（含星期与时区偏移），辅助大语言模型推算相对时间。 */
export function formatLocalDateTime(date: Date): {
  dateStr: string;
  timeStr: string;
  weekday: string;
  tzOffset: string;
} {
  const pad = (n: number) => String(n).padStart(2, "0");
  const dateStr = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  const timeStr = `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
  const weekday = WEEKDAY_NAMES[date.getDay()] ?? "星期一";
  const offsetMin = -date.getTimezoneOffset();
  const sign = offsetMin >= 0 ? "+" : "-";
  const abs = Math.abs(offsetMin);
  const tzOffset = `UTC${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
  return { dateStr, timeStr, weekday, tzOffset };
}

/** 预先计算未来 14 天的日历对照表，消除大语言模型口算“下周三/大后天”的日期幻觉。 */
export function buildCalendarAnchorTable(anchorDateStr: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(anchorDateStr);
  const base = m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  const parts: string[] = [];
  for (let offset = 0; offset < 14; offset += 1) {
    const d = new Date(base.getFullYear(), base.getMonth(), base.getDate() + offset);
    const iso = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    const wd = SHORT_WEEKDAY[d.getDay()] ?? "周一";
    const prefix =
      offset === 0 ? "今天" : offset === 1 ? "明天" : offset === 2 ? "后天" : offset === 3 ? "大后天" : `+${offset}天`;
    parts.push(`${prefix}=${iso}(${wd})`);
  }
  return parts.join(" | ");
}

export interface IndexedSnippet {
  globalIndex: number;
  snippet: RawChatSnippet;
}

/**
 * 本地强清洗并按会话聚合（不做窄关键词剪枝，最大化保留完整对话上下文交给百万上下文大模型）：
 * - 剔除：空白/纯标点/纯表情、媒体与系统占位、撤回/拍一拍/入群系统消息、纯 URL 链接、
 *   营销/外卖/快递/游戏/支付/验证码噪声、无意义短水词（收到/好的/哈哈/1/+1 等）；
 * - 同会话内按时间正序排列，并对近期重复刷屏文本去重，保证每段对话完整连贯。
 */
export function prefilterAndClusterSnippets(
  messages: readonly RawChatSnippet[],
): IndexedSnippet[][] {
  const byConv = new Map<string, IndexedSnippet[]>();
  for (let i = 0; i < messages.length; i += 1) {
    const m = messages[i]!;
    const text = m.text.replace(/[\u200B-\u200D\uFEFF]/g, "").trim();
    if (!text) continue;
    if (MARKETING_RE.test(text)) continue;
    if (PLACEHOLDER_ONLY_RE.test(text)) continue;
    if (SYSTEM_EVENT_RE.test(text)) continue;
    if (PURE_URL_RE.test(text)) continue;
    if (PURE_SYMBOL_OR_EMOJI_RE.test(text)) continue;
    if (text.length <= 14 && SHORT_ACK_RE.test(text)) continue;

    const convKey = m.conversationId !== undefined ? `id:${m.conversationId}` : `${m.source}|${m.originLabel}`;
    let bucket = byConv.get(convKey);
    if (!bucket) {
      bucket = [];
      byConv.set(convKey, bucket);
    }
    bucket.push({ globalIndex: i, snippet: m });
  }

  const cleanedConvs: IndexedSnippet[][] = [];
  for (const list of byConv.values()) {
    list.sort((a, b) => a.snippet.tsSec - b.snippet.tsSec || a.globalIndex - b.globalIndex);
    const deduped: IndexedSnippet[] = [];
    const recentNorms: string[] = [];
    for (const item of list) {
      const norm = item.snippet.text.replace(/\s+/g, "").toLowerCase();
      if (recentNorms.includes(norm)) continue;
      deduped.push(item);
      recentNorms.push(norm);
      if (recentNorms.length > 8) recentNorms.shift();
    }
    if (deduped.length > 0) {
      cleanedConvs.push(deduped);
    }
  }

  return cleanedConvs;
}

function packChunksIntoBatches(
  chunks: readonly IndexedSnippet[][],
  maxBatchMessages: number,
  maxBatchChars: number,
): IndexedSnippet[][][] {
  const batches: IndexedSnippet[][][] = [];
  let curBatch: IndexedSnippet[][] = [];
  let curMsgs = 0;
  let curChars = 0;

  for (const chunk of chunks) {
    const chunkChars = chunk.reduce((sum, item) => sum + Math.min(item.snippet.text.length, 320) + 48, 0);
    if (
      curBatch.length > 0 &&
      (curMsgs + chunk.length > maxBatchMessages || curChars + chunkChars > maxBatchChars)
    ) {
      batches.push(curBatch);
      curBatch = [];
      curMsgs = 0;
      curChars = 0;
    }
    curBatch.push(chunk);
    curMsgs += chunk.length;
    curChars += chunkChars;
  }
  if (curBatch.length > 0) batches.push(curBatch);
  return batches;
}

function normalizeTitleKey(title: string): string {
  return title
    .toLowerCase()
    .replace(/[\s\-_.,，。、：:；;！!？?（）()【】[\]「」『』]/g, "")
    .slice(0, 32);
}

function fnv1aHex(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

function parseDateAndTimeToMs(
  dateStr: unknown,
  startTimeStr: unknown,
  legacyStartHour: unknown,
  fallbackAnchorDate: string,
  kind: ScheduleKind,
): { startAtMs: number; dateKey: string; allDay: boolean } {
  const dateMatch = typeof dateStr === "string" ? /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(dateStr.trim()) : null;
  const fallbackMatch = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(fallbackAnchorDate);
  const now = new Date();
  const y = dateMatch ? Number(dateMatch[1]) : fallbackMatch ? Number(fallbackMatch[1]) : now.getFullYear();
  const mo = dateMatch ? Number(dateMatch[2]) : fallbackMatch ? Number(fallbackMatch[2]) : now.getMonth() + 1;
  const d = dateMatch ? Number(dateMatch[3]) : fallbackMatch ? Number(fallbackMatch[3]) : now.getDate();

  const pad = (n: number) => String(n).padStart(2, "0");
  const dateKey = `${y}-${pad(mo)}-${pad(d)}`;

  const timeMatch =
    typeof startTimeStr === "string" ? /^(\d{1,2})[:：](\d{1,2})/.exec(startTimeStr.trim()) : null;
  if (timeMatch) {
    const hh = Math.max(0, Math.min(23, Number(timeMatch[1])));
    const mm = Math.max(0, Math.min(59, Number(timeMatch[2])));
    return { startAtMs: new Date(y, mo - 1, d, hh, mm, 0, 0).getTime(), dateKey, allDay: false };
  }

  if (legacyStartHour !== undefined && legacyStartHour !== null && legacyStartHour !== "") {
    const num = Number(legacyStartHour);
    if (Number.isFinite(num)) {
      const clamped = Math.max(0, Math.min(23.75, num));
      const hh = Math.floor(clamped);
      const mm = Math.round((clamped - hh) * 60);
      return { startAtMs: new Date(y, mo - 1, d, hh, mm, 0, 0).getTime(), dateKey, allDay: false };
    }
  }

  // 全天或未指定具体时刻：截止事项落在当天 18:00 便于排程提醒，其余默认 09:00
  const defaultHour = kind === "deadline" ? 18 : 9;
  return { startAtMs: new Date(y, mo - 1, d, defaultHour, 0, 0, 0).getTime(), dateKey, allDay: true };
}

function normalizeKind(raw: unknown): ScheduleKind {
  if (raw === "fixed_event" || raw === "deadline" || raw === "flexible_task" || raw === "course_anchor") {
    return raw;
  }
  return "flexible_task";
}

/** 强日程信号词（用于 L1 候选块价值打分，确保通知/截止/考试/会议优先于闲聊水群）。 */
const HIGH_SIGNAL_RE =
  /答辩|考试|测验|补考|面试|截止|截至|DDL|ddl|提交|上交|交作业|交材料|开会|组会|例会|班会|会议|讲座|汇报|排练|演出|体检|缴费|报名|集合|签到|改期|改到|推迟|提前|顺延|取消/;
const EXPLICIT_DATE_RE =
  /(?:\d{4}[-/.年]\d{1,2}[-/.月]\d{1,2})|(?:\d{1,2}\s*月\s*\d{1,2}\s*[日号]?)|(?<!\d)\d{1,2}[/.]\d{1,2}(?!\d)|下个月|本月底|月底|下下?周|下个星期/;
const EXPLICIT_TIME_RE =
  /(?:\d{1,2}|[一二两三四五六七八九十]{1,2})\s*(?:[:：]\s*\d{1,2}|点半?|时)/;
const NOTICE_STYLE_RE =
  /@所有人|【通知】|\[通知\]|各位同学|请大家|务必|准时|通知如下|附件|\[文件\]|\[图片\]/;

export function scoreChunkValue(chunk: readonly IndexedSnippet[], anchorEpochSec: number): number {
  let score = 0;
  let maxTs = 0;
  for (const { snippet } of chunk) {
    const t = snippet.text;
    if (snippet.tsSec > maxTs) maxTs = snippet.tsSec;
    if (EXPLICIT_DATE_RE.test(t)) score += 35;
    if (EXPLICIT_TIME_RE.test(t)) score += 20;
    if (HIGH_SIGNAL_RE.test(t)) score += 30;
    if (NOTICE_STYLE_RE.test(t)) score += 25;
  }
  // 近期消息加权（3 天内 +25，7 天内 +12）
  if (maxTs > 0 && anchorEpochSec > 0) {
    const ageDays = Math.max(0, (anchorEpochSec - maxTs) / 86400);
    if (ageDays <= 3) score += 25;
    else if (ageDays <= 7) score += 12;
  }
  return score;
}

function bigramSet(s: string): Set<string> {
  const out = new Set<string>();
  if (s.length <= 2) {
    if (s) out.add(s);
    return out;
  }
  for (let i = 0; i < s.length - 1; i += 1) {
    out.add(s.slice(i, i + 2));
  }
  return out;
}

function titleSimilarity(a: string, b: string): number {
  const ka = normalizeTitleKey(a);
  const kb = normalizeTitleKey(b);
  if (!ka || !kb) return 0;
  if (ka === kb || ka.includes(kb) || kb.includes(ka)) return 1;
  const sa = bigramSet(ka);
  const sb = bigramSet(kb);
  let inter = 0;
  for (const g of sa) {
    if (sb.has(g)) inter += 1;
  }
  const union = sa.size + sb.size - inter;
  return union > 0 ? inter / union : 0;
}

function formatBatchUserPrompt(
  batchChunks: readonly IndexedSnippet[][],
  live: ReturnType<typeof formatLocalDateTime>,
  anchorDate: string,
  calendarTable: string,
  existingSchedules?: ReadonlyArray<ExistingScheduleContext>,
): string {
  const sections = batchChunks.map((chunk) => {
    const origin = chunk[0]!.snippet.originLabel;
    const lines = chunk.map(({ globalIndex, snippet }) => {
      let msgStamp = "未知时间";
      if (snippet.tsSec > 0) {
        const d = new Date(snippet.tsSec * 1000);
        const msgTime = formatLocalDateTime(d);
        const wd = SHORT_WEEKDAY[d.getDay()] ?? "";
        msgStamp = `${msgTime.dateStr} ${wd} ${msgTime.timeStr.slice(0, 5)}`.trim();
      }
      const sender = snippet.isSelf
        ? "我"
        : snippet.senderName?.trim()
          ? snippet.senderName.trim().slice(0, 16)
          : "";
      const senderPart = sender ? ` ${sender}:` : "";
      const cleanText = redactPiiText(snippet.text).replace(/\r?\n+/g, " / ").slice(0, 420);
      return `[${globalIndex}] (${msgStamp})${senderPart} ${cleanText}`;
    });
    return `### 会话：${origin}\n${lines.join("\n")}`;
  });

  const existingBlock =
    existingSchedules && existingSchedules.length > 0
      ? `【用户已有日程与日志（共 ${Math.min(existingSchedules.length, 60)} 条：请参考其标题与摘要排版风格；相同事项且时间未改期请勿重复输出；若原消息明确改期/换地点则输出更新后的新日程）】\n${existingSchedules
          .slice(0, 60)
          .map((e) => {
            const kindPart = e.kind ? ` | ${e.kind}` : "";
            const statusPart = e.status === "pending" ? " | 待确认" : e.status === "confirmed" ? " | 已确认" : "";
            const summaryPart = e.summary && e.summary.trim() && e.summary.trim() !== e.title.trim() ? ` — ${e.summary.trim().slice(0, 80)}` : "";
            const originPart = e.originLabel ? `（来源：${e.originLabel}）` : "";
            return `- [${e.dateKey} ${e.timeStr}${kindPart}${statusPart}] ${e.title}${summaryPart}${originPart}`;
          })
          .join("\n")}\n`
      : "";

  return (
    `【今天是 ${anchorDate}（${live.weekday}）】当前实时时间：${live.dateStr} ${live.timeStr}（${live.weekday}，时区 ${live.tzOffset}）\n` +
    `未来14天日历对照：${calendarTable}\n` +
    existingBlock +
    `请结合完整上下文，只提取 ${anchorDate} 及之后的个人日程与待办。以下为强清洗后的全部有效对话（按会话时间正序）：\n${sections.join("\n\n")}`
  );
}

async function runWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let cursor = 0;
  const runners = Array.from({ length: Math.min(Math.max(1, limit), items.length) }, async () => {
    while (cursor < items.length) {
      const idx = cursor++;
      results[idx] = await worker(items[idx]!, idx);
    }
  });
  await Promise.all(runners);
  return results;
}

function buildSystemPrompt(
  live: ReturnType<typeof formatLocalDateTime>,
  anchorDate: string,
  anchorWeekday: string,
  userProfile?: Partial<UserAiProfile>,
): string {
  const profileSection = formatUserAiProfilePrompt(userProfile);
  const profileBlock = profileSection ? `${profileSection}\n\n` : "";
  return (
    `【重要时间基准】今天是 ${anchorDate}（${anchorWeekday}），当前本地时间 ${live.timeStr.slice(0, 5)}（时区 ${live.tzOffset}）。\n` +
    profileBlock +
    "你是【高精准度、宁缺毋滥】的个人日程与待办提取助手。你的核心原则是：**绝不误报**——只有同时满足以下 4 道门槛的真实事项才允许输出，拿不准的一律丢弃！\n" +
    "必须同时满足的 4 道门槛：\n" +
    "1. 【与我或我的职责相关】：必须是发给「我」的私聊明确约定、群里针对「全员/@所有人/各位同学/大家」或点名「我」（含上方自定义姓名/身份/职称）的正式通知、「我」明确答应/计划要做的事、需要「我」决定是否报名的正式活动通知，或结合「我」的身份/职务需要由「我」转发组织或指派他人执行的事项。严格排除：群里毫无关系的他人在约他们自己、新闻/公众号/转发卡片里的资讯、游戏活动/开服/维护、直播/带货、外卖/快递/物流通知、优惠券/抽奖/营销广告。\n" +
    "2. 【已敲定而非猜测】：必须是已经确定时间或明确要求提交/报名/参加/指派的事项。严格排除：纯疑问句（“明天开会吗？”“周末有空吗？”）、模糊意向/画饼（“改天吃饭”“有空再聊”“下周找时间看看”）、日常感慨/吐槽（“明天又要早起”“今晚熬夜”）、回忆过去的事情。\n" +
    `3. 【严格时间校验】：每条消息括号中的 (YYYY-MM-DD 周X HH:mm) 是消息发送时间。推算“今天/明天/后天/本周五/下周一”必须以该消息发送日期为基准，再对照今天（${anchorDate}）。凡是早于今天（${anchorDate}）的已过期旧事项，除非后文明确延期到 ${anchorDate} 及之后，一律不要输出。\n` +
    "4. 【改期/取消、防重与排版对齐】：同一会话内若后文改期/换地点，只输出最终生效的 1 条；若后文取消则不要输出（或标 status=\"cancelled\"）。若提供了【用户已有日程与日志】，请参考已有条目的标题简洁度与摘要排版风格；相同事项且时间未改期请勿重复输出。\n" +
    "核心分类规则（必须严格区分）：\n" +
    "A. 【日程 category=\"schedule\" vs 待办 category=\"todo\"】：\n" +
    "   - 日程（schedule）：当天**某一个具体时间段**需要做的事情，必须有明确开始时刻（如开会、答辩、上课、面试、活动、排练等；kind 通常为 fixed_event，allDay 为 false）。\n" +
    "   - 待办（todo）：当天需要做的事情，不绑定具体执行时间段（如交作业、提交材料、填表、办事、截止 DDL、弹性待办、全天任务；kind 为 deadline 或 flexible_task；若无具体截止时刻则 startTime 填 null、allDay 填 true）。\n" +
    "B. 【本人执行 involvement=\"self\" vs 需报名 involvement=\"signup\" vs 指派他人 involvement=\"delegate\"】：\n" +
    "   - self（本人）：需要用户本人亲自参加的日程或亲自完成的待办。\n" +
    "   - signup（需报名）：并非强制安排给用户本人，而是需要用户自行决定是否报名/可选参加的比赛、讲座、招募、志愿活动等。\n" +
    "   - delegate（指派他人）：结合用户自定义身份/姓名/职称判断，并非用户亲自干，而是需要用户转发通知、组织安排或指派给他人（如班委、同学、下属、团队成员）去执行的事项，或用户自己明确指派给别人去做的事项；此时请在 assignee 中写明指派对象或面向群体。\n" +
    "典型误报反例（以下均必须输出 []）：\n" +
    `   - 10天前消息“明天下午3点开会” → 实际日期早已早于 ${anchorDate}，过期不输出。\n` +
    "   - “周四晚上有空一起吃个饭吗？” → 仅询问未敲定，不输出。\n" +
    "   - 群里甲对乙说“@乙 你明天把钥匙带给我”（且与我及我的职责无关） → 不输出。\n" +
    "   - “菜鸟驿站提醒您快递已到达”“游戏周四更新维护”“转发抽红包” → 物流/游戏/广告，不输出。\n" +
    "   - “我上周五答辩完了好累” → 过去完成时，不输出。\n" +
    "输出要求：只输出严格合法的 JSON 数组（不要 Markdown 以外的解释）；没有完全符合 4 道门槛的事项时直接输出 []。置信度低于 0.75 的不要输出。\n" +
    "每项 JSON 字段：\n" +
    "- title (string): 简洁明确的标题（不含问号和冗余客套词，与已有日程风格保持一致）\n" +
    "- logSummary (string): 一句话摘要（包含地点、提交方式或关键要求，格式简洁规整）\n" +
    "- evidence (string): 从原消息中逐字摘录的 1 句核心依据（≤ 40 字，禁止脑补）\n" +
    "- date (string): 具体日期，严格格式 YYYY-MM-DD\n" +
    "- startTime (string|null): 24小时制开始/截止时刻 HH:mm，全天或未提及具体时刻填 null\n" +
    "- durationMin (integer): 预计时长分钟数（默认 60，截止事项/待办可填 30）\n" +
    "- allDay (boolean): 是否全天事项（待办未指明具体时刻时填 true）\n" +
    "- category (string): schedule（当天某具体时间段日程）| todo（当天待办/截止事项）\n" +
    "- kind (string): fixed_event（固定时间会议/考试/活动）| deadline（作业/材料/报名截止）| flexible_task（弹性待办）\n" +
    "- involvement (string): self（本人执行）| signup（需报名/可选参加）| delegate（指派他人/转发组织）\n" +
    "- assignee (string|null): 当 involvement 为 delegate 或 signup 时填写指派对象或面向群体（如“全班同学”“李四”），否则填 null\n" +
    "- status (string): confirmed | cancelled\n" +
    "- priority (integer): 1-5（考试/答辩/重要截止为 5，例会/提交为 4，一般事项为 3）\n" +
    "- confidence (number): 0-1 置信度（仅当证据确凿时给 ≥ 0.75）\n" +
    "- sourceIndex (integer): 最关键原消息的方括号编号 [N]"
  );
}

/** 调用用户配置的 OpenAI 兼容大语言模型识别日程与结构化日志（强清洗 + 百万上下文全量直出 + 已有日志参考）。 */
export async function extractSchedulesWithLlm(
  messages: readonly RawChatSnippet[],
  config: LlmExtractorConfig,
  fetchImpl: typeof fetch = fetch,
): Promise<EphemeralArrangedLogInput[]> {
  if (!config.baseUrl.trim() || !config.model.trim()) {
    throw new Error("请先在「API 设置」中配置大模型接口地址与模型");
  }
  if (messages.length === 0) return [];

  const cleanKey = assertAsciiApiKey(config.apiKey);
  const chunks = prefilterAndClusterSnippets(messages);
  if (chunks.length === 0) {
    config.onTrace?.({ stage: "parsed", count: 0, titles: [] });
    return [];
  }

  const now = new Date();
  const live = formatLocalDateTime(now);
  const anchorDate = config.anchorDate ?? live.dateStr;
  const anchorMatch = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(anchorDate);
  const anchorDateObj = anchorMatch
    ? new Date(Number(anchorMatch[1]), Number(anchorMatch[2]) - 1, Number(anchorMatch[3]))
    : now;
  const anchorWeekday = WEEKDAY_NAMES[anchorDateObj.getDay()] ?? live.weekday;
  const systemPrompt = buildSystemPrompt(live, anchorDate, anchorWeekday, config.userProfile);
  const calendarTable = buildCalendarAnchorTable(anchorDate);

  const maxBatchMessages = Math.max(5, config.maxBatchMessages ?? 10_000);
  const maxBatchChars = Math.max(800, config.maxBatchChars ?? 240_000);
  const maxBatches = Math.max(1, config.maxBatches ?? 4);
  const timeoutMs = Math.max(5_000, config.timeoutMs ?? 120_000);
  const concurrency = Math.max(1, Math.min(4, config.concurrency ?? 3));
  const minConfidence = config.minConfidence ?? 0.75;
  const maxFutureObj = new Date(anchorDateObj.getFullYear(), anchorDateObj.getMonth(), anchorDateObj.getDate() + 90);
  const pad2 = (n: number) => String(n).padStart(2, "0");
  const maxFutureDateKey = `${maxFutureObj.getFullYear()}-${pad2(maxFutureObj.getMonth() + 1)}-${pad2(maxFutureObj.getDate())}`;

  const anchorEpochSec = Math.floor(anchorDateObj.getTime() / 1000) + 12 * 3600;
  // 按会话高信号分与最新活跃时间排序，保留完整强清洗后的对话内容一次性送入百万上下文模型
  const orderedChunks = [...chunks].sort((a, b) => {
    const scoreDiff = scoreChunkValue(b, anchorEpochSec) - scoreChunkValue(a, anchorEpochSec);
    if (scoreDiff !== 0) return scoreDiff;
    const tsA = a[a.length - 1]?.snippet.tsSec ?? 0;
    const tsB = b[b.length - 1]?.snippet.tsSec ?? 0;
    return tsB - tsA;
  });
  const allBatches = packChunksIntoBatches(orderedChunks, maxBatchMessages, maxBatchChars);
  const batches = allBatches.slice(0, maxBatches);
  const filteredMsgCount = batches.reduce(
    (sum, batch) => sum + batch.reduce((s, c) => s + c.length, 0),
    0,
  );

  const endpoint = `${config.baseUrl.replace(/\/+$/, "")}/chat/completions`;
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (cleanKey) headers.Authorization = `Bearer ${cleanKey}`;

  const firstPrompt = formatBatchUserPrompt(
    batches[0]!,
    live,
    anchorDate,
    calendarTable,
    config.existingSchedules,
  );
  config.onTrace?.({
    stage: "prompt_ready",
    endpoint,
    model: config.model,
    messageCount: filteredMsgCount,
    originalCount: messages.length,
    batchCount: batches.length,
    promptPreview: firstPrompt.slice(0, 1200),
  });

  const startedAt = Date.now();
  const rawContents: string[] = [];
  const reasonings: string[] = [];
  const batchErrors: string[] = [];
  let lastStatus = 200;
  let completedBatches = 0;
  let failedBatches = 0;

  const requestBatchOnce = async (userPrompt: string): Promise<Array<Record<string, unknown>>> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetchImpl(endpoint, {
        method: "POST",
        headers,
        signal: controller.signal,
        body: JSON.stringify({
          model: config.model,
          temperature: 0.1,
          messages: [
            { role: "system", content: systemPrompt },
            { role: "user", content: userPrompt },
          ],
        }),
      });
      lastStatus = res.status;
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      const data = (await res.json()) as {
        choices?: Array<{ message?: { content?: string; reasoning_content?: string } }>;
      };
      const msgObj = data.choices?.[0]?.message;
      const content = msgObj?.content ?? "[]";
      rawContents.push(content);
      if (typeof msgObj?.reasoning_content === "string" && msgObj.reasoning_content.trim()) {
        reasonings.push(msgObj.reasoning_content.trim());
      }
      return parseJsonArrayFromLlm(content);
    } catch (err) {
      if (err instanceof Error && err.name === "AbortError") {
        throw new Error(`单批识别超时（>${Math.round(timeoutMs / 1000)}s）`);
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  };

  const batchRows = await runWithConcurrency(batches, concurrency, async (batch, batchIdx) => {
    const userPrompt =
      batchIdx === 0
        ? firstPrompt
        : formatBatchUserPrompt(batch, live, anchorDate, calendarTable, config.existingSchedules);
    let lastErr: unknown = null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const rows = await requestBatchOnce(userPrompt);
        completedBatches += 1;
        config.onTrace?.({
          stage: "batch_progress",
          completed: completedBatches,
          total: batches.length,
          failed: failedBatches,
        });
        return rows;
      } catch (err) {
        lastErr = err;
        const msg = err instanceof Error ? err.message : String(err);
        // 鉴权/配置类 4xx（非 429）直接终止重试
        if (/HTTP 4(?:0[0-8]|1\d|2[0-8])/.test(msg)) break;
        if (attempt === 0) {
          await new Promise((r) => setTimeout(r, 600));
        }
      }
    }
    failedBatches += 1;
    completedBatches += 1;
    batchErrors.push(lastErr instanceof Error ? lastErr.message : String(lastErr));
    config.onTrace?.({
      stage: "batch_progress",
      completed: completedBatches,
      total: batches.length,
      failed: failedBatches,
    });
    return [] as Array<Record<string, unknown>>;
  });

  if (failedBatches === batches.length && batchErrors.length > 0) {
    throw new Error(`大模型日程识别失败（${batchErrors[0]}）`);
  }

  const durationMs = Date.now() - startedAt;
  config.onTrace?.({
    stage: "response_received",
    status: lastStatus,
    durationMs,
    reasoning: reasonings.length > 0 ? reasonings.join("\n---\n").slice(0, 2000) : undefined,
    rawContent: rawContents.join("\n").slice(0, 2000),
  });

  // 按稳定指纹去重并映射为标准排程输入
  const deduped = new Map<string, EphemeralArrangedLogInput>();
  for (const rows of batchRows) {
    for (const row of rows) {
      if (row.status === "cancelled") continue;
      if (row.confidence !== undefined && Number.isFinite(Number(row.confidence))) {
        if (Number(row.confidence) < minConfidence) continue;
      }

      const title = String(row.title || "").trim().slice(0, 120);
      if (!title) continue;
      // 过滤纯疑问句标题与快递/广告/游戏类误报
      if (/[？?]$/.test(title)) continue;
      const logSummaryPreview = String(row.logSummary || title).trim();
      if (OUTPUT_NOISE_RE.test(title) || OUTPUT_NOISE_RE.test(logSummaryPreview)) continue;

      const srcIdx = Number(row.sourceIndex);
      const origin =
        Number.isInteger(srcIdx) && srcIdx >= 0 && srcIdx < messages.length ? messages[srcIdx]! : messages[0]!;
      const kind = normalizeKind(row.kind);
      const { startAtMs, dateKey, allDay } = parseDateAndTimeToMs(
        row.date,
        row.startTime,
        row.startHour,
        anchorDate,
        kind,
      );
      // 过滤掉早于今天的已过期历史日程，以及超过 90 天的异常幻觉日期
      if (dateKey < anchorDate || dateKey > maxFutureDateKey) continue;
      const resolvedAllDay = typeof row.allDay === "boolean" ? row.allDay : allDay;
      const rawCategory =
        row.category === "schedule" || row.category === "todo" ? (row.category as ScheduleCategory) : undefined;
      const category = resolveScheduleCategory({
        category: rawCategory,
        kind,
        allDay: resolvedAllDay,
      });
      const involvement = normalizeScheduleInvolvement(row.involvement);
      const assignee =
        typeof row.assignee === "string" && row.assignee.trim() ? row.assignee.trim().slice(0, 60) : undefined;
      const durationMin = Math.max(15, Math.min(480, Math.round(Number(row.durationMin ?? (kind === "deadline" ? 30 : 60)))));
      const priority = Math.max(1, Math.min(5, Math.round(Number(row.priority ?? 3))));
      const logSummary = String(row.logSummary || title).trim().slice(0, 120);

      const dedupKey = `${dateKey}|${normalizeTitleKey(title)}`;
      const logId = `llm_${dateKey.replace(/-/g, "")}_${fnv1aHex(`${origin.originLabel}|${dedupKey}`)}`;
      const candidate: EphemeralArrangedLogInput = {
        logId,
        originLabel: origin.originLabel,
        title,
        logSummary,
        startAtMs,
        endAtMs: startAtMs + durationMin * 60_000,
        priority,
        source: origin.source,
        kind,
        category,
        involvement,
        assignee,
        allDay: resolvedAllDay,
        deadlineAtMs: kind === "deadline" ? startAtMs : undefined,
      };

      const existing = deduped.get(dedupKey);
      if (!existing || candidate.priority > existing.priority || candidate.logSummary.length > existing.logSummary.length) {
        deduped.set(dedupKey, candidate);
      }
    }
  }

  // 跨群转发模糊去重：同一天 ±30 分钟内且标题相似度 ≥ 0.55 视为同一日程，保留优先级更高/摘要更完整的一条
  const merged: EphemeralArrangedLogInput[] = [];
  for (const item of [...deduped.values()].sort((a, b) => b.priority - a.priority || b.logSummary.length - a.logSummary.length)) {
    const dupIdx = merged.findIndex(
      (kept) =>
        Math.abs(kept.startAtMs - item.startAtMs) <= 30 * 60_000 &&
        titleSimilarity(kept.title, item.title) >= 0.55,
    );
    if (dupIdx === -1) {
      merged.push(item);
    }
  }

  const mapped = merged.sort((a, b) => a.startAtMs - b.startAtMs || b.priority - a.priority);
  config.onTrace?.({
    stage: "parsed",
    count: mapped.length,
    titles: mapped.map((m) => m.title),
  });

  return mapped;
}
