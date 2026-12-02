import { WsServerEventSchema, type TeamSignal } from "@heming/shared";
import type { IslandActivity } from "../island/types.js";
import { toIslandActivity } from "./teamIslandAdapter.js";
import { useNotificationStore, type PushInput } from "../../store/notifications.js";

/**
 * 团队 WS 信号 → 通知中心 / 灵动岛 / 静默刷新（文档02 §三.3、§5.1）。
 *
 * 服务端只发有界的 `team_signal`（标题/摘要 ≤60 字，dedupeKey 稳定）；这里负责：
 * - p0_interrupt / p1_aggregate：进通知中心（去重键就是 dedupeKey），并可交灵动岛；
 * - p2_silent：不进通知中心、不触达灵动岛，只通知已打开的团队页面静默刷新快照
 *   （替代盲目的 45s 轮询，见 TeamWorkspace / TeamTaskBoard 的订阅）；
 * - 统一转换成 TeamIslandSignal 交给 `lib/island/adapters.ts` 做未来桥接。
 *
 * 本模块只处理**业务事件**，不建连接：`useAppPresence` 的全局 WS 连接是唯一入口，
 * 聊天页自己的连接收到同一事件时走 `store.onWsEvent` 的 default 分支忽略，不会重复提醒。
 */

export type TeamSignalTier = TeamSignal["tier"];
export type TeamSignalKind = TeamSignal["kind"];

/** 文档02 §三.3 的 TeamIslandSignal（含 actorName 与岛内主按钮语义）。 */
export interface TeamIslandSignal {
  dedupeKey: string;
  tier: TeamSignalTier;
  kind: TeamSignalKind;
  teamId: string;
  teamName: string;
  taskId?: string;
  actorName?: string;
  title: string;
  summary: string;
  primaryAction?: {
    type: "start_agent_task" | "open_task" | "open_review" | "open_join_requests";
    label: string;
  };
  occurredAt: string;
}

/** 注入点便于单测：不传就用真实通知 store / 无岛桥。 */
export interface TeamSignalClientDeps {
  push?: (input: PushInput) => string | null;
  publishIsland?: (activity: IslandActivity) => void;
}

const ACTION_BY_KIND: Record<TeamSignalKind, TeamIslandSignal["primaryAction"]> = {
  task_assigned: { type: "open_task", label: "查看任务" },
  task_assigned_urgent: { type: "open_task", label: "立即查看" },
  task_nudged: { type: "open_task", label: "去交付" },
  task_rejected: { type: "open_task", label: "看打回原因" },
  blocker_cleared: { type: "open_task", label: "继续推进" },
  task_commented: { type: "open_task", label: "看讨论" },
  review_pending_digest: { type: "open_review", label: "去验收" },
  join_requested: { type: "open_join_requests", label: "处理申请" },
  join_reviewed: { type: "open_join_requests", label: "看结果" },
};

/** WS 事件 → 标准团队信号；非 team_signal/畸形载荷返回 null。 */
export function normalizeTeamSignal(event: unknown): TeamSignal | null {
  const parsed = WsServerEventSchema.safeParse(event);
  if (!parsed.success || parsed.data.type !== "team_signal") return null;
  return parsed.data.signal;
}

/** 服务端信号 → 灵动岛契约（岛内动作按 kind 生成，不依赖服务端多带字段）。 */
export function toTeamIslandSignal(signal: TeamSignal): TeamIslandSignal {
  return {
    dedupeKey: signal.dedupeKey,
    tier: signal.tier,
    kind: signal.kind,
    teamId: signal.teamId,
    teamName: signal.teamName,
    ...(signal.taskId ? { taskId: signal.taskId } : {}),
    ...(signal.actorName ? { actorName: signal.actorName } : {}),
    title: signal.title,
    summary: signal.summary,
    primaryAction: ACTION_BY_KIND[signal.kind as TeamSignalKind] ?? { type: "open_task", label: "查看" },
    occurredAt: signal.occurredAt,
  };
}

/** 已打开页面订阅的信号流（p2 静默刷新也走这里；不影响通知中心）。 */
const listeners = new Set<(signal: TeamSignal) => void>();

export function subscribeTeamSignals(listener: (signal: TeamSignal) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/**
 * WS 重连同步补偿（文档02 §5.1）：全局在场 WS 断线重连后，断线期间漏掉的
 * team_signal 不会补发，已打开的团队页需要主动补一次快照。
 *
 * 这里只做「订阅 + 广播」，不建连接（连接仍由 `lib/appPresence.ts` 独有）。
 * 触发源有两个：
 * 1. `handleTeamSignal` 观察到长时间静默后再次收到信号（典型重连后首批帧）；
 * 2. 浏览器 `online` 事件（网络恢复，WS 随即重连）。
 */
const reconnectListeners = new Set<() => void>();

export function subscribeTeamWsReconnect(listener: () => void): () => void {
  reconnectListeners.add(listener);
  return () => reconnectListeners.delete(listener);
}

export function notifyTeamWsReconnect(): void {
  for (const listener of [...reconnectListeners]) {
    try {
      listener();
    } catch {
      /* 单个页面监听器出错不影响其它页面 */
    }
  }
}

/** 距上次信号超过 30s 再收到信号，视作一次重连后的首批事件。 */
const RECONNECT_SIGNAL_GAP_MS = 30_000;
let lastSignalAt = 0;

if (typeof window !== "undefined") {
  window.addEventListener("online", notifyTeamWsReconnect);
}

/**
 * 处理一条 WS 事件。返回标准岛信号表示「这是有效的团队信号」；null 表示忽略。
 *
 * 通知去重由 store.push(key=dedupeKey) 完成；灵动岛只在新增通知时发布，
 * 重复帧/重连补投不会二次弹岛。
 */
export function handleTeamSignal(event: unknown, deps: TeamSignalClientDeps = {}): TeamIslandSignal | null {
  const signal = normalizeTeamSignal(event);
  if (!signal) return null;
  const island = toTeamIslandSignal(signal);

  // 所有层级都投递给已打开页面：p2 靠它替代轮询，p0/p1 也顺带刷新快照。
  for (const listener of [...listeners]) {
    try {
      listener(signal);
    } catch {
      /* 单个页面监听器出错不影响通知与灵动岛 */
    }
  }

  // 长时间静默后重新收到信号 = WS 可能刚重连完；补一次快照校准，盖住断线期漏掉的事件。
  // 放在信号监听器之后：监听器已记下刷新时间，页面侧的节流会把这次重复校准吞掉。
  const now = Date.now();
  if (lastSignalAt > 0 && now - lastSignalAt > RECONNECT_SIGNAL_GAP_MS) notifyTeamWsReconnect();
  lastSignalAt = now;

  if (signal.tier === "p2_silent") return island;

  const push = deps.push ?? ((input: PushInput) => useNotificationStore.getState().push(input));
  const id = push({
    kind: "team",
    key: signal.dedupeKey,
    title: signal.title,
    body: signal.summary || signal.title,
    teamId: signal.teamId,
    ...(signal.taskId ? { taskId: signal.taskId } : {}),
    now: Date.parse(signal.occurredAt) || Date.now(),
  });
  if (id && deps.publishIsland) deps.publishIsland(toIslandActivity(island));
  return island;
}
