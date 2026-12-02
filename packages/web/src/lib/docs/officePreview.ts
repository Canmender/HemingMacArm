/**
 * Office 文件的「像 Office」预览投影。
 *
 * `parseDocument` 只关心给模型喂文本，所以会把 Word/Excel/PPT 统一压成 Markdown。
 * 资料卡需要保留结构：表格渲染成表格，演示文稿分页并可前后翻页，文档保留标题、
 * 段落、列表与表格。这里把 officeparser 的 AST 投影成轻量、可安全渲染的数据，
 * 而不是把第三方 HTML 直接塞进画布。
 */
import type { OfficeContentNode, OfficeParserAST } from "officeparser";

export interface OfficePreviewRun {
  text: string;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  strike?: boolean;
  color?: string;
  backgroundColor?: string;
  font?: string;
  size?: string;
  subscript?: boolean;
  superscript?: boolean;
}

export interface OfficePreviewBlockStyle {
  align?: "left" | "center" | "right" | "justify";
  spaceBefore?: number;
  spaceAfter?: number;
  style?: string;
}

export type OfficePreviewBlock =
  | ({ type: "heading"; level: number; text: string; runs: OfficePreviewRun[] } & OfficePreviewBlockStyle)
  | ({ type: "paragraph"; text: string; runs: OfficePreviewRun[] } & OfficePreviewBlockStyle)
  | ({ type: "list"; ordered: boolean; items: string[]; itemRuns?: OfficePreviewRun[][] } & OfficePreviewBlockStyle)
  | { type: "table"; rows: OfficePreviewTableCell[][] }
  | { type: "code"; text: string }
  | { type: "image"; alt: string; src?: string }
  | { type: "break" };

export interface OfficePreviewTableCell {
  text: string;
  row?: number;
  col?: number;
  runs?: OfficePreviewRun[];
  rowSpan?: number;
  colSpan?: number;
  align?: "left" | "center" | "right";
  background?: string;
}

export interface OfficePreviewCell extends OfficePreviewTableCell {
  row: number;
  col: number;
}

export interface OfficePreviewSheet {
  name: string;
  rows: OfficePreviewCell[][];
  columns: number;
  rowCount: number;
  truncated: boolean;
}

export interface OfficeSlideBox {
  x: number;
  y: number;
  width: number;
  height: number;
  rotation?: number;
}

export type OfficeSlideElement =
  | (OfficeSlideBox & {
      type: "shape";
      geometry?: string;
      fill?: string;
      stroke?: string;
      strokeWidth?: number;
    })
  | (OfficeSlideBox & {
      type: "text";
      lines: OfficePreviewRun[][];
      align?: "left" | "center" | "right";
      valign?: "top" | "middle" | "bottom";
      fontSize?: number;
      color?: string;
      bold?: boolean;
    })
  | (OfficeSlideBox & { type: "image"; src: string; alt: string })
  | (OfficeSlideBox & { type: "table"; rows: OfficePreviewTableCell[][] });

export interface OfficePreviewSlide {
  index: number;
  title: string;
  background?: string;
  width: number;
  height: number;
  elements: OfficeSlideElement[];
  blocks: OfficePreviewBlock[];
}

export type OfficePreviewResult =
  | { ok: true; kind: "spreadsheet"; sheets: OfficePreviewSheet[] }
  | { ok: true; kind: "presentation"; slides: OfficePreviewSlide[] }
  | { ok: true; kind: "document"; blocks: OfficePreviewBlock[] }
  | { ok: false; error: string };

const MAX_SHEET_ROWS = 300;
const MAX_SHEET_COLUMNS = 80;
const MAX_SLIDES = 80;
const MAX_BLOCKS = 500;

function nodeText(node: OfficeContentNode): string {
  if (typeof node.text === "string" && node.text.trim()) return node.text;
  return (node.children ?? []).map(nodeText).filter(Boolean).join("");
}

