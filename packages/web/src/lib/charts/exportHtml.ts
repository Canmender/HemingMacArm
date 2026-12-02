/**
 * 导出单文件 HTML。
 *
 * 沿用 Lieflat Charts 的交付形态：图表是一份**自包含**的 HTML 文件——
 * 内联样式、内联 SVG，不依赖外部资源，双击就能看、能发出去。
 *
 * 与上游的差别：上游的模板靠 CDN 拉 Chart.js/ECharts，离线打不开；
 * 和鸣的图表全部是手写 SVG，**离线可用**，字体回落到系统无衬线。
 */

import { CHART_MOTION_CSS, renderChart } from "./renderer.js";
import { FONT, esc } from "./tokens.js";
import type { ChartSpec } from "./spec.js";

/**
 * 生成单文件 HTML。
 *
 * @param spec 图表规范
 * @param opts.title 页面标题（默认用图表标题）
 */
export function exportChartHtml(spec: ChartSpec, opts: { title?: string } = {}): string {
  // UPG-CHAT-DESIGN-008：导出的是自包含文件，无法读工作台的 data-theme，
  // 于是两主题各渲染一份 SVG，用 prefers-color-scheme 切换（零运行时、离线可用）。
  const light = renderChart({ ...spec, dark: false }, { animate: true });
  const dark = renderChart({ ...spec, dark: true }, { animate: true });
  const pageTitle = opts.title || spec.title || "图表";
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(pageTitle)}</title>
<style>
  :root{color-scheme:light dark}
  *{margin:0;padding:0;box-sizing:border-box}
  body{font-family:${FONT.family};
    font-variant-numeric:${FONT.variantNumeric};padding:32px;-webkit-font-smoothing:antialiased}
  .wrap{max-width:${spec.type === "F10" || spec.type === "L16" ? 900 : 720}px;margin:0 auto}
  svg{display:block;width:100%;height:auto}
  .chart-light,.chart-dark{display:flex}
  @media (prefers-color-scheme:dark){
    body{background:${dark.background};color:${DARK_INK}}
    .chart-light{display:none}
  }
  @media (prefers-color-scheme:light){
    body{background:${light.background};color:${LIGHT_INK}}
    .chart-dark{display:none}
  }
${CHART_MOTION_CSS}
</style>
</head>
<body>
<div class="wrap">
  <div class="chart-light" style="background:${light.background}">${light.svg}</div>
  <div class="chart-dark" style="background:${dark.background}">${dark.svg}</div>
</div>
</body>
</html>
`;
}

const LIGHT_INK = "#1A1A1A";
const DARK_INK = "#F2F4F7";

/** 建议的文件名：图表标题 + 图型，无标题时用时间戳。 */
export function chartFileName(spec: ChartSpec): string {
  const base = (spec.title || "").trim();
  const cleaned = base.replace(/[<>:"/\\|?*\x00-\x1f]/g, "-").replace(/\s+/g, "-");
  // 按 Unicode 码点截断：slice(0, 48) 按 UTF-16 单元计数，会把 48 位上的
  // emoji/生僻字代理对劈开，生成带孤立代理项的非法文件名（d.413.4.197.x）。
  const chars = Array.from(cleaned);
  const safe = base ? (chars.length <= 48 ? cleaned : chars.slice(0, 48).join("")) : "chart";
  return `${safe || "chart"}-${spec.type}.html`;
}
