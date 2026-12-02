/**
 * 灵动岛状态中心。
 *
 * 职责只有三件：保存活动账本、按调度器算出快照、把远程动作派发到既有 store。
 * 所有「什么时候该展开」的克制规则在 `scheduler.ts`，这里不重复判断。
 */
import { create } from "zustand";
import {
  layoutIsland,
  mergeActivity,
  pruneExpired,
  shouldAutoExpand,
} from "../lib/island/scheduler.js";
import {
  DEFAULT_ISLAND_PREFERENCES,
  ISLAND_PREFERENCES_KEY,
  type IslandActivity,
  type IslandPreferences,
  type IslandPresentation,
  type IslandRemoteAction,
  type IslandSnapshot,
  turnUndoActivityId,
} from "../lib/island/types.js";
import { useHitlStore } from "./hitl.js";
import { useChatStore } from "./chat.js";
import { useLlmStore } from "./llm.js";
import { useUiStore } from "./ui.js";
import { useBlueprintStore } from "./blueprint.js";
import { getIslandControls } from "../lib/island/ctrlHooks.js";
import { undoTurnPaths } from "../lib/island/undo.js";

type IslandMutation = "insert" | "update";

interface IslandEnvironment {
  mainModalBlocking: boolean;
  viewportNarrow: boolean;
  theme: "light" | "dark";
  animationsPaused: boolean;
}

interface IslandState {
  activities: IslandActivity[];
  preferences: IslandPreferences;
  expanded: boolean;
  /** 手动折叠到 Minimal（视口窄或被用户收起）；新活动不会自动恢复。 */
  minimized: boolean;
  now: number;
  environment: IslandEnvironment;
  lastMutation: IslandMutation;
  snapshot: IslandSnapshot;

  upsertActivity: (activity: IslandActivity, now?: number) => void;
  dismissActivity: (id: string) => void;
  setPresentation: (presentation: IslandPresentation) => void;
  toggleExpanded: () => void;
  setExpanded: (expanded: boolean) => void;
  updatePreferences: (patch: Partial<IslandPreferences>) => void;
  setEnvironment: (patch: Partial<IslandEnvironment>) => void;
  /** P0 到达时按克制规则决定是否自动展开（由适配器在拿到 page/会话上下文后调用）。 */
  autoExpandForHitl: (context: {
    page: string;
    activeConversationId: string | null;
  }) => void;
  tick: (now?: number) => void;
  handleRemoteAction: (action: IslandRemoteAction) => void;
  resetForTests: () => void;
}

function storage(): Storage | null {
  try {
    if (typeof localStorage === "undefined") return null;
    return localStorage;
  } catch {
    return null;
  }
}

/** 只接受完整合法的偏好对象，逐字段校验后再合并默认值。 */
export function readStoredPreferences(): IslandPreferences {
  const raw = (() => {
    try {
      return storage()?.getItem(ISLAND_PREFERENCES_KEY) ?? null;
    } catch {
      return null;
    }
  })();
  if (!raw) return { ...DEFAULT_ISLAND_PREFERENCES };
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) return { ...DEFAULT_ISLAND_PREFERENCES };
    const record = parsed as Record<string, unknown>;
    const desktopMode = record.desktopMode;
    const motionStyle = record.motionStyle;
    return {
      enabledInApp:
        typeof record.enabledInApp === "boolean"
          ? record.enabledInApp
          : DEFAULT_ISLAND_PREFERENCES.enabledInApp,
      desktopMode:
        desktopMode === "auto-handoff" || desktopMode === "always-on" || desktopMode === "off"
          ? desktopMode
          : DEFAULT_ISLAND_PREFERENCES.desktopMode,
      motionStyle:
        motionStyle === "editorial" || motionStyle === "spring"
          ? motionStyle
          : DEFAULT_ISLAND_PREFERENCES.motionStyle,
      autoExpandHitlOnDesktop:
        typeof record.autoExpandHitlOnDesktop === "boolean"
          ? record.autoExpandHitlOnDesktop
          : DEFAULT_ISLAND_PREFERENCES.autoExpandHitlOnDesktop,
      dndMode:
        typeof record.dndMode === "boolean"
          ? record.dndMode
          : DEFAULT_ISLAND_PREFERENCES.dndMode,
    };
  } catch {
    return { ...DEFAULT_ISLAND_PREFERENCES };
  }
}

