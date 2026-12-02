/**
 * 灵动岛（Dynamic Island）跨组件契约。
 *
 * 设计依据：`docs/v2-minimal-refactor/02-island-and-desktop-tray.md` §7.2。
 *
 * 这里只放「纯数据」：活动（activity）是事实快照，优先级决定谁占主槽；
 * 调度与呈现分别由 `scheduler.ts`（纯函数）与 `store/island.ts`（状态）负责。
 * 组件不得自己比较优先级，否则两个数据源同时到达时会出现「谁先说谁占槽」的竞态。
 */
import type { HitlCall } from "../hitl/types.js";
import type { ChangePreview } from "../hitl/preview.js";

/** 四态。`dormant` 无活动常驻，`minimal` 是副槽/窄屏降级形态。 */
export type IslandPresentation = "dormant" | "minimal" | "compact" | "expanded";

/**
 * 五档优先级。数字越小越优先：
 * 0 = HITL 审批（永不自动超时）；1 = 团队高优 / 模型额度；2 = 轮次与子代理脉搏；
 * 3 = 可撤回 / 上下文预警 / 后台结论；4 = 静态小结（仅点击查看）。
 */
export type IslandPriority = 0 | 1 | 2 | 3 | 4;

/** 桌面悬浮策略（P2 生效，Web 端只读展示）。 */
export type DesktopIslandMode = "auto-handoff" | "always-on" | "off";

/** 团队高优事件白名单（§4.4 场景四）。 */
export type IslandTeamEventType = "assigned" | "review_pending" | "rejected" | "overdue_urgent";

/** 2.0 协同脉搏：Web 侧仍归入 team 活动，桌面窗按这套细分类型渲染。 */
export type IslandV2PulseKind = "team-conflict" | "work-unlocked" | "work-submitted" | "friend-signal";

export interface IslandConflictSignal {
  filePath: string;
  nodeId?: string;
  actors: Array<{ displayName: string; branch?: string }>;
}

export interface IslandDeliverySignal {
  actorName: string;
  nodeCode: string;
  nodeId?: string;
  sourcePlatform?: string;
}

export interface IslandFriendSignal {
  kind: "request" | "accepted";
  fromDisplayName: string;
}

/** 模型额度/路由异常原因。 */
export type IslandModelAlertReason = "rate_limit" | "quota_exhausted" | "route_failed";

interface IslandActivityBase {
  /** 稳定 id：同源事件重复到达时按 id 合并，不重复出入场。 */
  id: string;
  priority: IslandPriority;
  createdAt: number;
  /** null = 常驻直到被明确 dismiss；数字 = 到达后多少毫秒自动过期。 */
  ttlMs: number | null;
}

/** 场景二：HITL 待审批。P0 抢占主槽，裁决前常驻。 */
export interface IslandHitlActivity extends IslandActivityBase {
  kind: "hitl";
  priority: 0;
  ttlMs: null;
  requestId: string;
  agentName: string;
  conversationId: string;
  conversationLabel: string;
  calls: HitlCall[];
  /** callId → 行级 diff 预览（不可预览时为 null）。懒计算，不在每次渲染里重建。 */
  previews: Record<string, ChangePreview | null>;
}

/** 场景四：团队高优动态。6s 未展开则沉降为徽标，不再打断。 */
export interface IslandTeamActivity extends IslandActivityBase {
  kind: "team";
  priority: 1;
  ttlMs: number;
  eventType: IslandTeamEventType;
  taskId: string;
  title: string;
  actorName?: string;
  summary?: string;
  /** 2.0 脉搏的桌面细分类型；没有时仍按普通 team 卡渲染。 */
  v2Kind?: IslandV2PulseKind;
  conflict?: IslandConflictSignal;
  delivery?: IslandDeliverySignal;
  friend?: IslandFriendSignal;
}

/** 场景五之一：模型额度/限流。常驻，直到用户切换模型或重试成功。 */
export interface IslandModelAlertActivity extends IslandActivityBase {
  kind: "model-alert";
  priority: 1;
  ttlMs: null;
  reason: IslandModelAlertReason;
  currentModelLabel: string;
  message: string;
  /** 出问题的智能体；岛内快捷切换模型时用它写 bindings（缺省回退到当前会话的智能体）。 */
  agentId?: string;
}

/** 场景一：轮次 / 工具执行 / 子代理事实播报。常驻，不自动展开。 */
export interface IslandTurnProgressActivity extends IslandActivityBase {
  kind: "turn-progress";
  priority: 2;
  ttlMs: null;
  conversationId: string;
  conversationLabel: string;
  round: number;
  phase: "round" | "tool";
  toolName: string | null;
  startedAt: number;
  subagentRunningCount: number;
  subagentQueuedCount: number;
}

/** 场景五之二：本轮改动可撤回。12s 后过期。 */
export interface IslandTurnUndoActivity extends IslandActivityBase {
  kind: "turn-undo";
  priority: 3;
  ttlMs: number;
  conversationId: string;
  paths: readonly string[];
}

