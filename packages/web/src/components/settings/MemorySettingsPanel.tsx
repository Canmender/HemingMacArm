import { useEffect, useMemo, useState } from "react";
import {
  GLOBAL_AGENT_ID,
  MemoryStore,
  type EpisodicEntry,
  type SemanticEntry,
  type WorkingTurn,
} from "../../lib/memory/index.js";
import { Button } from "../ui/Button.js";
import { FOCUS_RING } from "../../lib/a11y/focus.js";

/**
 * P2-3 极端瘦身：原来的「情景 / 语义 / 工作」三个学术分类 tab 合为
 * 单一可搜索清单「和鸣记住的偏好」。三层数据仍走 `MemoryStore` 既有 API，
 * 不另立存储；每行右侧标出它来自哪一层，用户不必先懂分类名词才能找东西。
 *
 * 保留：关键词搜索、工作区筛选、手动新增、行内编辑、置顶、单条 + 批量删除、工作记忆只读。
 */
type Category = "semantic" | "episodic" | "working";
type Row = EpisodicEntry | SemanticEntry | WorkingTurn;
type Tagged = { row: Row; kind: Category; key: string };

const CATEGORY_LABELS: Record<Category, string> = {
  semantic: "偏好",
  episodic: "经历",
  working: "近期对话",
};

/** 工作区的展示名：`__global__` 是全体智能体共用的长期记忆桶。 */
function workspaceLabel(agentId: string): string {
  return agentId === GLOBAL_AGENT_ID ? "全局共用" : agentId || "未归属";
}

function formatTime(iso: string): string {
  const at = Date.parse(iso);
  if (!Number.isFinite(at)) return iso;
  try {
    return new Date(at).toLocaleString();
  } catch {
    return iso;
  }
}

/** 语义条目用 updatedAt（无 at），情景/工作用 at。 */
function rowTime(row: Row): string {
  return "updatedAt" in row ? row.updatedAt : row.at;
}

/** 搜索范围：键 + 正文 + 摘要 + 工作区 + 分类名，大小写不敏感。 */
function matchesQuery(tagged: Tagged, query: string): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  const row = tagged.row;
  const parts: string[] = [CATEGORY_LABELS[tagged.kind], workspaceLabel(row.agentId)];
  if ("summary" in row) parts.push(row.summary, ...(row.keywords ?? []));
  if ("value" in row) parts.push(row.key, row.value);
  if ("userText" in row) parts.push(row.userText, row.assistantText);
  return parts.some((p) => String(p ?? "").toLowerCase().includes(needle));
}

function displayOf(row: Row): string {
  if ("value" in row) return `${row.key}：${row.value}`;
  if ("summary" in row) return row.summary;
  return row.userText;
}

interface PanelProps {
  /** 测试可注入独立 store；生产缺省用模块级单例，与 @ 触发链路共用同一份记忆。 */
  store?: MemoryStore;
}

