/**
 * 画布媒体卡：照片、GIF 和视频共用一条共享文件引用。
 * 旧版 photo 卡与 photoJson 继续兼容读取；新数据统一写入 mediaJson。
 */
import type { BlueprintNodeDTO } from "../v2Contract.js";

export const MEDIA_DEFAULT_WIDTH = 252;
export const MEDIA_MIN_WIDTH = 152;
export const MEDIA_MAX_WIDTH = 560;
export const MEDIA_DEFAULT_ASPECT_RATIO = 4 / 3;

export type MediaKind = "image" | "gif" | "video";

export interface MediaRef {
  fileId: string;
  name: string;
  mime: string;
  size: number;
  kind: MediaKind;
  width: number;
  aspectRatio: number;
  tilt: number;
  uploadedAt: number;
}

export function mediaKindFor(name: string, mime: string): MediaKind | null {
  const lowerName = name.toLowerCase();
  if (mime === "image/gif" || lowerName.endsWith(".gif")) return "gif";
  if (/^image\//i.test(mime) || /\.(?:avif|bmp|jpe?g|png|webp|svg)$/i.test(lowerName)) return "image";
  if (/^video\//i.test(mime) || /\.(?:mp4|m4v|mov|webm|ogv|avi|mkv)$/i.test(lowerName)) return "video";
  return null;
}

export function isMediaFile(file: Pick<File, "name" | "type">): boolean {
  return mediaKindFor(file.name, file.type) !== null;
}

export function isMediaCard(node: Pick<BlueprintNodeDTO, "meta"> | null | undefined): boolean {
  return node?.meta?.cardType === "media" || node?.meta?.cardType === "photo";
}

export function parseMedia(meta?: Record<string, string | number | boolean>): MediaRef | null {
  const raw = typeof meta?.mediaJson === "string"
    ? meta.mediaJson
    : typeof meta?.photoJson === "string" ? meta.photoJson : "";
  if (!raw) return null;
  try {
    const item = JSON.parse(raw) as Record<string, unknown>;
    const fileId = typeof item.fileId === "string" ? item.fileId : "";
    if (!fileId) return null;
    const name = typeof item.name === "string" && item.name ? item.name : "媒体";
    const mime = typeof item.mime === "string" && item.mime ? item.mime : "application/octet-stream";
    const kind = item.kind === "video" || item.kind === "gif" || item.kind === "image"
      ? item.kind
      : mediaKindFor(name, mime) ?? "image";
    const width = typeof item.width === "number" && Number.isFinite(item.width)
      ? Math.max(MEDIA_MIN_WIDTH, Math.min(MEDIA_MAX_WIDTH, item.width))
      : MEDIA_DEFAULT_WIDTH;
    const aspectRatio = typeof item.aspectRatio === "number" && Number.isFinite(item.aspectRatio)
      ? Math.max(0.25, Math.min(4, item.aspectRatio))
      : MEDIA_DEFAULT_ASPECT_RATIO;
    return {
      fileId,
      name,
      mime,
      size: typeof item.size === "number" && Number.isFinite(item.size) ? item.size : 0,
      kind,
      width,
      aspectRatio,
      tilt: typeof item.tilt === "number" && Number.isFinite(item.tilt) ? Math.max(-3, Math.min(3, item.tilt)) : 0,
      uploadedAt: typeof item.uploadedAt === "number" ? item.uploadedAt : Date.now(),
    };
  } catch {
    return null;
  }
}

export function serializeMedia(media: MediaRef): string {
  return JSON.stringify(media);
}

export function createMediaRef(
  uploaded: { id: string; name: string; mime: string; size: number },
  seed = 0,
): MediaRef {
  const source = `${uploaded.name}:${uploaded.id}:${seed}`;
  let hash = 0;
  for (let i = 0; i < source.length; i += 1) hash = (hash * 31 + source.charCodeAt(i)) | 0;
  const name = uploaded.name || "媒体";
  const mime = uploaded.mime || "application/octet-stream";
  return {
    fileId: uploaded.id,
    name,
    mime,
    size: uploaded.size,
    kind: mediaKindFor(name, mime) ?? "image",
    width: MEDIA_DEFAULT_WIDTH,
    aspectRatio: MEDIA_DEFAULT_ASPECT_RATIO,
    tilt: Math.round((((Math.abs(hash) % 41) - 20) / 10) * 10) / 10,
    uploadedAt: Date.now(),
  };
}
