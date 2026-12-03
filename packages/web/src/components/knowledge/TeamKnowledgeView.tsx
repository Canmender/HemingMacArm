/**
 * 团队云端知识库视图（一个团队 = 一套云端知识库）：
 *
 * - 左栏：文档搜索 + 类型筛选（全部 / 文档 / 规范 / 技能）+ + 新建文档 + 文档清单；
 * - 右栏：只读 Markdown 预览（复用 PreviewPane）+ 行内新建/编辑 + 发送到当前画桌。
 * - 不接入本地 Obsidian / OB / 内部默认库，所有团队成员围绕同一份云端共享知识实时协作。
 */

import { useEffect, useState, type FormEvent } from "react";
import type { TeamKnowledgeDoc } from "@heming/shared";
import { createTeamKnowledge, deleteTeamKnowledge, updateTeamKnowledge } from "../../lib/api.js";
import { useTeamKnowledgeStore } from "../../lib/team/teamKnowledgeStore.js";
import { sendKnowledgeToBoard } from "../../lib/blueprint/knowledgeBridge.js";
import { Button } from "../ui/Button.js";
import { EmptyState } from "../ui/EmptyState.js";
import { BookIcon, PinIcon, PlusIcon, SearchIcon, TrashIcon, XIcon } from "../icons.js";
import { PreviewPane } from "./PreviewPane.js";

export interface TeamKnowledgeViewProps {
  teamId: string;
  teamName: string;
  /** 可选：外部（如抽屉头）触发新建文档的递增信号。 */
  composeNonce?: number;
}

type DocType = "doc" | "rule" | "skill";

const DOC_TYPE_LABEL: Record<DocType, string> = {
  doc: "文档",
  rule: "规范",
  skill: "技能",
};

