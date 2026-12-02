import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentCapsuleBar } from "./AgentCapsuleBar.js";
import { useAgentCapsuleStore } from "../../store/agentCapsule.js";
import { useBlueprintStore, __setBlueprintBackendForTests } from "../../store/blueprint.js";
import { useWorkspaceUiStore } from "../../store/workspace.js";
import { useLlmStore, type LlmProfile } from "../../store/llm.js";
import { createLocalBlueprintBackend } from "../../lib/v2Api.js";
import { boardState, seedBlueprint } from "../blueprint/test-support.js";

const profiles: LlmProfile[] = [
  {
    id: "mp:model-a",
    label: "模型 A",
    provider: "openai",
    baseUrl: "http://gateway.test",
    apiKey: "test-key",
    model: "model-a",
  },
  {
    id: "mp:model-b",
    label: "模型 B",
    provider: "openai",
    baseUrl: "http://gateway.test",
    apiKey: "test-key",
    model: "model-b",
  },
];

function jsonResponse(body: unknown): Response {
  return {
    ok: true,
    status: 200,
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as Response;
}

beforeEach(() => {
  seedBlueprint();
  const state = boardState();
  __setBlueprintBackendForTests(
    createLocalBlueprintBackend({
      seed: { nodes: state.nodes, wires: state.wires, conflicts: [], memberLoads: [] },
    }),
    state.nodes,
  );
  useAgentCapsuleStore.getState().resetForTests();
  useWorkspaceUiStore.getState().resetForTests();
  useLlmStore.setState({ profiles, bindings: {}, models: [] });
  vi.stubGlobal("fetch", vi.fn());
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("底部智能体胶囊", () => {
  it("选中卡片后自动挂上上下文签", () => {
    useBlueprintStore.getState().select("w1");
    render(<AgentCapsuleBar />);
    expect(screen.getByText("#W-01")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "解除卡片上下文" })).toBeInTheDocument();
  });

  it("Ctrl+J 聚焦输入；斜杠只作为普通文本，不再弹出指令菜单", async () => {
    render(<AgentCapsuleBar />);
    fireEvent.keyDown(window, { key: "j", ctrlKey: true });
    const input = screen.getByRole("textbox", { name: "向和鸣描述任务" });
    await waitFor(() => expect(input).toHaveFocus());
    fireEvent.change(input, { target: { value: "/" } });
    expect(input).toHaveValue("/");
    expect(screen.queryByRole("listbox", { name: "画桌指令" })).toBeNull();
  });

  it("可直接从胶囊快速切换模型", () => {
    render(<AgentCapsuleBar />);
    fireEvent.click(screen.getByRole("button", { name: "切换对话模型" }));
    expect(screen.getByRole("listbox", { name: "快速选择模型" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("option", { name: "模型 B" }));
    expect(useLlmStore.getState().bindings["heming.capsule"]).toBe("mp:model-b");
    expect(screen.getByText(/已切换模型：.*模型 B/)).toBeInTheDocument();
  });

  it("左侧红点单击查看聊天记录，双击开始新对话", async () => {
    useAgentCapsuleStore.getState().pushMessage({ id: "m1", role: "user", text: "旧对话" });
    render(<AgentCapsuleBar />);
    const seal = screen.getByRole("button", { name: /查看聊天记录/ });

    fireEvent.click(seal, { detail: 1 });
    await waitFor(() => expect(screen.getByRole("dialog", { name: "和鸣智能体回执" })).toBeInTheDocument());
    expect(screen.getByText("旧对话")).toBeInTheDocument();

    fireEvent.click(seal, { detail: 1 });
    fireEvent.click(seal, { detail: 2 });
    await waitFor(() => expect(useAgentCapsuleStore.getState().messages).toHaveLength(0));
    expect(screen.queryByRole("dialog", { name: "和鸣智能体回执" })).toBeNull();
    expect(screen.getByText("已开始新对话")).toBeInTheDocument();
  });

  it("自然语言经模型工具直接建卡，并生成可撤销回执", async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock
      .mockResolvedValueOnce(jsonResponse({
        choices: [{
          message: {
            content: null,
            tool_calls: [{
              id: "call-create",
              type: "function",
              function: {
                name: "create_cards",
                arguments: JSON.stringify({ cards: [{ cardType: "universal", title: "新的交付卡" }] }),
              },
            }],
          },
        }],
      }))
      .mockResolvedValueOnce(jsonResponse({
        choices: [{ message: { content: "已创建新的交付卡。" } }],
      }));

    render(<AgentCapsuleBar />);
    const input = screen.getByRole("textbox", { name: "向和鸣描述任务" });
    fireEvent.change(input, { target: { value: "帮我新建一张叫新的交付卡的万能卡" } });
    fireEvent.keyDown(input, { key: "Enter" });

    await waitFor(() => {
      expect(useBlueprintStore.getState().nodes.some((node) => node.title === "新的交付卡")).toBe(true);
    });
    expect(await screen.findByText("已创建新的交付卡。")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "撤销" })).toBeInTheDocument();
  });

  it("自然语言可批量更新选中的多张卡片", async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock
      .mockResolvedValueOnce(jsonResponse({
        choices: [{
          message: {
            content: null,
            tool_calls: [{
              id: "call-update",
              type: "function",
              function: {
                name: "update_cards",
                arguments: JSON.stringify({
                  updates: [
                    { code: "W-01", status: "in_review" },
                    { code: "W-02", status: "in_review" },
                  ],
                }),
              },
            }],
          },
        }],
      }))
      .mockResolvedValueOnce(jsonResponse({
        choices: [{ message: { content: "两张卡已进入待验收。" } }],
      }));

    useBlueprintStore.getState().selectMany(["w1", "w2"]);
    render(<AgentCapsuleBar />);
    expect(screen.getByText("已选 2 卡")).toBeInTheDocument();

    const input = screen.getByRole("textbox", { name: "向和鸣描述任务" });
    fireEvent.change(input, { target: { value: "把这两张卡改为待验收" } });
    fireEvent.keyDown(input, { key: "Enter" });

    await waitFor(() => {
      const nodes = useBlueprintStore.getState().nodes;
      expect(nodes.find((node) => node.id === "w1")?.status).toBe("in_review");
      expect(nodes.find((node) => node.id === "w2")?.status).toBe("in_review");
    });
    expect(screen.getByText("两张卡已进入待验收。", { selector: "p" })).toBeInTheDocument();
  });
});