function nodeRuns(node: OfficeContentNode): OfficePreviewRun[] {
  const runs: OfficePreviewRun[] = [];
  const visit = (item: OfficeContentNode): void => {
    if (item.type === "text" && typeof item.text === "string") {
      const formatting = item.formatting;
      runs.push({
        text: item.text,
        ...(formatting?.bold ? { bold: true } : {}),
        ...(formatting?.italic ? { italic: true } : {}),
        ...(formatting?.underline ? { underline: true } : {}),
        ...(formatting?.strikethrough ? { strike: true } : {}),
        ...(formatting?.color ? { color: formatting.color } : {}),
        ...(formatting?.backgroundColor ? { backgroundColor: formatting.backgroundColor } : {}),
        ...(formatting?.font ? { font: formatting.font } : {}),
        ...(formatting?.size ? { size: formatting.size } : {}),
        ...(formatting?.subscript ? { subscript: true } : {}),
        ...(formatting?.superscript ? { superscript: true } : {}),
      });
      return;
    }
    for (const child of item.children ?? []) visit(child);
  };
  for (const child of node.children ?? []) visit(child);
  const text = runs.map((run) => run.text).join("");
  return text.trim() ? runs : [];
}

function tableRows(node: OfficeContentNode): OfficePreviewTableCell[][] {
  const rows: OfficePreviewTableCell[][] = [];
  const sourceRows = node.children ?? [];
  for (const row of sourceRows) {
    const cells: OfficePreviewTableCell[] = [];
    for (const cell of row.children ?? []) {
      if (cell.type !== "cell") continue;
      const meta = cell.metadata;
      cells.push({
        text: nodeText(cell).trim(),
        ...(nodeRuns(cell).length > 0 ? { runs: nodeRuns(cell) } : {}),
        ...(meta?.row !== undefined ? { row: meta.row } : {}),
        ...(meta?.col !== undefined ? { col: meta.col } : {}),
        ...(meta?.rowSpan && meta.rowSpan > 1 ? { rowSpan: Math.min(meta.rowSpan, 100) } : {}),
        ...(meta?.colSpan && meta.colSpan > 1 ? { colSpan: Math.min(meta.colSpan, MAX_SHEET_COLUMNS) } : {}),
        ...(meta?.align ? { align: meta.align } : {}),
        ...(meta?.backgroundColor ? { background: meta.backgroundColor } : {}),
      });
    }
    rows.push(cells);
  }
  return rows;
}

