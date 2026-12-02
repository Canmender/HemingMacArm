/**
 * 灵动岛适配器：把既有 store / 运行时事实翻译成活动账本。
 *
 * 这里只测「翻译与收口」这两件真正容易出错的事：
 * 1. 同源事实以稳定 id 合并，重复到达不重复出岛；
 * 2. 事实消失（裁决完 / 轮次收口 / 已投递）时活动必须跟着消失，
 *    否则顶栏会永久停在「正在执行」。
 *
 * 运行时订阅源用 `vi.mock` 换成本地可控的数组：这些模块各自有自己的重型副作用
 * （localStorage、轮询、Electron 桥），在适配器测试里只关心「回调被驱动后的映射」。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useHitlStore, type PendingConfirm } from "../../store/hitl.js";
import { useIslandStore } from "../../store/island.js";
import { startIslandAdapters } from "./adapters.js";

const runtime = vi.hoisted(() => ({
  turnProgress: [] as Array<Record<string, unknown>>,
  subagentRuns: [] as Array<Record<string, unknown>>,
  subagentJobs: [] as Array<Record<string, unknown>>,
  queuedJobs: 0,
  turnListeners: [] as Array<() => void>,
  runListeners: [] as Array<() => void>,
  jobListeners: [] as Array<() => void>,
  teamListeners: [] as Array<(signal: unknown) => void>,
  modalListeners: [] as Array<() => void>,
  modalOpen: false,
}));

vi.mock("../../components/useModalA11y.js", () => ({
  hasOpenModal: () => runtime.modalOpen,
  subscribeModalState: (listener: () => void) => {
    runtime.modalListeners.push(listener);
    return () => {};
  },
}));

vi.mock("../agentRuntime/turnProgress.js", () => ({
  listTurnProgress: () => runtime.turnProgress as never,
  subscribeTurnProgress: (listener: () => void) => {
    runtime.turnListeners.push(listener);
    return () => {};
  },
}));

vi.mock("../agentRuntime/subagentRuns.js", () => ({
  activeSubagentRuns: () => runtime.subagentRuns as never,
  subscribeSubagentRuns: (listener: () => void) => {
    runtime.runListeners.push(listener);
    return () => {};
  },
}));

vi.mock("../agentRuntime/subagentJobs.js", () => ({
  listSubagentJobs: () => runtime.subagentJobs as never,
  queuedSubagentJobCount: () => runtime.queuedJobs,
  subscribeSubagentJobs: (listener: () => void) => {
    runtime.jobListeners.push(listener);
    return () => {};
  },
}));

vi.mock("../team/teamSignals.js", () => ({
  subscribeTeamSignals: (listener: (signal: unknown) => void) => {
    runtime.teamListeners.push(listener);
    return () => {};
  },
}));

vi.mock("./desktopBridge.js", () => ({
  installIslandDesktopBridge: () => () => {},
}));

const AT = 1_700_000_000_000;

function pending(overrides: Partial<PendingConfirm> = {}): PendingConfirm {
  return {
    requestId: "req-1",
    kind: "tool-call",
    payload: [],
    calls: [
      {
        id: "call-1",
        name: "file_write",
        argsJson: "{}",
        displayName: "写入文件",
        risk: "write",
        summary: "写入 a.txt",
        source: "self",
      },
    ],
    auto: [],
    agentId: "agent-1",
    conversationId: "c1",
    streamId: "stream-1",
    agentName: "审批官",
    ...overrides,
  };
}

function fire(listeners: Array<() => void>): void {
  for (const listener of [...listeners]) listener();
}

let stop: (() => void) | null = null;

beforeEach(() => {
  useIslandStore.getState().resetForTests();
  useHitlStore.setState({ pending: null });
  runtime.turnProgress = [];
  runtime.subagentRuns = [];
  runtime.subagentJobs = [];
  runtime.queuedJobs = 0;
  runtime.modalOpen = false;
  runtime.turnListeners = [];
  runtime.runListeners = [];
  runtime.jobListeners = [];
  runtime.teamListeners = [];
  runtime.modalListeners = [];
});

afterEach(() => {
  stop?.();
  stop = null;
  vi.restoreAllMocks();
});

describe("灵动岛适配器", () => {
  it("HITL 待审批进岛：P0、稳定 id、会话名回退到智能体名", () => {
    stop = startIslandAdapters();
    useHitlStore.setState({ pending: pending() });

    const activity = useIslandStore.getState().activities.find((item) => item.kind === "hitl");
    expect(activity).toBeDefined();
    expect(activity?.id).toBe("hitl:req-1");
    expect(activity?.priority).toBe(0);
    expect(activity?.kind === "hitl" && activity.conversationLabel).toBe("审批官");
    expect(useIslandStore.getState().snapshot.primary?.kind).toBe("hitl");
  });

  it("用同一 requestId 推送同一批调用不重复出岛，换一批调用则原地刷新", () => {
    stop = startIslandAdapters();
    useHitlStore.setState({ pending: pending() });
    // 同 requestId + 同批调用 id：签名未变，适配器直接跳过，账本只有一条。
    useHitlStore.setState({ pending: pending({ agentName: "审批官二号" }) });
    expect(
      useIslandStore.getState().activities.filter((item) => item.kind === "hitl"),
    ).toHaveLength(1);
    expect(useIslandStore.getState().lastMutation).toBe("insert");

    // 换一批调用（签名变化）→ 同一个活动 id 原地刷新，而不是再插一条。
    useHitlStore.setState({
      pending: pending({
        agentName: "审批官二号",
        calls: [{ ...pending().calls[0]!, id: "call-2" }],
      }),
    });
    const hitlActivities = useIslandStore
      .getState()
      .activities.filter((item) => item.kind === "hitl");
    expect(hitlActivities).toHaveLength(1);
    expect(useIslandStore.getState().lastMutation).toBe("update");
    expect(hitlActivities[0]?.kind === "hitl" && hitlActivities[0].conversationLabel).toBe(
      "审批官二号",
    );
  });

  it("裁决后活动跟着消失，岛回到静息", () => {
    stop = startIslandAdapters();
    useHitlStore.setState({ pending: pending() });
    useHitlStore.setState({ pending: null });

    expect(useIslandStore.getState().activities).toHaveLength(0);
    expect(useIslandStore.getState().snapshot.presentation).toBe("dormant");
  });

  it("轮次进度映射为 turn-progress：轮次取整、工具名直传、子代理计数", () => {
    runtime.subagentRuns = [{ status: "running" }, { status: "running" }, { status: "done" }];
    runtime.queuedJobs = 2;
    stop = startIslandAdapters();

    runtime.turnProgress = [
      {
        conversationId: "c1",
        round: 2.7,
        phase: "tool",
        tool: "file_grep",
        startedAt: AT,
        at: AT + 10,
        done: false,
      },
    ];
    fire(runtime.turnListeners);

    const activity = useIslandStore.getState().activities.find((item) => item.kind === "turn-progress");
    expect(activity).toBeDefined();
    if (activity?.kind !== "turn-progress") return;
    expect(activity.id).toBe("turn-progress:c1");
    expect(activity.round).toBe(2);
    expect(activity.phase).toBe("tool");
    expect(activity.toolName).toBe("file_grep");
    expect(activity.subagentRunningCount).toBe(2);
    expect(activity.subagentQueuedCount).toBe(2);
  });

  it("轮次收口（done）后活动被撤下，不会永久停在「正在执行」", () => {
    stop = startIslandAdapters();
    runtime.turnProgress = [
      { conversationId: "c1", round: 1, phase: "round", tool: null, startedAt: AT, at: AT, done: false },
    ];
    fire(runtime.turnListeners);
    expect(useIslandStore.getState().activities).toHaveLength(1);

    runtime.turnProgress = [
      { conversationId: "c1", round: 1, phase: "round", tool: null, startedAt: AT, at: AT, done: true },
    ];
    fire(runtime.turnListeners);
    expect(useIslandStore.getState().activities).toHaveLength(0);
  });

  it("后台结论就绪按会话聚合成一条 job-ready，已投递的不算", () => {
    stop = startIslandAdapters();
    runtime.subagentJobs = [
      { status: "done", delivered: false, conversationId: "c1" },
      { status: "done", delivered: false, conversationId: "c1" },
      { status: "done", delivered: true, conversationId: "c2" },
      { status: "running", delivered: false, conversationId: "c3" },
    ];
    fire(runtime.jobListeners);

    const ready = useIslandStore
      .getState()
      .activities.filter((item) => item.kind === "job-ready");
    expect(ready).toHaveLength(1);
    if (ready[0]?.kind !== "job-ready") return;
    expect(ready[0].id).toBe("job-ready:c1");
    expect(ready[0].readyCount).toBe(2);
    expect(ready[0].ttlMs).toBe(8000);
  });

  it("启动时同步环境事实（主题 / 模态），清理函数断开监听", () => {
    document.documentElement.dataset.theme = "dark";
    runtime.modalOpen = true;
    try {
      stop = startIslandAdapters();
      const snapshot = useIslandStore.getState().snapshot;
      expect(snapshot.theme).toBe("dark");
      expect(snapshot.mainModalBlocking).toBe(true);
    } finally {
      delete document.documentElement.dataset.theme;
    }
  });

  it("清理函数会清掉时钟并取消订阅", () => {
    const clearInterval = vi.spyOn(window, "clearInterval");
    stop = startIslandAdapters();
    stop();
    stop = null;
    expect(clearInterval).toHaveBeenCalled();
  });
});
