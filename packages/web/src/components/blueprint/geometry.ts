/**
 * 画桌几何：卡片尺寸、引脚行列、命中、贝塞尔与归位变换。
 *
 * 为什么单独抽出来：jsdom 没有布局，`elementFromPoint` 也不存在，命中判定只能
 * 吃「世界坐标 + 快照」这组纯数据；把尺寸常量与换算放在这里，组件与测试用的就是
 * 同一套坐标，测试里可以直接断言「这个点落在哪个引脚上」，不用量 DOM。
 *
 * 坐标口径与 `components/graphViewport.ts` 严格一致：
 *   screen = center + pan + zoom * (world - center)
 * 画桌只需要复用它的 `screenToWorld` / `viewportTransform`，不重写变换。
 */
import {
  MAX_ZOOM,
  MIN_ZOOM,
  clampZoom,
  resetViewport,
  viewportTransform,
  type GraphViewport,
  type ViewportSize,
} from "../graphViewport.js";
import {
  PIN_SLOTS,
  type BlueprintNodeDTO,
  type BlueprintNodeKind,
  type BlueprintPinDir,
  type BlueprintPinSpec,
  type BlueprintPinType,
  type BlueprintWireDTO,
} from "../../lib/v2Contract.js";
import {
  checkWire,
  contentBounds,
  nodeById,
  pinSpec,
  type BlueprintPoint,
} from "../../lib/blueprint/derive.js";
import { parseMedia } from "../../lib/blueprint/media.js";
import { resourceCardWidth } from "../../lib/blueprint/resources.js";

/** 通用卡宽度。 */
export const CARD_W = 268;
/** 待办卡缩窄后的视觉宽度。 */
export const CARD_W_TODO = 242;
/** 资料卡有独立文件列表区，略宽于通用卡。 */
export const CARD_W_RESOURCE = 276;
/** 画布媒体卡默认宽度。 */
export const CARD_W_MEDIA = 252;
/** 顶部 6px 类型色条。 */
export const CARD_STRIPE_H = 6;
/** 色条下的一行「类型标签 + 编号」。 */
export const CARD_HEAD_H = 38;
/** 标题 / 摘要 / 一行警示的固定正文高度（高度固定，几何才能不量 DOM）。 */
export const CARD_BODY_H = 90;
/** 正文结束、引脚区开始的 y（相对卡片左上角）。 */
export const CARD_PIN_TOP = CARD_STRIPE_H + CARD_HEAD_H + CARD_BODY_H;
/** 一排引脚的行高。 */
export const PIN_ROW_H = 26;
/** 引脚区上下留白。 */
export const PIN_AREA_PAD = 8;
/** 引脚命中半径（视觉小、热区大：外层透明热区 ≥ 20×20）。 */
export const PIN_HIT_R = 18;
/** 引脚形状中心距卡片左右边缘的距离。 */
export const PIN_INSET_X = 16;
/** 卡片脚部（负责人 / 截止 / 催办 / 动作）。 */
export const CARD_FOOT_H = 36;
/** 画桌四周留白（归位时使用）。 */
export const VIEWPORT_PADDING = 72;
/** 连线三次贝塞尔的最小水平伸展。 */
export const MIN_WIRE_REACH = 56;
/** 连线描边宽度（视觉基准；hover/聚焦时由 CSS 加宽）。 */
export const WIRE_STROKE_W = 1.8;
/**
 * 连线中点命中区的边长。
 *
 * 1.8px 的线在指针下只有一条缝，审计要求可点元素的有效热区 ≥32×32，所以在线段
 * 中点放一块透明的 SVG rect 承接点击/键盘。它是命中区而不是图标，尺寸不进图标栅格
 * （12/14/16/18/20/24），因此以常量表达，也让 SVG 的 width/height 与 x/y 偏移同源。
 */
export const WIRE_HIT_SIZE = 32;
/** 悬空建卡时落点相对拖线端点的偏移，避免新卡压住指针。 */
export const DROP_OFFSET = 12;
/** 网格：次级 / 主级格距（世界单位）。 */
export const GRID_MINOR = 40;
export const GRID_MAJOR = 200;

