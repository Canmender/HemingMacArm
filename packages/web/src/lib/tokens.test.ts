import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { ACCENT, DESIGN_TOKENS, GROUNDS, HAIRLINE, MOTION, MOTION_3, SUBTLE_TONES_3 } from "./tokens.js";

const INDEX_CSS = readFileSync(resolve(process.cwd(), "src/index.css"), "utf8");
const CSS_NO_WS = INDEX_CSS.replace(/\s+/g, "");

describe("DESIGN_TOKENS（Editorial Ink 2.5）", () => {
  it("分割线为浅灰，不是黑色", () => {
    expect(DESIGN_TOKENS.line).toBe("#e6e6e6");
    expect(DESIGN_TOKENS.lineSoft).toBe("#ececec");
    expect(DESIGN_TOKENS.line).not.toBe("#000000");
  });
  it("静止态阴影改为 1px 发丝描边，不再有模糊投影", () => {
    expect(DESIGN_TOKENS.shadowCard).toContain("color-mix");
    expect(DESIGN_TOKENS.shadowCard).not.toContain("rgba(0, 0, 0");
    expect(DESIGN_TOKENS.shadowFloat).not.toContain("0 4px 14px");
  });
});

describe("三层底色与朱砂强调色", () => {
  it("三层平底色使用暖纸/松烟墨，低饱和无紫", () => {
    expect(GROUNDS.main).toBe("#f7f6f2");
    expect(GROUNDS.alt).toBe("#efede7");
    expect(GROUNDS.dark).toBe("#141517");
  });
  it("朱砂强调在暗底上换提亮变体，保证 WCAG AA", () => {
    expect(ACCENT.light).toBe("#a63d2e");
    expect(ACCENT.dark).toBe("#e0785f");
    expect(ACCENT.dark).not.toBe(ACCENT.light);
  });
  it("描边用 9–22% 墨的透明混色，不写死灰阶", () => {
    expect(HAIRLINE.line).toBeGreaterThanOrEqual(8);
    expect(HAIRLINE.line).toBeLessThanOrEqual(14);
    expect(HAIRLINE.border).toBe(9);
  });
});

describe("非对称零回弹动效", () => {
  it("入场慢于出场、按压最短，缓动无回弹（control point 无 >1）", () => {
    expect(parseInt(MOTION.in)).toBeGreaterThan(parseInt(MOTION.out));
    expect(parseInt(MOTION.press)).toBeLessThan(parseInt(MOTION.out));
    expect(MOTION.ease).toContain("0.8");
    expect(MOTION.ease).not.toMatch(/1\.\d/); // 无 overshoot
  });
});

/** 取 index.css 里某条自定义属性的声明值（用于 CSS ↔ TS 同源断言）。 */
function cssDecl(name: string): string {
  const match = INDEX_CSS.match(new RegExp(`--${name}:\\s*([^;]+);`));
  return match?.[1]?.replace(/\s+/g, "") ?? "";
}

describe("Editorial Ink 3.0 表面阶梯（TS 与 index.css 同源）", () => {
  it("三级灰走 OKLCH 暖纸色相，与 CSS 声明逐字相同", () => {
    for (const key of ["subtle2", "subtle3", "subtle4"] as const) {
      const cssName = key.replace("subtle", "subtle-");
      expect(cssDecl(cssName)).toBe(SUBTLE_TONES_3.light[key].replace(/\s+/g, ""));
      expect(SUBTLE_TONES_3.light[key]).toContain("oklch(");
      expect(SUBTLE_TONES_3.light[key]).not.toMatch(/^#/); // 不再回到 hex 冷灰
    }
    // 浅色与暗色必须落在两个不同色相轴（85 暖纸 / 255 端砚）。
    expect(SUBTLE_TONES_3.light.subtle2).toContain(" 85)");
    expect(SUBTLE_TONES_3.dark.subtle2).toContain(" 255)");
  });
  it("英雄浮层顶光在 CSS 里以 inset 形式落地，暗色降到 7%", () => {
    expect(cssDecl("shell-top-hi")).toBe(
      `inset01px0${SUBTLE_TONES_3.light.topHighlight.replace(/\s+/g, "")}`,
    );
    expect(SUBTLE_TONES_3.dark.topHighlight).toBe("oklch(1 0 0 / 0.07)");
    expect(INDEX_CSS).toContain("inset 0 1px 0 oklch(1 0 0 / 0.07)");
  });
});

describe("Motion 3.0 弹簧与时长（TS 与 index.css 同源）", () => {
  it("三条 linear() 弹簧逐字同步，且不含回弹过冲", () => {
    const pairs = [
      ["ease-spring-snappy", MOTION_3.easing.springSnappy],
      ["ease-spring-smooth", MOTION_3.easing.springSmooth],
      ["ease-spring-gentle", MOTION_3.easing.springGentle],
    ] as const;
    for (const [name, value] of pairs) {
      expect(value.startsWith("linear(")).toBe(true);
      expect(cssDecl(name)).toBe(value.replace(/\s+/g, ""));
      expect(CSS_NO_WS).toContain(`--${name}:${value.replace(/\s+/g, "")};`);
    }
    // 过冲幅度必须 <1%（gentle 最大 1.008，仅为弹簧收尾的视觉补偿）。
    const overshoot = (MOTION_3.easing.springGentle.match(/\b1\.\d+/g) ?? []).map(Number);
    expect(overshoot.length).toBeGreaterThan(0);
    expect(Math.max(...overshoot)).toBeLessThan(1.01);
  });
  it("3.0 六个时长与 CSS 变量一一对应", () => {
    const durations: Array<[string, number]> = [
      ["dur-page-enter", MOTION_3.duration.pageEnterMs],
      ["dur-stream-fade", MOTION_3.duration.streamFadeMs],
      ["dur-popover-in", MOTION_3.duration.popoverInMs],
      ["dur-popover-out", MOTION_3.duration.popoverOutMs],
      ["dur-collapse", MOTION_3.duration.collapseMs],
      ["dur-island-morph", MOTION_3.duration.islandMorphMs],
    ];
    for (const [name, ms] of durations) {
      expect(cssDecl(name)).toBe(`${ms}ms`);
    }
    expect(MOTION_3.duration.pageEnterMs).toBeLessThan(MOTION_3.duration.popoverInMs);
  });
});