function writeStoredPreferences(preferences: IslandPreferences): void {
  try {
    storage()?.setItem(ISLAND_PREFERENCES_KEY, JSON.stringify(preferences));
  } catch {
    /* 存不下就只在本次会话生效 */
  }
}

function detectTheme(): "light" | "dark" {
  try {
    return document.documentElement.dataset.theme === "dark" ? "dark" : "light";
  } catch {
    return "light";
  }
}

function detectAnimationsPaused(): boolean {
  try {
    return typeof window.matchMedia === "function"
      ? window.matchMedia("(prefers-reduced-motion: reduce)").matches
      : false;
  } catch {
    return false;
  }
}

function detectViewportNarrow(): boolean {
  try {
    return typeof window.matchMedia === "function"
      ? window.matchMedia("(max-width: 560px)").matches
      : false;
  } catch {
    return false;
  }
}

interface ComputeInput {
  activities: readonly IslandActivity[];
  preferences: IslandPreferences;
  expanded: boolean;
  minimized: boolean;
  now: number;
  environment: IslandEnvironment;
}

function computeSnapshot(input: ComputeInput): IslandSnapshot {
  const layout = layoutIsland({
    activities: input.activities,
    now: input.now,
    expanded: input.expanded,
    minimized: input.minimized,
    viewportNarrow: input.environment.viewportNarrow,
    dndMode: input.preferences.dndMode,
  });
  return {
    presentation: layout.presentation,
    primary: layout.primary,
    secondary: layout.secondary,
    queuedCount: layout.queuedCount,
    mainModalBlocking: input.environment.mainModalBlocking,
    theme: input.environment.theme,
    animationsPaused: input.environment.animationsPaused,
  };
}

const initialPreferences = readStoredPreferences();
const initialEnvironment: IslandEnvironment = {
  mainModalBlocking: false,
  viewportNarrow: detectViewportNarrow(),
  theme: detectTheme(),
  animationsPaused: detectAnimationsPaused(),
};

