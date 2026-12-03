import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { TeamKnowledgeDoc } from "@heming/shared";
import { KnowledgePage } from "./KnowledgePage.js";
import { fetchTeamKnowledge, fetchWorkspaceTeams } from "../../lib/api.js";
import { useTeamKnowledgeStore } from "../../lib/team/teamKnowledgeStore.js";

vi.mock("../../lib/api.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/api.js")>();
  return {
    ...actual,
    fetchWorkspaceTeams: vi.fn(),
    fetchTeamKnowledge: vi.fn(),
  };
});

const DOC_A: TeamKnowledgeDoc = {
  id: "doc-a",
  teamId: "t1",
  authorId: "u1",
  title: "设计规范",
  content: "团队 A 文档",
  sourceVault: null,
  tags: [],
  pinned: false,
  docType: "rule",
  version: 1,
  createdAt: "2026-12-01T08:00:00.000Z",
  updatedAt: "2026-12-01T09:00:00.000Z",
};

const DOC_B: TeamKnowledgeDoc = {
  ...DOC_A,
  id: "doc-b",
  teamId: "t2",
  title: "后端接口清单",
  content: "团队 B 文档",
  docType: "doc",
};

describe("KnowledgePage · 纯云端知识库（一个团队一套知识库）", () => {
  beforeEach(() => {
    useTeamKnowledgeStore.getState().reset();
    vi.mocked(fetchWorkspaceTeams).mockResolvedValue({
      teams: [
        { id: "t1", name: "设计组", goal: "", ownerId: "u1", createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T00:00:00.000Z" },
        { id: "t2", name: "研发组", goal: "", ownerId: "u1", createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T00:00:00.000Z" },
      ],
    });
    vi.mocked(fetchTeamKnowledge).mockImplementation(async (teamId) => ({
      docs: teamId === "t1" ? [DOC_A] : [DOC_B],
    }));
  });

  it("只展示云端知识库并按团队一对一切换，不再展示 Obsidian/本地库/合并库", async () => {
    render(<KnowledgePage />);
    expect(await screen.findByTestId("cloud-knowledge-root")).toBeInTheDocument();
    expect(await screen.findByText("设计规范")).toBeInTheDocument();

    expect(screen.queryByText(/Obsidian/i)).toBeNull();
    expect(screen.queryByText(/默认库/)).toBeNull();
    expect(screen.queryByText(/合并知识库/)).toBeNull();

    fireEvent.click(screen.getByRole("tab", { name: "研发组" }));
    await waitFor(() => {
      expect(screen.getByText("后端接口清单")).toBeInTheDocument();
    });
  });

  it("未加入任何团队时给出创建/加入团队引导", async () => {
    vi.mocked(fetchWorkspaceTeams).mockResolvedValue({ teams: [] });
    useTeamKnowledgeStore.setState({ teams: [] });
    render(<KnowledgePage />);
    expect(await screen.findByRole("button", { name: "创建或加入团队" })).toBeInTheDocument();
  });
});
