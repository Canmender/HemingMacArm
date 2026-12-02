/**
 * 桌面悬浮岛（形态 B）的 web 侧桥。
 *
 * 职责边界（文档 03 §7.3）：
 * - 形态 A 在应用内 TopBar 里渲染，真源是 `store/island.ts`；
 * - 形态 B 是独立的 Electron 透明窗，由主进程 `island-bridge.js` 掌管显示/穿透/定位。
 *   两边**共用同一份快照**：这里把 store 快照压成跨进程白名单形状，经
 *   `window.__heming_island.pushSnapshot` 推给主进程；岛窗里的动作再经
 *   `island:remote-action` 回到这里，直接喂给 `handleRemoteAction`。
 *
 * 为什么在 web 侧转换而不是主进程转：只有 web 侧知道「待审批 2 项」「本轮撤回 3 个文件」
 * 这类文案口径（`describeIslandActivity`），主进程只做脱敏与白名单，避免两处各写一版。
 */
import { formatTokens } from "../agentContext/contextMeter.js";
import { useChatStore } from "../../store/chat.js";
import { useIslandStore } from "../../store/island.js";
import { useLlmStore } from "../../store/llm.js";
import { useUiStore } from "../../store/ui.js";
import {
  describeIslandActivity,
  formatIslandElapsed,
  islandActivityTone,
  islandKindLabel,
} from "./labels.js";
import type { IslandTone } from "./labels.js";
import type {
  DesktopIslandMode,
  IslandActivity,
  IslandConflictSignal,
  IslandDeliverySignal,
  IslandFriendSignal,
  IslandRemoteAction,
  IslandSnapshot,
  IslandV2PulseKind,
} from "./types.js";

export type IslandDesktopTone = IslandTone;
export type IslandDesktopKind = IslandActivity["kind"] | IslandV2PulseKind;

/** 主进程 `sanitizeActivity` 认识的活动形状（字段名对齐 island-window.js）。 */
export interface IslandDesktopActivity {
  id: string;
  kind: IslandDesktopKind;
  tone: IslandDesktopTone;
  label: string;
  trailing: string;
  title: string;
  meta: string[];
  note: string;
  conversationId?: string;
  team?: { taskId?: string };
  conflict?: IslandConflictSignal;
  delivery?: IslandDeliverySignal;
  friend?: IslandFriendSignal;
  hitl?: {
    requestId: string;
    calls: Array<{ callId: string; name: string; risk: "read" | "write" | "danger"; summary: string }>;
    diff?: { path: string; lines: Array<{ sign: "+" | "-" | " "; text: string }> };
  };
  undo?: { paths: string[] };
  model?: {
    agentId?: string;
    boundId?: string;
    choices: Array<{ id: string; label: string; hint: string }>;
  };
}

/** 跨进程快照：字段与 island-window.js 的 `sanitizeIslandSnapshot` 一一对应。 */
export interface IslandDesktopSnapshot {
  presentation: IslandSnapshot["presentation"];
  theme: IslandSnapshot["theme"];
  animationsPaused: boolean;
  mainModalBlocking: boolean;
  queuedCount: number;
  primary: IslandDesktopActivity | null;
  secondary: IslandDesktopActivity | null;
}

/** 主进程保管的偏好子集（桌面模式决定「主窗失焦才接管」还是「常驻」）。 */
export interface IslandDesktopPreferences {
  desktopMode: DesktopIslandMode;
  contentProtection?: boolean;
}

export interface IslandDesktopBridgeLike {
  pushSnapshot: (snapshot: unknown) => void;
  onRemoteAction: (callback: (action: unknown) => void) => () => void;
  setPreferences: (preferences: unknown) => void;
  getPreferences: () => Promise<unknown>;
}

const RISK_LABEL: Record<"read" | "write" | "danger", string> = {
  read: "读取",
  write: "写入",
  danger: "危险",
};

const TEAM_EVENT_LABEL: Record<"assigned" | "review_pending" | "rejected" | "overdue_urgent", string> = {
  assigned: "团队新任务",
  review_pending: "待你验收",
  rejected: "任务被打回",
  overdue_urgent: "紧急任务逾期",
};

const MODEL_REASON_LABEL: Record<"rate_limit" | "quota_exhausted" | "route_failed", string> = {
  rate_limit: "模型限流",
  quota_exhausted: "额度用尽",
  route_failed: "路由失败",
};

/** 只取文件名：桌面胶囊/卡片只有 460px，绝对路径塞不下也没有信息量。 */
function baseName(path: string): string {
  const parts = path.split(/[\\/]/);
  return parts[parts.length - 1] || path;
}

/** 当前会话绑定的智能体（快捷切模型时写 bindings 的目标）。 */
function activeAgentId(): string | undefined {
  const conversationId = useUiStore.getState().activeConversationId;
  if (!conversationId) return undefined;
  const conversation = useChatStore.getState().conversations.find((item) => item.id === conversationId);
  return conversation?.agent.id;
}

