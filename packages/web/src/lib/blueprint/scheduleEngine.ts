/**
 * 和鸣 2.0 流程图联动排程引擎与内置双计划板合并工具。
 *
 * - 严格兼容 `BlueprintNodeDTO.meta`（`Record<string, string | number | boolean>`）；
 * - 读取 `BlueprintWireDTO` 中 `type === "flow"` 的连线作为前置依赖；
 * - 在 `mergeLogsIntoPlanSnapshot` 中保护 `meta.schedUserEdited === true` 的用户手工修改卡片。
 */

import type { BlueprintNodeDTO, BlueprintWireDTO } from "../v2Contract.js";
import { formatShortClock, formatTimeRangeBadge } from "./timeRangeCard.js";

export type ScheduleSource = "manual" | "wechat" | "qq" | "timetable";
export type ScheduleKind = "fixed_event" | "flexible_task" | "deadline" | "course_anchor";
/** 区分「日程」（当天某一个具体时间段要做的事）与「待办」（当天要做的事，不绑定具体执行时间段）。 */
export type ScheduleCategory = "schedule" | "todo";
/** 区分事项归属与参与方式：本人亲自执行 / 需主动报名或可选参与 / 需转发或指派他人执行。 */
export type ScheduleInvolvement = "self" | "signup" | "delegate";
export type BlueprintMetaScalar = string | number | boolean;
export type BlueprintMetaMap = Record<string, BlueprintMetaScalar>;

export function resolveScheduleCategory(input: {
  category?: ScheduleCategory;
  kind?: ScheduleKind;
  allDay?: boolean;
}): ScheduleCategory {
  if (input.category === "schedule" || input.category === "todo") return input.category;
  if (input.allDay) return "todo";
  if (input.kind === "deadline" || input.kind === "flexible_task") return "todo";
  return "schedule";
}

export function normalizeScheduleInvolvement(raw: unknown): ScheduleInvolvement {
  if (raw === "signup" || raw === "delegate" || raw === "self") return raw;
  return "self";
}

export interface NodeScheduleMeta {
  source: ScheduleSource;
  kind: ScheduleKind;
  startAtMs?: number;
  endAtMs?: number;
  deadlineAtMs?: number;
  durationMin: number;
  priority: 1 | 2 | 3 | 4 | 5;
  splittable: boolean;
  locked: boolean;
  courseCode?: string;
  originLabel?: string;
  logSummary?: string;
  userEdited?: boolean;
}

export interface EphemeralArrangedLogInput {
  logId: string;
  originLabel: string;
  title: string;
  logSummary: string;
  startAtMs: number;
  endAtMs: number;
  priority: number;
  source?: "wechat" | "qq";
  kind?: ScheduleKind;
  /** 日程（具体时间段）或待办（当天事项）。 */
  category?: ScheduleCategory;
  /** 归属参与方式：本人执行 / 需报名 / 指派他人。 */
  involvement?: ScheduleInvolvement;
  /** 指派对象或面向群体（如：全班同学、李四、宣传委员）。 */
  assignee?: string;
  allDay?: boolean;
  deadlineAtMs?: number;
}

export interface CourseSlotInput {
  courseName: string;
  startAtMs: number;
  endAtMs: number;
  campus?: string;
  classroom?: string;
  teacher?: string;
  courseCode?: string;
}

export function encodeScheduleMeta(
  existing: BlueprintMetaMap | undefined,
  sched: NodeScheduleMeta,
): BlueprintMetaMap {
  const next: BlueprintMetaMap = { ...(existing ?? {}) };
  next.schedSource = sched.source;
  next.schedKind = sched.kind;
  next.schedDurationMin = sched.durationMin;
  next.schedPriority = sched.priority;
  next.schedSplittable = sched.splittable;
  next.schedLocked = sched.locked;

  if (sched.startAtMs !== undefined) next.schedStartAt = sched.startAtMs;
  else delete next.schedStartAt;

  if (sched.endAtMs !== undefined) next.schedEndAt = sched.endAtMs;
  else delete next.schedEndAt;

  if (sched.deadlineAtMs !== undefined) next.schedDeadlineAt = sched.deadlineAtMs;
  else delete next.schedDeadlineAt;

  if (sched.courseCode) next.schedCourseCode = sched.courseCode;
  else delete next.schedCourseCode;

  if (sched.originLabel) next.schedOriginLabel = sched.originLabel;
  else delete next.schedOriginLabel;

  if (sched.logSummary) next.schedLogSummary = sched.logSummary;
  else delete next.schedLogSummary;

  if (sched.userEdited !== undefined) next.schedUserEdited = sched.userEdited;
  else delete next.schedUserEdited;

  return next;
}

