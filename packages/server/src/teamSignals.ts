import type { TeamSignal, TeamTask } from "@heming/shared";
import type { Store } from "./sqliteStore.js";
import { publishBroadcast } from "./events.js";
import { clipByCodePoints } from "./textClip.js";

/**
 * 团队高价值信号的构造与定向推送（文档02 §3.6 / §5.2）。
 *
 * 这里只做「摘要 + 路由」，不读任务 detail、评论全文或任何本地会话内容：
 * WS 载荷对隐私是硬边界（title/summary ≤ 60 字符，actorName 只是显示名）。
 * 不在线的成员不排队——下一次 GET /api/teams/:id 与 /api/team/my-tasks 自然补齐。
 */

export type TeamSignalTask = Pick<TeamTask, "id" | "title" | "createdBy"> & {
  assigneeId?: string | null;
  dueAt?: string | null;
  priority?: "low" | "normal" | "high";
  nudgeCount?: number;
};

export interface BuildTeamSignalInput {
  kind: TeamSignal["kind"];
  teamId: string;
  teamName: string;
  task?: TeamSignalTask;
  actorName?: string;
  /** 摘要补充（打回原因 / 评论摘录 / 申请人），进入 summary 前统一截断到 60 字。 */
  detail?: string;
  /** dedupeKey 后缀（nudgeCount、5 分钟桶等），避免同类信号被客户端合并掉。 */
  dedupeSuffix?: string;
  occurredAt?: string;
}

/** 按「字符」而不是 UTF-16 码元截断，中文不会被切成半个字符。 */
function clip60(value: string): string {
  return clipByCodePoints(value.trim(), 60);
}

const TIER_BY_KIND: Record<string, TeamSignal["tier"]> = {
  task_nudged: "p0_interrupt",
  task_rejected: "p0_interrupt",
  task_assigned_urgent: "p0_interrupt",
  join_requested: "p0_interrupt",
  task_assigned: "p1_aggregate",
  blocker_cleared: "p1_aggregate",
  task_commented: "p1_aggregate",
  review_pending_digest: "p1_aggregate",
  join_reviewed: "p1_aggregate",
};

const TITLE_BY_KIND: Record<string, string> = {
  task_nudged: "催办",
  task_rejected: "打回重做",
  task_assigned_urgent: "高优任务",
  task_assigned: "新任务",
  blocker_cleared: "前置已就绪",
  task_commented: "任务有新讨论",
  review_pending_digest: "待验收",
  join_requested: "新入队申请",
  join_reviewed: "入队申请已处理",
};

/** 构造一条可直接放进 WS 的脱敏信号；所有文案在构造处就截断，收端无需再判长度。 */
export function buildTeamSignal(input: BuildTeamSignalInput): TeamSignal {
  const titleBase = TITLE_BY_KIND[input.kind] ?? "团队动态";
  const title = clip60(input.task ? `${titleBase}：${input.task.title}` : titleBase);
  const summary = clip60(input.detail ?? (input.actorName ? `${input.actorName} · 查看详情` : "查看详情"));
  const occurredAt = input.occurredAt ?? new Date().toISOString();
  const dedupeKey = clip60(
    `team:${input.kind}:${input.teamId}:${input.task?.id ?? ""}:${input.dedupeSuffix ?? occurredAt}`,
  );
  return {
    dedupeKey,
    tier: TIER_BY_KIND[input.kind] ?? "p2_silent",
    kind: input.kind,
    teamId: input.teamId,
    teamName: clip60(input.teamName),
    ...(input.task ? { taskId: input.task.id } : {}),
    title: title || titleBase,
    summary,
    occurredAt,
    ...(input.actorName ? { actorName: clip60(input.actorName) } : {}),
  };
}

/**
 * 发给指定在线用户；发起人自己被排除（自己刚做的操作不该给自己弹提醒）。
 * userIds 为空时直接不发，不产生任何 WS 帧。
 */
export function emitTeamSignal(
  store: Store,
  teamId: string,
  signal: TeamSignal,
  userIds: readonly string[],
  actorId?: string,
): void {
  const targets = [...new Set(userIds)].filter((id) => id !== actorId);
  if (targets.length === 0) return;
  publishBroadcast({ userIds: targets, event: { type: "team_signal", signal } });
}

/** 从团队快照里取指定成员的显示名，用于 actorName；找不到时回落成 userId。 */
export function actorNameIn(
  snapshot: ReturnType<Store["getWorkspaceTeam"]>,
  actorId: string,
): string {
  return snapshot?.members.find((m) => m.user.id === actorId)?.user.displayName ?? actorId;
}

/** 组长（owner）的 id 列表；用于入队申请与待验收聚合。 */
export function ownerIdsIn(snapshot: ReturnType<Store["getWorkspaceTeam"]>): string[] {
  return (snapshot?.members ?? []).filter((m) => m.role === "owner").map((m) => m.user.id);
}
