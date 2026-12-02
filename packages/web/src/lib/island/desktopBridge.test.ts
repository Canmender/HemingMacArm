import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";

import type { HitlCall } from "../hitl/types.js";
import type {
  IslandHitlActivity,
  IslandModelAlertActivity,
  IslandTeamActivity,
  IslandTurnUndoActivity,
} from "./types.js";
import {
  installIslandDesktopBridge,
  toIslandDesktopActivity,
  toIslandDesktopSnapshot,
} from "./desktopBridge.js";
import { useIslandStore } from "../../store/island.js";
import { useLlmStore } from "../../store/llm.js";

function hitlCall(overrides: Partial<HitlCall> & { id: string }): HitlCall {
  return {
    name: "file_write",
    argsJson: "{}",
    displayName: "写入文件",
    risk: "write",
    summary: "更新组件",
    source: "agent",
    ...overrides,
  } as HitlCall;
}

function hitlActivity(overrides: Partial<IslandHitlActivity> = {}): IslandHitlActivity {
  const calls = overrides.calls ?? [hitlCall({ id: "c1" })];
  return {
    kind: "hitl",
    id: "hitl:req-1",
    priority: 0,
    createdAt: Date.now(),
    ttlMs: null,
    requestId: "req-1",
    agentName: "小鸣",
    conversationId: "conv-1",
    conversationLabel: "设计稿评审",
    calls,
    previews: {},
    ...overrides,
  };
}

const NOW = 1_700_000_000_000;

beforeEach(() => {
  useIslandStore.getState().resetForTests();
});

afterEach(() => {
  delete (window as Window & { __heming_island?: unknown }).__heming_island;
  vi.restoreAllMocks();
});

describe("toIslandDesktopSnapshot", () => {
  it("把 store 快照压成跨进程序列，无活动时是 dormant", () => {
    const state = useIslandStore.getState();
    const wire = toIslandDesktopSnapshot({ snapshot: state.snapshot, now: state.now });
    expect(wire).toMatchObject({
      presentation: "dormant",
      primary: null,
      secondary: null,
      queuedCount: 0,
      mainModalBlocking: false,
    });
    expect(typeof wire.theme).toBe("string");
  });

  it("HITL：calls ≤ 8、diff ≤ 8 行，tone 用 danger（岛窗据此上色）", () => {
    const calls = Array.from({ length: 10 }, (_, index) => hitlCall({ id: `c${index}` }));
    const activity = hitlActivity({
      calls,
      previews: {
        c0: {
          kind: "edit",
          path: "D:\\Heming\\packages\\web\\src\\App.tsx",
          added: 3,
          removed: 1,
          truncated: false,
          lines: Array.from({ length: 12 }, (_, index) => ({
            kind: index === 0 ? "add" : index === 1 ? "del" : "ctx",
            text: `line ${index}`,
          })),
        },
      },
    });
    const wire = toIslandDesktopActivity(activity, NOW);
    expect(wire.kind).toBe("hitl");
    expect(wire.tone).toBe("danger");
    expect(wire.label).toContain("待审批");
    expect(wire.hitl?.requestId).toBe("req-1");
    expect(wire.hitl?.calls).toHaveLength(8);
    expect(wire.hitl?.diff?.lines).toHaveLength(8);
    expect(wire.hitl?.diff?.lines[0].sign).toBe("+");
    expect(wire.hitl?.diff?.lines[1].sign).toBe("-");
  });

  it("撤回卡只带文件名，不把绝对路径送到悬浮窗", () => {
    const activity: IslandTurnUndoActivity = {
      kind: "turn-undo",
      id: "turn-undo:conv-1",
      priority: 3,
      createdAt: NOW,
      ttlMs: 12000,
      conversationId: "conv-1",
      paths: ["D:\\Heming\\packages\\web\\src\\components\\TopBar.tsx", "/tmp/a.ts"],
    };
    const wire = toIslandDesktopActivity(activity, NOW);
    expect(wire.undo?.paths).toHaveLength(2);
    // 展示层只给文件名（460px 画布塞不下绝对路径）；撤回动作仍需要完整路径，故 undo.paths 保留原值。
    expect(wire.meta).toEqual(["TopBar.tsx", "a.ts"]);
    expect(wire.title).toContain("2 个文件");
    expect(wire.undo?.paths[0]).toContain("TopBar.tsx");
  });

  it("2.0 团队脉搏保留细分 kind 与结构化字段", () => {
    const activity: IslandTeamActivity = {
      kind: "team",
      id: "delivery:team-1:node-1:proof",
      priority: 1,
      createdAt: NOW,
      ttlMs: 6000,
      eventType: "review_pending",
      taskId: "delivery:team-1:node-1:proof",
      title: "沈迟 交了新的交付",
      summary: "#W-03 等你落印",
      v2Kind: "work-submitted",
      delivery: { actorName: "沈迟", nodeCode: "#W-03", nodeId: "node-1", sourcePlatform: "cursor" },
    };
    const wire = toIslandDesktopActivity(activity, NOW);
    expect(wire.kind).toBe("work-submitted");
    expect(wire.delivery).toEqual({
      actorName: "沈迟",
      nodeCode: "#W-03",
      nodeId: "node-1",
      sourcePlatform: "cursor",
    });
    expect(wire.team?.taskId).toBe(activity.taskId);
  });

  it("模型提醒带上绑定与候选（≤ 5 项），供岛窗单选切换", () => {
    useLlmStore.setState({
      profiles: Array.from({ length: 7 }, (_, index) => ({
        id: `p${index}`,
        label: `配置 ${index}`,
        model: `model-${index}`,
      })),
      bindings: { "agent-1": "p2" },
    } as never);
    const activity: IslandModelAlertActivity = {
      kind: "model-alert",
      id: "model-alert:rate_limit:agent-1",
      priority: 1,
      createdAt: NOW,
      ttlMs: null,
      reason: "rate_limit",
      currentModelLabel: "配置 2",
      message: "429 too many requests",
      agentId: "agent-1",
    };
    const wire = toIslandDesktopActivity(activity, NOW);
    expect(wire.model?.agentId).toBe("agent-1");
    expect(wire.model?.boundId).toBe("p2");
    expect(wire.model?.choices).toHaveLength(5);
    expect(wire.note).toContain("429");
  });
});

