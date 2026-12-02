import { create } from "zustand";
import { localStore } from "../lib/localStore/idb.js";

const STORAGE_KEY = "heming.tokenUsage";
const MAX_RECORDS = 5000;

export interface UsageRecord {
  model: string;
  /**
   * 本轮 token 用量。`null` = 该轮供应商**未上报**（不是 0）。
   * 为什么照样写一条记录：不写的话界面只能显示 0，分不清「真的用了 0」与「没数据」；
   * 写下来，界面才有素材说出「未上报」。老记录都是数字，读回照旧。
   */
  tokens: number | null;
  at: string;
  /**
   * 真正答话的那个连接（d.48 路由组）。缺省 = 记账时还不知道是谁答的
   * （单连接旧记录、以及供应商没上报用量的运行）。
   * 为什么要有：路由组下绑的是 `route.<gid>` 合成档，记在合成档上会把
   * 「哪个 Key 花的钱」这件事彻底糊掉——Key 不同，价目与额度也不同。
   */
  profileId?: string;
  /** 连接名快照（档案删了也认得出这条记录花在哪）。 */
  profileLabel?: string;
  /**
   * 提示词规模（含前缀缓存的读/写部分）。有它才能按参考价计价；
   * 供应商没拆出来就不写（估算宁可缺，不要拿总量猜比例）。
   */
  input?: number;
  /** 生成部分（completion / output tokens）。 */
  output?: number;
  /**
   * 这次运行属于哪个会话 / 哪一回合（P0-T2）。
   * 为什么要记：只有「一共花了多少」没法回答「这一句话为什么这么贵」；
   * 会话与 stream 是 agent 运行的最小可归因单位（一个 stream = 一次 mention 的完整回合）。
   * 老记录没有这两个字段，读回照旧，过滤时视为「归不到具体会话」。
   */
  conversationId?: string;
  streamId?: string;
}

/** 记账时能附上的归属信息（都是可选：老调用方一个字都不用改）。 */
export interface UsageMeta {
  profileId?: string;
  profileLabel?: string;
  input?: number;
  output?: number;
  conversationId?: string;
  streamId?: string;
}

/** 是否已上报：只有数字才参与求和（老数据也都是数字）。 */
function reportedTokens(r: UsageRecord): number | null {
  return typeof r.tokens === "number" ? r.tokens : null;
}

/**
 * 某个会话的用量记录（按时间正序，原样保留）。
 *
 * 老记录没有 `conversationId`：它们归不到任何会话，按「查不到」处理——
 * 宁可少列，也不要把别的会话的钱算到这一句上（钱的账不能猜）。
 */
export function recordsForConversation(
  records: UsageRecord[],
  conversationId: string,
): UsageRecord[] {
  if (!conversationId) return [];
  return records.filter((r) => r.conversationId === conversationId);
}

/** 某个回合（stream）的用量记录。同样只认显式带 streamId 的账。 */
export function recordsForStream(records: UsageRecord[], streamId: string): UsageRecord[] {
  if (!streamId) return [];
  return records.filter((r) => r.streamId === streamId);
}

/**
 * 一组记录的用量合计：已上报的分开累加，未上报单独计数（不猜 0）。
 *
 * 前缀缓存的读/写**不在这里**：它属于回合级链路日志（rollout `turn_end.usage`），
 * 记账只回答「花了多少」，缓存命中率看回放/评测报告（同一份数据两个口径，别混）。
 */
export function totalsOf(records: UsageRecord[]): {
  total: number;
  input: number;
  output: number;
  runs: number;
  unreported: number;
} {
  const out = { total: 0, input: 0, output: 0, runs: 0, unreported: 0 };
  for (const r of records) {
    out.runs++;
    const tokens = reportedTokens(r);
    if (tokens === null) {
      out.unreported++;
      continue;
    }
    out.total += tokens;
    out.input += r.input ?? 0;
    out.output += r.output ?? 0;
  }
  return out;
}

export function monthKeyOf(iso: string): string {
  const d = new Date(iso);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}