/** 快捷切模型的白名单数据：最多 5 个候选，与 ModelSwitcher 对齐。 */
function modelWire(agentIdHint?: string): IslandDesktopActivity["model"] {
  const { profiles, bindings } = useLlmStore.getState();
  const agentId = agentIdHint || activeAgentId();
  const choices = profiles.slice(0, 5).map((profile) => ({
    id: profile.id,
    label: profile.label,
    hint: profile.model,
  }));
  if (choices.length === 0) return undefined;
  return {
    agentId,
    boundId: agentId ? bindings[agentId] : undefined,
    choices,
  };
}

function hitlWire(activity: Extract<IslandActivity, { kind: "hitl" }>): IslandDesktopActivity["hitl"] {
  const calls = activity.calls.slice(0, 8).map((call) => ({
    callId: call.id,
    name: call.displayName || call.name,
    risk: call.risk,
    summary: call.summary,
  }));
  let diff: { path: string; lines: Array<{ sign: "+" | "-" | " "; text: string }> } | undefined;
  for (const call of activity.calls) {
    const preview = activity.previews[call.id];
    if (preview && preview.lines.length > 0) {
      diff = {
        path: preview.path ?? call.displayName,
        lines: preview.lines.slice(0, 8).map((line) => ({
          sign: line.kind === "add" ? "+" : line.kind === "del" ? "-" : " ",
          text: line.text,
        })),
      };
      break;
    }
  }
  return { requestId: activity.requestId, calls, diff };
}

/** Expanded 卡的正文标题/要点/脚注：桌面临窗不渲染 React，只能拿预格式化的短文本。 */
function detail(activity: IslandActivity, now: number): { title: string; meta: string[]; note: string } {
  switch (activity.kind) {
    case "hitl": {
      return {
        title: `${activity.conversationLabel} · ${activity.agentName}`,
        meta: activity.calls
          .slice(0, 3)
          .map((call) => `${call.displayName || call.name} · ${RISK_LABEL[call.risk]}`),
        note: "默认全部拒绝；逐项勾选后才允许。",
      };
    }
    case "team":
      return {
        title: activity.title,
        meta: [TEAM_EVENT_LABEL[activity.eventType], activity.actorName ?? activity.summary]
          .filter(Boolean)
          .map(String),
        note: "6 秒内未展开会收进通知中心。",
      };
    case "model-alert":
      return {
        title: MODEL_REASON_LABEL[activity.reason],
        meta: [activity.currentModelLabel],
        note: activity.message,
      };
    case "turn-progress": {
      const parts = [`第 ${activity.round} 轮`];
      if (activity.phase === "tool" && activity.toolName) parts.push(`正在执行 ${activity.toolName}`);
      parts.push(`已用时 ${formatIslandElapsed(now - activity.startedAt)}`);
      const meta = [parts.join(" · ")];
      if (activity.subagentRunningCount > 0) {
        meta.push(`${activity.subagentRunningCount} 个子代理在跑`);
      } else if (activity.subagentQueuedCount > 0) {
        meta.push(`${activity.subagentQueuedCount} 个子代理排队`);
      }
      return { title: activity.conversationLabel, meta, note: "岛外点击或按 Esc 可先收起，任务继续。" };
    }
    case "turn-undo":
      return {
        title: `本轮修改了 ${activity.paths.length} 个文件`,
        meta: activity.paths.slice(0, 3).map(baseName),
        note: "备份只能撤回一次；也可以回到会话逐项预览。",
      };
    case "context-warn":
      return {
        title: `上下文已达 ${Math.round(Math.min(1, Math.max(0, activity.ratio)) * 100)}%`,
        meta: [`${formatTokens(activity.used)} / ${formatTokens(activity.budget)}`],
        note: activity.level === "full" ? "建议立即压缩后继续。" : "建议压缩上下文，给新一轮留出空间。",
      };
    case "job-ready":
      if (activity.screenCapture) {
        const sc = activity.screenCapture;
        const meta: string[] = [];
        if (sc.scheduleTitle) {
          const when = [sc.scheduleDate, sc.scheduleTime].filter(Boolean).join(" ");
          meta.push(`📅 已填入日程：${when ? `${when} · ` : ""}${sc.scheduleTitle}`);
        }
        if (sc.cardTitle) {
          meta.push(`📋 已创建卡片：${sc.cardCode ? `${sc.cardCode} ` : ""}${sc.cardTitle}`);
        }
        if (sc.ocrPreview) {
          meta.push(`🔍 屏幕内容：${sc.ocrPreview}`);
        }
        if (meta.length === 0) {
          meta.push("未检测到需要新建的卡片或日程。");
        }
        return {
          title: sc.summary || activity.conversationLabel,
          meta,
          note: sc.status === "error" ? "可检查 API 模型配置后重试。" : "点击「打开主工作台」查看详情，或点「知道了」收起。",
        };
      }
      return {
        title: `${activity.readyCount} 条结论待投递`,
        meta: [activity.conversationLabel],
        note: "回到会话即可让和鸣把结论并入上下文。",
      };
  }
}

