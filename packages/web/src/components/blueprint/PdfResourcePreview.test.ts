import { describe, expect, it } from "vitest";
import { pdfCanvasRatio } from "./PdfResourcePreview.js";

describe("PDF 高 DPI 渲染倍率", () => {
  it("普通屏幕也至少按 4 倍 CSS 像素栅格化，避免缩放后发糊", () => {
    expect(pdfCanvasRatio(360, 612, 792, 1)).toBeGreaterThanOrEqual(4);
  });

  it("高 DPI 屏幕提升倍率，但受最大画布像素预算约束", () => {
    expect(pdfCanvasRatio(360, 612, 792, 2)).toBeGreaterThanOrEqual(4);
    const ratio = pdfCanvasRatio(900, 612, 792, 3);
    expect(ratio * 900 * ratio * (792 / 612)).toBeLessThanOrEqual(16_000_001);
  });
});