export function decodeScheduleMeta(meta: BlueprintMetaMap | undefined): NodeScheduleMeta | null {
  if (!meta || typeof meta.schedKind !== "string") return null;
  const priorityRaw = Number(meta.schedPriority ?? 3);
  const priority = (priorityRaw >= 1 && priorityRaw <= 5 ? Math.round(priorityRaw) : 3) as 1 | 2 | 3 | 4 | 5;
  const source: ScheduleSource =
    meta.schedSource === "wechat" || meta.schedSource === "qq" || meta.schedSource === "timetable"
      ? meta.schedSource
      : "manual";
  const kind: ScheduleKind =
    meta.schedKind === "fixed_event" || meta.schedKind === "deadline" || meta.schedKind === "course_anchor"
      ? meta.schedKind
      : "flexible_task";

  return {
    source,
    kind,
    startAtMs: typeof meta.schedStartAt === "number" ? meta.schedStartAt : undefined,
    endAtMs: typeof meta.schedEndAt === "number" ? meta.schedEndAt : undefined,
    deadlineAtMs: typeof meta.schedDeadlineAt === "number" ? meta.schedDeadlineAt : undefined,
    durationMin: typeof meta.schedDurationMin === "number" ? Math.max(15, meta.schedDurationMin) : 60,
    priority,
    splittable: Boolean(meta.schedSplittable),
    locked: Boolean(meta.schedLocked ?? (kind === "course_anchor" || kind === "fixed_event")),
    courseCode: typeof meta.schedCourseCode === "string" ? meta.schedCourseCode : undefined,
    originLabel: typeof meta.schedOriginLabel === "string" ? meta.schedOriginLabel : undefined,
    logSummary: typeof meta.schedLogSummary === "string" ? meta.schedLogSummary : undefined,
    userEdited: typeof meta.schedUserEdited === "boolean" ? meta.schedUserEdited : undefined,
  };
}

export interface SchedulableNode {
  id: string;
  title: string;
  durationMin: number;
  priority: 1 | 2 | 3 | 4 | 5;
  locked: boolean;
  splittable: boolean;
  fixedStartMs?: number;
  fixedEndMs?: number;
  deadlineMs?: number;
}

export interface DependencyEdge {
  fromNode: string;
  toNode: string;
}

export interface TimeWindow {
  startMs: number;
  endMs: number;
}

export interface ScheduledSlot {
  nodeId: string;
  title: string;
  startMs: number;
  endMs: number;
  locked: boolean;
  partIndex: number;
  partCount: number;
}

export interface ScheduleResult {
  ok: boolean;
  cycleNodeIds: string[];
  slots: ScheduledSlot[];
  unscheduledNodeIds: string[];
  conflicts: Array<{ nodeId: string; reason: string }>;
}

const MS_PER_MIN = 60_000;
const MIN_CHUNK_MS = 30 * MS_PER_MIN;

