import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { TeamMember, TeamTask, TeamWorkspaceSnapshot } from "@heming/shared";
import { fetchWorkspaceTeam, updateTeamTask } from "../../lib/api.js";
import { getTaskSession, bindTaskSession } from "../../lib/team/taskSessionMap.js";
import { startNewConversationIn } from "../../lib/newConversation.js";
import { useUiStore } from "../../store/ui.js";
import { TeamTaskBoard } from "./TeamTaskBoard.js";

vi.mock("../../lib/team/taskSessionMap.js", () => ({
  getTaskSession: vi.fn(() => null),
  bindTaskSession: vi.fn(),
}));
// 新会话入口真跑会打 /api/conversations：单测里只模拟「切页并选中新会话」的落点。
vi.mock("../../lib/newConversation.js", async () => {
  const { useUiStore } = await import("../../store/ui.js");
  return {
    startNewConversationIn: vi.fn(async () => {
      useUiStore.setState({ page: "chat", activeConversationId: "c-new" });
    }),
  };
});

vi.mock("../../lib/api.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/api.js")>();
  return {
    ...actual,
    fetchWorkspaceTeam: vi.fn(),
    updateTeamTask: vi.fn(),
    fetchTeamTaskComments: vi.fn(async () => ({ comments: [] })),
    createTeamTaskComment: vi.fn(async () => ({
      id: "c1",
      taskId: "k1",
      authorId: me.id,
      text: "",
      createdAt: iso,
    })),
  };
});

const me = { id: "u1", username: "admin", displayName: "阿鸣" };
const bob = { id: "u2", username: "bob", displayName: "鲍勃" };
const iso = "2026-11-07T10:00:00.000Z";

const members: TeamMember[] = [
  { user: me, lastSeenAt: iso, online: true },
  { user: bob, lastSeenAt: iso, online: false },
];

function task(over: Partial<TeamTask>): TeamTask {
  return {
    id: "k1",
    teamId: "t1",
    planId: null,
    title: "写周报初稿",
    detail: "",
    assigneeId: me.id,
    status: "todo",
    priority: "normal",
    createdBy: me.id,
    createdAt: iso,
    updatedAt: iso,
    dueAt: null,
    attachmentFileId: null,
    ...over,
  };
}

function snapshot(tasks: TeamTask[]): TeamWorkspaceSnapshot {
  return {
    team: {
      id: "t1",
      name: "小组",
      goal: "",
      ownerId: me.id,
      createdAt: iso,
      updatedAt: iso,
    },
    members: [
      { user: me, role: "owner", joinedAt: iso },
      { user: bob, role: "member", joinedAt: iso },
    ],
    plans: [],
    tasks,
  };
}

/** 模拟一次 HTML5 拖放：把卡片拖到目标列。 */
function dragCardTo(card: HTMLElement, targetColumn: HTMLElement) {
  const data: Record<string, string> = {};
  const dataTransfer = {
    setData: (k: string, v: string) => {
      data[k] = v;
    },
    getData: (k: string) => data[k] ?? "",
    effectAllowed: "move",
  };
  fireEvent.dragStart(card, { dataTransfer });
  fireEvent.dragOver(targetColumn, { dataTransfer });
  fireEvent.drop(targetColumn, { dataTransfer });
}

beforeEach(() => {
  vi.mocked(fetchWorkspaceTeam).mockReset().mockResolvedValue(snapshot([]));
  vi.mocked(updateTeamTask).mockReset();
  vi.mocked(getTaskSession).mockReset().mockReturnValue(null);
  vi.mocked(bindTaskSession).mockReset();
  vi.mocked(startNewConversationIn).mockReset();
  useUiStore.setState({ page: "team", activeConversationId: null, taskDraft: null });
});

