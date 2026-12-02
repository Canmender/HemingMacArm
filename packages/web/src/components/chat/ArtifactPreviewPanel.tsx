import { useEffect, useMemo, useRef, useState } from "react";
import { FOCUS_RING } from "../../lib/a11y/focus.js";
import { CopyIcon, DownloadIcon } from "../icons.js";
import { Button } from "../ui/Button.js";
import { EmptyState } from "../ui/EmptyState.js";
import { TabIndicator, useTabIndicator } from "../ui/TabIndicator.js";

/**
 * REQ-020：助手回复里「可预览产物」的自动识别与右侧沙箱预览。
 *
 * 这个文件同时放「纯函数」和「面板组件」，不是为了省一个文件，而是让
 * MarkdownMessage（只需要 detect/request 两个纯函数）和 ChatPage（需要整块面板）
 * 共用**同一套识别规则与同一个 artifact id 算法**——否则「在右侧预览」点开的
 * 那个片段，和 ChatPage 自动收集到的那一份会是两条不同的数据，选中态立刻错位。
 * 依赖方向是单向的：本文件绝不 import MarkdownMessage / ChatPage。
 */

export type ArtifactKind = "html" | "svg" | "mermaid" | "jsx" | "tsx" | "csv" | "markdown";

export interface Artifact {
  /** 由 kind + 代码正文稳定派生：消息列表里的按钮和这里的列表项靠它对上。 */
  id: string;
  kind: ArtifactKind;
  /** 语言标签的展示名（HTML / SVG / Mermaid …）。 */
  label: string;
  /** 围栏里的原始代码（去掉末尾换行，与 MarkdownMessage 传给代码块的内容一致）。 */
  code: string;
}

/** MarkdownMessage → ChatPage 的跨组件事件名（MessageRow 不在本次可改文件里，不能逐层透传 props）。 */
export const ARTIFACT_PREVIEW_EVENT = "heming:artifact-preview";

/** 围栏语言 → 产物类型。没列出的语言不提供「在右侧预览」入口。 */
const LANG_KINDS: Record<string, ArtifactKind> = {
  html: "html",
  htm: "html",
  svg: "svg",
  mermaid: "mermaid",
  mmd: "mermaid",
  jsx: "jsx",
  tsx: "tsx",
  csv: "csv",
  md: "markdown",
  markdown: "markdown",
};

const KIND_LABELS: Record<ArtifactKind, string> = {
  html: "HTML",
  svg: "SVG",
  mermaid: "Mermaid",
  jsx: "JSX",
  tsx: "TSX",
  csv: "CSV",
  markdown: "Markdown",
};

/** 语言标签（可能带大小写/别名）→ 产物类型。 */
export function artifactKindOf(lang: string): ArtifactKind | null {
  return LANG_KINDS[lang.trim().toLowerCase()] ?? null;
}

/** 稳定 id：同一段代码在消息气泡和产物栏里必须得到同一个值。 */
function hashString(value: string): string {
  let hash = 2166136261;
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

/** 构造产物（导出给 MarkdownMessage 用，保证与 detectArtifacts 完全同一套 id/label）。 */
export function makeArtifact(kind: ArtifactKind, lang: string, code: string): Artifact {
  return {
    id: `${kind}-${hashString(`${kind}\u0000${code}`)}`,
    kind,
    label: KIND_LABELS[kind] || lang.toUpperCase(),
    code,
  };
}

/** 从一段 assistant 正文里找出所有可预览的围栏代码块。 */
export function detectArtifacts(text: string, _sourceId = ""): Artifact[] {
  if (!text) return [];
  const found: Artifact[] = [];
  const seen = new Set<string>();
  const fence = /```([^\n`]*)\n([\s\S]*?)```/g;
  let match: RegExpExecArray | null;
  while ((match = fence.exec(text)) !== null) {
    const lang = (match[1] ?? "").trim().split(/\s+/)[0] ?? "";
    const kind = artifactKindOf(lang);
    if (!kind) continue;
    const code = (match[2] ?? "").replace(/\n$/, "");
    if (!code.trim()) continue;
    const artifact = makeArtifact(kind, lang, code);
    if (seen.has(artifact.id)) continue;
    seen.add(artifact.id);
    found.push(artifact);
  }
  return found;
}

/** 代码块上的「在右侧预览」：发事件，由 ChatPage 打开右栏（MessageRow 不需要改）。 */
export function requestArtifactPreview(artifact: Artifact): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent<Artifact>(ARTIFACT_PREVIEW_EVENT, { detail: artifact }));
}

/** 所有拼进 srcDoc 的用户内容都必须先转义。 */
export function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

/** srcDoc 的统一样式与防御性 CSP；颜色一律不写死，交给预览文档自己的默认色。 */
const SANDBOX_HEAD = `<!doctype html><html lang="zh"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; media-src data: blob:; connect-src 'none'; form-action 'none'; base-uri 'none'"><style>html,body{margin:0;padding:12px;font:14px/1.6 system-ui,sans-serif;overflow-wrap:anywhere}table{border-collapse:collapse;width:100%}th,td{border:1px solid;padding:6px 8px;text-align:left}svg{max-width:100%;height:auto}pre{margin:0;white-space:pre-wrap}</style></head><body>`;
const SANDBOX_TAIL = `</body></html>`;

