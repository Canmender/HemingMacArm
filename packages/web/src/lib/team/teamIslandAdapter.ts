import type { IslandActivity, IslandTeamEventType } from "../island/types.js";
import type { TeamIslandSignal } from "./teamSignals.js";

/**
 * 团队信号 → 灵动岛活动的纯映射（文档02 §3.3 / 03 文档 §4.4）。
 *
 * 独立成文件的原因：`lib/island/adapters.ts` 负责订阅全局事实源（HITL / 轮次 / 子代理），
 * 团队信号则来自常驻 WS，二者数据源不同；这里只产出契约数据，不接全局、不弹窗。
 * 岛的可见性与一键处理由灵动岛专题的调度器/视图决定。
 */

const EVENT_TYPE_BY_KIND: Record<TeamIslandSignal["kind"], IslandTeamEventType> = {
  task_assigned_urgent: "assigned",
  task_assigned: "assigned",
  task_nudged: "overdue_urgent",
  task_rejected: "rejected",
  review_pending_digest: "review_pending",
  task_commented: "assigned",
  blocker_cleared: "assigned",
  join_requested: "assigned",
  join_reviewed: "assigned",
};

/** 团队信号 → 岛活动；dedupeKey 即活动 id，重复事件由岛 store 原地合并。 */
export function toIslandActivity(signal: TeamIslandSignal): IslandActivity {
  return {
    id: signal.dedupeKey,
    kind: "team",
    priority: 1,
    ttlMs: 6000,
    createdAt: Date.parse(signal.occurredAt) || Date.now(),
    eventType: EVENT_TYPE_BY_KIND[signal.kind] ?? "assigned",
    taskId: signal.taskId ?? signal.dedupeKey,
    title: signal.title,
    ...(signal.actorName ? { actorName: signal.actorName } : {}),
    ...(signal.summary ? { summary: signal.summary } : {}),
  };
}
