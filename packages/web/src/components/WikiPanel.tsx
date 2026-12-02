import { useCallback, useEffect, useMemo, useState } from "react";
import {
  DEFAULT_SCHEMA,
  KIND_LABEL,
  WIKI_KINDS,
  buildGraph,
  isWikiEphemeral,
  pagePath,
  parseFrontmatter,
  parsePagePath,
  renderIndex,
  renderPage,
  resolveWikiBridge,
  slugify,
  type WikiKind,
  type WikiPage,
  type WikiBridge,
} from "../lib/wiki/index.js";
import { WikiGraphView } from "./WikiGraphView.js";
import { ConfirmDialog } from "./ConfirmDialog.js";
import { BookIcon, PlusIcon } from "./icons.js";
import { Button } from "../components/ui/Button.js";
import { EmptyState } from "../components/ui/EmptyState.js";
import { Select } from "../components/ui/Select.js";

/**
 * 个人知识库面板（卡帕西 LLM Wiki 标准的落地界面）。
 *
 * 三个视图对应标准里的三种使用方式：
 * - **图谱**：看形状——谁是枢纽、谁是孤儿（Lint 的第一入口）；
 * - **目录**：全库清单与检索，回答问题前先在这里定位（等价于标准里的 index.md）；
 * - **页面**：读与写单个页面，正文里的 [[双链]] 可点，跨页跳转靠它。
 *
 * 与旧版「本机条目列表」的根本差别：旧版是一堆互不相干的文本块，
 * 新版是**互相链接的 markdown 页面**——知识的价值在关联，不在条目本身。
 */

type View = "graph" | "index" | "page";

const VIEW_LABEL: Record<View, string> = {
  graph: "图谱",
  index: "目录",
  page: "页面",
};

interface Msg {
  kind: "error" | "ok";
  text: string;
}

