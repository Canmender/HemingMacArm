import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createTeamKnowledge } from "../../lib/api.js";
import { captureCardToCloudKnowledge } from "../../lib/blueprint/knowledgeBridge.js";
import { useBlueprintStore } from "../../store/blueprint.js";
import { useTeamKnowledgeStore } from "../../lib/team/teamKnowledgeStore.js";

vi.mock("../../lib/api.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/api.js")>();
  return {
    ...actual,
    createTeamKnowledge: vi.fn(),
  };
});

describe("画桌卡片直接收录到团队云端知识库", () => {
  beforeEach(() => {
    useTeamKnowledgeStore.getState().reset();
    vi.mocked(createTeamKnowledge).mockReset().mockResolvedValue({
      id: "doc-9",
      teamId: "t1",
      authorId: "u1",
      title: "方案评审卡",
      content: "# 方案评审卡",
      sourceVault: null,
      tags: [],
      pinned: false,
      docType: "doc",
      version: 1,
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
    });
  });

  it("captureCardToCloudKnowledge 直接写入团队云端知识库并更新 store", async () => {
    useBlueprintStore.setState({
      updateNode: vi.fn().mockResolvedValue(undefined) as never,
      pushNotice: vi.fn() as never,
    });
    const res = await captureCardToCloudKnowledge(
      "t1",
      {
        id: "node-1",
        teamId: "t1",
        kind: "work",
        code: "#W-01",
        title: "方案评审卡",
        summary: "汇总评审意见",
        ownerId: "u1",
        ownerName: "林晚",
        x: 0,
        y: 0,
        updatedAt: "2026-12-01T00:00:00.000Z",
      },
      "设计组",
    );
    expect(res.ok).toBe(true);
    await waitFor(() => expect(createTeamKnowledge).toHaveBeenCalledTimes(1));
    expect(useTeamKnowledgeStore.getState().docs[0]?.id).toBe("doc-9");
  });
});
