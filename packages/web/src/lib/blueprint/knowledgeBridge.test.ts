import { describe, it, expect, beforeEach } from "vitest";
import type { BlueprintNodeDTO } from "../v2Contract.js";
import {
  extractNoteSummary,
  formatCardToMarkdown,
  sanitizeKnowledgeFileName,
  sendKnowledgeToBoard,
} from "./knowledgeBridge.js";
import { useBlueprintStore, __setBlueprintBackendForTests } from "../../store/blueprint.js";
import { createLocalBlueprintBackend } from "../v2Api.js";
import { encodeEmbeddedTimeRangeMeta } from "./timeRangeCard.js";

function makeCard(overrides: Partial<BlueprintNodeDTO> = {}): BlueprintNodeDTO {
  return {
    id: "card-1",
    teamId: "personal-daily-plan",
    kind: "work",
    code: "W-1",
    title: "实验方案评审",
    summary: "整理实验数据并确认下周里程碑",
    ownerId: null,
    ownerName: "我",
    status: "active",
    x: 100,
    y: 120,
    updatedAt: "2026-11-30T09:00:00.000Z",
    ...overrides,
  };
}

describe("knowledgeBridge（知识库与面板双向联动）", () => {
  beforeEach(() => {
    __setBlueprintBackendForTests(
      createLocalBlueprintBackend({
        seed: { nodes: [], wires: [], conflicts: [], memberLoads: [] },
      }),
      [],
    );
    useBlueprintStore.setState({
      phase: "ready",
      localOnly: true,
      teamId: "personal-daily-plan",
      teamName: "日计划",
      nodes: [],
      wires: [],
      selectedNodeId: null,
      notices: [],
    });
  });

  it("extractNoteSummary 跳过 frontmatter/代码块并清理 Markdown 标记", () => {
    const md = `---
title: 架构笔记
---
# 顶层标题
这是一段包含 [[双向链接|展示名]] 和 **重点** 的内容。
\`\`\`ts
const hidden = 1;
\`\`\`
第二段说明。`;
    expect(extractNoteSummary(md)).toBe("顶层标题 · 这是一段包含 展示名 和 重点 的内容。 · 第二段说明。");
  });

  it("sanitizeKnowledgeFileName 过滤非法路径字符并落入画桌收录目录", () => {
    expect(sanitizeKnowledgeFileName('周会: 方案/讨论?')).toBe("画桌收录/周会- 方案-讨论-.md");
    expect(sanitizeKnowledgeFileName("")).toBe("画桌收录/未命名卡片.md");
  });

  it("formatCardToMarkdown 输出含时间范围与摘要的结构化笔记", () => {
    const startAtMs = new Date(2026, 10, 30, 14, 0).getTime();
    const endAtMs = new Date(2026, 10, 30, 15, 30).getTime();
    const card = makeCard({
      meta: encodeEmbeddedTimeRangeMeta({}, { startAtMs, endAtMs, note: "线上会议" }),
    });
    const md = formatCardToMarkdown(card, "日计划");
    expect(md).toContain("source: heming-board");
    expect(md).toContain("# 实验方案评审");
    expect(md).toContain("11/30 14:00–15:30 · 线上会议");
    expect(md).toContain("整理实验数据并确认下周里程碑");
  });

  it("sendKnowledgeToBoard 将知识库笔记转为当前画桌带溯源标记的万能卡", async () => {
    const created = await sendKnowledgeToBoard({
      title: "产品路线图",
      content: "# Q4 重点\n完成知识库与面板双向联动。",
      knowledgeRel: "产品/产品路线图.md",
      sourceLabel: "个人知识库",
    });
    expect(created).not.toBeNull();
    expect(created?.title).toBe("产品路线图");
    expect(created?.summary).toContain("完成知识库与面板双向联动");
    expect(created?.meta?.knowledgeRel).toBe("产品/产品路线图.md");
    expect(useBlueprintStore.getState().selectedNodeId).toBe(created?.id);
  });
});