export function WikiPanel({ bridge: injected }: { bridge?: WikiBridge } = {}) {
  const bridge = useMemo(() => injected ?? resolveWikiBridge(), [injected]);
  const ephemeral = isWikiEphemeral() && !injected;

  const [root, setRoot] = useState("");
  const [pages, setPages] = useState<WikiPage[]>([]);
  const [view, setView] = useState<View>("graph");
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<string | null>(null);
  const [draft, setDraft] = useState<{ title: string; kind: WikiKind; body: string } | null>(null);
  const [msg, setMsg] = useState<Msg | null>(null);
  const [busy, setBusy] = useState(false);

  /** 从磁盘/内存读回全部页面。index.md 与 log.md 不算页面（它们是索引与流水）。 */
  const reload = useCallback(async () => {
    try {
      const files = await bridge.list();
      const pageFiles = files.filter((f) => f.startsWith("wiki/"));
      const loaded: WikiPage[] = [];
      for (const path of pageFiles) {
        const raw = await bridge.read(path);
        if (raw == null) continue;
        const { meta, body } = parseFrontmatter(raw);
        const info = parsePagePath(path);
        loaded.push({
          path,
          title: String(meta.title ?? info?.slug ?? "未命名"),
          kind: info?.kind ?? "notes",
          tags: Array.isArray(meta.tags) ? meta.tags : [],
          body,
          updatedAt: String(meta.updated ?? ""),
        });
      }
      loaded.sort((a, b) => a.title.localeCompare(b.title));
      setPages(loaded);
    } catch (e) {
      setMsg({ kind: "error", text: `读取知识库失败：${(e as Error).message}` });
    }
  }, [bridge]);

  useEffect(() => {
    void (async () => {
      try {
        const info = await bridge.info();
        setRoot(info.root);
      } catch {
        /* 取不到根目录就只显示默认文案 */
      }
      await reload();
    })();
  }, [bridge, reload]);

  const graph = useMemo(() => buildGraph(pages), [pages]);

  const shown = useMemo(
    () => (query ? pages.filter((p) => `${p.title} ${p.tags.join(" ")} ${p.body}`.includes(query)) : pages),
    [pages, query],
  );

  const openPage = useCallback(
    (path: string) => {
      const page = pages.find((p) => p.path === path);
      if (!page) return;
      setSelected(path);
      setDraft({ title: page.title, kind: page.kind, body: page.body });
      setView("page");
    },
    [pages],
  );

  /** 保存当前页面 → 同时刷新 index.md 与 log.md（标准的 Ingest 流程后两步）。 */
  const save = useCallback(async () => {
    if (!draft) return;
    setBusy(true);
    try {
      const path = pagePath(draft.kind, slugify(draft.title));
      await bridge.write(path, renderPage(draft));
      // index.md：内容目录，每次写入都要跟着更新。
      // d.412 回归：这里原先用保存前的 pages，新建/改名的页不在其中，索引会漏；
      // 用保存后的页面清单重建——替换同路径的旧条目，新页自然加入。
      const saved: WikiPage = {
        path,
        title: draft.title,
        kind: draft.kind,
        tags: [],
        body: draft.body,
        updatedAt: new Date().toISOString(),
      };
      const nextPages = [...pages.filter((p) => p.path !== path), saved].sort((a, b) =>
        a.title.localeCompare(b.title),
      );
      await bridge.write("index.md", renderIndex(nextPages));
      // log.md：时间流水，追加一条便于 grep
      await bridge.log("edit", draft.title);
      await reload();
      setSelected(path);
      setMsg({ kind: "ok", text: `已保存 ${path}` });
    } catch (e) {
      setMsg({ kind: "error", text: `保存失败：${(e as Error).message}` });
    } finally {
      setBusy(false);
    }
  }, [draft, bridge, pages, reload]);

  /** 新建页面：填标题与类别，正文从空白开始。 */
  const createPage = useCallback(
    (kind: WikiKind) => {
      setDraft({ title: "", kind, body: "" });
      setSelected(null);
      setView("page");
      setMsg(null);
    },
    [],
  );

  const [removeTarget, setRemoveTarget] = useState<string | null>(null);

  const removePage = useCallback((path: string) => {
    setRemoveTarget(path);
  }, []);

  const confirmRemovePage = useCallback(
    async (path: string) => {
      setRemoveTarget(null);
      setBusy(true);
      try {
        await bridge.remove(path);
        await bridge.log("delete", path);
        await reload();
        setSelected(null);
        setDraft(null);
        setView("index");
        setMsg({ kind: "ok", text: `已删除 ${path}` });
      } catch (e) {
        setMsg({ kind: "error", text: `删除失败：${(e as Error).message}` });
      } finally {
        setBusy(false);
      }
    },
    [bridge, reload],
  );

  /** 首次使用：写入 schema.md（已存在则不覆盖——它是人与 LLM 共同演进的文件）。 */
  const initSchema = useCallback(async () => {
    try {
      const existing = await bridge.read("schema.md");
      if (existing == null) {
        await bridge.write("schema.md", DEFAULT_SCHEMA);
        await bridge.log("init", "初始化知识库规约");
        await reload();
      }
      setMsg({ kind: "ok", text: "规约已就绪" });
    } catch (e) {
      setMsg({ kind: "error", text: `初始化失败：${(e as Error).message}` });
    }
  }, [bridge, reload]);

  const current = pages.find((p) => p.path === selected) ?? null;

  return (
    <div className="flex h-full min-h-0 flex-col">
      {/* 顶栏：视图切换 + 根目录 + 新建 */}
      <div className="flex flex-wrap items-center gap-2 pb-3">
        {/* UPG-KNOW-SELECT-005：原来是「盒状描边 + 竖线分隔 + 实心 bg-ink 选中」的老式按钮组，
            与全站 .ui-segment-group 分段控件不是一套语言。 */}
        <div role="tablist" aria-label="知识库视图" className="ui-segment-group">
          {(Object.keys(VIEW_LABEL) as View[]).map((v) => (
            <button
              key={v}
              type="button"
              role="tab"
              aria-selected={view === v}
              aria-label={`知识库视图 ${VIEW_LABEL[v]}`}
              onClick={() => setView(v)}
              className="ui-segment"
            >
              {VIEW_LABEL[v]}
            </button>
          ))}
        </div>
        <span className="ui-caption">
          {pages.length} 页 · {graph.edges.length} 链接
        </span>
        <div className="ml-auto flex items-center gap-1.5">
          <Button type="button" onClick={initSchema} size="md" variant="ghost">
            规约
          </Button>
          {WIKI_KINDS.map((k) => (
            <Button
              key={k}
              type="button"
              aria-label={`新建${KIND_LABEL[k]}`}
              onClick={() => createPage(k)}
              size="md"
              variant="ghost"
              leadingIcon={<PlusIcon width={14} height={14} />}
            >
              {KIND_LABEL[k]}
            </Button>
          ))}
        </div>
      </div>

      {ephemeral && (
        /* UPG-KNOW-DESIGN-008：手搓 bg-warn-soft 缺描边，收口到 .ui-alert-warn。 */
        <div role="status" className="ui-alert ui-alert-warn mb-2">
          浏览器临时模式：知识库只存在于当前页面，关掉就没了。桌面端会落成真实 markdown
          文件，可直接用 Obsidian 打开。
        </div>
      )}
      {root && !ephemeral && (
        <div className="mb-2 truncate ui-caption" title={root}>
          目录：{root}
        </div>
      )}
      {msg && (
        /* UPG-KNOW-DESIGN-008：保存/删除反馈原来只是干巴巴一行说明文字，改成语义提示条。 */
        <div
          role="status"
          className={`ui-alert mb-2 ${msg.kind === "error" ? "ui-alert-danger" : "ui-alert-success"}`}
        >
          {msg.text}
        </div>
      )}

      {/* 内容区 */}
      <div className="min-h-0 flex-1">
        {view === "graph" && (
          <WikiGraphView graph={graph} pages={pages} selected={selected} onSelect={openPage} />
        )}

        {view === "index" && (
          <div className="flex h-full flex-col">
            <input
              aria-label="检索知识库"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="按标题、标签或正文过滤"
              className="mb-2 w-full ui-input"
            />
            {shown.length === 0 ? (
              <EmptyState
                compact
                icon={<BookIcon width={20} height={20} />}
                title={query ? "无匹配页面" : "还没有页面"}
                desc={query ? "换个关键词试试，或清空过滤看全部页面。" : "用右上角「新建」新建一页。"}
              />
            ) : (
              <ul className="min-h-0 flex-1 overflow-y-auto">
                {shown.map((page) => {
                  const degree = graph.nodes.find((n) => n.id === page.path)?.degree ?? 0;
                  return (
                    <li key={page.path}>
                      <button
                        type="button"
                        onClick={() => openPage(page.path)}
                        className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left hover:bg-subtle-2"
                      >
                        <span className="min-w-0 flex-1 truncate text-ui-sm font-medium">
                          {page.title}
                        </span>
                        {page.tags.map((t) => (
                          <span key={t} className="ui-chip ui-chip--plain shrink-0">
                            {t}
                          </span>
                        ))}
                        <span className="shrink-0 text-ui-xs text-muted">
                          {KIND_LABEL[page.kind]} · {degree} 链接
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        )}

        {view === "page" && (
          <div className="flex h-full min-h-0 flex-col gap-2">
            {draft ? (
              <>
                <div className="flex items-center gap-2">
                  <input
                    aria-label="页面标题"
                    value={draft.title}
                    placeholder="页面标题"
                    onChange={(e) => setDraft({ ...draft, title: e.target.value })}
                    className="min-w-0 flex-1 ui-input font-semibold"
                  />
                  <Select
                    label="页面类别"
                    value={draft.kind}
                    onChange={(next) => setDraft({ ...draft, kind: next as WikiKind })}
                    className="w-[108px] shrink-0"
                    options={WIKI_KINDS.map((k) => ({ value: k, label: KIND_LABEL[k] }))}
                  />
                  <Button type="button" disabled={busy} onClick={() => void save()} size="md" variant="primary">
                    保存
                  </Button>
                  {current && (
                    <Button
                      type="button"
                      disabled={busy}
                      onClick={() => void removePage(current.path)}
                      size="md" variant="ghost"
                      className="text-danger hover:border-danger-line hover:bg-danger-soft hover:text-danger"
                    >
                      删除
                    </Button>
                  )}
                </div>
                <div className="ui-caption">
                  正文中写 <code className="rounded-sm bg-subtle-3 px-1">[[页面名]]</code> 建立双向链接，
                  保存后可在图谱里看到连接。
                </div>
                <textarea
                  aria-label="页面正文"
                  value={draft.body}
                  placeholder="在这里写内容。用 [[其他页面]] 交叉引用。"
                  onChange={(e) => setDraft({ ...draft, body: e.target.value })}
                  className="ui-textarea min-h-0 flex-1 resize-none font-mono py-2"
                />
              </>
            ) : (
              <EmptyState
                compact
                icon={<BookIcon width={20} height={20} />}
                title="还没选中页面"
                desc="从图谱或目录里选一个页面，或用右上角「新建」新建。"
              />
            )}
          </div>
        )}
      </div>

      {removeTarget && (
        <ConfirmDialog
          title="删除页面"
          onCancel={() => setRemoveTarget(null)}
          footer={
            <>
              <Button
                type="button"
                onClick={() => setRemoveTarget(null)}
                size="md" variant="ghost"
              >
                取消
              </Button>
              <Button
                type="button"
                onClick={() => void confirmRemovePage(removeTarget)}
                size="md" variant="danger"
              >
                删除
              </Button>
            </>
          }
        >
          <p className="text-ui-sm leading-6">
            删除页面「{removeTarget}」？文件会从本机知识库移除，指向它的 [[双链]] 将变成悬空链接，操作不可撤销。
          </p>
        </ConfirmDialog>
      )}
    </div>
  );
}
