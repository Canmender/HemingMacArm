import type { BlueprintNodeDTO } from "../v2Contract.js";
import { createTeamKnowledge } from "../api.js";
import { useBlueprintStore } from "../../store/blueprint.js";
import { useTeamKnowledgeStore } from "../team/teamKnowledgeStore.js";
import { useVaultStore } from "../vault/store.js";
import { parseStickyNotes } from "./stickyNotes.js";
import { parseAttachedTodos } from "./todoItems.js";
import { formatTimeRangeBadge, parseTimeCardRange } from "./timeRangeCard.js";

/** 从 Markdown 正文中提取干净的一句话摘要（跳过 frontmatter 与代码块）。 */
export function extractNoteSummary(markdown: string, maxLen = 120): string {
  const withoutFrontmatter = markdown.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "");
  const withoutCode = withoutFrontmatter.replace(/```[\s\S]*?```/g, " ");
  const lines = withoutCode
    .split(/\r?\n/)
    .map((line) =>
      line
        .replace(/^#+\s*/, "")
        .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
        .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
        .replace(/\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g, (_, target, alias) => alias || target)
        .replace(/[*_`~>]/g, "")
        .trim(),
    )
    .filter(Boolean);
  const joined = lines.join(" · ");
  if (joined.length <= maxLen) return joined;
  return `${joined.slice(0, Math.max(1, maxLen - 1))}…`;
}

/** 规范化收录到知识库的相对路径。 */
export function sanitizeKnowledgeFileName(title: string): string {
  const safe = (title || "")
    .trim()
    .replace(/[\\/:*?"<>|]/g, "-")
    .replace(/\s+/g, " ")
    .slice(0, 64);
  return `画桌收录/${safe || "未命名卡片"}.md`;
}

/** 将画桌卡片转为结构化 Markdown 笔记（含时间范围、便签与待办）。 */
export function formatCardToMarkdown(node: BlueprintNodeDTO, boardName?: string): string {
  const timeRange = parseTimeCardRange(node);
  const stickies = parseStickyNotes(node.meta);
  const todos = parseAttachedTodos(node.meta);
  const lines: string[] = [
    "---",
    `source: heming-board`,
    `nodeId: ${node.id}`,
    ...(boardName ? [`board: "${boardName.replace(/"/g, '\\"')}"`] : []),
    `capturedAt: ${new Date().toISOString()}`,
    "---",
    "",
    `# ${node.title}`,
    "",
  ];
  if (timeRange) {
    lines.push(`> 时间范围：${formatTimeRangeBadge(timeRange.startAtMs, timeRange.endAtMs)}${timeRange.note ? ` · ${timeRange.note}` : ""}`);
    lines.push("");
  } else if (node.dueLabel) {
    lines.push(`> 时间：${node.dueLabel}`);
    lines.push("");
  }
  if (node.summary?.trim()) {
    lines.push(node.summary.trim());
    lines.push("");
  }
  if (todos.length > 0) {
    lines.push("## 内嵌待办");
    for (const item of todos) {
      lines.push(`- [${item.done ? "x" : " "}] ${item.text}${item.dueLabel ? ` (${item.dueLabel})` : ""}`);
    }
    lines.push("");
  }
  if (stickies.length > 0) {
    lines.push("## 附着便签");
    for (const note of stickies) {
      lines.push(`- ${note.text}`);
    }
    lines.push("");
  }
  return `${lines.join("\n").trimEnd()}\n`;
}

/** 从知识库发送笔记/团队文档到当前画桌，生成带溯源标记的万能卡。 */
export async function sendKnowledgeToBoard(input: {
  title: string;
  content: string;
  knowledgeRel?: string;
  sourceLabel?: string;
}): Promise<BlueprintNodeDTO | null> {
  const state = useBlueprintStore.getState();
  const title = input.title.trim() || "知识库卡片";
  const summary = extractNoteSummary(input.content, 120);
  const offset = (state.nodes.length % 5) * 34;
  const meta: Record<string, string | number | boolean> = {
    knowledgeTitle: title.slice(0, 120),
  };
  if (input.knowledgeRel) meta.knowledgeRel = input.knowledgeRel;
  if (input.sourceLabel) meta.knowledgeSource = input.sourceLabel;

  const created = await state.createNode({
    kind: "work",
    title: title.slice(0, 200),
    summary,
    x: 440 + offset,
    y: 160 + offset,
    meta,
  });
  if (created) {
    state.select(created.id);
    state.pushNotice(`已将「${title}」发送到当前面板`, "quiet");
  }
  return created;
}

/** 将当前画桌选中的卡片一键收录到已打开的本地知识库，并写回溯源关联。 */
export async function captureCardToKnowledge(
  node: BlueprintNodeDTO,
  boardName?: string,
): Promise<{ ok: boolean; rel?: string; error?: string }> {
  const vault = useVaultStore.getState();
  if (!vault.activeVaultId) {
    return { ok: false, error: "请先在知识库中打开一个本地库" };
  }
  const rel = sanitizeKnowledgeFileName(node.title);
  const markdown = formatCardToMarkdown(node, boardName);
  const created = await vault.createFile(rel, markdown);
  if (!created) {
    // 若已存在同名文件则直接打开它并建立关联
    await vault.openFile(rel);
    await useBlueprintStore.getState().updateNode(node.id, {
      meta: { ...(node.meta ?? {}), knowledgeRel: rel, knowledgeTitle: node.title.slice(0, 120) },
    });
    return { ok: true, rel };
  }
  await vault.refreshTree();
  await vault.openFile(rel);
  await useBlueprintStore.getState().updateNode(node.id, {
    meta: { ...(node.meta ?? {}), knowledgeRel: rel, knowledgeTitle: node.title.slice(0, 120) },
  });
  useBlueprintStore.getState().pushNotice(`已收录「${node.title}」到知识库：${rel}`, "quiet");
  return { ok: true, rel };
}

/** 将当前画桌选中的卡片一键收录到指定团队的云端知识库，并写回溯源关联。 */
export async function captureCardToCloudKnowledge(
  teamId: string,
  node: BlueprintNodeDTO,
  boardName?: string,
): Promise<{ ok: boolean; docId?: string; error?: string }> {
  if (!teamId) {
    return { ok: false, error: "请先加入或选择一个团队" };
  }
  try {
    const markdown = formatCardToMarkdown(node, boardName);
    const title = node.title.trim().slice(0, 120) || "未命名卡片";
    const doc = await createTeamKnowledge(teamId, {
      title,
      content: markdown.slice(0, 20000),
      docType: "doc",
    });
    useTeamKnowledgeStore.getState().upsertLocalDoc(doc);
    await useBlueprintStore.getState().updateNode(node.id, {
      meta: { ...(node.meta ?? {}), knowledgeDocId: doc.id, knowledgeTitle: title },
    });
    useBlueprintStore.getState().pushNotice(`已收录「${title}」到云端知识库`, "quiet");
    return { ok: true, docId: doc.id };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "收录到云端知识库失败" };
  }
}
