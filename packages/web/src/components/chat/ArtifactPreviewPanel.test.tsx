import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import {
  ARTIFACT_PREVIEW_EVENT,
  ArtifactPreviewPanel,
  buildArtifactDoc,
  detectArtifacts,
  makeArtifact,
  type Artifact,
  requestArtifactPreview,
} from "./ArtifactPreviewPanel.js";

const html = makeArtifact(
  "html",
  "html",
  '<button onclick="alert(1)">hi</button>',
);
const svg = makeArtifact("svg", "svg", '<svg xmlns="http://www.w3.org/2000/svg"><circle r="4"/></svg>');
const mermaid = makeArtifact("mermaid", "mermaid", "graph TD\nA[开始] --> B[结束]");

beforeEach(() => {
  Object.assign(navigator, { clipboard: { writeText: vi.fn().mockResolvedValue(undefined) } });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("REQ-020 · 产物识别与事件", () => {
  it("识别 html/svg/mermaid/jsx/tsx/csv/markdown 围栏，忽略普通代码", () => {
    const text = [
      "```html\n<h1>a</h1>\n```",
      "```svg\n<svg/>\n```",
      "```mermaid\ngraph TD\nA --> B\n```",
      "```jsx\n<div className=\"x\">hi</div>\n```",
      "```tsx\n<div>hi</div>\n```",
      "```csv\na,b\n1,2\n```",
      "```markdown\n| a | b |\n| --- | --- |\n| 1 | 2 |\n```",
      "```js\nconst n = 1;\n```",
    ].join("\n\n");
    const found = detectArtifacts(text);
    expect(found.map((item) => item.kind)).toEqual([
      "html",
      "svg",
      "mermaid",
      "jsx",
      "tsx",
      "csv",
      "markdown",
    ]);
    // 同一个代码块从消息气泡点开时，id 必须与这里的一致
    expect(found[0].id).toBe(makeArtifact("html", "html", "<h1>a</h1>").id);
  });

  it("「在右侧预览」通过具名事件送达，携带完整产物", () => {
    const listener = vi.fn();
    window.addEventListener(ARTIFACT_PREVIEW_EVENT, listener);
    requestArtifactPreview(html);
    window.removeEventListener(ARTIFACT_PREVIEW_EVENT, listener);
    expect(listener).toHaveBeenCalledTimes(1);
    expect((listener.mock.calls[0][0] as CustomEvent<Artifact>).detail).toEqual(html);
  });
});

describe("REQ-020 · 沙箱安全硬约束", () => {
  it("HTML 预览只挂在 sandbox=\"allow-scripts\" 的 iframe 上，绝不含 allow-same-origin", () => {
    render(<ArtifactPreviewPanel artifacts={[html]} activeId={html.id} />);
    const frame = screen.getByTestId("artifact-preview-frame");
    expect(frame.tagName).toBe("IFRAME");
    expect(frame).toHaveAttribute("sandbox", "allow-scripts");
    expect(frame.getAttribute("sandbox") ?? "").not.toMatch(/allow-same-origin/);
    // 整个面板里不允许出现第二个授予同源能力的帧
    expect(document.querySelector('iframe[sandbox*="allow-same-origin"]')).toBeNull();
    // 帧内另带 CSP：禁外连、禁表单提交、禁修改 base
    const srcDoc = frame.getAttribute("srcdoc") ?? "";
    expect(srcDoc).toContain("Content-Security-Policy");
    expect(srcDoc).toContain("connect-src 'none'");
    expect(srcDoc).toContain("form-action 'none'");
  });

  it("SVG 同样只在严格沙箱里渲染，静态图表不给脚本权限", () => {
    const { unmount } = render(<ArtifactPreviewPanel artifacts={[svg]} activeId={svg.id} />);
    expect(screen.getByTestId("artifact-preview-frame")).toHaveAttribute("sandbox", "allow-scripts");
    unmount();
    render(<ArtifactPreviewPanel artifacts={[mermaid]} activeId={mermaid.id} />);
    expect(screen.getByTestId("artifact-preview-frame")).toHaveAttribute("sandbox", "");
  });
});

describe("REQ-020 · 预览 / 源码 / 导出", () => {
  it("预览与源码可切换，复制写剪贴板，下载产出单文件", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.assign(navigator, { clipboard: { writeText } });
    const create = vi.fn(() => "blob:artifact");
    const revoke = vi.fn();
    Object.assign(URL, { createObjectURL: create, revokeObjectURL: revoke });
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});

    render(<ArtifactPreviewPanel artifacts={[html]} activeId={html.id} />);
    expect(screen.getByTestId("artifact-preview-frame")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("tab", { name: "源码" }));
    expect(screen.queryByTestId("artifact-preview-frame")).toBeNull();
    expect(screen.getByTestId("artifact-source")).toHaveTextContent("<button");

    fireEvent.click(screen.getByLabelText("复制产物源码"));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(html.code));
    fireEvent.click(screen.getByLabelText("下载产物单文件"));
    expect(create).toHaveBeenCalledTimes(1);
    expect(click).toHaveBeenCalledTimes(1);
    expect(revoke).toHaveBeenCalledWith("blob:artifact");
  });

  it("无产物时给出说明而不是空白面板", () => {
    render(<ArtifactPreviewPanel artifacts={[]} />);
    expect(screen.getByText("还没有可预览的产物")).toBeInTheDocument();
  });

  it("Mermaid flowchart 转静态 SVG；不支持的图退回源码说明", () => {
    const diagram = buildArtifactDoc(mermaid);
    expect(diagram?.html).toContain("<svg");
    expect(diagram?.html).toContain("开始");
    expect(diagram?.runsScripts).toBe(false);
    const unsupported = buildArtifactDoc(
      makeArtifact("mermaid", "mermaid", "sequenceDiagram\nA->>B: hi"),
    );
    expect(unsupported?.note).toMatch(/暂不支持/);
  });

  it("CSV 转义后渲染为表格，不把单元格当 HTML 执行", () => {
    const csv = makeArtifact("csv", "csv", 'name,note\n"<img src=x>",safe');
    const doc = buildArtifactDoc(csv);
    expect(doc?.html).toContain("<table>");
    expect(doc?.html).toContain("&lt;img src=x&gt;");
    expect(doc?.html).not.toContain("<img src=x>");
  });

  it("JSX 单文件可降级；带 import 的原型显示源码说明而不是空白", () => {
    const simple = makeArtifact("jsx", "jsx", '<div className="card">Hi</div>');
    expect(buildArtifactDoc(simple)?.html).toContain('class="card"');
    const complex = makeArtifact("jsx", "jsx", 'import React from "react";\nconst A = () => <div/>;');
    expect(buildArtifactDoc(complex)?.note).toMatch(/源码/);
  });
});
