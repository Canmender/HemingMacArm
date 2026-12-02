/**
 * Mono 视觉 token —— 和鸣图表的唯一风格正本。
 *
 * 移植自 Lieflat Charts 的 `mono-tokens.js`（PolyForm Noncommercial 1.0.0），
 * 保留了它的核心主张：
 * - **明度即数据**：最重要 = 最黑，多系列按重要性沿灰阶分配，不按顺序随便拿；
 * - **一律实心**：不透明材质、无渐变、无阴影，质感全靠明度对比与形状；
 * - **单位诚实**：柱的契约是长度∝数值，柱状图不断轴。
 *
 * 与上游的差别：上游是 `window.MONO` 全局对象，这里是纯 TS 常量 + 纯函数，
 * 便于在 React（聊天气泡内渲染）与 Node（导出单文件 HTML）两处共用同一份实现，
 * 也便于测试。
 */

/**
 * 色板：宣纸底 + 端砚墨。
 *
 * UPG-CHAT-DESIGN-008：与全局 Editorial Ink 2.5 的 3-ground 色板对齐，
 * 不再用自有的一套奶油纸/炭黑，避免图表卡片在暗色工作台里像一块白纸。
 */
export const INK = "#1A1A1A";
export const PAPER = "#F7F6F2";
export const MUTED = "#57544E";
export const FAINT = "#B7B4AC";
export const GRID = "#E4E2DB";

/** 7 级灰阶：多系列时按重要性从黑到浅分配（端砚墨 → 宣纸灰）。 */
export const LADDER = [
  "#1A1A1A",
  "#45433E",
  "#6B6860",
  "#8D8A82",
  "#ABA8A0",
  "#C6C3BB",
  "#DCDAD3",
] as const;

/** 5 级简版：少系列场景（如构成图）用，避免浅色档在白底上看不见。 */
export const LADDER_SHORT = ["#1A1A1A", "#45433E", "#8D8A82", "#ABA8A0", "#DCDAD3"] as const;

/**
 * 暗卡专用：底为端砚黑（--g-main 暗色 #111214），其上"墨"反转为纸色。
 * UPG-CHAT-DESIGN-008：暗色不再是孤立的一块炭黑，而是与深色工作台同族。
 */
export const DARK = {
  bg: "#111214",
  ink: "#F2F4F7",
  muted: "#9EA4B0",
  faint: "#55585F",
  grid: "#303339",
  gridSoft: "#26282D",
  ladder: ["#F2F4F7", "#D9DCE2", "#BFC4CD", "#A2A8B3", "#828994", "#636A76", "#454B56"],
} as const;

/**
 * 字体规格（UPG-CHAT-DESIGN-008）。
 * - 禁用 Inter；与全局排版同源用 Instrument Sans，中文回落到系统中文字体。
 * - 展示字重封顶 500/600（禁止 700/800 的营销粗体）。
 * - 字号地板抬到 13px（label）/16px（title）；数值统一 tabular-nums。
 * - 去掉全大写 + 大字距（中文语境无意义）。
 */
export const FONT = {
  family: "Instrument Sans, 'PingFang SC', 'Microsoft YaHei', system-ui, sans-serif",
  title: { size: 18, weight: 500, spacing: "-.01em" },
  sub: { size: 14, weight: 400 },
  src: { size: 13, weight: 500, spacing: "0" },
  value: { size: 13, weight: 600 },
  axis: { size: 13, weight: 500 },
  /** SVG 内最小字号下限：不再有 <13px 的微型文字。 */
  minHalf: 13,
  minWide: 13,
  /** 数值字体特性：等宽数字，避免流式更新时数字左右跳动。 */
  variantNumeric: "tabular-nums",
} as const;

/** 形状规格。 */
export const SHAPE = {
  cardRadius: 24,
  barRadius: 99,
} as const;

