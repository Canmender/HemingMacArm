import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Dialog } from "./ui/Dialog.js";
import { Button } from "./ui/Button.js";
import { IconButton } from "./ui/IconButton.js";
import { Kbd } from "./ui/Kbd.js";
import { XIcon } from "./icons.js";
import { FOCUS_RING } from "../lib/a11y/focus.js";
import { MAX_FILE_REFS } from "../lib/fileEdit/fileRefs.js";
import type { FileRefCandidate } from "../lib/fileEdit/fileRefs.js";
import type { FileFsBridge } from "../lib/fileEdit/bridge.js";
import type { FileRoot } from "../lib/fileEdit/paths.js";
import { relFromRoot, toPosixPath } from "../lib/fileEdit/paths.js";

/**
 * REQ-021：输入框里的 `@` 轻量补全浮层。
 *
 * 键盘（↑↓ / Enter / Esc）由输入区统一处理，这里只负责渲染候选和响应点击——
 * 这样输入法组合期间不会有两个地方抢按键。`activeIndex` 由输入区传入，
 * 鼠标移入时用 `onHover` 同步高亮，避免键盘与鼠标两套选中状态。
 *
 * 只列候选、不读正文：内容仍在发送时由 `fileEdit/fileRefs.ts` 按预算读取。
 */
export function FileRefSuggestions({
  query,
  candidates,
  activeIndex,
  onPick,
  onClose,
  onHover,
}: {
  query: string;
  candidates: readonly FileRefCandidate[];
  activeIndex: number;
  onPick: (value: string) => void;
  onClose: () => void;
  onHover?: (index: number) => void;
}) {
  if (candidates.length === 0) return null;
  return (
    <div
      role="listbox"
      aria-label="文件与笔记补全"
      data-testid="file-ref-suggest"
      className="ui-overlay-shadow ui-enter-pop ui-drop-enter absolute bottom-full left-0 z-30 mb-2 w-[min(28rem,90vw)] overflow-hidden rounded-xl border border-line bg-panel p-1"
    >
      <div className="flex items-center justify-between gap-2 px-2 py-1 text-ui-sm text-muted">
        <span className="truncate">{query ? `匹配 @${query}` : "引用工作区文件或知识库笔记"}</span>
      </div>
      <ul role="presentation" className="max-h-60 overflow-y-auto">
        {candidates.map((item, index) => (
          <li key={item.value} role="option" aria-selected={index === activeIndex}>
            <button
              type="button"
              // mousedown 会把光标从 textarea 挪走，补一条 preventDefault 保住输入位置。
              onMouseDown={(event) => event.preventDefault()}
              onMouseEnter={() => onHover?.(index)}
              onClick={() => onPick(item.value)}
              className={`relative flex min-h-10 w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-ui-sm transition-colors duration-fast motion-reduce:transition-none ${
                index === activeIndex
                  ? "bg-subtle-3 text-ink before:absolute before:bottom-1.5 before:left-0 before:top-1.5 before:w-0.5 before:rounded-full before:bg-heming-accent"
                  : "text-body hover:bg-subtle-2"
              }`}
            >
              <span className={`ui-chip shrink-0 ${item.kind === "note" ? "ui-chip--note" : "ui-chip--plain"}`}>
                {item.kind === "note" ? "笔记" : "文件"}
              </span>
              <span className="truncate font-medium">{item.label}</span>
              <span className="ml-auto truncate text-ui-sm text-muted">{item.hint}</span>
            </button>
          </li>
        ))}
      </ul>
      {/* UPG-CHAT-SELECT-012：键位提示不该做成「看起来可点的一行」——它是元信息，
          收进底部键帽脚标；关掉补全仍给一颗明确的按钮，键盘用户按 Esc 也一样。 */}
      <div className="mt-1 flex items-center gap-1 border-t border-line-soft px-2 pb-0.5 pt-1.5 text-ui-sm text-muted">
        <Kbd>↑</Kbd>
        <Kbd>↓</Kbd>
        <span className="ml-0.5">选择</span>
        <Kbd className="ml-1.5">Enter</Kbd>
        <span className="ml-0.5">插入</span>
        <Kbd className="ml-1.5">Esc</Kbd>
        <span className="ml-0.5">关闭</span>
        <IconButton
          label="关闭补全"
          icon={<XIcon width={14} height={14} />}
          onClick={onClose}
          className="ml-auto h-7 w-7"
        />
      </div>
    </div>
  );
}

/**
 * 选工作区文件的完整对话框（REQ-021 后与输入框 `@` 补全并存）。
 *
 * 对话框适合「一次挑好几个、要看到完整相对路径」的场景；输入框 `@` 适合
 * 打字时顺手带一个。两者共用 `fileRefsRef` 与同一条注入通道，不重复读文件。
 *
 * 只列出、不读取：内容由发送时 `fileEdit/fileRefs.ts` 读，根内可读校验只做一次。
 * 最多 3 个（`MAX_FILE_REFS`）；没有桥（浏览器端）时直接说明不可用。
 */
