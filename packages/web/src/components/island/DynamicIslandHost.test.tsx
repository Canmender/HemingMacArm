import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { useIslandStore } from "../../store/island.js";
import { useBlueprintStore } from "../../store/blueprint.js";
import { useSocialStore } from "../../store/social.js";
import { useAuthStore } from "../../store/auth.js";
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

    useAuthStore.setState({
      user: { id: "u1", username: "linwan", displayName: "林晚" },
      token: null,
      status: "authed",
    });
    useBlueprintStore.setState({
      localOnly: false,
      activeBoardScope: "team",
      teamId: "team-1",
      teamName: "设计组",
      activeBoardId: "team-1",
      teamBoards: [
        { id: "team-1", teamId: "team-1", name: "主看板（默认）", isDefault: true, cardCount: 0, createdAt: "2026-01-01T00:00:00.000Z" },
        { id: "tb-2", teamId: "team-1", name: "迭代排期板", isDefault: false, cardCount: 3, createdAt: "2026-01-02T00:00:00.000Z" },
      ],
      members: [
        { userId: "u1", displayName: "林晚", role: "owner", online: true },
        { userId: "u2", displayName: "周叙", role: "member", online: true },
        { userId: "u3", displayName: "沈迟", role: "member", online: false },
      ],
      nodes: [],
    });
    useSocialStore.setState({
      friends: [
        { userId: "u4", username: "chenmo", displayName: "陈默", online: true, sharedTeamCount: 0 },
      ],
      incoming: [],
      outgoing: [],
      teams: [
        {
          id: "team-1",
          name: "设计组",
          goal: "",
          ownerId: "u1",
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
      ],
    });
    const { unmount } = render(<DynamicIslandHost />);
    expect(screen.getByTestId("island-dormant")).toHaveTextContent("团队 · 设计组");
    expect(screen.getByTestId("island-dormant")).toHaveTextContent("2 在线");
    expect(screen.getByTestId("island-seg-schedule")).toHaveTextContent("日程 · 时间轴");
    expect(screen.getByTestId("island-seg-integrations")).toHaveTextContent("快捷联动");

    // 右岛专注快捷联动，不再混入团队成员、右上角模型和底部画桌快捷操作
    fireEvent.click(screen.getByTestId("island-seg-integrations"));
    const quickPanel = screen.getByRole("dialog", { name: "快捷联动与系统设置" });
    expect(quickPanel).toBeInTheDocument();
    expect(screen.queryByText("和鸣会话")).toBeNull();
    expect(screen.getByText("脉络知识库")).toBeInTheDocument();
    expect(screen.queryByText("林晚")).toBeNull();
    expect(quickPanel.querySelector(".island-hero-stat")).toBeNull();
    expect(screen.queryByText("待配置模型")).toBeNull();
    expect(quickPanel).not.toHaveTextContent(/当前：/);
    expect(quickPanel).toHaveTextContent("接口地址与密钥配置");
    expect(screen.queryByText("+ 画桌新建卡片")).toBeNull();
    expect(screen.queryByText(/适配画桌全部卡片/)).toBeNull();

    // 左岛承载团队子看板、成员协同与好友在线联动
    fireEvent.click(screen.getByTestId("island-dormant"));
    const boardPanel = screen.getByTestId("island-board-panel");
    expect(boardPanel).toHaveTextContent("林晚");
    expect(boardPanel).toHaveTextContent("队长");
    expect(boardPanel).toHaveTextContent("在线 2/3");
    expect(boardPanel).toHaveTextContent("主看板（默认）");
    expect(boardPanel).toHaveTextContent("迭代排期板");
    expect(boardPanel).toHaveTextContent("陈默");
    expect(boardPanel).toHaveTextContent("邀入「设计组」");
    useSocialStore.setState({ friends: [], incoming: [], outgoing: [], teams: [] });
    useAuthStore.setState({ user: null, token: null, status: "idle" });
    unmount();

    useBlueprintStore.setState({
      localOnly: true,
      activeBoardScope: "personal",
      teamName: "个人桌面",
      members: [],
      teamBoards: [],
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
    expect(screen.getByTestId("island-seg-integrations")).toHaveTextContent("快捷联动");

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
    expect(screen.queryByRole("button", { name: "流程图排程" })).toBeNull();
    expect(screen.queryByRole("button", { name: /打开时间轴日程/ })).toBeNull();

    useScheduleStore.getState().resetForTests();
  });

  it("中岛面板支持自定义用户身份提示词、胶囊操作条、指定定时与区分今日待办和日程时间轴", async () => {
    const { useScheduleStore } = await import("../../store/schedule.js");
    const { useUserProfileStore } = await import("../../store/userProfile.js");
    useScheduleStore.getState().resetForTests();
    useUserProfileStore.getState().resetProfile();

    const now = new Date();
    const todayKey = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
    act(() => {
      useScheduleStore.getState().addManualEvent({
        title: "提交课程论文",
        dateStr: todayKey,
        startTime: "",
        durationMin: 30,
        kind: "flexible_task",
        category: "todo",
        involvement: "self",
        allDay: true,
        scope: "personal",
      });
      useScheduleStore.getState().addManualEvent({
        title: "通知全班填表",
        dateStr: todayKey,
        startTime: "18:00",
        durationMin: 30,
        kind: "deadline",
        category: "todo",
        involvement: "delegate",
        assignee: "全班同学",
        scope: "personal",
      });
      useScheduleStore.getState().addManualEvent({
        title: "AI 创新讲座",
        dateStr: todayKey,
        startTime: "15:00",
        durationMin: 60,
        kind: "fixed_event",
        category: "schedule",
        involvement: "signup",
        scope: "personal",
      });
    });

    render(<DynamicIslandHost />);
    fireEvent.click(screen.getByTestId("island-seg-schedule"));

    // 待办区与日程时间轴区分展示，且无转看板/已关联按钮、无参与归属筛选条
    const todoSection = screen.getByTestId("island-todo-section");
    const schedSection = screen.getByTestId("island-schedule-section");
    expect(todoSection).toHaveTextContent("今日待办");
    expect(todoSection).toHaveTextContent("提交课程论文");
    expect(todoSection).toHaveTextContent("通知全班填表");
    expect(schedSection).toHaveTextContent("日程时间轴");
    expect(schedSection).toHaveTextContent("AI 创新讲座");
    expect(screen.queryByRole("button", { name: "转看板" })).toBeNull();
    expect(screen.queryByRole("tablist", { name: "按参与归属筛选" })).toBeNull();

    // 日程卡片统一横向紧凑展示，不按时长拉高成竖块
    const schedCard = schedSection.querySelector(".island-tl-card") as HTMLElement | null;
    expect(schedCard).not.toBeNull();
    expect(schedCard?.style.minHeight ?? "").toBe("");

    // 导入课表胶囊紧跟在身份按钮之后，而不在同步设置内
    const profileBtn = screen.getByTestId("island-profile-btn");
    const timetableBtn = screen.getByTestId("island-timetable-btn");
    expect(timetableBtn).toHaveTextContent("导入课表");
    expect(profileBtn.nextElementSibling).toBe(timetableBtn);

    // 展开⚙同步设置并支持选择每天指定同步时间（不含课表同步按钮）
    fireEvent.click(screen.getByLabelText("日程同步设置"));
    expect(screen.queryByText("导入课表 / 教学周")).toBeNull();
    fireEvent.change(screen.getByLabelText("后台定时静默同步"), { target: { value: "-1" } });
    const timeInput = screen.getByLabelText("每天定时同步时间");
    expect(timeInput).toBeInTheDocument();
    fireEvent.change(timeInput, { target: { value: "20:30" } });
    expect(useScheduleStore.getState().autoSyncDailyTime).toBe("20:30");

    // 打开自定义身份/提示词入口并保存
    fireEvent.click(screen.getByTestId("island-profile-btn"));
    expect(screen.getByTestId("island-profile-form")).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("姓名或常用称呼"), { target: { value: "王五" } });
    fireEvent.change(screen.getByLabelText("身份或角色"), { target: { value: "班长" } });
    fireEvent.change(screen.getByLabelText("职称或职务"), { target: { value: "组织委员" } });
    fireEvent.click(screen.getByRole("button", { name: "保存身份" }));

    expect(useUserProfileStore.getState().profile).toMatchObject({
      name: "王五",
      identity: "班长",
      jobTitle: "组织委员",
    });
    expect(screen.getByTestId("island-profile-btn")).toHaveTextContent("身份: 王五");

    useUserProfileStore.getState().resetProfile();
    useScheduleStore.getState().resetForTests();
  });

  it("左岛团队面板保留原成员/看板区并内嵌按日期切换的 08:00–22:00 空闲横轴与悬停人员提示", async () => {
    const { useSocialStore } = await import("../../store/social.js");
    const { useTeamAvailabilityStore } = await import("../../store/teamAvailability.js");
    const base = new Date(2026, 11, 3, 0, 0, 0, 0);
    const makeDay = (offset: number) => {
      const d = new Date(base.getTime() + offset * 86_400_000);
      const y = d.getFullYear();
      const m = String(d.getMonth() + 1).padStart(2, "0");
      const dayNum = String(d.getDate()).padStart(2, "0");
      const t = (h: number) => d.getTime() + h * 3_600_000;
      return { dateKey: `${y}-${m}-${dayNum}`, t };
    };
    const d0 = makeDay(0);
    const d4 = makeDay(4); // 12-07 (7日)
    const d5 = makeDay(5); // 12-08 (8日)

    useSocialStore.setState({
      teams: [
        { id: "team-avail-1", name: "科研协作组", goal: "", ownerId: "u1", createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T00:00:00.000Z" },
        { id: "team-avail-2", name: "产品设计组", goal: "", ownerId: "u1", createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T00:00:00.000Z" },
      ],
    });

    useBlueprintStore.setState({
      localOnly: false,
      activeBoardScope: "team",
      teamId: "team-avail-1",
      teamName: "科研协作组",
      activeBoardId: "team-avail-1",
      members: [
        { userId: "u1", displayName: "林晚", role: "owner", online: true },
        { userId: "u2", displayName: "周叙", role: "member", online: true },
        { userId: "u3", displayName: "陈川", role: "member", online: true },
      ],
      nodes: [],
    });

    useTeamAvailabilityStore.getState().applyRealtimeSnapshot("team-avail-1", {
      teamId: "team-avail-1",
      memberCount: 3,
      syncedMemberCount: 3,
      computedAt: new Date().toISOString(),
      version: 3,
      members: [
        { userId: "u1", displayName: "林晚" },
        { userId: "u2", displayName: "周叙" },
        { userId: "u3", displayName: "陈川" },
      ],
      days: [
        {
          dateKey: d0.dateKey,
          dayStartMs: d0.t(8),
          dayEndMs: d0.t(22),
          allFreeSlots: [{ startMs: d0.t(14), endMs: d0.t(16), durationMin: 120 }],
          dayFreeMemberIds: ["u1", "u2", "u3"],
          segments: [
            { startMs: d0.t(8), endMs: d0.t(14), busyCount: 1, freeCount: 2, freeMemberIds: ["u1", "u2"] },
            { startMs: d0.t(14), endMs: d0.t(16), busyCount: 0, freeCount: 3, freeMemberIds: ["u1", "u2", "u3"] },
            { startMs: d0.t(16), endMs: d0.t(22), busyCount: 2, freeCount: 1, freeMemberIds: ["u3"] },
          ],
        },
        {
          dateKey: d4.dateKey,
          dayStartMs: d4.t(8),
          dayEndMs: d4.t(22),
          allFreeSlots: [{ startMs: d4.t(18), endMs: d4.t(20), durationMin: 120 }],
          dayFreeMemberIds: ["u1", "u2", "u3"],
          segments: [
            { startMs: d4.t(8), endMs: d4.t(18), busyCount: 1, freeCount: 2, freeMemberIds: ["u1", "u3"] },
            { startMs: d4.t(18), endMs: d4.t(20), busyCount: 0, freeCount: 3, freeMemberIds: ["u1", "u2", "u3"] },
            { startMs: d4.t(20), endMs: d4.t(22), busyCount: 3, freeCount: 0, freeMemberIds: [] },
          ],
        },
        {
          dateKey: d5.dateKey,
          dayStartMs: d5.t(8),
          dayEndMs: d5.t(22),
          allFreeSlots: [],
          dayFreeMemberIds: ["u2"],
          segments: [
            { startMs: d5.t(8), endMs: d5.t(22), busyCount: 2, freeCount: 1, freeMemberIds: ["u2"] },
          ],
        },
      ],
    });

    useTeamAvailabilityStore.getState().applyRealtimeSnapshot("team-avail-2", {
      teamId: "team-avail-2",
      memberCount: 2,
      syncedMemberCount: 2,
      computedAt: new Date().toISOString(),
      version: 1,
      members: [
        { userId: "u1", displayName: "林晚" },
        { userId: "u4", displayName: "苏青" },
      ],
      days: [
        {
          dateKey: d0.dateKey,
          dayStartMs: d0.t(8),
          dayEndMs: d0.t(22),
          allFreeSlots: [{ startMs: d0.t(10), endMs: d0.t(11), durationMin: 60 }],
          dayFreeMemberIds: ["u1", "u4"],
          segments: [
            { startMs: d0.t(8), endMs: d0.t(10), busyCount: 1, freeCount: 1, freeMemberIds: ["u4"] },
            { startMs: d0.t(10), endMs: d0.t(11), busyCount: 0, freeCount: 2, freeMemberIds: ["u1", "u4"] },
            { startMs: d0.t(11), endMs: d0.t(22), busyCount: 1, freeCount: 1, freeMemberIds: ["u1"] },
          ],
        },
      ],
    });

    render(<DynamicIslandHost />);
    expect(screen.getByTestId("island-dormant")).toHaveTextContent("空闲 1");

    fireEvent.click(screen.getByTestId("island-dormant"));

    const boardPanel = screen.getByTestId("island-board-panel");
    // 原有左岛团队看板与成员协同一并保留
    expect(boardPanel).toHaveTextContent("团队成员");
    expect(boardPanel).toHaveTextContent("个人看板");

    const availPanel = screen.getByTestId("team-availability-panel");
    expect(availPanel).toHaveTextContent("已汇合 3/3 人忙碌时段");
    // 不展示「明天全员空闲 / 后天全员空闲」卡片文案
    expect(availPanel).not.toHaveTextContent("明天");
    expect(availPanel).not.toHaveTextContent("后天");

    // 点击日期表切换到 7日（12-07），下方出现对应 08:00-22:00 横轴且颜色区分全员绿与部分色
    fireEvent.click(screen.getByTestId(`avail-date-cell-${d4.dateKey}`));
    const axis = screen.getByTestId("team-availability-axis");
    expect(axis).toHaveTextContent("12月7日");
    expect(axis).toHaveTextContent("08:00 – 22:00");

    const segPartial = screen.getByTestId(`avail-axis-seg-${d4.t(8)}-${d4.t(18)}`);
    const segAllFree = screen.getByTestId(`avail-axis-seg-${d4.t(18)}-${d4.t(20)}`);
    expect(segAllFree.className).toContain("is-all-free");
    expect(segPartial.className).toContain("is-partial-high");

    // 鼠标滑过部分空闲时段，显示该时段及当天有空闲时间的人员名单
    fireEvent.mouseEnter(segPartial);
    const hoverCard = screen.getByTestId("avail-hover-card");
    expect(hoverCard).toHaveTextContent("08:00 – 18:00");
    expect(hoverCard).toHaveTextContent("部分空闲 (2/3)");
    expect(hoverCard).toHaveTextContent("林晚");
    expect(hoverCard).toHaveTextContent("陈川");
    expect(hoverCard).toHaveTextContent("当天有空闲成员");

    // 切换到第二个团队，展示该团队独立的一张日期时间轴
    fireEvent.click(screen.getByTestId("avail-team-pill-team-avail-2"));
    expect(availPanel).toHaveTextContent("已汇合 2/2 人忙碌时段");

    useSocialStore.setState({ teams: [] });
    useTeamAvailabilityStore.getState().reset();
  });
});
