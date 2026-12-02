import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { MemorySettingsPanel } from "./MemorySettingsPanel.js";
import { GLOBAL_AGENT_ID, MemoryStore } from "../../lib/memory/index.js";

/** P2-3：三层记忆合为单一可搜索清单后的 CRUD / 置顶 / 搜索 / 批量删除。 */
beforeEach(() => {
  localStorage.clear();
});
afterEach(() => cleanup());

function newStore(): MemoryStore {
  // 纯内存 StorageLike：用例间零串味，也不碰全局 localStore 单例。
  return new MemoryStore({
    getItem: () => null,
    setItem: () => {},
    removeItem: () => {},
  });
}

function seed(store: MemoryStore) {
  store.upsertSemantic({
    agentId: "agent-a",
    key: "语言偏好",
    value: "喜欢用中文交流",
    source: "manual",
  });
  store.upsertSemantic({
    agentId: "agent-b",
    key: "发布窗口",
    value: "每周四 20:00 发布",
    source: "manual",
  });
  store.addEpisodic({ agentId: "agent-a", conversationId: "c1", summary: "上次讨论了发布窗口" });
  store.addEpisodic({ agentId: "agent-b", conversationId: "c2", summary: "调试搜索服务" });
  store.appendTurn({
    conversationId: "c1",
    agentId: "agent-a",
    userText: "记得周四发布",
    assistantText: "好的",
  });
}

describe("MemorySettingsPanel · 单一清单浏览与搜索", () => {
  it("一页列出偏好 / 经历 / 近期对话，不需要先切学术分类；支持关键词与工作区筛选", () => {
    const store = newStore();
    seed(store);
    render(<MemorySettingsPanel store={store} />);

    const list = screen.getByRole("list", { name: "记忆条目" });
    expect(within(list).getByText(/语言偏好：喜欢用中文交流/)).toBeInTheDocument();
    expect(within(list).getByText(/发布窗口：每周四 20:00 发布/)).toBeInTheDocument();
    expect(within(list).getByText("上次讨论了发布窗口")).toBeInTheDocument();
    expect(within(list).getByText("记得周四发布")).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText("搜索记忆"), { target: { value: "中文" } });
    expect(within(list).getByText(/语言偏好：喜欢用中文交流/)).toBeInTheDocument();
    expect(within(list).queryByText(/发布窗口/)).toBeNull();

    fireEvent.change(screen.getByLabelText("搜索记忆"), { target: { value: "" } });
    fireEvent.change(screen.getByLabelText("按工作区筛选"), { target: { value: "agent-b" } });
    expect(within(list).getByText(/发布窗口：每周四 20:00 发布/)).toBeInTheDocument();
    expect(within(list).queryByText(/语言偏好/)).toBeNull();
  });

  it("近期对话保持只读：清单里没有它的编辑按钮", () => {
    const store = newStore();
    seed(store);
    render(<MemorySettingsPanel store={store} />);

    const list = screen.getByRole("list", { name: "记忆条目" });
    const workingRow = within(list).getByText("记得周四发布").closest("li")!;
    expect(within(workingRow).queryByRole("button", { name: "编辑" })).toBeNull();
    expect(within(workingRow).getByText(/近期对话/)).toBeInTheDocument();
  });
});

describe("MemorySettingsPanel · CRUD / 置顶 / 批量删除", () => {
  it("手动新增偏好后立即可见并可搜索", () => {
    const store = newStore();
    render(<MemorySettingsPanel store={store} />);

    fireEvent.click(screen.getByRole("button", { name: "新增偏好" }));
    fireEvent.change(screen.getByLabelText("新记忆主题"), { target: { value: "称呼" } });
    fireEvent.change(screen.getByLabelText("新记忆内容"), { target: { value: "叫我小明" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));

    const list = screen.getByRole("list", { name: "记忆条目" });
    expect(within(list).getByText(/称呼：叫我小明/)).toBeInTheDocument();
    expect(store.findSemantic(GLOBAL_AGENT_ID, "称呼")?.value).toBe("叫我小明");
  });

  it("行内编辑偏好后，存储值随之更新", () => {
    const store = newStore();
    seed(store);
    render(<MemorySettingsPanel store={store} />);

    const list = screen.getByRole("list", { name: "记忆条目" });
    const row = within(list).getByText(/语言偏好：喜欢用中文交流/).closest("li")!;
    fireEvent.click(within(row).getByRole("button", { name: "编辑" }));
    fireEvent.change(screen.getByLabelText("编辑记忆内容"), { target: { value: "改用英文交流" } });
    fireEvent.click(within(row).getByRole("button", { name: "保存" }));

    expect(store.findSemantic(GLOBAL_AGENT_ID, "语言偏好")?.value).toBe("改用英文交流");
    expect(within(list).getByText(/语言偏好：改用英文交流/)).toBeInTheDocument();
  });

  it("置顶切换反映到 store；单条遗忘与批量删除真的删数据", () => {
    const store = newStore();
    seed(store);
    render(<MemorySettingsPanel store={store} />);

    const list = screen.getByRole("list", { name: "记忆条目" });
    const pinnedRow = within(list).getByText(/语言偏好/).closest("li")!;
    fireEvent.click(within(pinnedRow).getByRole("button", { name: "置顶" }));
    expect(store.findSemantic(GLOBAL_AGENT_ID, "语言偏好")?.pinned).toBe(true);

    // 单条遗忘
    fireEvent.click(within(pinnedRow).getByRole("button", { name: /遗忘此条/ }));
    expect(store.findSemantic(GLOBAL_AGENT_ID, "语言偏好")).toBeUndefined();

    // 批量删除所有可见条目（三层都在同一清单里）
    fireEvent.click(screen.getByRole("checkbox", { name: "全选当前记忆" }));
    fireEvent.click(screen.getByRole("button", { name: /删除所选/ }));
    expect(store.allSemantic()).toHaveLength(0);
    expect(screen.getByText("没有匹配的记忆。")).toBeInTheDocument();
  });
});
