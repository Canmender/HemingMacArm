import { describe, it, expect, afterEach } from "vitest";
import { render, screen, cleanup } from "@testing-library/react";
import { RollingNumber } from "./RollingNumber.js";

describe("RollingNumber（机械计数器）", () => {
  afterEach(() => cleanup());

  it("完整数值只给读屏器，视觉层是 aria-hidden 的滚轮", () => {
    render(<RollingNumber value={1234} />);
    // 读屏器读到的是 1,234，不是四位数字的轮播。
    expect(screen.getByText("1,234")).toBeInTheDocument();
    expect(screen.getByText("1,234").className).toContain("sr-only");
    const visual = document.querySelector('[aria-hidden="true"]');
    expect(visual).not.toBeNull();
    expect(visual?.textContent).toContain("1");
  });

  it("每一位是一列 0–9，位移用 translateY（只动 transform）", () => {
    const { container } = render(<RollingNumber value={7} />);
    const column = container.querySelector<HTMLElement>('[style*="translateY"]');
    expect(column).not.toBeNull();
    // 数字 7 → 上移 7 格（每格 10%）。
    expect(column?.style.transform).toBe("translateY(calc(-1 * 7 * 10%))");
    expect(column?.className).toContain("transition-transform");
    expect(column?.className).toContain("motion-reduce:transition-none");
    expect(column?.style.transitionTimingFunction).toContain("--ease-spring-snappy");
    // 一列十格：0–9 全在，滚轮才有「翻页」的物理感。
    expect(column?.children.length).toBe(10);
  });

  it("千分位逗号按静态字符渲染，不参与滚动", () => {
    const { container } = render(<RollingNumber value={12345} />);
    const digits = container.querySelectorAll('[style*="translateY"]');
    // 12,345 → 5 个数字位，逗号是普通文本。
    expect(digits.length).toBe(5);
    expect(container.textContent).toContain(",");
  });

  it("负数与小数被夹到非负整数（计数场景不该出现 -1 或 0.5）", () => {
    const { container } = render(<RollingNumber value={-3} />);
    expect(container.textContent).toContain("0");
    const second = render(<RollingNumber value={2.9} />);
    expect(second.container.textContent).toContain("2");
  });
});
