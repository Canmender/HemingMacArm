/**
 * 蓝图纯函数：只吃快照、不碰 store、不碰 DOM。
 *
 * 校验与推导放在这里有两个理由：
 * 1. 服务端（或本机后备后端）与画桌 UI 用**同一套**引脚槽与成环判断，不会出现
 *    「界面上能连、提交时报 422」；
 * 2. 这些规则是评审、单测和设计走查的共同事实，散在组件里就会各说各话。
 */
import type {
  BlueprintNodeDTO,
  BlueprintNodeKind,
  BlueprintPinSpec,
  BlueprintPinType,
  BlueprintSnapshotDTO,
  BlueprintWireDTO,
  WorkItemStatus,
} from "../v2Contract.js";
import { PIN_SLOTS } from "../v2Contract.js";

export interface BlueprintPoint {
  x: number;
  y: number;
}

export interface DraftWire {
  fromNode: string;
  fromPin: string;
  toNode: string;
  toPin: string;
  type: BlueprintPinType;
}

/** 连线的两种失败：引脚语义不匹配 / 会成环。两者都不该发到服务端才知道。 */
export type WireRejection = "pin_type_mismatch" | "dependency_cycle" | "duplicate";

export type WireVerdict = { ok: true; type: BlueprintPinType } | { ok: false; code: WireRejection };

const PIN_BY_ID = (() => {
  const map = new Map<string, Map<string, BlueprintPinSpec>>();
  for (const [kind, slots] of Object.entries(PIN_SLOTS)) {
    const inner = new Map<string, BlueprintPinSpec>();
    for (const spec of slots) inner.set(spec.id, spec);
    map.set(kind, inner);
  }
  return map;
})();

export function pinSpec(kind: BlueprintNodeKind, pinId: string): BlueprintPinSpec | null {
  return PIN_BY_ID.get(kind)?.get(pinId) ?? null;
}

export function nodeById(nodes: readonly BlueprintNodeDTO[], id: string): BlueprintNodeDTO | null {
  return nodes.find((node) => node.id === id) ?? null;
}

/** 同一根输入引脚允许接多条线（例如两个工作项共同被同一条约定约束），但重复连线不行。 */
export function isDuplicateWire(wires: readonly BlueprintWireDTO[], draft: DraftWire): boolean {
  return wires.some(
    (wire) =>
      wire.fromNode === draft.fromNode &&
      wire.fromPin === draft.fromPin &&
      wire.toNode === draft.toNode &&
      wire.toPin === draft.toPin,
  );
}

/**
 * 从 `startNode` 顺着执行流/交接流的输出走，能不能走到 `targetNode`。
 * 用来在松手前拦住成环——服务端 409 只是兜底，不是交互的第一道门。
 */
export function reachesNode(wires: readonly BlueprintWireDTO[], startNode: string, targetNode: string): boolean {
  if (startNode === targetNode) return true;
  const seen = new Set<string>([startNode]);
  const queue = [startNode];
  while (queue.length > 0) {
    const current = queue.shift() as string;
    for (const wire of wires) {
      if (wire.fromNode !== current) continue;
      if (wire.toNode === targetNode) return true;
      if (seen.has(wire.toNode)) continue;
      seen.add(wire.toNode);
      queue.push(wire.toNode);
    }
  }
  return false;
}

/**
 * 一条候选连线是否合法。
 * `ignoreWireId` 用于「把一条线换到别的引脚」时排除自身，避免自己判自己成环。
 */
export function checkWire(
  nodes: readonly BlueprintNodeDTO[],
  wires: readonly BlueprintWireDTO[],
  draft: DraftWire,
): WireVerdict {
  const from = nodeById(nodes, draft.fromNode);
  const to = nodeById(nodes, draft.toNode);
  if (!from || !to) return { ok: false, code: "pin_type_mismatch" };
  if (from.id === to.id) return { ok: false, code: "pin_type_mismatch" };

  const fromPin = pinSpec(from.kind, draft.fromPin);
  const toPin = pinSpec(to.kind, draft.toPin);
  if (!fromPin || !toPin) return { ok: false, code: "pin_type_mismatch" };
  if (fromPin.dir !== "out" || toPin.dir !== "in") return { ok: false, code: "pin_type_mismatch" };
  if (fromPin.type !== toPin.type || fromPin.type !== draft.type) {
    return { ok: false, code: "pin_type_mismatch" };
  }
  if (isDuplicateWire(wires, draft)) return { ok: false, code: "duplicate" };
  if (reachesNode(wires, draft.toNode, draft.fromNode)) return { ok: false, code: "dependency_cycle" };
  return { ok: true, type: fromPin.type };
}