function blockOf(node: OfficeContentNode, attachments?: ReadonlyMap<string, string>): OfficePreviewBlock | null {
  switch (node.type) {
    case "heading": {
      const meta = node.metadata as { level?: number; alignment?: "left" | "center" | "right" | "justify"; spacing?: { before?: number; after?: number }; style?: string } | undefined;
      return { type: "heading", level: Math.min(6, Math.max(1, meta?.level ?? 1)), text: nodeText(node).trim(), runs: nodeRuns(node), ...(meta?.alignment ? { align: meta.alignment } : {}), ...(meta?.spacing?.before !== undefined ? { spaceBefore: meta.spacing.before } : {}), ...(meta?.spacing?.after !== undefined ? { spaceAfter: meta.spacing.after } : {}), ...(meta?.style ? { style: meta.style } : {}) };
    }
    case "paragraph": {
      const meta = node.metadata as { alignment?: "left" | "center" | "right" | "justify"; spacing?: { before?: number; after?: number }; style?: string } | undefined;
      const text = nodeText(node).trim();
      if (!text) {
        const image = (node.children ?? []).find((child) => child.type === "image");
        return image ? blockOf(image, attachments) : null;
      }
      return { type: "paragraph", text, runs: nodeRuns(node), ...(meta?.alignment ? { align: meta.alignment } : {}), ...(meta?.spacing?.before !== undefined ? { spaceBefore: meta.spacing.before } : {}), ...(meta?.spacing?.after !== undefined ? { spaceAfter: meta.spacing.after } : {}), ...(meta?.style ? { style: meta.style } : {}) };
    }
    case "list": {
      const items = (node.children ?? []).map((child) => nodeText(child).trim()).filter(Boolean);
      const itemRuns = (node.children ?? []).map((child) => nodeRuns(child)).filter((runs) => runs.length > 0);
      return items.length > 0 ? { type: "list", ordered: (node.metadata as { listType?: "ordered" | "unordered" } | undefined)?.listType === "ordered", items, ...(itemRuns.length > 0 ? { itemRuns } : {}), ...((node.metadata as { alignment?: "left" | "center" | "right" | "justify" } | undefined)?.alignment ? { align: (node.metadata as { alignment?: "left" | "center" | "right" | "justify" }).alignment } : {}) } : null;
    }
    case "table": {
      const rows = tableRows(node);
      return rows.length > 0 ? { type: "table", rows } : null;
    }
    case "code":
      return { type: "code", text: nodeText(node).trim() };
    case "image": {
      const attachmentName = (node.metadata as { attachmentName?: string } | undefined)?.attachmentName;
      return { type: "image", alt: (node.metadata as { altText?: string } | undefined)?.altText?.trim() || "文档内图片", ...(attachmentName && attachments?.get(attachmentName) ? { src: attachments.get(attachmentName)! } : {}) };
    }
    case "break":
      return { type: "break" };
    case "slide":
    case "page":
    case "sheet":
    case "row":
    case "cell":
      return null;
    default:
      return nodeText(node).trim()
        ? { type: "paragraph", text: nodeText(node).trim(), runs: nodeRuns(node) }
        : null;
  }
}

function blocksOf(nodes: readonly OfficeContentNode[], limit = MAX_BLOCKS, attachments?: ReadonlyMap<string, string>): OfficePreviewBlock[] {
  const blocks: OfficePreviewBlock[] = [];
  for (const node of nodes) {
    if (blocks.length >= limit) break;
    const block = blockOf(node, attachments);
    if (block) {
      if (block.type === "paragraph" && !block.text) continue;
      blocks.push(block);
    }
    if (node.children && !["table", "list", "paragraph", "heading", "slide", "sheet", "row", "cell"].includes(node.type)) {
      blocks.push(...blocksOf(node.children, limit - blocks.length, attachments));
    }
  }
  return blocks.slice(0, limit);
}

function sheetFromNode(node: OfficeContentNode, fallbackName: string): OfficePreviewSheet {
  const sourceRows = node.children ?? [];
  const rows: OfficePreviewCell[][] = [];
  let columns = 0;
  let truncated = sourceRows.length > MAX_SHEET_ROWS;
  sourceRows.slice(0, MAX_SHEET_ROWS).forEach((row, rowIndex) => {
    const cells: OfficePreviewCell[] = [];
    (row.children ?? []).forEach((cell, index) => {
      if (cell.type !== "cell") return;
      const meta = cell.metadata;
      const col = Math.min(meta?.col ?? index, MAX_SHEET_COLUMNS - 1);
      const colSpan = Math.max(1, meta?.colSpan ?? 1);
      const rowSpan = Math.max(1, meta?.rowSpan ?? 1);
      if (col + colSpan > MAX_SHEET_COLUMNS) truncated = true;
      columns = Math.max(columns, Math.min(MAX_SHEET_COLUMNS, col + colSpan));
      cells.push({
        row: rowIndex,
        col,
        text: (meta?.shownText ?? nodeText(cell)).trim(),
        ...(rowSpan > 1 ? { rowSpan: Math.min(rowSpan, MAX_SHEET_ROWS) } : {}),
        ...(colSpan > 1 ? { colSpan: Math.min(colSpan, MAX_SHEET_COLUMNS - col) } : {}),
        ...(meta?.align ? { align: meta.align } : {}),
        ...(meta?.backgroundColor ? { background: meta.backgroundColor } : {}),
      });
    });
    rows.push(cells.sort((a, b) => a.col - b.col));
  });
  return {
    name: (node.metadata as { sheetName?: string } | undefined)?.sheetName?.trim() || fallbackName,
    rows,
    columns: Math.max(1, columns),
    rowCount: rows.length,
    truncated,
  };
}

