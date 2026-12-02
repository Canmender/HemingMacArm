/**
 * 灵动岛数据适配器：把既有数据源（HITL / 轮次进度 / 子代理 / 主题 / 弹窗）翻译成活动。
 *
 * 设计原则：
 * 1. 只订阅、不改造数据源——`turnProgress` 仍是唯一轮次真源，岛只是它的一个视图；
 * 2. 所有克制规则（何时自动展开）在这里拿到 page/会话上下文后交给 store 判断；
 * 3. 幂等：同一事实重复到达只 upsert 同 id 活动，由 store 合并成原地刷新。
 */
import { hasOpenModal, subscribeModalState } from "../../components/useModalA11y.js";
import { useChatStore } from "../../store/chat.js";
import { useHitlStore } from "../../store/hitl.js";
import { useIslandStore } from "../../store/island.js";
import { useLlmStore } from "../../store/llm.js";
import { useUiStore } from "../../store/ui.js";
import { listTurnProgress, subscribeTurnProgress } from "../agentRuntime/turnProgress.js";
import { activeSubagentRuns, subscribeSubagentRuns } from "../agentRuntime/subagentRuns.js";
import {
  listSubagentJobs,
  queuedSubagentJobCount,
  subscribeSubagentJobs,
} from "../agentRuntime/subagentJobs.js";
import { buildChangePreview, type ChangePreview } from "../hitl/preview.js";
import { subscribeTeamSignals, toTeamIslandSignal } from "../team/teamSignals.js";
import { toIslandActivity } from "../team/teamIslandAdapter.js";
import { classifyModelAlertReason } from "./modelAlert.js";
import { installIslandDesktopBridge } from "./desktopBridge.js";
import {
  hitlActivityId,
  jobReadyActivityId,
  modelAlertActivityId,
  turnProgressActivityId,
} from "./types.js";

/**
 * 团队事件白名单（文档 §4.4 场景四）：只有「指派 / 待验收 / 被打回 / 逾期」够格进岛，
 * 讨论、阻塞解除、加入申请等属于通知中心的日常噪音，不占顶栏主槽。
 */
const ISLAND_TEAM_KINDS = new Set([
  "task_assigned",
  "task_assigned_urgent",
  "task_rejected",
  "task_nudged",
  "review_pending_digest",
]);

function conversationLabel(conversationId: string, fallback = "当前会话"): string {
  const conversations = useChatStore.getState().conversations;
  const conversation = conversations.find((item) => item.id === conversationId);
  const title = conversation?.title?.trim();
  if (title) return title;
  const agentName = conversation?.agent?.name?.trim();
  return agentName || fallback;
}

/** 当前绑定模型的展示名（模型中断卡用）；拿不到就退回「当前模型」，不编造模型名。 */
function modelLabelOf(agentId: string): string {
  try {
    const llm = useLlmStore.getState();
    const profileId = llm.bindings[agentId];
    if (!profileId) return "当前模型";
    const profile = llm.profiles.find((item) => item.id === profileId);
    return profile?.label ?? "当前模型";
  } catch {
    return "当前模型";
  }
}

function safePreview(toolName: string, argsJson: string): ChangePreview | null {
  try {
    return buildChangePreview(toolName, argsJson);
  } catch {
    // 预览只是锦上添花：参数是脏数据时宁可没有 diff，也不能让审批卡整体崩掉。
    return null;
  }
}

function currentTheme(): "light" | "dark" {
  try {
    return document.documentElement.dataset.theme === "dark" ? "dark" : "light";
  } catch {
    return "light";
  }
}

function mediaMatches(query: string): boolean {
  try {
    return typeof window.matchMedia === "function" && window.matchMedia(query).matches;
  } catch {
    return false;
  }
}

/**
 * 启动适配器。返回幂等的清理函数（React StrictMode 下会立即 start→cleanup→start）。
 */
