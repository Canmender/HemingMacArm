import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { TeamTask, TeamWorkspaceSnapshot } from "@heming/shared";
import type { BlueprintNodeDTO } from "../../lib/v2Contract.js";
import {
  createTeamTask,
  fetchWorkspaceTeam,
  fetchWorkspaceTeams,
  updateTeamTask,
} from "../../lib/api.js";
import { useAuthStore } from "../../store/auth.js";
import { useBlueprintStore } from "../../store/blueprint.js";
import { CANVAS_FILE_DRAG_MIME, encodeCanvasFileDrag } from "../../lib/blueprint/fileDrag.js";
import { TaskDrawer } from "./TaskDrawer.js";

vi.mock("../../lib/api.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/api.js")>();
  return {
    ...actual,
    fetchWorkspaceTeams: vi.fn(),
    fetchWorkspaceTeam: vi.fn(),
    createTeamTask: vi.fn(),
    updateTeamTask: vi.fn(),
  };
});

const iso = "2026-11-28T10:00:00.000Z";
const me = { id: "u1", username: "me", displayName: "我" };
const peer = { id: "u2", username: "peer", displayName: "林晚" };

function task(over: Partial<TeamTask>): TeamTask {
  return {
    id: "task-1",
    teamId: "team-1",
    planId: null,
    title: "待认领任务",
    detail: "把发布清单补齐",
    assigneeId: null,
    status: "todo",
    priority: "normal",
    createdBy: peer.id,
    createdAt: iso,
    updatedAt: iso,
    dueAt: null,
    attachmentFileId: null,
    ...over,
  };
}

function snapshot(tasks: TeamTask[]): TeamWorkspaceSnapshot {
  return {
    team: { id: "team-1", name: "产品组", goal: "按时发布", ownerId: me.id, createdAt: iso, updatedAt: iso },
    members: [
      { user: me, role: "owner", joinedAt: iso, online: true },
      { user: peer, role: "member", joinedAt: iso, online: true },
    ],
    plans: [],
    tasks,
  };
}

