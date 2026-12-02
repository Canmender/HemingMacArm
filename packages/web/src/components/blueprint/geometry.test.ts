/**
 * 画桌几何纯函数：尺寸、引脚行列、命中、贝塞尔、兼容判定与归位。
 * 这里不渲染组件，也不需要 store——几何错了，上面所有交互都会错位。
 */
import { describe, expect, it } from "vitest";
import { PIN_SLOTS } from "../../lib/v2Contract.js";
import type { BlueprintNodeKind } from "../../lib/v2Contract.js";
import {
  CARD_BODY_H,
  CARD_FOOT_H,
  CARD_HEAD_H,
  CARD_PIN_TOP,
  CARD_STRIPE_H,
  CARD_W,
  CARD_W_MEDIA,
  CARD_W_RESOURCE,
  CARD_W_TODO,
  GRID_MAJOR,
  GRID_MINOR,
  MIN_WIRE_REACH,
  PIN_AREA_PAD,
  PIN_HIT_R,
  PIN_INSET_X,
  PIN_ROW_H,
  bezierPath,
  cardHeight,
  cardRect,
  cardWidth,
  compatibleInPins,
  gridBackground,
  hitTestCard,
  nearestCompatibleInPin,
  pinAreaHeight,
  pinLayouts,
  pinRowCount,
  pinWorldPoint,
  pinHits,
  resetViewportToContent,
  viewportCssOrigin,
} from "./geometry.js";
import { makeNode, makeWire } from "./fixtures.test-fixtures.js";

const KINDS: BlueprintNodeKind[] = ["work", "review", "repo", "rule", "handoff"];

describe("画桌几何 · 卡片尺寸与引脚布局", () => {
  it("五类卡的高度只由引脚排数决定", () => {
    expect(CARD_PIN_TOP).toBe(CARD_STRIPE_H + CARD_HEAD_H + CARD_BODY_H);
    for (const kind of KINDS) {
      expect(cardHeight(kind)).toBe(CARD_PIN_TOP + pinAreaHeight(kind) + CARD_FOOT_H);
    }
    // work 三个入引脚、三个出引脚最高；rule / handoff 只有一排。
    expect(cardHeight("work")).toBe(264);
    expect(cardHeight("review")).toBe(212);
    expect(cardHeight("repo")).toBe(238);
    expect(cardHeight("rule")).toBe(212);
    expect(cardHeight("handoff")).toBe(212);
    expect(pinAreaHeight("work")).toBe(PIN_AREA_PAD * 2 + 3 * PIN_ROW_H);
  });

  it("in 列贴左边、out 列贴右边，行号按方向各自从 0 起", () => {
    for (const kind of KINDS) {
      const layouts = pinLayouts(kind);
      expect(layouts).toHaveLength(PIN_SLOTS[kind].length);
      const inLayouts = layouts.filter((layout) => layout.spec.dir === "in");
      const outLayouts = layouts.filter((layout) => layout.spec.dir === "out");
      expect(inLayouts.map((layout) => layout.row)).toEqual(inLayouts.map((_, index) => index));
      expect(outLayouts.map((layout) => layout.row)).toEqual(outLayouts.map((_, index) => index));
      expect(inLayouts.map((layout) => layout.x)).toEqual(inLayouts.map(() => PIN_INSET_X));
      expect(outLayouts.map((layout) => layout.x)).toEqual(outLayouts.map(() => CARD_W - PIN_INSET_X));
      for (const layout of layouts) {
        expect(layout.y).toBe(CARD_PIN_TOP + PIN_AREA_PAD + layout.row * PIN_ROW_H + PIN_ROW_H / 2);
      }
      expect(pinRowCount(kind, "in")).toBe(inLayouts.length);
    }
  });

  it("每个 PIN_SLOTS 槽位都能算出一个唯一的引脚位置", () => {
    for (const kind of KINDS) {
      const points = new Set<string>();
      for (const spec of PIN_SLOTS[kind]) {
        const point = pinWorldPoint({ kind, x: 100, y: 50 }, spec.id);
        expect(point).not.toBeNull();
        points.add(`${point?.x},${point?.y}`);
      }
      expect(points.size).toBe(PIN_SLOTS[kind].length);
      expect(pinWorldPoint({ kind, x: 100, y: 50 }, "missing-pin")).toBeNull();
    }
    // work 的执行流入口在左上第一排。
    expect(pinWorldPoint({ kind: "work", x: 0, y: 0 }, "flow_in")).toEqual({ x: 16, y: 155 });
    expect(pinWorldPoint({ kind: "work", x: 0, y: 0 }, "flow_out")).toEqual({ x: 252, y: 155 });
  });

  it("卡片矩形按类型取宽度与高度", () => {
    expect(cardRect({ kind: "work", x: -40, y: 12 })).toEqual({ x: -40, y: 12, w: CARD_W, h: 264 });
    const todo = { kind: "work" as const, x: 0, y: 0, meta: { cardType: "todo" } };
    const resource = { kind: "work" as const, x: 0, y: 0, meta: { cardType: "resource" } };
    const media = { kind: "work" as const, x: 0, y: 0, meta: { cardType: "media" } };
    expect(cardWidth(todo)).toBe(CARD_W_TODO);
    expect(cardWidth(resource)).toBe(CARD_W_RESOURCE);
    expect(cardRect(todo).w).toBe(CARD_W_TODO);
    expect(cardRect(resource).w).toBe(CARD_W_RESOURCE);
    expect(cardWidth(media)).toBe(CARD_W_MEDIA);
    expect(cardRect(media).w).toBe(CARD_W_MEDIA);
    expect(pinWorldPoint(todo, "flow_out")?.x).toBe(CARD_W_TODO - PIN_INSET_X);
  });
});

