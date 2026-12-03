/**
 * 独立日程与极简时间轴状态库：
 * - 将日程从画桌看板彻底解耦，避免高频微信/QQ 日程淹没项目流程图；
 * - 支持多团队与个人日程聚合、跨团队时间冲突检测、空闲时段计算、AI 待确认收件箱；
 * - 支持按需将某条大日程「转到看板」创建关联卡片，保持双向克制联动。
 */

import { create } from "zustand";
import {
  normalizeScheduleInvolvement,
  resolveScheduleCategory,
  type CourseSlotInput,
  type EphemeralArrangedLogInput,
  type ScheduleCategory,
  type ScheduleInvolvement,
  type ScheduleKind,
  type ScheduleSource,
} from "../lib/blueprint/scheduleEngine.js";
import {
  defaultSemesterConfig,
  expandCoursesInWeb,
  type ParsedCourse,
  type SemesterConfig,
} from "../lib/timetable/weeks.js";

export type TimelineEventStatus = "confirmed" | "pending";
export type TimelineScopeFilter = "all" | "current";
export type TimelineInvolvementFilter = "all" | ScheduleInvolvement;

/** 从灵动岛日程/待办面板拖拽卡片到画桌生成万能卡的 MIME 类型。 */
export const SCHEDULE_CARD_DRAG_MIME = "application/x-heming-schedule-card";

export interface TimelineEvent {
  id: string;
  title: string;
  summary: string;
  startAtMs: number;
  endAtMs: number;
  kind: ScheduleKind;
  /** 日程（具体时间段）或待办（当天事项）。旧数据缺省时由 resolveScheduleCategory 兼容推断。 */
  category?: ScheduleCategory;
  /** 参与归属：本人执行 / 需报名 / 指派他人。缺省视为 self。 */
  involvement?: ScheduleInvolvement;
  /** 指派对象或面向群体（如：全班同学、李四）。 */
  assignee?: string;
  source: ScheduleSource | "team";
  originLabel: string;
  scope: "personal" | "team";
  teamId?: string;
  teamName?: string;
  priority: 1 | 2 | 3 | 4 | 5;
  allDay?: boolean;
  done?: boolean;
  status: TimelineEventStatus;
  linkedNodeId?: string;
  updatedAt: number;
}

export interface AddManualEventInput {
  title: string;
  summary?: string;
  dateStr: string;
  startTime: string;
  durationMin: number;
  kind: ScheduleKind;
  category?: ScheduleCategory;
  involvement?: ScheduleInvolvement;
  assignee?: string;
  allDay?: boolean;
  scope: "personal" | "team";
  teamId?: string;
  teamName?: string;
}

interface PersistedScheduleState {
  events: TimelineEvent[];
  dismissedIds: string[];
}

const STORAGE_KEY = "heming.schedule.v1";

function loadPersisted(): PersistedScheduleState {
  if (typeof window === "undefined") return { events: [], dismissedIds: [] };
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return { events: [], dismissedIds: [] };
    const parsed = JSON.parse(raw) as Partial<PersistedScheduleState>;
    const events = Array.isArray(parsed.events)
      ? parsed.events.filter((e): e is TimelineEvent => Boolean(e && typeof e.id === "string" && typeof e.startAtMs === "number"))
      : [];
    const dismissedIds = Array.isArray(parsed.dismissedIds)
      ? parsed.dismissedIds.filter((id): id is string => typeof id === "string").slice(-500)
      : [];
    return { events, dismissedIds };
  } catch {
    return { events: [], dismissedIds: [] };
  }
}

function savePersisted(events: TimelineEvent[], dismissedIds: string[]): void {
  if (typeof window === "undefined") return;
  try {
    const payload: PersistedScheduleState = {
      events: events.slice(-1600),
      dismissedIds: dismissedIds.slice(-500),
    };
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(payload));
  } catch {
    /* 忽略隐私模式或配额溢出 */
  }
}

export function toLocalDateKey(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export function formatClock(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function shiftDateKey(dateKey: string, deltaDays: number): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateKey);
  const base = m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : new Date();
  base.setDate(base.getDate() + deltaDays);
  return toLocalDateKey(base.getTime());
}

const WEEKDAY_SHORT = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"] as const;