describe("TeamTaskBoard 真任务看板", () => {
  it("读真正的 team_tasks 按状态分列，而不是读动向摘要", async () => {
    vi.mocked(fetchWorkspaceTeam).mockResolvedValue(
      snapshot([
        task({ id: "k1", title: "写周报初稿", status: "todo", assigneeId: me.id }),
        task({ id: "k2", title: "正在改的 bug", status: "doing", assigneeId: bob.id }),
        task({ id: "k3", title: "卡在依赖", status: "blocked" }),
        task({ id: "k4", title: "等验收的活", status: "done", reviewState: "pending" }),
        task({ id: "k5", title: "已验收的活", status: "done", reviewState: "approved" }),
      ]),
    );
    render(<TeamTaskBoard teamId="t1" members={members} currentUserId={me.id} ownerId={me.id} />);

    expect(await screen.findByText("写周报初稿")).toBeInTheDocument();
    expect(screen.getByText("正在改的 bug")).toBeInTheDocument();
    // 待验收 = done + reviewState pending；已完成 = done + approved
    expect(within(screen.getByRole("region", { name: "待验收" })).getByText("等验收的活")).toBeInTheDocument();
    expect(within(screen.getByRole("region", { name: "已完成" })).getByText("已验收的活")).toBeInTheDocument();
    expect(fetchWorkspaceTeam).toHaveBeenCalledWith("t1");
  });

  it("拖动待开始卡片到进行中 → 调 updateTeamTask status:doing，本地状态随之更新", async () => {
    vi.mocked(fetchWorkspaceTeam).mockResolvedValue(
      snapshot([task({ id: "k1", title: "写周报初稿", status: "todo", assigneeId: me.id })]),
    );
    vi.mocked(updateTeamTask).mockImplementation(async (_tid, _id, body) =>
      task({ id: "k1", title: "写周报初稿", status: "doing", assigneeId: me.id, ...body }),
    );
    render(<TeamTaskBoard teamId="t1" members={members} currentUserId={me.id} ownerId={me.id} />);
    const card = await screen.findByTestId("board-card-k1");
    const doing = screen.getByRole("region", { name: "进行中" });

    dragCardTo(card, doing);

    await waitFor(() =>
      expect(updateTeamTask).toHaveBeenCalledWith("t1", "k1", { status: "doing" }),
    );
    await waitFor(() =>
      expect(within(doing).getByText("写周报初稿")).toBeInTheDocument(),
    );
  });

  it("拖拽有反馈：有效列亮起、已完成列是虚线并提示需组长验收（UPG-TEAM-MOTION-001）", async () => {
    vi.mocked(fetchWorkspaceTeam).mockResolvedValue(
      snapshot([task({ id: "k1", title: "写周报初稿", status: "todo", assigneeId: me.id })]),
    );
    render(<TeamTaskBoard teamId="t1" members={members} currentUserId={me.id} ownerId={me.id} />);
    const card = await screen.findByTestId("board-card-k1");
    const doing = screen.getByRole("region", { name: "进行中" });
    const done = screen.getByRole("region", { name: "已完成" });

    // 拖动开始后卡片进入拖拽态（半透明），留下落点提示前先 pristine。
    const data: Record<string, string> = {};
    const dataTransfer = {
      setData: (k: string, v: string) => {
        data[k] = v;
      },
      getData: (k: string) => data[k] ?? "",
      effectAllowed: "move",
    };
    fireEvent.dragStart(card, { dataTransfer });
    expect(card).toHaveAttribute("data-dragging", "true");

    // 有效列：朱砂实线高亮。
    fireEvent.dragEnter(doing, { dataTransfer });
    expect(doing).toHaveAttribute("data-drop-armed", "valid");
    expect(doing.className).toContain("ui-drop-col--armed");

    // 无效列（已完成）：虚线 + 行内「需组长验收」。
    fireEvent.dragEnter(done, { dataTransfer });
    expect(done).toHaveAttribute("data-drop-armed", "blocked");
    expect(done.className).toContain("ui-drop-col--blocked");
    expect(within(done).getByText("需组长验收")).toBeInTheDocument();

    // 结束后一切复位，且没有发出状态改写请求。
    fireEvent.dragEnd(card, { dataTransfer });
    expect(card).not.toHaveAttribute("data-dragging");
    expect(doing).not.toHaveAttribute("data-drop-armed");
    expect(done).not.toHaveAttribute("data-drop-armed");
    expect(updateTeamTask).not.toHaveBeenCalled();
  });
  it("拖到待验收 = 交活：先弹窗写交付结论，status 写 done（不直接完成），提示等组长验收", async () => {
    vi.mocked(fetchWorkspaceTeam).mockResolvedValue(
      snapshot([task({ id: "k1", title: "写周报初稿", status: "doing", assigneeId: me.id })]),
    );
    vi.mocked(updateTeamTask).mockImplementation(async (_tid, _id, body) =>
      task({ id: "k1", title: "写周报初稿", status: "done", reviewState: "pending", ...body }),
    );
    render(<TeamTaskBoard teamId="t1" members={members} currentUserId={me.id} ownerId={me.id} />);
    const card = await screen.findByTestId("board-card-k1");
    const review = screen.getByRole("region", { name: "待验收" });

    dragCardTo(card, review);

    // 文档02：看板与服务端同一门禁——没写 result 不发 PATCH。
    expect(updateTeamTask).not.toHaveBeenCalled();
    const result = await screen.findByLabelText(/交付结论/);
    fireEvent.change(result, { target: { value: "周报初稿已发群里，见文档链接" } });
    fireEvent.click(screen.getByRole("button", { name: "确认交活" }));

    await waitFor(() =>
      expect(updateTeamTask).toHaveBeenCalledWith("t1", "k1", {
        status: "done",
        result: "周报初稿已发群里，见文档链接",
      }),
    );
    expect(await screen.findByText(/已交上去，等组长验收/)).toBeInTheDocument();
  });

  it("已完成/已交的任务拖回待认领被挡：给出解释、不发请求（复用收紧后的状态机）", async () => {
    vi.mocked(fetchWorkspaceTeam).mockResolvedValue(
      snapshot([
        task({ id: "k5", title: "已验收的活", status: "done", reviewState: "approved", assigneeId: me.id }),
      ]),
    );
    render(<TeamTaskBoard teamId="t1" members={members} currentUserId={me.id} ownerId={me.id} />);
    const card = await screen.findByTestId("board-card-k5");
    const todo = screen.getByRole("region", { name: "待开始" });

    dragCardTo(card, todo);

    expect(updateTeamTask).not.toHaveBeenCalled();
    expect(screen.getByText(/让组长打回重做/)).toBeInTheDocument();
  });

  it("拖到「已完成」列被挡：验收只能由组长做，不能拖进去", async () => {
    vi.mocked(fetchWorkspaceTeam).mockResolvedValue(
      snapshot([task({ id: "k1", title: "写周报初稿", status: "doing", assigneeId: me.id })]),
    );
    render(<TeamTaskBoard teamId="t1" members={members} currentUserId={me.id} ownerId={me.id} />);
    const card = await screen.findByTestId("board-card-k1");
    const done = screen.getByRole("region", { name: "已完成" });

    dragCardTo(card, done);

    expect(updateTeamTask).not.toHaveBeenCalled();
    expect(screen.getByText(/要靠组长验收通过/)).toBeInTheDocument();
  });

  it("非组长不能拖别人的任务：卡片不可拖、拖动被拦", async () => {
    vi.mocked(fetchWorkspaceTeam).mockResolvedValue(
      snapshot([task({ id: "k2", title: "别人的任务", status: "todo", assigneeId: bob.id })]),
    );
    // 当前用户是 me，但队长是 bob → me 是非组长，不能拖 bob 名下的任务
    render(<TeamTaskBoard teamId="t1" members={members} currentUserId={me.id} ownerId={bob.id} />);
    const card = await screen.findByTestId("board-card-k2");

    expect(card).toHaveAttribute("draggable", "false");
    const doing = screen.getByRole("region", { name: "进行中" });
    dragCardTo(card, doing);
    expect(updateTeamTask).not.toHaveBeenCalled();
  });

  it("点卡片标题打开只读详情（与看板同源，不发新请求、可关闭）", async () => {
    vi.mocked(fetchWorkspaceTeam).mockResolvedValue(
      snapshot([
        task({
          id: "k1",
          title: "写周报初稿",
          status: "doing",
          assigneeId: me.id,
          detail: "把本周进展汇总成一页",
          progress: "已列完大纲",
          dueAt: "2099-01-01T00:00:00.000Z",
        }),
      ]),
    );
    render(<TeamTaskBoard teamId="t1" members={members} currentUserId={me.id} ownerId={me.id} />);
    await screen.findByText("写周报初稿");

    fireEvent.click(screen.getByRole("button", { name: "查看任务详情 写周报初稿" }));

    const dialog = screen.getByRole("dialog", { name: "任务详情" });
    expect(within(dialog).getByText("把本周进展汇总成一页")).toBeInTheDocument();
    expect(within(dialog).getByText("已列完大纲")).toBeInTheDocument();
    expect(within(dialog).getByText("阿鸣")).toBeInTheDocument();
    // 只读详情不发新请求：整轮只拉过一次列表
    expect(fetchWorkspaceTeam).toHaveBeenCalledTimes(1);
    expect(updateTeamTask).not.toHaveBeenCalled();

    fireEvent.click(within(dialog).getByRole("button", { name: "关闭" }));
    expect(screen.queryByRole("dialog", { name: "任务详情" })).not.toBeInTheDocument();
  });

  it("详情里的「到团队列表处理」回调宿主切到团队列表，并关掉详情", async () => {
    const onOpenTeamList = vi.fn();
    vi.mocked(fetchWorkspaceTeam).mockResolvedValue(
      snapshot([task({ id: "k1", title: "写周报初稿", status: "todo", assigneeId: me.id })]),
    );
    render(
      <TeamTaskBoard
        teamId="t1"
        members={members}
        currentUserId={me.id}
        ownerId={me.id}
        onOpenTeamList={onOpenTeamList}
      />,
    );
    await screen.findByText("写周报初稿");
    fireEvent.click(screen.getByRole("button", { name: "查看任务详情 写周报初稿" }));

    const dialog = screen.getByRole("dialog", { name: "任务详情" });
    fireEvent.click(within(dialog).getByRole("button", { name: /到团队列表处理/ }));

    expect(onOpenTeamList).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("dialog", { name: "任务详情" })).not.toBeInTheDocument();
  });

  it("未传 onOpenTeamList 时不显示「到团队列表处理」（独立嵌入场景不报错）", async () => {
    vi.mocked(fetchWorkspaceTeam).mockResolvedValue(
      snapshot([task({ id: "k1", title: "写周报初稿", status: "todo", assigneeId: me.id })]),
    );
    render(<TeamTaskBoard teamId="t1" members={members} currentUserId={me.id} ownerId={me.id} />);
    await screen.findByText("写周报初稿");
    fireEvent.click(screen.getByRole("button", { name: "查看任务详情 写周报初稿" }));

    const dialog = screen.getByRole("dialog", { name: "任务详情" });
    expect(within(dialog).queryByRole("button", { name: /到团队列表处理/ })).not.toBeInTheDocument();
  });

  it("按方案筛选：只显示该方案下的任务，并可只看独立任务", async () => {
    const snap = snapshot([
      task({ id: "p1", title: "方案内的活", planId: "plan-1", status: "todo" }),
      task({ id: "p2", title: "另一方案的活", planId: "plan-2", status: "todo" }),
      task({ id: "p3", title: "没有方案的散活", planId: null, status: "todo" }),
    ]);
    snap.plans = [
      { id: "plan-1", teamId: "t1", title: "方案甲", detail: "", status: "doing", orderIndex: 0, createdBy: me.id, createdAt: iso, updatedAt: iso },
      { id: "plan-2", teamId: "t1", title: "方案乙", detail: "", status: "doing", orderIndex: 1, createdBy: me.id, createdAt: iso, updatedAt: iso },
    ];
    vi.mocked(fetchWorkspaceTeam).mockResolvedValue(snap);
    render(<TeamTaskBoard teamId="t1" members={members} currentUserId={me.id} ownerId={me.id} />);
    await screen.findByText("方案内的活");

    fireEvent.click(screen.getByLabelText("按方案筛选看板"));
    fireEvent.click(screen.getByRole("option", { name: "方案甲" }));
    expect(screen.getByText("方案内的活")).toBeInTheDocument();
    expect(screen.queryByText("另一方案的活")).not.toBeInTheDocument();
    expect(screen.queryByText("没有方案的散活")).not.toBeInTheDocument();

    fireEvent.click(screen.getByLabelText("按方案筛选看板"));
    fireEvent.click(screen.getByRole("option", { name: "独立任务" }));
    expect(screen.getByText("没有方案的散活")).toBeInTheDocument();
    expect(screen.queryByText("方案内的活")).not.toBeInTheDocument();
  });

  it("卡片显示所属方案，独立任务不显示（一眼看清任务挂在哪个方案下）", async () => {
    const snap = snapshot([
      task({ id: "p1", title: "方案内的活", planId: "plan-1", status: "todo" }),
      task({ id: "p3", title: "没有方案的散活", planId: null, status: "todo" }),
    ]);
    snap.plans = [
      { id: "plan-1", teamId: "t1", title: "方案甲", detail: "", status: "doing", orderIndex: 0, createdBy: me.id, createdAt: iso, updatedAt: iso },
    ];
    vi.mocked(fetchWorkspaceTeam).mockResolvedValue(snap);
    render(<TeamTaskBoard teamId="t1" members={members} currentUserId={me.id} ownerId={me.id} />);
    await screen.findByText("方案内的活");

    const card = screen.getByTestId("board-card-p1");
    expect(within(card).getByText(/方案 · 方案甲/)).toBeInTheDocument();
    const standalone = screen.getByTestId("board-card-p3");
    expect(within(standalone).queryByText(/方案 ·/)).not.toBeInTheDocument();
  });

  it("切换团队会清空筛选条件与打开的详情（筛选不串到别的团队）", async () => {
    vi.mocked(fetchWorkspaceTeam).mockResolvedValue(
      snapshot([task({ id: "a1", title: "A 队的活", status: "todo", assigneeId: bob.id })]),
    );
    const view = render(
      <TeamTaskBoard teamId="t1" members={members} currentUserId={me.id} ownerId={me.id} />,
    );
    await screen.findByText("A 队的活");

    // 在 t1 上打开详情，并设置「只看逾期 + 按鲍勃筛选」。
    fireEvent.click(screen.getByRole("button", { name: "查看任务详情 A 队的活" }));
    expect(await screen.findByRole("dialog", { name: "任务详情" })).toBeInTheDocument();
    fireEvent.click(screen.getByLabelText("按负责人筛选看板"));
    fireEvent.click(screen.getByRole("option", { name: bob.displayName }));
    fireEvent.click(screen.getByRole("button", { name: "只看逾期" }));

    // 切到 t2：新队的数据回来，筛选应清空、详情应关闭。
    vi.mocked(fetchWorkspaceTeam).mockResolvedValue({
      ...snapshot([task({ id: "b1", title: "B 队的活", planId: null, status: "todo", assigneeId: me.id })]),
      team: { ...snapshot([]).team, id: "t2", name: "B 队" },
    });
    view.rerender(
      <TeamTaskBoard teamId="t2" members={members} currentUserId={me.id} ownerId={me.id} />,
    );
    await screen.findByText("B 队的活");

    expect(screen.queryByRole("dialog", { name: "任务详情" })).not.toBeInTheDocument();
    expect(screen.getByLabelText("按负责人筛选看板")).toHaveTextContent("全部负责人");
    expect(screen.getByRole("button", { name: "只看逾期" })).toHaveAttribute("aria-pressed", "false");
  });

  it("只看逾期：只留逾期任务；已完成的不算逾期", async () => {
    const past = "2020-01-01T00:00:00.000Z";
    vi.mocked(fetchWorkspaceTeam).mockResolvedValue(
      snapshot([
        task({ id: "o1", title: "逾期未做", status: "todo", dueAt: past }),
        task({ id: "o2", title: "没到期", status: "todo", dueAt: "2099-01-01T00:00:00.000Z" }),
        task({ id: "o3", title: "逾期已完成", status: "done", reviewState: "approved", dueAt: past }),
      ]),
    );
    render(<TeamTaskBoard teamId="t1" members={members} currentUserId={me.id} ownerId={me.id} />);
    await screen.findByText("逾期未做");

    fireEvent.click(screen.getByRole("button", { name: "只看逾期" }));
    expect(screen.getByText("逾期未做")).toBeInTheDocument();
    expect(screen.queryByText("没到期")).not.toBeInTheDocument();
    expect(screen.queryByText("逾期已完成")).not.toBeInTheDocument();
  });

  it("降噪：空闲时不铺常驻拖动提示 / 每列解释，拖起时才给轻提示", async () => {
    vi.mocked(fetchWorkspaceTeam).mockResolvedValue(
      snapshot([task({ id: "k1", title: "写周报初稿", status: "todo", assigneeId: me.id })]),
    );
    render(<TeamTaskBoard teamId="t1" members={members} currentUserId={me.id} ownerId={me.id} />);
    const card = await screen.findByTestId("board-card-k1");

    expect(screen.queryByText(/拖动卡片即可改状态/)).not.toBeInTheDocument();
    expect(screen.queryByText("还没人动手")).not.toBeInTheDocument();
    fireEvent.dragStart(card, { dataTransfer: { setData: vi.fn(), effectAllowed: "move" } });
    expect(screen.getByRole("status")).toHaveTextContent("松手放到「待验收」即交活");
  });

  it("详情「在对话中推进」复用已绑定会话并带回任务上下文（P2-2）", async () => {
    vi.mocked(fetchWorkspaceTeam).mockResolvedValue(
      snapshot([task({ id: "k1", title: "写周报初稿", detail: "列出本周重点" })]),
    );
    vi.mocked(getTaskSession).mockReturnValue("c-bound");
    render(<TeamTaskBoard teamId="t1" members={members} currentUserId={me.id} ownerId={me.id} />);
    fireEvent.click(await screen.findByRole("button", { name: "查看任务详情 写周报初稿" }));
    fireEvent.click(screen.getByTestId("board-chat-k1"));

    await waitFor(() => expect(useUiStore.getState().taskDraft?.taskId).toBe("k1"));
    expect(startNewConversationIn).not.toHaveBeenCalled();
    expect(useUiStore.getState().activeConversationId).toBe("c-bound");
    expect(useUiStore.getState().taskDraft?.text).toContain("写周报初稿");
    expect(useUiStore.getState().taskDraft?.text).toContain("列出本周重点");
  });

  it("详情「在对话中推进」无绑定时新建会话并 bindTaskSession（P2-2）", async () => {
    vi.mocked(fetchWorkspaceTeam).mockResolvedValue(
      snapshot([task({ id: "k1", title: "写周报初稿" })]),
    );
    render(<TeamTaskBoard teamId="t1" members={members} currentUserId={me.id} ownerId={me.id} />);
    fireEvent.click(await screen.findByRole("button", { name: "查看任务详情 写周报初稿" }));
    fireEvent.click(screen.getByTestId("board-chat-k1"));

    await waitFor(() => expect(startNewConversationIn).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(useUiStore.getState().taskDraft?.taskId).toBe("k1"));
    expect(bindTaskSession).toHaveBeenCalledWith("k1", "c-new", { teamId: "t1" });
    expect(useUiStore.getState().taskDraft?.conversationId).toBe("c-new");
  });
});