describe("画桌几何 · 命中", () => {
  it("引脚热区比视觉形状大：18px 内命中，超出不命中", () => {
    const node = makeNode({ id: "work-a", kind: "work", x: 0, y: 0 });
    const center = pinWorldPoint(node, "flow_in");
    expect(center).not.toBeNull();
    if (!center) return;
    const near = pinHits([node], { x: center.x + PIN_HIT_R - 1, y: center.y }, { dir: "in" });
    expect(near[0]?.pinId).toBe("flow_in");
    const far = pinHits([node], { x: center.x + PIN_HIT_R + 1, y: center.y }, { dir: "in" });
    expect(far).toHaveLength(0);
  });

  it("同一张卡上两个输入槽位重叠时按距离选近的", () => {
    const node = makeNode({ id: "repo-a", kind: "repo", x: 0, y: 0 });
    const repoCenter = pinWorldPoint(node, "repo_in");
    if (!repoCenter) throw new Error("repo_in 应该存在");
    const hits = pinHits([node], repoCenter, { dir: "in" });
    expect(hits[0]?.pinId).toBe("repo_in");
  });

  it("落点命中卡片时取上层（后渲染）的那张", () => {
    const below = makeNode({ id: "below", kind: "work", x: 0, y: 0 });
    const above = makeNode({ id: "above", kind: "work", x: 20, y: 20 });
    expect(hitTestCard([below, above], { x: 40, y: 40 })).toBe("above");
    expect(hitTestCard([below, above], { x: 300, y: 300 })).toBeNull();
  });
});

describe("画桌几何 · 贝塞尔", () => {
  it("出引脚向右、入引脚向左各伸一段，坐标用同一套格式化", () => {
    const path = bezierPath({ x: 10, y: 20 }, { x: 210, y: 120 });
    expect(path).toBe("M 10 20 C 110 20, 110 120, 210 120");
  });

  it("两卡很近时也至少伸出最小伸展量，线不会缩成一团", () => {
    const path = bezierPath({ x: 0, y: 0 }, { x: 8, y: 0 });
    expect(path).toBe(`M 0 0 C ${MIN_WIRE_REACH} 0, ${8 - MIN_WIRE_REACH} 0, 8 0`);
    expect(bezierPath({ x: 0.5, y: 0 }, { x: 100, y: 20 })).toContain("0.5 0");
  });
});

