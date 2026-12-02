import type { BlueprintNodeDTO } from "../v2Contract.js";
import { isMediaCard } from "./media.js";
import { isResourceCard } from "./resources.js";
import { isStickyCard, isTodoCard } from "./stickyNotes.js";

export interface EmbeddedTimeRange {
  startAtMs: number;
  endAtMs: number;
  note?: string;
  allDay?: boolean;
  locked?: boolean;
}

const MS_PER_MIN = 60_000;

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

/** 判断节点是否为独立时间卡。 */
export function isTimeCard(node: Pick<BlueprintNodeDTO, "meta"> | null | undefined): boolean {
  return node?.meta?.cardType === "time";
}

/**
 * 判断节点是否为「万能卡」：
 * 仅 kind === "work" 且非便签卡、非待办卡、非资料卡、非媒体卡、非时间卡时返回 true。
 */
export function isUniversalCard(node: BlueprintNodeDTO): boolean {
  return (
    node.kind === "work" &&
    !isStickyCard(node) &&
    !isTodoCard(node) &&
    !isResourceCard(node) &&
    !isMediaCard(node) &&
    !isTimeCard(node)
  );
}

export const canEmbedTimeCard = isUniversalCard;

function readRangeFromMeta(meta: BlueprintNodeDTO["meta"]): EmbeddedTimeRange | null {
  if (!meta) return null;
  const startRaw = meta.schedStartAt;
  const endRaw = meta.schedEndAt;
  if (typeof startRaw !== "number" || typeof endRaw !== "number") return null;
  if (!Number.isFinite(startRaw) || !Number.isFinite(endRaw) || endRaw < startRaw) return null;
  if (meta.schedTimeCard === true || meta.cardType === "time" || (startRaw > 0 && endRaw >= startRaw)) {
    const note = typeof meta.schedTimeNote === "string" && meta.schedTimeNote.trim() ? meta.schedTimeNote.trim() : undefined;
    const allDay = meta.schedAllDay === true ? true : undefined;
    const locked = meta.schedLocked === true ? true : undefined;
    return {
      startAtMs: startRaw,
      endAtMs: endRaw,
      ...(note ? { note } : {}),
      ...(allDay ? { allDay } : {}),
      ...(locked ? { locked } : {}),
    };
  }
  return null;
}

/**
 * 解析嵌入在万能卡中的时间范围。
 * 若节点不是万能卡，强制返回 null（时间卡片只能嵌入万能卡内部）。
 */
export function parseEmbeddedTimeRange(node: BlueprintNodeDTO): EmbeddedTimeRange | null {
  if (!isUniversalCard(node)) return null;
  return readRangeFromMeta(node.meta);
}

/**
 * 解析时间范围（同时支持独立时间卡与嵌入在万能卡中的时间卡）。
 */
export function parseTimeCardRange(node: BlueprintNodeDTO): EmbeddedTimeRange | null {
  if (!isTimeCard(node) && !isUniversalCard(node)) return null;
  return readRangeFromMeta(node.meta);
}

export function encodeEmbeddedTimeRangeMeta(
  existingMeta: BlueprintNodeDTO["meta"],
  range: EmbeddedTimeRange,
  userEdited = true,
): Record<string, string | number | boolean> {
  const startAtMs = Math.round(range.startAtMs);
  const endAtMs = Math.max(startAtMs, Math.round(range.endAtMs));
  const durationMin = Math.max(1, Math.round((endAtMs - startAtMs) / MS_PER_MIN));
  const next: Record<string, string | number | boolean> = {
    ...(existingMeta ?? {}),
    schedTimeCard: true,
    schedStartAt: startAtMs,
    schedEndAt: endAtMs,
    schedDurationMin: durationMin,
    schedUserEdited: userEdited,
  };
  const trimmedNote = range.note?.trim();
  if (trimmedNote) next.schedTimeNote = trimmedNote;
  else delete next.schedTimeNote;

  if (range.allDay) next.schedAllDay = true;
  else delete next.schedAllDay;

  if (range.locked) next.schedLocked = true;
  else delete next.schedLocked;

  return next;
}

export function clearEmbeddedTimeRangeMeta(
  existingMeta: BlueprintNodeDTO["meta"],
): Record<string, string | number | boolean> {
  const next: Record<string, string | number | boolean> = { ...(existingMeta ?? {}) };
  delete next.schedTimeCard;
  delete next.schedStartAt;
  delete next.schedEndAt;
  delete next.schedDurationMin;
  delete next.schedTimeNote;
  delete next.schedAllDay;
  delete next.schedLocked;
  return next;
}

export function createDefaultTimeRange(now = Date.now()): EmbeddedTimeRange {
  const d = new Date(now);
  d.setSeconds(0, 0);
  const mins = d.getMinutes();
  d.setMinutes(mins < 30 ? 30 : 60);
  const startAtMs = d.getTime();
  return { startAtMs, endAtMs: startAtMs + 60 * MS_PER_MIN };
}

export function makeAllDayRange(baseMs: number): EmbeddedTimeRange {
  const start = new Date(baseMs);
  start.setHours(0, 0, 0, 0);
  const end = new Date(start);
  end.setHours(23, 59, 0, 0);
  return {
    startAtMs: start.getTime(),
    endAtMs: end.getTime(),
    allDay: true,
  };
}

export function formatShortClock(ms: number): string {
  const d = new Date(ms);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

export function formatTimeRangeBadge(startAtMs: number, endAtMs: number): string {
  const s = new Date(startAtMs);
  const e = new Date(endAtMs);
  const sDate = `${pad2(s.getMonth() + 1)}/${pad2(s.getDate())}`;
  const eDate = `${pad2(e.getMonth() + 1)}/${pad2(e.getDate())}`;
  const sTime = `${pad2(s.getHours())}:${pad2(s.getMinutes())}`;
  const eTime = `${pad2(e.getHours())}:${pad2(e.getMinutes())}`;
  if (sDate === eDate) {
    return `${sDate} ${sTime}–${eTime}`;
  }
  return `${sDate} ${sTime} – ${eDate} ${eTime}`;
}

export function formatDurationLabel(startAtMs: number, endAtMs: number): string {
  const totalMin = Math.max(1, Math.round((endAtMs - startAtMs) / MS_PER_MIN));
  const hours = Math.floor(totalMin / 60);
  const mins = totalMin % 60;
  if (hours === 0) return `${mins}分钟`;
  if (mins === 0) return `${hours}小时`;
  return `${hours}小时${mins}分`;
}

export function toDatetimeLocalValue(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

export function fromDatetimeLocalValue(raw: string): number | null {
  if (!raw.trim()) return null;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : null;
}
