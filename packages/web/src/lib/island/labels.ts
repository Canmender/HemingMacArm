/**
 * 岛的文案层（纯函数）。
 *
 * 为什么单独一层：Compact 文案、Expanded 标题、读屏播报三处的口径必须一致，
 * 散在三个组件里各写一遍迟早出现「胶囊说 3 项、卡片说 2 项」。
 */
import type { IslandActivity } from "./types.js";

export interface IslandActivityText {
  /** 主标签（Compact 左半、Expanded 标题）。 */
  label: string;
  /** 次级事实（轮次/耗时/数量），无则 null。 */
  trailing: string | null;
}

/** 胶囊里的短耗时：18s / 1m20s（不占宽度，与 Expanded 的「x 分 y 秒」分开）。 */
export function formatIslandElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  if (total < 60) return `${total}s`;
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return seconds === 0 ? `${minutes}m` : `${minutes}m${seconds}s`;
}

function percent(ratio: number): string {
  return `${Math.round(Math.max(0, Math.min(1, ratio)) * 100)}%`;
}

/** 指示器色调（应用内胶囊与桌面临窗共用同一套口径）。 */
export type IslandTone = "accent" | "danger" | "warn" | "ok";

/** 活动 → 指示器色调。P0 一律危险色，运行为朱砂，警告类转暖黄/绿。 */
export function islandActivityTone(activity: IslandActivity): IslandTone {
  switch (activity.kind) {
    case "hitl":
    case "model-alert":
      return "danger";
    case "team":
    case "context-warn":
      return "warn";
    case "job-ready":
      return "ok";
    case "turn-progress":
    case "turn-undo":
      return "accent";
  }
}

function teamLabel(activity: Extract<IslandActivity, { kind: "team" }>): string {
  switch (activity.eventType) {
    case "assigned":
      return `团队新任务 · ${activity.title}`;
    case "review_pending":
      return `待你验收 · ${activity.title}`;
    case "rejected":
      return `任务被打回 · ${activity.title}`;
    case "overdue_urgent":
      return `紧急任务逾期 · ${activity.title}`;
  }
}

function modelAlertLabel(activity: Extract<IslandActivity, { kind: "model-alert" }>): string {
  switch (activity.reason) {
    case "rate_limit":
      return `模型限流 · ${activity.currentModelLabel}`;
    case "quota_exhausted":
      return `额度用尽 · ${activity.currentModelLabel}`;
    case "route_failed":
      return `路由失败 · ${activity.currentModelLabel}`;
  }
}

/** Compact/Expanded 共用文案。`now` 只影响运行中活动的耗时。 */
export function describeIslandActivity(activity: IslandActivity, now: number): IslandActivityText {
  switch (activity.kind) {
    case "hitl":
      return {
        label: `待审批 · ${activity.calls.length} 项操作`,
        trailing: activity.agentName,
      };
    case "team":
      return { label: teamLabel(activity), trailing: activity.actorName ?? null };
    case "model-alert":
      return { label: modelAlertLabel(activity), trailing: null };
    case "turn-progress": {
      const tool = activity.phase === "tool" && activity.toolName ? activity.toolName : null;
      const label = tool ? `正在执行 ${tool}` : "正在想下一步";
      const parts = [`第 ${activity.round} 轮`];
      if (activity.subagentRunningCount > 0) {
        parts.push(`${activity.subagentRunningCount} 个子代理`);
      }
      parts.push(formatIslandElapsed(now - activity.startedAt));
      return { label, trailing: parts.join(" · ") };
    }
    case "turn-undo":
      return {
        label: `本轮改动可撤回 · ${activity.paths.length} 个文件`,
        trailing: `${Math.max(0, Math.ceil((activity.createdAt + activity.ttlMs - now) / 1000))}s`,
      };
    case "context-warn":
      return {
        label: `上下文已达 ${percent(activity.ratio)}`,
        trailing: activity.level === "full" ? "建议立即压缩" : "建议压缩",
      };
    case "job-ready":
      if (activity.screenCapture) {
        const sc = activity.screenCapture;
        if (sc.status === "error") {
          return { label: "截屏识屏失败", trailing: "请重试" };
        }
        const badge =
          sc.cardTitle && sc.scheduleTitle
            ? "已建卡 + 记日程"
            : sc.scheduleTitle
              ? "已记日程"
              : sc.cardTitle
                ? "已建卡片"
                : "无新增待办";
        return { label: "截屏识屏完成", trailing: badge };
      }
      return {
        label: "子代理结论已就绪",
        trailing: `${activity.readyCount} 条待投递`,
      };
  }
}

/** Expanded 卡片左上角的小标签（kind 的可读名）。 */
export function islandKindLabel(activity: IslandActivity): string {
  switch (activity.kind) {
    case "hitl":
      return "待审批";
    case "team":
      return "团队";
    case "model-alert":
      return "模型";
    case "turn-progress":
      return "执行中";
    case "turn-undo":
      return "可撤回";
    case "context-warn":
      return "上下文";
    case "job-ready":
      return "后台";
  }
}

/** 活动所属会话（有则「打开会话」可用）。 */
export function islandActivityConversationId(activity: IslandActivity): string | null {
  switch (activity.kind) {
    case "hitl":
    case "turn-progress":
    case "turn-undo":
    case "context-warn":
    case "job-ready":
      return activity.conversationId;
    case "team":
    case "model-alert":
      return null;
  }
}

/**
 * 读屏播报：只有 P0/P1 值得打断（§8.2），P2+ 返回 null 交给视觉层。
 * 播报只发生一次——调用方以活动 id 变化为触发条件，不要每次 tick 都播。
 */
export function islandAnnouncement(activity: IslandActivity | null): string | null {
  if (activity === null) return null;
  switch (activity.kind) {
    case "hitl":
      return `待审批：${activity.agentName} 在会话「${activity.conversationLabel}」请求 ${activity.calls.length} 项操作`;
    case "team":
      return `团队动态：${teamLabel(activity)}`;
    case "model-alert":
      return `模型提醒：${activity.message}`;
    default:
      return null;
  }
}