export function formatDateHeading(dateKey: string, todayKey: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateKey);
  if (!m) return dateKey;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  const wd = WEEKDAY_SHORT[d.getDay()] ?? "周一";
  const mmdd = `${m[2]}-${m[3]}`;
  if (dateKey === todayKey) return `今天 · ${mmdd} ${wd}`;
  if (dateKey === shiftDateKey(todayKey, 1)) return `明天 · ${mmdd} ${wd}`;
  if (dateKey === shiftDateKey(todayKey, -1)) return `昨天 · ${mmdd} ${wd}`;
  return `${mmdd} ${wd}`;
}

export interface DayTimelineSlice {
  /** 当天所有待办（不绑定具体执行时间段，含截止 DDL、弹性待办、全天待办）。 */
  todos: TimelineEvent[];
  /** 当天截止 DDL 子集（兼容旧调用方）。 */
  deadlines: TimelineEvent[];
  /** 当天有明确时间段的日程（会议、课表、活动等，参与冲突检测与空闲时段计算）。 */
  timedEvents: TimelineEvent[];
  pendingAll: TimelineEvent[];
  conflictIds: Set<string>;
}

/** 筛选指定日期的个人待办与日程时间轴数据，并仅对具体时间段日程检测冲突。 */
export function selectDayTimeline(
  events: readonly TimelineEvent[],
  dateKey: string,
  _scopeFilter: TimelineScopeFilter = "all",
  _activeScope: "personal" | "team" = "personal",
  _activeTeamId = "",
  involvementFilter: TimelineInvolvementFilter = "all",
): DayTimelineSlice {
  const isPersonal = (ev: TimelineEvent) => ev.scope === "personal";
  const matchesInvolvement = (ev: TimelineEvent) =>
    involvementFilter === "all" || normalizeScheduleInvolvement(ev.involvement) === involvementFilter;

  const pendingAll = events
    .filter((ev) => ev.status === "pending" && isPersonal(ev) && matchesInvolvement(ev))
    .sort((a, b) => a.startAtMs - b.startAtMs || b.priority - a.priority);

  const dayConfirmed = events
    .filter(
      (ev) =>
        ev.status === "confirmed" &&
        isPersonal(ev) &&
        matchesInvolvement(ev) &&
        toLocalDateKey(ev.startAtMs) === dateKey,
    )
    .sort((a, b) => a.startAtMs - b.startAtMs || a.endAtMs - b.endAtMs);

  const todos = dayConfirmed
    .filter((ev) => resolveScheduleCategory(ev) === "todo")
    .sort((a, b) => {
      const doneDiff = Number(Boolean(a.done)) - Number(Boolean(b.done));
      if (doneDiff !== 0) return doneDiff;
      const ddlDiff = Number(b.kind === "deadline") - Number(a.kind === "deadline");
      if (ddlDiff !== 0) return ddlDiff;
      if (a.startAtMs !== b.startAtMs) return a.startAtMs - b.startAtMs;
      return b.priority - a.priority;
    });
  const deadlines = todos.filter((ev) => ev.kind === "deadline");
  const timedEvents = dayConfirmed.filter((ev) => resolveScheduleCategory(ev) === "schedule");

  const conflictIds = new Set<string>();
  const activeTimed = timedEvents.filter((ev) => !ev.done);
  for (let i = 0; i < activeTimed.length; i += 1) {
    for (let j = i + 1; j < activeTimed.length; j += 1) {
      const a = activeTimed[i]!;
      const b = activeTimed[j]!;
      if (a.startAtMs < b.endAtMs && b.startAtMs < a.endAtMs) {
        conflictIds.add(a.id);
        conflictIds.add(b.id);
      }
    }
  }

  return { todos, deadlines, timedEvents, pendingAll, conflictIds };
}

export interface FreeGap {
  startAtMs: number;
  endAtMs: number;
  durationMin: number;
}

