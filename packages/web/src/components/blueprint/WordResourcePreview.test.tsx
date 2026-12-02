import { render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WORD_PREVIEW_OPTIONS, WordResourcePreview } from "./WordResourcePreview.js";

const { renderAsync } = vi.hoisted(() => ({ renderAsync: vi.fn() }));

vi.mock("docx-preview", () => ({ renderAsync }));

afterEach(() => {
  vi.unstubAllGlobals();
  renderAsync.mockReset();
});

describe("WordResourcePreview", () => {
  it("renders DOCX through the OOXML page renderer with fonts and headers enabled", async () => {
    renderAsync.mockImplementation(async (_data: ArrayBuffer, host: HTMLElement) => {
      host.innerHTML = '<div class="bp-word-document-wrapper"><section class="bp-word-document" style="width:794px"></section></div>';
    });
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, arrayBuffer: async () => new ArrayBuffer(8) })));

    render(<WordResourcePreview url="blob:word-preview" fileName="项目发布说明.docx" />);

    await waitFor(() => expect(renderAsync).toHaveBeenCalledTimes(1));
    expect(renderAsync.mock.calls[0]?.[3]).toMatchObject({
      className: "bp-word-document",
      inWrapper: true,
      ignoreFonts: false,
      renderHeaders: true,
      renderFooters: true,
      useBase64URL: true,
    });
    expect(WORD_PREVIEW_OPTIONS.ignoreWidth).toBe(false);
    expect(screen.queryByText("正在按 Word 原版式渲染…")).not.toBeInTheDocument();
    expect(screen.getByLabelText("Word 页面预览 项目发布说明.docx")).toBeInTheDocument();
  });
});
