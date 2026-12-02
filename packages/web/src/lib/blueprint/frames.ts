/**
 * 软分组框（Frame）的纯数据层。
 *
 * 不新增表、不扩 DTO：分组信息以基础类型写入现有 `node.meta`。每个成员节点都带上
 * 同一份框信息，因此任意一张成员卡还在，框就能恢复；解散框只清 meta，不碰卡片与连线。
 */
import { PIN_SLOTS, type BlueprintNodeDTO, type BlueprintNodeKind } from "../v2Contract.js";

export const FRAME_CARD_W = 268;
export const FRAME_PADDING = 28;
export const FRAME_HEADER_H = 34;
export const FRAME_META_KEYS = [
  "frameId",
  "frameTitle",
  "frameAccent",
  "frameX",
  "frameY",
  "frameW",
  "frameH",
  "frameMembers",
] as const;

const FRAME_META_KEY_SET = new Set<string>(FRAME_META_KEYS);

export interface BlueprintFrame {
  id: string;
  title: string;
  x: number;
  y: number;
  w: number;
  h: number;
  nodeIds: string[];
  accent?: string;
}

export type BlueprintNodeMeta = NonNullable<BlueprintNodeDTO["meta"]>;

function cardHeight(kind: BlueprintNodeKind): number {
  const rows = Math.max(
    PIN_SLOTS[kind].filter((pin) => pin.dir === "in").length,
    PIN_SLOTS[kind].filter((pin) => pin.dir === "out").length,
  );
  return 6 + 38 + 90 + (16 + rows * 26) + 36;
}

export function frameBoundsForNodes(
  nodes: readonly BlueprintNodeDTO[],
  nodeHeights?: ReadonlyMap<string, number>,
): { x: number; y: number; w: number; h: number } | null {
  if (nodes.length === 0) return null;
  const left = Math.min(...nodes.map((node) => node.x));
  const top = Math.min(...nodes.map((node) => node.y));
  const right = Math.max(...nodes.map((node) => node.x + FRAME_CARD_W));
  const bottom = Math.max(...nodes.map((node) => {
    const measured = nodeHeights?.get(node.id);
    return node.y + (measured && measured > 0 ? measured : cardHeight(node.kind));
  }));
  return {
    x: left - FRAME_PADDING,
    y: top - FRAME_PADDING - FRAME_HEADER_H,
    w: right - left + FRAME_PADDING * 2,
    h: bottom - top + FRAME_PADDING * 2 + FRAME_HEADER_H,
  };
}

export function frameMetaFor(
  frame: Pick<BlueprintFrame, "id" | "title" | "x" | "y" | "w" | "h" | "accent">,
  nodeIds: readonly string[],
): BlueprintNodeMeta {
  return {
    frameId: frame.id,
    frameTitle: frame.title,
    ...(frame.accent ? { frameAccent: frame.accent } : {}),
    frameX: Math.round(frame.x),
    frameY: Math.round(frame.y),
    frameW: Math.round(frame.w),
    frameH: Math.round(frame.h),
    frameMembers: JSON.stringify([...new Set(nodeIds)]),
  };
}

export function clearFrameMeta(meta: BlueprintNodeMeta | undefined): BlueprintNodeMeta {
  if (!meta) return {};
  return Object.fromEntries(Object.entries(meta).filter(([key]) => !FRAME_META_KEY_SET.has(key)));
}

function memberIdsFromMeta(meta: BlueprintNodeMeta | undefined, fallbackNodeId: string): string[] {
  const raw = meta?.frameMembers;
  if (typeof raw !== "string") return [fallbackNodeId];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed)) {
      const ids = parsed.filter((id): id is string => typeof id === "string" && id.length > 0);
      return ids.length > 0 ? ids : [fallbackNodeId];
    }
  } catch {
    /* 旧/损坏 meta 按单卡框降级 */
  }
  return [fallbackNodeId];
}

/** 从节点 meta 恢复框；同一 frameId 取第一份几何，成员以当前仍在框内的节点为准。 */
export function framesFromNodes(nodes: readonly BlueprintNodeDTO[]): BlueprintFrame[] {
  const byId = new Map<string, BlueprintFrame>();
  for (const node of nodes) {
    const meta = node.meta;
    const id = typeof meta?.frameId === "string" ? meta.frameId : "";
    if (!id) continue;
    const x = typeof meta?.frameX === "number" ? meta.frameX : NaN;
    const y = typeof meta?.frameY === "number" ? meta.frameY : NaN;
    const w = typeof meta?.frameW === "number" ? meta.frameW : NaN;
    const h = typeof meta?.frameH === "number" ? meta.frameH : NaN;
    if (![x, y, w, h].every(Number.isFinite)) continue;
    const existing = byId.get(id);
    if (existing) {
      if (!existing.nodeIds.includes(node.id)) existing.nodeIds.push(node.id);
      continue;
    }
    byId.set(id, {
      id,
      title: typeof meta?.frameTitle === "string" && meta.frameTitle.trim() ? meta.frameTitle : "未命名分组",
      x,
      y,
      w: Math.max(w, FRAME_CARD_W),
      h: Math.max(h, FRAME_HEADER_H + FRAME_PADDING),
      nodeIds: memberIdsFromMeta(meta, node.id).filter((nodeId) => nodes.some((item) => item.id === nodeId && item.meta?.frameId === id)),
      ...(typeof meta?.frameAccent === "string" ? { accent: meta.frameAccent } : {}),
    });
  }
  return [...byId.values()];
}

export function frameNodeIds(nodes: readonly BlueprintNodeDTO[], frameId: string): string[] {
  return nodes.filter((node) => node.meta?.frameId === frameId).map((node) => node.id);
}