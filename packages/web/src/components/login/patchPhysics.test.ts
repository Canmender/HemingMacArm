import { describe, expect, it } from "vitest";
import {
  MAGNET_RADIUS,
  canMagnet,
  createRope,
  nearestRopeDistance,
  pluckRope,
  pointAlongRope,
  ropeTip,
  stepRope,
} from "./patchPhysics.js";

describe("蓝图画桌登录导线物理", () => {
  it("createRope 在起点与终点之间均匀铺开", () => {
    const rope = createRope({ x: 100, y: 100 }, { x: 300, y: 100 }, 11);
    expect(rope).toHaveLength(11);
    expect(rope[0]).toMatchObject({ x: 100, y: 100 });
    expect(rope[10]).toMatchObject({ x: 300, y: 100 });
    expect(pointAlongRope(rope, 0.5)).toMatchObject({ x: 200, y: 100 });
  });

  it("Verlet 步进保持起点固定，并逐步向重力方向垂坠", () => {
    const rope = createRope({ x: 100, y: 100 });
    const before = ropeTip(rope).y;
    for (let index = 0; index < 12; index += 1) {
      stepRope(rope, { fixedStart: { x: 100, y: 100 } });
    }
    expect(rope[0]).toMatchObject({ x: 100, y: 100 });
    expect(ropeTip(rope).y).toBeGreaterThan(before);
  });

  it("连接后终点固定，不再继续垂落", () => {
    const target = { x: 300, y: 140 };
    const rope = createRope({ x: 100, y: 100 }, target, 11);
    stepRope(rope, { fixedStart: { x: 100, y: 100 }, fixedEnd: target });
    expect(ropeTip(rope)).toEqual(target);
  });

  it("磁吸只在 66px 内成立，拨弦只影响中段并受半径限制", () => {
    expect(canMagnet({ x: 10, y: 10 }, { x: 75, y: 10 }, MAGNET_RADIUS)).toBe(true);
    expect(canMagnet({ x: 10, y: 10 }, { x: 77, y: 10 }, MAGNET_RADIUS)).toBe(false);
    expect(nearestRopeDistance(createRope({ x: 0, y: 0 }), { x: 0, y: 0 })).toBe(0);

    const rope = createRope({ x: 0, y: 0 }, { x: 200, y: 0 }, 11);
    const middle = rope[5];
    const before = middle.oy;
    expect(pluckRope(rope, { x: middle.x, y: middle.y }, { x: 0, y: 18 })).toBe(true);
    expect(middle.oy).not.toBe(before);
    expect(pluckRope(rope, { x: 500, y: 500 }, { x: 0, y: 18 })).toBe(false);
  });
});