describe("installIslandDesktopBridge", () => {
  function fakeBridge() {
    const snapshots: unknown[] = [];
    const preferences: unknown[] = [];
    let remote: ((action: unknown) => void) | null = null;
    let removed = false;
    const bridge = {
      pushSnapshot: (snapshot: unknown) => snapshots.push(snapshot),
      onRemoteAction: (callback: (action: unknown) => void) => {
        remote = callback;
        return () => {
          removed = true;
          remote = null;
        };
      },
      setPreferences: (next: unknown) => preferences.push(next),
      getPreferences: async () => ({ desktopMode: "auto-handoff" }),
    };
    return {
      bridge,
      snapshots,
      preferences,
      dispatch: (action: unknown) => remote?.(action),
      removed: () => removed,
      hasListener: () => remote !== null,
    };
  }

  it("没有 __heming_island 时是 no-op（浏览器/形态 A 不受影响）", () => {
    const cleanup = installIslandDesktopBridge();
    useIslandStore.getState().upsertActivity(hitlActivity());
    expect(useIslandStore.getState().activities).toHaveLength(1);
    cleanup();
  });

  it("安装即推送快照与偏好，活动变化继续推；动作回灌到 handleRemoteAction", () => {
    const env = fakeBridge();
    (window as Window & { __heming_island?: unknown }).__heming_island = env.bridge;

    const cleanup = installIslandDesktopBridge();
    expect(env.snapshots.length).toBe(1);
    expect(env.preferences.at(-1)).toMatchObject({ desktopMode: "auto-handoff" });

    useIslandStore.getState().upsertActivity(hitlActivity());
    expect(env.snapshots.length).toBe(2);
    const latest = env.snapshots.at(-1) as { primary: { kind: string } };
    expect(latest.primary.kind).toBe("hitl");

    env.dispatch({ type: "island:dismiss", activityId: "hitl:req-1" });
    expect(useIslandStore.getState().activities).toHaveLength(0);

    cleanup();
    expect(env.removed()).toBe(true);
    expect(env.hasListener()).toBe(false);
    const before = env.snapshots.length;
    useIslandStore.getState().upsertActivity(hitlActivity({ id: "hitl:req-2", requestId: "req-2" }));
    expect(env.snapshots.length).toBe(before);
  });

  it("偏好变化才重新推 setPreferences（避免每帧 IPC）", () => {
    const env = fakeBridge();
    (window as Window & { __heming_island?: unknown }).__heming_island = env.bridge;
    const cleanup = installIslandDesktopBridge();
    const baseline = env.preferences.length;
    useIslandStore.getState().updatePreferences({ dndMode: true });
    expect(env.preferences.length).toBe(baseline + 1);
    expect(env.preferences.at(-1)).toMatchObject({ desktopMode: "auto-handoff" });
    cleanup();
  });
});
