import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { renderHook } from "@testing-library/react";
import { useRef } from "react";
import { useFlipMorph } from "./useFlipMorph.js";

function rect(x: number, y: number, w: number, h: number): DOMRect {
  return {
    x,
    y,
    width: w,
    height: h,
    left: x,
    top: y,
    right: x + w,
    bottom: y + h,
    toJSON: () => ({}),
  } as DOMRect;
}

function mediaQuery(matches: boolean) {
  return (query: string) => ({
    matches: matches && query.includes("prefers-reduced-motion"),
    media: query,
    onchange: null,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    dispatchEvent: vi.fn(),
  });
}

describe("useFlipMorph（可打断 WAAPI FLIP）", () => {
  let animate: ReturnType<typeof vi.fn>;
  let getBoundingClientRect: ReturnType<typeof vi.fn>;
  let currentRect: DOMRect;

  beforeEach(() => {
    currentRect = rect(0, 0, 100, 40);
    getBoundingClientRect = vi.fn(() => currentRect);
    HTMLElement.prototype.getBoundingClientRect = getBoundingClientRect as unknown as () => DOMRect;
    animate = vi.fn(() => ({ cancel: vi.fn(), finished: Promise.resolve() }));
    HTMLElement.prototype.animate = animate as unknown as HTMLElement["animate"];
    HTMLElement.prototype.getAnimations = vi.fn(() => []) as unknown as () => Animation[];
    vi.stubGlobal("matchMedia", mediaQuery(false));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function mount(key: string, options?: Parameters<typeof useFlipMorph>[2]) {
    return renderHook(
      ({ morphKey, opts }) => {
        const ref = useRef<HTMLDivElement | null>(null);
        if (ref.current === null) ref.current = document.createElement("div");
        useFlipMorph(ref, morphKey, opts);
        return ref;
      },
      { initialProps: { morphKey: key, opts: options } },
    );
  }

  it("形态变化时从上一帧矩形补间位移与缩放", () => {
    const { rerender } = mount("dormant");
    // 首次 effect 只登记几何，不播放。
    expect(animate).not.toHaveBeenCalled();

    currentRect = rect(10, 4, 200, 80);
    rerender({ morphKey: "compact", opts: undefined });
    expect(animate).toHaveBeenCalledTimes(1);
    const [from, to] = animate.mock.calls[0]?.[0] as [Keyframe, Keyframe];
    // 为避免非等比缩放拉伸文字，当前实现只做 35% 位移 + 0.985 等比微缩放。
    expect(from.transform).toBe("translate(-3.5px, -1.4px) scale(0.985)");
    expect(to.transform).toBe("translate(0, 0) scale(1)");
    expect(animate.mock.calls[0]?.[1]).toMatchObject({ fill: "none" });
  });

  it("同一形态重复渲染不重放；几何几乎不变时也不播放", () => {
    const { rerender } = mount("compact");
    rerender({ morphKey: "compact", opts: undefined });
    expect(animate).not.toHaveBeenCalled();

    currentRect = rect(0, 0.2, 100, 40);
    rerender({ morphKey: "expanded", opts: undefined });
    // 0.2px / 0.5% 级别的抖动被阈值滤掉。
    expect(animate).not.toHaveBeenCalled();
  });

  it("morphRadius 时额外补间圆角（药丸 → 20px 面板）", () => {
    const { rerender } = mount("compact", { morphRadius: true });
    currentRect = rect(10, 4, 200, 80);
    rerender({ morphKey: "expanded", opts: { morphRadius: true } });
    const [from, to] = animate.mock.calls[0]?.[0] as [Keyframe, Keyframe];
    expect(from.borderRadius).toBe("999px");
    expect(to.borderRadius).toBe("20px");
  });

  it("disabled / 减少动效时完全不触碰 WAAPI", () => {
    const { rerender } = mount("compact", { disabled: true });
    currentRect = rect(10, 4, 200, 80);
    rerender({ morphKey: "expanded", opts: { disabled: true } });
    expect(animate).not.toHaveBeenCalled();

    vi.stubGlobal("matchMedia", mediaQuery(true));
    const second = mount("dormant");
    currentRect = rect(10, 4, 200, 80);
    second.rerender({ morphKey: "compact", opts: undefined });
    expect(animate).not.toHaveBeenCalled();
  });

  it("播放前先取消同元素上正在跑的动画（可打断）", () => {
    const running = { cancel: vi.fn(), finished: Promise.resolve() } as unknown as Animation;
    const getAnimations = vi.fn(() => [running]);
    HTMLElement.prototype.getAnimations = getAnimations as unknown as () => Animation[];
    const { rerender } = mount("dormant");
    currentRect = rect(10, 4, 200, 80);
    rerender({ morphKey: "compact", opts: undefined });
    expect(getAnimations).toHaveBeenCalled();
    expect(running.cancel).toHaveBeenCalled();
  });
});
