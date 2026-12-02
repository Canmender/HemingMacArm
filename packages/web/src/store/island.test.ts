/**
 * 灵动岛状态中心：活动账本合并、快照收口、偏好持久化与远程动作派发。
 *
 * 调度规则本身在 `scheduler.test.ts`，这里只验证 store 这层的三件事：
 * 1. 任何一次写入都要重新算快照，不能出现「账本变了、顶栏没变」；
 * 2. 活动清空时展开/折叠必须一起收口，否则下一个活动会凭空弹开；
 * 3. 偏好落 localStorage、远程动作派发到既有 store。
 */
import { beforeEach, describe, expect, it } from "vitest";

import {
  ISLAND_PREFERENCES_KEY,
  type IslandHitlActivity,
  type IslandJobReadyActivity,
  type IslandTurnProgressActivity,
} from "../lib/island/types.js";
import { useIslandStore } from "./island.js";
import { useBlueprintStore } from "./blueprint.js";

const AT = 1_700_000_000_000;

function turnProgress(
  overrides: Partial<IslandTurnProgressActivity> = {},
): IslandTurnProgressActivity {
  return {
    kind: "turn-progress",
    id: "turn-progress:c1",
    priority: 2,
    createdAt: AT,
    ttlMs: null,
    conversationId: "c1",
    conversationLabel: "会话一",
    round: 3,
    phase: "tool",
    toolName: "file_grep",
    startedAt: AT,
    subagentRunningCount: 0,
    subagentQueuedCount: 0,
    ...overrides,
  };
}

function hitl(overrides: Partial<IslandHitlActivity> = {}): IslandHitlActivity {
  return {
    kind: "hitl",
    id: "hitl:req-1",
    priority: 0,
    createdAt: AT,
    ttlMs: null,
    requestId: "req-1",
    agentName: "审批官",
    conversationId: "c1",
    conversationLabel: "会话一",
    calls: [],
    previews: {},
    ...overrides,
  };
}

function jobReady(overrides: Partial<IslandJobReadyActivity> = {}): IslandJobReadyActivity {
  return {
    kind: "job-ready",
    id: "job-ready:c1",
    priority: 3,
    createdAt: AT,
    ttlMs: 8000,
    conversationId: "c1",
    conversationLabel: "会话一",
    readyCount: 1,
    ...overrides,
  };
}

beforeEach(() => {
  useIslandStore.getState().resetForTests();
});

