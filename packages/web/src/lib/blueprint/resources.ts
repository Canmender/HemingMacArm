/**
 * 资料卡数据：只把共享文件库中的引用写进卡片 meta，不复制文件字节。
 */
import type { BlueprintNodeDTO } from "../v2Contract.js";

export interface ResourceFileRef {
  fileId: string;
  name: string;
  mime: string;
  size: number;
  uploadedAt: number;
}

export const RESOURCE_MIN_WIDTH = 260;
export const RESOURCE_DEFAULT_WIDTH = 276;
export const RESOURCE_MAX_WIDTH = 520;

export function resourceCardWidth(meta?: Record<string, string | number | boolean>): number {
  const raw = meta?.resourceWidth;
  if (typeof raw !== "number" || !Number.isFinite(raw)) return RESOURCE_DEFAULT_WIDTH;
  return Math.round(Math.max(RESOURCE_MIN_WIDTH, Math.min(RESOURCE_MAX_WIDTH, raw)));
}

export function isResourceCard(node: Pick<BlueprintNodeDTO, "meta"> | null | undefined): boolean {
  return node?.meta?.cardType === "resource";
}

export function parseResourceFiles(
  meta?: Record<string, string | number | boolean>,
): ResourceFileRef[] {
  const raw = meta?.resourcesJson;
  if (typeof raw !== "string" || !raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object")
      .map((item) => ({
        fileId: typeof item.fileId === "string" ? item.fileId : "",
        name: typeof item.name === "string" ? item.name : "未命名资料",
        mime: typeof item.mime === "string" ? item.mime : "application/octet-stream",
        size: typeof item.size === "number" && Number.isFinite(item.size) ? item.size : 0,
        uploadedAt: typeof item.uploadedAt === "number" ? item.uploadedAt : Date.now(),
      }))
      .filter((item) => item.fileId.length > 0);
  } catch {
    return [];
  }
}

export function serializeResourceFiles(items: readonly ResourceFileRef[]): string {
  return JSON.stringify(items);
}

export type ResourcePreviewKind = "image" | "text" | "office" | "pdf" | "unsupported";

const TEXT_EXTENSIONS = new Set(["txt", "md", "markdown", "csv", "tsv", "json", "yaml", "yml", "xml", "log", "ini", "toml", "sql"]);
const OFFICE_EXTENSIONS = new Set(["docx", "xlsx", "pptx", "odt", "odp", "ods", "rtf", "epub"]);

function resourceExtension(name: string): string {
  const index = name.lastIndexOf(".");
  return index >= 0 ? name.slice(index + 1).toLowerCase() : "";
}

export function resourcePreviewKind(file: Pick<ResourceFileRef, "name" | "mime">): ResourcePreviewKind {
  if (/^image\//i.test(file.mime)) return "image";
  const extension = resourceExtension(file.name);
  if (extension === "pdf") return "pdf";
  if (TEXT_EXTENSIONS.has(extension)) return "text";
  if (OFFICE_EXTENSIONS.has(extension)) return "office";
  return "unsupported";
}

export type ResourceFormatId = "pdf" | "word" | "excel" | "ppt" | "text" | "archive" | "image" | "file";

export interface ResourceFormat {
  id: ResourceFormatId;
  short: string;
  label: string;
}

export function resourceFileFormat(file: Pick<ResourceFileRef, "name" | "mime">): ResourceFormat {
  const extension = resourceExtension(file.name);
  if (extension === "pdf") return { id: "pdf", short: "PDF", label: "PDF 文档" };
  if (extension === "docx" || extension === "doc") return { id: "word", short: "DOC", label: "Word 文档" };
  if (extension === "xlsx" || extension === "xls" || extension === "csv") return { id: "excel", short: "XLS", label: "Excel 表格" };
  if (extension === "pptx" || extension === "ppt" || extension === "odp") return { id: "ppt", short: "PPT", label: "演示文稿" };
  if (TEXT_EXTENSIONS.has(extension) || extension === "rtf" || extension === "md" || extension === "markdown") {
    return { id: "text", short: extension === "md" || extension === "markdown" ? "MD" : "TXT", label: "文本文件" };
  }
  if (["zip", "rar", "7z", "tar", "gz"].includes(extension)) return { id: "archive", short: "ZIP", label: "压缩文件" };
  if (/^image\//i.test(file.mime)) return { id: "image", short: "IMG", label: "图片文件" };
  return { id: "file", short: "FILE", label: "资料文件" };
}

export function resourcePreviewLabel(file: Pick<ResourceFileRef, "name" | "mime">): string {
  const extension = resourceExtension(file.name);
  if (extension === "docx" || extension === "doc") return "Word";
  if (extension === "xlsx" || extension === "xls" || extension === "csv") return "Excel";
  if (extension === "pptx" || extension === "ppt") return "PPT";
  if (extension === "pdf") return "PDF";
  if (extension === "txt" || extension === "md" || extension === "markdown") return "文本";
  const kind = resourcePreviewKind(file);
  if (kind === "image") return "图片";
  if (kind === "office") return extension.toUpperCase() || "文档";
  return extension ? extension.toUpperCase() : "文件";
}

export function resourcePreviewUnavailableReason(file: Pick<ResourceFileRef, "name" | "mime">): string | null {
  if (resourcePreviewKind(file) !== "unsupported") return null;
  const extension = resourceExtension(file.name);
  if (extension === "doc" || extension === "ppt" || extension === "xls") {
    return `旧版 .${extension} 暂不支持卡内预览，请另存为 .${extension}x 后再上传。`;
  }
  return "这个格式暂不支持卡内预览，可直接打开查看。";
}


export function formatResourceBytes(size: number): string {
  if (!Number.isFinite(size) || size < 0) return "—";
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / 1024 / 1024).toFixed(1)} MB`;
}
