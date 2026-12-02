/**
 * 画桌卡片：万能卡无完成/删除钮，待办卡单独承载内容、时间、人员与完成状态。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { BlueprintNodeKind } from "../../lib/v2Contract.js";
import { createTeamTask, updateTeamTask } from "../../lib/api.js";
import type { TeamTask } from "@heming/shared";
import { KIND_LABEL } from "../../lib/blueprint/derive.js";
import { useBlueprintStore } from "../../store/blueprint.js";
import { BlueprintNodeCard } from "./BlueprintNodeCard.js";
import type { BlueprintNodeCardProps } from "./BlueprintNodeCard.js";
import { makeNode, resetBlueprintStore, seedDesk } from "./fixtures.test-fixtures.js";

vi.mock("../../lib/api.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/api.js")>();
  return {
    ...actual,
    createTeamTask: vi.fn(),
    updateTeamTask: vi.fn(),
  };
});


function renderCard(node: BlueprintNodeCardProps["node"], overrides: Partial<BlueprintNodeCardProps> = {}) {
  const props: BlueprintNodeCardProps = {
    node,
    selected: false,
    lit: false,
    dimmed: false,
    conflicted: false,
    connectedPins: new Set<string>(),
    collisionWires: [],
    onCardPointerDown: vi.fn(),
    onCardContextMenu: vi.fn(),
    ...overrides,
  };
  return render(<BlueprintNodeCard {...props} />);
}

function teamTask(over: Partial<TeamTask>): TeamTask {
  return {
    id: "task-sync",
    teamId: "team-1",
    planId: null,
    title: "配色待办",
    detail: "",
    assigneeId: "member-lin",
    status: "todo",
    priority: "normal",
    createdBy: "member-you",
    createdAt: "2026-11-28T10:00:00.000Z",
    updatedAt: "2026-11-28T10:00:00.000Z",
    dueAt: null,
    attachmentFileId: null,
    ...over,
  };
}


afterEach(() => {
  cleanup();
  resetBlueprintStore();
  vi.mocked(createTeamTask).mockReset();
  vi.mocked(updateTeamTask).mockReset();
});

describe("极简万能卡片", () => {
  it("五类数据统一渲染为极简卡，无旧版色条与引脚列", () => {
    const kinds: BlueprintNodeKind[] = ["work", "review", "repo", "rule", "handoff"];
    for (const kind of kinds) {
      const node = makeNode({ id: `node-${kind}`, kind, title: `关于${kind}的卡`, x: 0, y: 0 });
      const { unmount } = renderCard(node);
      const card = screen.getByTestId(`blueprint-node-node-${kind}`);
      expect(card.className).toContain("bp-card--minimal");
      expect(card.getAttribute("data-kind")).toBe(kind);
      expect(card.getAttribute("aria-label")).toContain(KIND_LABEL[kind]);
      expect(within(card).getByText(node.title)).toBeTruthy();
      expect(card.querySelectorAll("[data-pin-slot]")).toHaveLength(0);
      unmount();
    }
  });

  it("四边居中悬停连线点齐全，按下任意圆点即可起线", () => {
    const node = makeNode({ id: "work-a", kind: "work", x: 0, y: 0 });
    seedDesk([node]);
    renderCard(node);
    const card = screen.getByTestId("blueprint-node-work-a");
    for (const side of ["top", "right", "bottom", "left"]) {
      expect(card.querySelector(`.bp-edge-dot--${side}`)).toBeTruthy();
    }
    const rightDot = card.querySelector<HTMLElement>(".bp-edge-dot--right")!;
    fireEvent.pointerDown(rightDot, { button: 0, clientX: 268, clientY: 60 });
    expect(useBlueprintStore.getState().pending?.fromNode).toBe("work-a");
  });

  it("万能卡不展示负责人，也不留负责人占位栏", () => {
    const node = makeNode({
      id: "work-a",
      kind: "work",
      ownerId: "member-lin",
      ownerName: "林晚、周叙",
      meta: {
        ownerIdsJson: JSON.stringify([
          { userId: "member-lin", displayName: "林晚" },
          { userId: "member-zhou", displayName: "周叙" },
        ]),
      },
    });
    renderCard(node);
    const card = screen.getByTestId("blueprint-node-work-a");
    expect(card.querySelector(".bp-card-stamps")).toBeNull();
    expect(within(card).queryByText("林晚")).toBeNull();
    expect(card.getAttribute("aria-label")).not.toContain("负责人");
  });

  it("万能卡不再显示完成圈与右上删除钮，并应用所选颜色", () => {
    renderCard(makeNode({ id: "work-a", kind: "work", title: "普通卡片", meta: { cardColor: "sage" } }));
    const card = screen.getByTestId("blueprint-node-work-a");
    expect(within(card).queryByRole("button", { name: /标记完成|取消完成/ })).toBeNull();
    expect(within(card).queryByRole("button", { name: /删除/ })).toBeNull();
    expect(card.className).toContain("bp-card--color-sage");
    expect(card.getAttribute("data-card-color")).toBe("sage");
  });

  it("卡片内多条便签可通过拖动手柄调整顺序", async () => {
    const notes = [
      { id: "sticky-a", text: "第一条", color: "butter", createdAt: 1 },
      { id: "sticky-b", text: "第二条", color: "mint", createdAt: 2 },
    ];
    const node = makeNode({
      id: "work-stickies",
      kind: "work",
      title: "带便签的卡",
      meta: { stickyNotesJson: JSON.stringify(notes) },
    });
    seedDesk([node]);
    renderCard(node);
    const card = screen.getByTestId("blueprint-node-work-stickies");
    const secondGrip = within(card).getByRole("button", { name: "拖动调整便签位置：第二条" });
    const firstNote = within(card).getByRole("group", { name: /卡片内便签「第一条」/ });

    fireEvent.dragStart(secondGrip);
    fireEvent.dragOver(firstNote);
    fireEvent.drop(firstNote, { dataTransfer: { getData: () => "sticky-b" } });

    await vi.waitFor(() => {
      const meta = JSON.parse(String(useBlueprintStore.getState().nodes[0]?.meta?.stickyNotesJson));
      expect(meta.map((item: { id: string }) => item.id)).toEqual(["sticky-b", "sticky-a"]);
    });
  });

  it("待办卡渲染内容、时间、人员与完成按钮", async () => {
    const node = makeNode({
      id: "todo-a",
      kind: "work",
      title: "整理发布清单",
      ownerId: "member-lin",
      ownerName: "林晚",
      dueLabel: "今天 18:00",
      meta: { cardType: "todo" },
    });
    seedDesk([node]);
    renderCard(node);
    const card = screen.getByTestId("blueprint-node-todo-a");
    expect(card.getAttribute("data-card-type")).toBe("todo");
    expect(within(card).getByRole("textbox", { name: "待办内容" })).toHaveValue("整理发布清单");
    expect(within(card).getByRole("button", { name: "今天 18:00" })).toBeInTheDocument();
    expect(within(card).getByRole("button", { name: "林晚" })).toBeInTheDocument();
    fireEvent.click(within(card).getByRole("button", { name: "标记完成 整理发布清单" }));
    await vi.waitFor(() => expect(useBlueprintStore.getState().nodes[0]?.status).toBe("accepted"));

    fireEvent.doubleClick(within(card).getByRole("textbox", { name: "待办内容" }));
    expect(useBlueprintStore.getState().dossierNodeId).toBeNull();
  });

  it("待办卡可选择颜色并保存到 meta.cardColor", async () => {
    const node = makeNode({
      id: "todo-color",
      kind: "work",
      title: "配色待办",
      meta: { cardType: "todo", cardColor: "sage" },
    });
    seedDesk([node]);
    renderCard(node);
    const card = screen.getByTestId("blueprint-node-todo-color");
    expect(card.className).toContain("bp-card--color-sage");
    expect(card.getAttribute("data-card-color")).toBe("sage");
    expect(within(card).getByRole("radio", { name: "待办颜色：竹青" })).toHaveAttribute("aria-checked", "true");
    fireEvent.click(within(card).getByRole("radio", { name: "待办颜色：琥珀" }));
    await vi.waitFor(() => {
      expect(useBlueprintStore.getState().nodes[0]?.meta?.cardColor).toBe("amber");
    });
  });


  it("待办时间和执行人使用卡内浮窗，不打开详情卷宗", async () => {
    const node = makeNode({
      id: "todo-popover",
      kind: "work",
      title: "整理发布清单",
      ownerId: null,
      ownerName: "",
      meta: { cardType: "todo" },
    });
    seedDesk([node]);
    renderCard(node);
    const card = screen.getByTestId("blueprint-node-todo-popover");

    fireEvent.click(within(card).getByRole("button", { name: "设置时间" }));
    expect(within(card).getByRole("dialog", { name: "设置待办时间" })).toBeInTheDocument();
    expect(useBlueprintStore.getState().dossierNodeId).toBeNull();
    fireEvent.change(within(card).getByLabelText("待办截止时间"), { target: { value: "2026-11-29T18:00" } });
    fireEvent.click(within(card).getByRole("button", { name: "保存时间" }));

    await vi.waitFor(() => {
      const updated = useBlueprintStore.getState().nodes[0];
      expect(updated?.dueLabel).toBe("2026-11-29 18:00");
      expect(updated?.meta?.todoDueAt).toBe(new Date("2026-11-29T18:00").toISOString());
    });
    expect(useBlueprintStore.getState().dossierNodeId).toBeNull();
  });

  it("选择执行人后把待办同步成该成员的任务抽屉任务", async () => {
    const node = makeNode({
      id: "todo-owner",
      kind: "work",
      title: "跑完整回归",
      ownerId: null,
      ownerName: "",
      meta: { cardType: "todo" },
    });
    seedDesk([node]);
    useBlueprintStore.setState({ localOnly: false, teamId: "team-1", teamName: "研发组" });
    vi.mocked(createTeamTask).mockResolvedValue(teamTask({ id: "task-sync", title: "跑完整回归" }));
    renderCard(node);
    const card = screen.getByTestId("blueprint-node-todo-owner");

    fireEvent.click(within(card).getByRole("button", { name: "添加人员" }));
    const dialog = within(card).getByRole("dialog", { name: "选择待办执行人" });
    fireEvent.click(within(dialog).getByRole("option", { name: /林晚/ }));

    await vi.waitFor(() => expect(createTeamTask).toHaveBeenCalledWith("team-1", expect.objectContaining({
      title: "跑完整回归",
      assigneeId: "member-lin",
    })));
    await vi.waitFor(() => {
      const updated = useBlueprintStore.getState().nodes[0];
      expect(updated?.ownerName).toBe("林晚");
      expect(updated?.meta?.linkedTodoTaskId).toBe("task-sync");
      expect(updated?.meta?.linkedTodoTeamId).toBe("team-1");
    });
    expect(useBlueprintStore.getState().dossierNodeId).toBeNull();
  });


  it("未指定执行人的待办也会创建为待接取任务", async () => {
    const node = makeNode({
      id: "todo-unassigned",
      kind: "work",
      title: "新待办",
      ownerId: null,
      ownerName: "",
      meta: { cardType: "todo" },
    });
    seedDesk([node]);
    useBlueprintStore.setState({ localOnly: false, teamId: "team-1", teamName: "研发组" });
    vi.mocked(createTeamTask).mockResolvedValue(teamTask({
      id: "task-unassigned",
      title: "整理发布资料",
      assigneeId: null,
      status: "todo",
    }));
    renderCard(node);
    const card = screen.getByTestId("blueprint-node-todo-unassigned");
    const content = within(card).getByRole("textbox", { name: "待办内容" });
    fireEvent.change(content, { target: { value: "整理发布资料" } });
    fireEvent.blur(content);

    await vi.waitFor(() => expect(createTeamTask).toHaveBeenCalledWith("team-1", expect.objectContaining({
      title: "整理发布资料",
      assigneeId: null,
    })));
    await vi.waitFor(() => expect(useBlueprintStore.getState().nodes[0]?.meta?.linkedTodoTaskId).toBe("task-unassigned"));
    expect(updateTeamTask).not.toHaveBeenCalled();
  });

  it("通用卡内嵌待办组件可勾选与移出", async () => {
    const node = makeNode({
      id: "work-with-todo",
      kind: "work",
      title: "发布准备",
      meta: {
        todoItemsJson: JSON.stringify([
          { id: "todo-a", text: "跑回归", dueLabel: "今天 18:00", ownerName: "林晚", done: false, color: "cinnabar", createdAt: 1 },
        ]),
      },
    });
    seedDesk([node]);
    renderCard(node);
    const card = screen.getByTestId("blueprint-node-work-with-todo");
    expect(card.className).toContain("bp-card--has-todos");
    expect(within(card).getByText("跑回归")).toBeInTheDocument();
    expect(card.querySelector(".bp-card-todo-item")?.getAttribute("data-color")).toBe("cinnabar");

    fireEvent.click(within(card).getByRole("button", { name: "完成 跑回归" }));
    await vi.waitFor(() => {
      const meta = JSON.parse(String(useBlueprintStore.getState().nodes[0]?.meta?.todoItemsJson));
      expect(meta[0].done).toBe(true);
    });

    fireEvent.click(within(card).getByRole("button", { name: "移出待办 跑回归" }));
    await vi.waitFor(() => {
      const meta = JSON.parse(String(useBlueprintStore.getState().nodes[0]?.meta?.todoItemsJson));
      expect(meta).toHaveLength(0);
    });
  });

  it("即使旧数据带 sample 标记，也不再显示「草图」角标", () => {
    renderCard(makeNode({ id: "work-a", kind: "work", meta: { sample: true } }));
    expect(within(screen.getByTestId("blueprint-node-work-a")).queryByText("草图")).toBeNull();
  });

  it("双击卡片或标题进入卷宗编辑页；撞车时标红 bp-card--conflict", () => {
    const node = makeNode({ id: "repo-a", kind: "repo", title: "会话模块" });
    seedDesk([node]);
    renderCard(node, { conflicted: true });
    const card = screen.getByTestId("blueprint-node-repo-a");
    expect(card.className).toContain("bp-card--conflict");
    fireEvent.doubleClick(within(card).getByText("会话模块"));
    expect(useBlueprintStore.getState().dossierNodeId).toBe("repo-a");
  });
});
