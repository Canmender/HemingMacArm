/**
 * useExecutionRunner —— 会话「一轮执行」的无界面引擎。
 *
 * 从 ChatPageRuntime 中抽出的执行内核：接收用户输入（@ 提及/附件/续跑窗口）后，
 * 组装 TriggerDeps、驱动 agentStream 的流式回合，负责工具调用与回放、审批门、
 * 断流清扫、收尾与记忆写入、错误归类与提示。
 *
 * 约定：
 * - 不含 JSX，不查询 DOM；
 * - 不读写 ChatPageRuntime 内部闭包之外的可变全局；
 * - 组件自身状态/回调通过 {@link ExecutionHost} 注入，模块级单例（审批门、团队缓存）
 *   随引擎一起落在本模块，界面侧按需从这里取用；
 * - 对 UI 的唯一反馈是 `streaming` / `error` 与 `onSealed` 回调。
 */

import type { Dispatch, SetStateAction, RefObject } from "react";
import { useCallback, useEffect, useRef, useState } from "react";
import { SYSTEM_AGENT_ID, type Message, type MessagePayload, type TurnItem } from "@heming/shared";
import { useChatStore, transcriptOf, withTranscript, type MessageTranscript, type ToolTrace } from "../store/chat.js";
import { useIslandStore } from "../store/island.js";
import { useTaskStore } from "../lib/tasks/store.js";
import { resolveForkRun } from "../lib/tasks/forkTask.js";
import { useLlmStore } from "../store/llm.js";
import { useTokenUsageStore } from "../store/tokenUsage.js";
import { NO_E2E_MESSAGE, fetchMyTeamBriefs, fetchMyTeamTasks, fetchTeamKnowledge } from "../lib/api.js";
import { hasSubtle } from "../lib/e2eCrypto.js";
import { sealMessage, chunkAad, errorAad, type E2eDeps, type PlainEnvelope } from "../lib/e2eSession.js";
import { type ChatMessage, type RouteAttempt } from "../lib/llmClient.js";
import { streamChatRouted } from "../lib/llmRoute.js";
import { resolveCapability } from "../lib/modelCaps.js";
import { attachImageParts, isVisionImage, visionImageDataUrl, type HistoryRow, type VisionImageSlot } from "../lib/vision/history.js";
import { TOOL_SEARCH_THRESHOLD, runAgentMentions, withAsyncSummaryToHistory, type TriggerDeps } from "../lib/agentStream.js";
import { createAsyncCompaction, type AsyncCompaction, type CacheSafeSummaryInput } from "../lib/agentContext/asyncCompaction.js";
import { recordRollout, rolloutLog } from "../lib/rollout/index.js";
import { buildAgentContext } from "../lib/agentRuntime/context.js";
import { buildCacheSafeContext } from "../lib/agentRuntime/cacheSafeContext.js";
import { applyModelBudget, countFoldedMessages, foldNoticeText, recordContextFold, estimateRowsTokens, loadContextSettings, prepareHistory as prepareAgentHistory, recordContextSample, summaryCache } from "../lib/agentContext/index.js";
import { agentPrefsStore, memoryStore } from "../lib/memory/index.js";
import { recallRecorder } from "../lib/memory/runRecorder.js";
import { maybeRunReview } from "../lib/memory/reviewRunner.js";
import { skillPool } from "../lib/skills/index.js";
import { mergeLoadedSkills } from "../lib/skills/progressive.js";
import type { SkillDefinition } from "../lib/skills/types.js";
import { type WsHandle } from "../lib/ws.js";
import { createSwrSlot, readSwr, type SwrSlot } from "../lib/teamSwr.js";
import { fileRootsFor } from "../lib/fileEdit/roots.js";
import { getFileBridge, hasFileBridge } from "../lib/fileEdit/bridge.js";
import { createLocalRuleDiscovery, type LocalRuleDiscovery } from "../lib/agentRuntime/localRules.js";
import { createSessionLogAdapter, getSessionLogBridge, type SessionLogAdapter } from "../lib/agentRuntime/sessionLogBridge.js";
import { getShellBridge, hasJobRuntime } from "../lib/shell/bridge.js";
import { buildRuntimeSection, describePlatform, runtimeToolsFromSpecs } from "../lib/agentRuntime/runtimePrompt.js";
import { resolveBasePrompt } from "../lib/agentRuntime/defaultPrompt.js";
import { collectProjectRules, summarizeProjectRules, type ProjectRulesSummary } from "../lib/agentRuntime/projectRules.js";
import { describeAssignedTasks, describeClaimableTasks } from "../lib/team/assignedTasks.js";
import { summarizeMyTasks, type MyTaskBadge } from "../lib/team/myTaskBadge.js";
import { describeTeamBriefLines, describeTeamRuleIndex } from "../lib/team/teamBrief.js";
import { collectFileRefs, describeFileRefIssues, fileRefIssues, type FileRefIssues } from "../lib/fileEdit/fileRefs.js";
import { useVaultStore } from "../lib/vault/store.js";
import { type ChangeDiffState } from "../components/ChangeDiffDialog.js";
import { recordSessionChanges } from "../lib/fileEdit/sessionChanges.js";
import { beginRewindTurn, closeRewindTurn } from "../lib/fileEdit/rewindCheckpoints.js";
import { type ResumeReason } from "../components/ResumeBar.js";
import { clearTurnRunning, markTurnRunning } from "../lib/agentRuntime/resumePoint.js";
import { type WatchedJob } from "../lib/shell/jobWatch.js";
import { hasRunningPanelJobs } from "../lib/shell/jobPanel.js";
import { activeSubagentJobCount, SUBAGENT_MAX_ACTIVE } from "../lib/agentRuntime/subagentJobs.js";
import { clearLiveDraft } from "../lib/agentRuntime/liveDraft.js";
import { noteTurnFirstToken, recordTurnProgress, settleTurnProgress } from "../lib/agentRuntime/turnProgress.js";
import { loadPlanMode } from "../lib/agentRuntime/planMode.js";
import { SelfEditBudget, SelfEditStore } from "../lib/selfEdit/index.js";
import { createHitlGate, toHitlBatch } from "../lib/hitl/gate.js";
import { type ToolHookRunner } from "../lib/hitl/hookRunner.js";
import { sharedHitlPolicy } from "../lib/hitl/policy.js";
import { isDangerAuto } from "../lib/hitl/safetyScope.js";
import { useHitlStore } from "../store/hitl.js";
import { docFileBlock } from "../lib/docs/parse.js";
import { getTodos } from "../lib/todo/store.js";
import { type ContinueReason } from "../components/RoundLimitHint.js";
import { goalForPrompt } from "../lib/agentRuntime/goal.js";
import { notifyTurnEnd } from "../lib/agentRuntime/turnNotify.js";
import { recordToolFailure } from "../lib/agentRuntime/toolFailureStats.js";
import { finishGatePrompt, finishGateVerdict, unfinishedTodos } from "../lib/agentRuntime/finishGate.js";
import { HISTORY_MESSAGE_WINDOW, HISTORY_TOOLS_PER_TURN, historyToolArgs, historyToolText } from "../components/chat/ChatPrimitives.js";
import type { RoutedProfile } from "../lib/llmRoute.js";
import type { ToolBridge, ToolOrigin } from "../lib/agentStream.js";
import type { SteerQueue } from "../lib/agentRuntime/steer.js";
import type { RiskLevel } from "../lib/hitl/types.js";

// ---- 与引擎一同迁移的模块级单例（原 ChatPageRuntime 顶部声明）----

export const NO_E2E_NOTICE = NO_E2E_MESSAGE;

type TurnAttachment = NonNullable<MessagePayload["file"]>;

const hitlPolicy = sharedHitlPolicy;

const hitlGate = createHitlGate({
  policy: hitlPolicy,
  // d.242：「完全」档的全放行开关（每次裁决现读，不缓存——用户随时可能改回来）
  dangerAuto: isDangerAuto,
  ask: (batch) =>
    useHitlStore.getState().enqueue(
      { kind: "tool-call", payload: batch.calls, auto: batch.auto },
      {
        agentId: batch.agentId,
        conversationId: batch.conversationId,
        streamId: batch.streamId,
        agentName: batch.agentName,
      },
    ),
});

type TeamTasksPayload = Awaited<ReturnType<typeof fetchMyTeamTasks>>;

type TeamBriefsPayload = Awaited<ReturnType<typeof fetchMyTeamBriefs>>;

export const teamTasksSwr = createSwrSlot<TeamTasksPayload>();

export const teamBriefsSwr = createSwrSlot<TeamBriefsPayload>();

export const teamRuleIndexSwr = new Map<string, SwrSlot<{ id: string; title: string; version: number; teamName: string }[]>>();

/** 会话 store 的状态类型（store/chat.ts 内未导出，这里按 store 实例反推）。 */
type ChatState = ReturnType<typeof useChatStore.getState>;

/**
 * 执行引擎需要的宿主能力：全部由 ChatPageRuntime 以 ref/setter/回调的形式注入。
 * 字段均为「组件侧状态句柄」，引擎只调用、不持有。
 */
