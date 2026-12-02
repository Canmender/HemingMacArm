import { memo, useEffect, useMemo, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import rehypeKatex from "rehype-katex";
import { currentHighlightTheme, highlightCode, type HighlightTheme } from "../lib/markdown/highlight.js";
import { splitMarkdownBlocksFrom, type MarkdownBlocksMemo } from "../lib/markdown/blocks.js";
import { CheckIcon } from "./icons.js";
import { ImageLightbox } from "./chat/ImageLightbox.js";
// REQ-020：可预览语言的判定与产物 id 必须与右侧产物栏共用同一套规则。
// ArtifactPreviewPanel 不反向依赖本文件，依赖方向单向，不会形成循环。
import {
  artifactKindOf,
  makeArtifact,
  requestArtifactPreview,
} from "./chat/ArtifactPreviewPanel.js";

/**
 * 消息正文的 markdown 渲染。
 *
 * ## 为什么现在才做
 *
 * 在此之前正文是 `whitespace-pre-wrap` 的纯文本——保留了换行，但**代码块、
 * 表格、列表、引用全都是裸文本**。这在只看聊天时勉强够用，一旦模型输出代码
 * 或对比表，观感立刻掉档。竞品（Cherry Studio / LobeHub / Chatbox）都渲染 markdown。
 *
 * ## 流式与高亮的取舍
 *
 * shiki 是异步的（要加载语法定义）。如果每个流式分片都触发一次高亮，
 * 高频 setState + 重复解析会让长回答明显卡顿，而且中间态没有任何意义。
 *
 * 所以：**流式中只渲染纯文本代码块，结束后再做高亮**。
 * 代价是回答结束的瞬间代码块会"闪"一下变色，收益是流式期间始终顺滑。
 * 这个取舍与 Cherry Studio 的做法一致。
 */

/** 代码块：语言标签 + 复制按钮 + 高亮。 */
function CodeBlock({
  code,
  lang,
  streaming,
}: {
  code: string;
  lang: string;
  streaming: boolean;
}) {
  const [html, setHtml] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const copyTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // REQ-002：<html data-theme> 翻转时重新高亮，否则浅色 HTML 会留在暗色代码块上。
  // 主题只从 highlight.ts 的 helper 读取，DOM 读取逻辑不在此处复制。
  const [theme, setTheme] = useState<HighlightTheme>(() => currentHighlightTheme());

  useEffect(() => {
    // SSR / jsdom 等环境可能没有 MutationObserver 或 document，直接跳过订阅
    if (typeof document === "undefined" || typeof MutationObserver === "undefined") return;
    const observer = new MutationObserver(() => setTheme(currentHighlightTheme()));
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme"],
    });
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    // 流式中不高等亮：内容还在变，高亮结果立刻过期
    if (streaming) {
      setHtml(null);
      return;
    }
    let alive = true;
    // ★ 必须带 catch：高亮会加载语法包，可能失败（网络、语法文件缺失、内存不足）。
    //   没有 catch 时拒绝会变成 **unhandled rejection**——
    //   在 Electron 渲染进程里这是未捕获错误，会干扰全局错误处理。
    //   失败时的正确行为是**降级成纯文本**（html 保持 null，组件会走无高亮分支）。
    void highlightCode(code, lang, theme)
      .then((result) => {
        // 组件已卸载或内容已变——丢弃这次结果，避免把旧高亮盖到新内容上
        if (alive) setHtml(result);
      })
      .catch((err: unknown) => {
        // 降级不报错：语法高亮是锦上添花，代码块本身仍要能读
        console.warn("代码高亮失败，降级为纯文本", err);
      });
    return () => {
      alive = false;
    };
  }, [code, lang, streaming, theme]);

  // 卸载时清掉计时器，避免对已卸载组件 setState
  useEffect(() => () => {
    if (copyTimer.current) clearTimeout(copyTimer.current);
  }, []);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(code);
    } catch {
      // 剪贴板权限缺失（或非安全上下文）时的退路：临时 textarea + execCommand
      const area = document.createElement("textarea");
      area.value = code;
      area.style.position = "fixed";
      area.style.opacity = "0";
      document.body.appendChild(area);
      area.select();
      try {
        // execCommand 失败时返回 false 而不一定抛错，不能当成成功
        if (!document.execCommand("copy")) return;
      } catch {
        return; // 两条路都失败就不装作成功
      } finally {
        document.body.removeChild(area);
      }
    }
    setCopied(true);
    if (copyTimer.current) clearTimeout(copyTimer.current);
    copyTimer.current = setTimeout(() => setCopied(false), 1600);
  };

  const label = lang?.trim() || "text";
  // REQ-020：只有识别得出的语言才给「在右侧预览」入口；流式中代码块还在变，先不开放。
  const artifactKind = streaming ? null : artifactKindOf(lang);

  // UPG-CHAT-MOTION-014：两个按钮都给固定高度与最小宽度，文案从「复制」换成「已复制」
  // （或检测到语言后多出「在右侧预览」）时不会把标题栏挤得跳一下。
  /* UPG-CHAT-BUTTON-008：代码块右上角的预览/复制也是可点控件，
     从前 24px 高、无命中区外扩；现在 28px 视觉 + .ui-hit（≥32px 命中）+ 13px/500。 */
  const barButton =
    "ui-hit inline-flex h-7 min-w-[3.25rem] items-center justify-center gap-1 rounded-md px-2 text-ui-sm font-medium text-muted transition-colors duration-fast hover:bg-subtle-3 hover:text-body motion-reduce:transition-none";

  return (
    <div className="my-1.5 overflow-hidden rounded-xl border border-line bg-subtle-2">
      <div className="flex items-center justify-between gap-2 border-b border-line-soft px-2.5 py-1.5">
        <span className="min-w-0 truncate text-ui-sm font-medium text-muted">{label}</span>
        <div className="flex shrink-0 items-center gap-1">
          {artifactKind ? (
            <button
              type="button"
              aria-label="在右侧预览"
              title="在右侧预览"
              onClick={() =>
                requestArtifactPreview(makeArtifact(artifactKind, lang, code))
              }
              className={barButton}
            >
              在右侧预览
            </button>
          ) : null}
          <button
            type="button"
            aria-label="复制代码"
            onClick={() => void copy()}
            className={barButton}
          >
            {copied ? (
              <>
                <CheckIcon width={12} height={12} aria-hidden="true" />
                已复制
              </>
            ) : (
              "复制"
            )}
          </button>
        </div>
      </div>
      {html ? (
        // shiki 输出的 HTML 由本库生成（代码内容已转义），不含用户可注入的标签。
        // 字体度量与内边距必须和下面那条纯文本 <pre> 完全一致，否则高亮落地的一瞬间
        // 代码块会「长高一点」——这正是 MOTION-014 说的换色闪烁 / CLS。
        <div
          className="ui-code-fade overflow-x-auto p-3 font-mono text-ui-sm leading-relaxed [&_code]:!text-ui-sm [&_pre]:!m-0 [&_pre]:!bg-transparent [&_pre]:!p-0 [&_pre]:font-mono [&_pre]:text-ui-sm [&_pre]:leading-relaxed"
          dangerouslySetInnerHTML={{ __html: html }}
        />
      ) : (
        <pre className="overflow-x-auto p-3 font-mono text-ui-sm leading-relaxed text-body">
          <code>{code}</code>
        </pre>
      )}
    </div>
  );
}