describe("画桌几何 · 拖线兼容判定", () => {
  const source = makeNode({ id: "work-a", kind: "work", x: 0, y: 0 });
  const target = makeNode({ id: "work-b", kind: "work", x: 360, y: 0 });

  it("落在兼容的输入引脚上才算接得住", () => {
    const point = pinWorldPoint(target, "flow_in");
    if (!point) throw new Error("flow_in 应该存在");
    expect(nearestCompatibleInPin([source, target], [], "work-a", "flow_out", point)).toEqual({
      nodeId: "work-b",
      pinId: "flow_in",
      type: "flow",
    });
    // 交接线拖到执行流入口上：类型不匹配，接不住。
    expect(nearestCompatibleInPin([source, target], [], "work-a", "handoff_out", point)).toBeNull();
  });

  it("已经画过的线、以及会绕成环的线都不算兼容", () => {
    const point = pinWorldPoint(target, "flow_in");
    if (!point) throw new Error("flow_in 应该存在");
    const duplicate = [makeWire("w1", "work-a", "flow_out", "work-b", "flow_in", "flow")];
    expect(nearestCompatibleInPin([source, target], duplicate, "work-a", "flow_out", point)).toBeNull();

    const cycle = [makeWire("w2", "work-b", "flow_out", "work-a", "flow_in", "flow")];
    expect(nearestCompatibleInPin([source, target], cycle, "work-a", "flow_out", point)).toBeNull();
  });

  it("拖线时逐槽位给出可落点：类型不符与重复的槽位都排除", () => {
    const withRule = makeNode({ id: "rule-a", kind: "rule", x: 0, y: 400 });
    const duplicate = [makeWire("w1", "work-a", "flow_out", "work-b", "flow_in", "flow")];
    const compatible = compatibleInPins([source, target, withRule], duplicate, "work-a", "flow_out");
    expect(compatible.get("work-b") ?? new Set()).not.toContain("flow_in");
    expect(compatible.get("rule-a")).toBeUndefined();

    const fresh = compatibleInPins([source, target, withRule], [], "work-a", "flow_out");
    expect(fresh.get("work-b")).toEqual(new Set(["flow_in"]));
  });
});

describe("画桌几何 · 归位与网格", () => {
  it("归位把内容收进视口，且不放大超过 100%", () => {
    const nodes = [
      makeNode({ id: "n1", kind: "work", x: -500, y: -200 }),
      makeNode({ id: "n2", kind: "work", x: 500, y: 200 }),
    ];
    const padding = 72;
    const size = { w: 1280, h: 800 };
    const viewport = resetViewportToContent(nodes, size, padding);
    expect(viewport.zoom).toBeGreaterThanOrEqual(0.4);
    expect(viewport.zoom).toBeLessThanOrEqual(1);
    // 内容宽高（含卡片自身尺寸）乘缩放后不超过可用区域。
    const contentW = 500 + CARD_W - -500;
    const contentH = 200 + cardHeight("work") - -200;
    // 缩放会按 1% 取整，允许 1px 误差。
    expect(contentW * viewport.zoom).toBeLessThanOrEqual(size.w - padding * 2 + 1);
    expect(contentH * viewport.zoom).toBeLessThanOrEqual(size.h - padding * 2 + 1);
    // 内容中心在屏幕上的落点 = 视口中心。
    const centerX = -500 + contentW / 2;
    const screenX = size.w / 2 + viewport.pan.x + viewport.zoom * (centerX - size.w / 2);
    expect(screenX).toBeCloseTo(size.w / 2, 5);
    // 空桌回到默认视口。
    expect(resetViewportToContent([], size)).toEqual({ zoom: 1, pan: { x: 0, y: 0 } });
  });

  it("网格随缩放变化，四层尺寸与 .bp-grid 四层梯度一一对应（保持正方形而非 1:5 长方形）", () => {
    const grid = gridBackground({ zoom: 2, pan: { x: 10, y: -10 } }, { w: 1280, h: 800 });
    const minor = `${GRID_MINOR * 2}px ${GRID_MINOR * 2}px`;
    const major = `${GRID_MAJOR * 2}px ${GRID_MAJOR * 2}px`;
    expect(grid.backgroundSize).toBe(`${minor}, ${minor}, ${major}, ${major}`);
    const originX = 1280 / 2 + 10 - 2 * (1280 / 2);
    const originY = 800 / 2 - 10 - 2 * (800 / 2);
    const pos = `${originX}px ${originY}px`;
    expect(grid.backgroundPosition).toBe(`${pos}, ${pos}, ${pos}, ${pos}`);
  });

  it("画桌原点与 CSS zoom 配合后保持同一视口公式", () => {
    const origin = viewportCssOrigin({ zoom: 0.5, pan: { x: 100, y: 60 } }, { w: 1280, h: 800 });
    expect(origin).toEqual({ x: 420, y: 260 });
  });
});