export function topologicalSortNodes(
  nodes: SchedulableNode[],
  edges: DependencyEdge[],
): { order: string[]; cycleNodeIds: string[] } {
  const nodeIds = new Set(nodes.map((n) => n.id));
  const inDegree = new Map<string, number>();
  const adj = new Map<string, string[]>();

  for (const id of nodeIds) {
    inDegree.set(id, 0);
    adj.set(id, []);
  }

  for (const edge of edges) {
    if (!nodeIds.has(edge.fromNode) || !nodeIds.has(edge.toNode)) continue;
    if (edge.fromNode === edge.toNode) return { order: [], cycleNodeIds: [edge.fromNode] };
    adj.get(edge.fromNode)!.push(edge.toNode);
    inDegree.set(edge.toNode, (inDegree.get(edge.toNode) ?? 0) + 1);
  }

  const queue: string[] = [];
  for (const [id, deg] of inDegree.entries()) {
    if (deg === 0) queue.push(id);
  }

  const order: string[] = [];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    order.push(cur);
    for (const nxt of adj.get(cur) ?? []) {
      const nextDeg = (inDegree.get(nxt) ?? 0) - 1;
      inDegree.set(nxt, nextDeg);
      if (nextDeg === 0) queue.push(nxt);
    }
  }

  if (order.length < nodeIds.size) {
    const inOrder = new Set(order);
    return { order, cycleNodeIds: [...nodeIds].filter((id) => !inOrder.has(id)) };
  }
  return { order, cycleNodeIds: [] };
}

export function subtractBusyWindows(
  workWindows: TimeWindow[],
  busyWindows: TimeWindow[],
): TimeWindow[] {
  let free = [...workWindows].sort((a, b) => a.startMs - b.startMs);
  for (const busy of busyWindows) {
    const next: TimeWindow[] = [];
    for (const slot of free) {
      if (busy.endMs <= slot.startMs || busy.startMs >= slot.endMs) {
        next.push(slot);
        continue;
      }
      if (busy.startMs > slot.startMs) next.push({ startMs: slot.startMs, endMs: busy.startMs });
      if (busy.endMs < slot.endMs) next.push({ startMs: busy.endMs, endMs: slot.endMs });
    }
    free = next;
  }
  return free.filter((w) => w.endMs - w.startMs >= 15 * MS_PER_MIN);
}