beforeEach(() => {
  useAuthStore.setState({ user: me, token: "test-token", status: "authed" });
  useBlueprintStore.setState({ teamId: "team-1" });
  vi.mocked(fetchWorkspaceTeams).mockReset().mockResolvedValue({
    teams: [{ id: "team-1", name: "产品组", goal: "按时发布", ownerId: me.id, createdAt: iso, updatedAt: iso }],
  });
  vi.mocked(fetchWorkspaceTeam).mockReset().mockResolvedValue(snapshot([
    task({ id: "inbox", title: "待认领任务", assigneeId: null, status: "todo", dueAt: "2026-11-29T10:00:00.000Z" }),
    task({ id: "active", title: "正在推进", assigneeId: me.id, status: "doing" }),
    task({ id: "done", title: "已经交付", assigneeId: me.id, status: "done", result: "已完成验收" }),
  ]));
  vi.mocked(updateTeamTask).mockReset();
  vi.mocked(createTeamTask).mockReset();
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("右侧任务抽屉", () => {
  it("拉开抽屉后按状态显示文件袋任务，并可接取未认领任务", async () => {
    vi.mocked(updateTeamTask).mockResolvedValueOnce(task({
      id: "inbox",
      title: "待认领任务",
      assigneeId: me.id,
      status: "doing",
    }));
    render(<TaskDrawer />);

    fireEvent.click(screen.getByRole("button", { name: "打开任务抽屉" }));
    const drawer = await screen.findByRole("dialog", { name: "任务抽屉" });
    expect(await within(drawer).findByRole("button", { name: "待接取：待认领任务" })).toBeInTheDocument();
    expect(within(drawer).getByRole("button", { name: "进行中：正在推进" })).toBeInTheDocument();
    expect(within(drawer).getByRole("button", { name: "已完成：已经交付" })).toBeInTheDocument();

    fireEvent.click(within(drawer).getByRole("button", { name: "待接取：待认领任务" }));
    const detail = within(drawer).getByRole("region", { name: "任务详情 待认领任务" });
    fireEvent.click(within(detail).getByRole("button", { name: "接取任务" }));

    await waitFor(() => expect(updateTeamTask).toHaveBeenCalledWith("team-1", "inbox", {
      assigneeId: me.id,
      status: "doing",
    }));
    expect(await within(drawer).findByRole("button", { name: "进行中：待认领任务" })).toBeInTheDocument();
  });

  it("自行创建任务后放入进行中，并自动选中详情", async () => {
    vi.mocked(createTeamTask).mockResolvedValue(task({
      id: "new-task",
      title: "自己创建的任务",
      detail: "写清交付口径",
      assigneeId: me.id,
      status: "todo",
      createdBy: me.id,
    }));
    vi.mocked(updateTeamTask).mockResolvedValue(task({
      id: "new-task",
      title: "自己创建的任务",
      detail: "写清交付口径",
      assigneeId: me.id,
      status: "doing",
      createdBy: me.id,
    }));
    render(<TaskDrawer />);

    fireEvent.click(screen.getByRole("button", { name: "打开任务抽屉" }));
    const drawer = await screen.findByRole("dialog", { name: "任务抽屉" });
    await within(drawer).findByRole("button", { name: "待接取：待认领任务" });
    fireEvent.click(within(drawer).getByRole("button", { name: "新任务" }));
    fireEvent.change(within(drawer).getByLabelText("任务标题"), { target: { value: "自己创建的任务" } });
    fireEvent.change(within(drawer).getByLabelText("补充说明"), { target: { value: "写清交付口径" } });
    fireEvent.click(within(drawer).getByRole("button", { name: "创建并开始" }));

    await waitFor(() => expect(createTeamTask).toHaveBeenCalledWith("team-1", expect.objectContaining({
      title: "自己创建的任务",
      assigneeId: me.id,
    })));
    await waitFor(() => expect(updateTeamTask).toHaveBeenCalledWith("team-1", "new-task", { status: "doing" }));
    expect(await within(drawer).findByRole("region", { name: "任务详情 自己创建的任务" })).toBeInTheDocument();
  });

  it("已指定执行人的待办直接进入该成员的进行中，而不是待接取", async () => {
    vi.mocked(fetchWorkspaceTeam).mockResolvedValue(snapshot([
      task({ id: "assigned-todo", title: "已指派待办", assigneeId: me.id, status: "todo" }),
    ]));
    render(<TaskDrawer />);

    fireEvent.click(screen.getByRole("button", { name: "打开任务抽屉" }));
    const drawer = await screen.findByRole("dialog", { name: "任务抽屉" });
    expect(await within(drawer).findByRole("button", { name: "进行中：已指派待办" })).toBeInTheDocument();
    expect(within(drawer).queryByRole("button", { name: "待接取：已指派待办" })).toBeNull();
  });

  it("文件拖到窗口右侧时自动拉开任务抽屉", async () => {
    render(<TaskDrawer />);
    const event = new Event("dragover", { bubbles: true });
    Object.defineProperty(event, "clientX", { value: window.innerWidth - 20 });
    window.dispatchEvent(event);
    await waitFor(() => expect(screen.getByTestId("v2-task-drawer").className).toContain("is-open"));
  });

  it("同一万能卡的多条待办合并成一个文件袋，并可直接拖入文件", async () => {
    const grouped = [
      task({ id: "todo-a", title: "方案 A", assigneeId: me.id, status: "doing", todoGroupId: "card-1", todoGroupTitle: "万能卡 Alpha" }),
      task({ id: "todo-b", title: "方案 B", assigneeId: me.id, status: "doing", todoGroupId: "card-1", todoGroupTitle: "万能卡 Alpha" }),
    ];
    vi.mocked(fetchWorkspaceTeam).mockResolvedValue(snapshot(grouped));
    vi.mocked(updateTeamTask).mockImplementation(async (_teamId, taskId, body) => {
      const current = grouped.find((item) => item.id === taskId)!;
      return { ...current, ...body, bagFiles: body.bagFiles ?? current.bagFiles };
    });
    render(<TaskDrawer />);
    fireEvent.click(screen.getByRole("button", { name: "打开任务抽屉" }));
    const drawer = await screen.findByRole("dialog", { name: "任务抽屉" });
    expect(await within(drawer).findByRole("button", { name: "拖动排序 万能卡 Alpha" })).toBeInTheDocument();
    expect(within(drawer).getByRole("button", { name: "进行中：方案 A" })).toBeInTheDocument();
    expect(within(drawer).getByRole("button", { name: "进行中：方案 B" })).toBeInTheDocument();

    const folder = drawer.querySelector('[data-folder-key="group:team-1:card-1"]') as HTMLElement;
    expect(folder.dataset.folderOwner).toBe("team");
    expect(folder.style.getPropertyValue("--folder-accent")).toContain("var(--v2-");
    const file = { fileId: "f-1", name: "方案.pdf", mime: "application/pdf", size: 1024, uploadedAt: 1 };
    fireEvent.drop(folder, {
      dataTransfer: {
        types: [CANVAS_FILE_DRAG_MIME],
        getData: () => encodeCanvasFileDrag({ ...file, kind: "resource" }),
      },
    });
    await waitFor(() => expect(updateTeamTask).toHaveBeenCalledWith("team-1", "todo-a", { bagFiles: [file] }));
  });

  it("抽屉里完成任务后会回写画布待办为已划掉", async () => {
    const node = {
      id: "canvas-todo",
      teamId: "team-1",
      kind: "work",
      code: "W-1",
      title: "正在推进",
      summary: "",
      ownerId: me.id,
      ownerName: me.displayName,
      dueLabel: "",
      x: 0,
      y: 0,
      nudgeCount: 0,
      status: "active",
      updatedAt: iso,
      meta: { cardType: "todo", linkedTodoTaskId: "active", linkedTodoTeamId: "team-1" },
    } satisfies BlueprintNodeDTO;
    const originalUpdateNode = useBlueprintStore.getState().updateNode;
    const updateNode = vi.fn().mockResolvedValue(true);
    useBlueprintStore.setState({ nodes: [node], wires: [], updateNode });
    vi.mocked(updateTeamTask).mockResolvedValueOnce(task({
      id: "active",
      title: "正在推进",
      assigneeId: me.id,
      status: "done",
      result: "已完成",
    }));
    try {
      render(<TaskDrawer />);
      fireEvent.click(screen.getByRole("button", { name: "打开任务抽屉" }));
      const drawer = await screen.findByRole("dialog", { name: "任务抽屉" });
      fireEvent.click(await within(drawer).findByRole("button", { name: "进行中：正在推进" }));
      updateNode.mockClear();
      fireEvent.change(within(drawer).getByPlaceholderText("写一句做成了什么、怎么验证的"), {
        target: { value: "已完成" },
      });
      fireEvent.click(within(drawer).getByRole("button", { name: "标记完成" }));

      await waitFor(() => expect(updateNode).toHaveBeenCalledWith("canvas-todo", expect.objectContaining({
        status: "accepted",
      })));
    } finally {
      useBlueprintStore.setState({ updateNode: originalUpdateNode, nodes: [] });
    }
  });

  it("自己创建的团队任务使用白色文件袋，区别于其他团队任务", async () => {
    vi.mocked(fetchWorkspaceTeam).mockResolvedValue(snapshot([
      task({ id: "mine", title: "我创建的任务", assigneeId: me.id, status: "doing", createdBy: me.id }),
      task({ id: "peer", title: "队友创建的任务", assigneeId: me.id, status: "doing", createdBy: peer.id }),
    ]));
    render(<TaskDrawer />);
    fireEvent.click(screen.getByRole("button", { name: "打开任务抽屉" }));
    const drawer = await screen.findByRole("dialog", { name: "任务抽屉" });
    await within(drawer).findByRole("button", { name: "进行中：我创建的任务" });
    const folders = Array.from(drawer.querySelectorAll<HTMLElement>(".v2-task-folder"));
    expect(folders.find((folder) => folder.textContent?.includes("我创建的任务"))?.dataset.folderOwner).toBe("personal");
    expect(folders.find((folder) => folder.textContent?.includes("队友创建的任务"))?.dataset.folderOwner).toBe("team");
  });

  it("进行中的任务填写交付结论后移入已完成", async () => {
    vi.mocked(updateTeamTask).mockResolvedValueOnce(task({
      id: "active",
      title: "正在推进",
      assigneeId: me.id,
      status: "done",
      result: "已经跑完全量测试",
    }));
    render(<TaskDrawer />);

    fireEvent.click(screen.getByRole("button", { name: "打开任务抽屉" }));
    const drawer = await screen.findByRole("dialog", { name: "任务抽屉" });
    fireEvent.click(await within(drawer).findByRole("button", { name: "进行中：正在推进" }));
    fireEvent.change(within(drawer).getByPlaceholderText("写一句做成了什么、怎么验证的"), {
      target: { value: "已经跑完全量测试" },
    });
    fireEvent.click(within(drawer).getByRole("button", { name: "标记完成" }));

    await waitFor(() => expect(updateTeamTask).toHaveBeenCalledWith("team-1", "active", {
      status: "done",
      result: "已经跑完全量测试",
    }));
    expect(await within(drawer).findByRole("button", { name: "已完成：正在推进" })).toBeInTheDocument();
  });

  it("多团队任务清晰标注队伍徽标，并支持按团队切换筛选", async () => {
    vi.mocked(fetchWorkspaceTeams).mockResolvedValue({
      teams: [
        { id: "team-1", name: "产品组", goal: "按时发布", ownerId: me.id, createdAt: iso, updatedAt: iso },
        { id: "team-2", name: "算法组", goal: "模型提效", ownerId: peer.id, createdAt: iso, updatedAt: iso },
      ],
    });
    vi.mocked(fetchWorkspaceTeam).mockImplementation(async (teamId: string) => {
      if (teamId === "team-2") {
        return {
          team: { id: "team-2", name: "算法组", goal: "模型提效", ownerId: peer.id, createdAt: iso, updatedAt: iso },
          members: [{ user: me, role: "member", joinedAt: iso, online: true }],
          plans: [],
          tasks: [task({ id: "algo-1", teamId: "team-2", title: "训练评测", assigneeId: me.id, status: "doing" })],
        };
      }
      return snapshot([
        task({ id: "prod-1", teamId: "team-1", title: "版本发布", assigneeId: me.id, status: "doing" }),
      ]);
    });

    render(<TaskDrawer />);
    fireEvent.click(screen.getByRole("button", { name: "打开任务抽屉" }));
    const drawer = await screen.findByRole("dialog", { name: "任务抽屉" });

    expect(await within(drawer).findByRole("button", { name: "进行中：版本发布" })).toBeInTheDocument();
    expect(within(drawer).getByRole("button", { name: "进行中：训练评测" })).toBeInTheDocument();

    const filterBar = within(drawer).getByRole("tablist", { name: "按团队筛选任务" });
    expect(within(filterBar).getByRole("tab", { name: /全部团队/ })).toBeInTheDocument();
    const algoTab = within(filterBar).getByRole("tab", { name: /算法组/ });
    fireEvent.click(algoTab);

    expect(within(drawer).getByRole("button", { name: "进行中：训练评测" })).toBeInTheDocument();
    expect(within(drawer).queryByRole("button", { name: "进行中：版本发布" })).toBeNull();
  });
});
