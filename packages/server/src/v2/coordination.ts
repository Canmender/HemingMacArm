/**
 * 和鸣 2.0 组织协调内核（纯函数，确定性，可单测）。
 *
 * 只吃 DTO、只吐 DTO，不碰 HTTP / SQLite：路由负责取数、落库与广播，
 * 这里只回答「能不能连」「谁解锁」「谁过载」「是否撞车」「能否催办」。
 */
import type {
  BlueprintNodeDTO, BlueprintWireDTO, MemberLoadDTO, OverloadWarningDTO,
  RadarConflictDTO, WorkingSetLeaseDTO, TeamConventionDTO, ConventionStatus,
} from "@heming/shared";
import type { MemberBrief } from "./store.js";

export const NUDGE_COOLDOWN_MS = 30 * 60 * 1000;
export const RADAR_LEASE_TTL_MS = 90 * 1000;
export const OVERLOAD_COUNT = 5;
export const OVERLOAD_SCORE = 7;

/** 连线会不会形成环：从 to 出发沿 flow 线能回到 from 就是环。 */
export function wouldCreateCycle(wires: readonly BlueprintWireDTO[], fromNode: string, toNode: string): boolean {
  if (fromNode === toNode) return true;
  const adj = new Map<string, string[]>();
  for (const w of wires) {
    if (w.type !== "flow") continue;
    const list = adj.get(w.fromNode) ?? [];
    list.push(w.toNode);
    adj.set(w.fromNode, list);
  }
  const seen = new Set<string>();
  const stack = [toNode];
  while (stack.length) {
    const cur = stack.pop()!;
    if (cur === fromNode) return true;
    if (seen.has(cur)) continue;
    seen.add(cur);
    stack.push(...(adj.get(cur) ?? []));
  }
  return false;
}

/** 引脚槽是否与 CONTRACT.md 一致（含方向：out → in 才算合法）。 */
export function pinCompatible(
  nodes: readonly BlueprintNodeDTO[],
  fromNode: string, fromPin: string,
  toNode: string, toPin: string,
  slots: Readonly<Record<string, ReadonlyArray<{ id: string; dir: string; type: string }>>>,
): boolean {
  const a = nodes.find((n) => n.id === fromNode);
  const b = nodes.find((n) => n.id === toNode);
  if (!a || !b) return false;
  const from = slots[a.kind]?.find((s) => s.id === fromPin);
  const to = slots[b.kind]?.find((s) => s.id === toPin);
  return !!from && !!to && from.dir === "out" && to.dir === "in" && from.type === to.type;
}

/** 上游验收通过后，所有前置都已完成的下游节点 id。 */
export function findNewlyUnblocked(
  nodes: readonly BlueprintNodeDTO[],
  wires: readonly BlueprintWireDTO[],
  acceptedId: string,
): string[] {
  const direct = wires.filter((w) => w.type === "flow" && w.fromNode === acceptedId).map((w) => w.toNode);
  const byNode = new Map(nodes.map((n) => [n.id, n]));
  const out: string[] = [];
  for (const id of new Set(direct)) {
    const node = byNode.get(id);
    if (!node || node.status !== "blocked") continue;
    const upstreams = wires.filter((w) => w.type === "flow" && w.toNode === id).map((w) => w.fromNode);
    if (upstreams.every((uid) => uid === acceptedId || byNode.get(uid)?.status === "accepted")) out.push(id);
  }
  return out;
}

/** 成员负荷分：执行中 = 1，待验收 = 0.5，待接力 = 0.5。 */
export function memberLoads(nodes: readonly BlueprintNodeDTO[], members: readonly MemberBrief[]): MemberLoadDTO[] {
  return members.map((m) => {
    const mine = nodes.filter((n) => n.ownerId === m.userId && n.kind === "work");
    const activeCount = mine.filter((n) => n.status === "active" || n.status === "in_review").length;
    const workload = mine.reduce((sum, n) => {
      if (n.status === "active") return sum + 1;
      if (n.status === "in_review" || n.status === "handoff_ready") return sum + 0.5;
      return sum;
    }, 0);
    return {
      userId: m.userId, displayName: m.displayName, activeCount,
      loadScore: workload, workload,
      overloaded: activeCount >= OVERLOAD_COUNT || workload >= OVERLOAD_SCORE,
      openCount: mine.filter((n) => n.status !== "accepted").length,
    };
  });
}