/** 计算当天 08:00–22:00 之间 >= 30 分钟的空闲时段。 */
export function computeFreeGaps(timedEvents: readonly TimelineEvent[], dateKey: string): FreeGap[] {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateKey);
  if (!m) return [];
  const y = Number(m[1]);
  const mo = Number(m[2]) - 1;
  const d = Number(m[3]);
  const dayStart = new Date(y, mo, d, 8, 0, 0, 0).getTime();
  const dayEnd = new Date(y, mo, d, 22, 0, 0, 0).getTime();

  const busy = timedEvents
    .filter((ev) => !ev.done && ev.endAtMs > dayStart && ev.startAtMs < dayEnd)
    .map((ev) => ({ start: Math.max(dayStart, ev.startAtMs), end: Math.min(dayEnd, ev.endAtMs) }))
    .sort((a, b) => a.start - b.start);

  const gaps: FreeGap[] = [];
  let cursor = dayStart;
  for (const b of busy) {
    if (b.start - cursor >= 30 * 60_000) {
      gaps.push({
        startAtMs: cursor,
        endAtMs: b.start,
        durationMin: Math.round((b.start - cursor) / 60_000),
      });
    }
    cursor = Math.max(cursor, b.end);
  }
  if (dayEnd - cursor >= 30 * 60_000 && busy.length > 0) {
    gaps.push({
      startAtMs: cursor,
      endAtMs: dayEnd,
      durationMin: Math.round((dayEnd - cursor) / 60_000),
    });
  }
  return gaps;
}

export interface UpcomingSummary {
  event: TimelineEvent;
  minutesUntil: number;
  ongoing: boolean;
}

/** 为灵动岛中岛胶囊计算下一条（或正在进行的）本人时间段日程与倒计时。 */
export function selectNextUpcomingEvent(events: readonly TimelineEvent[], nowMs: number): UpcomingSummary | null {
  const horizonMs = nowMs + 24 * 3600_000;
  const candidates = events
    .filter(
      (ev) =>
        ev.scope === "personal" &&
        ev.status === "confirmed" &&
        !ev.done &&
        resolveScheduleCategory(ev) === "schedule" &&
        normalizeScheduleInvolvement(ev.involvement) === "self" &&
        ev.endAtMs > nowMs &&
        ev.startAtMs <= horizonMs,
    )
    .sort((a, b) => a.startAtMs - b.startAtMs || b.priority - a.priority);

  const first = candidates[0];
  if (!first) return null;
  const ongoing = first.startAtMs <= nowMs && first.endAtMs > nowMs;
  const minutesUntil = ongoing
    ? Math.max(1, Math.round((first.endAtMs - nowMs) / 60_000))
    : Math.max(0, Math.round((first.startAtMs - nowMs) / 60_000));
  return { event: first, minutesUntil, ongoing };
}

export interface UpdateScheduleEventPatch {
  title?: string;
  summary?: string;
  dateStr?: string;
  startTime?: string;
  durationMin?: number;
  kind?: ScheduleKind;
  category?: ScheduleCategory;
  involvement?: ScheduleInvolvement;
  assignee?: string;
  priority?: 1 | 2 | 3 | 4 | 5;
  allDay?: boolean;
  done?: boolean;
  status?: TimelineEventStatus;
}

export interface ScheduleStoreState {
  events: TimelineEvent[];
  dismissedIds: string[];
  selectedDateKey: string;
  scopeFilter: TimelineScopeFilter;
  /** 用户自主选择的日程识别模型 ID（空串表示默认取 API 模型列表第一个）。 */
  scheduleModelId: string;
  /** 上次成功识别的消息最大时间戳（秒），用于增量快速提取。0 表示尚未同步过。 */
  lastSyncCursorTs: number;
  /** 后台定时静默同步间隔（分钟）：0 表示关闭，支持 15 / 30 / 60，-1 表示每天指定时间。 */
  autoSyncIntervalMin: number;
  /** 每天指定同步时刻（HH:mm，如 "08:30"），当 autoSyncIntervalMin === -1 时生效。 */
  autoSyncDailyTime: string;
  /** 学期教学周基准配置（设第 1 周或某天所在周推算），未设置时为 null。 */
  semesterConfig: SemesterConfig | null;
  /** 已识别/保存的课程模板列表，用于调整首周/单双周后一键重排全学期。 */
  savedCourses: ParsedCourse[];
  setSelectedDateKey: (dateKey: string) => void;
  setScopeFilter: (filter: TimelineScopeFilter) => void;
  setScheduleModelId: (modelId: string) => void;
  setLastSyncCursorTs: (tsSec: number) => void;
  resetSyncCursor: () => void;
  setAutoSyncIntervalMin: (minutes: number) => void;
  setAutoSyncDailyTime: (timeStr: string) => void;
  setSemesterConfig: (config: SemesterConfig, options?: { reexpand?: boolean }) => { slotCount: number };
  applyTimetableCourses: (courses: ParsedCourse[], config?: SemesterConfig) => { courseCount: number; slotCount: number };
  clearTimetableEvents: () => void;
  ingestExtractedLogs: (logs: readonly EphemeralArrangedLogInput[]) => { added: number };
  ingestTimetableSlots: (slots: readonly CourseSlotInput[]) => { added: number };
  acceptPending: (id: string) => void;
  acceptAllPending: () => void;
  dismissPending: (id: string) => void;
  addManualEvent: (input: AddManualEventInput) => TimelineEvent;
  updateEvent: (id: string, patch: UpdateScheduleEventPatch) => TimelineEvent | null;
  restoreEvent: (event: TimelineEvent) => void;
  toggleDone: (id: string) => void;
  removeEvent: (id: string) => void;
  markLinkedNode: (id: string, nodeId: string) => void;
  resetForTests: () => void;
}

