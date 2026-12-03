/**
 * Electron 主进程教务浏览器桥接封装。
 */
import type { ExtractedTimetablePayload } from "./parser.js";

interface HemingTimetableBridge {
  openBrowser: (payload: { url: string; schoolName?: string }) => Promise<{ ok: boolean }>;
  capture: () => Promise<ExtractedTimetablePayload & { ok: boolean }>;
  closeBrowser: () => Promise<{ ok: boolean }>;
  onExtracted: (callback: (payload: ExtractedTimetablePayload) => void) => () => void;
}

function getBridge(): HemingTimetableBridge | null {
  if (typeof window === "undefined") return null;
  const candidate = (window as unknown as { __heming_timetable?: HemingTimetableBridge }).__heming_timetable;
  return candidate && typeof candidate.openBrowser === "function" ? candidate : null;
}

export function isTimetableBrowserAvailable(): boolean {
  return getBridge() !== null;
}

export async function openTimetableBrowser(url: string, schoolName?: string): Promise<void> {
  const b = getBridge();
  if (!b) throw new Error("教务浏览器仅在和鸣桌面端可用，网页端可使用 JSON/.ics 导入");
  await b.openBrowser({ url, schoolName });
}

export async function captureTimetableFromBrowser(): Promise<ExtractedTimetablePayload> {
  const b = getBridge();
  if (!b) throw new Error("教务浏览器仅在和鸣桌面端可用");
  return b.capture();
}

export async function closeTimetableBrowser(): Promise<void> {
  const b = getBridge();
  if (!b) return;
  await b.closeBrowser();
}

export function onTimetableBrowserExtracted(callback: (payload: ExtractedTimetablePayload) => void): () => void {
  const b = getBridge();
  if (!b) return () => {};
  return b.onExtracted(callback);
}