/** 引脚相对卡片左上角的位置。 */
export interface PinLocalLayout {
  spec: BlueprintPinSpec;
  /** 在该方向列里的行号（in 列与 out 列各自从 0 开始）。 */
  row: number;
  x: number;
  y: number;
}

/** 某一方向列有几排引脚。 */
export function pinRowCount(kind: BlueprintNodeKind, dir: BlueprintPinDir): number {
  return PIN_SLOTS[kind].filter((spec) => spec.dir === dir).length;
}

/** 引脚区高度（取 in/out 两列中较高的一列）。 */
export function pinAreaHeight(kind: BlueprintNodeKind): number {
  return PIN_AREA_PAD * 2 + Math.max(pinRowCount(kind, "in"), pinRowCount(kind, "out")) * PIN_ROW_H;
}

/** 按卡片类型取实际视觉宽度，连线端口与命中区都跟随缩放。 */
export function cardWidth(node: { meta?: BlueprintNodeDTO["meta"] }): number {
  if (node.meta?.cardType === "todo") return CARD_W_TODO;
  if (node.meta?.cardType === "resource") return resourceCardWidth(node.meta);
  if (node.meta?.cardType === "media" || node.meta?.cardType === "photo") return parseMedia(node.meta)?.width ?? CARD_W_MEDIA;
  return CARD_W;
}

export function cardHeight(kind: BlueprintNodeKind): number {
  return CARD_PIN_TOP + pinAreaHeight(kind) + CARD_FOOT_H;
}

/** 一类卡的全部引脚布局（按 PIN_SLOTS 顺序，行号按方向列独立）。 */
export function pinLayouts(kind: BlueprintNodeKind, width = CARD_W): PinLocalLayout[] {
  const rows: Record<BlueprintPinDir, number> = { in: 0, out: 0 };
  return PIN_SLOTS[kind].map((spec) => {
    const row = rows[spec.dir];
    rows[spec.dir] += 1;
    return {
      spec,
      row,
      x: spec.dir === "in" ? PIN_INSET_X : width - PIN_INSET_X,
      y: CARD_PIN_TOP + PIN_AREA_PAD + row * PIN_ROW_H + PIN_ROW_H / 2,
    };
  });
}

/** 单个引脚相对卡片的位置；槽位不存在时返回 null。 */
export function pinLocalLayout(kind: BlueprintNodeKind, pinId: string, width = CARD_W): PinLocalLayout | null {
  return pinLayouts(kind, width).find((layout) => layout.spec.id === pinId) ?? null;
}

/** 卡片在世界里的矩形。 */
export function cardRect(node: Pick<BlueprintNodeDTO, "kind" | "x" | "y"> & { meta?: BlueprintNodeDTO["meta"] }): {
  x: number;
  y: number;
  w: number;
  h: number;
} {
  return { x: node.x, y: node.y, w: cardWidth(node), h: cardHeight(node.kind) };
}

/** 引脚中心的世界坐标；槽位不存在时返回 null。 */
export function pinWorldPoint(
  node: Pick<BlueprintNodeDTO, "kind" | "x" | "y"> & { meta?: BlueprintNodeDTO["meta"] },
  pinId: string,
): BlueprintPoint | null {
  const layout = pinLocalLayout(node.kind, pinId, cardWidth(node));
  if (!layout) return null;
  return { x: node.x + layout.x, y: node.y + layout.y };
}

/** 命中结果：按距离从近到远排序。 */
export interface PinHit {
  nodeId: string;
  pinId: string;
  dir: BlueprintPinDir;
  type: BlueprintPinType;
  point: BlueprintPoint;
  distance: number;
}

/**
 * 命中半径内的所有引脚。
 * 不调 `elementFromPoint`：画桌的指针只要落在引脚热区里就算命中，热区比视觉形状大，
 * 而且「拖线时指针在两张卡之间」也能靠距离选最近的槽位。
 */