/** 单个活动 → 跨进程白名单形状。 */
export function toIslandDesktopActivity(activity: IslandActivity, now: number): IslandDesktopActivity {
  const text = describeIslandActivity(activity, now);
  const extra = detail(activity, now);
  const wire: IslandDesktopActivity = {
    id: activity.id,
    kind: activity.kind === "team" && activity.v2Kind ? activity.v2Kind : activity.kind,
    tone: islandActivityTone(activity),
    label: text.label,
    trailing: text.trailing ?? "",
    title: extra.title,
    meta: extra.meta,
    note: extra.note,
  };
  switch (activity.kind) {
    case "hitl":
      wire.conversationId = activity.conversationId;
      wire.hitl = hitlWire(activity);
      break;
    case "team":
      wire.team = { taskId: activity.taskId };
      if (activity.conflict) wire.conflict = activity.conflict;
      if (activity.delivery) wire.delivery = activity.delivery;
      if (activity.friend) wire.friend = activity.friend;
      break;
    case "model-alert":
      wire.model = modelWire(activity.agentId);
      break;
    case "turn-progress":
    case "context-warn":
    case "job-ready":
      wire.conversationId = activity.conversationId;
      break;
    case "turn-undo":
      wire.conversationId = activity.conversationId;
      wire.undo = { paths: [...activity.paths] };
      break;
  }
  // 悬浮窗的 kind 标签与 Expanded 卡保持一致，避免桌面窗再维护一份口径。
  if (wire.kind === "team" && wire.team?.taskId) {
    wire.note = `${islandKindLabel(activity)} · ${wire.note}`;
  }
  return wire;
}

/** store 快照 → 跨进程快照。 */
export function toIslandDesktopSnapshot(state: {
  snapshot: IslandSnapshot;
  now: number;
}): IslandDesktopSnapshot {
  const { snapshot, now } = state;
  return {
    presentation: snapshot.presentation,
    theme: snapshot.theme,
    animationsPaused: snapshot.animationsPaused,
    mainModalBlocking: snapshot.mainModalBlocking,
    queuedCount: snapshot.queuedCount,
    primary: snapshot.primary ? toIslandDesktopActivity(snapshot.primary, now) : null,
    secondary: snapshot.secondary ? toIslandDesktopActivity(snapshot.secondary, now) : null,
  };
}

function desktopBridge(): IslandDesktopBridgeLike | null {
  if (typeof window === "undefined") return null;
  const bridge = (window as Window & { __heming_island?: IslandDesktopBridgeLike }).__heming_island;
  return bridge ?? null;
}

/**
 * 安装 web ↔ 主进程的双向桥（仅桌面端存在 `__heming_island` 时生效）。
 *
 * 返回幂等卸载函数；浏览器里什么都不做，形态 A 完全不受影响。
 */
export function installIslandDesktopBridge(): () => void {
  const bridge = desktopBridge();
  if (!bridge) return () => {};

  let lastSnapshotJson = "";
  const pushSnapshot = () => {
    const state = useIslandStore.getState();
    const payload = toIslandDesktopSnapshot({ snapshot: state.snapshot, now: state.now });
    const json = JSON.stringify(payload);
    if (json === lastSnapshotJson) return;
    lastSnapshotJson = json;
    try {
      bridge.pushSnapshot(payload);
    } catch {
      // IPC 断裂（主进程重启/退出）不应影响应用内形态 A。
    }
  };

  pushSnapshot();
  const unsubStore = useIslandStore.subscribe(pushSnapshot);
  // 模型候选/绑定变化不在 island store 里，单独订阅一次。
  const unsubLlm = useLlmStore.subscribe(pushSnapshot);

  const unsubRemote = bridge.onRemoteAction((action) => {
    if (!action || typeof action !== "object") return;
    useIslandStore.getState().handleRemoteAction(action as IslandRemoteAction);
  });

  const pushPreferences = () => {
    const preferences = useIslandStore.getState().preferences;
    try {
      bridge.setPreferences({ desktopMode: preferences.desktopMode });
    } catch {
      // 同上：桥不可用时静默降级
    }
  };
  pushPreferences();
  const unsubPreferences = useIslandStore.subscribe((state, previous) => {
    if (state.preferences !== previous.preferences) pushPreferences();
  });

  return () => {
    unsubStore();
    unsubLlm();
    unsubRemote();
    unsubPreferences();
  };
}