/** 场景五之三：上下文预算预警。8s 后过期。 */
export interface IslandContextWarnActivity extends IslandActivityBase {
  kind: "context-warn";
  priority: 3;
  ttlMs: number;
  conversationId: string;
  level: "warn" | "full";
  used: number;
  budget: number;
  ratio: number;
}

export interface IslandScreenCaptureResult {
  status: "done" | "error";
  summary: string;
  cardCode?: string;
  cardTitle?: string;
  scheduleTitle?: string;
  scheduleDate?: string;
  scheduleTime?: string;
  ocrPreview?: string;
}

/** 场景三：后台长任务/子代理结论就绪（也承载桌面截屏识屏结果）。8-15s 后过期。 */
export interface IslandJobReadyActivity extends IslandActivityBase {
  kind: "job-ready";
  priority: 3;
  ttlMs: number;
  conversationId: string;
  conversationLabel: string;
  readyCount: number;
  screenCapture?: IslandScreenCaptureResult;
}

export type IslandActivity =
  | IslandHitlActivity
  | IslandTeamActivity
  | IslandModelAlertActivity
  | IslandTurnProgressActivity
  | IslandTurnUndoActivity
  | IslandContextWarnActivity
  | IslandJobReadyActivity;

/** 持久活动：没有 TTL，只能被裁决/停止/切走。 */
export function isPersistentActivity(activity: IslandActivity): boolean {
  return activity.ttlMs === null;
}

/** 用户偏好。持久化在 localStorage，随设置页写入。 */
export interface IslandPreferences {
  /** 应用内顶栏岛总开关。 */
  enabledInApp: boolean;
  desktopMode: DesktopIslandMode;
  motionStyle: "editorial" | "spring";
  autoExpandHitlOnDesktop: boolean;
  /** 勿扰：除 P0 外一律不自动展开、不弹卡片。 */
  dndMode: boolean;
}

export const ISLAND_PREFERENCES_KEY = "heming.island.preferences.v1";

export const DEFAULT_ISLAND_PREFERENCES: IslandPreferences = {
  enabledInApp: true,
  desktopMode: "auto-handoff",
  motionStyle: "editorial",
  autoExpandHitlOnDesktop: true,
  dndMode: false,
};

/** 交给渲染层的只读快照（应用内与桌面窗共用同一份结构）。 */
export interface IslandSnapshot {
  presentation: IslandPresentation;
  primary: IslandActivity | null;
  /** 副槽：P0 抢占时把原主槽活动降级到这里（右侧 Minimal 短胶囊）。 */
  secondary: IslandActivity | null;
  queuedCount: number;
  /** 主窗是否已有模态弹窗打开（决定是否允许自动展开）。 */
  mainModalBlocking: boolean;
  theme: "light" | "dark";
  animationsPaused: boolean;
}

/** 岛内可发起的远程动作（应用内直接执行；桌面窗经 preload 转 main 再回 Web）。 */
export type IslandRemoteAction =
  | { type: "hitl:decide"; requestId: string; verdicts: HitlVerdictLike[] }
  | { type: "nav:open-conversation"; conversationId: string }
  | { type: "nav:open-team"; taskId?: string }
  | { type: "turn:abort"; conversationId?: string }
  | { type: "turn:compact"; conversationId?: string }
  | { type: "turn:undo-all"; paths: readonly string[]; conversationId?: string }
  | { type: "turn:undo-one"; path: string; conversationId?: string }
  | { type: "model:switch"; profileId: string; agentId?: string }
  | { type: "island:dismiss"; activityId: string }
  | { type: "nav:open-blueprint"; nodeId?: string }
  | { type: "nav:open-board" }
  | { type: "nav:open-dialogue" }
  | { type: "blueprint:nudge"; nodeId: string }
  | { type: "blueprint:seal"; nodeId: string }
  | { type: "radar:split-worktree"; nodeId: string; filePath?: string; branch?: string }
  | { type: "quick-add-card"; title: string; summary?: string }
  | { type: "island:screen-capture" }
  | {
      type: "island:screen-capture-result";
      ocrText: string;
      imageDataUrl: string;
      capturedAt?: number;
      error?: string;
    };

/** 裁决载荷的结构同 `HitlVerdict`；单独声明避免 store 反向依赖 HITL 组件层。 */
export interface HitlVerdictLike {
  callId: string;
  decision: "allow" | "allow-session" | "deny";
  reason?: string;
  remember?: boolean;
}

/** 团队活动 id：同一任务同一事件重复到达只保留一条。 */
export function teamActivityId(taskId: string, eventType: IslandTeamEventType): string {
  return `team:${taskId}:${eventType}`;
}

export function hitlActivityId(requestId: string): string {
  return `hitl:${requestId}`;
}

export function turnProgressActivityId(conversationId: string): string {
  return `turn-progress:${conversationId}`;
}

export function turnUndoActivityId(conversationId: string): string {
  return `turn-undo:${conversationId}`;
}

export function contextWarnActivityId(conversationId: string): string {
  return `context-warn:${conversationId}`;
}

export function jobReadyActivityId(conversationId: string): string {
  return `job-ready:${conversationId}`;
}

export function modelAlertActivityId(reason: IslandModelAlertReason, agentId?: string): string {
  return `model-alert:${reason}:${agentId ?? "default"}`;
}