export function MemorySettingsPanel({ store }: PanelProps = {}) {
  const db = useMemo(() => store ?? new MemoryStore(), [store]);
  const [version, setVersion] = useState(0);
  const [workspace, setWorkspace] = useState(""); // "" = 全部工作区
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<string[]>([]);
  const [editing, setEditing] = useState<string | null>(null);
  const [editValue, setEditValue] = useState("");
  const [adding, setAdding] = useState(false);
  const [newKey, setNewKey] = useState("");
  const [newValue, setNewValue] = useState("");
  const [error, setError] = useState("");

  // 任一写操作完成后刷新：状态机不缓存数据库内容，永远从 store 读当前值。
  const refresh = () => setVersion((v) => v + 1);
  useEffect(() => {
    setSelected([]);
    setEditing(null);
    setError("");
  }, [workspace]);

  // 三层合并成一份清单；key 带层前缀，避免不同层 id 撞车导致多选串行。
  const allRows = useMemo<Tagged[]>(() => {
    void version; // 显式刷新令牌：写入后强制重新读取
    return [
      ...db.allSemantic().map((row): Tagged => ({ row, kind: "semantic", key: `semantic:${row.id}` })),
      ...db.allEpisodic().map((row): Tagged => ({ row, kind: "episodic", key: `episodic:${row.id}` })),
      ...db.allWorking().map((row): Tagged => ({ row, kind: "working", key: `working:${row.id}` })),
    ];
  }, [db, version]);

  const workspaces = useMemo(
    () => [...new Set(allRows.map((t) => t.row.agentId))].sort(),
    [allRows],
  );

  const rows = useMemo(
    () =>
      allRows.filter(
        (t) => (!workspace || t.row.agentId === workspace) && matchesQuery(t, query),
      ),
    [allRows, workspace, query],
  );

  const visibleKeys = rows.map((t) => t.key);
  const allChecked = visibleKeys.length > 0 && visibleKeys.every((id) => selected.includes(id));

  const toggleOne = (id: string) => {
    setSelected((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  };
  const toggleAll = () => {
    setSelected(allChecked ? [] : [...visibleKeys]);
  };

  const startEdit = (t: Tagged) => {
    setEditing(t.key);
    setError("");
    const row = t.row;
    if ("value" in row) setEditValue(row.value);
    else if ("summary" in row) setEditValue(row.summary);
    else setEditValue(row.userText);
  };

  const commitEdit = (t: Tagged) => {
    if (!editValue.trim()) {
      setError("内容不能为空");
      return;
    }
    const row = t.row;
    if ("value" in row) db.updateSemantic(row.agentId, row.id, { value: editValue.trim() });
    else if ("summary" in row) db.updateEpisodic(row.agentId, row.id, { summary: editValue.trim() });
    else {
      setError("近期对话为只读记录，不能编辑");
      return;
    }
    setEditing(null);
    setError("");
    refresh();
  };

  const togglePin = (t: Tagged) => {
    const row = t.row;
    if ("value" in row) {
      const sem = row as SemanticEntry;
      db.updateSemantic(sem.agentId, sem.id, { pinned: !sem.pinned });
      refresh();
    }
  };

  const forgetOne = (t: Tagged) => {
    const row = t.row;
    if ("value" in row) db.removeSemantic(row.agentId, row.id);
    else if ("summary" in row) db.removeEpisodic(row.agentId, row.id);
    else db.removeWorkingTurn(row.id);
    setSelected((prev) => prev.filter((x) => x !== t.key));
    refresh();
  };

  const bulkDelete = () => {
    for (const t of rows) {
      if (!selected.includes(t.key)) continue;
      const row = t.row;
      if ("value" in row) db.removeSemantic(row.agentId, row.id);
      else if ("summary" in row) db.removeEpisodic(row.agentId, row.id);
      else db.removeWorkingTurn(row.id);
    }
    setSelected([]);
    refresh();
  };

  const addSemantic = () => {
    if (!newKey.trim() || !newValue.trim()) {
      setError("请填写主题与内容");
      return;
    }
    try {
      // 默认落全局共用桶（全局记忆对所有智能体生效），这是 store 的缺省语义。
      db.upsertSemantic({
        agentId: GLOBAL_AGENT_ID,
        key: newKey.trim(),
        value: newValue.trim(),
        source: "manual",
      });
      setNewKey("");
      setNewValue("");
      setAdding(false);
      setError("");
      refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : "添加失败");
    }
  };

  return (
    <section aria-label="和鸣记住的偏好" className="ui-card max-w-full p-4">
      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
        <span className="ui-section-title">和鸣记住的偏好</span>
        <span className="ui-caption">一页看完它记住的偏好、经历与近期对话；改动只落在本机。</span>
      </div>

      <div className="mt-3 flex flex-wrap items-center gap-2">
        <label className="ui-caption flex items-center gap-1.5">
          工作区
          <select
            aria-label="按工作区筛选"
            value={workspace}
            onChange={(e) => setWorkspace(e.target.value)}
            className={`rounded-md border border-line bg-surface px-2 py-1 text-ui-sm ${FOCUS_RING}`}
          >
            <option value="">全部</option>
            {workspaces.map((id) => (
              <option key={id} value={id}>
                {workspaceLabel(id)}
              </option>
            ))}
          </select>
        </label>
        <label className="ui-caption flex flex-1 items-center gap-1.5">
          搜索
          <input
            aria-label="搜索记忆"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="关键词（偏好 / 经历 / 近期对话）"
            className={`min-w-[8rem] flex-1 rounded-md border border-line bg-surface px-2 py-1 text-ui-sm ${FOCUS_RING}`}
          />
        </label>
        <Button size="sm" variant="ghost" onClick={() => setAdding((v) => !v)}>
          {adding ? "取消" : "新增偏好"}
        </Button>
        <Button size="sm" variant="danger" onClick={bulkDelete} disabled={selected.length === 0}>
          删除所选（{selected.length}）
        </Button>
      </div>

      {error ? (
        <p role="alert" className="mt-2 rounded-md bg-danger-soft px-2 py-1 text-ui-sm text-danger">
          {error}
        </p>
      ) : null}

      {adding ? (
        <div className="mt-3 space-y-2 rounded-lg border border-line p-2.5" aria-label="新增偏好">
          <input
            aria-label="新记忆主题"
            value={newKey}
            onChange={(e) => setNewKey(e.target.value)}
            placeholder="主题（如：偏好-语言）"
            className={`w-full rounded-md border border-line bg-surface px-2 py-1 text-ui-sm ${FOCUS_RING}`}
          />
          <input
            aria-label="新记忆内容"
            value={newValue}
            onChange={(e) => setNewValue(e.target.value)}
            placeholder="要记住的内容"
            className={`w-full rounded-md border border-line bg-surface px-2 py-1 text-ui-sm ${FOCUS_RING}`}
          />
          <Button size="sm" onClick={addSemantic}>
            保存
          </Button>
        </div>
      ) : null}

      {/* 全选 + 列表 */}
      <div className="mt-3 flex items-center gap-2 ui-caption">
        <input
          type="checkbox"
          aria-label="全选当前记忆"
          checked={allChecked}
          onChange={toggleAll}
          disabled={visibleKeys.length === 0}
          className={`ui-check ${FOCUS_RING}`}
        />
        <span>共 {rows.length} 条记忆</span>
      </div>

      {rows.length === 0 ? (
        <p className="mt-3 text-ui-sm text-muted">没有匹配的记忆。</p>
      ) : (
        <ul aria-label="记忆条目" className="mt-2 list-none space-y-1.5 p-0">
          {rows.map((t) => {
            const row = t.row;
            const sem = t.kind === "semantic" ? (row as SemanticEntry) : null;
            const display = displayOf(row);
            const editingThis = editing === t.key;
            return (
              <li
                key={t.key}
                data-memory-id={row.id}
                className="rounded-lg border border-line-soft px-2.5 py-2 text-ui-sm"
              >
                <div className="flex items-start gap-2">
                  <input
                    type="checkbox"
                    aria-label={`选择 ${display.slice(0, 20)}`}
                    checked={selected.includes(t.key)}
                    onChange={() => toggleOne(t.key)}
                    className={`ui-check mt-0.5 ${FOCUS_RING}`}
                  />
                  <div className="min-w-0 flex-1">
                    {editingThis ? (
                      <div className="flex items-center gap-2">
                        <input
                          aria-label="编辑记忆内容"
                          value={editValue}
                          onChange={(e) => setEditValue(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") commitEdit(t);
                            if (e.key === "Escape") setEditing(null);
                          }}
                          className={`min-w-0 flex-1 rounded-md border border-line bg-surface px-2 py-1 text-ui-sm ${FOCUS_RING}`}
                        />
                        <Button size="sm" onClick={() => commitEdit(t)}>
                          保存
                        </Button>
                        <Button size="sm" variant="ghost" onClick={() => setEditing(null)}>
                          取消
                        </Button>
                      </div>
                    ) : (
                      <p className="break-words text-ink" title={display}>
                        {display}
                      </p>
                    )}
                    <p className="mt-0.5 ui-caption text-muted">
                      {CATEGORY_LABELS[t.kind]} · {workspaceLabel(row.agentId)} · {formatTime(rowTime(row))}
                      {sem?.pinned ? " · 置顶" : ""}
                      {t.kind === "working" ? " · 2 小时后过期" : ""}
                    </p>
                  </div>
                  <div className="flex shrink-0 flex-wrap items-center gap-1">
                    {t.kind !== "working" ? (
                      <Button size="sm" variant="ghost" onClick={() => startEdit(t)}>
                        编辑
                      </Button>
                    ) : null}
                    {sem ? (
                      <Button size="sm" variant="ghost" onClick={() => togglePin(t)}>
                        {sem.pinned ? "取消置顶" : "置顶"}
                      </Button>
                    ) : null}
                    <Button
                      size="sm"
                      variant="danger"
                      aria-label={`遗忘此条 ${display.slice(0, 10)}`}
                      onClick={() => forgetOne(t)}
                    >
                      遗忘此条
                    </Button>
                  </div>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