export function computeFlowSchedule(
  nodes: SchedulableNode[],
  edges: DependencyEdge[],
  workWindows: TimeWindow[],
): ScheduleResult {
  const { order, cycleNodeIds } = topologicalSortNodes(nodes, edges);
  if (cycleNodeIds.length > 0) {
    return {
      ok: false,
      cycleNodeIds,
      slots: [],
      unscheduledNodeIds: nodes.map((n) => n.id),
      conflicts: cycleNodeIds.map((nodeId) => ({
        nodeId,
        reason: "流程图存在前置依赖环，无法生成排程",
      })),
    };
  }

  const nodeMap = new Map(nodes.map((n) => [n.id, n]));
  const preds = new Map<string, string[]>();
  for (const edge of edges) {
    if (!preds.has(edge.toNode)) preds.set(edge.toNode, []);
    preds.get(edge.toNode)!.push(edge.fromNode);
  }

  const slots: ScheduledSlot[] = [];
  const busy: TimeWindow[] = [];
  const finishTime = new Map<string, number>();
  const conflicts: Array<{ nodeId: string; reason: string }> = [];

  for (const node of nodes) {
    if (node.locked && node.fixedStartMs !== undefined && node.fixedEndMs !== undefined) {
      slots.push({
        nodeId: node.id,
        title: node.title,
        startMs: node.fixedStartMs,
        endMs: node.fixedEndMs,
        locked: true,
        partIndex: 0,
        partCount: 1,
      });
      busy.push({ startMs: node.fixedStartMs, endMs: node.fixedEndMs });
      finishTime.set(node.id, node.fixedEndMs);
    }
  }

  let freeSlots = subtractBusyWindows(workWindows, busy);
  const unscheduledNodeIds: string[] = [];

  const flexOrder = order
    .map((id) => nodeMap.get(id)!)
    .filter((n) => !n.locked)
    .sort((a, b) => {
      const idxDiff = order.indexOf(a.id) - order.indexOf(b.id);
      if (idxDiff !== 0) return idxDiff;
      const ddlA = a.deadlineMs ?? Number.MAX_SAFE_INTEGER;
      const ddlB = b.deadlineMs ?? Number.MAX_SAFE_INTEGER;
      if (ddlA !== ddlB) return ddlA - ddlB;
      return b.priority - a.priority;
    });

  for (const task of flexOrder) {
    const earliestStartMs = Math.max(
      0,
      ...(preds.get(task.id) ?? []).map((pid) => finishTime.get(pid) ?? 0),
    );
    const neededMs = Math.max(15, task.durationMin) * MS_PER_MIN;

    if (!task.splittable) {
      const hitIdx = freeSlots.findIndex(
        (w) => Math.max(w.startMs, earliestStartMs) + neededMs <= w.endMs,
      );
      if (hitIdx === -1) {
        unscheduledNodeIds.push(task.id);
        continue;
      }
      const startMs = Math.max(freeSlots[hitIdx].startMs, earliestStartMs);
      const endMs = startMs + neededMs;
      slots.push({
        nodeId: task.id,
        title: task.title,
        startMs,
        endMs,
        locked: false,
        partIndex: 0,
        partCount: 1,
      });
      finishTime.set(task.id, endMs);
      if (task.deadlineMs !== undefined && endMs > task.deadlineMs) {
        conflicts.push({ nodeId: task.id, reason: "排程结束时间晚于截止时间" });
      }
      freeSlots = subtractBusyWindows(freeSlots, [{ startMs, endMs }]);
    } else {
      let remaining = neededMs;
      const allocated: TimeWindow[] = [];
      for (const w of freeSlots) {
        if (remaining <= 0) break;
        const startMs = Math.max(w.startMs, earliestStartMs);
        const avail = w.endMs - startMs;
        if (avail < Math.min(MIN_CHUNK_MS, remaining)) continue;
        const take = Math.min(avail, remaining);
        allocated.push({ startMs, endMs: startMs + take });
        remaining -= take;
      }
      if (remaining > 0) {
        unscheduledNodeIds.push(task.id);
        continue;
      }
      allocated.forEach((seg, idx) => {
        slots.push({
          nodeId: task.id,
          title: task.title,
          startMs: seg.startMs,
          endMs: seg.endMs,
          locked: false,
          partIndex: idx,
          partCount: allocated.length,
        });
      });
      const lastEnd = allocated[allocated.length - 1].endMs;
      finishTime.set(task.id, lastEnd);
      if (task.deadlineMs !== undefined && lastEnd > task.deadlineMs) {
        conflicts.push({ nodeId: task.id, reason: "拆分排程最终结束晚于截止时间" });
      }
      freeSlots = subtractBusyWindows(freeSlots, allocated);
    }
  }

  slots.sort((a, b) => a.startMs - b.startMs);
  return {
    ok: unscheduledNodeIds.length === 0 && conflicts.length === 0,
    cycleNodeIds: [],
    slots,
    unscheduledNodeIds,
    conflicts,
  };
}

export function formatSlotLabel(startMs: number, endMs: number): string {
  const fmt = (ms: number) => {
    const d = new Date(ms);
    const hh = String(d.getHours()).padStart(2, "0");
    const mm = String(d.getMinutes()).padStart(2, "0");
    return `${hh}:${mm}`;
  };
  return `${fmt(startMs)}-${fmt(endMs)}`;
}

