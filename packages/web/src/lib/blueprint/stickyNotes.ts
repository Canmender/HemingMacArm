/**
 * 便签数据与工具函数（画桌独立便签卡 + 万能卡附着便签共用同一套数据结构）。
 */
import type { BlueprintNodeDTO } from "../v2Contract.js";

export const STICKY_COLORS = ["butter", "peach", "mint", "sky", "lilac"] as const;
export type StickyColor = (typeof STICKY_COLORS)[number];

export interface StickyNote {
  id: string;
  text: string;
  color: StickyColor;
  createdAt: number;
}

export function isStickyColor(value: unknown): value is StickyColor {
  return typeof value === "string" && (STICKY_COLORS as readonly string[]).includes(value);
}

export function isStickyCard(node: Pick<BlueprintNodeDTO, "meta"> | null | undefined): boolean {
  return node?.meta?.cardType === "sticky";
}

export function isTodoCard(node: Pick<BlueprintNodeDTO, "meta"> | null | undefined): boolean {
  return node?.meta?.cardType === "todo";
}

export function getStickyCardColor(node: Pick<BlueprintNodeDTO, "meta"> | null | undefined): StickyColor {
  const raw = node?.meta?.stickyColor;
  return isStickyColor(raw) ? raw : "butter";
}

export function parseStickyNotes(meta?: Record<string, string | number | boolean>): StickyNote[] {
  const raw = meta?.stickyNotesJson;
  if (typeof raw !== "string" || !raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object")
      .map((item, idx) => ({
        id: typeof item.id === "string" && item.id ? item.id : `sticky-${idx}`,
        text: typeof item.text === "string" ? item.text : "",
        color: isStickyColor(item.color) ? item.color : "butter",
        createdAt: typeof item.createdAt === "number" ? item.createdAt : Date.now(),
      }))
      .filter((item) => item.text.trim().length > 0);
  } catch {
    return [];
  }
}

export function serializeStickyNotes(notes: readonly StickyNote[]): string {
  return JSON.stringify(notes);
}

export function createStickyNoteItem(text: string, color: StickyColor = "butter"): StickyNote {
  return {
    id: `sticky-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    text: text.trim(),
    color,
    createdAt: Date.now(),
  };
}