/** 某个输出引脚能不能连到目标卡：拖线兼容高亮直接用它，不复制一份规则。 */
export function canConnect(
  nodes: readonly BlueprintNodeDTO[],
  wires: readonly BlueprintWireDTO[],
  fromNode: string,
  fromPin: string,
  toNode: BlueprintNodeDTO,
): { toPin: string; type: BlueprintPinType } | null {
  const source = nodeById(nodes, fromNode);
  if (!source) return null;
  const sourcePin = pinSpec(source.kind, fromPin);
  if (!sourcePin || sourcePin.dir !== "out") return null;
  for (const candidate of PIN_SLOTS[toNode.kind]) {
    if (candidate.dir !== "in" || candidate.type !== sourcePin.type) continue;
    const verdict = checkWire(nodes, wires, {
      fromNode,
      fromPin,
      toNode: toNode.id,
      toPin: candidate.id,
      type: sourcePin.type,
    });
    if (verdict.ok) return { toPin: candidate.id, type: sourcePin.type };
  }
  return null;
}

/** 悬空拖线落在空白处：按类型列出可作为落点的卡（已排除会成环/重复的）。 */
export function compatibleTargets(
  nodes: readonly BlueprintNodeDTO[],
  wires: readonly BlueprintWireDTO[],
  fromNode: string,
  fromPin: string,
): Array<{ node: BlueprintNodeDTO; toPin: string; type: BlueprintPinType }> {
  const source = nodeById(nodes, fromNode);
  if (!source) return [];
  const sourcePin = pinSpec(source.kind, fromPin);
  if (!sourcePin || sourcePin.dir !== "out") return [];
  const result: Array<{ node: BlueprintNodeDTO; toPin: string; type: BlueprintPinType }> = [];
  for (const node of nodes) {
    if (node.id === fromNode) continue;
    for (const slot of PIN_SLOTS[node.kind]) {
      if (slot.dir !== "in" || slot.type !== sourcePin.type) continue;
      const verdict = checkWire(nodes, wires, {
        fromNode,
        fromPin,
        toNode: node.id,
        toPin: slot.id,
        type: sourcePin.type,
      });
      if (verdict.ok) {
        result.push({ node, toPin: slot.id, type: sourcePin.type });
        break;
      }
    }
  }
  return result;
}

/** 悬空拖线松手后「建哪类卡能自动接上」：只列输入槽能吃下这种线的类型。 */
export function creatableKindsForPin(type: BlueprintPinType): BlueprintNodeKind[] {
  const kinds: BlueprintNodeKind[] = [];
  for (const kind of Object.keys(PIN_SLOTS) as BlueprintNodeKind[]) {
    if (PIN_SLOTS[kind].some((slot) => slot.dir === "in" && slot.type === type)) kinds.push(kind);
  }
  return kinds;
}

/** 该类卡第一个能吃下这种线的输入槽（新建后自动连线用）。 */
export function firstInPinFor(kind: BlueprintNodeKind, type: BlueprintPinType): string | null {
  return PIN_SLOTS[kind].find((slot) => slot.dir === "in" && slot.type === type)?.id ?? null;
}

/** 仓库模块被 ≥2 条代码路径线连入 = 撞车警戒（机制 C 的可视前置）。 */
export function repoCollisionWires(
  nodes: readonly BlueprintNodeDTO[],
  wires: readonly BlueprintWireDTO[],
): Map<string, BlueprintWireDTO[]> {
  const byNode = new Map<string, BlueprintWireDTO[]>();
  for (const wire of wires) {
    if (wire.type !== "repo") continue;
    const target = nodeById(nodes, wire.toNode);
    if (!target || target.kind !== "repo") continue;
    const list = byNode.get(wire.toNode) ?? [];
    list.push(wire);
    byNode.set(wire.toNode, list);
  }
  for (const [nodeId, list] of byNode) {
    if (list.length < 2) byNode.delete(nodeId);
  }
  return byNode;
}

export function isRepoCollision(
  nodes: readonly BlueprintNodeDTO[],
  wires: readonly BlueprintWireDTO[],
  nodeId: string,
): boolean {
  return repoCollisionWires(nodes, wires).has(nodeId);
}

/** 雷达冲突按仓库卡的 `meta.path` 前缀归位；没有路径的卡不报红。 */
export function conflictNodeIds(nodes: readonly BlueprintNodeDTO[], conflicts: BlueprintSnapshotDTO["conflicts"]): Set<string> {
  const ids = new Set<string>();
  for (const conflict of conflicts) {
    const filePath = conflict.filePath.replace(/\\/g, "/");
    for (const node of nodes) {
      if (node.kind !== "repo") continue;
      const anchor = typeof node.meta?.path === "string" ? node.meta.path : node.title;
      if (!anchor) continue;
      if (filePath.startsWith(anchor.replace(/\\/g, "/"))) ids.add(node.id);
    }
  }
  return ids;
}