export function overloadWarning(loads: readonly MemberLoadDTO[]): OverloadWarningDTO | undefined {
  const hot = loads.find((l) => l.activeCount >= OVERLOAD_COUNT || (l.loadScore ?? l.workload ?? 0) >= OVERLOAD_SCORE);
  if (!hot) return undefined;
  const suggested = loads.filter((l) => l.userId !== hot.userId && (l.loadScore ?? l.workload ?? 0) < OVERLOAD_SCORE - 2).map((l) => l.userId);
  return {
    userId: hot.userId, displayName: hot.displayName,
    activeCount: hot.activeCount, loadScore: hot.loadScore, workload: hot.workload,
    suggestedUserIds: suggested,
    message: `${hot.displayName} 当前负荷偏高，建议改派给空闲成员`,
  };
}

/** 同仓同路径 ≥2 名成员持有 editing 租约 → 撞车（L1 元数据，绝不含源码）。 */
export function detectRadarConflicts(leases: readonly WorkingSetLeaseDTO[]): RadarConflictDTO[] {
  const live = leases.filter((l) => Date.parse(l.expiresAt) > Date.now());
  const groups = new Map<string, Map<string, WorkingSetLeaseDTO[]>>();
  for (const lease of live) {
    for (const file of lease.files) {
      if (file.mode !== "editing") continue;
      const key = `${lease.repoFingerprint}\u0000${file.path}`;
      const byActor = groups.get(key) ?? new Map<string, WorkingSetLeaseDTO[]>();
      const list = byActor.get(lease.userId) ?? [];
      list.push(lease);
      byActor.set(lease.userId, list);
      groups.set(key, byActor);
    }
  }
  const out: RadarConflictDTO[] = [];
  for (const [key, byActor] of groups) {
    if (byActor.size < 2) continue;
    const [repoFingerprint, filePath] = key.split("\u0000");
    const actors = [...byActor.values()].map((list) => {
      const l = list[0];
      return {
        userId: l.userId, displayName: l.displayName, branch: l.branch, clientKind: l.clientKind,
        ...(l.workItemId ? { workItemId: l.workItemId } : {}),
      };
    });
    out.push({ repoFingerprint, filePath, actors });
  }
  return out;
}

export function nudgeAllowed(lastAt: number | null, nowMs = Date.now()): boolean {
  if (lastAt == null) return true;
  return nowMs - lastAt >= NUDGE_COOLDOWN_MS;
}

export function nudgeRetryAfterSec(lastAt: number | null, nowMs = Date.now()): number {
  if (lastAt == null) return 0;
  return Math.max(0, Math.ceil((NUDGE_COOLDOWN_MS - (nowMs - lastAt)) / 1000));
}

/** 约定四态流转：proposed → vouched → active → stale / archived。 */
export function nextConventionStatus(
  current: ConventionStatus,
  decision: "vouch" | "activate" | "stale" | "archive",
  vouches: readonly string[],
  actor: string,
  isOwner: boolean,
): ConventionStatus | null {
  if (decision === "vouch") {
    if (current !== "proposed") return null;
    const next = [...new Set([...vouches, actor])];
    return next.length >= 2 || isOwner ? "vouched" : "proposed";
  }
  if (decision === "activate") {
    if (current !== "vouched") return null;
    return isOwner || vouches.length >= 2 ? "active" : null;
  }
  if (decision === "stale") return current === "active" || current === "vouched" ? "stale" : null;
  if (decision === "archive") return current === "stale" ? "archived" : null;
  return null;
}