/**
 * 动画性格：快进快停，不弹跳。
 * 聊天内渲染的图表默认**不播入场动画**（消息是流式出现的，动画会打架），
 * 只有导出的单文件 HTML 才带动画。
 */
export const MOTION = {
  pop: 360,
  fade: 420,
  draw: 520,
  easing: "cubic-bezier(.22,1,.36,1)",
  hoverOut: 150,
  staggerDot: 12,
  staggerBar: 100,
} as const;

/**
 * 确定性伪随机：演示/占位数据一律用它，不用 Math.random()——
 * 刷新必须长一样，否则截图、录屏、回归对比全部失效。
 */
export function rnd(i: number, k: number): number {
  return Math.abs(((i * 73856093) ^ (k * 19349663)) % 1000) / 1000;
}

/** 极坐标换算（角度制，顺时针为正，与 SVG 的 y 轴向下坐标系一致）。 */
export function pol(cx: number, cy: number, r: number, deg: number): [number, number] {
  const rad = (deg * Math.PI) / 180;
  return [cx + r * Math.cos(rad), cy + r * Math.sin(rad)];
}

/** 环形扇区 path（内半径 r0、外半径 r1，角度制）。 */
export function sectPath(
  cx: number,
  cy: number,
  r0: number,
  r1: number,
  a0: number,
  a1: number,
): string {
  const span = a1 - a0;
  // 整圈（单类目 100% 环形图）：起点与终点重合，单条 arc 是零长度弧会被 SVG 丢弃 →
  // 整块不画。拆成两段 180°：外环顺时钟、内环逆时钟，拼成完整圆环。
  if (span >= 359.999) {
    const mid = a0 + 180;
    const [oa, oay] = pol(cx, cy, r1, a0);
    const [om, omy] = pol(cx, cy, r1, mid);
    const [ia, iay] = pol(cx, cy, r0, a0);
    const [im, imy] = pol(cx, cy, r0, mid);
    return `M${oa} ${oay} A${r1} ${r1} 0 1 1 ${om} ${omy} A${r1} ${r1} 0 1 1 ${oa} ${oay} L${ia} ${iay} A${r0} ${r0} 0 1 0 ${im} ${imy} A${r0} ${r0} 0 1 0 ${ia} ${iay} Z`;
  }
  const big = span > 180 ? 1 : 0;
  const [xa, ya] = pol(cx, cy, r1, a0);
  const [xb, yb] = pol(cx, cy, r1, a1);
  const [xc, yc] = pol(cx, cy, r0, a1);
  const [xd, yd] = pol(cx, cy, r0, a0);
  return `M${xa} ${ya} A${r1} ${r1} 0 ${big} 1 ${xb} ${yb} L${xc} ${yc} A${r0} ${r0} 0 ${big} 0 ${xd} ${yd} Z`;
}

/**
 * HTML 转义：所有进入 SVG/HTML 的文本都要过这一道。
 * 图表标题、来源、轴标签都来自模型输出，属于不可信输入。
 */
export function esc(s: unknown): string {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * 数值格式化：图表里的大数不该写成 "12345678"。
 * 上万走「万」，上亿走「亿」——中文语境下这比 K/M 更自然。
 */
export function fmtNum(v: number, digits = 2): string {
  if (!Number.isFinite(v)) return "—";
  const abs = Math.abs(v);
  if (abs >= 1e8) return `${trimZeros((v / 1e8).toFixed(digits))}亿`;
  if (abs >= 1e4) return `${trimZeros((v / 1e4).toFixed(digits))}万`;
  if (Number.isInteger(v)) return String(v);
  return trimZeros(v.toFixed(digits));
}

function trimZeros(s: string): string {
  return s.includes(".") ? s.replace(/\.?0+$/, "") : s;
}

/**
 * 取一段文本的"刻度数"：轴标签与来源行都全大写、加字距（上游的 source 行规矩）。
 * 中文没有大写概念，保留原样即可。
 */
export function trackText(s: string): string {
  return s;
}