function fmtTime(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime())
    ? iso
    : `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

export function TeamKnowledgeView({ teamId, teamName, composeNonce = 0 }: TeamKnowledgeViewProps) {
  const docs = useTeamKnowledgeStore((s) => s.docs);
  const activeDoc = useTeamKnowledgeStore((s) => s.activeDoc);
  const query = useTeamKnowledgeStore((s) => s.query);
  const loading = useTeamKnowledgeStore((s) => s.loading);
  const error = useTeamKnowledgeStore((s) => s.error);
  const load = useTeamKnowledgeStore((s) => s.load);
  const search = useTeamKnowledgeStore((s) => s.search);
  const openDoc = useTeamKnowledgeStore((s) => s.openDoc);
  const upsertLocalDoc = useTeamKnowledgeStore((s) => s.upsertLocalDoc);
  const removeLocalDoc = useTeamKnowledgeStore((s) => s.removeLocalDoc);

  const [docTypeFilter, setDocTypeFilter] = useState<"all" | DocType>("all");
  const [notice, setNotice] = useState<{ kind: "success" | "danger" | "warn"; text: string } | null>(null);
  const [editorMode, setEditorMode] = useState<"closed" | "create" | "edit">("closed");
  const [draftTitle, setDraftTitle] = useState("");
  const [draftType, setDraftType] = useState<DocType>("doc");
  const [draftContent, setDraftContent] = useState("");
  const [previewDraft, setPreviewDraft] = useState(false);
  const [saving, setSaving] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);

  const shownDocs = docTypeFilter === "all" ? docs : docs.filter((d) => d.docType === docTypeFilter);

  useEffect(() => {
    setEditorMode("closed");
    setConfirmDelete(false);
    setNotice(null);
    void load(teamId);
  }, [teamId, load]);

  useEffect(() => {
    if (composeNonce <= 0) return;
    setDraftTitle("");
    setDraftType("doc");
    setDraftContent("");
    setPreviewDraft(false);
    setConfirmDelete(false);
    setEditorMode("create");
  }, [composeNonce]);

  const startCreate = () => {
    setNotice(null);
    setDraftTitle("");
    setDraftType("doc");
    setDraftContent("");
    setPreviewDraft(false);
    setConfirmDelete(false);
    setEditorMode("create");
  };

  const startEdit = (doc: TeamKnowledgeDoc) => {
    setNotice(null);
    setDraftTitle(doc.title);
    setDraftType(doc.docType);
    setDraftContent(doc.content);
    setPreviewDraft(false);
    setConfirmDelete(false);
    setEditorMode("edit");
  };

  const submitDraft = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const title = draftTitle.trim();
    if (!title) {
      setNotice({ kind: "warn", text: "请先填写文档标题。" });
      return;
    }
    setSaving(true);
    setNotice(null);
    try {
      if (editorMode === "create") {
        const created = await createTeamKnowledge(teamId, {
          title,
          content: draftContent.slice(0, 20000),
          docType: draftType,
        });
        upsertLocalDoc(created);
        setEditorMode("closed");
        setNotice({ kind: "success", text: `已新建并发布到「${teamName}」云端知识库。` });
      } else if (editorMode === "edit" && activeDoc) {
        const updated = await updateTeamKnowledge(teamId, activeDoc.id, {
          title,
          content: draftContent.slice(0, 20000),
          docType: draftType,
        });
        upsertLocalDoc(updated);
        setEditorMode("closed");
        setNotice({ kind: "success", text: `已更新「${updated.title}」（v${updated.version}）。` });
      }
    } catch (err) {
      setNotice({ kind: "danger", text: err instanceof Error ? err.message : "保存失败，请稍后重试。" });
    } finally {
      setSaving(false);
    }
  };

  const handleDeleteActive = async () => {
    if (!activeDoc || deleting) return;
    setDeleting(true);
    setNotice(null);
    try {
      await deleteTeamKnowledge(teamId, activeDoc.id);
      const removedTitle = activeDoc.title;
      removeLocalDoc(activeDoc.id);
      setConfirmDelete(false);
      setNotice({ kind: "success", text: `已删除「${removedTitle}」。` });
    } catch (err) {
      setNotice({ kind: "danger", text: err instanceof Error ? err.message : "删除失败，可能没有权限。" });
    } finally {
      setDeleting(false);
    }
  };

  return (
    <div className="v2-kb-workspace">
      <aside data-testid="team-knowledge-left" className="v2-kb-sidebar">
        <h2 className="sr-only">{teamName} 的云端知识文档</h2>

        <div className="v2-kb-sidebar-top">
          <div className="ui-search">
            <SearchIcon className="ui-search-icon" width={14} height={14} aria-hidden="true" />
            <input
              className="ui-input text-ui-md"
              aria-label="搜索团队知识库"
              placeholder="搜索云端文档…"
              value={query}
              onChange={(e) => void search(teamId, e.target.value)}
            />
            {query ? (
              <button
                type="button"
                aria-label="清空团队搜索"
                onClick={() => void search(teamId, "")}
                className="ui-search-clear"
              >
                <XIcon width={14} height={14} aria-hidden="true" />
              </button>
            ) : null}
          </div>

          <Button
            type="button"
            size="sm"
            variant="primary"
            className="w-full justify-center"
            onClick={startCreate}
          >
            <PlusIcon width={14} height={14} aria-hidden="true" />
            新建云端文档
          </Button>
        </div>

        <div className="v2-kb-type-tabs" aria-label="知识类型筛选">
          {(["all", "doc", "rule", "skill"] as const).map((value) => (
            <button
              key={value}
              type="button"
              aria-pressed={docTypeFilter === value}
              onClick={() => setDocTypeFilter(value)}
              className={`v2-kb-type-pill${docTypeFilter === value ? " is-active" : ""}`}
            >
              {value === "all" ? "全部" : DOC_TYPE_LABEL[value]}
            </button>
          ))}
        </div>

        <div className="v2-kb-doc-list">
          {loading ? (
            <div className="px-2 py-3" aria-busy="true">
              <p className="ui-loading text-ui-md text-muted">
                <span className="ui-spin" aria-hidden="true" />
                正在拉文档…
              </p>
              <div className="mt-3 flex flex-col gap-2">
                <span className="ui-skeleton block h-3 w-3/4" />
                <span className="ui-skeleton block h-3 w-full" />
                <span className="ui-skeleton block h-3 w-5/6" />
              </div>
            </div>
          ) : null}
          {error ? <p className="px-2 py-3 text-ui-md text-danger">{error}</p> : null}
          {!loading && !error && shownDocs.length === 0 ? (
            <div className="v2-kb-list-empty">
              <p>这个团队的云端知识库还没有文档。</p>
              <button type="button" className="v2-kb-inline-link" onClick={startCreate}>
                + 写第一篇文档
              </button>
            </div>
          ) : null}
          {shownDocs.map((doc) => {
            const active = editorMode === "closed" && activeDoc?.id === doc.id;
            return (
              <button
                key={doc.id}
                type="button"
                data-testid="team-knowledge-doc"
                aria-current={active ? "true" : undefined}
                onClick={() => {
                  setEditorMode("closed");
                  setConfirmDelete(false);
                  void openDoc(teamId, doc.id);
                }}
                className={`v2-kb-doc-card${active ? " is-active" : ""}`}
                title={doc.title}
              >
                <div className="v2-kb-doc-card-head">
                  {doc.pinned ? (
                    <span className="v2-kb-doc-pin" title="已置顶" aria-label="已置顶">
                      <PinIcon width={12} height={12} aria-hidden="true" />
                    </span>
                  ) : null}
                  {doc.docType !== "doc" ? (
                    <span className="v2-kb-doc-type">{DOC_TYPE_LABEL[doc.docType]}</span>
                  ) : null}
                  <strong className="v2-kb-doc-card-title">{doc.title}</strong>
                </div>
                <span className="v2-kb-doc-card-meta">
                  {doc.docType !== "doc" ? `v${doc.version} · ` : ""}
                  {fmtTime(doc.updatedAt)}
                </span>
              </button>
            );
          })}
        </div>
      </aside>

      <section className="v2-kb-reader" aria-label="团队文档正文">
        {editorMode !== "closed" ? (
          <form className="v2-kb-editor" onSubmit={(e) => void submitDraft(e)}>
            <div className="v2-kb-reader-head">
              <div className="min-w-0 flex-1">
                <span className="v2-kb-reader-eyebrow">
                  {editorMode === "create" ? `新建 · ${teamName}云端知识库` : `编辑 · ${teamName}云端知识库`}
                </span>
                <input
                  type="text"
                  className="v2-kb-title-input"
                  value={draftTitle}
                  maxLength={120}
                  placeholder="输入文档标题…"
                  aria-label="文档标题"
                  onChange={(e) => setDraftTitle(e.target.value)}
                  required
                />
              </div>
              <div className="v2-kb-editor-controls">
                <div className="v2-kb-type-tabs" role="group" aria-label="文档类型">
                  {(["doc", "rule", "skill"] as const).map((t) => (
                    <button
                      key={t}
                      type="button"
                      aria-pressed={draftType === t}
                      onClick={() => setDraftType(t)}
                      className={`v2-kb-type-pill${draftType === t ? " is-active" : ""}`}
                    >
                      {DOC_TYPE_LABEL[t]}
                    </button>
                  ))}
                </div>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  onClick={() => setPreviewDraft((prev) => !prev)}
                >
                  {previewDraft ? "返回编辑" : "预览效果"}
                </Button>
              </div>
            </div>

            {notice ? (
              <p
                role={notice.kind === "success" ? "status" : "alert"}
                className={`ui-alert mx-4 mt-2 ${
                  notice.kind === "success"
                    ? "ui-alert-success"
                    : notice.kind === "danger"
                      ? "ui-alert-danger"
                      : "ui-alert-warn"
                }`}
              >
                {notice.text}
              </p>
            ) : null}

            <div className="v2-kb-editor-body">
              {previewDraft ? (
                <div className="v2-kb-preview-scroll">
                  <PreviewPane rel="" text={draftContent || "*暂无正文*"} index={null} />
                </div>
              ) : (
                <textarea
                  className="v2-kb-textarea"
                  value={draftContent}
                  maxLength={20000}
                  aria-label="文档正文"
                  placeholder="支持 Markdown、表格、代码块与数学公式…"
                  onChange={(e) => setDraftContent(e.target.value)}
                />
              )}
            </div>

            <div className="v2-kb-editor-foot">
              <span className="ui-caption text-muted">保存后团队全员立即可见</span>
              <div className="flex items-center gap-2">
                <Button type="button" size="sm" variant="ghost" onClick={() => setEditorMode("closed")}>
                  取消
                </Button>
                <Button type="submit" size="sm" variant="primary" disabled={saving}>
                  {saving ? "保存中…" : "发布到团队云端"}
                </Button>
              </div>
            </div>
          </form>
        ) : activeDoc ? (
          <>
            <div className="v2-kb-reader-head">
              <div className="min-w-0 flex-1">
                <div className="v2-kb-reader-eyebrow">
                  {teamName} · {DOC_TYPE_LABEL[activeDoc.docType]} · v{activeDoc.version} · {fmtTime(activeDoc.updatedAt)}
                </div>
                <h2 className="truncate text-ui-xl font-semibold text-ink" title={activeDoc.title}>
                  {activeDoc.title}
                </h2>
              </div>

              <div className="v2-kb-reader-actions">
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  data-testid="team-knowledge-send-to-board"
                  onClick={async () => {
                    const created = await sendKnowledgeToBoard({
                      title: activeDoc.title,
                      content: activeDoc.content,
                      sourceLabel: `团队 · ${teamName}`,
                    });
                    if (created) {
                      setNotice({ kind: "success", text: `已发送「${activeDoc.title}」到当前画桌面板` });
                    }
                  }}
                >
                  发送到当前面板
                </Button>
                <Button type="button" size="sm" variant="ghost" onClick={() => startEdit(activeDoc)}>
                  编辑
                </Button>
                {confirmDelete ? (
                  <span className="inline-flex items-center gap-1">
                    <Button
                      type="button"
                      size="sm"
                      variant="danger"
                      disabled={deleting}
                      onClick={() => void handleDeleteActive()}
                    >
                      {deleting ? "删除中…" : "确认删除"}
                    </Button>
                    <Button type="button" size="sm" variant="ghost" onClick={() => setConfirmDelete(false)}>
                      取消
                    </Button>
                  </span>
                ) : (
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    aria-label="删除文档"
                    onClick={() => setConfirmDelete(true)}
                  >
                    <TrashIcon width={14} height={14} aria-hidden="true" />
                  </Button>
                )}
              </div>
            </div>

            {notice ? (
              <p
                role={notice.kind === "success" ? "status" : "alert"}
                className={`ui-alert mx-4 mt-2 ${
                  notice.kind === "success"
                    ? "ui-alert-success"
                    : notice.kind === "danger"
                      ? "ui-alert-danger"
                      : "ui-alert-warn"
                }`}
              >
                {notice.text}
              </p>
            ) : null}

            <div className="v2-kb-preview-scroll">
              <PreviewPane rel="" text={activeDoc.content} index={null} />
            </div>
          </>
        ) : (
          <EmptyState
            className="min-h-0 flex-1"
            icon={<BookIcon width={20} height={20} />}
            title="从左侧选一篇云端文档"
            desc={`「${teamName}」使用同一份云端知识库；全员可实时查阅、编辑与沉淀。`}
            actions={
              <>
                <Button type="button" size="sm" variant="primary" onClick={startCreate}>
                  新建云端文档
                </Button>
                <Button type="button" size="sm" variant="ghost" onClick={() => void load(teamId)}>
                  刷新列表
                </Button>
              </>
            }
          />
        )}
      </section>
    </div>
  );
}
