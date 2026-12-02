import { useEffect, useRef, useState } from "react";
import type { Options } from "docx-preview";

export const WORD_PREVIEW_OPTIONS: Partial<Options> = {
  className: "bp-word-document",
  inWrapper: true,
  breakPages: true,
  ignoreWidth: false,
  ignoreHeight: true,
  ignoreFonts: false,
  ignoreLastRenderedPageBreak: true,
  renderHeaders: true,
  renderFooters: true,
  renderFootnotes: true,
  renderEndnotes: true,
  renderComments: true,
  useBase64URL: true,
  experimental: true,
};

function fitWordPages(host: HTMLElement): void {
  const wrapper = host.querySelector<HTMLElement>(".bp-word-document-wrapper");
  if (!wrapper) return;
  const pages = Array.from(wrapper.querySelectorAll<HTMLElement>("section.bp-word-document"));
  if (pages.length === 0) return;

  // 先按 Word 原始页面宽度排版，再整体缩放到卡片可用宽度；页面内部字号、边距和
  // 换行关系仍由 OOXML 的页面几何决定，不会退化成普通网页流式排版。
  wrapper.style.zoom = "1";
  const naturalWidth = Math.max(...pages.map((page) => page.offsetWidth || page.scrollWidth));
  const availableWidth = Math.max(120, host.clientWidth - 2);
  const scale = Math.min(1, Math.max(0.32, availableWidth / Math.max(1, naturalWidth)));
  wrapper.style.zoom = String(scale);
  wrapper.style.setProperty("--bp-word-page-scale", String(scale));
}

export function WordResourcePreview({ url, fileName }: { url: string; fileName: string }) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const styleRef = useRef<HTMLDivElement | null>(null);
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");
  const [error, setError] = useState("");

  useEffect(() => {
    const host = hostRef.current;
    const styleHost = styleRef.current;
    if (!host || !styleHost) return;
    const controller = new AbortController();
    let cancelled = false;
    let resizeObserver: ResizeObserver | null = null;
    setStatus("loading");
    setError("");
    host.innerHTML = "";
    styleHost.innerHTML = "";

    void (async () => {
      try {
        const response = await fetch(url, { signal: controller.signal });
        if (!response.ok) throw new Error(`文档读取失败（HTTP ${response.status}）`);
        const data = await response.arrayBuffer();
        if (cancelled) return;
        const { renderAsync } = await import("docx-preview");
        if (cancelled) return;
        await renderAsync(data, host, styleHost, WORD_PREVIEW_OPTIONS);
        if (cancelled) {
          host.innerHTML = "";
          styleHost.innerHTML = "";
          return;
        }
        fitWordPages(host);
        setStatus("ready");
        if (typeof ResizeObserver !== "undefined") {
          resizeObserver = new ResizeObserver(() => fitWordPages(host));
          resizeObserver.observe(host);
        }
      } catch (reason) {
        if (cancelled || (reason as { name?: string })?.name === "AbortError") return;
        setError(reason instanceof Error ? reason.message : "Word 文档渲染失败");
        setStatus("error");
      }
    })();

    return () => {
      cancelled = true;
      controller.abort();
      resizeObserver?.disconnect();
      host.innerHTML = "";
      styleHost.innerHTML = "";
    };
  }, [fileName, url]);

  return (
    <div className="bp-word-preview" aria-busy={status === "loading"} onWheel={(event) => event.stopPropagation()}>
      <div ref={styleRef} className="bp-word-style" aria-hidden="true" />
      <div ref={hostRef} className="bp-word-pages" aria-label={`Word 页面预览 ${fileName}`} />
      {status === "loading" ? <p className="bp-resource-preview-state">正在按 Word 原版式渲染…</p> : null}
      {status === "error" ? <p className="bp-resource-preview-state" role="status">{error}</p> : null}
    </div>
  );
}