/** 将流水线编排日志增量合并进日计划/周计划快照，自动保护用户已手工修改（schedUserEdited=true）的卡片。 */
export function mergeLogsIntoPlanSnapshot(
  snapshot: { nodes: BlueprintNodeDTO[]; wires: BlueprintWireDTO[] },
  logs: readonly EphemeralArrangedLogInput[],
  boardId: string,
  now = Date.now(),
): { nodes: BlueprintNodeDTO[]; wires: BlueprintWireDTO[] } {
  const byId = new Map(snapshot.nodes.map((node) => [node.id, node]));
  const resultNodes: BlueprintNodeDTO[] = [];

  for (const node of snapshot.nodes) {
    if (node.meta?.schedUserEdited === true || node.meta?.schedKind === "course_anchor") {
      resultNodes.push(node);
    }
  }
  const keptIds = new Set(resultNodes.map((n) => n.id));

  const sortedLogs = [...logs].sort((a, b) => {
    const startDiff = a.startAtMs - b.startAtMs;
    if (startDiff !== 0) return startDiff;
    const endDiff = a.endAtMs - b.endAtMs;
    if (endDiff !== 0) return endDiff;
    return a.logId.localeCompare(b.logId);
  });

  sortedLogs.forEach((log, idx) => {
    const nodeId = `log:${log.logId}`;
    const existing = byId.get(nodeId);
    if (existing && existing.meta?.schedUserEdited === true) {
      return;
    }
    const prio = (log.priority >= 1 && log.priority <= 5 ? Math.round(log.priority) : 3) as 1 | 2 | 3 | 4 | 5;
    const durationMin = Math.max(15, Math.round((log.endAtMs - log.startAtMs) / MS_PER_MIN));
    const resolvedKind: ScheduleKind = log.kind ?? "flexible_task";
    const meta = encodeScheduleMeta(existing?.meta, {
      source: log.source ?? (log.originLabel.toLowerCase().includes("qq") ? "qq" : "wechat"),
      kind: resolvedKind,
      startAtMs: log.startAtMs,
      endAtMs: log.endAtMs,
      deadlineAtMs: log.deadlineAtMs ?? (resolvedKind === "deadline" ? log.endAtMs : undefined),
      durationMin,
      priority: prio,
      splittable: resolvedKind === "flexible_task",
      locked: resolvedKind === "fixed_event",
      originLabel: log.originLabel,
      logSummary: log.logSummary,
      userEdited: false,
    });
    meta.schedTimeCard = true;
    const nextNode: BlueprintNodeDTO = {
      id: nodeId,
      teamId: boardId,
      kind: "work",
      code: `LOG-${idx + 1}`,
      title: log.title.slice(0, 200),
      summary: log.logSummary.slice(0, 120),
      ownerId: null,
      ownerName: log.originLabel,
      status: existing?.status ?? "active",
      dueLabel: formatTimeRangeBadge(log.startAtMs, log.endAtMs),
      x: existing?.x ?? 100 + idx * 320,
      y: existing?.y ?? 180,
      meta,
      updatedAt: new Date(now).toISOString(),
    };
    if (!keptIds.has(nodeId)) {
      resultNodes.push(nextNode);
      keptIds.add(nodeId);
    }
  });

  // 保留原有的其它手工卡片
  for (const node of snapshot.nodes) {
    if (!keptIds.has(node.id) && !node.id.startsWith("log:")) {
      resultNodes.push(node);
      keptIds.add(node.id);
    }
  }

  // 按时间从前到后依次连接导出的日志卡片
  const orderedLogNodes = resultNodes
    .filter((node) => node.id.startsWith("log:") && typeof node.meta?.schedStartAt === "number")
    .sort((a, b) => {
      const aStart = Number(a.meta?.schedStartAt ?? 0);
      const bStart = Number(b.meta?.schedStartAt ?? 0);
      if (aStart !== bStart) return aStart - bStart;
      const aEnd = Number(a.meta?.schedEndAt ?? aStart);
      const bEnd = Number(b.meta?.schedEndAt ?? bStart);
      if (aEnd !== bEnd) return aEnd - bEnd;
      return a.id.localeCompare(b.id);
    });

  const preservedWires = snapshot.wires.filter(
    (wire) => !wire.id.startsWith("logwire:") && wire.meta?.autoLogChain !== true,
  );
  const chainWires: BlueprintWireDTO[] = [];
  for (let i = 0; i < orderedLogNodes.length - 1; i++) {
    const prev = orderedLogNodes[i];
    const cur = orderedLogNodes[i + 1];
    const prevEnd = Number(prev.meta?.schedEndAt ?? prev.meta?.schedStartAt ?? 0);
    const curStart = Number(cur.meta?.schedStartAt ?? 0);
    chainWires.push({
      id: `logwire:${prev.id}->${cur.id}`,
      fromNode: prev.id,
      fromPin: "flow_out",
      toNode: cur.id,
      toPin: "flow_in",
      type: "flow",
      meta: {
        autoLogChain: true,
        wireLabel: `${formatShortClock(prevEnd)} → ${formatShortClock(curStart)}`,
        seqIndex: i + 1,
      },
    });
  }

  return { nodes: resultNodes, wires: [...preservedWires, ...chainWires] };
}