/** 内联代码：浅底等宽，与正文区分但不喧宾夺主。 */
function InlineCode({ children }: { children?: React.ReactNode }) {
  return (
    <code className="rounded-sm bg-subtle-3 px-1 py-[1px] font-mono text-[0.92em] text-ink">
      {children}
    </code>
  );
}

/**
 * markdown 图片（A6）：气泡里保持受约束尺寸，点击打开灯箱看原图。
 *
 * UPG-CHAT-DESIGN-009：灯箱本体已抽到 `chat/ImageLightbox`（与附件缩略图共用一套
 * `--scrim` 遮罩 + 44×44 关闭键 + 脚注），这里只负责「缩略图按钮 + 打开状态」。
 */
function MarkdownImage({ src, alt }: { src?: string; alt: string }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button
        type="button"
        aria-label={`查看图片 ${alt || "图片"}`}
        className="ui-thumb my-1 block max-w-full cursor-zoom-in rounded-lg"
        onClick={() => setOpen(true)}
      >
        <img src={src} alt={alt} className="max-w-full rounded-lg" />
      </button>
      {open && src ? (
        <ImageLightbox
          src={src}
          alt={alt}
          dialogLabel="查看大图"
          caption={alt || undefined}
          imageTestId="markdown-lightbox-image"
          onClose={() => setOpen(false)}
        />
      ) : null}
    </>
  );
}

