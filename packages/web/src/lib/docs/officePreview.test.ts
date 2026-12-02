import { describe, expect, it } from "vitest";
import type { OfficeParserAST } from "officeparser";
import { projectOfficeAst } from "./officePreview.js";

function ast(over: Partial<OfficeParserAST>): OfficeParserAST {
  return {
    config: {},
    type: "docx",
    metadata: {},
    content: [],
    attachments: [],
    warnings: [],
    to: async () => ({ value: "", messages: [] }),
    ...over,
  } as unknown as OfficeParserAST;
}

describe("Office 预览投影", () => {
  it("Excel 工作表保留行列与显示文本", () => {
    const result = projectOfficeAst(ast({
      type: "xlsx",
      content: [{
        type: "sheet",
        metadata: { sheetName: "预算" },
        children: [{
          type: "row",
          children: [
            { type: "cell", text: "项目", metadata: { row: 0, col: 0 } },
            { type: "cell", text: "金额", metadata: { row: 0, col: 1 } },
          ],
        }, {
          type: "row",
          children: [
            { type: "cell", text: "服务器", metadata: { row: 1, col: 0 } },
            { type: "cell", text: "1200", metadata: { row: 1, col: 1, shownText: "¥1,200" } },
          ],
        }],
      }],
    }), "预算.xlsx");

    expect(result.ok).toBe(true);
    if (!result.ok || result.kind !== "spreadsheet") throw new Error("应为表格预览");
    expect(result.sheets[0]?.name).toBe("预算");
    expect(result.sheets[0]?.rows[1]?.[1]?.text).toBe("¥1,200");
  });

  it("PPT 按页投影，后续页保留独立正文", () => {
    const result = projectOfficeAst(ast({
      type: "pptx",
      content: [
        { type: "slide", metadata: { slideNumber: 1 }, children: [{ type: "heading", text: "封面", metadata: { level: 1 } }, { type: "paragraph", text: "开场" }] },
        { type: "slide", metadata: { slideNumber: 2 }, children: [{ type: "heading", text: "结论", metadata: { level: 1 } }, { type: "paragraph", text: "测算结果" }] },
      ],
    }), "汇报.pptx");

    expect(result.ok).toBe(true);
    if (!result.ok || result.kind !== "presentation") throw new Error("应为演示预览");
    expect(result.slides.map((slide) => slide.title)).toEqual(["封面", "结论"]);
    expect(result.slides[1]?.blocks).toContainEqual(expect.objectContaining({ type: "paragraph", text: "测算结果" }));
  });

  it("PPT 保留背景、形状、位置、图片和文本画面", () => {
    const result = projectOfficeAst(ast({
      type: "pptx",
      metadata: { pageSetup: { width: 960, height: 540 } } as never,
      attachments: [{ type: "image", mimeType: "image/png", name: "photo.png", data: "YWJj" } as never],
      content: [{
        type: "slide",
        metadata: { slideNumber: 1, background: "#F7F4ED" },
        children: [
          { type: "drawing", bounds: { x: 40, y: 40, width: 300, height: 200 }, metadata: { geometry: "roundRect", fill: "#1F2D3D", line: { color: "#A63D2E", width: 3 } } },
          { type: "paragraph", text: "发布计划", bounds: { x: 70, y: 80, width: 200, height: 50 }, children: [{ type: "text", text: "发布计划", formatting: { bold: true, color: "#FFFFFF", size: "28pt" } }] },
          { type: "image", bounds: { x: 520, y: 100, width: 240, height: 150 }, metadata: { attachmentName: "photo.png", altText: "配图" } },
        ],
      }],
    }), "画面.pptx");

    expect(result.ok).toBe(true);
    if (!result.ok || result.kind !== "presentation") throw new Error("应为演示预览");
    const slide = result.slides[0]!;
    expect(slide.width).toBe(960);
    expect(slide.height).toBe(540);
    expect(slide.background).toBe("#F7F4ED");
    expect(slide.elements.map((element) => element.type)).toEqual(["shape", "text", "image"]);
    expect(slide.elements[0]).toMatchObject({ type: "shape", fill: "#1F2D3D", geometry: "roundRect" });
    expect(slide.elements[1]).toMatchObject({ type: "text", fontSize: 28 });
    expect(slide.elements[2]).toMatchObject({ type: "image", src: "data:image/png;base64,YWJj" });
  });

  it("Word 文档保留标题与表格结构", () => {
    const result = projectOfficeAst(ast({
      type: "docx",
      content: [
        { type: "heading", text: "说明", metadata: { level: 2, alignment: "center", spacing: { after: 12 }, style: "Heading2" } },
        { type: "paragraph", text: "正文内容", metadata: { alignment: "right" }, children: [{ type: "text", text: "正文内容", formatting: { bold: true, color: "#A63D2E", font: "Aptos", size: "12pt" } }] },
        { type: "table", children: [{ type: "row", children: [{ type: "cell", text: "A" }, { type: "cell", text: "B" }] }] },
        { type: "image", metadata: { attachmentName: "word.png", altText: "文档图片" } },
      ],
      attachments: [{ type: "image", mimeType: "image/png", name: "word.png", data: "YWJj" } as never],
    }), "说明.docx");

    expect(result.ok).toBe(true);
    if (!result.ok || result.kind !== "document") throw new Error("应为文档预览");
    expect(result.blocks.map((block) => block.type)).toEqual(["heading", "paragraph", "table", "image"]);
    expect(result.blocks[0]).toMatchObject({ type: "heading", align: "center", spaceAfter: 12 });
    expect(result.blocks[1]).toMatchObject({ type: "paragraph", align: "right" });
    expect(result.blocks[1]?.type === "paragraph" ? result.blocks[1].runs[0] : null).toMatchObject({ font: "Aptos", size: "12pt", color: "#A63D2E", bold: true });
    expect(result.blocks[3]).toMatchObject({ type: "image", src: "data:image/png;base64,YWJj" });
  });
});
