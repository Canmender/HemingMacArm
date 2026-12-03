import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { TeamKnowledgeDoc } from "@heming/shared";
import { TeamKnowledgeView } from "./TeamKnowledgeView.js";
import {
  createTeamKnowledge,
  deleteTeamKnowledge,
  fetchTeamKnowledge,
  fetchTeamKnowledgeDoc,
  searchTeamKnowledge,
  updateTeamKnowledge,
} from "../../lib/api.js";

vi.mock("../../lib/api.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/api.js")>();
  return {
    ...actual,
    fetchTeamKnowledge: vi.fn(),
    fetchTeamKnowledgeDoc: vi.fn(),
    searchTeamKnowledge: vi.fn(),
    createTeamKnowledge: vi.fn(),
    updateTeamKnowledge: vi.fn(),
    deleteTeamKnowledge: vi.fn(),
  };
});

const DOC: TeamKnowledgeDoc = {
  id: "doc-1",
  teamId: "t1",
  authorId: "u1",
  title: "预算与结论",
  content: "# 预算\n\n这是团队共享的结论。",
  sourceVault: null,
  tags: ["预算"],
  pinned: true,
  docType: "doc",
  version: 1,
  createdAt: "2026-11-20T08:00:00.000Z",
  updatedAt: "2026-11-20T09:00:00.000Z",
};

const RULE: TeamKnowledgeDoc = {
  ...DOC,
  id: "rule-1",
  title: "代码审查红线",
  docType: "rule",
  version: 3,
  tags: ["规范"],
};

describe("团队云端知识库视图", () => {
  beforeEach(() => {
    vi.mocked(fetchTeamKnowledge).mockResolvedValue({ docs: [DOC] });
    vi.mocked(fetchTeamKnowledgeDoc).mockResolvedValue(DOC);
    vi.mocked(searchTeamKnowledge).mockResolvedValue({ docs: [DOC] });
    vi.mocked(createTeamKnowledge).mockResolvedValue({
      ...DOC,
      id: "doc-2",
      title: "迭代复盘",
      content: "第一版复盘内容",
    });
    vi.mocked(updateTeamKnowledge).mockResolvedValue({
      ...DOC,
      title: "预算与结论（更新）",
      version: 2,
    });
    vi.mocked(deleteTeamKnowledge).mockResolvedValue(undefined as never);
  });

  it("列出团队云端文档，点开后渲染正文，不再出现 Obsidian 或本地库入口", async () => {
    render(<TeamKnowledgeView teamId="t1" teamName="产品组" />);
    const docButton = await screen.findByTestId("team-knowledge-doc");
    expect(docButton.getAttribute("title")).toBe("预算与结论");

    fireEvent.click(docButton);
    await waitFor(() => {
      expect(screen.getByText("这是团队共享的结论。")).toBeTruthy();
    });
    expect(fetchTeamKnowledgeDoc).toHaveBeenCalledWith("t1", "doc-1");
    expect(screen.queryByText(/收藏到我的知识库/)).toBeNull();
    expect(screen.queryByText(/订阅到本机/)).toBeNull();
    expect(screen.queryByText(/Obsidian/i)).toBeNull();
  });

  it("搜索框输入后走云端搜索接口", async () => {
    render(<TeamKnowledgeView teamId="t1" teamName="产品组" />);
    await screen.findByTestId("team-knowledge-doc");
    const box = screen.getByLabelText("搜索团队知识库");
    fireEvent.change(box, { target: { value: "预算" } });
    await waitFor(() => {
      expect(searchTeamKnowledge).toHaveBeenCalledWith("t1", "预算");
    });
  });

  it("空团队给出新建文档引导，不报错", async () => {
    vi.mocked(fetchTeamKnowledge).mockResolvedValue({ docs: [] });
    render(<TeamKnowledgeView teamId="t1" teamName="产品组" />);
    expect(await screen.findByText(/还没有文档/)).toBeTruthy();
  });

  it("支持直接在云端知识库新建、编辑与删除文档", async () => {
    render(<TeamKnowledgeView teamId="t1" teamName="产品组" />);
    await screen.findByTestId("team-knowledge-doc");

    fireEvent.click(screen.getAllByRole("button", { name: "新建云端文档" })[0]!);
    fireEvent.change(screen.getByLabelText("文档标题"), { target: { value: "迭代复盘" } });
    fireEvent.change(screen.getByLabelText("文档正文"), { target: { value: "第一版复盘内容" } });
    fireEvent.click(screen.getByRole("button", { name: "发布到团队云端" }));

    await waitFor(() => {
      expect(createTeamKnowledge).toHaveBeenCalledWith("t1", {
        title: "迭代复盘",
        content: "第一版复盘内容",
        docType: "doc",
      });
    });

    fireEvent.click(screen.getByRole("button", { name: "编辑" }));
    fireEvent.change(screen.getByLabelText("文档标题"), { target: { value: "预算与结论（更新）" } });
    fireEvent.click(screen.getByRole("button", { name: "发布到团队云端" }));
    await waitFor(() => {
      expect(updateTeamKnowledge).toHaveBeenCalledTimes(1);
    });

    fireEvent.click(screen.getByRole("button", { name: "删除文档" }));
    fireEvent.click(screen.getByRole("button", { name: "确认删除" }));
    await waitFor(() => {
      expect(deleteTeamKnowledge).toHaveBeenCalledTimes(1);
    });
  });

  it("规范/技能可按类型筛选", async () => {
    vi.mocked(fetchTeamKnowledge).mockResolvedValue({ docs: [DOC, RULE] });
    render(<TeamKnowledgeView teamId="t1" teamName="产品组" />);
    await screen.findAllByTestId("team-knowledge-doc");
    fireEvent.click(screen.getByRole("button", { name: "规范" }));
    const rules = screen.getAllByTestId("team-knowledge-doc");
    expect(rules).toHaveLength(1);
    expect(rules[0]?.getAttribute("title")).toBe("代码审查红线");
  });
});