interface PreviewDoc {
  html: string;
  /** 只有会执行脚本的产物才拿 allow-scripts；静态图表连脚本权限都不给。 */
  runsScripts: boolean;
  /** 无法在当前环境渲染时的说明（面板退回源码视图）。 */
  note?: string;
}

/**
 * 把 JSX/TSX 保守地降级成 HTML。
 *
 * 仓库里没有浏览器端 JSX 编译器，而且「不新增 npm 依赖」是硬约束：带 import /
 * 组件函数 / 箭头函数的原型无法在这里求值。能安全降级的只有「单根 HTML 式 JSX」
 * （className / htmlFor / 简单插值），其余一律返回 null 由面板显示源码 + 说明。
 */
function jsxToHtml(code: string): string | null {
  if (/^\s*(?:import|export)\b/m.test(code)) return null;
  if (/\b(?:function|class|interface|type)\s+[A-Za-z_$]/.test(code)) return null;
  if (code.includes("=>")) return null;
  const html = code
    .replace(/\{\/\*[\s\S]*?\*\/\}/g, "")
    .replace(/\bclassName=/g, "class=")
    .replace(/\bhtmlFor=/g, "for=")
    .replace(/\s+on[A-Z]\w*=\{[^}]*\}/g, "")
    .replace(/\{\s*(['"`])([\s\S]*?)\1\s*\}/g, "$2")
    .replace(/\{[A-Za-z_$][\w$.]*\}/g, "")
    .replace(/:\s*(?:string|number|boolean|any|unknown)\b/g, "")
    .replace(/\s*\/>/g, ">")
    .trim();
  return /<[A-Za-z]/.test(html) ? html : null;
}

/** 极简 Mermaid 流程图（graph/flowchart TD|LR）→ 静态 SVG。不支持的图返回 null。 */
function mermaidToSvg(code: string): string | null {
  const first = (code.split("\n")[0] ?? "").trim();
  const head = /^(?:graph|flowchart)\s+(TD|TB|LR|RL|BT)$/i.exec(first);
  if (!head) return null;
  const horizontal = /^(LR|RL)$/i.test(head[1]);
  const labels = new Map<string, string>();
  const edges: Array<{ from: string; to: string; label: string }> = [];
  const touch = (id: string, label?: string) => {
    if (!labels.has(id)) labels.set(id, label?.trim() || id);
  };
  for (const raw of code.split("\n").slice(1)) {
    const line = raw
      .trim()
      .replace(/-->\|([^|]*)\|/g, "-- $1 -->")
      .replace(/-->/g, "-- -->");
    if (!line || line.startsWith("%%")) continue;
    const m = /^([A-Za-z0-9_-]+)(?:\[([^\]]*)\])?\s*--\s*(.*?)\s*-->\s*([A-Za-z0-9_-]+)(?:\[([^\]]*)\])?$/.exec(line);
    if (!m) continue;
    const [, from, fromLabel, edgeLabel, to, toLabel] = m;
    touch(from, fromLabel);
    touch(to, toLabel);
    edges.push({ from, to, label: (edgeLabel ?? "").trim() });
  }
  const ids = [...labels.keys()];
  if (ids.length === 0) return null;
  const NODE_W = 128;
  const NODE_H = 44;
  const GAP = 56;
  const PAD = 24;
  const cols = horizontal ? ids.length : 1;
  const rows = horizontal ? 1 : ids.length;
  const width = PAD * 2 + cols * NODE_W + (cols - 1) * GAP;
  const height = PAD * 2 + rows * NODE_H + (rows - 1) * GAP;
  const pos = (id: string) => {
    const i = ids.indexOf(id);
    return { x: PAD + (i % cols) * (NODE_W + GAP), y: PAD + Math.floor(i / cols) * (NODE_H + GAP) };
  };
  const lines = edges
    .map((edge) => {
      const a = pos(edge.from);
      const b = pos(edge.to);
      const x1 = a.x + NODE_W / 2;
      const y1 = a.y + NODE_H / 2;
      const x2 = b.x + NODE_W / 2;
      const y2 = b.y + NODE_H / 2;
      const mid = `<text x="${(x1 + x2) / 2}" y="${(y1 + y2) / 2 - 6}" text-anchor="middle" font-size="12" fill="currentColor">${escapeHtml(edge.label)}</text>`;
      return `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="currentColor" stroke-width="1.5" marker-end="url(#artifact-arrow)"/>${edge.label ? mid : ""}`;
    })
    .join("");
  const boxes = ids
    .map((id) => {
      const { x, y } = pos(id);
      return `<g><rect x="${x}" y="${y}" width="${NODE_W}" height="${NODE_H}" rx="8" fill="none" stroke="currentColor"/><text x="${x + NODE_W / 2}" y="${y + NODE_H / 2 + 4}" text-anchor="middle" font-size="13" fill="currentColor">${escapeHtml(labels.get(id) ?? id)}</text></g>`;
    })
    .join("");
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" style="max-width:100%;height:auto" role="img" aria-label="Mermaid 流程图"><defs><marker id="artifact-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M 0 0 L 10 5 L 0 10 z" fill="currentColor"/></marker></defs>${lines}${boxes}</svg>`;
}

/** CSV 的引号字段与 Markdown 管道表都转成同一份 HTML 表格数据。 */
function parseCsv(code: string): string[][] {
  const rows: string[][] = [];
  for (const line of code.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const cells: string[] = [];
    let cell = "";
    let quoted = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (ch === '"') {
        if (quoted && line[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          quoted = !quoted;
        }
      } else if (ch === "," && !quoted) {
        cells.push(cell.trim());
        cell = "";
      } else {
        cell += ch;
      }
    }
    cells.push(cell.trim());
    rows.push(cells);
  }
  return rows;
}

function parseMarkdownTable(code: string): string[][] {
  return code
    .split(/\r?\n/)
    .filter((line) => line.includes("|"))
    .map((line) => line.trim().replace(/^\||\|$/g, "").split("|").map((cell) => cell.trim()))
    .filter((cells) => !cells.every((cell) => /^:?-{2,}:?$/.test(cell)));
}

function rowsToHtml(rows: string[][]): string {
  if (rows.length === 0) return "<p>没有可预览的表格内容。</p>";
  const head = rows[0]
    .map((cell) => `<th>${escapeHtml(cell)}</th>`)
    .join("");
  const body = rows
    .slice(1)
    .map((row) => `<tr>${row.map((cell) => `<td>${escapeHtml(cell)}</td>`).join("")}</tr>`)
    .join("");
  return `<table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>`;
}

/** 生成 iframe 文档；静态图表用 sandbox="" 连脚本权限都不给。 */
export function buildArtifactDoc(artifact: Artifact): PreviewDoc | null {
  switch (artifact.kind) {
    case "html":
      return { html: `${SANDBOX_HEAD}${artifact.code}${SANDBOX_TAIL}`, runsScripts: true };
    case "svg":
      return { html: `${SANDBOX_HEAD}${artifact.code}${SANDBOX_TAIL}`, runsScripts: true };
    case "jsx":
    case "tsx": {
      const html = jsxToHtml(artifact.code);
      if (html === null) {
        return {
          html: "",
          runsScripts: false,
          note: "这个原型用了模块导入或组件函数，当前环境没有浏览器端 JSX 编译器；已切到源码视图，可复制或下载单文件。",
        };
      }
      return { html: `${SANDBOX_HEAD}${html}${SANDBOX_TAIL}`, runsScripts: true };
    }
    case "mermaid": {
      const svg = mermaidToSvg(artifact.code);
      if (svg === null) {
        return {
          html: "",
          runsScripts: false,
          note: "暂不支持这类 Mermaid 图（仅支持 graph/flowchart）；已显示源码。",
        };
      }
      return { html: `${SANDBOX_HEAD}${svg}${SANDBOX_TAIL}`, runsScripts: false };
    }
    case "csv":
      return {
        html: `${SANDBOX_HEAD}${rowsToHtml(parseCsv(artifact.code))}${SANDBOX_TAIL}`,
        runsScripts: false,
      };
    case "markdown":
      return {
        html: `${SANDBOX_HEAD}${rowsToHtml(parseMarkdownTable(artifact.code))}${SANDBOX_TAIL}`,
        runsScripts: false,
      };
  }
}

/** 单文件下载：代码本身就是完整文件，不掺任何宿主模板。 */
function downloadArtifact(artifact: Artifact): void {
  const ext =
    artifact.kind === "markdown" ? "md" : artifact.kind === "mermaid" ? "mmd" : artifact.kind;
  const blob = new Blob([artifact.code], { type: "text/plain;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `heming-artifact-${artifact.id.slice(0, 24)}.${ext}`;
  link.click();
  URL.revokeObjectURL(url);
}

/**
 * 产物预览面板本体。**只画内容**：右侧那一列由 ProgressPanel 的 host 统一提供
 * （宽度、拖拽手柄、页签、关闭按钮都只有一份），绝不再开第二列挤会话区。
 */
export function ArtifactPreviewPanel({
  artifacts,
  activeId,
  onSelect,
}: {
  artifacts: Artifact[];
  activeId?: string | null;
  onSelect?: (id: string) => void;
}) {
  const [mode, setMode] = useState<"preview" | "source">("preview");
  // UPG-CHAT-MOTION-012：分段控件里的药丸滑块跟着选中项滑过去。
  const { listRef, style: indicatorStyle } = useTabIndicator(mode);
  const [copied, setCopied] = useState(false);
  const copyTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const active = artifacts.find((item) => item.id === activeId) ?? artifacts[0] ?? null;
  const doc = useMemo(() => (active ? buildArtifactDoc(active) : null), [active]);

  // 切换产物回到预览态：否则上一份的「源码」模式会莫名跟着新产物。
  useEffect(() => {
    setMode("preview");
  }, [active?.id]);
  useEffect(
    () => () => {
      if (copyTimer.current) clearTimeout(copyTimer.current);
    },
    [],
  );

  const copy = async () => {
    if (!active) return;
    try {
      await navigator.clipboard.writeText(active.code);
    } catch {
      const area = document.createElement("textarea");
      area.value = active.code;
      area.style.position = "fixed";
      area.style.opacity = "0";
      document.body.appendChild(area);
      area.select();
      try {
        if (!document.execCommand("copy")) return;
      } catch {
        return;
      } finally {
        document.body.removeChild(area);
      }
    }
    setCopied(true);
    if (copyTimer.current) clearTimeout(copyTimer.current);
    copyTimer.current = setTimeout(() => setCopied(false), 1600);
  };

  if (artifacts.length === 0 || !active) {
    return (
      <div className="min-h-0 flex-1 overflow-y-auto">
        <EmptyState
          compact
          title="还没有可预览的产物"
          desc="助手回复里的 html / svg / mermaid / jsx / tsx / csv / markdown 代码块会自动收集到这里。"
          className="p-3"
        />
      </div>
    );
  }

  const canShowDoc = doc !== null && doc.html.length > 0;

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="artifact-preview-panel">
      <div className="shrink-0 border-b border-line-soft p-2">
        <h3 className="ui-micro mb-1.5">可预览产物 · {artifacts.length}</h3>
        <div className="flex flex-col gap-1">
          {artifacts.map((item, index) => (
            <button
              key={item.id}
              type="button"
              data-testid="artifact-item"
              aria-label={`预览${item.label}产物 ${index + 1}`}
              aria-current={item.id === active.id ? "true" : undefined}
              onClick={() => onSelect?.(item.id)}
              /* UPG-CHAT-SELECT-014：行高 40px、选态用 bg-subtle-3 + 2px 朱砂左锚点，
                 与未选中行的 hover（bg-subtle-2）拉开量级——此前两者同为 bg-subtle-2。 */
              className={`relative flex min-h-10 min-w-0 items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-ui-sm transition-colors duration-fast motion-reduce:transition-none ${FOCUS_RING} ${
                item.id === active.id
                  ? "bg-subtle-3 font-medium text-ink before:absolute before:inset-y-1.5 before:left-0 before:w-0.5 before:rounded-full before:bg-heming-accent"
                  : "text-muted hover:bg-subtle-2 hover:text-ink"
              }`}
            >
              <span className="ui-chip ui-chip--plain shrink-0">{item.label}</span>
              <span className="min-w-0 flex-1 truncate font-mono">{item.code.split("\n")[0]}</span>
            </button>
          ))}
        </div>
      </div>

      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-line-soft px-2 py-1.5">
        {/* UPG-CHAT-SELECT-010：预览/源码是二选一，走全站唯一的分段控件，
            不再自绘一套 border + rounded-sm 的小药丸（高度/内距都与其它切换器对不上）。
            UPG-CHAT-MOTION-012：选中项底下垫一块会滑动的药丸滑块（`m-tab-ind--pill`），
            切换时 240ms 平移过去，而不是原地换底色。 */}
        <span
          ref={listRef}
          role="tablist"
          aria-label="产物查看方式"
          data-indicator="pill"
          className="ui-segment-group relative shrink-0"
        >
          <TabIndicator style={indicatorStyle} variant="pill" />
          <button
            type="button"
            role="tab"
            aria-selected={mode === "preview"}
            onClick={() => setMode("preview")}
            className="ui-segment"
          >
            预览
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mode === "source"}
            onClick={() => setMode("source")}
            className="ui-segment"
          >
            源码
          </button>
        </span>
        <div className="flex items-center gap-1">
          {/* UPG-CHAT-BUTTON-015：工具栏动作补图标，和「看起来像纯文字」的
              无边框小按钮区分开；尺寸沿用 sm（视觉 32px、命中区 36px）。 */}
          <Button
            type="button"
            size="sm"
            variant="ghost"
            leadingIcon={<CopyIcon width={14} height={14} />}
            aria-label="复制产物源码"
            onClick={() => void copy()}
          >
            {copied ? "已复制" : "复制"}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            leadingIcon={<DownloadIcon width={14} height={14} />}
            aria-label="下载产物单文件"
            onClick={() => downloadArtifact(active)}
          >
            下载
          </Button>
        </div>
      </div>

      {mode === "preview" && !canShowDoc && doc?.note ? (
        <p data-testid="artifact-preview-note" className="shrink-0 border-b border-line-soft bg-subtle-2 px-2 py-1.5 text-ui-xs leading-4 text-muted">
          {doc.note}
        </p>
      ) : null}

      <div className="min-h-0 flex-1 overflow-hidden">
        {mode === "source" || !canShowDoc ? (
          <pre
            data-testid="artifact-source"
            className="h-full overflow-auto p-2 font-mono text-ui-sm leading-relaxed text-body"
          >
            <code>{active.code}</code>
          </pre>
        ) : (
          /*
           * 安全边界（REQ-020 硬约束）：
           * · 只有 sandbox="allow-scripts" —— 绝不叠加 allow-same-origin；
           * · iframe 因此拿到透明 origin：window.parent / 主域 localStorage / Electron IPC 都不可达；
           * · 静态图表连 allow-scripts 都不给（sandbox=""）；
           * · 帧内另带一份 CSP meta，禁掉外连与导航。
           */
          <iframe
            key={active.id}
            data-testid="artifact-preview-frame"
            title="产物预览"
            sandbox={doc?.runsScripts ? "allow-scripts" : ""}
            srcDoc={doc?.html}
            className="h-full w-full border-0 bg-surface"
          />
        )}
      </div>
    </div>
  );
}