/**
 * 一段已经冻住的 markdown。
 *
 * 用 `memo` 挡住的不是普通重渲染，而是 `react-markdown` 的**整段重解析**：
 * 流式时正文每帧都在变，没有这层时每一帧都要把已经写完的几千字重新解析一遍；
 * 有了它，冻结前缀的 `text` 不变 → props 不变 → 直接返回上次的元素。
 */
const MarkdownChunk = memo(function MarkdownChunk({
  text,
  streaming,
  components,
}: {
  text: string;
  streaming: boolean;
  components: Record<string, unknown>;
}) {
  return (
    <ReactMarkdown
      remarkPlugins={[remarkGfm, remarkMath]}
      rehypePlugins={[rehypeKatex]}
      // react-markdown 的 components 类型较宽，这里由上面统一构造
      components={components as never}
    >
      {text}
    </ReactMarkdown>
  );
});

/**
 * 正文渲染器。
 *
 * `streaming` 只影响代码块是否高亮与流式光标（UPG-CHAT-MOTION-008：光标是
 * `.is-streaming` + 末块伪元素，不再把「▌」拼进 source）；其余结构（列表、表格）随时可渲染——
 * markdown 对不完整输入本身是容错的。
 *
 * 流式时按 `splitMarkdownBlocks` 切成「冻结前缀 + 尾部」：前缀只解析一次，
 * 每帧只重解析末尾两块（DSH 的 `UNSTABLE_TAIL_BLOCKS` 口径）。切分只发生在
 * 不会拆散列表/表格/缩进续行的空行处，切错了最多是多解析一点，不会把一张
 * 列表拆成两张。收口后仍整段解析一次——那时只发生一次，没必要冒切分的风险。
 */