export function pinHits(
  nodes: readonly BlueprintNodeDTO[],
  point: BlueprintPoint,
  options: { dir?: BlueprintPinDir; tolerance?: number } = {},
): PinHit[] {
  const tolerance = options.tolerance ?? PIN_HIT_R;
  const hits: PinHit[] = [];
  for (const node of nodes) {
    for (const layout of pinLayouts(node.kind, cardWidth(node))) {
      if (options.dir && layout.spec.dir !== options.dir) continue;
      const hitPoint = { x: node.x + layout.x, y: node.y + layout.y };
      const distance = Math.hypot(hitPoint.x - point.x, hitPoint.y - point.y);
      if (distance > tolerance) continue;
      hits.push({
        nodeId: node.id,
        pinId: layout.spec.id,
        dir: layout.spec.dir,
        type: layout.spec.type,
        point: hitPoint,
        distance,
      });
    }
  }
  return hits.sort((a, b) => a.distance - b.distance);
}

/** 最近的一个引脚（不论方向）。 */
export function nearestPin(
  nodes: readonly BlueprintNodeDTO[],
  point: BlueprintPoint,
  options: { dir?: BlueprintPinDir; tolerance?: number } = {},
): PinHit | null {
  return pinHits(nodes, point, options)[0] ?? null;
}

/** 落点命中的卡片：后渲染的在上层，所以从后往前找。 */
export function hitTestCard(nodes: readonly BlueprintNodeDTO[], point: BlueprintPoint): string | null {
  for (let index = nodes.length - 1; index >= 0; index -= 1) {
    const node = nodes[index];
    const rect = cardRect(node);
    if (
      point.x >= rect.x &&
      point.x <= rect.x + rect.w &&
      point.y >= rect.y &&
      point.y <= rect.y + rect.h
    ) {
      return node.id;
    }
  }
  return null;
}

/**
 * 拖线松手时「最近的一个**能接上**的输入引脚」。
 *
 * 兼容性判定复用 `checkWire`（成环、重复、类型不匹配都在里面），这里只负责
 * 按指针距离排序、挑第一个合法的：指针同时压着两个槽位时，近的那个说了算。
 */
export function nearestCompatibleInPin(
  nodes: readonly BlueprintNodeDTO[],
  wires: readonly BlueprintWireDTO[],
  fromNode: string,
  fromPin: string,
  point: BlueprintPoint,
  tolerance = PIN_HIT_R,
): { nodeId: string; pinId: string; type: BlueprintPinType } | null {
  const source = nodeById(nodes, fromNode);
  if (!source) return null;
  const sourcePin = pinSpec(source.kind, fromPin);
  if (!sourcePin || sourcePin.dir !== "out") return null;
  for (const hit of pinHits(nodes, point, { dir: "in", tolerance })) {
    const verdict = checkWire(nodes, wires, {
      fromNode,
      fromPin,
      toNode: hit.nodeId,
      toPin: hit.pinId,
      type: sourcePin.type,
    });
    if (verdict.ok) return { nodeId: hit.nodeId, pinId: hit.pinId, type: sourcePin.type };
  }
  return null;
}

/** 从输入引脚倒拉时，找指针附近能作为上游来源的输出引脚。 */
export function nearestCompatibleOutPin(
  nodes: readonly BlueprintNodeDTO[],
  wires: readonly BlueprintWireDTO[],
  toNode: string,
  toPin: string,
  point: BlueprintPoint,
  tolerance = PIN_HIT_R,
): { nodeId: string; pinId: string; type: BlueprintPinType } | null {
  const target = nodeById(nodes, toNode);
  if (!target) return null;
  const targetPin = pinSpec(target.kind, toPin);
  if (!targetPin || targetPin.dir !== "in") return null;
  for (const hit of pinHits(nodes, point, { dir: "out", tolerance })) {
    const verdict = checkWire(nodes, wires, {
      fromNode: hit.nodeId,
      fromPin: hit.pinId,
      toNode,
      toPin,
      type: targetPin.type,
    });
    if (verdict.ok) return { nodeId: hit.nodeId, pinId: hit.pinId, type: targetPin.type };
  }
  return null;
}
/**
 * 拖线过程中每个可落点卡片上「能接上的输入槽位」。
 * 逐个槽位比对（不是一张卡只留一个槽），界面上因此能把不可连的引脚准确退暗。
 */