export interface ExecutionHost {
  /** 原 ChatPageRuntime.tsx:784 */
  setSendNotice: (text: string | null, kind?: "info" | "error", retry?: () => void) => void;
  /** 原 ChatPageRuntime.tsx:777 */
  setForkNotice: Dispatch<SetStateAction<string | null>>;
  /** 原 ChatPageRuntime.tsx:1339 */
  sessionLogsRef: RefObject<Map<string, SessionLogAdapter>>;
  /** 原 ChatPageRuntime.tsx:1340 */
  sessionLogSeqRef: RefObject<Map<string, number>>;
  /** 原 ChatPageRuntime.tsx:591 */
  convId: string;
  /** 原 ChatPageRuntime.tsx:2006 */
  resolveProfile: (agentId: string) => RoutedProfile | undefined;
  /** 原 ChatPageRuntime.tsx:635 */
  guestMode: boolean;
  /** 原 ChatPageRuntime.tsx:1479 */
  wsHandleRef: RefObject<WsHandle | null>;
  /** 原 ChatPageRuntime.tsx:1531 */
  streamMeta: RefObject<Record<string, { agentId: string; name: string; text: string; attachment?: TurnAttachment; }>>;
  /** 原 ChatPageRuntime.tsx:1782 */
  routeTraceRef: RefObject<Record<string, RouteAttempt[]>>;
  /** 原 ChatPageRuntime.tsx:626 */
  upsertStream: ChatState["upsertStream"];
  /** 原 ChatPageRuntime.tsx:1713 */
  resolveMembers: () => Promise<string[]>;
  /** 原 ChatPageRuntime.tsx:1584 */
  e2eDeps: () => E2eDeps;
  /** 原 ChatPageRuntime.tsx:1560 */
  rememberOutbound: (chainKid: string | undefined, n: number | undefined, plain: PlainEnvelope) => void;
  /** 原 ChatPageRuntime.tsx:1863 */
  immediateDeltas: boolean;
  /** 原 ChatPageRuntime.tsx:1867 */
  pendingDeltasRef: RefObject<Record<string, { agentId: string; conversationId: string; text: string; }>>;
  /** 原 ChatPageRuntime.tsx:1870 */
  deltaFrameRef: RefObject<number | null>;
  /** 原 ChatPageRuntime.tsx:1879 */
  flushLocalDeltas: () => void;
  /** 原 ChatPageRuntime.tsx:1467 */
  setResumeState: Dispatch<SetStateAction<{ reason: ResumeReason; streamId?: string; agentId: string; agentName: string; } | null>>;
  /** 原 ChatPageRuntime.tsx:697 */
  setRoundLimitStreamId: Dispatch<SetStateAction<string | null>>;
  /** 原 ChatPageRuntime.tsx:1423 */
  setTurnWrites: Dispatch<SetStateAction<string[]>>;
  /** 原 ChatPageRuntime.tsx:1453 */
  setChangeDiff: Dispatch<SetStateAction<ChangeDiffState | null>>;
  /** 原 ChatPageRuntime.tsx:1460 */
  setSessionChangesOpen: Dispatch<SetStateAction<boolean>>;
  /** 原 ChatPageRuntime.tsx:732 */
  setPlanReadyStreamId: Dispatch<SetStateAction<string | null>>;
  /** 原 ChatPageRuntime.tsx:1535 */
  streamTaskRef: RefObject<Record<string, string>>;
  /** 原 ChatPageRuntime.tsx:1827 */
  resetToolTrace: (streamId: string) => void;
  /** 原 ChatPageRuntime.tsx:2057 */
  toolBridgeRef: RefObject<Map<string, ToolBridge | null>>;
  /** 原 ChatPageRuntime.tsx:1789 */
  selfEditRef: RefObject<{ budget: SelfEditBudget; policy: SelfEditStore; } | null>;
  /** 原 ChatPageRuntime.tsx:628 */
  markStreamOwner: ChatState["markStreamOwner"];
  /** 原 ChatPageRuntime.tsx:1088 */
  projectRulesRef: RefObject<ProjectRulesSummary | null>;
  /** 原 ChatPageRuntime.tsx:942 */
  setMyTaskBadge: Dispatch<SetStateAction<MyTaskBadge | null>>;
  /** 原 ChatPageRuntime.tsx:1341 */
  fileRefsRef: RefObject<string[]>;
  /** 原 ChatPageRuntime.tsx:1351 */
  setFileRefIssue: Dispatch<SetStateAction<FileRefIssues | null>>;
  /** 原 ChatPageRuntime.tsx:1778 */
  toolTraceRef: RefObject<Record<string, ToolTrace[]>>;
  /** 原 ChatPageRuntime.tsx:1343 */
  localRulesRef: RefObject<Map<string, LocalRuleDiscovery>>;
  /** 原 ChatPageRuntime.tsx:2060 */
  buildToolsFor: (agentId: string) => ToolBridge | null;
  /** 原 ChatPageRuntime.tsx:1206 */
  worktreeSession: { ok: true; id: string; path: string; branch: string; baseBranch: string; repoRoot: string; workspace: string; } | null;
  /** 原 ChatPageRuntime.tsx:2491 */
  toolMetaOf: (name: string, agentId: string) => { risk?: RiskLevel; displayName?: string; core?: boolean; origin?: ToolOrigin; providerId?: string; } | undefined;
  /** 原 ChatPageRuntime.tsx:1438 */
  contextUsage: { used: number; budget: number; window: number; calibrated: boolean; };
  /** 原 ChatPageRuntime.tsx:1337 */
  loadedSkillsRef: RefObject<Map<string, SkillDefinition[]>>;
  /** 原 ChatPageRuntime.tsx:1846 */
  markReasoningBreak: (streamId: string) => void;
  /** 原 ChatPageRuntime.tsx:1096 */
  toolHooksRef: RefObject<ToolHookRunner | null>;
  /** 原 ChatPageRuntime.tsx:1877 */
  draftAtRef: RefObject<Record<string, number>>;
  /** 原 ChatPageRuntime.tsx:1335 */
  setFileRefs: Dispatch<SetStateAction<string[]>>;
  /** 原 ChatPageRuntime.tsx:750 */
  planMode: boolean;
  /** 原 ChatPageRuntime.tsx:730 */
  setContinueReason: Dispatch<SetStateAction<ContinueReason>>;
  /** 原 ChatPageRuntime.tsx:5052 */
  refreshContextUsage: () => void;
  /** 原 ChatPageRuntime.tsx:1931 */
  collectStreamTranscript: (streamId: string) => MessageTranscript | undefined;
  /** 原 ChatPageRuntime.tsx:615 */
  appendMessage: ChatState["appendMessage"];
  /** 原 ChatPageRuntime.tsx:627 */
  removeStream: ChatState["removeStream"];
  /** 原 ChatPageRuntime.tsx:2426 */
  startJobWatch: (jobIds: string[], meta: { agentId: string; name: string; taskId?: string; }) => void;
  /** 原 ChatPageRuntime.tsx:742 */
  jobWatchRef: RefObject<AbortController | null>;
  /** 原 ChatPageRuntime.tsx:741 */
  setWatchedJobs: Dispatch<SetStateAction<WatchedJob[]>>;
  /** 原 ChatPageRuntime.tsx:1056 */
  steerQueueOf: (conversationId: string) => SteerQueue;
  /** 原 ChatPageRuntime.tsx:1080 */
  setSteerPendingCount: Dispatch<SetStateAction<number>>;
  /** 原 ChatPageRuntime.tsx:1065 */
  finishGateNudgesRef: RefObject<Record<string, number>>;
  /** 原 ChatPageRuntime.tsx:1952 */
  notifyTaskSettled: (taskId: string, status: "done" | "failed" | "cancelled", detail: string) => void;
  /** 原 ChatPageRuntime.tsx:1108 */
  asyncCompactionRef: RefObject<AsyncCompaction | null>;
  /** 原 ChatPageRuntime.tsx:1110 */
  asyncCompactionInputRef: RefObject<CacheSafeSummaryInput | null>;
  /** 原 ChatPageRuntime.tsx:1527 */
  runsRef: RefObject<Record<string, Set<{ abortAll(): void; }>>>;
  /** 原 ChatPageRuntime.tsx:1488 */
  unmountingRef: RefObject<boolean>;
}

/** @ 提及的智能体（与 agentStream 的 mentions 入参一致）。 */
export type ExecutionMention = { agentId: string; name: string };

/** 一次执行的附加参数。 */
export interface ExecutionSendOptions {
  mentions?: ExecutionMention[];
  taskId?: string;
  attachment?: TurnAttachment;
  roundWindow?: number;
  /** 手机入站消息触发的明文接力：本轮回复发明文帧，供未实现 E2E 的手机端阅读。 */
  plainOutput?: boolean;
}

export interface ExecutionRunnerOptions {
  conversationId: string;
  /** 宿主能力集合，见 {@link ExecutionHost}。 */
  host: ExecutionHost;
  /** 一轮执行结束（成功收口）时回调，用于界面侧做后续动作。 */
  onSealed?: (info: { conversationId: string; messageId?: string }) => void;
}

/** 引擎对 UI 暴露的稳定接口。 */
export interface ExecutionRunner {
  startRun(mentions: ExecutionMention[], text: string, taskId?: string, attachment?: TurnAttachment, roundWindow?: number, plainOutput?: boolean): void;
  send(text: string, opts?: ExecutionSendOptions): void;
  stop(): void;
  streaming: boolean;
  error: string | null;
}

/** 引擎内部信号：由 hook 实现，用来驱动 streaming/error/onSealed。 */
interface EngineSignals {
  started(): void;
  settled(): void;
  fail(message: string): void;
}

/**
 * 执行一轮：组装 TriggerDeps 并启动 agentStream。
 * 与原 ChatPageRuntime 内的 startRun 逐字等价（仅把组件作用域引用改由 host 注入）。
 */
