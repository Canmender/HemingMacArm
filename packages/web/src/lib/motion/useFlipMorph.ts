/**
 * FLIP 形变（First–Last–Invert–Play）——灵动岛与折叠容器的位移/尺寸补间。
 *
 * 为什么不用 CSS transition：岛的形态由 React 快照驱动（dormant → compact → expanded），
 * 每次换形态 DOM 尺寸都变，CSS 无法从「上一帧的几何」出发；而 Web Animations API
 * 可以拿到旧矩形、直接对 transform 做两帧补间，且**可打断**——高频点击时新的形变
 * 会取消旧的，不会排队或跳回。
 *
 * 边界（Motion 三律）：只动 `transform` 与 `border-radius`，不碰 width/height/padding；
 * 尊重 `prefers-reduced-motion`；调用方可通过 `disabled`（例如岛暂停动画）直接跳过。
 */
import { useEffect, useRef, type RefObject } from "react";
import { MOTION_3 } from "../tokens.js";

export interface FlipMorphOptions {
  /** 补间时长，默认 280ms（--dur-island-morph）。 */
  durationMs?: number;
  /** 缓动，默认 ζ=0.92 的 linear() 弹簧。 */
  easing?: string;
  /** 是否同时补间圆角（岛展开时 999px → 20px）。 */
  morphRadius?: boolean;
  /** 硬关闭：暂停动画/减少动效时由调用方传入。 */
  disabled?: boolean;
}

const DEFAULT_DURATION_MS = 280;
// WAAPI 不解析 `var(--ease-spring-gentle)`，这里直接用 tokens 的同源字面量。
const DEFAULT_EASING = MOTION_3.easing.springGentle;

function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

function measure(el: HTMLElement): Rect {
  const rect = el.getBoundingClientRect();
  return { x: rect.left, y: rect.top, w: rect.width, h: rect.height };
}

/**
 * @param ref   被观察的元素（几何变化的容器）
 * @param key   形态标识；变化即触发一次 FLIP
 * @param options 时长/缓动/圆角/禁用
 */
export function useFlipMorph(
  ref: RefObject<HTMLElement | null>,
  key: string,
  options: FlipMorphOptions = {},
): void {
  const { durationMs = DEFAULT_DURATION_MS, easing = DEFAULT_EASING, morphRadius = false, disabled = false } = options;
  const prevRectRef = useRef<Rect | null>(null);
  const prevKeyRef = useRef<string | null>(null);
  const animationRef = useRef<Animation | null>(null);

  useEffect(() => {
    const el = ref.current;
    if (!el) {
      prevRectRef.current = null;
      prevKeyRef.current = key;
      return;
    }

    const prev = prevRectRef.current;
    const prevKey = prevKeyRef.current;
    // 先登记新几何：即使本次不播放，下一次也要从「这一帧」出发。
    prevRectRef.current = measure(el);
    prevKeyRef.current = key;

    if (disabled || prefersReducedMotion() || prev === null || prevKey === key) return;
    const next = prevRectRef.current;
    if (next.w === 0 || next.h === 0) return;

    /* 可打断：同一个元素上只保留最新一次形变，避免连续点击叠出多段动画。 */
    for (const running of el.getAnimations()) running.cancel();
    animationRef.current?.cancel();

    const dx = prev.x - next.x;
    const dy = prev.y - next.y;
    // 位移/尺寸变化太小就不播（避免 1px 抖动时闪一下）。
    if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5 && Math.abs(prev.w - next.w) < 2 && Math.abs(prev.h - next.h) < 2) return;

    // 只做温和的等比微缩放与位移+透明度过渡，禁止非等比 scale(sx, sy) 拉伸内部文字与图标。
    const from: Keyframe = {
      transform: `translate(${(dx * 0.35).toFixed(1)}px, ${(dy * 0.35).toFixed(1)}px) scale(0.985)`,
      opacity: 0.88,
      transformOrigin: "top center",
    };
    const to: Keyframe = {
      transform: "translate(0, 0) scale(1)",
      opacity: 1,
      transformOrigin: "top center",
    };
    if (morphRadius) {
      from.borderRadius = "999px";
      to.borderRadius = "20px";
    }

    const animation = el.animate([from, to], {
      duration: durationMs,
      easing,
      fill: "none", // 结束后回到 CSS 的真实几何，不留下 transform 残影
    });
    animationRef.current = animation;

    return () => {
      animation.cancel();
      animationRef.current = null;
    };
    // key 是唯一触发源；options 变化不需要重新 FLIP。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
}