export function compatibleInPins(
  nodes: readonly BlueprintNodeDTO[],
  wires: readonly BlueprintWireDTO[],
  fromNode: string,
  fromPin: string,
): Map<string, Set<string>> {
  const result = new Map<string, Set<string>>();
  const source = nodeById(nodes, fromNode);
  if (!source) return result;
  const sourcePin = pinSpec(source.kind, fromPin);
  if (!sourcePin || sourcePin.dir !== "out") return result;
  for (const node of nodes) {
    for (const layout of pinLayouts(node.kind, cardWidth(node))) {
      if (layout.spec.dir !== "in") continue;
      const verdict = checkWire(nodes, wires, {
        fromNode,
        fromPin,
        toNode: node.id,
        toPin: layout.spec.id,
        type: sourcePin.type,
      });
      if (!verdict.ok) continue;
      const slots = result.get(node.id) ?? new Set<string>();
      slots.add(layout.spec.id);
      result.set(node.id, slots);
    }
  }
  return result;
}

/** 从输入引脚倒拉时，可高亮的输出槽位。 */
export function compatibleOutPins(
  nodes: readonly BlueprintNodeDTO[],
  wires: readonly BlueprintWireDTO[],
  toNode: string,
  toPin: string,
): Map<string, Set<string>> {
  const result = new Map<string, Set<string>>();
  const target = nodeById(nodes, toNode);
  if (!target) return result;
  const targetPin = pinSpec(target.kind, toPin);
  if (!targetPin || targetPin.dir !== "in") return result;
  for (const node of nodes) {
    if (node.id === toNode) continue;
    for (const layout of pinLayouts(node.kind, cardWidth(node))) {
      if (layout.spec.dir !== "out") continue;
      const verdict = checkWire(nodes, wires, {
        fromNode: node.id,
        fromPin: layout.spec.id,
        toNode,
        toPin,
        type: targetPin.type,
      });
      if (!verdict.ok) continue;
      const slots = result.get(node.id) ?? new Set<string>();
      slots.add(layout.spec.id);
      result.set(node.id, slots);
    }
  }
  return result;
}
/** 三次贝塞尔：出引脚向右伸、入引脚向左伸。 */
export function bezierPath(from: BlueprintPoint, to: BlueprintPoint, reach = MIN_WIRE_REACH): string {
  const span = Math.max(reach, Math.abs(to.x - from.x) * 0.5);
  const c1 = { x: from.x + span, y: from.y };
  const c2 = { x: to.x - span, y: to.y };
  return `M ${fmt(from.x)} ${fmt(from.y)} C ${fmt(c1.x)} ${fmt(c1.y)}, ${fmt(c2.x)} ${fmt(c2.y)}, ${fmt(to.x)} ${fmt(to.y)}`;
}

function fmt(value: number): string {
  return Number.isInteger(value) ? String(value) : value.toFixed(1);
}

/**
 * 「归位」：把全部卡片收进视口。
 * 用 `contentBounds` 拿内容原点范围，再按卡片实际宽高补到右上角；空桌回到默认视口。
 */
export function resetViewportToContent(
  nodes: readonly BlueprintNodeDTO[],
  size: ViewportSize,
  padding = VIEWPORT_PADDING,
): GraphViewport {
  if (nodes.length === 0) return resetViewport();
  const origins = contentBounds(nodes);
  if (!origins) return resetViewport();

  let tallest = 0;
  let widest = 0;
  for (const node of nodes) {
    tallest = Math.max(tallest, cardHeight(node.kind));
    widest = Math.max(widest, cardWidth(node));
  }
  const minX = origins.minX;
  const minY = origins.minY;
  const maxX = origins.maxX + widest;
  const maxY = origins.maxY + tallest;

  const availableW = Math.max(1, size.w - padding * 2);
  const availableH = Math.max(1, size.h - padding * 2);
  const fit = Math.min(
    1,
    availableW / Math.max(1, maxX - minX),
    availableH / Math.max(1, maxY - minY),
  );
  const zoom = clampZoom(Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, fit)));
  const centerX = (minX + maxX) / 2;
  const centerY = (minY + maxY) / 2;
  return {
    zoom,
    pan: {
      x: (size.w / 2 - centerX) * zoom,
      y: (size.h / 2 - centerY) * zoom,
    },
  };
}

