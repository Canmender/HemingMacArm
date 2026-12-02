/** 画布卡片与任务抽屉之间复制文件引用的拖拽协议。 */
import type { TeamTaskBagFile } from "@heming/shared";

export const CANVAS_FILE_DRAG_MIME = "application/x-heming-canvas-file";

export interface CanvasFileDragPayload extends TeamTaskBagFile {
  kind: "resource" | "media";
  originScope?: "personal" | "team";
  originBoardId?: string;
  cloudSynced?: boolean;
}

export function encodeCanvasFileDrag(payload: CanvasFileDragPayload): string {
  return JSON.stringify(payload);
}

export function parseCanvasFileDrag(raw: string): CanvasFileDragPayload | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return null;
    const value = parsed as Record<string, unknown>;
    if (typeof value.fileId !== "string" || !value.fileId) return null;
    if (typeof value.name !== "string" || !value.name) return null;
    return {
      fileId: value.fileId,
      name: value.name,
      mime: typeof value.mime === "string" ? value.mime : "application/octet-stream",
      size: typeof value.size === "number" ? value.size : 0,
      uploadedAt: typeof value.uploadedAt === "number" ? value.uploadedAt : Date.now(),
      kind: value.kind === "media" ? "media" : "resource",
      ...(value.originScope === "personal" || value.originScope === "team" ? { originScope: value.originScope } : {}),
      ...(typeof value.originBoardId === "string" && value.originBoardId ? { originBoardId: value.originBoardId } : {}),
      ...(typeof value.cloudSynced === "boolean" ? { cloudSynced: value.cloudSynced } : {}),
    };
  } catch {
    return null;
  }
}

export function isMediaMime(mime: string): boolean {
  return /^(image|video)\//i.test(mime);
}
