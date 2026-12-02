import { useEffect, useRef, useState } from "react";
import type { PDFDocumentProxy } from "pdfjs-dist";

export function pdfCanvasRatio(width: number, pageWidth: number, pageHeight: number, devicePixelRatio = 1): number {
  const pageRatio = pageHeight / pageWidth;
  const desiredRatio = Math.max(4, devicePixelRatio * 2);
  const maxPixels = 16_000_000;
  const fitRatio = Math.sqrt(maxPixels / Math.max(1, width * width * pageRatio));
  return Math.max(2, Math.min(desiredRatio, fitRatio));
}

export function PdfResourcePreview({ url, fileName }: { url: string; fileName: string }) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [doc, setDoc] = useState<PDFDocumentProxy | null>(null);
  const [pageNumber, setPageNumber] = useState(1);
  const [width, setWidth] = useState(360);
  const [error, setError] = useState("");
  const [rendering, setRendering] = useState(true);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const measure = () => setWidth(Math.max(180, Math.floor(host.clientWidth)));
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(host);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    let cancelled = false;
    let loadingTask: { promise: Promise<PDFDocumentProxy>; destroy: () => Promise<void> } | null = null;
    setDoc(null);
    setPageNumber(1);
    setError("");
    void (async () => {
      try {
        const pdfjs = await import("pdfjs-dist");
        pdfjs.GlobalWorkerOptions.workerSrc = new URL(
          "pdfjs-dist/build/pdf.worker.min.mjs",
          import.meta.url,
        ).toString();
        loadingTask = pdfjs.getDocument({ url });
        const loaded = await loadingTask.promise;
        if (cancelled) {
          await loadingTask.destroy();
          return;
        }
        setDoc(loaded);
      } catch (reason) {
        if (!cancelled) setError(reason instanceof Error ? reason.message : "PDF 页面加载失败");
      }
    })();
    return () => {
      cancelled = true;
      if (loadingTask) void loadingTask.destroy();
    };
  }, [url]);

  useEffect(() => {
    if (!doc || !canvasRef.current) return;
    let cancelled = false;
    let renderTask: { cancel: () => void; promise: Promise<void> } | null = null;
    setRendering(true);
    void (async () => {
      try {
        const page = await doc.getPage(pageNumber);
        if (cancelled) return;
        const base = page.getViewport({ scale: 1 });
        const ratio = pdfCanvasRatio(width, base.width, base.height, window.devicePixelRatio || 1);
        const scale = (width / base.width) * ratio;
        const viewport = page.getViewport({ scale });
        const canvas = canvasRef.current;
        if (!canvas) return;
        const context = canvas.getContext("2d");
        if (!context) return;
        context.imageSmoothingEnabled = true;
        context.imageSmoothingQuality = "high";
        canvas.width = Math.ceil(viewport.width);
        canvas.height = Math.ceil(viewport.height);
        canvas.style.width = `${width}px`;
        canvas.style.height = `${viewport.height / ratio}px`;
        canvas.style.imageRendering = "auto";
        renderTask = page.render({ canvasContext: context, viewport, canvas });
        await renderTask.promise;
        if (!cancelled) setRendering(false);
      } catch (reason) {
        if (!cancelled && (reason as { name?: string })?.name !== "RenderingCancelledException") {
          setError(reason instanceof Error ? reason.message : "PDF 页面渲染失败");
          setRendering(false);
        }
      }
    })();
    return () => {
      cancelled = true;
      renderTask?.cancel();
    };
  }, [doc, pageNumber, width]);

  return (
    <div className="bp-pdf-preview" ref={hostRef} onWheel={(event) => event.stopPropagation()}>
      <div className="bp-pdf-toolbar">
        <button type="button" aria-label="PDF 上一页" disabled={pageNumber <= 1} onClick={() => setPageNumber((page) => Math.max(1, page - 1))}>上一页</button>
        <span>{doc ? `第 ${pageNumber} / ${doc.numPages} 页` : "正在打开 PDF"}</span>
        <button type="button" aria-label="PDF 下一页" disabled={!doc || pageNumber >= doc.numPages} onClick={() => setPageNumber((page) => Math.min(doc?.numPages ?? page, page + 1))}>下一页</button>
      </div>
      {error ? <p className="bp-resource-preview-state" role="status">{error}</p> : null}
      <div className="bp-pdf-page" data-rendering={rendering ? "true" : undefined} aria-label={`PDF 页面预览 ${fileName}`}>
        <canvas ref={canvasRef} />
        {rendering ? <span className="bp-pdf-loading">正在渲染页面…</span> : null}
      </div>
    </div>
  );
}