function runTurn(
  host: ExecutionHost,
  signals: EngineSignals,
  mentions: ExecutionMention[],
  text: string,
  taskId?: string,
  attachment?: TurnAttachment,
  roundWindow?: number,
  plainOutput = false,
): void {
  const {
    setSendNotice,
    setForkNotice,
    sessionLogsRef,
    sessionLogSeqRef,
    convId,
    resolveProfile,
    guestMode,
    wsHandleRef,
    streamMeta,
    routeTraceRef,
    upsertStream,
    resolveMembers,
    e2eDeps,
    rememberOutbound,
    immediateDeltas,
    pendingDeltasRef,
    deltaFrameRef,
    flushLocalDeltas,
    setResumeState,
    setRoundLimitStreamId,
    setTurnWrites,
    setChangeDiff,
    setSessionChangesOpen,
    setPlanReadyStreamId,
    streamTaskRef,
    resetToolTrace,
    toolBridgeRef,
    selfEditRef,
    markStreamOwner,
    projectRulesRef,
    setMyTaskBadge,
    fileRefsRef,
    setFileRefIssue,
    toolTraceRef,
    localRulesRef,
    buildToolsFor,
    worktreeSession,
    toolMetaOf,
    contextUsage,
    loadedSkillsRef,
    markReasoningBreak,
    toolHooksRef,
    draftAtRef,
    setFileRefs,
    planMode,
    setContinueReason,
    refreshContextUsage,
    collectStreamTranscript,
    appendMessage,
    removeStream,
    startJobWatch,
    jobWatchRef,
    setWatchedJobs,
    steerQueueOf,
    setSteerPendingCount,
    finishGateNudgesRef,
    notifyTaskSettled,
    asyncCompactionRef,
    asyncCompactionInputRef,
    runsRef,
    unmountingRef,
  } = host;

  // 明文接力（手机入站触发）：本轮刻意发明文帧，不需要本机 E2E 密钥。
  // 普通桌面自发消息仍保持「无 subtle 不启动」的硬约束。
  if (!plainOutput && !hasSubtle()) {
    setSendNotice(NO_E2E_NOTICE);
    return;
  }
  /**
   * 分叉（d.56）：任务记录里的 `forkedFrom` 指向来源回合；这里从本机日志重建前缀
   * （assistant.tool_calls + 等长同序 tool 结果），由 agentStream 接在真实历史之后。
   *
   * 三种情况**显式降级为普通重跑**（日志读不到 / 来源版本不兼容 / 前缀重建失败）：
   * 不传 `forkPrefix`（不伪造复用），但仍传 `forkedFrom` 保留来源，并显示原因——
   * 静默变成重跑会让用户以为前缀被复用了。
   */
  const forkTask = taskId
    ? useTaskStore.getState().tasks.find((t) => t.id === taskId)
    : undefined;
  let forkView: ReturnType<typeof rolloutLog.readStream> | null = null;
  if (forkTask?.forkedFrom) {
    try {
      forkView = rolloutLog.readStream(forkTask.forkedFrom.streamId);
    } catch {
      forkView = null;
    }
  }
  const forkRun = resolveForkRun(forkTask, forkView);
  setForkNotice(forkRun.notice ?? null);
  /**
   * 这一轮的流 → 工具调用次数（复盘判「复杂任务」用，d.226）。
   *
   * 放在 `startRun` 的作用域里：一次调用一份计数，两个会话各跑各的不会互相读走。
   * 以前是组件级共享 ref，先收口的那个会话会把后收口那轮的次数读成自己的。
   */
  let turnToolCount = 0;
  const deps: TriggerDeps = {
    // P1-A：把本地强类型 TurnItem 落到桌面加密 JSONL（浏览器无桥 → 零行为变化）。
    // 这是本机审计轨迹，不是发往服务端；失败一律 fail-soft，不阻断生成。
    onTurnItem: (item: TurnItem) => {
      const bridge = getSessionLogBridge();
      if (!bridge) return;
      const threadId = String(item.threadId);
      const existing = sessionLogsRef.current.get(threadId);
      let log = existing;
      if (!log) {
        const candidate = createSessionLogAdapter(threadId, bridge);
        if (!candidate) return;
        log = candidate;
        sessionLogsRef.current.set(threadId, log);
      }
      const adapter = log;
      void (async () => {
        try {
          const next = sessionLogSeqRef.current.get(threadId) ?? (await adapter.lastSeq()) + 1;
          sessionLogSeqRef.current.set(threadId, next + 1);
          await adapter.append({
            seq: next,
            type: "item",
            threadId,
            turnId: String(item.turnId),
            itemId: String(item.itemId),
            payload: item,
          });
        } catch {
          /* 日志失败绝不影响用户在跑的回合 */
        }
      })();
    },
    // P1 流式补丁预览：只更新灵动岛的「正在编辑 X (+n/-m)」事实条，不打断、不自动展开。
    onTurnDiff: (snapshot) => {
      try {
        const now = Date.now();
        const conv = useChatStore.getState().conversations.find((c) => c.id === convId);
        useIslandStore.getState().upsertActivity({
          id: `diff:${snapshot.turnId}`,
            kind: "turn-progress",
            priority: 2,
            ttlMs: null,
            createdAt: now,
            conversationId: convId,
            conversationLabel: conv?.title || "当前会话",
            round: 1,
            phase: "tool",
            toolName: snapshot.text,
            startedAt: now,
            subagentRunningCount: 0,
            subagentQueuedCount: 0,
          });
        } catch {
          /* 灵动岛不可用时不影响生成 */
        }
      },
      // REQ-008：续跑不是放开循环，而是另起一个有界窗口；缺省仍由 agentStream 的安全上限接管。
      ...(roundWindow ? { maxRounds: roundWindow } : {}),
      getProfile: resolveProfile,
      getPrompt: (agentId) => resolveBasePrompt(useLlmStore.getState().prompts[agentId]),
      fetchHistory: async (historyProfile) => {
        // spec §3：提示词只带近 30 条历史；E2E 信封经 loadMessages 合并
        // （缓存优先 → handler 解密 → 占位）——**解不开的不进提示词**（硬验收⑤）。
        // REQ-011：已加载过的会话直接复用内存里的同步窗口（首 token 前零网络往返）；
        // 冷启动才走服务端 ?limit=N 静默预取，silent 不点亮全局 loading。
        const loaded = useChatStore.getState().messages[convId];
        // 空数组不算「已同步窗口」：挂载预取可能只落了空表，此时再拉一次才拿得到历史。
        const msgs = loaded?.length
          ? loaded.slice(-HISTORY_MESSAGE_WINDOW)
          : (
              await useChatStore.getState().loadMessages(convId, {
                limit: HISTORY_MESSAGE_WINDOW,
                silent: true,
              })
            ).slice(-HISTORY_MESSAGE_WINDOW);
        const plainOf = useChatStore.getState().plainById[convId] ?? {};
        // 视觉能力按**本智能体绑定的模型**判定。
        const vision = resolveCapability(historyProfile).supportsVision;
        const rows: HistoryRow[] = [];
        const images: VisionImageSlot[] = [];
        // 去重要看「正文」，不是 content：带文档附件时 content 里拼了文件块，
        // 直接比 content 会漏判，当前这轮就会在提示词里出现两遍（history + buildUserTurn）。
        let lastUserRow = -1;
        let lastUserPlain: string | null = null;
        for (const m of msgs) {
          // 本轮同发的附件不进历史：它由 buildUserTurn 拼在当前 user 轮上，
          // 回声若已入库会在这里出现第二份（同一张图发两遍）。
          if (attachment && m.payload.file?.id === attachment.id) continue;
          if (m.enc === "e2e") {
            const p = plainOf[m.id];
            if (!p) continue; // 占位（无法解密）→ 不外发模型供应商
            if (p.kind !== "text" && p.kind !== "file") continue;
          }
          // 附件文本要拼进 content，否则模型看不到文件内容——
          // 此前 `content: m.payload.text` 把附件完全忽略了，
          // 用户传了文件、模型却只能说「我看不到文件」。
          //
          // 拼在正文之后：先让用户的话完整呈现，再跟上文件内容，
          // 模型更容易把「问题」和「参考资料」区分开。
          const docText = m.payload.file?.text;
          const content = docText
            ? `${m.payload.text}\n\n${docFileBlock(m.payload.file!.name, docText)}`
            : m.payload.text;
          // 图片不进正文文本，而是作为内容片（供应商各要各的形状）。
          // 只挂 user 行：assistant 行一旦带 tool_calls，content 必须是字符串，
          // 塞数组内容片会被供应商当非法请求拒掉。
          if (vision && m.senderType === "user" && isVisionImage(m.payload.file)) {
            images.push({ rowIndex: rows.length, file: m.payload.file });
          }
          // 历史里的工具链：assistant 的 tool_calls + 对应的 role:"tool" 结果。
          // 只用当前这轮的转录（`transcriptOf`），且与 assistant 行严格配对——
          // 供应商对「声明了 tool_call 却没有 tool 消息」会直接 400。
          const tools =
            m.senderType === "user"
              ? []
              : (transcriptOf(m)?.tools ?? []).filter((t) => t.id && t.name).slice(-HISTORY_TOOLS_PER_TURN);
          if (tools.length) {
            rows.push({
              role: "assistant",
              content,
              tool_calls: tools.map((t) => ({
                id: t.id,
                type: "function" as const,
                function: { name: t.name, arguments: historyToolArgs(t.args) },
              })),
            });
            for (const t of tools) {
              rows.push({
                role: "tool",
                tool_call_id: t.id,
                name: t.name,
                content: historyToolText(t),
              });
            }
          } else {
            const role = m.senderType === "user" ? "user" : "assistant";
            if (role === "user") {
              lastUserRow = rows.length;
              lastUserPlain = m.payload.text;
            }
            rows.push({ role, content });
          }
        }
        if (lastUserRow >= 0 && lastUserRow === rows.length - 1 && lastUserPlain === text) rows.pop();
        return attachImageParts(rows, images, visionImageDataUrl);
      },
      // 本轮附件拼进当前 user 轮（与历史行的口径一致：文档文本跟在正文后、图片走内容片）。
      // 附件此刻多半还没进历史（WS 回声未到），走历史就得等下一轮才让模型看到图。
      buildUserTurn: async (turnText, profile) => {
        if (!attachment) return { role: "user", content: turnText };
        const docText = attachment.text;
        const content = docText
          ? `${turnText}\n\n${docFileBlock(attachment.name, docText)}`
          : turnText;
        const row: ChatMessage = { role: "user", content };
        // 与历史同一条能力闸：非视觉模型不解密读图（判定与丢弃同源）。
        if (resolveCapability(profile).supportsVision && isVisionImage(attachment)) {
          const data = await visionImageDataUrl(attachment);
          if (data)
            row.contentParts = [
              { type: "text", text: content },
              { type: "image", mime: attachment.mime, data },
            ];
        }
        return row;
      },
      // 单机模式：本机模型网关直连，没有任何帧需要发给服务端；send 必须是空操作，
      // 否则 agentStream 的 chunk/finish/fallback 帧会打到没有 WS 的环境里。
      send: (e) => {
        if (guestMode) return;
        // 明文接力： seal* 把明文借道放在 cipher 字段；这里还原成服务端接受的
        // 明文 agent_* 帧（必须去掉 cipher/chainKid/n，否则 schema 以「密文夹带」拒绝）。
        if (plainOutput && "cipher" in e && typeof e.cipher === "string") {
          const text = e.cipher;
          if (e.type === "agent_chunk") {
            wsHandleRef.current?.send({
              type: "agent_chunk",
              conversationId: e.conversationId,
              agentId: e.agentId,
              streamId: e.streamId,
              text,
              ...(e.index !== undefined ? { index: e.index } : {}),
            });
            return;
          }
          if (e.type === "agent_finish") {
            wsHandleRef.current?.send({
              type: "agent_finish",
              conversationId: e.conversationId,
              agentId: e.agentId,
              streamId: e.streamId,
              text,
            });
            return;
          }
          if (e.type === "agent_error") {
            wsHandleRef.current?.send({
              type: "agent_error",
              conversationId: e.conversationId,
              agentId: e.agentId,
              streamId: e.streamId,
              code: e.code,
              message: text,
            });
            return;
          }
        }
        wsHandleRef.current?.send(e);
      },
      // 路由层（d.48）：编排层不理解候选链，只在装配处换成 routed 版本；
      // 智能体绑的是单连接时链长为 1，与旧的 streamChat 逐字等价。
      streamChat: streamChatRouted,
      // Token 用量记账（d.32）：编排层在成功收口前调用一次；
      // null = 供应商一次都没上报 → 记「未上报」，而不是写 0 冒充真实用量。
      // d.148（P0-T2）：served 里带 conversationId/streamId，记账同时可归因到
      // 「哪个会话的哪一回合」——用量面板才答得了「这句话为什么这么贵」。
      recordUsage: (model, tokens, served) =>
        tokens === null
          ? useTokenUsageStore.getState().recordUnreported(model, undefined, served)
          : useTokenUsageStore.getState().record(model, tokens, undefined, served),
      // 候选链留痕（d.48）：换候选这件事要在气泡上看得见，否则用户只看到「突然变慢」。
      // 连接名是本机口径，只进 streaming 状态，绝不进消息体、绝不上行。
      onAttempt: (streamId, attempt) => {
        const meta = streamMeta.current[streamId];
        if (!meta) return;
        const list = (routeTraceRef.current[streamId] ??= []);
        list.push(attempt);
        upsertStream(streamId, {
          agentId: meta.agentId,
          conversationId: convId,
          attempts: [...list],
          status: "streaming",
          lastAt: Date.now(),
        });
      },
      // E2E 流式（硬验收④）：chunk 走 chunkAad（convId+streamId+index）信封、
      // finish 全文进信封——由 agentStream 统一串行上行，加密失败跳过/报错不发明文。
      sealChunk: async (streamId, index, delta) => {
        // 明文接力：cipher 只是运输容器，发送层会还原成 text。
        if (plainOutput) return { cipher: delta };
        // 本机模式没有收件人：返回占位封条让编排层保持「已上行走」的路径，
        // 真正的发送由上面的空操作 send 吞掉；返回 null 会让该片被跳过。
        if (guestMode) return { cipher: "local" };
        const members = await resolveMembers();
        const ev = await sealMessage(
          { id: convId, members },
          { kind: "chunk", text: delta },
          e2eDeps(),
          { aad: chunkAad(convId, streamId, index) },
        );
        if (ev.type !== "send_message" || !ev.cipher) return null;
        return { cipher: ev.cipher, chainKid: ev.chainKid, n: ev.n };
      },
      sealFinish: async (full) => {
        if (plainOutput) return { cipher: full };
        // 同上：finish 必须返回真值，否则 agentStream 会把成功的一轮判成 error，
        // 丢掉 finalText（本机消息也就无从落盘）。
        if (guestMode) return { cipher: "local" };
        const members = await resolveMembers();
        const plain: PlainEnvelope = { kind: "text", text: full };
        const ev = await sealMessage({ id: convId, members }, plain, e2eDeps());
        if (ev.type !== "send_message" || !ev.cipher) return null;
        // finish 的入库 echo 也是自发信封：出站箱 + 链键明文落缓存（同 sealAndSend）
        rememberOutbound(ev.chainKid, ev.n, plain);
        return { cipher: ev.cipher, chainKid: ev.chainKid, n: ev.n };
      },
      // E2E 错误封条（fix I2）：错误正文（可回显供应商请求片段）同款信封上行。
      // fix round 2：登记出站箱——本机触发的错误经 WS 回声没有 recv 链可解，
      // 只能按链索引取回明文；不登记则回声恒降级为通用文案（丢失真实错误原因）。
      sealError: async (streamId, message) => {
        if (plainOutput) return { cipher: message };
        if (guestMode) return { cipher: "local" };
        const members = await resolveMembers();
        const plain: PlainEnvelope = { kind: "error", text: message };
        const ev = await sealMessage(
          { id: convId, members },
          plain,
          e2eDeps(),
          { aad: errorAad(convId, streamId) },
        );
        if (ev.type !== "send_message" || !ev.cipher) return null;
        rememberOutbound(ev.chainKid, ev.n, plain);
        return { cipher: ev.cipher, chainKid: ev.chainKid, n: ev.n };
      },
      onLocalDelta: (streamId, acc) => {
        const meta = streamMeta.current[streamId];
        if (!meta) return;
        // d.354：第一个正文片段到了——这就是 TTFT 的终点，记一次就够（后面的 delta 会被忽略）。
        noteTurnFirstToken(convId);
        // 本机流文本已本地累积（不等 WS 回声），回声由 onWsEvent 按 streamOwner 跳过
        if (immediateDeltas) {
          upsertStream(streamId, {
            agentId: meta.agentId,
            conversationId: convId,
            text: acc,
            status: "streaming",
            lastAt: Date.now(), // Task 7 watchdog：累积即刷新
            errorMessage: undefined, // 清掉可能残留的 watchdog 误报（恢复即自愈）
          });
          return;
        }
        // d.352：同一帧内的多次 delta 只写一次，帧尾统一渲染。
        pendingDeltasRef.current[streamId] = {
          agentId: meta.agentId,
          conversationId: convId,
          text: acc,
        };
        if (deltaFrameRef.current === null) {
          deltaFrameRef.current = window.requestAnimationFrame(() => {
            deltaFrameRef.current = null;
            flushLocalDeltas();
          });
        }
      },
      onStart: (streamId, mention) => {
        streamMeta.current[streamId] = { ...mention, text, attachment };
        /*
         * d.189：把「这一轮开始了」记到本机。收口时会清掉，所以只有**真中断**
         * （关窗、崩溃、机器睡死）才会留下这条标记，下次打开才知道要提示「接着做」。
         * 写失败不影响发送——它只是个提示位。
         */
        markTurnRunning({
          conversationId: convId,
          streamId,
          agentId: mention.agentId,
          agentName: mention.name,
          startedAt: Date.now(),
        });
        setResumeState(null);
        // 新一轮开始：上一条「轮次打满」提示已完成使命（继续/改主意都算），清掉；
        // 「计划就绪」同理——新一轮要么在计划里接着聊，要么已经动手了。
        setRoundLimitStreamId(null);
        setTurnWrites([]);
        // d.290：新一轮开始记检查点缓冲——写工具执行前会把原内容抓进来，
        // 收口时（closeRewindTurn）落成一轮 `/rewind` 能退回去的记录。
        // d.292：顺带记下「对话边界」（这一轮之前最后一条消息）与这一轮的提问，
        // 回退时把边界之后的消息删掉、把提问放回输入框。
        const localMessages = useChatStore.getState().messages[convId] ?? [];
        const boundary = localMessages.length > 0 ? localMessages[localMessages.length - 1]!.id : null;
        beginRewindTurn(convId, Date.now(), streamId, boundary, text.trim() ? text : undefined);
        // 上一轮的对照窗口不该跨到新一轮（那时的文件状态已经不是现在这个）
        setChangeDiff(null);
        setSessionChangesOpen(false);
        setPlanReadyStreamId(null);
        if (taskId) {
          streamTaskRef.current[streamId] = taskId;
          useTaskStore.getState().bindStream(taskId, streamId);
        }
        resetToolTrace(streamId);
        // 新的一轮从最新的工具目录起步（上轮缓存的桥可能已过期）
        toolBridgeRef.current.clear();
        routeTraceRef.current[streamId] = [];
        turnToolCount = 0;
        // 新一轮开始：重置自我修改的单轮预算（上轮用掉的次数不该拖累这一轮）
        selfEditRef.current!.budget.reset(mention.agentId, convId);
        markStreamOwner(streamId);
        upsertStream(streamId, {
          agentId: mention.agentId,
          conversationId: convId,
          text: "",
          status: "streaming",
          lastAt: Date.now(),
        });
      },
      // P0-A Spill/Pruner：超长工具结果留头尾 + spill handle，原文存本机可分段读回。
      enableToolResultSpill: true,
      // Cache-Safe 上下文分层（P0-A）：system 只留人设 + 项目约定（跨轮逐字节稳定），
      // 运行环境/引用文件/记忆/技能放进 dynamicUpdate，由 agentStream 附到本轮 user 行尾。
      // 组装失败（记忆/技能读写异常）回落原提示词，绝不阻断生成。
      buildContextProjection: async (agentId, text) => {
        // d.156：用户没写自定义提示词时用内置人设兜底（只兜底、不拼接；写了就全按用户的）。
        const basePrompt = resolveBasePrompt(useLlmStore.getState().prompts[agentId]);
        /*
         * 运行环境段（d.154）：内置智能体默认没有系统提示词，工具又是单独下发的，
         * 模型因此不知道自己在桌面端、几点、工作区在哪、这轮有几件工具、轮次有上限。
         * 这一段只写**这一轮确认过的物理事实**：桥在哪、根有哪些、工具清单来自同一份
         * capability 桥（与 HITL 判风险的那份同源，提示词和闸门不会各说一套）。
         *
         * 失败只丢这一段（`runtimeSection` 留空），不拖累记忆/技能与生成。
         */
        /*
         * 项目约定段（d.174）：工作区里的 `AGENTS.md` 一族。
         *
         * 模型知道「有哪些工具」不等于知道「这个仓库怎么做」——命令用 pnpm 还是 npm、
         * 改完跑哪套测试、哪些文件是生成的。DSH / Claude Code / opencode 都读这份文件，
         * 这是「像团队里的人」和「像通用聊天机器人」的分界。
         *
         * 失败只丢这一段：读不到就是这一轮没有约定，绝不阻断生成、也不留半句残话。
         */
        let rulesSection = "";
        try {
          const rulesWorkspace = useChatStore
            .getState()
            .conversations.find((c) => c.id === convId)?.workspace;
          const collected = await collectProjectRules({
            bridge: getFileBridge(),
            roots: fileRootsFor(rulesWorkspace),
            workspace: rulesWorkspace,
          });
          rulesSection = collected.section;
          // 顺手留一份只读摘要给 `/status`（d.219）：读没读到、被截断了没有，用户要能核对。
          projectRulesRef.current = summarizeProjectRules(collected);
        } catch {
          rulesSection = "";
          // 读失败 ≠ 工作区里没有约定：保持「尚未统计」，别把读不到说成「没有」。
          projectRulesRef.current = null;
        }

        /*
         * 团队派到我名下的任务（d.248）：让它一开口就知道「团队里有什么活儿在我这儿」。
         *
         * 为什么走 45s SWR：任务可能刚被改派/改截止，但首 token 不能被接口往返拖住；
         * 缓存过期后后台刷新，失败就当没有（不阻断这一轮，也不谎报「没有任务」给模型）。
         */
        let teamTaskLines: string[] = [];
        let teamClaimLines: string[] = [];
        let teamBriefLines: string[] = [];
        // 单机模式没有团队：既不打 /api/team/*，也不把「没有任务」误报给模型。
        if (!guestMode) try {
          /*
           * 两份一起拉（d.253）：
           * - my-tasks：派到我名下、还没完成的活；
           * - my-teams：我在哪些团队、我是组长还是成员、队友的 id（派活认人用）。
           * 各自失败互不影响——团队功能挂了不该把整轮对话也拖垮。
           */
          // REQ-011(c)：只读 45s 内存缓存；过期时 readSwr 自己排后台刷新，
          // 这里不 await 任何 /api/team/* ——首 token 不被团队接口拖慢。
          const mine = readSwr(teamTasksSwr, fetchMyTeamTasks);
          const briefs = readSwr(teamBriefsSwr, fetchMyTeamBriefs);
          teamTaskLines = mine === null ? [] : describeAssignedTasks(mine.tasks);
          // d.260：队里还没人认领的活（留空的派活）——只作为「可以接」的提示，不混进「派到我名下的」。
          teamClaimLines = mine === null ? [] : describeClaimableTasks(mine.claimable ?? []);
          // d.263：同一份结果顺手刷新角标——派到我名下的活，界面上也要看得见。
          setMyTaskBadge(
            mine === null ? null : summarizeMyTasks(mine.tasks ?? [], mine.claimable ?? []),
          );
          teamBriefLines = briefs === null ? [] : describeTeamBriefLines(briefs.teams);
          // 团队规范索引：只读标题/版本，不让团队技能静默进入上下文（走工具按需读取）。
          if (briefs) {
            const ruleIndex: { id: string; title: string; version: number; teamName: string }[] = [];
            for (const brief of briefs.teams.slice(0, 4)) {
              let slot = teamRuleIndexSwr.get(brief.id);
              if (!slot) {
                slot = createSwrSlot<typeof ruleIndex>();
                teamRuleIndexSwr.set(brief.id, slot);
              }
              const cached = readSwr(slot, async () => {
                const payload = await fetchTeamKnowledge(brief.id);
                return payload.docs
                  .filter((doc) => doc.docType === "rule")
                  .map((doc) => ({
                    id: doc.id,
                    title: doc.title,
                    version: doc.version,
                    teamName: brief.name,
                  }));
              });
              if (cached) ruleIndex.push(...cached);
            }
            teamBriefLines.push(...describeTeamRuleIndex(ruleIndex));
          }
        } catch {
          teamTaskLines = [];
          teamBriefLines = [];
        }

        /*
         * 本轮引用文件段（d.175）：用户点选的工作区文件内容。
         *
         * 为什么放在提示词里而不是让模型自己读：用户说「就针对这几个文件」时，
         * 让它去猜路径等于多一轮工具调用，猜错还要再来一轮。内容随这一轮给出，
         * 它第一句就能针对文件回答。
         *
         * 读失败只丢这一段：引用不等于授权，根外/读不到的文件由 `fileRefs.ts`
         * 写进「没读到」清单，绝不阻断这一轮。
         */
        let filesSection = "";
        try {
          const refs = fileRefsRef.current;
          if (refs.length > 0) {
            const refsWorkspace = useChatStore
              .getState()
              .conversations.find((c) => c.id === convId)?.workspace;
            const collected = await collectFileRefs({
              bridge: getFileBridge(),
              roots: fileRootsFor(refsWorkspace),
              paths: refs,
              // REQ-021：知识库笔记与工作区文件共用同一份 3 个 / 12000 字预算。
              notes: {
                read: (rel) => useVaultStore.getState().docs.get(rel)?.text ?? null,
              },
            });
            filesSection = collected.section;
            // d.222：读不到 / 被截断都摊到界面上；一句话说清「模型这一轮看不到这些」。
            const issues = fileRefIssues(collected);
            setFileRefIssue(issues);
            if (issues !== null) {
              setSendNotice(describeFileRefIssues(issues), issues.missing.length > 0 ? "error" : "info");
            }
          } else {
            setFileRefIssue(null);
          }
        } catch {
          filesSection = "";
          setFileRefIssue(null);
        }

        /*
         * P1 动态局部约定：用户引用 + 本会话已读过的文件，沿路径向上找没注入过的
         * AGENTS.md / AGENTS.override.md。只补充新约定；同一份内容不会每轮重复占用
         * 动态段。读不到、根外路径全部静默忽略——约定是增益，不该阻断生成。
         */
        let localRulesSection = "";
        try {
          const paths = new Set<string>(fileRefsRef.current);
          for (const traces of Object.values(toolTraceRef.current)) {
            for (const trace of traces) {
              if (trace.name !== "file_read") continue;
              try {
                const parsed = JSON.parse(trace.args || "{}") as { path?: unknown };
                if (typeof parsed.path === "string" && parsed.path) paths.add(parsed.path);
              } catch {
                // 流式轨迹里的半截参数：忽略，下一轮还会有完整版。
              }
            }
          }
          if (paths.size > 0) {
            const workspace = useChatStore
              .getState()
              .conversations.find((c) => c.id === convId)?.workspace;
            let discovery = localRulesRef.current.get(convId);
            if (!discovery) {
              discovery = createLocalRuleDiscovery({
                bridge: getFileBridge(),
                roots: fileRootsFor(workspace),
              });
              localRulesRef.current.set(convId, discovery);
            }
            localRulesSection = (await discovery.observe([...paths])).section;
          }
        } catch {
          localRulesSection = "";
        }

        let runtimeSection = "";
        try {
          const workspace = useChatStore
            .getState()
            .conversations.find((c) => c.id === convId)?.workspace;
          const bridge = buildToolsFor(agentId);
          const tools = bridge?.tools ?? [];
          // 能力配合（d.241）：按本轮真实注入的工具名分组，让模型知道「知识库 / 团队 / 插件市场」该什么时候用；
          // 刚装过的插件也从安装记录里带过来（下一轮说一次，之后不再重复）。
          const toolNames = tools
            .map((spec) => (spec as { function?: { name?: string } }).function?.name)
            .filter((name): name is string => typeof name === "string" && name.length > 0);
          const capabilities = {
            ...(toolNames.some((name) => name.startsWith("vault_") || name.startsWith("wiki_"))
              ? {
                  knowledgeBaseTools: toolNames.filter(
                    (name) => name.startsWith("vault_") || name.startsWith("wiki_"),
                  ),
                }
              : {}),
            ...(toolNames.some((name) => name.startsWith("team_"))
              ? { teamTools: toolNames.filter((name) => name.startsWith("team_")) }
              : {}),
          };
          // 目标（d.201）：从存储读一次，既写进提示词也给下面的分支判断用。
          const goalText = goalForPrompt(convId);
          let timeZone: string | undefined;
          try {
            timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
          } catch {
            timeZone = undefined; // 老渲染层拿不到时区就只写本地时间，不编一个。
          }
          runtimeSection = buildRuntimeSection({
            desktop: hasFileBridge(),
            platform: describePlatform(
              typeof navigator === "undefined" ? "" : navigator.userAgent,
            ),
            // macOS ARM64 端把内核/架构/Shell 作为事实告诉模型，避免它按 Windows 口径写 PowerShell。
            ...(typeof window !== "undefined" && window.heming?.platform === "darwin"
              ? { os: "darwin", arch: "arm64", shell: "zsh" }
              : {}),
            now: new Date(),
            ...(timeZone ? { timeZone } : {}),
            workspace,
            // REQ-024：把本会话已开的 Worktree 沙箱作为事实写进动态段（不破坏 system 前缀）。
            worktree: worktreeSession
              ? {
                  id: worktreeSession.id,
                  path: worktreeSession.path,
                  branch: worktreeSession.branch,
                  baseBranch: worktreeSession.baseBranch,
                }
              : undefined,
            roots: fileRootsFor(workspace).map((root) => ({
              name: root.name,
              path: root.path,
              mode: root.mode,
            })),
            tools: runtimeToolsFromSpecs(tools, (name) => toolMetaOf(name, agentId)),
            toolSearchAvailable: tools.length > TOOL_SEARCH_THRESHOLD,
            // d.350：不再把「工具轮次上限」写进提示词——上限已取消。
            // 上下文占用（d.348）：把「已经花了多少」写进提示词，模型才看得见派活的收益。
            // 与界面 ContextMeter 用同一份估算（refreshContextUsage），不另算一套。
            ...(contextUsage.budget > 0
              ? { contextUsage: { used: contextUsage.used, budget: contextUsage.budget } }
              : {}),
            // d.410：并发门——满了就告诉模型「别再派、等结论或自己干」（对齐 DSH depth 闸门）。
            // 只数后台在跑的；同步派发是阻塞的、本轮就一个，不需要提示。
            activeSubagents: activeSubagentJobCount(),
            subagentLimit: SUBAGENT_MAX_ACTIVE,
            // 后台作业（d.180）：老安装包没有作业通道时不承诺「能后台跑」。
            hasBackgroundJobs: hasJobRuntime(getShellBridge()),
            // 同理读存储：界面 state 可能还没落，提示词不能说错这一轮是不是只读。
            planMode: loadPlanMode(convId),
            // 任务清单（d.192）：从存储读，界面的 `useTodos` 只是投影，压缩/重启后模型要靠这条基线。
            todos: getTodos(convId),
            // 目标（d.201）：同样从存储读——它是「这一切为了什么」，比清单更该跨轮保持。
            ...(goalText ? { goal: goalText } : {}),
            // 能力配合（d.241）：知识库 / 团队 / 插件市场 / 刚装的插件——让模型知道什么时候该用哪一组。
            ...(Object.keys(capabilities).length > 0 ? { capabilities } : {}),
            ...(teamBriefLines.length > 0 ? { teamBrief: teamBriefLines } : {}),
            ...(teamTaskLines.length > 0 ? { teamTasks: teamTaskLines } : {}),
            ...(teamClaimLines.length > 0 ? { claimableTeamTasks: teamClaimLines } : {}),
          });
        } catch {
          runtimeSection = "";
        }
        try {
          const built = buildAgentContext({
            agentId,
            conversationId: convId,
            userText: text,
            basePrompt,
            rules: rulesSection,
            runtime: runtimeSection,
            files: [filesSection, localRulesSection, mergeLoadedSkills(loadedSkillsRef.current.get(convId) ?? [])]
              .filter(Boolean)
              .join("\n\n"),
            memory: memoryStore,
            skills: skillPool,
            // 个性化加权（d.28）：被疑似引用过的记忆在同等相关度下排前面；读不到账本就退化成不加权。
            usage: recallRecorder.usageView,
            // 智能体级记忆偏好（读侧同样生效）：长期/短期/个人数据库关掉就不读那一层。
            // 以前只有写侧（复盘）看这个开关，读侧照旧注入——用户在记忆页关掉后
            // 提示词里还能看到旧记忆，等于开关是摆设。
            agentPrefs: agentPrefsStore.get(agentId),
          });
          // 登记本次注入旁路，供轮次收尾时写召回日志（可观测性；零注入不留档）。
          recallRecorder.capture(agentId, convId, text, built.recallTrace);
          // 记忆/技能层降级时必须说一声：用户看到「它不记得我」时，要能区分
          // 「你没开记忆」/「记忆库读坏了」/「这轮压根没检索」，否则只能瞎猜。
          const degraded: string[] = [];
          if (built.recallTrace?.error) degraded.push(`记忆读取失败（${built.recallTrace.error}）`);
          if (built.skillsError) degraded.push(`技能匹配失败（${built.skillsError}）`);
          if (degraded.length) {
            setSendNotice(`本轮上下文降级：${degraded.join("；")}。这一轮只能凭对话本身回答。`, "info");
          }
          const projection = buildCacheSafeContext(built);
          return {
            systemPrompt: projection.systemPrompt || basePrompt,
            dynamicUpdate: projection.dynamicUpdate,
          };
        } catch (err) {
          setSendNotice(
            `本轮上下文组装失败：${(err as Error).message}。这一轮只能凭对话本身回答。`,
            "info",
          );
          return { systemPrompt: basePrompt, dynamicUpdate: "" };
        }
      },
      // 思考过程（reasoning/thinking）：本机展示用，不参与最终消息文本。
      onReasoning: (streamId, text) => {
        const meta = streamMeta.current[streamId];
        if (!meta) return;
        // d.352：先落盘攒着的正文，别让思考块跑到正文前面。
        flushLocalDeltas();
        upsertStream(streamId, {
          agentId: meta.agentId,
          conversationId: convId,
          reasoning: text,
          status: "streaming",
          lastAt: Date.now(),
        });
      },
      // 工具调用轨迹：start 立刻出「调用中」，end 补结果与成败。
      onToolTrace: (streamId, e) => {
        const meta = streamMeta.current[streamId];
        if (!meta) return;
        // d.352：工具行之前先把攒着的正文落盘，保持「正文 → 工具」的先后。
        flushLocalDeltas();
        const taskId = streamTaskRef.current[streamId];
        const list = (toolTraceRef.current[streamId] ??= []);
        const idx = list.findIndex((t) => t.id === e.id);
        if (e.phase === "start") {
          turnToolCount += 1;
          // d.350：工具开始 = 当前这段思考的结尾。记下累计长度，收口时据此切段。
          markReasoningBreak(streamId);
          const entry: ToolTrace = {
            id: e.id,
            name: e.name,
            args: e.args,
            status: "running",
            startedAt: Date.now(),
          };
          if (idx >= 0) list[idx] = entry;
          else list.push(entry);
          if (taskId) {
            useTaskStore.getState().stepStart(taskId, { id: e.id, name: e.name, args: e.args });
          }
        } else if (idx >= 0) {
          const status = e.denied ? "denied" : e.ok ? "ok" : "error";
          // d.221：失败按稳定错误码记账（被拒的记 denied，绝不和「工具失败」混成一件）。
          // 归到**这条流所属的会话**：切会话后迟到的 end 事件不该记到当前会话头上。
          if (status === "error" || status === "denied") {
            const streamConv = useChatStore.getState().streaming[streamId]?.conversationId ?? convId;
            recordToolFailure(streamConv, {
              tool: e.name,
              ...(e.denied ? { denied: true } : {}),
              ...(e.errorCode === undefined ? {} : { errorCode: e.errorCode }),
              ...(e.result === undefined ? {} : { result: e.result }),
            });
          }
          list[idx] = {
            ...list[idx],
            // 「已拒绝」与「失败」分开：被拒的工具**根本没执行**，
            // 混成失败用户会以为「我拒了，但它还是跑了」。
            status,
            result: e.result,
            // 拒绝来源随轨迹落本机（会话重开后历史回放才能区分 hooks 与用户拒绝）。
            ...(e.denyCause ? { denyCause: e.denyCause } : {}),
            endedAt: Date.now(),
          };
          if (taskId) {
            useTaskStore.getState().stepEnd(taskId, e.id, {
              status,
              ...(e.result === undefined ? {} : { result: e.result }),
              ...(e.sources?.length ? { sources: e.sources } : {}),
              ...(e.denyCause ? { denyCause: e.denyCause } : {}),
            });
          }
        }
        upsertStream(streamId, {
          agentId: meta.agentId,
          conversationId: convId,
          tools: [...list],
          status: "streaming",
          lastAt: Date.now(),
        });
      },
      // 工具调用：MCP 外部工具 + 图表工具（chart.*）+ 自我修改工具（self.*）合并成一个桥。
      // 三者形状一致（OpenAI tools + {name, arguments}），模型不需要分别学几套协议；
      // 执行时按工具名分流到各自的桥，失败都带 ok=false 回给模型而不是抛。
      // getTools 带 agentId 参数（群聊 @ 多个 agent 时逐个构造，self.* 的上下文才准确）。
      //
      // 【默认开启】self.* 一共 13 个工具、描述不算短，但自我优化默认可用、不再提供页面开关
      // （d.148.4.95：产品只有唯一内置智能体，页面不暴露该配置；旧版本里显式关掉过的仍按存储生效）。
      //
      // chart.* 只有 2 个工具、描述短，且不写任何存储、无副作用（只是把数据变成图），
      // 所以默认注入——用户随时可能让智能体画图，不该先去设置里开开关。
      getTools: (agentId: string) => buildToolsFor(agentId),
      // HITL 闸门（设计 §4.3）：工具执行**之前**问用户同不同意。
      //
      // 这是整个 HITL 层的**唯一接线点**：agentStream 在拿到 tool_calls 之后、
      // 调 bridge.execute 之前调它一次。被拒的项不会被执行——
      // 闸门把结果原样带回来，编排层据此改回「未执行」的文案。
      //
      // ★ 闸门异常一律按**拒绝**处理。
      //
      // 「闸门异常不得让整轮对话失败」= 模型总能收到一条 tool 消息，
      // **不是「工具总能执行」**——工具不执行时模型照样收到「未执行」的消息，对话继续。
      // 反过来若这里放行，闸门一坏就等于所有危险工具静默执行，
      // 而那恰恰是最不该放行的时刻。
      //
      // 兜底方向的选择比索引正确性更关键：兜底是 deny 时出错只会「误拒」
      //（用户立刻发现并报告）；兜底是 allow 时出错就是「误放行」，**静默且不可见**。
      confirmToolCalls: async (calls, ctx) => {
        try {
          return await hitlGate.review(
            toHitlBatch(calls, ctx, (name) => toolMetaOf(name, ctx.agentId)),
          );
        } catch (e) {
          console.warn("HITL 闸门异常，按拒绝处理", e);
          return calls.map((call) => ({
            kind: "deny" as const,
            call: {
              id: call.id,
              name: call.function.name,
              argsJson: call.function.arguments,
              displayName: call.function.name,
              risk: "write" as const,
              summary: "",
              source: "unknown" as const,
            },
            reason: "确认流程异常，本次调用未执行",
            cause: "gate" as const,
          }));
        }
      },
      /**
       * 工具执行前的确定性 hooks（PreToolUse）：读工作区 `.heming/hooks.json`，
       * 命中就写 payload → 用命令桥跑 → 解释退出码。
       *
       * 放在 deps 里而不是塞进 HITL 闸门：两者的裁决来源不同（人 vs 仓库规矩），
       * 轨迹与统计要靠 `denyCause` 分开说。运行器内部已做了 fail-closed 与配置错误处理。
       */
      preToolUse: async (call, ctx) => {
        const workspace =
          useChatStore.getState().conversations.find((c) => c.id === convId)?.workspace ?? "";
        return toolHooksRef.current!.run(call, {
          workspace,
          agentId: ctx.agentId,
          streamId: ctx.streamId,
        });
      },
      /**
       * 工具执行后的确定性 hooks（PostToolUse，d.345）：`hooks.json` 里 `on: "post"` 的规则。
       *
       * 只把说明附在结果后面，不改变结果（工具已经真的跑过了）。运行器内部保证不抛错、
       * 未启用时一条也不跑，所以这里不需要再包 try/catch。
       */
      postToolUse: async (call, result, ctx) => {
        const workspace =
          useChatStore.getState().conversations.find((c) => c.id === convId)?.workspace ?? "";
        return toolHooksRef.current!.runPost(call, result, {
          workspace,
          agentId: ctx.agentId,
          streamId: ctx.streamId,
        });
      },
      // 轮次收尾写记忆（设计 §3）：成功轮次走 recordTurn（Working + 显式抽取 + 6 轮沉淀）；
      // 中断/失败只记 Working 并标 partial，不沉淀长期记忆。全程静默，绝不影响发送与流式渲染。
      // appendTurn 本身不判总开关，故这里先看 settings.enabled（关闭=不记录也不召回）。
      onTurnComplete: (agentId, userText, assistantText, status) => {
        try {
          if (!memoryStore.getSettings().enabled) return;
          if (status === "ok") {
            memoryStore.recordTurn(agentId, convId, userText, assistantText);
            // 召回日志：本轮真注入了记忆才留档（判据与写入见 memory/runRecorder.ts）。
            recallRecorder.settle({ agentId, conversationId: convId, userText, assistantText });
            // 复盘分身：任务结束后后台自评「有什么值得长期记住」，即发即忘、不阻塞流式。
            // 三道闸门（记忆总开关 / 长期记忆开关 / 有绑定的 LLM 连接）都在 runner 内判断。
            maybeRunReview({
              agentId,
              conversationId: convId,
              userText,
              assistantText,
              recentTurns: memoryStore.working(convId, agentId).slice(-6),
              toolCallCount: turnToolCount,
              profile: resolveProfile(agentId),
            });
          }
          else {
            memoryStore.appendTurn({
              conversationId: convId,
              agentId,
              userText,
              assistantText,
              partial: true,
            });
          }
        } catch {
          /* 记忆失败静默降级 */
        }
      },
      // 回合事件日志（G6）：本机逐条记「开始/工具调用/结果/答案/终态」，
      // 崩溃或刷新后还能回看过程。只落本机、有上限、失败静默（记录器内部保证）。
      onRollout: recordRollout,
      // 心跳：等工具/等审批时定期刷新 lastAt，别让 60 秒看门狗把「在跑」写成「可能已中断」。
      onHeartbeat: (streamId) => useChatStore.getState().touchStream(streamId),
      // 分叉（d.56）：来源始终带上（任务卡/日志能看出这是一次分叉）；
      // 只有前缀重建成功才额外传 forkPrefix，降级时由上面的提示行说明原因。
      ...(forkRun.forkedFrom ? { forkedFrom: forkRun.forkedFrom } : {}),
      ...(forkRun.forkPrefix ? { forkPrefix: forkRun.forkPrefix } : {}),
      // 任务区终态：每个流恰好一次。只有从任务区发起的流带 taskId；
      // 普通聊天流不建档，任务区列表也不会被日常对话刷屏。
      onRunSettled: (streamId, result) => {
        // P1 流式补丁预览：这一轮结束就不该再显示「正在编辑 X」。
        try {
          useIslandStore.getState().dismissActivity(`diff:${streamId}`);
        } catch {
          /* 灵动岛不可用时静默 */
        }
        // d.352：收口前先把攒着的正文落盘，否则最后一段文字会被收口覆盖掉。
        flushLocalDeltas();
        // d.189：这一轮收口了（成功/失败/用户停止都算），清掉「没跑完」的标记。
        // 注意必须在下面「aborted 分支」之前清——标记的语义是「应用没机会收口」，
        // 而不是「这一轮结果不好」。
        // d.196：只清当前会话——别的会话里没跑完的活不该被顺手抹掉（侧栏徽标要用）。
        clearTurnRunning(convId);
        // 主对话进度（d.214）：这一轮已经收口，不能再显示「正在执行 X」——留着等于告诉用户
        // 「还在跑」，而实际上它已经停了（用户会一直等一个不存在的下一轮）。
        // d.218：也不直接抹掉，换成一行小结（几轮 / 几次工具 / 用时多少），
        // 免得跑完那一刻用户不在屏幕前，回头只能翻消息猜「刚才那一下干了多少」。
        // d.354：带上这一轮真正产出的字符数——「字/秒」要从它算，不能拿工具次数猜。
        // d.377：用户按了停止时标记出来，小结里写「已停止」，别让「上一轮」看着像自然收口。
        settleTurnProgress(
          convId,
          Date.now(),
          useChatStore.getState().streaming[streamId]?.text.length ?? 0,
          result.status === "aborted",
          // d.379：这一轮工具总共占了多少时间（没结束的那次按收口时刻算）。
          (toolTraceRef.current[streamId] ?? []).reduce(
            (sum, t) => sum + Math.max(0, (t.endedAt ?? Date.now()) - t.startedAt),
            0,
          ),
        );
        // d.363：这一轮已经收口（成功/失败/停止都算），草稿没有存在意义了；
        // 留着会让下一次启动把它当成「上次生成被中断」的残稿。
        clearLiveDraft(convId, streamId);
        delete draftAtRef.current[streamId];
        // 引用只对这一轮有效（d.175）：回合收尾就清掉，避免下一次无意的发送带上旧文件。
        fileRefsRef.current = [];
        setFileRefs([]);
        setFileRefIssue(null);
        /*
         * 系统通知（d.208）：窗口不在前台时提醒「跑完了 / 出错了 / 撞上限了」。
         *
         * 是否真弹由 `notifyDesktop` 判断（前台不弹、用户关了开关不弹），这里只负责
         * 把状态翻成人话并带上会话 id——点通知能直接回到这个会话。
         */
        {
          const settledMeta = streamMeta.current[streamId] ?? { agentId: "system-assistant", name: "和小鸣" };
          notifyTurnEnd(result, settledMeta.name, convId);
        }
        // 轮次打满（d.167.4.103）：成功收口但被上限截断 → 输入区上方给一次「继续」。
        // 放在任务区判断之前：普通聊天流不建档，同样需要这个入口。
        if (result.maxRounds) setRoundLimitStreamId(streamId);
        // 计划模式（d.173）：这一轮只给了方案。入口留给用户点，而不是让它自作主张开写。
        if (planMode) setPlanReadyStreamId(streamId);
        // 预算收口（d.176.4.105）：与轮次到顶共用「继续」入口，但说明不同。
        if (!result.maxRounds && result.budgetStop) {
          setContinueReason("budget");
          setRoundLimitStreamId(streamId);
        } else {
          setContinueReason("rounds");
        }
        // 这一轮改过文件就给一次点击的「撤回」（d.176），没改就清掉上一条。
        setTurnWrites(result.writes ?? []);
        // 会话级台账（d.210）：撤回条会被下一轮覆盖，这里的记录留到会话结束，
        // 用户随时能回看「这个会话一共动过哪些文件、各改了几次」。
        if (result.writes && result.writes.length > 0) recordSessionChanges(convId, result.writes);
        // 轮次检查点（d.290）：这一轮抓到的「改之前」落成一条，`/rewind N` 靠它还原。
        // 放在会话台账之后、与 turnWrites 同源收口：两处看到的是同一份 result.writes。
        closeRewindTurn(convId);
        // 回合收尾刷新上下文用量（d.187）：刚发出去的那一轮才是真实占用。
        refreshContextUsage();
        if (guestMode) {
          // 单机模式没有 WS 回声替我们入库：这里把这一轮的正文落成一条本地消息。
          // 必须在 removeStream 之前取转录，否则流式气泡已被清掉、轨迹也跟着丢。
          const transcript = collectStreamTranscript(streamId);
          const agentId = streamMeta.current[streamId]?.agentId ?? SYSTEM_AGENT_ID;
          const streamed = useChatStore.getState().streaming[streamId]?.text;
          const text =
            result.finalText ??
            (result.status === "error" ? `生成出错：${result.error ?? "未知错误"}` : undefined) ??
            streamed ??
            "";
          const message: Message = {
            id: crypto.randomUUID(),
            conversationId: convId,
            senderType: "agent",
            senderId: agentId,
            payload: { text },
            createdAt: new Date().toISOString(),
            enc: "plain",
          };
          if (transcript) useChatStore.getState().recordTranscript(convId, message.id, transcript);
          appendMessage(transcript ? withTranscript(message, transcript) : message);
          // 没有 message_new 回声来清流式气泡，这里自己收口。
          removeStream(streamId);
        }
        // 后台作业（d.182）：作业不会被 await，收口后由界面接着盯，跑完给一次「继续」。
        const watchMeta = streamMeta.current[streamId] ?? { agentId: "system-assistant", name: "和小鸣" };
        /*
         * 用户点了停止（d.189）：以前停止之后这一轮就彻底断了，只能自己重新打一遍。
         * 这里给一次「接着做」——用同一个 streamId，走 retryStream 的续写路径
         * （不重发原提问，历史里也不会多一条重复的用户消息）。
         */
        setResumeState(
          result.status === "aborted"
            ? {
                reason: "aborted",
                streamId,
                agentId: watchMeta.agentId,
                agentName: watchMeta.name,
              }
            : null,
        );
        if (result.jobs?.length) {
          startJobWatch(result.jobs, {
            agentId: watchMeta.agentId,
            name: watchMeta.name,
            ...(streamTaskRef.current[streamId] ? { taskId: streamTaskRef.current[streamId] } : {}),
          });
        } else {
          jobWatchRef.current?.abort();
          jobWatchRef.current = null;
          setWatchedJobs([]);
        }
        /*
         * 运行中插话（d.199，d.225 修「停不下来」）：只有这一轮**正常做完**时才自动接着处理排队的那条。
         *
         * 以前不管收口原因都会 `shift()` 后立刻开新轮：用户点了停止（aborted）或这一轮报错（error），
         * 界面会自己又跑起来——「停止」按了没停住，而且错误之上再叠一次大概率仍失败的请求。
         * 现在这两种情况只把「没发出去」说清楚并清空队列：插话内容早已作为用户消息落库，
         * 下一次继续/重试时模型在历史里就看到它了，不需要靠内存队列再送一遍
         * （留着反而危险：三轮之后某个工具轮会突然把旧的一句话塞进上下文）。
         */
        if (result.status === "ok") {
          const queued = steerQueueOf(convId).shift();
          if (queued) {
            setSendNotice("这一轮已经收尾，正接着处理你插的那条（下一轮就是它）。", "info");
            runTurn(host, signals, queued.mentions, queued.text);
          }
        } else {
          /*
           * 收口不是 ok：不动队列里的用户插话（它们的正文已落库，下一轮历史里能看到），
           * 但**后台子代理的结论没有落库副本**——清了就是真丢了（d.358）。
           * 所以取走全部条目、只把 job 那几条原序放回去，等下一轮开始注入。
           */
          const items = steerQueueOf(convId).takeItems();
          const keptJobs = items.filter((item) => item.source === "job");
          const droppedUsers = items.length - keptJobs.length;
          for (const item of keptJobs) steerQueueOf(convId).push(item);
          const notes: string[] = [];
          if (droppedUsers > 0) {
            notes.push(
              result.status === "aborted"
                ? `你点了停止：排队里的 ${droppedUsers} 条插话这次没有发出去（它们已经在会话里，点「接着做」或重新发送时模型会看到）。`
                : `这一轮出错了：排队里的 ${droppedUsers} 条插话没有发出去（内容留在会话里，重试时会一起看到）。`,
            );
          }
          if (keptJobs.length > 0) {
            notes.push(
              `还有 ${keptJobs.length} 条后台子代理的结论没交给模型：它们没有存档，我留着，下一轮开始时会先看到。`,
            );
          }
          if (notes.length > 0) setSendNotice(notes.join(" "), "info");
        }
        // 排队条跟着真实队列走（d.227）：收口后要么被取走一条（继续跑）、要么被清空
        setSteerPendingCount(steerQueueOf(convId).size());
        /*
         * 收尾自检（d.232）：它说这一轮做完了，但任务清单里还有没打勾的项。
         *
         * 长任务最典型的塌方就是「提前宣布完成」：最后一句写「都改好了」，清单里还挂着
         * 两三行 `[ ]`，用户去验收才发现一半没做。这里不替用户判断完成度（那是它自己的
         * 清单），只把矛盾摆到台面上，并且**一次用户输入只问一次**——催完还不动手就停，
         * 接着问只会变成停不下来的自动循环。
         *
         * 只看 `ok`：用户点停止、或这一轮出错，那是另一种情境（并且刚好是用户已经介入）。
         * 有排队插话时先让插话——用户的即时意图优先于系统自检。
         */
        if (result.status === "ok") {
          const openTodos = unfinishedTodos(convId);
          const verdict = finishGateVerdict({
            status: result.status,
            open: openTodos.length,
            nudges: finishGateNudgesRef.current[convId] ?? 0,
            steerQueued: steerQueueOf(convId).size() > 0,
          });
          if (verdict.nudge) {
            finishGateNudgesRef.current[convId] = (finishGateNudgesRef.current[convId] ?? 0) + 1;
            const gateMeta = streamMeta.current[streamId] ?? { agentId: "system-assistant", name: "和小鸣" };
            const listed = openTodos
              .slice(0, 3)
              .map((item) => item.content)
              .join("、");
            setSendNotice(
              `清单里还有 ${openTodos.length} 项没打勾（${listed}${openTodos.length > 3 ? "…" : ""}）：我让它自己核一遍，别一句话带过。`,
              "info",
            );
            runTurn(host, signals, [{ agentId: gateMeta.agentId, name: gateMeta.name }], finishGatePrompt(openTodos));
          } else if (verdict.reason === "already-nudged") {
            // 已经催过一次还这样：如实收尾，把「还剩几项」留在屏幕上，别再自动跑。
            // `FINISH_GATE_MAX_NUDGES` 就是这条线的位置（改它之前先想清楚会不会变成死循环）。
            if (openTodos.length > 0 && finishGateNudgesRef.current[convId] !== undefined) {
              setSendNotice(
                `这一轮又收尾了，清单里仍有 ${openTodos.length} 项没打勾（已提醒过一次，不再自动追问）。可以说「继续」或直接指出先做哪项。`,
                "info",
              );
            }
          }
        }
        const taskId = streamTaskRef.current[streamId];
        if (!taskId) return;
        delete streamTaskRef.current[streamId];
        const status =
          result.status === "ok" ? "done" : result.status === "aborted" ? "cancelled" : "failed";
        useTaskStore.getState().settle(taskId, {
          status,
          ...(result.finalText === undefined ? {} : { result: result.finalText }),
          ...(result.error === undefined ? {} : { error: result.error }),
          // 完成即证据（P3/T15）：任务卡与报告据此显示「改了什么/跑了什么」。
          ...(result.evidence === undefined ? {} : { evidence: result.evidence }),
        });
        notifyTaskSettled(taskId, status, result.error ?? result.finalText ?? "");
      },
      // 上下文预算（设计 §4）：agentStream 在 fetchHistory 之后调用——按本机设置做 token
      // 预算切分与早期对话压缩（摘要置于历史之前）；溢出重试带 aggressive 重新调用。
      // LLM 摘要用该 agent 绑定的 profile 走路由层（非 event-stream 分支整段返回），
      // 不落库、不上行 WS、失败返回 null（回落确定性摘要）；异常一律返回原 rows。
      prepareHistory: async (rows, agentId, opts) => {
        try {
          const profile = resolveProfile(agentId);
          // d.160：预算按**这个模型真实的上下文窗口**算（见 agentContext/modelBudget.ts）。
          // 之前固定 6000，64K/128K/200K 的模型也在第 8 轮就把前面压成摘要——
          // 长任务做到一半就「失忆」，这是用户说「像网页端」的一部分。
          const settings = applyModelBudget(
            loadContextSettings(),
            profile ? resolveCapability(profile) : null,
          );
          /** 同步压缩与后台预取共用同一条路由：失败一律回落零成本的确定性摘要。 */
          const summarize = profile
            ? async (messages: ChatMessage[]) => {
                if (!messages.length) return null;
                try {
                  let collected = "";
                  // 摘要请求独立于本次生成的中断（生成尚未开始）；只读不改：不落库
                  const text = await streamChatRouted(profile, messages, {
                    signal: new AbortController().signal,
                    onDelta: (d) => {
                      collected += d;
                    },
                  });
                  return text || collected || null;
                } catch {
                  return null;
                }
              }
            : undefined;

          // P1 异步推测压缩只在「预算开启 + LLM 摘要开启 + 已绑定模型」时启用。
          // 未配置时整段是空操作：不建实例、不 meter、返回的历史与接入前逐字一致。
          let compaction: AsyncCompaction | null = null;
          if (settings.enabled && settings.llmSummary && profile && summarize) {
            if (!asyncCompactionRef.current) {
              asyncCompactionRef.current = createAsyncCompaction({ summarize });
            }
            compaction = asyncCompactionRef.current;
          }

          // 摘要只替换「早期对话」块；最近消息与主 system 前缀仍由 agentStream 原样拼接，
          // 因此当前回合已经发出去的消息一字节不动。溢出重试不重复消费同一份摘要。
          const asyncSummary = opts?.aggressive ? null : compaction?.take() ?? null;
          if (asyncSummary) asyncCompactionInputRef.current = null;
          const prepared = await prepareAgentHistory(rows, {
            settings,
            cache: summaryCache,
            conversationId: convId,
            aggressive: opts?.aggressive,
            summarize,
          });
          const finalPrepared = asyncSummary
            ? withAsyncSummaryToHistory(prepared, asyncSummary)
            : prepared;

          // d.217：折了就当面说一次——否则用户只看到「它忘了我刚说的规矩」。
          const foldedCount = countFoldedMessages(rows, prepared);
          if (foldedCount > 0) {
            recordContextFold(convId, foldedCount);
            setSendNotice(foldNoticeText(foldedCount), "info");
          }

          // 到 80% 就为「下一轮」预取摘要。本轮已经同步压缩过就不再重复请求摘要
          // （否则同一份历史会被摘要两次）。older 条数每轮都会加一，所以除
          // system/tools 真变化（签名失效）外沿用第一次的输入，让在途任务跨轮存活。
          if (compaction && settings.budgetTokens > 0 && foldedCount === 0) {
            try {
              const systemPrompt = resolveBasePrompt(useLlmStore.getState().prompts[agentId]);
              const toolsJson = JSON.stringify(buildToolsFor(agentId)?.tools ?? []);
              const prior = asyncCompactionInputRef.current;
              const meterInput: CacheSafeSummaryInput =
                prior && prior.systemPrompt === systemPrompt && prior.toolsJson === toolsJson
                  ? { ...prior, systemPrompt, toolsJson }
                  : { systemPrompt, toolsJson, older: rows };
              asyncCompactionInputRef.current = meterInput;
              const ratio = estimateRowsTokens(rows) / settings.budgetTokens;
              compaction.meter(ratio, meterInput);
            } catch {
              /* 预取是旁路优化，失败不影响本轮历史 */
            }
          }

          return finalPrepared;
        } catch {
          return rows; // 压缩失败不阻断生成：按原样发送
        }
      },
      /**
       * 运行中插话（d.199）：每开一个工具轮取走队列里的正文，追加到本轮上下文末尾。
       * 队列只在内存、只属于这一轮；取走后如果这一轮收尾，剩下的由 onRunSettled 另起一轮。
       */
      drainSteer: () => {
        const queue = steerQueueOf(convId);
        const texts = queue.take();
        // 取走即减（d.227）：排队条要跟着真实队列走，不能只加不减
        if (texts.length > 0) setSteerPendingCount(queue.size());
        return texts;
      },
      /**
       * 主对话进度（d.214）：把「第几轮 / 正在执行哪个工具」写到内存表，输入区上方那行据此渲染。
       *
       * 只在本机展示，不上行；收口时（`onRunSettled`）统一清掉。
       */
      onProgress: (event) => recordTurnProgress(convId, event),
      /**
       * 上下文估算校准采样（d.215）：供应商报了提示 token 就记一条，
       * 再用新倍率刷新输入区那行用量——用户看到的是校准后的数字，
       * 不必自己去猜「估算偏了多少」。
       */
      onContextSample: (sample) => {
        recordContextSample(sample);
        refreshContextUsage();
      },
      /**
       * 上游瞬时错误自动重试（d.203.4.108）：把「正在自动重试」说给用户听。
       * 不说的话界面会像卡住，用户会点停止，把本来能自己缓过来的一轮掐掉。
       * 提示只发一次（下一次重试覆盖同一句），收口时的正常文案会把提示位覆盖掉。
       */
      onUpstreamRetry: ({ attempt, max, delayMs, reason }) => {
        const seconds = Math.max(1, Math.round(delayMs / 100) / 10);
        setSendNotice(
          `${reason}，${seconds} 秒后自动重试（第 ${attempt}/${max} 次）；不想等可以直接点停止。`,
          "info",
        );
      },
    };
    // 同步拿句柄（挂在 promise 上）：中断按钮不必等 fetchHistory/流完成
    signals.started();
    const run = runAgentMentions(convId, mentions, text, deps);
    const runs = (runsRef.current[convId] ??= new Set());
    runs.add(run);
    // 完成即摘除：卸载时 WS cleanup 据此判断是否还有「进行中流」需延迟 close（F1）
    run.then(
      () => {
        runs.delete(run);
        signals.settled();
        // d.244：离开聊天页时保留的这条连接，等全部流真收口后关掉——
        // 延后一个宏任务，让收尾帧（finish/agent_error）先落到发送队列上。
        if (unmountingRef.current && !Object.values(runsRef.current).some((s) => s.size > 0)) {
          setTimeout(() => {
            wsHandleRef.current?.close();
            wsHandleRef.current = null;
          }, 0);
        }
      },
      (e) => {
        runs.delete(run);
        // fetchHistory 失败等启动期错误：生成未开始，可见提示而非静默
        console.warn("智能体生成启动失败", e);
        setSendNotice("智能体生成启动失败，请稍后重试", "error");
        signals.fail("智能体生成启动失败，请稍后重试");
      },
    );
}