export function wiresTouchingNode(wires: readonly BlueprintWireDTO[], nodeId: string): BlueprintWireDTO[] {
  return wires.filter((wire) => wire.fromNode === nodeId || wire.toNode === nodeId);
}

/** 该卡的「上游依赖」：所有直接输入线；用于卷宗左页的依赖清单。 */
export function incomingWires(wires: readonly BlueprintWireDTO[], nodeId: string): BlueprintWireDTO[] {
  return wires.filter((wire) => wire.toNode === nodeId);
}

export function outgoingWires(wires: readonly BlueprintWireDTO[], nodeId: string): BlueprintWireDTO[] {
  return wires.filter((wire) => wire.fromNode === nodeId);
}

/** 某人的席位负荷：未完成里有几项在动、几项等验收、几项被卡。 */
export interface MemberSeatLoad {
  userId: string;
  displayName: string;
  open: number;
  active: number;
  handoffReady: number;
  inReview: number;
  blocked: number;
  total: number;
}

const CLOSED_STATUSES: ReadonlySet<WorkItemStatus> = new Set<WorkItemStatus>(["accepted"]);

export function seatLoads(nodes: readonly BlueprintNodeDTO[]): MemberSeatLoad[] {
  const map = new Map<string, MemberSeatLoad>();
  for (const node of nodes) {
    if (!node.ownerId) continue;
    const seat = map.get(node.ownerId) ?? {
      userId: node.ownerId,
      displayName: node.ownerName,
      open: 0,
      active: 0,
      handoffReady: 0,
      inReview: 0,
      blocked: 0,
      total: 0,
    };
    seat.total += 1;
    const done = node.status ? CLOSED_STATUSES.has(node.status) : false;
    if (!done) seat.open += 1;
    if (node.status === "active") seat.active += 1;
    if (node.status === "handoff_ready") seat.handoffReady += 1;
    if (node.status === "in_review") seat.inReview += 1;
    if (node.status === "blocked") seat.blocked += 1;
    map.set(node.ownerId, seat);
  }
  return [...map.values()].sort((a, b) => b.open - a.open || a.displayName.localeCompare(b.displayName, "zh"));
}

/**
 * 按人聚光：这个人的卡亮；其余卡退暗但**不消失**（消失会让人不知道自己在哪）。
 * 退暗集合由画桌直接消费，不需要组件再算一遍。
 */
export function spotlightSplit(nodes: readonly BlueprintNodeDTO[], userId: string | null): { lit: Set<string>; dimmed: Set<string> } {
  const lit = new Set<string>();
  const dimmed = new Set<string>();
  if (!userId) return { lit, dimmed };
  for (const node of nodes) {
    if (node.ownerId === userId) lit.add(node.id);
    else dimmed.add(node.id);
  }
  return { lit, dimmed };
}

export const KIND_LABEL: Record<BlueprintNodeKind, string> = {
  work: "工作项",
  review: "编审",
  repo: "仓库模块",
  rule: "工程约定",
  handoff: "交接",
};

export const STATUS_LABEL: Record<WorkItemStatus, string> = {
  unclaimed: "待认领",
  active: "进行中",
  handoff_ready: "可交接",
  in_review: "待验收",
  changes_needed: "待修订",
  accepted: "已落印",
  blocked: "被卡住",
};

export function statusLabel(status: WorkItemStatus | undefined): string | null {
  return status ? STATUS_LABEL[status] : null;
}

/** 卡头右上角的小戳：只有「需要动作」的状态才配朱砂，其它走灰墨。 */
export function statusTone(status: WorkItemStatus | undefined): "cinnabar" | "sage" | "slate" | "quiet" {
  switch (status) {
    case "changes_needed":
    case "blocked":
      return "cinnabar";
    case "accepted":
      return "sage";
    case "in_review":
    case "handoff_ready":
      return "slate";
    default:
      return "quiet";
  }
}

/** 世界坐标下的边界：用于「归位」把视野拉回实体卡，而不是硬编码 0,0。 */
export function contentBounds(nodes: readonly BlueprintNodeDTO[]): { minX: number; minY: number; maxX: number; maxY: number } | null {
  if (nodes.length === 0) return null;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const node of nodes) {
    minX = Math.min(minX, node.x);
    minY = Math.min(minY, node.y);
    maxX = Math.max(maxX, node.x);
    maxY = Math.max(maxY, node.y);
  }
  return { minX, minY, maxX, maxY };
}

export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}