const SCHEDULE_MODEL_STORAGE_KEY = "scheduleModel.sync.v1";
const SCHEDULE_CURSOR_STORAGE_KEY = "scheduleSyncCursor.sync.v1";
const SCHEDULE_AUTOSYNC_STORAGE_KEY = "scheduleAutoSyncMin.sync.v1";
const SCHEDULE_AUTOSYNC_DAILY_TIME_KEY = "scheduleAutoSyncDailyTime.sync.v1";
const SEMESTER_CONFIG_STORAGE_KEY = "heming.schedule.semester.v1";
const SAVED_COURSES_STORAGE_KEY = "heming.schedule.courses.v1";

function loadJsonPref<T>(key: string, fallback: T): T {
  if (typeof window === "undefined") return fallback;
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return fallback;
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function saveJsonPref(key: string, value: unknown): void {
  if (typeof window === "undefined") return;
  try {
    if (value === null || value === undefined) window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* 忽略隐私模式或配额溢出 */
  }
}

function loadStringPref(key: string, fallback = ""): string {
  try {
    return typeof localStorage !== "undefined" ? (localStorage.getItem(key) ?? fallback).trim() : fallback;
  } catch {
    return fallback;
  }
}

function saveStringPref(key: string, value: string): void {
  try {
    if (typeof localStorage !== "undefined") {
      if (value.trim()) localStorage.setItem(key, value.trim());
      else localStorage.removeItem(key);
    }
  } catch {
    /* 忽略存储受限 */
  }
}

function loadScheduleModelId(): string {
  try {
    return typeof localStorage !== "undefined" ? (localStorage.getItem(SCHEDULE_MODEL_STORAGE_KEY) ?? "").trim() : "";
  } catch {
    return "";
  }
}

function saveScheduleModelId(modelId: string): void {
  try {
    if (typeof localStorage !== "undefined") {
      if (modelId.trim()) localStorage.setItem(SCHEDULE_MODEL_STORAGE_KEY, modelId.trim());
      else localStorage.removeItem(SCHEDULE_MODEL_STORAGE_KEY);
    }
  } catch {
    /* 忽略存储受限 */
  }
}

function loadNumberPref(key: string, fallback = 0): number {
  try {
    if (typeof localStorage === "undefined") return fallback;
    const raw = Number(localStorage.getItem(key) ?? "");
    return Number.isFinite(raw) && raw >= 0 ? raw : fallback;
  } catch {
    return fallback;
  }
}

function saveNumberPref(key: string, value: number): void {
  try {
    if (typeof localStorage !== "undefined") {
      if (value > 0) localStorage.setItem(key, String(Math.floor(value)));
      else localStorage.removeItem(key);
    }
  } catch {
    /* 忽略存储受限 */
  }
}

function normalizeScheduleTitle(title: string): string {
  return title
    .toLowerCase()
    .replace(/[\s\-_.,，。、：:；;！!？?（）()【】[\]「」『』]/g, "")
    .slice(0, 32);
}

function titlesAreSimilar(a: string, b: string): boolean {
  const ka = normalizeScheduleTitle(a);
  const kb = normalizeScheduleTitle(b);
  if (!ka || !kb) return false;
  if (ka === kb || ka.includes(kb) || kb.includes(ka)) return true;
  if (ka.length < 2 || kb.length < 2) return false;
  const sa = new Set<string>();
  const sb = new Set<string>();
  for (let i = 0; i < ka.length - 1; i += 1) sa.add(ka.slice(i, i + 2));
  for (let i = 0; i < kb.length - 1; i += 1) sb.add(kb.slice(i, i + 2));
  let inter = 0;
  for (const g of sa) {
    if (sb.has(g)) inter += 1;
  }
  const union = sa.size + sb.size - inter;
  return union > 0 && inter / union >= 0.5;
}

const initial = loadPersisted();

export const useScheduleStore = create<ScheduleStoreState>((set, get) => ({
  events: initial.events,
  dismissedIds: initial.dismissedIds,
  selectedDateKey: toLocalDateKey(Date.now()),
  scopeFilter: "all",
  scheduleModelId: loadScheduleModelId(),
  lastSyncCursorTs: loadNumberPref(SCHEDULE_CURSOR_STORAGE_KEY, 0),
  autoSyncIntervalMin: (() => {
    try {
      if (typeof localStorage === "undefined") return 0;
      const raw = Number(localStorage.getItem(SCHEDULE_AUTOSYNC_STORAGE_KEY) ?? "0");
      return [-1, 0, 15, 30, 60].includes(raw) ? raw : 0;
    } catch {
      return 0;
    }
  })(),
  autoSyncDailyTime: loadStringPref(SCHEDULE_AUTOSYNC_DAILY_TIME_KEY, "09:00") || "09:00",
  semesterConfig: loadJsonPref<SemesterConfig | null>(SEMESTER_CONFIG_STORAGE_KEY, null),
  savedCourses: loadJsonPref<ParsedCourse[]>(SAVED_COURSES_STORAGE_KEY, []),

  setSelectedDateKey(dateKey) {
    set({ selectedDateKey: dateKey });
  },

  setScopeFilter(scopeFilter) {
    set({ scopeFilter });
  },

  setScheduleModelId(modelId) {
    const clean = modelId.trim();
    saveScheduleModelId(clean);
    set({ scheduleModelId: clean });
  },

  setLastSyncCursorTs(tsSec) {
    const next = Number.isFinite(tsSec) && tsSec > 0 ? Math.floor(tsSec) : 0;
    saveNumberPref(SCHEDULE_CURSOR_STORAGE_KEY, next);
    set({ lastSyncCursorTs: next });
  },

  resetSyncCursor() {
    saveNumberPref(SCHEDULE_CURSOR_STORAGE_KEY, 0);
    set({ lastSyncCursorTs: 0 });
  },

  setAutoSyncIntervalMin(minutes) {
    const allowed = [-1, 0, 15, 30, 60];
    const next = allowed.includes(minutes) ? minutes : 0;
    try {
      if (typeof localStorage !== "undefined") {
        if (next !== 0) localStorage.setItem(SCHEDULE_AUTOSYNC_STORAGE_KEY, String(next));
        else localStorage.removeItem(SCHEDULE_AUTOSYNC_STORAGE_KEY);
      }
    } catch {
      /* 忽略存储受限 */
    }
    set({ autoSyncIntervalMin: next });
  },

  setAutoSyncDailyTime(timeStr) {
    const clean = /^\d{1,2}:\d{2}$/.test(timeStr.trim()) ? timeStr.trim() : "09:00";
    saveStringPref(SCHEDULE_AUTOSYNC_DAILY_TIME_KEY, clean);
    set({ autoSyncDailyTime: clean });
  },

  ingestExtractedLogs(logs) {
    const state = get();
    const dismissed = new Set(state.dismissedIds);
    const byId = new Map(state.events.map((ev) => [ev.id, ev]));
    let added = 0;
    const now = Date.now();

    for (const log of logs) {
      if (dismissed.has(log.logId)) continue;
      const existing = byId.get(log.logId);
      const prio = (log.priority >= 1 && log.priority <= 5 ? Math.round(log.priority) : 3) as 1 | 2 | 3 | 4 | 5;
      if (existing) {
        // 已确认的日程只更新摘要，不重置状态
        byId.set(log.logId, {
          ...existing,
          summary: log.logSummary || existing.summary,
          priority: Math.max(existing.priority, prio) as 1 | 2 | 3 | 4 | 5,
          updatedAt: now,
        });
      } else {
        // 与已有个人日程（含手动新建、已确认、待确认、课表）做同日语义去重，避免重复写入
        const logDateKey = toLocalDateKey(log.startAtMs);
        let semanticDup = false;
        for (const ev of byId.values()) {
          if (ev.scope !== "personal") continue;
          if (toLocalDateKey(ev.startAtMs) !== logDateKey) continue;
          const timeClose =
            Boolean(ev.allDay && log.allDay) || Math.abs(ev.startAtMs - log.startAtMs) <= 45 * 60_000;
          if (timeClose && titlesAreSimilar(ev.title, log.title)) {
            semanticDup = true;
            break;
          }
        }
        if (semanticDup) continue;

        const resolvedKind = log.kind ?? "flexible_task";
        const resolvedCategory = resolveScheduleCategory({
          category: log.category,
          kind: resolvedKind,
          allDay: log.allDay,
        });
        const resolvedInvolvement = normalizeScheduleInvolvement(log.involvement);
        const resolvedAssignee = log.assignee?.trim().slice(0, 60) || undefined;

        byId.set(log.logId, {
          id: log.logId,
          title: log.title,
          summary: log.logSummary,
          startAtMs: log.startAtMs,
          endAtMs: Math.max(log.startAtMs + 15 * 60_000, log.endAtMs),
          kind: resolvedKind,
          category: resolvedCategory,
          involvement: resolvedInvolvement,
          assignee: resolvedAssignee,
          source: log.source ?? "wechat",
          originLabel: log.originLabel,
          scope: "personal",
          priority: prio,
          allDay: log.allDay ?? (resolvedCategory === "todo" && resolvedKind !== "deadline"),
          done: false,
          status: "pending",
          updatedAt: now,
        });
        added += 1;
      }
    }

    const nextEvents = [...byId.values()].sort((a, b) => a.startAtMs - b.startAtMs);
    savePersisted(nextEvents, state.dismissedIds);
    set({ events: nextEvents });
    return { added };
  },

  ingestTimetableSlots(slots) {
    const state = get();
    const byId = new Map(state.events.map((ev) => [ev.id, ev]));
    let added = 0;
    const now = Date.now();

    for (const slot of slots) {
      const id = `course_${slot.courseName}_${slot.startAtMs}`;
      if (!byId.has(id)) added += 1;
      const locationLabel = [slot.campus, slot.classroom].filter(Boolean).join(" · ");
      byId.set(id, {
        id,
        title: slot.courseName,
        summary: [slot.campus, slot.classroom, slot.teacher].filter(Boolean).join(" · ") || "课表锁定",
        startAtMs: slot.startAtMs,
        endAtMs: slot.endAtMs,
        kind: "course_anchor",
        category: "schedule",
        involvement: "self",
        source: "timetable",
        originLabel: locationLabel ? `课表 · ${locationLabel}` : "课表",
        scope: "personal",
        priority: 4,
        done: false,
        status: "confirmed",
        updatedAt: now,
      });
    }

    const nextEvents = [...byId.values()].sort((a, b) => a.startAtMs - b.startAtMs);
    savePersisted(nextEvents, state.dismissedIds);
    set({ events: nextEvents });
    return { added };
  },

  setSemesterConfig(config, options = {}) {
    saveJsonPref(SEMESTER_CONFIG_STORAGE_KEY, config);
    const state = get();
    set({ semesterConfig: config });
    if (options.reexpand !== false && state.savedCourses.length > 0) {
      const { slotCount } = get().applyTimetableCourses(state.savedCourses, config);
      return { slotCount };
    }
    return { slotCount: 0 };
  },

  applyTimetableCourses(courses, config) {
    const state = get();
    const resolvedConfig = config ?? state.semesterConfig ?? defaultSemesterConfig();
    saveJsonPref(SEMESTER_CONFIG_STORAGE_KEY, resolvedConfig);
    saveJsonPref(SAVED_COURSES_STORAGE_KEY, courses);

    const slots = expandCoursesInWeb(
      courses,
      resolvedConfig.semesterStartMonday,
      resolvedConfig.totalWeeks,
      resolvedConfig.sectionTimes,
    );
    // 先清理旧的 source === "timetable" 课表锚点（保留用户手动与微信/QQ日程），再全学期重展开
    const preserved = state.events.filter((ev) => ev.source !== "timetable");
    set({
      events: preserved,
      semesterConfig: resolvedConfig,
      savedCourses: [...courses],
    });
    get().ingestTimetableSlots(slots);
    return { courseCount: courses.length, slotCount: slots.length };
  },

  clearTimetableEvents() {
    const state = get();
    const nextEvents = state.events.filter((ev) => ev.source !== "timetable");
    savePersisted(nextEvents, state.dismissedIds);
    saveJsonPref(SAVED_COURSES_STORAGE_KEY, []);
    set({ events: nextEvents, savedCourses: [] });
  },

  acceptPending(id) {
    const state = get();
    const nextEvents = state.events.map((ev) =>
      ev.id === id ? { ...ev, status: "confirmed" as const, updatedAt: Date.now() } : ev,
    );
    savePersisted(nextEvents, state.dismissedIds);
    set({ events: nextEvents });
  },

  acceptAllPending() {
    const state = get();
    const now = Date.now();
    const nextEvents = state.events.map((ev) =>
      ev.status === "pending" ? { ...ev, status: "confirmed" as const, updatedAt: now } : ev,
    );
    savePersisted(nextEvents, state.dismissedIds);
    set({ events: nextEvents });
  },

  dismissPending(id) {
    const state = get();
    const nextEvents = state.events.filter((ev) => ev.id !== id);
    const nextDismissed = [...new Set([...state.dismissedIds, id])].slice(-500);
    savePersisted(nextEvents, nextDismissed);
    set({ events: nextEvents, dismissedIds: nextDismissed });
  },

  addManualEvent(input) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(input.dateStr);
    const tm = /^(\d{1,2}):(\d{2})$/.exec(input.startTime);
    const now = new Date();
    const y = m ? Number(m[1]) : now.getFullYear();
    const mo = m ? Number(m[2]) - 1 : now.getMonth();
    const d = m ? Number(m[3]) : now.getDate();
    const resolvedCategory = resolveScheduleCategory({
      category: input.category,
      kind: input.kind,
      allDay: input.allDay,
    });
    const isAllDay = input.allDay !== undefined ? input.allDay : resolvedCategory === "todo" && !tm;
    const defaultHour = input.kind === "deadline" ? 18 : 9;
    const hh = tm ? Math.max(0, Math.min(23, Number(tm[1]))) : defaultHour;
    const mm = tm ? Math.max(0, Math.min(59, Number(tm[2]))) : 0;
    const startAtMs = new Date(y, mo, d, hh, mm, 0, 0).getTime();
    const durationMin = Math.max(15, Math.min(480, Math.round(input.durationMin || 60)));
    const resolvedInvolvement = normalizeScheduleInvolvement(input.involvement);
    const resolvedAssignee = input.assignee?.trim().slice(0, 60) || undefined;

    const ev: TimelineEvent = {
      id: `manual_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      title: input.title.trim().slice(0, 120),
      summary: (input.summary ?? "").trim().slice(0, 120),
      startAtMs,
      endAtMs: startAtMs + durationMin * 60_000,
      kind: input.kind,
      category: resolvedCategory,
      involvement: resolvedInvolvement,
      assignee: resolvedAssignee,
      source: input.scope === "team" ? "team" : "manual",
      originLabel: input.scope === "team" ? `团队 · ${input.teamName || "当前团队"}` : "手动创建",
      scope: input.scope,
      teamId: input.scope === "team" ? input.teamId : undefined,
      teamName: input.scope === "team" ? input.teamName : undefined,
      priority: input.kind === "deadline" ? 4 : 3,
      allDay: isAllDay,
      done: false,
      status: "confirmed",
      updatedAt: Date.now(),
    };

    const state = get();
    const nextEvents = [...state.events, ev].sort((a, b) => a.startAtMs - b.startAtMs);
    savePersisted(nextEvents, state.dismissedIds);
    set({ events: nextEvents });
    return ev;
  },

  updateEvent(id, patch) {
    const state = get();
    const existing = state.events.find((ev) => ev.id === id);
    if (!existing) return null;

    const prevDate = new Date(existing.startAtMs);
    const prevDurationMin = Math.max(15, Math.round((existing.endAtMs - existing.startAtMs) / 60_000));
    const dm = typeof patch.dateStr === "string" ? /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(patch.dateStr.trim()) : null;
    const tm = typeof patch.startTime === "string" ? /^(\d{1,2})[:：](\d{1,2})$/.exec(patch.startTime.trim()) : null;
    const y = dm ? Number(dm[1]) : prevDate.getFullYear();
    const mo = dm ? Number(dm[2]) - 1 : prevDate.getMonth();
    const d = dm ? Number(dm[3]) : prevDate.getDate();
    const hh = tm ? Math.max(0, Math.min(23, Number(tm[1]))) : prevDate.getHours();
    const mm = tm ? Math.max(0, Math.min(59, Number(tm[2]))) : prevDate.getMinutes();
    const startAtMs = new Date(y, mo, d, hh, mm, 0, 0).getTime();
    const durationMin =
      patch.durationMin !== undefined && Number.isFinite(patch.durationMin)
        ? Math.max(15, Math.min(480, Math.round(patch.durationMin)))
        : prevDurationMin;

    const nextKind = patch.kind ?? existing.kind;
    const nextAllDay = patch.allDay !== undefined ? patch.allDay : existing.allDay;
    const nextCategory =
      patch.category !== undefined
        ? patch.category
        : patch.kind !== undefined || patch.allDay !== undefined
          ? resolveScheduleCategory({ kind: nextKind, allDay: nextAllDay })
          : existing.category ?? resolveScheduleCategory(existing);

    const updated: TimelineEvent = {
      ...existing,
      title: typeof patch.title === "string" && patch.title.trim() ? patch.title.trim().slice(0, 120) : existing.title,
      summary: typeof patch.summary === "string" ? patch.summary.trim().slice(0, 160) : existing.summary,
      startAtMs,
      endAtMs: startAtMs + durationMin * 60_000,
      kind: nextKind,
      category: nextCategory,
      involvement:
        patch.involvement !== undefined ? normalizeScheduleInvolvement(patch.involvement) : existing.involvement ?? "self",
      assignee:
        patch.assignee !== undefined ? patch.assignee.trim().slice(0, 60) || undefined : existing.assignee,
      priority: patch.priority ?? existing.priority,
      allDay: nextAllDay,
      done: patch.done !== undefined ? patch.done : existing.done,
      status: patch.status ?? existing.status,
      updatedAt: Date.now(),
    };

    const nextEvents = state.events
      .map((ev) => (ev.id === id ? updated : ev))
      .sort((a, b) => a.startAtMs - b.startAtMs);
    savePersisted(nextEvents, state.dismissedIds);
    set({ events: nextEvents });
    return updated;
  },

  restoreEvent(event) {
    const state = get();
    const exists = state.events.some((ev) => ev.id === event.id);
    const nextEvents = (
      exists ? state.events.map((ev) => (ev.id === event.id ? event : ev)) : [...state.events, event]
    ).sort((a, b) => a.startAtMs - b.startAtMs);
    const nextDismissed = state.dismissedIds.filter((id) => id !== event.id);
    savePersisted(nextEvents, nextDismissed);
    set({ events: nextEvents, dismissedIds: nextDismissed });
  },

  toggleDone(id) {
    const state = get();
    const nextEvents = state.events.map((ev) =>
      ev.id === id ? { ...ev, done: !ev.done, updatedAt: Date.now() } : ev,
    );
    savePersisted(nextEvents, state.dismissedIds);
    set({ events: nextEvents });
  },

  removeEvent(id) {
    const state = get();
    const nextEvents = state.events.filter((ev) => ev.id !== id);
    savePersisted(nextEvents, state.dismissedIds);
    set({ events: nextEvents });
  },

  markLinkedNode(id, nodeId) {
    const state = get();
    const nextEvents = state.events.map((ev) =>
      ev.id === id ? { ...ev, linkedNodeId: nodeId, updatedAt: Date.now() } : ev,
    );
    savePersisted(nextEvents, state.dismissedIds);
    set({ events: nextEvents });
  },

  resetForTests() {
    saveJsonPref(SEMESTER_CONFIG_STORAGE_KEY, null);
    saveJsonPref(SAVED_COURSES_STORAGE_KEY, null);
    set({
      events: [],
      dismissedIds: [],
      selectedDateKey: toLocalDateKey(Date.now()),
      scopeFilter: "all",
      semesterConfig: null,
      savedCourses: [],
    });
  },
}));
