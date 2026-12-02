/**
 * 画桌行为：右键建卡、拖线连线、悬空松手建卡并自动连线、断线、
 * 选卡、双击潜入卷宗、撞车与聚光。
 *
 * 坐标口径：jsdom 里画桌量不到尺寸，组件回落到 1280×800、缩放 1、pan 0，
 * 因此指针的 clientX/Y 就等于世界坐标，用例直接用 `pinWorldPoint()` 算引脚位置。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useBlueprintStore } from "../../store/blueprint.js";
import { useAuthStore } from "../../store/auth.js";
import { BlueprintDesk } from "./BlueprintDesk.js";
import { CANVAS_FILE_DRAG_MIME, encodeCanvasFileDrag } from "../../lib/blueprint/fileDrag.js";
import { cardHeight, pinWorldPoint } from "./geometry.js";
import {
  makeNode,
  makeWire,
  resetBlueprintStore,
  seedDesk,
  twoWorkNodes,
} from "./fixtures.test-fixtures.js";

function pinPoint(nodeId: string, pinId: string): { x: number; y: number } {
  const node = useBlueprintStore.getState().nodes.find((entry) => entry.id === nodeId);
  if (!node) throw new Error(`找不到卡片 ${nodeId}`);
  const point = pinWorldPoint(node, pinId);
  if (!point) throw new Error(`找不到引脚 ${pinId}`);
  return point;
}

function pinElement(nodeId: string, pinId: string): HTMLElement {
  const card = screen.getByTestId(`blueprint-node-${nodeId}`);
  const sideClass = pinId.endsWith("_in") ? ".bp-edge-dot--left" : ".bp-edge-dot--right";
  const slot = card.querySelector<HTMLElement>(sideClass);
  if (!slot) throw new Error(`卡片 ${nodeId} 上没有 ${sideClass}`);
  return slot;
}

function dragWire(from: { x: number; y: number }, to: { x: number; y: number }): void {
  fireEvent.pointerDown(pinElement("work-a", "flow_out"), {
    button: 0,
    pointerId: 1,
    clientX: from.x,
    clientY: from.y,
  });
  fireEvent.pointerMove(window, { pointerId: 1, clientX: to.x, clientY: to.y });
  fireEvent.pointerUp(window, { pointerId: 1, clientX: to.x, clientY: to.y });
}

afterEach(() => {
  cleanup();
  resetBlueprintStore();
  useAuthStore.setState({ user: null, token: null, status: "idle" });
});

describe("画桌 · 选中与聚光", () => {
  it("画桌是 application 角色，无右下角工具条", () => {
    seedDesk(twoWorkNodes());
    render(<BlueprintDesk />);
    const desk = screen.getByTestId("blueprint-desk");
    expect(desk.getAttribute("role")).toBe("application");
    expect(desk.getAttribute("aria-label")).toBe("蓝图共创桌");
    expect(within(desk).queryByText("本机草图")).toBeNull();
    expect(desk.querySelector(".bp-tools")).toBeNull();
    expect(screen.getByTestId("blueprint-canvas")).toBeTruthy();
  });

  it("点卡片选中、点空白取消选中", () => {
    seedDesk(twoWorkNodes());
    render(<BlueprintDesk />);
    fireEvent.pointerDown(screen.getByTestId("blueprint-node-work-a"), {
      button: 0,
      clientX: 40,
      clientY: 40,
    });
    expect(useBlueprintStore.getState().selectedNodeId).toBe("work-a");
    expect(screen.getByTestId("blueprint-node-work-a").getAttribute("data-selected")).toBe("true");

    fireEvent.pointerDown(screen.getByTestId("blueprint-desk"), {
      button: 0,
      clientX: 1000,
      clientY: 700,
    });
    expect(useBlueprintStore.getState().selectedNodeId).toBeNull();
  });

  it("聚光某个队友：他的卡亮着，别人的卡退暗", () => {
    seedDesk(twoWorkNodes(), [], { spotlightUserId: "member-lin" });
    render(<BlueprintDesk />);
    const lit = screen.getByTestId("blueprint-node-work-a");
    const dimmed = screen.getByTestId("blueprint-node-work-b");
    expect(lit.className).toContain("bp-card--lit");
    expect(dimmed.getAttribute("data-dimmed")).toBe("true");
  });
});

describe("画桌 · 右键平移不建卡", () => {
  it("空白右键弹出万能卡/便签菜单，但不直接新建卡片", async () => {
    seedDesk([]);
    render(<BlueprintDesk />);
    fireEvent.contextMenu(screen.getByTestId("blueprint-desk"), { clientX: 400, clientY: 300 });

    expect(screen.queryByTestId("node-palette")).toBeNull();
    expect(screen.getByTestId("desk-context-menu")).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: "新建万能卡" })).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: "新建便签" })).toBeTruthy();
    expect(useBlueprintStore.getState().nodes).toHaveLength(0);
    expect(useBlueprintStore.getState().wires).toHaveLength(0);
  });

  it("团队画板普通成员不能创建待办卡，个人画板不受此限制", async () => {
    seedDesk([]);
    useAuthStore.setState({
      user: { id: "u-member", username: "member", displayName: "普通成员" },
      token: "test",
      status: "authed",
    });
    useBlueprintStore.setState({
      activeBoardScope: "team",
      localOnly: false,
      teamId: "team-1",
      members: [{ userId: "u-member", displayName: "普通成员", role: "member", online: true }],
    });
    const { unmount } = render(<BlueprintDesk />);
    fireEvent.contextMenu(screen.getByTestId("blueprint-desk"), { clientX: 420, clientY: 260 });
    const todoItem = screen.getByRole("menuitem", { name: "新建待办（仅管理者）" });
    expect(todoItem).toBeDisabled();
    unmount();

    useBlueprintStore.setState({ activeBoardScope: "personal" });
    render(<BlueprintDesk />);
    fireEvent.contextMenu(screen.getByTestId("blueprint-desk"), { clientX: 420, clientY: 260 });
    expect(screen.getByRole("menuitem", { name: "新建待办" })).toBeEnabled();
  });

  it("从任务文件袋拖出的文件会在画布复制成卡片，原文件袋不受影响", async () => {
    seedDesk([]);
    render(<BlueprintDesk />);
    const file = { fileId: "bag-file", name: "方案.pdf", mime: "application/pdf", size: 2048, uploadedAt: 1 };
    fireEvent.drop(screen.getByTestId("blueprint-desk"), {
      clientX: 420,
      clientY: 260,
      dataTransfer: {
        files: [],
        types: [CANVAS_FILE_DRAG_MIME],
        getData: () => encodeCanvasFileDrag({ ...file, kind: "resource" }),
      },
    });
    await waitFor(() => expect(useBlueprintStore.getState().nodes).toHaveLength(1));
    const created = useBlueprintStore.getState().nodes[0]!;
    expect(created.meta?.cardType).toBe("resource");
    const refs = JSON.parse(String(created.meta?.resourcesJson));
    expect(refs[0]).toMatchObject({ fileId: "bag-file", name: "方案.pdf" });
  });

  it("个人看板的本地文件未上传时不能拖进团队看板", () => {
    seedDesk([]);
    useBlueprintStore.setState({ activeBoardScope: "team", activeBoardId: "team-1" });
    render(<BlueprintDesk />);
    const file = { fileId: "local-only", name: "本地草稿.pdf", mime: "application/pdf", size: 2048, uploadedAt: 1 };
    fireEvent.drop(screen.getByTestId("blueprint-desk"), {
      clientX: 420,
      clientY: 260,
      dataTransfer: {
        files: [],
        types: [CANVAS_FILE_DRAG_MIME],
        getData: () => encodeCanvasFileDrag({
          ...file,
          kind: "resource",
          originScope: "personal",
          originBoardId: "board-a",
          cloudSynced: false,
        }),
      },
    });
    expect(useBlueprintStore.getState().nodes).toHaveLength(0);
    expect(useBlueprintStore.getState().notices.at(-1)?.text).toContain("请先保存到云端");
  });

  it("右键选择新建资料卡，创建可上传资料的资源卡", async () => {
    seedDesk([]);
    render(<BlueprintDesk />);
    fireEvent.contextMenu(screen.getByTestId("blueprint-desk"), { clientX: 420, clientY: 260 });
    fireEvent.click(screen.getByRole("menuitem", { name: "新建资料卡" }));

    await waitFor(() => expect(useBlueprintStore.getState().nodes).toHaveLength(1));
    const created = useBlueprintStore.getState().nodes[0]!;
    expect(created.title).toBe("资料卡");
    expect(created.meta?.cardType).toBe("resource");
    const card = screen.getByTestId(`blueprint-node-${created.id}`);
    expect(card.getAttribute("data-card-type")).toBe("resource");
    expect(within(card).getByLabelText("选择资料文件")).toBeInTheDocument();
  });
  it("右键选择新建便签，并拖到万能卡上装入且拉长卡片", async () => {
    const universal = makeNode({ id: "work-a", kind: "work", title: "目标万能卡", x: 300, y: 200 });
    seedDesk([universal]);
    render(<BlueprintDesk />);

    fireEvent.contextMenu(screen.getByTestId("blueprint-desk"), { clientX: 120, clientY: 120 });
    expect(screen.getByRole("menuitem", { name: "新建待办" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("menuitem", { name: "新建便签" }));

    await waitFor(() => expect(useBlueprintStore.getState().nodes).toHaveLength(2));
    const sticky = useBlueprintStore.getState().nodes.find((n) => n.meta?.cardType === "sticky");
    expect(sticky).toBeTruthy();
    const stickyEl = screen.getByTestId(`blueprint-node-${sticky!.id}`);
    expect(stickyEl.getAttribute("data-card-type")).toBe("sticky");

    // 模拟将便签拖到万能卡上松手
    const targetEl = screen.getByTestId("blueprint-node-work-a");
    fireEvent.pointerDown(stickyEl, { button: 0, pointerId: 9, clientX: sticky!.x + 20, clientY: sticky!.y + 20 });
    fireEvent.pointerMove(window, { pointerId: 9, clientX: universal.x + 80, clientY: universal.y + 40 });
    fireEvent.pointerUp(window, { pointerId: 9, clientX: universal.x + 80, clientY: universal.y + 40 });

    await waitFor(() => expect(useBlueprintStore.getState().nodes).toHaveLength(1));
    const updatedUniversal = useBlueprintStore.getState().nodes[0];
    expect(updatedUniversal.meta?.stickyNotesJson).toBeTruthy();
    expect(targetEl.className).toContain("bp-card--has-stickies");

    const attachedNote = screen.getByRole("group", { name: /卡片内便签/ });
    fireEvent.pointerDown(attachedNote, { button: 0, pointerId: 21, clientX: 480, clientY: 420 });
    fireEvent.pointerMove(window, { pointerId: 21, clientX: 620, clientY: 560 });
    fireEvent.pointerUp(window, { pointerId: 21, clientX: 620, clientY: 560 });
    expect(useBlueprintStore.getState().nodes).toHaveLength(1);

    fireEvent.click(screen.getByRole("button", { name: "撕下便签放到画桌" }));
    await waitFor(() => expect(useBlueprintStore.getState().nodes).toHaveLength(2));
    const peeled = useBlueprintStore.getState().nodes.find((node) => node.meta?.cardType === "sticky");
    expect(peeled).toBeTruthy();
    expect(useBlueprintStore.getState().nodes.find((node) => node.id === "work-a")?.meta?.stickyNotesJson).toBe("[]");
  });
});

describe("画桌 · 便签重排动画", () => {
  it("便签交换顺序时用 FLIP 平滑移动，不直接瞬移", async () => {
    const notes = [
      { id: "sticky-a", text: "第一条", color: "butter", createdAt: 1 },
      { id: "sticky-b", text: "第二条", color: "mint", createdAt: 2 },
    ];
    const node = makeNode({
      id: "work-sticky-animation",
      kind: "work",
      title: "带动画便签",
      meta: { stickyNotesJson: JSON.stringify(notes) },
    });
    seedDesk([node]);
    const animate = vi.fn((..._args: unknown[]) => ({} as Animation));
    const originalAnimate = HTMLElement.prototype.animate;
    const originalRect = HTMLElement.prototype.getBoundingClientRect;
    Object.defineProperty(HTMLElement.prototype, "animate", { configurable: true, value: animate });
    const rectSpy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      const id = this.dataset.stickyId;
      if (!id) return originalRect.call(this);
      const siblings = Array.from(this.parentElement?.querySelectorAll<HTMLElement>("[data-sticky-id]") ?? []);
      const row = Math.max(0, siblings.indexOf(this));
      return {
        x: 0, y: row * 58, width: 210, height: 50, top: row * 58, left: 0, right: 210, bottom: row * 58 + 50,
        toJSON: () => ({}),
      } as DOMRect;
    });
    try {
      render(<BlueprintDesk />);
      const card = screen.getByTestId("blueprint-node-work-sticky-animation");
      const secondGrip = within(card).getByRole("button", { name: "拖动调整便签位置：第二条" });
      const firstNote = within(card).getByRole("group", { name: /卡片内便签「第一条」/ });
      fireEvent.dragStart(secondGrip);
      fireEvent.dragOver(firstNote);
      fireEvent.drop(firstNote, { dataTransfer: { getData: () => "sticky-b" } });
      await waitFor(() => expect(animate).toHaveBeenCalled());
      expect(animate.mock.calls[0]?.[0]).toEqual([
        { translate: "0px 58px", offset: 0 },
        { translate: "0 0", offset: 1 },
      ]);
    } finally {
      rectSpy.mockRestore();
      if (originalAnimate) Object.defineProperty(HTMLElement.prototype, "animate", { configurable: true, value: originalAnimate });
      else Reflect.deleteProperty(HTMLElement.prototype, "animate");
    }
  });
});


describe("画桌 · 待办卡拖入通用卡", () => {
  it("通用卡内待办可拖回画布，并保留时间、人员、完成状态和颜色", async () => {
    const universal = makeNode({
      id: "work-todo-host",
      kind: "work",
      title: "发布准备",
      x: 300,
      y: 200,
      meta: {
        todoItemsJson: JSON.stringify([
          { id: "todo-detach", text: "补回归", dueLabel: "今天 20:00", ownerId: "member-lin", ownerName: "林晚", done: true, color: "amber", createdAt: 1 },
        ]),
      },
    });
    seedDesk([universal]);
    render(<BlueprintDesk />);

    const item = screen.getByRole("button", { name: /拖动待办「补回归」/ });
    fireEvent.pointerDown(item, { button: 0, pointerId: 88, clientX: 380, clientY: 280 });
    fireEvent.pointerMove(window, { pointerId: 88, clientX: 760, clientY: 500 });
    fireEvent.pointerUp(window, { pointerId: 88, clientX: 760, clientY: 500 });

    await waitFor(() => expect(useBlueprintStore.getState().nodes).toHaveLength(2));
    const host = useBlueprintStore.getState().nodes.find((node) => node.id === "work-todo-host")!;
    const detached = useBlueprintStore.getState().nodes.find((node) => node.id !== "work-todo-host")!;
    expect(JSON.parse(String(host.meta?.todoItemsJson ?? "[]"))).toEqual([]);
    expect(detached).toMatchObject({
      title: "补回归",
      dueLabel: "今天 20:00",
      ownerId: "member-lin",
      ownerName: "林晚",
      status: "accepted",
      meta: { cardType: "todo", cardColor: "amber" },
    });
    expect(screen.getByTestId(`blueprint-node-${detached.id}`).getAttribute("data-card-type")).toBe("todo");
  });


  it("待办卡拖到通用卡上后成为内嵌组件，通用卡拉长且独立卡消失", async () => {
    const universal = makeNode({ id: "work-host", kind: "work", title: "发布准备", x: 300, y: 200 });
    const todo = makeNode({
      id: "todo-child",
      kind: "work",
      title: "跑完整回归",
      dueLabel: "今天 18:00",
      ownerName: "林晚",
      meta: { cardType: "todo" },
      x: 650,
      y: 240,
    });
    seedDesk([universal, todo]);
    render(<BlueprintDesk />);

    const todoEl = screen.getByTestId("blueprint-node-todo-child");
    fireEvent.pointerDown(todoEl, { button: 0, pointerId: 31, clientX: todo.x + 20, clientY: todo.y + 20 });
    fireEvent.pointerMove(window, { pointerId: 31, clientX: universal.x + 80, clientY: universal.y + 40 });
    fireEvent.pointerUp(window, { pointerId: 31, clientX: universal.x + 80, clientY: universal.y + 40 });

    await waitFor(() => expect(useBlueprintStore.getState().nodes).toHaveLength(1));
    const host = useBlueprintStore.getState().nodes[0]!;
    expect(host.id).toBe("work-host");
    const items = JSON.parse(String(host.meta?.todoItemsJson ?? "[]"));
    expect(items[0]).toMatchObject({ text: "跑完整回归", dueLabel: "今天 18:00", ownerName: "林晚" });
    const hostCard = screen.getByTestId("blueprint-node-work-host");
    expect(hostCard.className).toContain("bp-card--has-todos");
    expect(hostCard.querySelector(".bp-card-todo-item")).toBeTruthy();
  });
});

describe("画桌 · 拖线", () => {
  it("从执行流出口拖到兼容入口：落一条线，两端引脚都变实心", async () => {
    seedDesk(twoWorkNodes());
    render(<BlueprintDesk />);
    dragWire(pinPoint("work-a", "flow_out"), pinPoint("work-b", "flow_in"));

    await waitFor(() => expect(useBlueprintStore.getState().wires).toHaveLength(1));
    const wire = useBlueprintStore.getState().wires[0];
    expect(wire.type).toBe("flow");
    expect(wire.fromNode).toBe("work-a");
    expect(wire.toNode).toBe("work-b");
    expect(screen.getByTestId(`blueprint-wire-${wire.id}`)).toBeTruthy();
  });

  it("从输入引脚反向拉到输出引脚，仍按 out→in 落线", async () => {
    seedDesk(twoWorkNodes());
    render(<BlueprintDesk />);
    const from = pinPoint("work-b", "flow_in");
    const to = pinPoint("work-a", "flow_out");
    fireEvent.pointerDown(pinElement("work-b", "flow_in"), {
      button: 0,
      pointerId: 21,
      clientX: from.x,
      clientY: from.y,
    });
    fireEvent.pointerMove(window, { pointerId: 21, clientX: to.x, clientY: to.y });
    fireEvent.pointerUp(window, { pointerId: 21, clientX: to.x, clientY: to.y });

    await waitFor(() => expect(useBlueprintStore.getState().wires).toHaveLength(1));
    expect(useBlueprintStore.getState().wires[0]).toMatchObject({
      fromNode: "work-b",
      fromPin: "flow_out",
      toNode: "work-a",
      toPin: "flow_in",
      type: "flow",
    });
  });

  it("卡片上下边端口也能正常连线并记录 fromSide / toSide", async () => {
    const topCard = makeNode({ id: "work-top", kind: "work", x: 100, y: 0 });
    const bottomCard = makeNode({ id: "work-bottom", kind: "work", x: 100, y: 300 });
    seedDesk([topCard, bottomCard]);
    render(<BlueprintDesk />);

    const cardTopEl = screen.getByTestId("blueprint-node-work-top");
    const bottomDot = cardTopEl.querySelector<HTMLElement>(".bp-edge-dot--bottom")!;
    fireEvent.pointerDown(bottomDot, { button: 0, pointerId: 31, clientX: 234, clientY: 248 });
    fireEvent.pointerMove(window, { pointerId: 31, clientX: 234, clientY: 300 });
    fireEvent.pointerUp(window, { pointerId: 31, clientX: 234, clientY: 300 });

    await waitFor(() => expect(useBlueprintStore.getState().wires).toHaveLength(1));
    expect(useBlueprintStore.getState().wires[0]).toMatchObject({
      fromNode: "work-top",
      toNode: "work-bottom",
      meta: { fromSide: "bottom", toSide: "top" },
    });
  });
  it("拖到空白松手：直接新建一张通用卡片并自动连线", async () => {
    seedDesk([makeNode({ id: "work-a", kind: "work", x: 0, y: 0 })]);
    render(<BlueprintDesk />);
    const from = pinPoint("work-a", "flow_out");
    dragWire(from, { x: 700, y: 600 });

    await waitFor(() => expect(useBlueprintStore.getState().wires).toHaveLength(1));
    expect(screen.queryByTestId("node-palette")).toBeNull();
    const created = useBlueprintStore.getState().nodes.find((node) => node.id !== "work-a");
    expect(created).toBeTruthy();
    if (!created) return;
    expect(created.kind).toBe("work");
    expect(created.x).toBe(712);
    expect(created.y).toBe(612);
    const wire = useBlueprintStore.getState().wires[0];
    expect(wire.fromNode).toBe("work-a");
    expect(wire.toNode).toBe(created.id);
    expect(wire.toPin).toBe("flow_in");
    expect(useBlueprintStore.getState().pending).toBeNull();
  });

  it("点击连线只选中，按 Backspace 删除", async () => {
    seedDesk(twoWorkNodes(), [makeWire("wire-select", "work-a", "flow_out", "work-b", "flow_in", "flow")]);
    render(<BlueprintDesk />);
    const hit = screen.getByRole("button", { name: /会话续期弱网 到 验收续期链路/ });
    fireEvent.pointerDown(hit, { button: 0, pointerId: 40 });
    expect(screen.getByTestId("blueprint-wire-wire-select").getAttribute("class")).toContain("bp-wire--selected");

    fireEvent.keyDown(window, { key: "Backspace" });
    await waitFor(() => expect(useBlueprintStore.getState().wires).toHaveLength(0));
  });

  it("框选经过线条也会选中连线，并可 Backspace 批量删除", async () => {
    seedDesk(twoWorkNodes(), [makeWire("wire-marquee", "work-a", "flow_out", "work-b", "flow_in", "flow")]);
    render(<BlueprintDesk />);
    const desk = screen.getByTestId("blueprint-desk");
    fireEvent.pointerDown(desk, { button: 0, pointerId: 41, clientX: 280, clientY: 100 });
    fireEvent.pointerMove(window, { pointerId: 41, clientX: 340, clientY: 160 });
    fireEvent.pointerUp(window, { pointerId: 41, clientX: 340, clientY: 160 });

    await waitFor(() => expect(screen.getByTestId("blueprint-wire-wire-marquee").getAttribute("class")).toContain("bp-wire--selected"));
    fireEvent.keyDown(window, { key: "Backspace" });
    await waitFor(() => expect(useBlueprintStore.getState().wires).toHaveLength(0));
  });

  it("双击连线中点可写关系备注并持久化到 wire.meta", async () => {
    seedDesk(
      twoWorkNodes(),
      [makeWire("wire-label", "work-a", "flow_out", "work-b", "flow_in", "flow")],
    );
    render(<BlueprintDesk />);
    const pad = screen.getByRole("button", { name: /会话续期弱网 到 验收续期链路/ });
    fireEvent.doubleClick(pad);

    const input = await screen.findByLabelText("连线关系备注");
    fireEvent.change(input, { target: { value: "交付前置" } });
    fireEvent.keyDown(input, { key: "Enter" });

    await waitFor(() => {
      expect(useBlueprintStore.getState().wires[0]?.meta?.wireLabel).toBe("交付前置");
    });
    expect(await screen.findByText("交付前置")).toBeInTheDocument();
  });
  it("拖线中按 Esc：草线撤掉、不新建卡片", async () => {
    seedDesk([makeNode({ id: "work-a", kind: "work", x: 0, y: 0 })]);
    render(<BlueprintDesk />);
    const from = pinPoint("work-a", "flow_out");
    fireEvent.pointerDown(pinElement("work-a", "flow_out"), {
      button: 0,
      pointerId: 1,
      clientX: from.x,
      clientY: from.y,
    });
    fireEvent.pointerMove(window, { pointerId: 1, clientX: 800, clientY: 640 });
    expect(useBlueprintStore.getState().pending).not.toBeNull();

    fireEvent.keyDown(screen.getByTestId("blueprint-desk"), { key: "Escape" });
    fireEvent.pointerUp(window, { pointerId: 1, clientX: 800, clientY: 640 });
    expect(useBlueprintStore.getState().pending).toBeNull();
    expect(useBlueprintStore.getState().wires).toHaveLength(0);
    expect(useBlueprintStore.getState().nodes).toHaveLength(1);
  });
});

describe("画桌 · 断线", () => {
  it("连线单击只选中，Delete 才断开，避免误触", async () => {
    const nodes = twoWorkNodes();
    const wires = [makeWire("wire-1", "work-a", "flow_out", "work-b", "flow_in", "flow")];
    seedDesk(nodes, wires);
    render(<BlueprintDesk />);
    const line = screen.getByTestId("blueprint-wire-wire-1");
    const hit = within(line).getByRole("button");
    expect(hit.getAttribute("aria-label")).toBe("选中 会话续期弱网 到 验收续期链路 的执行流，按 Backspace 删除");
    expect(hit.getAttribute("tabindex")).toBe("0");
    fireEvent.click(hit);
    expect(useBlueprintStore.getState().wires).toHaveLength(1);
    fireEvent.keyDown(hit, { key: "Delete" });
    await waitFor(() => expect(useBlueprintStore.getState().wires).toHaveLength(0));
  });

  it("右键连线可弹出菜单：加粗连线与断开连线", async () => {
    const nodes = twoWorkNodes();
    const wires = [makeWire("wire-1", "work-a", "flow_out", "work-b", "flow_in", "flow")];
    seedDesk(nodes, wires);
    render(<BlueprintDesk />);

    const line = screen.getByTestId("blueprint-wire-wire-1");
    const hit = within(line).getByRole("button");
    fireEvent.contextMenu(hit, { clientX: 200, clientY: 100 });

    const menu = await screen.findByRole("menu", { name: "连线操作" });
    fireEvent.click(within(menu).getByRole("menuitem", { name: "加粗连线" }));
    await waitFor(() => expect(useBlueprintStore.getState().wires[0]?.meta?.bold).toBe(true));
    fireEvent.click(within(menu).getByRole("button", { name: "连线颜色 #a63d2e" }));
    await waitFor(() => expect(useBlueprintStore.getState().wires[0]?.meta?.wireColor).toBe("#a63d2e"));
    fireEvent.click(within(menu).getByRole("button", { name: "连线粗细 4.5" }));
    await waitFor(() => expect(useBlueprintStore.getState().wires[0]?.meta?.wireWidth).toBe(4.5));

    fireEvent.contextMenu(hit, { clientX: 200, clientY: 100 });
    const menu2 = await screen.findByRole("menu", { name: "连线操作" });
    fireEvent.click(within(menu2).getByRole("menuitem", { name: "断开连线" }));
    await waitFor(() => expect(useBlueprintStore.getState().wires).toHaveLength(0));
  });
});

describe("画桌 · 卡片右键无冗余菜单", () => {
  it("右键卡片不弹出旧版认领/编辑菜单", () => {
    seedDesk(twoWorkNodes());
    render(<BlueprintDesk />);
    const card = screen.getByTestId("blueprint-node-work-a");
    fireEvent.contextMenu(card, { clientX: 80, clientY: 80 });
    expect(screen.queryByTestId("node-context-menu")).toBeNull();
  });
});

describe("画桌 · 双击潜入卷宗", () => {
  it("双击工作项卡打开双页卷宗，Esc 关闭", async () => {
    seedDesk([makeNode({ id: "work-a", kind: "work", title: "会话续期弱网", x: 0, y: 0 })]);
    render(<BlueprintDesk />);
    fireEvent.doubleClick(screen.getByTestId("blueprint-node-work-a"));
    const dossier = await screen.findByTestId("dossier");
    expect(dossier.getAttribute("aria-modal")).toBe("true");
    expect(within(dossier).getByText("工程记录")).toBeTruthy();
    expect(within(dossier).getByText("便签墙")).toBeTruthy();

    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(screen.queryByTestId("dossier")).toBeNull());
    expect(useBlueprintStore.getState().dossierNodeId).toBeNull();
  });

  it("双击约定卡也打开同一套可编辑卷宗", async () => {
    seedDesk([makeNode({ id: "rule-a", kind: "rule", title: "提交前跑测试", x: 0, y: 0 })]);
    render(<BlueprintDesk />);
    fireEvent.doubleClick(screen.getByTestId("blueprint-node-rule-a"));
    expect(await screen.findByTestId("dossier")).toBeTruthy();
    expect(screen.getByDisplayValue("提交前跑测试")).toBeTruthy();
  });
});

describe("画桌 · 缩放与平移", () => {
  it("滚轮以指针为锚缩放，画布变换跟着变", () => {
    seedDesk(twoWorkNodes());
    render(<BlueprintDesk />);
    const canvas = screen.getByTestId("blueprint-canvas");
    expect(canvas.getAttribute("data-zoom")).toBe("1");
    fireEvent.wheel(screen.getByTestId("blueprint-desk"), {
      deltaY: -200,
      deltaMode: 0,
      clientX: 640,
      clientY: 400,
    });
    expect(canvas.getAttribute("data-zoom")).not.toBe("1");
  });

  it("空白处默认拉框；Space + 左键拖动才平移画桌", () => {
    seedDesk(twoWorkNodes());
    render(<BlueprintDesk />);
    const desk = screen.getByTestId("blueprint-desk");

    fireEvent.pointerDown(desk, { button: 0, pointerId: 2, clientX: 20, clientY: 20 });
    fireEvent.pointerMove(window, { pointerId: 2, clientX: 500, clientY: 400 });
    expect(document.querySelector(".bp-marquee")).not.toBeNull();
    fireEvent.pointerUp(window, { pointerId: 2, clientX: 500, clientY: 400 });
    expect(document.querySelector(".bp-marquee")).toBeNull();
    expect(useBlueprintStore.getState().selectedNodeIds.length).toBeGreaterThan(0);

    fireEvent.keyDown(window, { code: "Space", key: " " });
    fireEvent.pointerDown(desk, { button: 0, pointerId: 3, clientX: 900, clientY: 700 });
    fireEvent.pointerMove(window, { pointerId: 3, clientX: 1000, clientY: 760 });
    fireEvent.pointerUp(window, { pointerId: 3, clientX: 1000, clientY: 760 });
    expect(screen.getByTestId("blueprint-canvas").style.transform).toContain("translate(100px,");

    fireEvent.pointerDown(desk, { button: 0, pointerId: 4, clientX: 900, clientY: 700 });
    fireEvent.pointerMove(window, { pointerId: 4, clientX: 902, clientY: 701 });
    fireEvent.pointerUp(window, { pointerId: 4, clientX: 902, clientY: 701 });
    // 抖动没有超过 4px，画桌不该跟着挪。
    expect(screen.getByTestId("blueprint-canvas").style.transform).toContain("translate(100px,");
    fireEvent.keyUp(window, { code: "Space", key: " " });
  });
});

describe("画桌 · 极简手势", () => {
  it("双击空白处不再快速建卡", async () => {
    seedDesk([]);
    render(<BlueprintDesk />);
    fireEvent.doubleClick(screen.getByTestId("blueprint-desk"), { clientX: 640, clientY: 400 });
    await act(async () => undefined);
    expect(useBlueprintStore.getState().nodes).toHaveLength(0);
  });

  it("右键可建待办卡，Ctrl+Z 可撤回最近一次建卡", async () => {
    seedDesk([]);
    render(<BlueprintDesk />);
    fireEvent.contextMenu(screen.getByTestId("blueprint-desk"), { clientX: 640, clientY: 400 });
    expect(screen.getByRole("menuitem", { name: "新建待办" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("menuitem", { name: "新建待办" }));

    await waitFor(() => expect(useBlueprintStore.getState().nodes).toHaveLength(1));
    const todo = useBlueprintStore.getState().nodes[0]!;
    expect(todo.meta?.cardType).toBe("todo");
    const card = screen.getByTestId(`blueprint-node-${todo.id}`);
    expect(card.getAttribute("data-card-type")).toBe("todo");
    expect(within(card).getByRole("textbox", { name: "待办内容" })).toHaveValue("新待办");
    expect(within(card).getByRole("button", { name: "设置时间" })).toBeInTheDocument();
    expect(within(card).getByRole("button", { name: "添加人员" })).toBeInTheDocument();
    expect(within(card).queryByRole("button", { name: /删除/ })).toBeNull();

    fireEvent.keyDown(window, { key: "z", ctrlKey: true });
    await waitFor(() => expect(useBlueprintStore.getState().nodes).toHaveLength(0));
  });

  it("Backspace 删除卡片，Ctrl+Z 恢复最近删除", async () => {
    seedDesk([makeNode({ id: "work-a", kind: "work", title: "可撤回卡片", x: 300, y: 220 })]);
    render(<BlueprintDesk />);
    useBlueprintStore.getState().select("work-a");

    fireEvent.keyDown(screen.getByTestId("blueprint-desk"), { key: "Backspace" });
    await waitFor(() => expect(useBlueprintStore.getState().nodes).toHaveLength(0));

    fireEvent.keyDown(window, { key: "z", ctrlKey: true });
    await waitFor(() => expect(useBlueprintStore.getState().nodes).toHaveLength(1));
    expect(useBlueprintStore.getState().nodes[0]?.title).toBe("可撤回卡片");
  });

  it("选中卡片后 Tab 建下游并自动连线，Enter 在下方建同级", async () => {
    seedDesk(twoWorkNodes());
    render(<BlueprintDesk />);
    useBlueprintStore.getState().select("work-a");

    fireEvent.keyDown(screen.getByTestId("blueprint-desk"), { key: "Tab" });
    await waitFor(() => expect(useBlueprintStore.getState().nodes).toHaveLength(3));
    const tabNode = useBlueprintStore.getState().nodes.find((node) => node.id !== "work-a" && node.id !== "work-b")!;
    expect(tabNode.x).toBe(320);
    expect(useBlueprintStore.getState().wires).toHaveLength(1);
    expect(useBlueprintStore.getState().selectedNodeId).toBe(tabNode.id);

    useBlueprintStore.getState().select("work-a");
    fireEvent.keyDown(screen.getByTestId("blueprint-desk"), { key: "Enter" });
    await waitFor(() => expect(useBlueprintStore.getState().nodes).toHaveLength(4));
    const enterNode = useBlueprintStore.getState().nodes.find(
      (node) => node.id !== "work-a" && node.id !== "work-b" && node.id !== tabNode.id,
    )!;
    expect(enterNode.y).toBe(cardHeight("work") + 28);
    expect(useBlueprintStore.getState().wires).toHaveLength(1);
  });

  it("拖拽距对齐线 6px 内会吸附并显示朱砂辅助线", () => {
    seedDesk([
      makeNode({ id: "align-a", kind: "work", x: 0, y: 0 }),
      makeNode({ id: "align-b", kind: "work", x: 360, y: 60 }),
    ]);
    render(<BlueprintDesk />);

    fireEvent.pointerDown(screen.getByTestId("blueprint-node-align-a"), {
      button: 0,
      pointerId: 9,
      clientX: 10,
      clientY: 10,
    });
    fireEvent.pointerMove(window, { pointerId: 9, clientX: 10, clientY: 73 });

    expect(useBlueprintStore.getState().nodes.find((node) => node.id === "align-a")?.y).toBe(60);
    expect(document.querySelector(".bp-align-guide--h")).not.toBeNull();

    fireEvent.pointerUp(window, { pointerId: 9, clientX: 10, clientY: 73 });
    expect(document.querySelector(".bp-align-guide--h")).toBeNull();
  });
  it("拖动任一已选卡片时整组同步移动", () => {
    seedDesk(twoWorkNodes());
    render(<BlueprintDesk />);
    useBlueprintStore.getState().selectMany(["work-a", "work-b"]);

    fireEvent.pointerDown(screen.getByTestId("blueprint-node-work-a"), {
      button: 0,
      pointerId: 8,
      clientX: 20,
      clientY: 20,
    });
    fireEvent.pointerMove(window, { pointerId: 8, clientX: 60, clientY: 40 });
    fireEvent.pointerUp(window, { pointerId: 8, clientX: 60, clientY: 40 });

    const nodes = useBlueprintStore.getState().nodes;
    expect(nodes.find((node) => node.id === "work-a")).toMatchObject({ x: 40, y: 20 });
    expect(nodes.find((node) => node.id === "work-b")).toMatchObject({ x: 400, y: 20 });
  });
});
describe("画桌 · 磨砂分组框", () => {
  it("多选后 Ctrl+G 建框、拖标题整体移动、解散只删框", async () => {
    seedDesk(twoWorkNodes());
    render(<BlueprintDesk />);
    act(() => useBlueprintStore.getState().selectMany(["work-a", "work-b"]));

    expect(screen.getByRole("toolbar", { name: "框选建组操作" })).toBeInTheDocument();
    expect(document.querySelector(".bp-selection-bar")).toBeNull();
    fireEvent.keyDown(screen.getByTestId("blueprint-desk"), { key: "g", ctrlKey: true });

    await waitFor(() => expect(document.querySelector(".bp-frame")).not.toBeNull());
    expect(screen.queryByRole("toolbar", { name: "框选建组操作" })).toBeNull();
    const frame = document.querySelector<HTMLElement>(".bp-frame")!;
    const frameId = frame.getAttribute("data-frame-id");
    expect(frameId).toBeTruthy();
    expect(screen.getByText("分组 1")).toBeInTheDocument();

    const head = frame.querySelector<HTMLElement>(".bp-frame-head")!;
    fireEvent.pointerDown(head, { button: 0, pointerId: 12, clientX: 100, clientY: 100 });
    fireEvent.pointerMove(window, { pointerId: 12, clientX: 140, clientY: 120 });
    fireEvent.pointerUp(window, { pointerId: 12, clientX: 140, clientY: 120 });

    expect(useBlueprintStore.getState().nodes.find((node) => node.id === "work-a")).toMatchObject({ x: 40, y: 20 });
    expect(useBlueprintStore.getState().nodes.find((node) => node.id === "work-b")).toMatchObject({ x: 400, y: 20 });

    fireEvent.click(within(frame).getByText("分组 1"));
    const rename = screen.getByDisplayValue("分组 1") as HTMLInputElement;
    expect(rename.style.width).toBe("6ch");
    fireEvent.change(rename, { target: { value: "本周重点" } });
    fireEvent.keyDown(rename, { key: "Enter" });
    await waitFor(() => expect(screen.getByText("本周重点")).toBeInTheDocument());

    fireEvent.click(screen.getByRole("button", { name: "解散分组框 本周重点" }));
    await waitFor(() => expect(document.querySelector(".bp-frame")).toBeNull());
    expect(useBlueprintStore.getState().nodes).toHaveLength(2);
  });
});
describe("画桌 · 键盘与撤线", () => {
  it("拖线中按 Esc 撤掉草线；拖线中右键也撤线而不是建卡", async () => {
    seedDesk(twoWorkNodes());
    render(<BlueprintDesk />);
    const from = pinPoint("work-a", "flow_out");
    fireEvent.pointerDown(pinElement("work-a", "flow_out"), {
      button: 0,
      pointerId: 4,
      clientX: from.x,
      clientY: from.y,
    });
    expect(useBlueprintStore.getState().pending).not.toBeNull();

    fireEvent.keyDown(screen.getByTestId("blueprint-desk"), { key: "Escape" });
    expect(useBlueprintStore.getState().pending).toBeNull();

    fireEvent.pointerDown(pinElement("work-a", "flow_out"), {
      button: 0,
      pointerId: 5,
      clientX: from.x,
      clientY: from.y,
    });
    fireEvent.contextMenu(screen.getByTestId("blueprint-desk"), { clientX: 980, clientY: 720 });
    expect(useBlueprintStore.getState().pending).toBeNull();
    expect(screen.queryByTestId("node-palette")).toBeNull();
  });
});

describe("画桌 · 仓库撞车", () => {
  it("两条代码路径线压在同一仓库卡上：卡描边报红并提示撞车", async () => {
    const a = makeNode({ id: "work-a", kind: "work", x: 0, y: 0 });
    const b = makeNode({ id: "work-b", kind: "work", x: 360, y: 0 });
    const repo = makeNode({
      id: "repo-a",
      kind: "repo",
      title: "会话模块",
      meta: { path: "src/lib/session/" },
      x: 0,
      y: 420,
    });
    const wires = [
      makeWire("w1", "work-a", "repo_out", "repo-a", "repo_in", "repo"),
      makeWire("w2", "work-b", "repo_out", "repo-a", "repo_in", "repo"),
    ];
    seedDesk([a, b, repo], wires);

    render(<BlueprintDesk />);
    const card = screen.getByTestId("blueprint-node-repo-a");
    expect(card.className).toContain("bp-card--conflict");
  });
});
