import { describe, expect, it } from "vitest";

import {
  ISLAND_MAX_ACTIVITIES,
  layoutIsland,
  mergeActivity,
  pruneExpired,
  shouldAutoExpand,
  sortActivities,
  trimActivities,
  type IslandLayoutInput,
} from "./scheduler.js";
import type {
  IslandActivity,
  IslandContextWarnActivity,
  IslandHitlActivity,
  IslandJobReadyActivity,
  IslandModelAlertActivity,
  IslandTeamActivity,
  IslandTurnProgressActivity,
  IslandTurnUndoActivity,
} from "./types.js";

const AT = 1_700_000_000_000;

function hitl(overrides: Partial<IslandHitlActivity> = {}): IslandHitlActivity {
  return {
    kind: "hitl",
    id: "hitl:r1",
    priority: 0,
    createdAt: AT,
    ttlMs: null,
    requestId: "r1",
    agentName: "小鸣",
    conversationId: "c1",
    conversationLabel: "会话一",
    calls: [],
    previews: {},
    ...overrides,
  };
}

function team(overrides: Partial<IslandTeamActivity> = {}): IslandTeamActivity {
  return {
    kind: "team",
    id: "team:t1:assigned",
    priority: 1,
    createdAt: AT,
    ttlMs: 6000,
    eventType: "assigned",
    taskId: "t1",
    title: "整理对标拆解",
    ...overrides,
  };
}

function modelAlert(overrides: Partial<IslandModelAlertActivity> = {}): IslandModelAlertActivity {
  return {
    kind: "model-alert",
    id: "model-alert:rate_limit",
    priority: 1,
    createdAt: AT,
    ttlMs: null,
    reason: "rate_limit",
    currentModelLabel: "deepseek-v4",
    message: "请求过快，稍后重试",
    ...overrides,
  };
}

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

function turnUndo(overrides: Partial<IslandTurnUndoActivity> = {}): IslandTurnUndoActivity {
  return {
    kind: "turn-undo",
    id: "turn-undo:c1",
    priority: 3,
    createdAt: AT,
    ttlMs: 12_000,
    conversationId: "c1",
    paths: ["src/a.ts"],
    ...overrides,
  };
}

function contextWarn(overrides: Partial<IslandContextWarnActivity> = {}): IslandContextWarnActivity {
  return {
    kind: "context-warn",
    id: "context-warn:c1",
    priority: 3,
    createdAt: AT,
    ttlMs: 8000,
    conversationId: "c1",
    level: "warn",
    used: 84_000,
    budget: 100_000,
    ratio: 0.84,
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
    readyCount: 2,
    ...overrides,
  };
}

function layout(
  activities: readonly IslandActivity[],
  overrides: Partial<Omit<IslandLayoutInput, "activities">> = {},
) {
  return layoutIsland({
    activities,
    now: AT + 1000,
    expanded: false,
    minimized: false,
    viewportNarrow: false,
    dndMode: false,
    ...overrides,
  });
}

describe("灵动岛仲裁（§4.3 五档优先级）", () => {
  it("没有活动就是 dormant，主副槽都为空", () => {
    const result = layout([]);
    expect(result.presentation).toBe("dormant");
    expect(result.primary).toBeNull();
    expect(result.secondary).toBeNull();
    expect(result.queuedCount).toBe(0);
  });

  it("只有轮次活动时是 compact，主槽就是它", () => {
    const result = layout([turnProgress()]);
    expect(result.presentation).toBe("compact");
    expect(result.primary?.id).toBe("turn-progress:c1");
    expect(result.secondary).toBeNull();
    expect(result.queuedCount).toBe(0);
  });

  it("P0 抢主槽，原主槽降到副槽（不消失）", () => {
    const result = layout([turnProgress(), hitl()]);
    expect(result.primary?.kind).toBe("hitl");
    expect(result.secondary?.id).toBe("turn-progress:c1");
    expect(result.queuedCount).toBe(0);
    expect(result.activeCount).toBe(2);
  });

  it("主槽不是 P0 时不出副槽，其余活动计入排队数", () => {
    const result = layout([team(), turnProgress()]);
    expect(result.primary?.kind).toBe("team");
    expect(result.secondary).toBeNull();
    expect(result.queuedCount).toBe(1);
  });

  it("同档内更新的活动排前面", () => {
    const older = turnProgress({ id: "turn-progress:c1", conversationId: "c1", createdAt: AT });
    const newer = turnProgress({
      id: "turn-progress:c2",
      conversationId: "c2",
      createdAt: AT + 500,
    });
    expect(layout([older, newer]).primary?.id).toBe("turn-progress:c2");
  });

  it("同档同时间按 id 稳定排序，不来回抖", () => {
    const a = turnProgress({ id: "turn-progress:a" });
    const b = turnProgress({ id: "turn-progress:b" });
    expect(layout([b, a]).primary?.id).toBe("turn-progress:a");
    expect(layout([a, b]).primary?.id).toBe("turn-progress:a");
  });

  it("勿扰模式只保留 P0，P1/P2 全部让位", () => {
    const result = layout([team(), turnProgress(), hitl()], { dndMode: true });
    expect(result.primary?.kind).toBe("hitl");
    expect(result.activeCount).toBe(1);
    expect(result.secondary).toBeNull();
    expect(result.queuedCount).toBe(0);
  });

  it("勿扰模式下没有 P0 就回到 dormant", () => {
    expect(layout([team(), turnProgress()], { dndMode: true }).presentation).toBe("dormant");
  });

  it("Ttl 到期的活动不再占槽", () => {
    expect(layout([turnUndo()], { now: AT + 13_000 }).presentation).toBe("dormant");
    expect(layout([contextWarn()], { now: AT + 9000 }).presentation).toBe("dormant");
    expect(layout([jobReady()], { now: AT + 9000 }).presentation).toBe("dormant");
  });

  it("常驻活动（Ttl=null）不会自己消失", () => {
    const result = layout([turnProgress()], { now: AT + 60 * 60 * 1000 });
    expect(result.presentation).toBe("compact");
  });

  it("窄屏静息形态是 minimal", () => {
    expect(layout([turnProgress()], { viewportNarrow: true }).presentation).toBe("minimal");
  });

  it("窄屏点开后仍是 expanded（否则卡片永远读不到）", () => {
    const result = layout([turnProgress()], { viewportNarrow: true, expanded: true });
    expect(result.presentation).toBe("expanded");
  });

  it("手动折叠到 minimal，但点开优先", () => {
    expect(layout([turnProgress()], { minimized: true }).presentation).toBe("minimal");
    expect(layout([turnProgress()], { minimized: true, expanded: true }).presentation).toBe(
      "expanded",
    );
  });

  it("没有活动时展开/折叠标记不生效", () => {
    expect(layout([], { expanded: true }).presentation).toBe("dormant");
    expect(layout([], { minimized: true }).presentation).toBe("dormant");
  });
});

