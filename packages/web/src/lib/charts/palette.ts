/**
 * 图表配色 —— 四套预设的色值与选取规则。
 *
 * 移植自 Lieflat Charts 的 `color-presets.js`（PolyForm Noncommercial 1.0.0）。
 * 核心约束照搬：**同一份图只锁一套色彩系统，不得混用**。
 *
 * - mono：黑白灰，明度即数据，是保底方案；
 * - porcelain（青瓷蓝）：单色相蓝阶，适合有序数据（进度/热力/时间序列）；
 * - palm（椰林绿）：色相=类目，适合几个互不排序的类目并列；
 * - wire（编辑部红）：灰阶承载数据 + 一点橙作视线落点，橙永远只给一个元素。
 */

export type PaletteName = "mono" | "porcelain" | "palm" | "wire";

export interface Palette {
  name: PaletteName;
  cn: string;
  /** 纸（背景）。 */
  bg: string;
  /** 墨（主数据与文字）。 */
  txt: string;
  /** 次级文字。 */
  mut: string;
  /** 轴标签。 */
  lab: string;
  /** 来源行 / 辅助刻度。 */
  faint: string;
  /** 网格线。 */
  grid: string;
  /** 主数据色。 */
  data: string;
  /** 次数据色。 */
  data2: string;
  /** 视线落点（仅一元素）。 */
  hero: string;
  /** 热力色阶（浅→深）。 */
  ramp: string[];
  /** 类目色（多系列）。 */
  cat: string[];
}

export const PALETTES: Record<PaletteName, Palette> = {
  mono: {
    name: "mono",
    cn: "黑白灰",
    bg: "#F7F6F2",
    txt: "#1A1A1A",
    mut: "#57544E",
    lab: "#57544E",
    faint: "#9E9B93",
    grid: "#E4E2DB",
    data: "#1A1A1A",
    data2: "#6B6860",
    hero: "#1A1A1A",
    ramp: ["#F7F6F2", "#DCDAD3", "#ABA8A0", "#8D8A82", "#45433E", "#1A1A1A"],
    cat: ["#1A1A1A", "#45433E", "#6B6860", "#8D8A82", "#ABA8A0", "#C6C3BB", "#DCDAD3"],
  },
  porcelain: {
    name: "porcelain",
    cn: "青瓷蓝",
    bg: "#F7F6F2",
    txt: "#081F5C",
    mut: "rgba(8,31,92,.60)",
    lab: "rgba(8,31,92,.72)",
    faint: "rgba(8,31,92,.32)",
    grid: "rgba(8,31,92,.16)",
    data: "#334EAC",
    data2: "#7096D1",
    hero: "#081F5C",
    ramp: ["#D0E3FF", "#BAD6EB", "#7096D1", "#334EAC", "#081F5C"],
    cat: ["#081F5C", "#334EAC", "#7096D1", "#BAD6EB", "#8FA8CF", "#C9D9EE"],
  },
  palm: {
    name: "palm",
    cn: "椰林绿",
    bg: "#F7F6F2",
    txt: "#58402E",
    mut: "rgba(88,64,46,.60)",
    lab: "rgba(88,64,46,.72)",
    faint: "rgba(88,64,46,.32)",
    grid: "rgba(88,64,46,.16)",
    data: "#43593B",
    data2: "#77835A",
    hero: "#D4A017",
    ramp: ["#F2D17E", "#C0B37A", "#9EA47B", "#77835A", "#43593B"],
    cat: ["#43593B", "#77835A", "#ACAD79", "#D4A017", "#58402E", "#F2D17E"],
  },
  wire: {
    name: "wire",
    cn: "编辑部红",
    bg: "#EFEDE7",
    txt: "#1F1E1C",
    mut: "rgba(31,30,28,.60)",
    lab: "rgba(31,30,28,.72)",
    faint: "rgba(31,30,28,.32)",
    grid: "rgba(31,30,28,.16)",
    data: "#22211F",
    data2: "#8F8E86",
    hero: "#F5572F",
    ramp: ["#DBDAD3", "#C0BFB7", "#8F8E86", "#5A5954", "#22211F"],
    cat: ["#22211F", "#5A5954", "#8F8E86", "#C0BFB7", "#F5572F", "#A8A79F"],
  },
};

/** 把 hex 颜色按 weight 向目标色混合（0=原色，1=目标色），用于暗底提亮类目色。 */
function lightenToward(hex: string, toward: string, weight: number): string {
  const parse = (s: string): [number, number, number] | null => {
    const m = /^#([0-9a-f]{6})$/i.exec(s);
    if (!m) return null;
    const n = parseInt(m[1]!, 16);
    return [(n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff];
  };
  const a = parse(hex);
  const b = parse(toward);
  if (!a || !b) return hex;
  const mix = (i: number) => Math.round(a[i] * (1 - weight) + b[i] * weight);
  return `#${[mix(0), mix(1), mix(2)].map((v) => v.toString(16).padStart(2, "0")).join("")}`;
}

/**
 * 暗卡下的配色：底为炭黑，其上"墨"反转为纸色。
 * 暗卡只给必须暗底衬托的形，默认浅卡。
 */
export function darkPalette(p: Palette): Palette {
  return {
    ...p,
    bg: "#111214",
    txt: "#F2F4F7",
    mut: "#9EA4B0",
    lab: "#9EA4B0",
    faint: "#55585F",
    grid: "#303339",
    // 暗卡上灰阶反过来：最重要 = 最亮
    ramp: p.ramp.slice().reverse(),
    // 类目色必须彼此可区分：全部压成同一个纸色会让环形/堆叠/散点失去编码含义。
    // 取原类目色提亮（与暗色纸色混合），保留色相差，在端砚底上仍能分辨。
    cat: p.cat.map((hex) => lightenToward(hex, "#F2F4F7", 0.55)),
  };
}

/**
 * 按数据量选色阶。
 * 上游的规矩：类目超过预设容量就换 Mono 灰阶（7 档）。
 */
export function pickPalette(
  name: PaletteName,
  categoryCount: number,
  dark: boolean,
): Palette {
  const base = PALETTES[name] ?? PALETTES.mono;
  if (name === "mono") return dark ? darkPalette(base) : base;
  // 彩色预设容量：porcelain 适合有序（可多档），palm/wire 类目色有限
  const capacity = name === "porcelain" ? 6 : 4;
  if (categoryCount > capacity) {
    const mono = PALETTES.mono;
    return dark ? darkPalette(mono) : mono;
  }
  return dark ? darkPalette(base) : base;
}