/** 网格背景的尺寸与位置（世界原点对齐，随缩放/平移一起动）。 */
/**
 * `viewportTransform` 给的是 SVG 口径的无单位数值（`translate(640 400)`），
 * 直接塞进 CSS 的 `transform` 会因为缺少单位被浏览器丢掉。这里只补单位，
 * 坐标换算仍由 `viewportTransform` 一处产出，不另起一套公式。
 */
export function viewportCssOrigin(
  viewport: GraphViewport,
  size: ViewportSize,
): { x: number; y: number } {
  return {
    x: size.w / 2 + viewport.pan.x - viewport.zoom * (size.w / 2),
    y: size.h / 2 + viewport.pan.y - viewport.zoom * (size.h / 2),
  };
}

export function gridBackground(
  viewport: GraphViewport,
  size: ViewportSize,
): { backgroundSize: string; backgroundPosition: string } {
  const originX = size.w / 2 + viewport.pan.x - viewport.zoom * (size.w / 2);
  const originY = size.h / 2 + viewport.pan.y - viewport.zoom * (size.h / 2);
  const minor = GRID_MINOR * viewport.zoom;
  const major = GRID_MAJOR * viewport.zoom;
  const minorSize = `${minor}px ${minor}px`;
  const majorSize = `${major}px ${major}px`;
  const pos = `${originX}px ${originY}px`;
  // `.bp-grid` 有 4 层 background-image（次竖 / 次横 / 主竖 / 主横）：
  // 必须显式给出 4 组 size 与 position，否则 CSS 会把 2 组值按 A,B,A,B 循环，
  // 导致竖线 40px、横线 200px，整张画桌拉成 1:5 的细长矩形。
  return {
    backgroundSize: `${minorSize}, ${minorSize}, ${majorSize}, ${majorSize}`,
    backgroundPosition: `${pos}, ${pos}, ${pos}, ${pos}`,
  };
}

export type EdgeSide = "top" | "right" | "bottom" | "left";

export function bestEdgePair(
  src: { x: number; y: number; w: number; h: number },
  dst: { x: number; y: number; w: number; h: number },
): {
  fromSide: EdgeSide;
  toSide: EdgeSide;
  start: BlueprintPoint;
  end: BlueprintPoint;
  mid: BlueprintPoint;
  pathD: string;
} {
  const sPts: Record<EdgeSide, BlueprintPoint> = {
    top: { x: src.x + src.w / 2, y: src.y },
    right: { x: src.x + src.w, y: src.y + src.h / 2 },
    bottom: { x: src.x + src.w / 2, y: src.y + src.h },
    left: { x: src.x, y: src.y + src.h / 2 },
  };
  const dPts: Record<EdgeSide, BlueprintPoint> = {
    top: { x: dst.x + dst.w / 2, y: dst.y },
    right: { x: dst.x + dst.w, y: dst.y + dst.h / 2 },
    bottom: { x: dst.x + dst.w / 2, y: dst.y + dst.h },
    left: { x: dst.x, y: dst.y + dst.h / 2 },
  };
  const normals: Record<EdgeSide, BlueprintPoint> = {
    top: { x: 0, y: -1 },
    right: { x: 1, y: 0 },
    bottom: { x: 0, y: 1 },
    left: { x: -1, y: 0 },
  };
  const sides: EdgeSide[] = ["top", "right", "bottom", "left"];

  let bestFrom: EdgeSide = "right";
  let bestTo: EdgeSide = "left";
  let bestDist = Infinity;

  for (const fs of sides) {
    for (const ts of sides) {
      const dist = Math.hypot(dPts[ts].x - sPts[fs].x, dPts[ts].y - sPts[fs].y);
      if (dist < bestDist) {
        bestDist = dist;
        bestFrom = fs;
        bestTo = ts;
      }
    }
  }

  const start = sPts[bestFrom];
  const end = dPts[bestTo];
  const bend = Math.max(36, Math.min(120, bestDist * 0.38));
  const n1 = normals[bestFrom];
  const n2 = normals[bestTo];
  const c1 = { x: start.x + n1.x * bend, y: start.y + n1.y * bend };
  const c2 = { x: end.x + n2.x * bend, y: end.y + n2.y * bend };
  const pathD = `M ${start.x.toFixed(1)} ${start.y.toFixed(1)} C ${c1.x.toFixed(1)} ${c1.y.toFixed(1)}, ${c2.x.toFixed(1)} ${c2.y.toFixed(1)}, ${end.x.toFixed(1)} ${end.y.toFixed(1)}`;
  const mid = { x: (start.x + end.x) / 2, y: (start.y + end.y) / 2 };

  return { fromSide: bestFrom, toSide: bestTo, start, end, mid, pathD };
}

