/**
 * 灵动岛仲裁调度器（纯函数，零 React / 零 store 依赖）。
 *
 * 文档 §4.3：五档优先级仲裁与抢占队列。所有「谁占主槽、要不要展开」的判断都收在这里，
 * 这样同一套规则既能在 Web 应用内岛生效，也能原样喂给 P2 的 Electron 悬浮窗，
 * 避免两端各写一份比较逻辑后行为漂移。
 */
import type {
  IslandActivity,
  IslandPresentation,
  IslandSnapshot,
} from "./types.js";

/** 同源事件合并窗口：3s 内同 id 更新为「原地刷新」，不重播出入场动画（§8.1）。 */
export const ISLAND_COALESCE_MS = 3000;

/** 同时跟踪的活动上限：超出后按「优先级低 + 更旧」淘汰，防止长会话堆积。 */
export const ISLAND_MAX_ACTIVITIES = 32;

export interface IslandLayoutInput {
  activities: readonly IslandActivity[];
  now: number;
  expanded: boolean;
  minimized: boolean;
  /** 视口 < 560px（或桌面窗不可用宽度）时降级 Minimal（§3.1）。 */
  viewportNarrow: boolean;
  dndMode: boolean;
}

export interface IslandLayout {
  presentation: IslandPresentation;
  primary: IslandActivity | null;
  secondary: IslandActivity | null;
  queuedCount: number;
  activeCount: number;
}

/** 活动是否仍在有效期内：常驻活动只有被显式 dismiss 才消失。 */
export function isActivityActive(activity: IslandActivity, now: number): boolean {
  if (activity.ttlMs === null) return true;
  return now < activity.createdAt + activity.ttlMs;
}

/**
 * 排序：优先级升序 → 同优先级内新的在前 → id 兜底保证稳定。
 *
 * 同优先级内「新的在前」是产品判断：连续 5 次 `file_read` 时，用户想看到的是
 * 正在跑的那一个，而不是队列里最早那一个。
 */
export function sortActivities(
  activities: readonly IslandActivity[],
  now: number,
): IslandActivity[] {
  return activities
    .filter((activity) => isActivityActive(activity, now))
    .slice()
    .sort((a, b) => {
      if (a.priority !== b.priority) return a.priority - b.priority;
      if (a.createdAt !== b.createdAt) return b.createdAt - a.createdAt;
      return a.id.localeCompare(b.id);
    });
}

/** 计算当前主槽/副槽/四态。勿扰模式下只保留 P0（§8.1 第 4 条）。 */
export function layoutIsland(input: IslandLayoutInput): IslandLayout {
  const active = sortActivities(input.activities, input.now).filter(
    (activity) => !input.dndMode || activity.priority === 0,
  );

  const primary = active[0] ?? null;
  // 副槽只在「P0 抢占」时出现：原主槽（流式/团队活动）降级成右侧 Minimal 短胶囊。
  const secondary = primary !== null && primary.priority === 0 ? (active[1] ?? null) : null;
  const visible = primary === null ? 0 : secondary === null ? 1 : 2;

  let presentation: IslandPresentation;
  if (primary === null) {
    presentation = "dormant";
  } else if (input.expanded) {
    // 展开是用户主动行为，优先于「窄屏沉降」：窄屏的静息形态是 Minimal，
    // 但点开后仍应能读完整卡片（宽度由 CSS 的 min(400px, 100vw - 24px) 兜底）。
    presentation = "expanded";
  } else if (input.minimized || input.viewportNarrow) {
    presentation = "minimal";
  } else {
    presentation = "compact";
  }

  return {
    presentation,
    primary,
    secondary,
    queuedCount: Math.max(0, active.length - visible),
    activeCount: active.length,
  };
}

export interface MergeResult {
  activities: IslandActivity[];
  /** insert = 需要一次入场动画；update = 同源刷新，原地改文本。 */
  mutation: "insert" | "update";
}

/** 同 id 合并：保留首次出现的 `createdAt`，让「原地刷新」不会重播入场动画。 */
export function mergeActivity(
  activities: readonly IslandActivity[],
  next: IslandActivity,
): MergeResult {
  const index = activities.findIndex((activity) => activity.id === next.id);
  if (index < 0) {
    const trimmed = trimActivities([...activities, next]);
    return { activities: trimmed, mutation: "insert" };
  }
  const current = activities[index];
  const merged: IslandActivity = { ...next, createdAt: current?.createdAt ?? next.createdAt };
  const copy = activities.slice();
  copy[index] = merged;
  return { activities: copy, mutation: "update" };
}

/**
 * 超限淘汰：先丢过期项，再丢「优先级最低且最旧」的，P0 永不淘汰。
 *
 * 为什么不在调度时丢弃而是写入时淘汰：活动数组就是事实账本，
 * 渲染层拿到的 queuedCount 要能解释「为什么有 9 个活动只显示 3 个」。
 */
export function trimActivities(activities: IslandActivity[]): IslandActivity[] {
  if (activities.length <= ISLAND_MAX_ACTIVITIES) return activities;
  const byEvictionOrder = activities
    .filter((activity) => activity.priority > 0)
    .sort((a, b) => {
      if (a.priority !== b.priority) return b.priority - a.priority;
      return a.createdAt - b.createdAt;
    });
  const drop = new Set<IslandActivity>();
  for (const activity of byEvictionOrder) {
    if (activities.length - drop.size <= ISLAND_MAX_ACTIVITIES) break;
    drop.add(activity);
  }
  return activities.filter((activity) => !drop.has(activity));
}

/** 移除过期活动（store 的定时器调用；纯函数，返回原引用表示无变化）。 */
export function pruneExpired(
  activities: readonly IslandActivity[],
  now: number,
): readonly IslandActivity[] {
  const alive = activities.filter((activity) => isActivityActive(activity, now));
  return alive.length === activities.length ? activities : alive;
}

export interface AutoExpandContext {
  page: string;
  activeConversationId: string | null;
  mainModalBlocking: boolean;
  dndMode: boolean;
}

/**
 * 是否允许「自动展开」——克制清单（§8.1）的集中实现：
 * - 勿扰、主窗已有模态弹窗 → 绝不自动展开（避免双重视觉轰炸）；
 * - 只有 P0 HITL 值得自动展开；
 * - 用户正停在同一个会话里看流式输出 → 保持平静 Compact，不抢视线。
 */
export function shouldAutoExpand(
  activity: IslandActivity | null,
  context: AutoExpandContext,
): boolean {
  if (activity === null || activity.kind !== "hitl") return false;
  if (context.dndMode || context.mainModalBlocking) return false;
  const onSameConversation =
    context.page === "chat" && context.activeConversationId === activity.conversationId;
  return !onSameConversation;
}

/** 主槽活动 id 变化才算「换人」；用于决定副槽/文案是否要重播动效。 */
export function samePrimary(a: IslandActivity | null, b: IslandActivity | null): boolean {
  return a?.id === b?.id;
}
