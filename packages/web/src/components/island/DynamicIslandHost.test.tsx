import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { useIslandStore } from "../../store/island.js";
import { useBlueprintStore } from "../../store/blueprint.js";
import type {
  IslandHitlActivity,
  IslandTurnProgressActivity,
} from "../../lib/island/types.js";
import { DynamicIslandHost } from "./DynamicIslandHost.js";
import { CANVAS_FILE_DRAG_MIME, encodeCanvasFileDrag } from "../../lib/blueprint/fileDrag.js";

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

beforeEach(() => {
  useIslandStore.getState().resetForTests();
  useBlueprintStore.setState({ localOnly: true, teamName: "个人桌面", members: [], nodes: [] });
});

afterEach(() => {
  cleanup();
});

describe("灵动岛宿主（P0 应用内形态）", () => {
  it("没有活动时是安静的墨点，不占交互", () => {
    render(<DynamicIslandHost />);
    expect(screen.getByTestId("dynamic-island")).toHaveAttribute("data-presentation", "dormant");
    expect(screen.getByTestId("island-dormant")).toBeInTheDocument();
    expect(screen.queryByTestId("island-compact")).toBeNull();
  });

  it("轮次活动到达后变 Compact，点击主胶囊展开活动详情", () => {
    render(<DynamicIslandHost />);
    act(() => { useIslandStore.getState().upsertActivity(turnProgress(), AT); });

    const pill = screen.getByTestId("island-compact");
    expect(screen.getByTestId("dynamic-island")).toHaveAttribute("data-presentation", "compact");
    expect(pill.getAttribute("aria-label")).toContain("正在执行 file_grep");

    fireEvent.click(pill);
    expect(screen.getByTestId("island-expanded")).toBeInTheDocument();
  });

  it("Esc 收起活动卡并把形态还给 Compact", async () => {
    render(<DynamicIslandHost />);
    act(() => { useIslandStore.getState().upsertActivity(turnProgress(), AT); });
    fireEvent.keyDown(window, { key: "i", ctrlKey: true, shiftKey: true });

    fireEvent.keyDown(screen.getByTestId("island-expanded"), { key: "Escape" });
    await waitFor(() => expect(screen.queryByTestId("island-expanded")).toBeNull());
    expect(screen.getByTestId("island-compact")).toBeInTheDocument();
  });

  it("Ctrl+Shift+I 切换展开，不打断输入框里的打字", async () => {
    render(<DynamicIslandHost />);
    act(() => { useIslandStore.getState().upsertActivity(turnProgress(), AT); });

    fireEvent.keyDown(window, { key: "i", ctrlKey: true, shiftKey: true });
    expect(screen.getByTestId("island-expanded")).toBeInTheDocument();

    fireEvent.keyDown(window, { key: "i", ctrlKey: true, shiftKey: true });
    await waitFor(() => expect(screen.queryByTestId("island-expanded")).toBeNull());
  });

  it("点岛外收起，但活动本身不消失", async () => {
    render(<DynamicIslandHost />);
    act(() => { useIslandStore.getState().upsertActivity(turnProgress(), AT); });
    fireEvent.keyDown(window, { key: "i", ctrlKey: true, shiftKey: true });

    fireEvent.pointerDown(document.body);
    await waitFor(() => expect(screen.queryByTestId("island-expanded")).toBeNull());
    expect(useIslandStore.getState().activities).toHaveLength(1);
  });

  it("P0 抢占主槽时原主槽退成右侧副岛", () => {
    render(<DynamicIslandHost />);
    act(() => { useIslandStore.getState().upsertActivity(turnProgress(), AT); });
    act(() => { useIslandStore.getState().upsertActivity(hitl(), AT + 1); });

    expect(screen.getByTestId("island-compact").getAttribute("aria-label")).toContain("待审批");
    expect(screen.getByTestId("island-secondary")).toBeInTheDocument();
  });

  it("P0 到达时向读屏播报一次", () => {
    render(<DynamicIslandHost />);
    act(() => { useIslandStore.getState().upsertActivity(hitl(), AT); });

    const live = screen.getByTestId("island-live");
    expect(live).toHaveAttribute("aria-live", "polite");
    expect(live.textContent).toContain("待审批");
  });

  it("关掉应用内岛开关就整块不渲染", () => {
    useIslandStore.getState().updatePreferences({ enabledInApp: false });
    render(<DynamicIslandHost />);
    expect(screen.queryByTestId("dynamic-island")).toBeNull();
  });

  it("设置页改主题后岛跟着换 data-theme", async () => {
    document.documentElement.dataset.theme = "dark";
    try {
      render(<DynamicIslandHost />);
      expect(screen.getByTestId("dynamic-island")).toHaveAttribute("data-theme", "dark");
    } finally {
      await act(async () => {
        delete document.documentElement.dataset.theme;
      });
    }
  });

  it("资料袋文件拖到顶部时显示跨看板文件投放面板", () => {
    render(<DynamicIslandHost />);
    const payload = encodeCanvasFileDrag({
      fileId: "bag-file",
      name: "方案.pdf",
      mime: "application/pdf",
      size: 12,
      uploadedAt: 1,
      kind: "resource",
      originScope: "personal",
      originBoardId: "board-a",
      cloudSynced: true,
    });
    fireEvent.dragOver(window, {
      clientY: 24,
      dataTransfer: { types: [CANVAS_FILE_DRAG_MIME], getData: () => payload },
    });
    const panel = screen.getByRole("region", { name: "文件跨看板传递" });
    expect(panel).toHaveTextContent("方案.pdf");
    expect(panel).toHaveTextContent("文件保存在云端");
  });

  it("看板胶囊按名称长度伸缩，集成面板不再提供协同舱", () => {
    useBlueprintStore.setState({
      localOnly: false,
      teamName: "产品设计与交付协作组",
      members: [],
      nodes: [],
    });
    render(<DynamicIslandHost />);
    const board = screen.getByTestId("island-dormant");
    expect(Number.parseFloat(board.style.width)).toBeGreaterThan(170);
    fireEvent.click(screen.getByTestId("island-seg-integrations"));
    expect(screen.queryByTestId("island-cabin-entry")).toBeNull();
    expect(screen.queryByText("协同舱")).toBeNull();
  });

  it("拖动卡片分组靠近灵动岛时显示跨看板投放面板", () => {
    render(<DynamicIslandHost />);
    act(() => {
      window.dispatchEvent(new CustomEvent("heming:card-drag-near-island", {
        detail: { frameId: "frame-a", title: "发布分组", cardCount: 3 },
      }));
    });
    const panel = screen.getByRole("region", { name: "跨看板传递" });
    expect(panel).toHaveTextContent("松手复制到");
    expect(panel).toHaveTextContent("发布分组（3 卡）");
    expect(panel).toHaveTextContent("默认保留本面板");
    act(() => window.dispatchEvent(new CustomEvent("heming:card-drag-leave-island")));
  });

  it("三颗独立胶囊区分团队态与个人态，中岛承载极简时间轴日程，集成面板不含和鸣会话", async () => {
    const { useScheduleStore } = await import("../../store/schedule.js");
    useScheduleStore.getState().resetForTests();

    useBlueprintStore.setState({
      localOnly: false,
      teamName: "设计组",
      members: [
        { userId: "u1", displayName: "林晚", role: "owner", online: true },
        { userId: "u2", displayName: "周叙", role: "member", online: true },
        { userId: "u3", displayName: "沈迟", role: "member", online: false },
      ],
      nodes: [],
    });
    const { unmount } = render(<DynamicIslandHost />);
    expect(screen.getByTestId("island-dormant")).toHaveTextContent("团队 · 设计组");
    expect(screen.getByTestId("island-dormant")).toHaveTextContent("2 在线");
    expect(screen.getByTestId("island-seg-schedule")).toHaveTextContent("日程 · 时间轴");
    expect(screen.getByTestId("island-seg-integrations")).toHaveTextContent("协作");
    expect(screen.getByTestId("island-seg-integrations")).toHaveTextContent("2 在线");

    fireEvent.click(screen.getByTestId("island-seg-integrations"));
    expect(screen.getByRole("dialog", { name: "集成与功能" })).toBeInTheDocument();
    expect(screen.queryByText("和鸣会话")).toBeNull();
    expect(screen.getByText("脉络知识库")).toBeInTheDocument();
    expect(screen.getByText("林晚")).toBeInTheDocument();
    unmount();

    useBlueprintStore.setState({
      localOnly: true,
      teamName: "个人桌面",
      members: [],
      nodes: [],
      personalBoards: [
        { id: "personal-default", name: "个人看板（默认）", isDefault: true, createdAt: 1, updatedAt: 1 },
        { id: "personal-custom-1", name: "产品灵感", createdAt: 2, updatedAt: 2 },
      ],
      activeBoardId: "personal-default",
    });
    render(<DynamicIslandHost />);
    const tri = screen.getByTestId("island-tri");
    const buttons = Array.from(tri.querySelectorAll("button"));
    expect(buttons.map((b) => b.getAttribute("data-testid"))).toEqual([
      "island-dormant",
      "island-seg-schedule",
      "island-seg-integrations",
    ]);
    expect(screen.getByTestId("island-dormant")).toHaveTextContent("个人 · 个人看板（默认）");
    expect(screen.getByTestId("island-seg-schedule")).toHaveTextContent("日程 · 时间轴");
    expect(screen.getByTestId("island-seg-integrations")).toHaveTextContent("设置");

    // 中岛展开极简时间轴并支持 AI 待确认收件箱采纳
    const startMs = new Date();
    startMs.setHours(15, 0, 0, 0);
    act(() => {
      useScheduleStore.getState().ingestExtractedLogs([
        {
          logId: "llm_test_1",
          originLabel: "WECHAT · 科研群",
          title: "科研组会",
          logSummary: "302室开组会",
          startAtMs: startMs.getTime(),
          endAtMs: startMs.getTime() + 60 * 60_000,
          priority: 5,
          source: "wechat",
          kind: "fixed_event",
        },
      ]);
    });
    expect(screen.getByTestId("island-seg-schedule")).toHaveTextContent("+1");
    fireEvent.click(screen.getByTestId("island-seg-schedule"));
    expect(screen.getByTestId("island-schedule-panel")).toBeInTheDocument();
    expect(screen.getByTestId("island-schedule-inbox")).toHaveTextContent("科研组会");
    fireEvent.click(screen.getByRole("button", { name: "采纳" }));
    expect(screen.queryByTestId("island-schedule-inbox")).toBeNull();
    expect(screen.getByTestId("island-schedule-panel")).toHaveTextContent("科研组会");

    fireEvent.click(screen.getByTestId("island-dormant"));
    expect(screen.getByText("产品灵感")).toBeInTheDocument();
    expect(screen.queryByText("日计划")).toBeNull();
    expect(screen.queryByText("周计划")).toBeNull();
    expect(screen.queryByLabelText("删除个人看板 个人看板（默认）")).toBeNull();
    expect(screen.getByLabelText("删除个人看板 产品灵感")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "流程图排程" }));
    const { usePipelineProcessStore } = await import("../../store/pipelineProcess.js");
    await waitFor(() => {
      const state = usePipelineProcessStore.getState();
      expect(state.open).toBe(true);
      expect(state.progress?.percent).toBe(100);
      expect(state.steps.length).toBeGreaterThanOrEqual(2);
    });
    expect(screen.queryByTestId("pipeline-process-modal")).toBeNull();
    usePipelineProcessStore.getState().reset();
    useScheduleStore.getState().resetForTests();
  });
});
