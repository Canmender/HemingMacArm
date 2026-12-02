import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { CSSProperties } from "react";
import { TabIndicator } from "./TabIndicator.js";

/**
 * UPG-CHAT-MOTION-012：页签指示条基元的可观察契约——
 * 它必须是 aria-hidden 的纯装饰元素，位置/宽度只通过 CSS 变量交给 transform，
 * 不给读屏添一个空节点，也不参与布局（absolutely positioned + pointer-events: none
 * 由 .m-tab-ind 承担）。
 */
const style = { "--tab-x": "42px", "--tab-w": 88 } as CSSProperties;

describe("TabIndicator", () => {
  it("默认渲染下划线指示条，位置与宽度走 CSS 变量", () => {
    const { container } = render(<TabIndicator style={style} />);
    const el = container.querySelector(".m-tab-ind");
    expect(el).not.toBeNull();
    expect(el).toHaveAttribute("aria-hidden", "true");
    expect(el?.getAttribute("style")).toContain("--tab-x: 42px");
    expect(el?.getAttribute("style")).toContain("--tab-w: 88");
    expect(el?.className).not.toContain("m-tab-ind--pill");
  });

  it("分段控件用 pill 变体：同一关键帧、不同形状", () => {
    const { container } = render(<TabIndicator style={style} variant="pill" />);
    const el = container.querySelector(".m-tab-ind--pill");
    expect(el).not.toBeNull();
    expect(el).toHaveAttribute("aria-hidden", "true");
  });

  it("指示条不带文本，不进无障碍树", () => {
    render(<TabIndicator style={style} />);
    expect(screen.queryByRole("img")).toBeNull();
    expect(screen.queryByText(/./)).toBeNull();
  });
});
