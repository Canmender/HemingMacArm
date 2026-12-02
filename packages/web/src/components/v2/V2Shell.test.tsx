import { describe, it, expect, beforeEach, vi } from "vitest";
import { act, render, screen, fireEvent, waitFor } from "@testing-library/react";
import { V2Shell } from "./V2Shell.js";
import { useBlueprintStore, __setBlueprintBackendForTests } from "../../store/blueprint.js";
import { createLocalBlueprintBackend } from "../../lib/v2Api.js";
import { sampleBlueprint } from "../../lib/blueprint/seed.test-fixtures.js";

// 脉络浮层复用 1.x 的整页组件：这里换成轻桩，
// 只验「壳按 overlay 状态挂不挂那块面板」，页面内容由各自的测试负责。
vi.mock("../knowledge/KnowledgePage.js", () => ({
  KnowledgePage: () => <div data-testid="knowledge-page-stub">脉络页</div>,
}));
vi.mock("./TaskDrawer.js", () => ({
  TaskDrawer: () => <div data-testid="task-drawer-stub">任务抽屉</div>,
}));

vi.mock("../chat/ConversationSurface.js", () => ({
  ConversationSurface: () => <div data-testid="conversation-surface-stub">会话</div>,
}));

/** 每个用例都从一块确定的本机草图开始：不碰网络、不吃上一个用例的残留。 */
function resetDesk() {
  const seed = sampleBlueprint();
  __setBlueprintBackendForTests(
    createLocalBlueprintBackend({
      seed: { nodes: seed.nodes, wires: seed.wires, conflicts: [], memberLoads: [] },
    }),
    seed.nodes,
  );
  useBlueprintStore.setState({
    phase: "ready",
    localOnly: true,
    teamId: seed.nodes[0]?.teamId ?? "local-desk",
    teamName: "本机草图",
    nodes: seed.nodes,
    wires: seed.wires,
    conflicts: [],
    memberLoads: [],
    members: [],
    personalBoards: [],
    activeBoardId: "local-desk",
    activeBoardScope: "personal",
    selectedNodeId: null,
    spotlightUserId: null,
    dossierNodeId: null,
    pending: null,
    notices: [],
    marginalia: {},
    nudgedAt: {},
    dialogueExpanded: true,
    boardExpanded: true,
    dialogueOffset: { x: 0, y: 0 },
    boardOffset: { x: 0, y: 0 },
    modal: null,
    overlay: null,
  });
}

describe("V2Shell（v2 根壳）", () => {
  beforeEach(() => {
    resetDesk();
  });

  it("根壳只保留共创桌与顶部悬浮灵动岛", () => {
    render(<V2Shell desk={<div data-testid="desk-stub">共创桌</div>} />);
    const shell = screen.getByTestId("v2-shell");
    expect(shell).toBeTruthy();
    expect(screen.getByTestId("desk-stub").textContent).toBe("共创桌");
    expect(screen.getByTestId("dynamic-island")).toBeTruthy();
    expect(screen.getByTestId("island-dormant")).toBeTruthy();
    expect(screen.queryByTestId("floating-team-board")).toBeNull();
    expect(screen.queryByTestId("floating-dialogue")).toBeNull();
  });

  it("托盘快速记卡信号会触发一次建卡请求", () => {
    let quickCreate: (() => void) | null = null;
    const unsubscribe = vi.fn();
    Object.defineProperty(window, "heming", {
      configurable: true,
      value: {
        onQuickCreateCard: (callback: () => void) => {
          quickCreate = callback;
          return unsubscribe;
        },
      },
    });
    const { unmount } = render(<V2Shell desk={<div>共创桌</div>} />);
    const before = useBlueprintStore.getState().createCardRequest;
    act(() => quickCreate?.());
    expect(useBlueprintStore.getState().createCardRequest).toBe(before + 1);
    unmount();
    expect(unsubscribe).toHaveBeenCalled();
    delete (window as Window & { heming?: unknown }).heming;
  });
  it("壳里没有顶栏、侧栏或底部工具坞（2.0 的全部入口都在岛与浮件里）", () => {
    const { container } = render(<V2Shell desk={<div>共创桌</div>} />);
    expect(container.querySelector('[data-testid="topbar"]')).toBeNull();
    expect(container.querySelector('nav[aria-label="主导航"]')).toBeNull();
    expect(container.querySelector('[data-testid="bottom-dock"]')).toBeNull();
    expect(container.querySelector('[data-testid="toolbar-dock"]')).toBeNull();
  });

  it("顶岛中间「看板」段点击展开个人/团队看板切换面板，再点收起", async () => {
    render(<V2Shell desk={<div>共创桌</div>} />);
    const trigger = screen.getByTestId("island-dormant");
    expect(trigger.getAttribute("aria-expanded")).toBe("false");

    fireEvent.click(trigger);
    await waitFor(() => {
      expect(screen.getByRole("dialog", { name: "切换看板" })).toBeTruthy();
    });
    expect(trigger.getAttribute("aria-expanded")).toBe("true");

    fireEvent.click(trigger);
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "切换看板" })).toBeNull();
    });
  });

  it("overlay=knowledge 时挂出脉络浮层，关掉后不残留", async () => {
    render(<V2Shell desk={<div>共创桌</div>} />);
    expect(screen.queryByTestId("knowledge-overlay")).toBeNull();

    useBlueprintStore.getState().openOverlay("knowledge");
    await waitFor(() => {
      expect(screen.getByTestId("knowledge-overlay")).toBeTruthy();
    });
    expect(await screen.findByTestId("knowledge-page-stub")).toBeTruthy();

    useBlueprintStore.getState().closeOverlay();
    await waitFor(() => {
      expect(screen.queryByTestId("knowledge-overlay")).toBeNull();
    });
  });

  it("Escape 收起当前浮层（不把遮罩留在桌面上）", async () => {
    render(<V2Shell desk={<div>共创桌</div>} />);
    useBlueprintStore.getState().openOverlay("knowledge");
    await waitFor(() => expect(screen.getByTestId("knowledge-overlay")).toBeTruthy());

    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    await waitFor(() => expect(screen.queryByTestId("knowledge-overlay")).toBeNull());
  });

  it("顶岛右侧「集成」段可打开会话、知识库、模型、开放平台与设置", () => {
    render(<V2Shell desk={<div>共创桌</div>} />);
    fireEvent.click(screen.getByTestId("island-seg-integrations"));
    expect(screen.getByRole("dialog", { name: "集成与功能" })).toBeInTheDocument();
    expect(screen.getByText("脉络知识库")).toBeInTheDocument();
    expect(screen.getByText("API 设置")).toBeInTheDocument();
    expect(screen.getByText("开放平台")).toBeInTheDocument();
    expect(screen.getAllByText("设置").length).toBeGreaterThanOrEqual(2);
  });

  it("屏幕左侧知识库抽屉拉手点击可打开左侧知识库抽屉", async () => {
    render(<V2Shell desk={<div>共创桌</div>} />);
    fireEvent.click(screen.getByTestId("knowledge-drawer-tab"));
    await waitFor(() => {
      expect(screen.getByTestId("knowledge-overlay")).toBeInTheDocument();
    });
  });

  it("主界面不再挂载左下角采集过程入口或过程弹窗", () => {
    render(<V2Shell desk={<div>共创桌</div>} />);
    expect(screen.queryByTestId("pipeline-process-trigger")).toBeNull();
    expect(screen.queryByTestId("pipeline-process-modal")).toBeNull();
    expect(screen.queryByText("采集过程")).toBeNull();
    expect(screen.queryByText(/采集中 \d+%/)).toBeNull();
  });
});