/** 固定绑定起止边：拖动卡片时保持各自锚点边不变，不发生跳边。 */
export function boundEdgePair(
  src: { x: number; y: number; w: number; h: number },
  dst: { x: number; y: number; w: number; h: number },
  fromSide: EdgeSide = "right",
  toSide: EdgeSide = "left",
): {
  fromSide: EdgeSide;
  toSide: EdgeSide;
  start: BlueprintPoint;
  end: BlueprintPoint;
  mid: BlueprintPoint;
  pathD: string;
} {
  const pointOn = (r: { x: number; y: number; w: number; h: number }, side: EdgeSide): BlueprintPoint => {
    if (side === "top") return { x: r.x + r.w / 2, y: r.y };
    if (side === "right") return { x: r.x + r.w, y: r.y + r.h / 2 };
    if (side === "bottom") return { x: r.x + r.w / 2, y: r.y + r.h };
    return { x: r.x, y: r.y + r.h / 2 };
  };
  const normals: Record<EdgeSide, BlueprintPoint> = {
    top: { x: 0, y: -1 },
    right: { x: 1, y: 0 },
    bottom: { x: 0, y: 1 },
    left: { x: -1, y: 0 },
  };
  const start = pointOn(src, fromSide);
  const end = pointOn(dst, toSide);
  const dist = Math.hypot(end.x - start.x, end.y - start.y);
  const bend = Math.max(42, Math.min(130, dist * 0.42));
  const n1 = normals[fromSide];
  const n2 = normals[toSide];
  const c1 = { x: start.x + n1.x * bend, y: start.y + n1.y * bend };
  const c2 = { x: end.x + n2.x * bend, y: end.y + n2.y * bend };
  const pathD = `M ${start.x.toFixed(1)} ${start.y.toFixed(1)} C ${c1.x.toFixed(1)} ${c1.y.toFixed(1)}, ${c2.x.toFixed(1)} ${c2.y.toFixed(1)}, ${end.x.toFixed(1)} ${end.y.toFixed(1)}`;
  const mid = { x: (start.x + end.x) / 2, y: (start.y + end.y) / 2 };
  return { fromSide, toSide, start, end, mid, pathD };
}

export function edgePointOfRect(
  rect: { x: number; y: number; w: number; h: number },
  side: EdgeSide,
): BlueprintPoint {
  if (side === "top") return { x: rect.x + rect.w / 2, y: rect.y };
  if (side === "right") return { x: rect.x + rect.w, y: rect.y + rect.h / 2 };
  if (side === "bottom") return { x: rect.x + rect.w / 2, y: rect.y + rect.h };
  return { x: rect.x, y: rect.y + rect.h / 2 };
}

export function oppositeSide(side: EdgeSide): EdgeSide {
  if (side === "top") return "bottom";
  if (side === "bottom") return "top";
  if (side === "left") return "right";
  return "left";
}

