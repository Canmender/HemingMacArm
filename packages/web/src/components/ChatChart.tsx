/**
 * 聊天气泡内的图表卡片。
 *
 * 收到含 ```chart 围栏块的消息时，把图表渲染成卡片插在正文下方，
 * 并提供「导出 HTML」与「打开」两个动作。
 *
 * 关键点：**SVG 用 innerHTML 注入**。这是刻意的取舍——
 * 图表内容全部经 `esc()` 转义（标题、轴标签、来源都来自模型输出），
 * 且 SVG 里不执行脚本（`<script>` 在 SVG 上下文不生效，`onload` 之类
 * 在 innerHTML 注入时也不执行）。渲染层不引入 dangerouslySetInnerHTML
 * 之外的任何 HTML 拼接。
 */

import { useCallback, useEffect, useMemo, useState } from "react";
import { Button } from "./ui/Button.js";
import { renderChart } from "../lib/charts/renderer.js";
import { exportChart, openExportedChart } from "../lib/charts/client.js";
import { chartFileName } from "../lib/charts/exportHtml.js";
import type { ChartSpec } from "../lib/charts/spec.js";

/** 读 <html data-theme>：图表主题与工作台主题同源（SSR/jsdom 缺省 light）。 */
function currentChartDark(): boolean {
  if (typeof document === "undefined") return false;
  return document.documentElement.getAttribute("data-theme") === "dark";
}

/** 图表卡片。 */
export function ChatChart({ spec }: { spec: ChartSpec }) {
  const [status, setStatus] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // UPG-CHAT-DESIGN-008：跟随 <html data-theme> 翻转，暗色工作台里不再塞一张白纸卡片。
  const [dark, setDark] = useState(currentChartDark);
  useEffect(() => {
    if (typeof document === "undefined" || typeof MutationObserver === "undefined") return;
    const observer = new MutationObserver(() => setDark(currentChartDark()));
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    return () => observer.disconnect();
  }, []);
  // 文件名必须跟着 spec 走：spec 变了要开的是新图的文件，不能停在首次渲染的名字上
  const fileName = useMemo(() => chartFileName(spec), [spec]);

  // 渲染失败不该让整条消息崩掉：退回一句提示
  const rendered = useMemo(() => {
    try {
      return renderChart({ ...spec, dark }, { animate: false });
    } catch (err) {
      return { error: (err as Error).message } as { error: string };
    }
  }, [spec, dark]);

  const onExport = useCallback(async () => {
    setBusy(true);
    setStatus(null);
    try {
      const res = await exportChart(spec);
      setStatus(res.message);
    } catch (err) {
      setStatus(`导出失败：${(err as Error).message}`);
    } finally {
      setBusy(false);
    }
  }, [spec]);

  const onOpen = useCallback(async () => {
    setBusy(true);
    setStatus(null);
    try {
      const res = await openExportedChart(fileName);
      setStatus(res.message);
    } catch (err) {
      setStatus(`打开失败：${(err as Error).message}`);
    } finally {
      setBusy(false);
    }
  }, [fileName]);

  if ("error" in rendered) {
    return (
      <div className="ui-alert ui-alert-danger mt-2">
        图表渲染失败：{rendered.error}
      </div>
    );
  }

  return (
    <figure className="mt-2 w-full min-w-0">
      <div
        className="overflow-hidden rounded-xl border border-line"
        style={{ background: rendered.background }}
      >
        <div
          className="[&>svg]:block [&>svg]:h-auto [&>svg]:w-full"
          // SVG 内容全部经 esc() 转义，见 renderChart 的说明
          dangerouslySetInnerHTML={{ __html: rendered.svg }}
        />
      </div>
      <figcaption className="mt-1.5 flex flex-wrap items-center gap-2">
        <Button size="sm" variant="ghost" busy={busy} onClick={() => void onExport()}>
          导出 HTML
        </Button>
        <Button size="sm" variant="ghost" busy={busy} onClick={() => void onOpen()}>
          打开
        </Button>
        {status && (
          <span role="status" className="min-w-0 flex-1 truncate text-ui-sm text-muted">
            {status}
          </span>
        )}
      </figcaption>
    </figure>
  );
}