export function dayKeyOf(iso: string): string {
  const d = new Date(iso);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(
    d.getDate(),
  ).padStart(2, "0")}`;
}

/**
 * 「少用优先」的半衰期（magpie `usageHalfLife`）：1 小时前的用量按一半计。
 *
 * 为什么要有衰减：没有衰减的话，月初用掉的量会压着整个月不再被选，
 * 而供应商的限流/配额窗口通常是短周期的。magpie 在网关里按半衰计数，
 * 这里用**记录时间戳**做同样的衰减（数据来源不同，口径对齐）。
 */
export const USAGE_HALF_LIFE_MS = 60 * 60_000;

/**
 * 某个「连接×模型」在指定月份的已上报 token 合计（未上报的轮不计，不猜 0）。
 * 只认带 `profileId` 的账——归不到具体连接的量不能拿来给连接排序。
 */
export function monthTokensOf(
  records: UsageRecord[],
  profileId: string,
  model: string,
  monthKey: string,
): number {
  let total = 0;
  for (const r of records) {
    if (r.profileId !== profileId || r.model !== model) continue;
    if (monthKeyOf(r.at) !== monthKey) continue;
    const tokens = reportedTokens(r);
    if (tokens !== null) total += tokens;
  }
  return total;
}

/**
 * `usage` 档的排序键：本月用量按 1 小时半衰计权后求和（越小越「少用」）。
 *
 * 与 magpie 的偏离（写清楚是为了将来别当成 bug）：
 * - magpie 在自己的内存里累加并让计数随时间衰减；本仓的用量是**已落盘的历史记录**，
 *   只能用记录时间戳回算衰减——语义相同，粒度粗一点（记录级，不是请求级）；
 * - 时间戳读不出来的老记录无法判断年龄，按「整月口径」原样计入（不衰减），
 *   宁可高估它的用量、也不假装知道它是什么时候花的。
 * - 没有记录的候选算 0（从没用过 = 最该先试），与 magpie 新账号同义。
 */
export function decayedMonthTokensOf(
  records: UsageRecord[],
  profileId: string,
  model: string,
  now = Date.now(),
  halfLifeMs = USAGE_HALF_LIFE_MS,
): number {
  const monthKey = monthKeyOf(new Date(now).toISOString());
  let total = 0;
  for (const r of records) {
    if (r.profileId !== profileId || r.model !== model) continue;
    const tokens = reportedTokens(r);
    if (tokens === null) continue;
    const at = Date.parse(r.at);
    if (!Number.isFinite(at)) {
      total += tokens; // 月汇总口径兜底：无法判龄，按整月计
      continue;
    }
    if (monthKeyOf(r.at) !== monthKey) continue;
    total += tokens * 0.5 ** (Math.max(0, now - at) / halfLifeMs);
  }
  return total;
}

/**
 * 本月已过时间比例（0,1]，`pace` 档的分母。
 *
 * 下限取「一个月的一毫秒分之一」而不是 0：月初除零会得到 Infinity，
 * 排序里出现 Infinity 比较虽然还能用，但界面上解释不清；给一个极小值即可，
 * 反正所有候选同除一个分母，顺序不受影响。
 */
export function monthElapsedFraction(now = Date.now()): number {
  const d = new Date(now);
  const start = new Date(d.getFullYear(), d.getMonth(), 1).getTime();
  const end = new Date(d.getFullYear(), d.getMonth() + 1, 1).getTime();
  if (!(end > start)) return 1;
  const raw = (now - start) / (end - start);
  return Math.min(1, Math.max(1 / (end - start), raw));
}

export function summarizeMonth(
  records: UsageRecord[],
  monthKey: string,
): { total: number; byModel: Record<string, number>; missing: number } {
  let total = 0;
  let missing = 0;
  const byModel: Record<string, number> = {};
  for (const r of records) {
    if (monthKeyOf(r.at) !== monthKey) continue;
    const tokens = reportedTokens(r);
    if (tokens === null) {
      missing++; // 未上报单独计数，不参与求和
      continue;
    }
    total += tokens;
    byModel[r.model] = (byModel[r.model] ?? 0) + tokens;
  }
  return { total, byModel, missing };
}

export function daysOfMonth(monthKey: string): string[] {
  const [year, month] = monthKey.split("-").map(Number);
  const count = new Date(year, month, 0).getDate();
  return Array.from({ length: count }, (_, i) => `${monthKey}-${String(i + 1).padStart(2, "0")}`);
}

export function dailyTotals(
  records: UsageRecord[],
  monthKey: string,
): { day: string; total: number; byModel: Record<string, number>; missing: number }[] {
  const byDay = new Map<string, { total: number; byModel: Record<string, number>; missing: number }>();
  for (const r of records) {
    if (monthKeyOf(r.at) !== monthKey) continue;
    const day = dayKeyOf(r.at);
    const entry = byDay.get(day) ?? { total: 0, byModel: {}, missing: 0 };
    const tokens = reportedTokens(r);
    if (tokens === null) {
      entry.missing++;
    } else {
      entry.total += tokens;
      entry.byModel[r.model] = (entry.byModel[r.model] ?? 0) + tokens;
    }
    byDay.set(day, entry);
  }
  return daysOfMonth(monthKey).map((day) => {
    const hit = byDay.get(day);
    return { day, total: hit?.total ?? 0, byModel: hit?.byModel ?? {}, missing: hit?.missing ?? 0 };
  });
}

/** 近 30 个自然日（含今天）逐日合计：零值天不跳过；本地时区。 */
export function last30DaysTotals(
  records: UsageRecord[],
  now: Date = new Date(),
): { day: string; total: number; missing: number }[] {
  const byDay = new Map<string, { total: number; missing: number }>();
  for (const r of records) {
    const day = dayKeyOf(r.at);
    const entry = byDay.get(day) ?? { total: 0, missing: 0 };
    const tokens = reportedTokens(r);
    if (tokens === null) entry.missing++;
    else entry.total += tokens;
    byDay.set(day, entry);
  }
  const days: { day: string; total: number; missing: number }[] = [];
  for (let i = 29; i >= 0; i--) {
    const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - i);
    const day = dayKeyOf(d.toISOString());
    const hit = byDay.get(day);
    days.push({ day, total: hit?.total ?? 0, missing: hit?.missing ?? 0 });
  }
  return days;
}

/** 相对 max 的 5 档热度：0=无，1 ≤25%，2 ≤50%，3 ≤75%，4 其余。 */
export function heatLevel(total: number, max: number): 0 | 1 | 2 | 3 | 4 {
  if (total <= 0 || max <= 0) return 0;
  const ratio = total / max;
  if (ratio <= 0.25) return 1;
  if (ratio <= 0.5) return 2;
  if (ratio <= 0.75) return 3;
  return 4;
}

/** 一个「连接×模型」在本期里的用量汇总（d.48 路由组的账本视图）。 */
export interface ProfileUsage {
  profileId: string;
  profileLabel: string;
  model: string;
  total: number;
  /** 提示词规模合计（只在供应商上报过拆分时才有值累进来）。 */
  input: number;
  output: number;
  /** 记了多少轮（含未上报的轮）。 */
  runs: number;
  /** 其中未上报的轮数。 */
  unreported: number;
  lastAt: string;
}

/**
 * 按「连接×模型」聚合用量。
 *
 * 只统计**写了 profileId** 的记录：路由组的账要落到具体 Key 上才有意义
 * （不同 Key 价目与额度都不同），而单连接旧记录根本不知道是谁答的，归进去反而骗人。
 * `monthKey` 缺省 = 全部历史。同一连接换了模型会分成两档（价目按模型查）。
 */
export function byProfileModel(
  records: UsageRecord[],
  monthKey?: string,
): ProfileUsage[] {
  const by = new Map<string, ProfileUsage>();
  for (const r of records) {
    if (!r.profileId) continue;
    if (monthKey && monthKeyOf(r.at) !== monthKey) continue;
    const key = `${r.profileId}\u0000${r.model}`;
    const cur: ProfileUsage = by.get(key) ?? {
      profileId: r.profileId,
      profileLabel: r.profileLabel || r.profileId,
      model: r.model,
      total: 0,
      input: 0,
      output: 0,
      runs: 0,
      unreported: 0,
      lastAt: r.at,
    };
    cur.profileLabel = r.profileLabel || cur.profileLabel;
    cur.runs++;
    const tokens = reportedTokens(r);
    if (tokens === null) cur.unreported++;
    else cur.total += tokens;
    if (typeof r.input === "number") cur.input += r.input;
    if (typeof r.output === "number") cur.output += r.output;
    if (r.at > cur.lastAt) cur.lastAt = r.at;
    by.set(key, cur);
  }
  return [...by.values()].sort((a, b) => b.total - a.total || a.profileLabel.localeCompare(b.profileLabel));
}

function load(): UsageRecord[] {
  try {
    const raw = localStore.getItem(STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as { records?: UsageRecord[] };
      return Array.isArray(parsed.records) ? parsed.records : [];
    }
  } catch {
    /* 损坏数据回退空日志 */
  }
  return [];
}

function save(records: UsageRecord[]): void {
  // 存不下（隐私模式/quota 满）不能让记账本身失败：与其他 store 的降级口径一致，
  // 落盘失败就只在本次会话生效，内存状态照常更新（调用方在前面会 set）。
  try {
    localStore.setItem(STORAGE_KEY, JSON.stringify({ records }));
  } catch {
    /* 存不下就只在本次会话生效 */
  }
}

interface TokenState {
  quota: number;
  records: UsageRecord[];
  /** 记一轮**已上报**的用量（`meta` 可选：既有调用/测试不受影响）。 */
  record: (model: string, tokens: number, at?: string, meta?: UsageMeta) => void;
  /** 记一轮**未上报**（`tokens:null`）：界面据此说「未上报」而不是「用了 0」。 */
  recordUnreported: (model: string, at?: string, meta?: UsageMeta) => void;
  reset: () => void;
}

export const useTokenUsageStore = create<TokenState>((set, get) => ({
  quota: 3_000_000,
  records: load(),
  record(model, tokens, at, meta) {
    const next = [
      ...get().records,
      { model, tokens, at: at ?? new Date().toISOString(), ...(meta ?? {}) },
    ].slice(-MAX_RECORDS);
    save(next);
    set({ records: next });
  },
  recordUnreported(model, at, meta) {
    const next = [
      ...get().records,
      { model, tokens: null, at: at ?? new Date().toISOString(), ...(meta ?? {}) },
    ].slice(-MAX_RECORDS);
    save(next);
    set({ records: next });
  },
  reset() {
    save([]);
    set({ records: [] });
  },
}));