export function nearestEdgePort(
  nodes: readonly BlueprintNodeDTO[],
  rectFor: (node: BlueprintNodeDTO) => { x: number; y: number; w: number; h: number },
  world: BlueprintPoint,
  excludeNodeId: string,
  snapRadius = 34,
): { nodeId: string; side: EdgeSide; point: BlueprintPoint; distance: number } | null {
  const sides: EdgeSide[] = ["top", "right", "bottom", "left"];
  let closest: { nodeId: string; side: EdgeSide; point: BlueprintPoint; distance: number } | null = null;

  for (const node of nodes) {
    if (node.id === excludeNodeId) continue;
    const rect = rectFor(node);
    for (const side of sides) {
      const point = edgePointOfRect(rect, side);
      const distance = Math.hypot(point.x - world.x, point.y - world.y);
      if (distance <= snapRadius && (!closest || distance < closest.distance)) {
        closest = { nodeId: node.id, side, point, distance };
      }
    }
  }
  if (closest) return closest;

  for (let i = nodes.length - 1; i >= 0; i -= 1) {
    const node = nodes[i];
    if (node.id === excludeNodeId) continue;
    const rect = rectFor(node);
    if (world.x >= rect.x && world.x <= rect.x + rect.w && world.y >= rect.y && world.y <= rect.y + rect.h) {
      let bestSide: EdgeSide = "left";
      let bestPoint = edgePointOfRect(rect, "left");
      let bestDist = Infinity;
      for (const side of sides) {
        const point = edgePointOfRect(rect, side);
        const dist = Math.hypot(point.x - world.x, point.y - world.y);
        if (dist < bestDist) {
          bestDist = dist;
          bestSide = side;
          bestPoint = point;
        }
      }
      return { nodeId: node.id, side: bestSide, point: bestPoint, distance: bestDist };
    }
  }
  return null;
}

export function draftEdgeBezierPath(
  from: BlueprintPoint,
  fromSide: EdgeSide,
  to: BlueprintPoint,
  toSide?: EdgeSide | null,
): string {
  const normals: Record<EdgeSide, BlueprintPoint> = {
    top: { x: 0, y: -1 },
    right: { x: 1, y: 0 },
    bottom: { x: 0, y: 1 },
    left: { x: -1, y: 0 },
  };
  const dist = Math.hypot(to.x - from.x, to.y - from.y);
  const bend = Math.max(36, Math.min(120, dist * 0.42));
  const n1 = normals[fromSide];
  const n2 = toSide ? normals[toSide] : { x: -n1.x, y: -n1.y };
  const c1 = { x: from.x + n1.x * bend, y: from.y + n1.y * bend };
  const c2 = { x: to.x + n2.x * bend, y: to.y + n2.y * bend };
  return `M ${fmt(from.x)} ${fmt(from.y)} C ${fmt(c1.x)} ${fmt(c1.y)}, ${fmt(c2.x)} ${fmt(c2.y)}, ${fmt(to.x)} ${fmt(to.y)}`;
}


/** 判断一条按四边锚点弯曲的连线是否穿过矩形框选区域。 */
export function curvedWireIntersectsRect(
  start: BlueprintPoint,
  fromSide: EdgeSide,
  end: BlueprintPoint,
  toSide: EdgeSide,
  rect: { x: number; y: number; w: number; h: number },
  steps = 48,
): boolean {
  const normals: Record<EdgeSide, BlueprintPoint> = {
    top: { x: 0, y: -1 },
    right: { x: 1, y: 0 },
    bottom: { x: 0, y: 1 },
    left: { x: -1, y: 0 },
  };
  const dist = Math.hypot(end.x - start.x, end.y - start.y);
  const bend = Math.max(42, Math.min(130, dist * 0.42));
  const n1 = normals[fromSide];
  const n2 = normals[toSide];
  const c1 = { x: start.x + n1.x * bend, y: start.y + n1.y * bend };
  const c2 = { x: end.x + n2.x * bend, y: end.y + n2.y * bend };
  const inside = (point: BlueprintPoint) =>
    point.x >= rect.x
    && point.x <= rect.x + rect.w
    && point.y >= rect.y
    && point.y <= rect.y + rect.h;
  if (inside(start) || inside(end)) return true;
  for (let i = 1; i < steps; i += 1) {
    const t = i / steps;
    const u = 1 - t;
    const point = {
      x: u * u * u * start.x + 3 * u * u * t * c1.x + 3 * u * t * t * c2.x + t * t * t * end.x,
      y: u * u * u * start.y + 3 * u * u * t * c1.y + 3 * u * t * t * c2.y + t * t * t * end.y,
    };
    if (inside(point)) return true;
  }
  return false;
}