function sheetsFromAst(ast: OfficeParserAST, fallbackName: string): OfficePreviewSheet[] {
  const sheets = ast.content.filter((node) => node.type === "sheet").map((node) => sheetFromNode(node, fallbackName));
  if (sheets.length > 0) return sheets;
  const table = ast.content.find((node) => node.type === "table");
  if (table) {
    return [{
      name: fallbackName,
      rows: tableRows(table).map((cells, row) => cells.map((cell, col) => ({ ...cell, row, col }))),
      columns: Math.max(1, ...tableRows(table).map((cells) => cells.length)),
      rowCount: tableRows(table).length,
      truncated: false,
    }];
  }
  return [];
}

function slidesFromAst(ast: OfficeParserAST): OfficePreviewSlide[] {
  const slides = ast.content.filter((node) => node.type === "slide");
  const slideWidth = ast.metadata?.pageSetup?.width ?? 960;
  const slideHeight = ast.metadata?.pageSetup?.height ?? 540;
  const attachments = new Map(
    ast.attachments
      .filter((attachment) => attachment.type === "image" && attachment.name && attachment.data)
      .map((attachment) => [attachment.name!, `data:${attachment.mimeType};base64,${attachment.data}`]),
  );

  return slides.slice(0, MAX_SLIDES).map((slide, index) => {
    const elements: OfficeSlideElement[] = [];
    const textBoxes = new Map<string, Extract<OfficeSlideElement, { type: "text" }>>();
    let title = "";

    for (const child of slide.children ?? []) {
      const bounds = child.bounds;
      if (!bounds) {
        if (!title && (child.type === "heading" || child.type === "paragraph")) {
          title = nodeText(child).trim();
        }
        continue;
      }
      const box = { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height };

      if (child.type === "drawing") {
        const meta = child.metadata as { geometry?: string; fill?: string; line?: { color?: string; width?: number }; rotation?: number } | undefined;
        elements.push({ type: "shape", ...box, ...(meta?.geometry ? { geometry: meta.geometry } : {}), ...(meta?.fill ? { fill: meta.fill } : {}), ...(meta?.line?.color ? { stroke: meta.line.color } : {}), ...(meta?.line?.width ? { strokeWidth: meta.line.width } : {}), ...(meta?.rotation ? { rotation: meta.rotation } : {}) });
        continue;
      }

      if (child.type === "paragraph" || child.type === "heading") {
        const key = `${Math.round(bounds.x)}:${Math.round(bounds.y)}:${Math.round(bounds.width)}:${Math.round(bounds.height)}`;
        let element = textBoxes.get(key);
        if (!element) {
          const firstRun = nodeRuns(child)[0];
          const rawSize = (child.children?.[0]?.formatting as { size?: string } | undefined)?.size;
          const fontSize = rawSize ? Number.parseFloat(rawSize) : undefined;
          const meta = child.metadata as { align?: "left" | "center" | "right" } | undefined;
          element = { type: "text", ...box, lines: [], ...(meta?.align ? { align: meta.align } : {}), ...(firstRun?.color ? { color: firstRun.color } : {}), ...(firstRun?.bold ? { bold: true } : {}), ...(fontSize && Number.isFinite(fontSize) ? { fontSize } : {}) };
          textBoxes.set(key, element);
          elements.push(element);
        }
        const text = nodeText(child).trim();
        if (text) {
          element.lines.push(nodeRuns(child).length > 0 ? nodeRuns(child) : [{ text }]);
          if (!title && child.type === "heading") title = text;
          if (!title && element.lines.length === 1 && text.length <= 80) title = text;
        }
        continue;
      }

      if (child.type === "table") {
        const rows = tableRows(child);
        if (rows.length > 0) elements.push({ type: "table", ...box, rows });
        continue;
      }

      if (child.type === "image") {
        const name = (child.metadata as { attachmentName?: string } | undefined)?.attachmentName;
        const src = name ? attachments.get(name) : undefined;
        if (src) elements.push({ type: "image", ...box, src, alt: (child.metadata as { altText?: string } | undefined)?.altText || name || "幻灯片图片" });
      }
    }

    return { index: slide.metadata?.slideNumber ?? index + 1, title, ...(slide.metadata?.background ? { background: slide.metadata.background } : {}), width: slideWidth, height: slideHeight, elements, blocks: blocksOf(slide.children ?? []) };
  });
}

