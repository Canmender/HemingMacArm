import type { TeamTask, TeamWorkspaceSnapshot } from "@heming/shared";
import { memberLoads, type MemberLoad } from "./load.js";

/**
 * 智能分诊建议（文档02 §3.4）：只读，不自动改派。
 *
 * 候选只取「待认领」和「被退回」两类任务；给每个人算综合分：
 * 当前加权负载越低越好、同一方案下完成过的同类任务越多越好、逾期越紧急。
 * 组长拿到的是结构化建议 + 人话理由，最终派单仍要走 team_task_update 与 HITL。
 */

export interface TriageCandidate {
  taskId: string;
  title: string;
  reason: string;
  suggestedPriority: "high" | "normal" | "low";
}

export interface TriageSuggestion {
  taskId: string;
  title: string;
  /** 为什么这条任务需要分诊。 */
  why: string;
  suggestions: Array<{
    userId: string;
    displayName: string;
    score: number;
    reasons: string[];
  }>;
}

function isCandidate(task: TeamTask): boolean {
  if (task.status === "done") return false;
  return (task.assigneeId === null || task.assigneeId === undefined) || task.reviewState === "changes";
}

function candidateReason(task: TeamTask, now: number): string {
  if (task.reviewState === "changes") return "这条任务被打回过，需要重新指派并说清口径";
  const at = task.dueAt ? Date.parse(task.dueAt) : Number.NaN;
  if (Number.isFinite(at) && at < now) return "已过截止日还没人认领";
  return "待认领任务";
}

function urgency(task: TeamTask, now: number): "high" | "normal" | "low" {
  if (!task.dueAt) return "normal";
  const at = Date.parse(task.dueAt);
  if (!Number.isFinite(at)) return "normal";
  if (at < now) return "high";
  if (at - now <= 24 * 60 * 60 * 1000) return "high";
  return at - now <= 72 * 60 * 60 * 1000 ? "normal" : "low";
}

/** 格式化成智能体可直接引用的文本；sources 用任务 id，便于追问细节。 */
export function describeTriageSuggestions(items: readonly TriageSuggestion[]): string {
  if (items.length === 0) return "这个团队目前没有待认领或被退回的任务，不需要分诊。";
  return items
    .map((item) => {
      const picks = item.suggestions.length
        ? item.suggestions
            .map(
              (s, i) =>
                `  ${i + 1}. ${s.displayName}（${s.userId}）：${s.reasons.join("；")}`,
            )
            .join("\n")
        : "  - 暂无可推荐的成员（先看团队名单是否为空）。";
      return `- ${item.title}（${item.taskId}）\n  原因：${item.why}\n${picks}`;
    })
    .join("\n");
}

/**
 * 生成只读分诊建议；limit 只截候选任务数量，不影响成员排序。
 */
export function triageSuggest(
  snapshot: TeamWorkspaceSnapshot,
  options: { now?: number; limit?: number } = {},
): TriageSuggestion[] {
  const now = options.now ?? Date.now();
  const limit = Math.max(1, Math.min(20, options.limit ?? 8));
  const loads = memberLoads(snapshot.tasks, now);
  const completedByPlan = new Map<string, Map<string, number>>();
  for (const task of snapshot.tasks) {
    if (task.status !== "done" || !task.assigneeId || !task.planId) continue;
    const byUser = completedByPlan.get(task.planId) ?? new Map<string, number>();
    byUser.set(task.assigneeId, (byUser.get(task.assigneeId) ?? 0) + 1);
    completedByPlan.set(task.planId, byUser);
  }
  const candidates = snapshot.tasks.filter(isCandidate).slice(0, limit);
  return candidates.map((task) => {
    const urgencyLevel = urgency(task, now);
    const scored = snapshot.members
      .map((member) => {
        const userId = member.user.id;
        const load: MemberLoad = loads.get(userId) ?? { open: 0, overdue: 0 };
        const samePlan = task.planId ? (completedByPlan.get(task.planId)?.get(userId) ?? 0) : 0;
        // 负载分越低越好；同方案经验与紧急度匹配加分，让排序有可解释的理由。
        const score = -(load.weightScore ?? load.open) + samePlan * 4 + (urgencyLevel === "high" ? 1 : 0);
        const reasons = [
          `当前 ${load.actionable ?? load.open} 项可做、压力分 ${load.weightScore ?? load.open}`,
        ];
        if (samePlan > 0) reasons.push(`同方案下已完成 ${samePlan} 项`);
        if (urgencyLevel === "high") reasons.push("这条任务时间紧，优先安排");
        return { userId, displayName: member.user.displayName, score, reasons };
      })
      .sort((a, b) => b.score - a.score || a.displayName.localeCompare(b.displayName))
      .slice(0, 3);
    return {
      taskId: task.id,
      title: task.title,
      why: candidateReason(task, now),
      suggestions: scored,
    };
  });
}
