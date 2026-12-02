import { describe, expect, it } from "vitest";

import {
  describeIslandActivity,
  formatIslandElapsed,
  islandActivityConversationId,
  islandAnnouncement,
  islandKindLabel,
} from "./labels.js";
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
    calls: [
      {
        id: "call-1",
        name: "file_write",
        argsJson: "{}",
        displayName: "写入文件",
        risk: "write",
        summary: "写入 src/a.ts",
        source: "self",
      },
      {
        id: "call-2",
        name: "shell_run",
        argsJson: "{}",
        displayName: "执行命令",
        risk: "danger",
        summary: "npm test",
        source: "unknown",
      },
    ],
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
    paths: ["src/a.ts", "src/b.ts"],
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

describe("胶囊短耗时", () => {
  it("不足一分钟按秒，超过按分秒", () => {
    expect(formatIslandElapsed(0)).toBe("0s");
    expect(formatIslandElapsed(18_000)).toBe("18s");
    expect(formatIslandElapsed(59_900)).toBe("59s");
    expect(formatIslandElapsed(60_000)).toBe("1m");
    expect(formatIslandElapsed(80_000)).toBe("1m20s");
  });

  it("负数当 0 处理，不出现 -1s", () => {
    expect(formatIslandElapsed(-500)).toBe("0s");
  });
});

describe("活动文案（Compact 与 Expanded 同一口径）", () => {
  it("HITL：几项操作 + 智能体名", () => {
    expect(describeIslandActivity(hitl(), AT)).toEqual({
      label: "待审批 · 2 项操作",
      trailing: "小鸣",
    });
  });

  it("团队：四种事件各自的文案", () => {
    const cases = [
      ["assigned", "团队新任务 · 整理对标拆解"],
      ["review_pending", "待你验收 · 整理对标拆解"],
      ["rejected", "任务被打回 · 整理对标拆解"],
      ["overdue_urgent", "紧急任务逾期 · 整理对标拆解"],
    ] as const;
    for (const [eventType, label] of cases) {
      expect(describeIslandActivity(team({ eventType }), AT).label).toBe(label);
    }
    expect(describeIslandActivity(team({ actorName: "小鸣" }), AT).trailing).toBe("小鸣");
    expect(describeIslandActivity(team(), AT).trailing).toBeNull();
  });

  it("模型提醒：三种原因各自的口径", () => {
    expect(describeIslandActivity(modelAlert(), AT).label).toBe("模型限流 · deepseek-v4");
    expect(
      describeIslandActivity(modelAlert({ reason: "quota_exhausted" }), AT).label,
    ).toBe("额度用尽 · deepseek-v4");
    expect(describeIslandActivity(modelAlert({ reason: "route_failed" }), AT).label).toBe(
      "路由失败 · deepseek-v4",
    );
  });

  it("轮次：执行中写工具名，思考中写下一步", () => {
    expect(describeIslandActivity(turnProgress(), AT + 18_000)).toEqual({
      label: "正在执行 file_grep",
      trailing: "第 3 轮 · 18s",
    });
    expect(
      describeIslandActivity(turnProgress({ phase: "round", toolName: null }), AT + 5000).label,
    ).toBe("正在想下一步");
  });

  it("轮次：有子代理时带上数量", () => {
    expect(
      describeIslandActivity(turnProgress({ subagentRunningCount: 2 }), AT + 18_000).trailing,
    ).toBe("第 3 轮 · 2 个子代理 · 18s");
  });

  it("撤回：文件数 + 剩余秒", () => {
    expect(describeIslandActivity(turnUndo(), AT + 4000)).toEqual({
      label: "本轮改动可撤回 · 2 个文件",
      trailing: "8s",
    });
  });

  it("上下文：百分比取整，满档说立即压缩", () => {
    expect(describeIslandActivity(contextWarn(), AT)).toEqual({
      label: "上下文已达 84%",
      trailing: "建议压缩",
    });
    expect(describeIslandActivity(contextWarn({ level: "full", ratio: 1.2 }), AT)).toEqual({
      label: "上下文已达 100%",
      trailing: "建议立即压缩",
    });
  });

  it("后台：就绪条数", () => {
    expect(describeIslandActivity(jobReady(), AT)).toEqual({
      label: "子代理结论已就绪",
      trailing: "2 条待投递",
    });
  });

  it("每种活动都有 kind 小标签，没有漏网的 undefined", () => {
    const activities = [
      hitl(),
      team(),
      modelAlert(),
      turnProgress(),
      turnUndo(),
      contextWarn(),
      jobReady(),
    ] as const;
    for (const activity of activities) {
      expect(islandKindLabel(activity)).toMatch(/\S/);
    }
  });

  it("只有带会话的活动才能「打开会话」", () => {
    expect(islandActivityConversationId(hitl())).toBe("c1");
    expect(islandActivityConversationId(turnProgress())).toBe("c1");
    expect(islandActivityConversationId(turnUndo())).toBe("c1");
    expect(islandActivityConversationId(contextWarn())).toBe("c1");
    expect(islandActivityConversationId(jobReady())).toBe("c1");
    expect(islandActivityConversationId(team())).toBeNull();
    expect(islandActivityConversationId(modelAlert())).toBeNull();
  });
});

describe("读屏播报（§8.2 只有 P0/P1 打断）", () => {
  it("HITL 播报说清谁、在哪个会话、几项操作", () => {
    const text = islandAnnouncement(hitl());
    expect(text).toContain("待审批");
    expect(text).toContain("小鸣");
    expect(text).toContain("会话一");
    expect(text).toContain("2 项");
  });

  it("团队与模型提醒也播报", () => {
    expect(islandAnnouncement(team())).toContain("团队动态");
    expect(islandAnnouncement(modelAlert())).toContain("请求过快");
  });

  it("P2/P3 活动不打断读屏", () => {
    const quiet: IslandActivity[] = [turnProgress(), turnUndo(), contextWarn(), jobReady()];
    for (const activity of quiet) {
      expect(islandAnnouncement(activity)).toBeNull();
    }
    expect(islandAnnouncement(null)).toBeNull();
  });
});