export function projectOfficeAst(ast: OfficeParserAST, fileName = "资料"): OfficePreviewResult {
  const ext = fileName.split(".").pop()?.toLowerCase() ?? "";
  if (ast.type === "xlsx" || ast.type === "ods" || ast.type === "csv") {
    const sheets = sheetsFromAst(ast, fileName.replace(/\.[^.]+$/, "") || "工作表");
    return sheets.length > 0
      ? { ok: true, kind: "spreadsheet", sheets }
      : { ok: false, error: "这个表格里没有可显示的内容。" };
  }
  if (ast.type === "pptx" || ast.type === "odp" || ext === "pptx" || ext === "odp") {
    const slides = slidesFromAst(ast);
    return slides.length > 0
      ? { ok: true, kind: "presentation", slides }
      : { ok: false, error: "这个演示文稿里没有可显示的页面。" };
  }
  const documentAttachments = new Map(
    ast.attachments
      .filter((attachment) => attachment.type === "image" && attachment.name && attachment.data)
      .map((attachment) => [attachment.name!, `data:${attachment.mimeType};base64,${attachment.data}`]),
  );
  const blocks = blocksOf(ast.content, MAX_BLOCKS, documentAttachments);
  return blocks.length > 0
    ? { ok: true, kind: "document", blocks }
    : { ok: false, error: "文档里没有可显示的正文。" };
}

/** 动态加载 officeparser（桌面端优先走 Rust heming-native.exe）；返回值是投影后的安全结构，不把 AST 留在 React 状态里。 */
export async function parseOfficePreview(blob: Blob, fileName: string): Promise<OfficePreviewResult> {
  try {
    const ext = fileName.includes(".") ? fileName.split(".").pop()!.toLowerCase() : "docx";
    const nativeBridge = (globalThis as {
      __heming_native?: { call: <T>(method: string, params?: Record<string, unknown>) => Promise<T> };
    }).__heming_native;
    if (nativeBridge && ext !== "rtf") {
      const bytes = new Uint8Array(await blob.arrayBuffer());
      let binary = "";
      const chunk = 0x8000;
      for (let i = 0; i < bytes.length; i += chunk) {
        binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
      }
      return await nativeBridge.call<OfficePreviewResult>("office.preview", {
        ext,
        dataBase64: btoa(binary),
      });
    }

    const { parseOffice } = await import("officeparser/slim");
    const isPresentation = /\.(pptx|odp)$/i.test(fileName);
    const isDocumentWithAssets = /\.(docx|odt|rtf)$/i.test(fileName);
    const ast = await parseOffice(blob, {
      extractAttachments: isPresentation || isDocumentWithAssets,
      includeRawContent: false,
      ignorePageGeometry: false,
    });
    return projectOfficeAst(ast, fileName);
  } catch (error) {
    return {
      ok: false,
      error: `Office 预览失败：${error instanceof Error ? error.message : String(error)}`,
    };
  }
}