/** 中断当前会话所有在跑的执行（对应原 abortRuns）。 */
function abortCurrentRuns(host: ExecutionHost): void {
  const { setSendNotice, convId, runsRef } = host;

  for (const h of runsRef.current[convId] ?? []) h.abortAll();
  // 确认弹窗也要收掉：否则用户按了停止，弹窗还杵在屏幕上，
  // 闸门的 await 永不 resolve → 整轮挂死（设计 §4.4）。
  useHitlStore.getState().cancelAll("用户中断");
  // d.230：「停止」只停这一轮对话，后台作业不受影响。不说清的话，
  // 用户会以为全停了，回头发现构建还在跑、或者以为被杀了。
  // d.349：后台子代理同理——它们跑完还会把结论送回来，更要说清楚。
  const bgJobs = hasRunningPanelJobs();
  const bgAgents = activeSubagentJobCount();
  if (bgJobs || bgAgents > 0) {
    const parts: string[] = [];
    if (bgJobs) parts.push("后台还有作业在跑");
    if (bgAgents > 0) parts.push(`后台还有 ${bgAgents} 个子代理在跑`);
    setSendNotice(
      `已停止这一轮。${parts.join("，")}（这一轮的停止不影响它们）：作业在「后台作业」里逐条停，子代理在进度条上点「停止」；也可以让它们跑完、结论会自动送回来。`,
      "info",
    );
  }
}