export const useIslandStore = create<IslandState>((set, get) => {
  /** 统一入口：改任意字段后按最新组合重算快照，避免各处手写一致性。 */
  const patch = (partial: Partial<IslandState>): void => {
    set((state) => {
      const next = { ...state, ...partial };
      // 活动消失（裁决/过期）时连展开态一起收口，否则下一个活动会凭空弹开。
      const activeCount = layoutIsland({
        activities: next.activities,
        now: next.now,
        expanded: false,
        minimized: false,
        viewportNarrow: next.environment.viewportNarrow,
        dndMode: next.preferences.dndMode,
      }).activeCount;
      const expanded = activeCount === 0 ? false : next.expanded;
      const minimized = activeCount === 0 ? false : next.minimized;
      return {
        ...partial,
        expanded,
        minimized,
        snapshot: computeSnapshot({
          activities: next.activities,
          preferences: next.preferences,
          expanded,
          minimized,
          now: next.now,
          environment: next.environment,
        }),
      };
    });
  };

  /** 当前会话的智能体：岛内切模型时写 bindings 的目标。 */
  const activeAgentId = (): string | null => {
    const conversationId = useUiStore.getState().activeConversationId;
    if (!conversationId) return null;
    return (
      useChatStore.getState().conversations.find((conversation) => conversation.id === conversationId)
        ?.agent.id ?? null
    );
  };

  /**
   * 岛内撤回：调 `file_undo` 桥，成功项从活动里移除；全部撤回完再收口。
   * 失败项保留在活动上，用户能继续逐项重试（失败原因由卡片呈现）。
   */
  const undoIslandPaths = async (
    targetPaths: readonly string[],
    conversationId?: string,
  ): Promise<void> => {
    const existing = get().activities.find(
      (activity): activity is Extract<IslandActivity, { kind: "turn-undo" }> => activity.kind === "turn-undo",
    );
    const target = conversationId ?? existing?.conversationId;
    if (!target || targetPaths.length === 0) return;

    const result = await undoTurnPaths(target, targetPaths);
    const succeeded = new Set(result.ok.map((item) => item.path));
    if (succeeded.size === 0) return;

    const current = get().activities.find(
      (activity): activity is Extract<IslandActivity, { kind: "turn-undo" }> =>
        activity.id === turnUndoActivityId(target),
    );
    if (!current || current.kind !== "turn-undo") return;

    const remaining = current.paths.filter((path) => !succeeded.has(path));
    if (remaining.length === 0) {
      get().dismissActivity(current.id);
      return;
    }
    get().upsertActivity({ ...current, paths: remaining });
  };

  return {
    activities: [],
    preferences: initialPreferences,
    expanded: false,
    minimized: false,
    now: Date.now(),
    environment: initialEnvironment,
    lastMutation: "update",
    snapshot: computeSnapshot({
      activities: [],
      preferences: initialPreferences,
      expanded: false,
      minimized: false,
      now: Date.now(),
      environment: initialEnvironment,
    }),

    upsertActivity: (activity, now = Date.now()) => {
      const { activities } = get();
      const merged = mergeActivity(activities, activity);
      patch({
        activities: merged.activities,
        lastMutation: merged.mutation,
        now,
        // 之前手动折叠过：P0 到达仍然立刻展开（安全优先），其余保持折叠。
        ...(activity.priority === 0 ? { minimized: false } : {}),
      });
    },

    dismissActivity: (id) => {
      const { activities } = get();
      const next = activities.filter((activity) => activity.id !== id);
      if (next.length === activities.length) return;
      patch({ activities: next, now: Date.now() });
    },

    setPresentation: (presentation) => {
      const state = get();
      if (state.snapshot.presentation === "dormant") return;
      patch({
        expanded: presentation === "expanded",
        minimized: presentation === "minimal" || presentation === "dormant",
        now: Date.now(),
      });
    },

    toggleExpanded: () => {
      const { snapshot, expanded, minimized } = get();
      if (snapshot.primary === null) return;
      const nextOpen = !expanded || minimized;
      patch({ expanded: nextOpen, minimized: false, now: Date.now() });
    },

    setExpanded: (expanded) => {
      patch({
        expanded,
        minimized: expanded ? false : get().minimized,
        now: Date.now(),
      });
    },

    updatePreferences: (partial) => {
      const next = { ...get().preferences, ...partial };
      writeStoredPreferences(next);
      patch({ preferences: next, now: Date.now() });
    },

    setEnvironment: (partial) => {
      const current = get().environment;
      const next = { ...current, ...partial };
      if (
        current.mainModalBlocking === next.mainModalBlocking &&
        current.viewportNarrow === next.viewportNarrow &&
        current.theme === next.theme &&
        current.animationsPaused === next.animationsPaused
      ) {
        return;
      }
      patch({ environment: next, now: Date.now() });
    },

    autoExpandForHitl: (context) => {
      const state = get();
      const allow = shouldAutoExpand(state.snapshot.primary, {
        page: context.page,
        activeConversationId: context.activeConversationId,
        mainModalBlocking: state.environment.mainModalBlocking,
        dndMode: state.preferences.dndMode,
      });
      if (!allow) return;
      patch({ expanded: true, minimized: false, now: Date.now() });
    },

    tick: (now = Date.now()) => {
      const state = get();
      const pruned = pruneExpired(state.activities, now);
      if (pruned === state.activities && now === state.now) return;
      patch({ activities: [...pruned], now });
    },

    handleRemoteAction: (action) => {
      switch (action.type) {
        case "island:dismiss":
          get().dismissActivity(action.activityId);
          return;
        case "hitl:decide":
          useHitlStore.getState().decide({
            requestId: action.requestId,
            verdicts: action.verdicts,
          });
          return;
        case "nav:open-conversation":
          useUiStore.getState().openConversation(action.conversationId);
          return;
        case "nav:open-team":
          // 2.0 没有旧 team 页面：直接打开团队与好友浮窗。
          useBlueprintStore.getState().openModal("team");
          return;
        case "nav:open-blueprint": {
          const blueprint = useBlueprintStore.getState();
          blueprint.closeOverlay();
          blueprint.closeModal();
          if (action.nodeId) blueprint.openDossier(action.nodeId);
          else blueprint.select(null);
          return;
        }
        case "nav:open-board": {
          const blueprint = useBlueprintStore.getState();
          blueprint.setBoardExpanded(true);
          return;
        }
        case "nav:open-dialogue": {
          const blueprint = useBlueprintStore.getState();
          blueprint.openOverlay("conversation");
          return;
        }
        case "blueprint:nudge": {
          const blueprint = useBlueprintStore.getState();
          void blueprint.nudge(action.nodeId).then((result) => {
            if (!result.ok) blueprint.pushNotice(result.message, "quiet");
          });
          return;
        }
        case "blueprint:seal": {
          const blueprint = useBlueprintStore.getState();
          void blueprint.reviewNode(action.nodeId, "accept").then((result) => {
            if (!result.ok) blueprint.pushNotice(result.message, "quiet");
          });
          return;
        }
        case "radar:split-worktree": {
          const blueprint = useBlueprintStore.getState();
          void blueprint.splitWorktree(action.nodeId).then((result) => {
            if (!result.ok) blueprint.pushNotice(result.message, "quiet");
          });
          return;
        }
        case "quick-add-card": {
          const blueprint = useBlueprintStore.getState();
          const offset = (blueprint.nodes.length % 6) * 28;
          void blueprint
            .createNode({
              kind: "work",
              title: action.title,
              x: 240 + offset,
              y: 180 + offset,
              ...(action.summary ? { summary: action.summary } : {}),
            })
            .then((node) => {
              if (node) blueprint.pushNotice(`已存入「${node.title}」`, "quiet");
            });
          return;
        }
        case "island:screen-capture":
          return;
        case "island:screen-capture-result": {
          void import("../lib/blueprint/screenCaptureAgent.js").then(({ analyzeScreenCaptureAndAct }) =>
            analyzeScreenCaptureAndAct({
              ocrText: action.ocrText,
              imageDataUrl: action.imageDataUrl,
              capturedAt: action.capturedAt,
              error: action.error,
            }),
          );
          return;
        }
        case "turn:abort": {
          const conversationId = action.conversationId ?? useUiStore.getState().activeConversationId;
          const abort = getIslandControls().abort;
          if (conversationId && abort) abort(conversationId);
          return;
        }
        case "turn:compact": {
          const conversationId = action.conversationId ?? useUiStore.getState().activeConversationId;
          const compact = getIslandControls().compact;
          if (conversationId && compact) compact(conversationId);
          return;
        }
        case "turn:undo-all":
          void undoIslandPaths(action.paths, action.conversationId);
          return;
        case "turn:undo-one":
          void undoIslandPaths([action.path], action.conversationId);
          return;
        case "model:switch": {
          const agentId = action.agentId ?? activeAgentId();
          if (!agentId) return;
          useLlmStore.getState().setBinding(agentId, action.profileId);
          // 切完模型后额度/限流提醒立即收口：它的事实基础已经不存在了。
          for (const activity of [...get().activities]) {
            if (activity.kind === "model-alert" && (!activity.agentId || activity.agentId === agentId)) {
              get().dismissActivity(activity.id);
            }
          }
          return;
        }
        default: {
          const never: never = action;
          void never;
        }
      }
    },

    resetForTests: () => {
      try {
        storage()?.removeItem(ISLAND_PREFERENCES_KEY);
      } catch {
        /* 同 write */
      }
      const preferences = { ...DEFAULT_ISLAND_PREFERENCES };
      const environment: IslandEnvironment = {
        mainModalBlocking: false,
        viewportNarrow: false,
        theme: "light",
        animationsPaused: false,
      };
      set({
        activities: [],
        preferences,
        expanded: false,
        minimized: false,
        now: Date.now(),
        environment,
        lastMutation: "update",
        snapshot: computeSnapshot({
          activities: [],
          preferences,
          expanded: false,
          minimized: false,
          now: Date.now(),
          environment,
        }),
      });
    },
  };
});

/** 常用选择器：组件只订阅快照本身，活动账本变化不会引起额外渲染。 */
export function useIslandSnapshot(): IslandSnapshot {
  return useIslandStore((state) => state.snapshot);
}

export function useIslandPreferences(): IslandPreferences {
  return useIslandStore((state) => state.preferences);
}
