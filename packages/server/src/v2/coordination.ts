/**
 * 和鸣 2.0 组织协调内核（纯函数，确定性，可单测）。
 *
 * 只吃 DTO、只吐 DTO，不碰 HTTP / SQLite：路由负责取数、落库与广播，
 * 这里只回答「能不能连」「谁解锁」「谁过载」「是否撞车」「能否催办」。
 */
import type {
  BlueprintNodeDTO, BlueprintWireDTO, BusyIntervalDTO, MemberLoadDTO, OverloadWarningDTO,
  RadarConflictDTO, WorkingSetLeaseDTO, TeamAvailabilityDayDTO, TeamAvailabilitySegmentDTO,
  TeamAvailabilitySlotDTO, TeamAvailabilitySnapshotDTO, TeamConventionDTO, ConventionStatus,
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

/** 合并重叠或相邻的忙碌时段，O(N log N)，同时压缩体积并消除重叠计数误差。 */
export function mergeBusyIntervals(intervals: readonly BusyIntervalDTO[]): BusyIntervalDTO[] {
  const valid = intervals
    .filter((iv) => Number.isFinite(iv.startMs) && Number.isFinite(iv.endMs) && iv.endMs > iv.startMs)
    .map((iv) => ({ startMs: Math.floor(iv.startMs), endMs: Math.floor(iv.endMs) }))
    .sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
  if (valid.length === 0) return [];
  const merged: BusyIntervalDTO[] = [valid[0]!];
  for (let i = 1; i < valid.length; i += 1) {
    const cur = valid[i]!;
    const last = merged[merged.length - 1]!;
    if (cur.startMs <= last.endMs) {
      if (cur.endMs > last.endMs) last.endMs = cur.endMs;
    } else {
      merged.push(cur);
    }
  }
  return merged;
}

function shiftDateKeyUtc(dateKey: string, deltaDays: number): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateKey);
  if (!m) return dateKey;
  const dt = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + deltaDays));
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${dt.getUTCFullYear()}-${pad(dt.getUTCMonth() + 1)}-${pad(dt.getUTCDate())}`;
}

function localDayBoundsMs(dateKey: string, tzOffsetMin: number, startHour: number, endHour: number): { dayStartMs: number; dayEndMs: number } {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateKey);
  const now = new Date();
  const y = m ? Number(m[1]) : now.getUTCFullYear();
  const mo = m ? Number(m[2]) - 1 : now.getUTCMonth();
  const d = m ? Number(m[3]) : now.getUTCDate();
  const midnightMs = Date.UTC(y, mo, d, 0, 0, 0, 0) + tzOffsetMin * 60_000;
  return {
    dayStartMs: midnightMs + startHour * 3_600_000,
    dayEndMs: midnightMs + endHour * 3_600_000,
  };
}

/**
 * 扫描线算法计算团队全员空闲时段与忙碌热力分段，复杂度 O(K log K)。
 * 全程只接收脱敏时间戳区间，绝不接触任何日程标题或正文。
 */
export function computeTeamAvailability(input: {
  teamId: string;
  memberIds: readonly string[];
  members?: ReadonlyArray<{ userId: string; displayName: string }>;
  busyByUser: ReadonlyMap<string, readonly BusyIntervalDTO[]>;
  startDateKey: string;
  days?: number;
  tzOffsetMin?: number;
  dayStartHour?: number;
  dayEndHour?: number;
  minFreeMin?: number;
  version: number;
  computedAt: string;
}): TeamAvailabilitySnapshotDTO {
  const memberIds = [...new Set(input.memberIds)];
  const nameById = new Map((input.members ?? []).map((m) => [m.userId, m.displayName]));
  const members = memberIds.map((userId) => ({
    userId,
    displayName: nameById.get(userId) ?? userId,
  }));
  const memberCount = memberIds.length;
  const syncedMemberCount = memberIds.filter((uid) => input.busyByUser.has(uid)).length;
  const numDays = Math.max(1, Math.min(14, Math.floor(input.days ?? 3)));
  const tzOffsetMin = Number.isFinite(input.tzOffsetMin) ? Math.floor(input.tzOffsetMin!) : 0;
  const dayStartHour = Math.max(0, Math.min(23, Math.floor(input.dayStartHour ?? 8)));
  const dayEndHour = Math.max(dayStartHour + 1, Math.min(24, Math.floor(input.dayEndHour ?? 22)));
  const minFreeMs = Math.max(5, Math.min(240, Math.floor(input.minFreeMin ?? 30))) * 60_000;

  const sameIds = (a: readonly string[] | undefined, b: readonly string[]): boolean =>
    !!a && a.length === b.length && a.every((id, i) => id === b[i]);

  const days: TeamAvailabilityDayDTO[] = [];

  for (let offset = 0; offset < numDays; offset += 1) {
    const dateKey = shiftDateKeyUtc(input.startDateKey, offset);
    const { dayStartMs, dayEndMs } = localDayBoundsMs(dateKey, tzOffsetMin, dayStartHour, dayEndHour);

    const events: Array<{ time: number; delta: 1 | -1; uid: string }> = [];
    for (const uid of memberIds) {
      const intervals = input.busyByUser.get(uid);
      if (!intervals || intervals.length === 0) continue;
      for (const iv of intervals) {
        if (iv.endMs <= dayStartMs || iv.startMs >= dayEndMs) continue;
        const s = Math.max(dayStartMs, iv.startMs);
        const e = Math.min(dayEndMs, iv.endMs);
        if (e > s) {
          events.push({ time: s, delta: 1, uid });
          events.push({ time: e, delta: -1, uid });
        }
      }
    }

    // 同一时刻先关闭 (-1) 再开启 (+1)，避免 10:00 结束与 10:00 开始被误判为重叠。
    events.sort((a, b) => a.time - b.time || a.delta - b.delta);

    const segments: TeamAvailabilitySegmentDTO[] = [];
    const activeByUser = new Map<string, number>();
    const dayFreeSet = new Set<string>();
    let busyUsers = 0;
    let cursor = dayStartMs;

    const pushSegment = (startMs: number, endMs: number, busyCount: number) => {
      if (endMs <= startMs) return;
      const freeMemberIds = memberIds.filter((uid) => !activeByUser.has(uid));
      for (const uid of freeMemberIds) dayFreeSet.add(uid);
      const freeCount = freeMemberIds.length;
      const prev = segments[segments.length - 1];
      if (prev && prev.busyCount === busyCount && prev.endMs === startMs && sameIds(prev.freeMemberIds, freeMemberIds)) {
        prev.endMs = endMs;
      } else {
        segments.push({ startMs, endMs, busyCount, freeCount, freeMemberIds });
      }
    };

    let idx = 0;
    while (idx < events.length) {
      const t = events[idx]!.time;
      if (t > cursor) {
        pushSegment(cursor, t, busyUsers);
        cursor = t;
      }
      while (idx < events.length && events[idx]!.time === t) {
        const ev = events[idx]!;
        const prevCount = activeByUser.get(ev.uid) ?? 0;
        const nextCount = Math.max(0, prevCount + ev.delta);
        if (prevCount === 0 && nextCount > 0) busyUsers += 1;
        else if (prevCount > 0 && nextCount === 0) busyUsers = Math.max(0, busyUsers - 1);
        if (nextCount === 0) activeByUser.delete(ev.uid);
        else activeByUser.set(ev.uid, nextCount);
        idx += 1;
      }
    }
    if (cursor < dayEndMs) {
      pushSegment(cursor, dayEndMs, busyUsers);
    }

    const allFreeSlots: TeamAvailabilitySlotDTO[] = segments
      .filter((seg) => seg.busyCount === 0 && seg.endMs - seg.startMs >= minFreeMs)
      .map((seg) => ({
        startMs: seg.startMs,
        endMs: seg.endMs,
        durationMin: Math.round((seg.endMs - seg.startMs) / 60_000),
      }));

    const dayFreeMemberIds = memberIds.filter((uid) => dayFreeSet.has(uid));

    days.push({
      dateKey,
      dayStartMs,
      dayEndMs,
      allFreeSlots,
      segments,
      dayFreeMemberIds,
    });
  }

  return {
    teamId: input.teamId,
    memberCount,
    syncedMemberCount,
    computedAt: input.computedAt,
    version: input.version,
    members,
    days,
  };
}