/**
 * 会话执行引擎 hook：把「一轮执行」从界面组件中剥离出来，可被任意容器复用。
 */
export function useExecutionRunner(options: ExecutionRunnerOptions): ExecutionRunner {
  const hostRef = useRef(options.host);
  hostRef.current = options.host;
  const conversationIdRef = useRef(options.conversationId);
  conversationIdRef.current = options.conversationId;
  const onSealedRef = useRef(options.onSealed);
  onSealedRef.current = options.onSealed;

  const [runningCount, setRunningCount] = useState(0);
  const [error, setError] = useState<string | null>(null);

  const signalsRef = useRef<EngineSignals | null>(null);
  if (!signalsRef.current) {
    signalsRef.current = {
      started: () => {
        setRunningCount((n) => n + 1);
        setError(null);
      },
      settled: () => {
        setRunningCount((n) => Math.max(0, n - 1));
        onSealedRef.current?.({ conversationId: conversationIdRef.current });
      },
      fail: (message) => {
        setRunningCount((n) => Math.max(0, n - 1));
        setError(message);
      },
    };
  }

  const startRun = useCallback(
    (
      mentions: ExecutionMention[],
      text: string,
      taskId?: string,
      runAttachment?: TurnAttachment,
      roundWindow?: number,
      plainOutput?: boolean,
    ) => {
      runTurn(
        hostRef.current,
        signalsRef.current as EngineSignals,
        mentions,
        text,
        taskId,
        runAttachment,
        roundWindow,
        plainOutput,
      );
    },
    [],
  );

  const send = useCallback(
    (text: string, opts?: ExecutionSendOptions) => {
      startRun(opts?.mentions ?? [], text, opts?.taskId, opts?.attachment, opts?.roundWindow, opts?.plainOutput);
    },
    [startRun],
  );

  const stop = useCallback(() => {
    abortCurrentRuns(hostRef.current);
  }, []);

  const streaming = runningCount > 0;
  useEffect(() => {
    if (!streaming || typeof window === "undefined") return;
    const power = window.__heming_power;
    if (!power || typeof power.acquire !== "function") return;
    power.acquire("agent");
    return () => {
      try {
        power.release?.();
      } catch {
        /* 主进程可能已经退出，释放失败不影响 UI */
      }
    };
  }, [streaming]);

  return { startRun, send, stop, streaming, error };
}