export function FileRefPicker({
  bridge,
  roots,
  selected,
  onConfirm,
  onClose,
}: {
  bridge: FileFsBridge | null;
  roots: readonly FileRoot[];
  /** 已经引用的路径（绝对、正斜杠）。 */
  selected: readonly string[];
  onConfirm: (paths: string[]) => void;
  onClose: () => void;
}) {
  const [files, setFiles] = useState<string[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [picked, setPicked] = useState<string[]>(() => selected.map((p) => toPosixPath(p)));
  const mounted = useRef(true);
  // 请求序号：roots/bridge 变化会重新 glob，慢的旧请求不能覆盖已到位的新结果。
  const requestIdRef = useRef(0);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const load = useCallback(async () => {
    const id = ++requestIdRef.current;
    const current = () => mounted.current && id === requestIdRef.current;
    if (!bridge?.glob || roots.length === 0) {
      setFiles([]);
      setError(null);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const res = await bridge.glob({ roots: [...roots], pattern: "**/*" });
      if (!current()) return;
      if (res.ok) {
        // glob 回的是绝对路径；这里按第一个能匹配的根折成相对路径展示。
        setFiles(res.paths.map((abs) => toPosixPath(abs)));
      } else {
        setFiles([]);
        setError(res.error || "列目录失败，无法读取工作区文件。");
      }
    } catch {
      if (current()) {
        setFiles([]);
        setError("列目录失败，无法读取工作区文件。");
      }
    } finally {
      if (current()) setLoading(false);
    }
  }, [bridge, roots]);

  useEffect(() => {
    void load();
  }, [load]);

  const rows = useMemo(() => {
    const keyword = query.trim().toLowerCase();
    return files
      .map((abs) => {
        const root = roots.find((r) => relFromRoot(toPosixPath(r.path), abs) !== null);
        const rel = root ? (relFromRoot(toPosixPath(root.path), abs) ?? abs) : abs;
        return { abs, rel };
      })
      .filter((row) => (keyword ? row.rel.toLowerCase().includes(keyword) : true))
      .slice(0, 200);
  }, [files, query, roots]);

  const toggle = (abs: string) => {
    setPicked((prev) => {
      if (prev.includes(abs)) return prev.filter((p) => p !== abs);
      if (prev.length >= MAX_FILE_REFS) return prev; // 到上限就不再加，按钮上已说明
      return [...prev, abs];
    });
  };

  const full = picked.length >= MAX_FILE_REFS;

  return (
    <Dialog
      ariaLabel="引用工作区文件"
      title="引用工作区文件"
      description={`勾选后内容会随这一轮一起交给智能体（最多 ${MAX_FILE_REFS} 个，不上传）。`}
      size="md"
      onClose={onClose}
      bodyClassName="p-0"
      footer={
        <>
          <span className="mr-auto text-ui-sm text-muted">
            已选 {picked.length} / {MAX_FILE_REFS}
          </span>
          <Button variant="ghost" size="sm" onClick={onClose}>
            取消
          </Button>
          <Button size="sm" disabled={picked.length === 0} onClick={() => onConfirm(picked)}>
            确定引用
          </Button>
        </>
      }
    >
      <div className="border-b border-line-soft px-4 py-2">
        <input
          type="search"
          aria-label="搜索工作区文件"
          placeholder="搜索文件名…"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          className="ui-input h-10 w-full text-ui-sm"
        />
      </div>
      {error ? (
        <p role="alert" className="px-4 py-3 text-ui-sm text-danger">
          {error}
        </p>
      ) : null}
      {!error && !loading && rows.length === 0 ? (
        <p className="px-4 py-3 text-ui-sm text-muted">
          {files.length === 0 ? "这个工作区里没有可引用的文件。" : "没有匹配的文件。"}
        </p>
      ) : null}
      {loading ? <p className="px-4 py-3 text-ui-sm text-muted">正在读取文件列表…</p> : null}
      {rows.length > 0 ? (
        <ul role="list" aria-label="工作区文件" className="divide-y divide-line-soft">
          {rows.map((row) => {
            const checked = picked.includes(row.abs);
            const disabled = !checked && full;
            return (
              <li key={row.abs}>
                <label
                  className={`flex cursor-pointer items-center gap-2 px-4 py-1.5 text-ui-sm ${
                    disabled ? "cursor-not-allowed text-muted" : "text-ink hover:bg-subtle-2"
                  }`}
                  title={row.rel}
                >
                  <input
                    type="checkbox"
                    checked={checked}
                    disabled={disabled}
                    onChange={() => toggle(row.abs)}
                    className={`ui-check ${FOCUS_RING}`}
                  />
                  <span className="truncate">{row.rel}</span>
                </label>
              </li>
            );
          })}
        </ul>
      ) : null}
    </Dialog>
  );
}