describe("活动合并与淘汰", () => {
  it("同 id 更新保留首次 createdAt，且标记为 update（不重播入场）", () => {
    const merged = mergeActivity([turnProgress()], turnProgress({ round: 4, createdAt: AT + 9000 }));
    expect(merged.mutation).toBe("update");
    expect(merged.activities).toHaveLength(1);
    expect(merged.activities[0]?.createdAt).toBe(AT);
    expect((merged.activities[0] as IslandTurnProgressActivity).round).toBe(4);
  });

  it("新 id 是 insert，并追加到账本", () => {
    const merged = mergeActivity([turnProgress()], hitl());
    expect(merged.mutation).toBe("insert");
    expect(merged.activities).toHaveLength(2);
  });

  it("超过上限先淘汰优先级最低且最旧的，P0 永不淘汰", () => {
    const activities: IslandActivity[] = [hitl()];
    for (let index = 0; index < ISLAND_MAX_ACTIVITIES + 1; index += 1) {
      activities.push(
        team({
          id: `team:t${index}:assigned`,
          taskId: `t${index}`,
          createdAt: AT + index,
        }),
      );
    }
    const trimmed = trimActivities(activities);
    expect(trimmed).toHaveLength(ISLAND_MAX_ACTIVITIES);
    expect(trimmed.some((activity) => activity.kind === "hitl")).toBe(true);
    // 最旧的团队事件被丢掉，最新的还在。
    expect(trimmed.some((activity) => activity.id === "team:t0:assigned")).toBe(false);
    expect(trimmed.some((activity) => activity.id === "team:t32:assigned")).toBe(true);
  });

  it("未超上限时原样返回同一数组", () => {
    const activities: IslandActivity[] = [turnProgress()];
    expect(trimActivities(activities)).toBe(activities);
  });

  it("过期清理：无变化返回原引用，有变化返回新数组", () => {
    const activities: IslandActivity[] = [turnProgress(), turnUndo()];
    expect(pruneExpired(activities, AT + 1000)).toBe(activities);
    const pruned = pruneExpired(activities, AT + 13_000);
    expect(pruned).toHaveLength(1);
    expect(pruned[0]?.kind).toBe("turn-progress");
  });
});

describe("排序", () => {
  it("优先级升序优先于时间：P1 旧事件压过 P2 新事件", () => {
    const sorted = sortActivities(
      [turnProgress({ createdAt: AT + 500 }), modelAlert({ createdAt: AT })],
      AT + 1000,
    );
    expect(sorted.map((activity) => activity.id)).toEqual([
      "model-alert:rate_limit",
      "turn-progress:c1",
    ]);
  });
});

describe("自动展开克制清单（§8.1）", () => {
  const base = {
    page: "team",
    activeConversationId: null as string | null,
    mainModalBlocking: false,
    dndMode: false,
  };

  it("只有 P0 HITL 值得自动展开", () => {
    expect(shouldAutoExpand(hitl(), base)).toBe(true);
    expect(shouldAutoExpand(team(), base)).toBe(false);
    expect(shouldAutoExpand(turnProgress(), base)).toBe(false);
    expect(shouldAutoExpand(null, base)).toBe(false);
  });

  it("主窗已有模态弹窗时不自动展开", () => {
    expect(shouldAutoExpand(hitl(), { ...base, mainModalBlocking: true })).toBe(false);
  });

  it("勿扰模式不自动展开", () => {
    expect(shouldAutoExpand(hitl(), { ...base, dndMode: true })).toBe(false);
  });

  it("用户正看着同一个会话时保持平静 Compact", () => {
    expect(
      shouldAutoExpand(hitl(), { ...base, page: "chat", activeConversationId: "c1" }),
    ).toBe(false);
    // 别的会话该展开：用户看不到那个会话的弹窗。
    expect(
      shouldAutoExpand(hitl(), { ...base, page: "chat", activeConversationId: "c2" }),
    ).toBe(true);
  });
});