describe("灵动岛 store", () => {
  it("插入活动后主槽立即出现，未展开时呈 compact", () => {
    useIslandStore.getState().upsertActivity(turnProgress(), AT);

    const state = useIslandStore.getState();
    expect(state.activities).toHaveLength(1);
    expect(state.lastMutation).toBe("insert");
    expect(state.snapshot.primary?.id).toBe("turn-progress:c1");
    expect(state.snapshot.presentation).toBe("compact");
  });

  it("同 id 活动按 id 合并：保留首次 createdAt，只原地刷新", () => {
    useIslandStore.getState().upsertActivity(turnProgress({ round: 1 }), AT);
    useIslandStore.getState().upsertActivity(turnProgress({ round: 4 }), AT + 500);

    const state = useIslandStore.getState();
    expect(state.activities).toHaveLength(1);
    expect(state.lastMutation).toBe("update");
    const activity = state.activities[0];
    expect(activity?.createdAt).toBe(AT);
    if (activity?.kind !== "turn-progress") return;
    expect(activity.round).toBe(4);
  });

  it("P0 优先级最高：抢占主槽，原主槽降级成副槽", () => {
    useIslandStore.getState().upsertActivity(turnProgress(), AT);
    useIslandStore.getState().upsertActivity(hitl(), AT + 1);

    const snapshot = useIslandStore.getState().snapshot;
    expect(snapshot.primary?.kind).toBe("hitl");
    expect(snapshot.primary?.id).toBe("hitl:req-1");
    expect(snapshot.secondary?.id).toBe("turn-progress:c1");
  });

  it("手动收起后 P0 到达仍会解除折叠（安全优先）", () => {
    useIslandStore.getState().upsertActivity(turnProgress(), AT);
    useIslandStore.getState().setPresentation("minimal");
    expect(useIslandStore.getState().minimized).toBe(true);

    useIslandStore.getState().upsertActivity(hitl(), AT + 1);
    expect(useIslandStore.getState().minimized).toBe(false);
    expect(useIslandStore.getState().snapshot.presentation).toBe("compact");
  });

  it("最后一条活动消失时展开态一并收口，快照回到 dormant", () => {
    useIslandStore.getState().upsertActivity(turnProgress(), AT);
    useIslandStore.getState().setExpanded(true);
    expect(useIslandStore.getState().snapshot.presentation).toBe("expanded");

    useIslandStore.getState().dismissActivity("turn-progress:c1");
    const state = useIslandStore.getState();
    expect(state.activities).toHaveLength(0);
    expect(state.expanded).toBe(false);
    expect(state.minimized).toBe(false);
    expect(state.snapshot.presentation).toBe("dormant");
  });

  it("dismiss 不存在的 id 是空操作，不触发快照重算", () => {
    useIslandStore.getState().upsertActivity(turnProgress(), AT);
    const before = useIslandStore.getState().snapshot;
    useIslandStore.getState().dismissActivity("nope");
    expect(useIslandStore.getState().snapshot).toBe(before);
  });

  it("tick 会清掉超过 ttl 的活动", () => {
    useIslandStore.getState().upsertActivity(jobReady(), AT);
    expect(useIslandStore.getState().activities).toHaveLength(1);

    useIslandStore.getState().tick(AT + 8_500);
    expect(useIslandStore.getState().activities).toHaveLength(0);
  });

  it("环境事实未变化时不重算快照（避免无意义渲染）", () => {
    const before = useIslandStore.getState();
    useIslandStore.getState().setEnvironment({
      theme: before.environment.theme,
      viewportNarrow: before.environment.viewportNarrow,
      animationsPaused: before.environment.animationsPaused,
      mainModalBlocking: before.environment.mainModalBlocking,
    });
    expect(useIslandStore.getState().snapshot).toBe(before.snapshot);
  });

  it("偏好写入 localStorage，resetForTests 清干净", () => {
    useIslandStore.getState().updatePreferences({ dndMode: true, motionStyle: "spring" });

    expect(useIslandStore.getState().preferences.dndMode).toBe(true);
    const raw = localStorage.getItem(ISLAND_PREFERENCES_KEY);
    expect(raw).not.toBeNull();
    expect(JSON.parse(raw as string).motionStyle).toBe("spring");

    useIslandStore.getState().resetForTests();
    expect(localStorage.getItem(ISLAND_PREFERENCES_KEY)).toBeNull();
    expect(useIslandStore.getState().preferences.dndMode).toBe(false);
  });

  it("勿扰模式只让 P0 进岛，其余活动被压掉", () => {
    useIslandStore.getState().updatePreferences({ dndMode: true });
    useIslandStore.getState().upsertActivity(turnProgress(), AT);
    expect(useIslandStore.getState().snapshot.presentation).toBe("dormant");

    useIslandStore.getState().upsertActivity(hitl(), AT + 1);
    expect(useIslandStore.getState().snapshot.primary?.kind).toBe("hitl");
  });

  it("远程 dismiss 动作按 activityId 撤下活动", () => {
    useIslandStore.getState().upsertActivity(turnProgress(), AT);
    useIslandStore
      .getState()
      .handleRemoteAction({ type: "island:dismiss", activityId: "turn-progress:c1" });
    expect(useIslandStore.getState().activities).toHaveLength(0);
  });

  it("远程导航动作打开 2.0 团队浮窗", () => {
    useIslandStore.getState().handleRemoteAction({ type: "nav:open-team" });
    expect(useBlueprintStore.getState().modal).toBe("team");
  });
});