export const MarkdownMessage = memo(function MarkdownMessage({
  text,
  streaming = false,
}: {
  text: string;
  streaming?: boolean;
}) {
  const components = useMemo(
    () => ({
      // 代码：区分行内与块级。react-markdown 用 className 上的 language-xxx 标语言
      code: ({ className, children, ...props }: any) => {
        const raw = String(children ?? "");
        // 语言名按「非空白字符」整段抓取，不用 [\w+#-]：
        // 那个字符集不认中文，用户写 ` ```不存在的语言 ` 时会匹配失败，
        // 结果语言标签变成 "text"、高亮也被跳过——而这两个行为本不该由
        // 「语言名是否 ASCII」决定。
        const match = /language-([^\s]+)/.exec(className ?? "");
        // 有 language- 前缀，或内容里含换行 → 按块级处理
        const isBlock = Boolean(match) || raw.includes("\n");
        if (!isBlock) return <InlineCode>{children}</InlineCode>;
        return (
          <CodeBlock
            code={raw.replace(/\n$/, "")}
            lang={match?.[1] ?? ""}
            streaming={streaming}
          />
        );
      },
      // 块级代码的外层 <pre> 由 CodeBlock 自己画容器，这里透传避免双层边框
      pre: ({ children }: any) => <>{children}</>,
      a: ({ href, children }: any) => (
        <a
          href={href}
          target="_blank"
          rel="noreferrer noopener"
          className="text-info underline underline-offset-2 hover:text-info"
        >
          {children}
        </a>
      ),
      p: ({ children }: any) => <p className="my-1 first:mt-0 last:mb-0">{children}</p>,
      ul: ({ children }: any) => <ul className="my-1 list-disc pl-5">{children}</ul>,
      ol: ({ children }: any) => <ol className="my-1 list-decimal pl-5">{children}</ol>,
      li: ({ children }: any) => <li className="my-0.5">{children}</li>,
      // UPG-CHAT-DESIGN-015：标题档位此前是「h1 18 > h2 15 > h3 14 < 正文 16」——越往下
      // 越小，h3 甚至比正文还小，层级读起来是反的。现在 22 / 18 / 16，全部 500 字重，
      // 由字号而不是字重承担层级（基准 §2.4）。
      h1: ({ children }: any) => (
        <h1 className="mb-1.5 mt-3 text-ui-h1 font-medium leading-tight">{children}</h1>
      ),
      h2: ({ children }: any) => (
        <h2 className="mb-1 mt-2.5 text-ui-block font-medium leading-snug">{children}</h2>
      ),
      h3: ({ children }: any) => (
        <h3 className="mb-1 mt-2 text-ui-body font-medium leading-snug">{children}</h3>
      ),
      blockquote: ({ children }: any) => (
        <blockquote className="my-1.5 border-l-2 border-line pl-2.5 text-muted">
          {children}
        </blockquote>
      ),
      hr: () => <hr className="my-2 border-line-soft" />,
      // 表格（UPG-CHAT-DESIGN-015）：此前 th/td 都带 `border`，四边全格线——在窄气泡里
      // 像一张 Excel 截图。现在只保留横向发丝线（表头下一条 line-strong、行间 line-soft），
      // 纵向不画线，靠列间距分组（基准 §3.5）。
      table: ({ children }: any) => (
        <div className="my-1.5 overflow-x-auto">
          <table className="w-full border-collapse text-ui-sm">{children}</table>
        </div>
      ),
      th: ({ children }: any) => (
        <th className="border-b border-line-strong px-2.5 py-1.5 text-left text-ui-sm font-medium text-muted">
          {children}
        </th>
      ),
      td: ({ children }: any) => (
        <td className="border-b border-line-soft px-2.5 py-1.5 align-top">{children}</td>
      ),
      img: ({ src, alt }: any) => (
        // 图片在气泡里限制最大尺寸，避免大图把布局撑破；点击放大见 MarkdownImage
        <MarkdownImage src={typeof src === "string" ? src : undefined} alt={alt ?? ""} />
      ),
    }),
    [streaming],
  );

  // d.368：记住上一帧冻结到哪了，下一帧只切新长出来的那一段（长回答不再每帧重扫全文）。
  // 所有 hook 都必须无条件调用——空→非空切换时若提前 return，hook 数量会变，React 会抛错。
  const memoRef = useRef<MarkdownBlocksMemo | null>(null);
  const parts: { stable: string; tail: string; memo?: MarkdownBlocksMemo } = streaming
    ? splitMarkdownBlocksFrom(text, memoRef.current)
    : { stable: "", tail: text };
  memoRef.current = streaming ? (parts.memo ?? null) : null;

  // 空正文不渲染空行：调用方常在无内容时也挂载本组件（放在所有 hook 之后）。
  if (!text) return null;

  return (
    <div className={`markdown-body break-words${streaming ? " is-streaming" : ""}`}>
      {parts.stable ? (
        <MarkdownChunk text={parts.stable} streaming={streaming} components={components} />
      ) : null}
      {parts.tail ? (
        <MarkdownChunk text={parts.tail} streaming={streaming} components={components} />
      ) : null}
    </div>
  );
});