export function startIslandAdapters(): () => void {
  const cleanups: Array<() => void> = [];
  const store = () => useIslandStore.getState();

  // ---- 环境事实：主题 / 窄屏 / 减弱动效 / 主窗模态 ----
  store().setEnvironment({
    theme: currentTheme(),
    viewportNarrow: mediaMatches("(max-width: 560px)"),
    animationsPaused: mediaMatches("(prefers-reduced-motion: reduce)"),
    mainModalBlocking: hasOpenModal(),
  });

  if (typeof MutationObserver !== "undefined") {
    const themeObserver = new MutationObserver(() => {
      store().setEnvironment({ theme: currentTheme() });
    });
    themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme"],
    });
    cleanups.push(() => themeObserver.disconnect());
  }

  const narrowQuery = "(max-width: 560px)";
  if (typeof window.matchMedia === "function") {
    const narrow = window.matchMedia(narrowQuery);
    const onNarrow = () => store().setEnvironment({ viewportNarrow: narrow.matches });
    narrow.addEventListener?.("change", onNarrow);
    cleanups.push(() => narrow.removeEventListener?.("change", onNarrow));

    const motion = window.matchMedia("(prefers-reduced-motion: reduce)");
    const onMotion = () => store().setEnvironment({ animationsPaused: motion.matches });
    motion.addEventListener?.("change", onMotion);
    cleanups.push(() => motion.removeEventListener?.("change", onMotion));
  }

  const unsubscribeModal = subscribeModalState(() => {
    store().setEnvironment({ mainModalBlocking: hasOpenModal() });
  });
  cleanups.push(unsubscribeModal);

  // ---- P0：HITL 待审批 ----
  let hitlSignature: string | null = null;
  const syncHitl = (): void => {
    const pending = useHitlStore.getState().pending;
    if (!pending) {
      hitlSignature = null;
      for (const activity of store().activities) {
        if (activity.kind === "hitl") store().dismissActivity(activity.id);
      }
      return;
    }
    const signature = `${pending.requestId}:${pending.calls.map((call) => call.id).join(",")}`;
    if (signature === hitlSignature) return;
    hitlSignature = signature;
    const previews: Record<string, ChangePreview | null> = {};
    for (const call of pending.calls) {
      previews[call.id] = safePreview(call.name, call.argsJson);
    }
    store().upsertActivity({
      kind: "hitl",
      id: hitlActivityId(pending.requestId),
      priority: 0,
      ttlMs: null,
      createdAt: Date.now(),
      requestId: pending.requestId,
      agentName: pending.agentName,
      conversationId: pending.conversationId,
      conversationLabel: conversationLabel(pending.conversationId, pending.agentName),
      calls: pending.calls,
      previews,
    });
    const ui = useUiStore.getState();
    store().autoExpandForHitl({ page: ui.page, activeConversationId: ui.activeConversationId });
  };
  cleanups.push(useHitlStore.subscribe(syncHitl));

  // ---- P2：主对话轮次 + 子代理事实播报 ----
  const syncTurnProgress = (): void => {
    const running = listTurnProgress().filter((progress) => !progress.done);
    const runningIds = new Set(running.map((progress) => progress.conversationId));
    const subagentRunning = activeSubagentRuns().filter((run) => run.status === "running").length;
    const subagentQueued = queuedSubagentJobCount();

    for (const progress of running) {
      const startedAt = progress.startedAt || progress.at || Date.now();
      store().upsertActivity({
        kind: "turn-progress",
        id: turnProgressActivityId(progress.conversationId),
        priority: 2,
        ttlMs: null,
        createdAt: startedAt,
        conversationId: progress.conversationId,
        conversationLabel: conversationLabel(progress.conversationId),
        round: Math.max(1, Math.floor(progress.round)),
        phase: progress.phase,
        toolName: progress.tool,
        startedAt,
        subagentRunningCount: Math.max(0, subagentRunning),
        subagentQueuedCount: Math.max(0, subagentQueued),
      });
    }
    // 收口/停止/清空后活动要跟着消失，不能让「正在执行」永久留在顶栏。
    for (const activity of store().activities) {
      if (activity.kind === "turn-progress" && !runningIds.has(activity.conversationId)) {
        store().dismissActivity(activity.id);
      }
    }
  };
  cleanups.push(subscribeTurnProgress(syncTurnProgress));
  cleanups.push(subscribeSubagentRuns(syncTurnProgress));
  cleanups.push(subscribeSubagentJobs(syncTurnProgress));

  // ---- P1：团队高优动态（白名单 + 6s 沉降由活动的 ttlMs 决定）----
  cleanups.push(
    subscribeTeamSignals((signal) => {
      if (signal.tier === "p2_silent") return;
      if (!ISLAND_TEAM_KINDS.has(signal.kind)) return;
      const mapped = toIslandActivity(toTeamIslandSignal(signal));
      if (mapped === null || mapped.kind !== "team") return;
      store().upsertActivity({
        ...mapped,
        // 契约 id：同一任务同一事件重复到达只保留一条（mapper 的 dedupeKey 可能带时间粒度）。
        id: `team:${mapped.taskId}:${mapped.eventType}`,
      });
    }),
  );

  // ---- P1：子代理结论就绪（未投递的 done job 按会话聚合）----
  const syncJobReady = (): void => {
    const byConversation = new Map<string, number>();
    for (const job of listSubagentJobs()) {
      if (job.status !== "done" || job.delivered) continue;
      byConversation.set(job.conversationId, (byConversation.get(job.conversationId) ?? 0) + 1);
    }
    for (const [conversationId, readyCount] of byConversation) {
      store().upsertActivity({
        kind: "job-ready",
        id: jobReadyActivityId(conversationId),
        priority: 3,
        ttlMs: 8000,
        createdAt: Date.now(),
        conversationId,
        conversationLabel: conversationLabel(conversationId),
        readyCount,
      });
    }
    for (const activity of store().activities) {
      if (activity.kind === "job-ready" && !byConversation.has(activity.conversationId)) {
        store().dismissActivity(activity.id);
      }
    }
  };
  cleanups.push(subscribeSubagentJobs(syncJobReady));

  // ---- P1：模型侧中断（限流 / 额度 / 路由）从流式错误里被动识别 ----
  // 为什么不在发送路径里上报：那条链在 ChatPageRuntime（热文件、并行改动多），
  // 而「错误原文」本来就已经落了 store.streaming ——岛只需要读这份事实，
  // 不新增任何写入点，也不和错误气泡抢真源。
  const syncModelAlerts = (): void => {
    const aliveAgents = new Set<string>();
    for (const stream of Object.values(useChatStore.getState().streaming)) {
      if (stream.status !== "error" || !stream.errorMessage) continue;
      const reason = classifyModelAlertReason(stream.errorMessage);
      if (reason === null) continue;
      const agentId = stream.agentId || "default";
      aliveAgents.add(agentId);
      store().upsertActivity({
        kind: "model-alert",
        id: modelAlertActivityId(reason, agentId === "default" ? undefined : agentId),
        priority: 1,
        ttlMs: null,
        createdAt: Date.now(),
        reason,
        currentModelLabel: modelLabelOf(agentId),
        message: stream.errorMessage.slice(0, 160),
        agentId: agentId === "default" ? undefined : agentId,
      });
    }
    // 重试成功 / 切了模型后错误行消失，岛上的提醒也必须跟着走。
    for (const activity of store().activities) {
      if (activity.kind !== "model-alert") continue;
      if (!aliveAgents.has(activity.agentId ?? "default")) {
        store().dismissActivity(activity.id);
      }
    }
  };

  // ---- 会话改名 / 标题加载后，岛上的「来自会话」要跟着更新 ----
  cleanups.push(
    useChatStore.subscribe(() => {
      syncModelAlerts();
      for (const activity of store().activities) {
        if (activity.kind !== "hitl" && activity.kind !== "turn-progress") continue;
        const next = conversationLabel(
          activity.conversationId,
          activity.kind === "hitl" ? activity.agentName : "当前会话",
        );
        if (next !== activity.conversationLabel) {
          store().upsertActivity({ ...activity, conversationLabel: next });
        }
      }
    }),
  );

  // ---- 跨页自动展开：P0 待审批时用户切走页面，岛应浮出来（克制规则仍由 store 判定）----
  cleanups.push(
    useUiStore.subscribe((state, previous) => {
      if (state.page === previous.page && state.activeConversationId === previous.activeConversationId) {
        return;
      }
      const current = store().snapshot.primary;
      if (current?.kind !== "hitl") return;
      store().autoExpandForHitl({
        page: state.page,
        activeConversationId: state.activeConversationId,
      });
    }),
  );

  // ---- TTL 过期与「已跑 N 秒」的时钟 ----
  // ---- 形态 B：桌面悬浮窗桥（浏览器里是 no-op，主进程不存在时静默）----
  cleanups.push(installIslandDesktopBridge());

  const timer = window.setInterval(() => store().tick(), 1000);
  cleanups.push(() => window.clearInterval(timer));

  syncHitl();
  syncTurnProgress();
  syncJobReady();
  syncModelAlerts();

  return () => {
    for (const cleanup of cleanups.splice(0)) cleanup();
  };
}
