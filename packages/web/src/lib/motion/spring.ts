/**
 * 速度守恒一阶物理弹簧引擎（用于悬浮灵动岛尺寸与圆角过渡，绝不拉伸文字）。
 */
export interface SpringRect {
  w: number;
  h: number;
  r: number;
}

export interface SpringOptions {
  stiffness?: number;
  damping?: number;
  precision?: number;
  onUpdate: (current: SpringRect) => void;
  onRest?: (final: SpringRect) => void;
}

export function createSpringAnimator(initial: SpringRect, options: SpringOptions) {
  const stiffness = options.stiffness ?? 0.19;
  const damping = options.damping ?? 0.72;
  const precision = options.precision ?? 0.15;

  let cur: SpringRect = { ...initial };
  let target: SpringRect = { ...initial };
  let vel: SpringRect = { w: 0, h: 0, r: 0 };
  let rafId: number | null = null;

  const step = () => {
    vel.w = (vel.w + (target.w - cur.w) * stiffness) * damping;
    vel.h = (vel.h + (target.h - cur.h) * stiffness) * damping;
    vel.r = (vel.r + (target.r - cur.r) * stiffness) * damping;

    cur.w += vel.w;
    cur.h += vel.h;
    cur.r += vel.r;

    const settled =
      Math.abs(target.w - cur.w) < precision &&
      Math.abs(target.h - cur.h) < precision &&
      Math.abs(target.r - cur.r) < precision &&
      Math.abs(vel.w) < precision &&
      Math.abs(vel.h) < precision &&
      Math.abs(vel.r) < precision;

    if (settled) {
      cur = { ...target };
      vel = { w: 0, h: 0, r: 0 };
      rafId = null;
      options.onUpdate({ ...cur });
      options.onRest?.({ ...cur });
      return;
    }

    options.onUpdate({ ...cur });
    rafId = requestAnimationFrame(step);
  };

  return {
    setTarget(next: SpringRect) {
      target = { ...next };
      if (rafId === null) {
        rafId = requestAnimationFrame(step);
      }
    },
    stop() {
      if (rafId !== null) {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
    },
    getCurrent(): SpringRect {
      return { ...cur };
    },
  };
}
