/**
 * 资料卡：上传只写共享文件引用，打开走鉴权 blob，移除只改卡片 meta。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { fetchFileBlob, fetchFileBlobUrl, uploadFile } from "../../lib/api.js";
import { parseDocument } from "../../lib/docs/parse.js";
import { parseOfficePreview } from "../../lib/docs/officePreview.js";
import { useBlueprintStore } from "../../store/blueprint.js";
import { BlueprintNodeCard } from "./BlueprintNodeCard.js";
import type { BlueprintNodeCardProps } from "./BlueprintNodeCard.js";
import { makeNode, resetBlueprintStore, seedDesk } from "./fixtures.test-fixtures.js";

vi.mock("../../lib/api.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/api.js")>();
  return {
    ...actual,
    uploadFile: vi.fn(),
    fetchFileBlobUrl: vi.fn(),
    fetchFileBlob: vi.fn(),
  };
});

vi.mock("../../lib/docs/parse.js", () => ({
  parseDocument: vi.fn(),
}));

vi.mock("../../lib/docs/officePreview.js", () => ({
  parseOfficePreview: vi.fn(),
}));

vi.mock("./PdfResourcePreview.js", () => ({
  PdfResourcePreview: ({ fileName }: { fileName: string }) => <div data-testid="pdf-page-preview">PDF 页面 {fileName}</div>,
}));

vi.mock("./WordResourcePreview.js", () => ({
  WordResourcePreview: ({ fileName }: { fileName: string }) => <div data-testid="word-page-preview">Word 页面 {fileName}</div>,
}));

function renderCard(node: BlueprintNodeCardProps["node"]) {
  const props: BlueprintNodeCardProps = {
    node,
    selected: false,
    lit: false,
    dimmed: false,
    conflicted: false,
    connectedPins: new Set<string>(),
    collisionWires: [],
    onCardPointerDown: vi.fn(),
    onCardContextMenu: vi.fn(),
  };
  return render(<BlueprintNodeCard {...props} />);
}

function resourceNode(resources: unknown[] = []) {
  return makeNode({
    id: "resource-a",
    kind: "work",
    title: "项目资料",
    meta: {
      cardType: "resource",
      resourcesJson: JSON.stringify(resources),
    },
  });
}

afterEach(() => {
  cleanup();
  resetBlueprintStore();
  vi.restoreAllMocks();
  vi.mocked(uploadFile).mockReset();
  vi.mocked(fetchFileBlobUrl).mockReset();
  vi.mocked(fetchFileBlob).mockReset();
  vi.mocked(parseDocument).mockReset();
  vi.mocked(parseOfficePreview).mockReset();
});

describe("资料卡", () => {
  it("空状态显示上传入口，已有引用显示文件名与大小", () => {
    const empty = resourceNode();
    const { unmount } = renderCard(empty);
    const emptyCard = screen.getByTestId("blueprint-node-resource-a");
    expect(emptyCard.getAttribute("data-card-type")).toBe("resource");
    const input = within(emptyCard).getByLabelText("选择资料文件");
    expect(input).toBeInTheDocument();
    expect(input).not.toHaveAttribute("multiple");
    expect(within(emptyCard).getByText("还没有资料，点上方按钮上传文件。")).toBeInTheDocument();
    expect(within(emptyCard).queryByText("资料", { exact: true })).toBeNull();
    unmount();

    vi.mocked(fetchFileBlob).mockResolvedValue(new Blob(["pdf"], { type: "application/pdf" }));
    vi.mocked(parseDocument).mockResolvedValue({ ok: true, text: "项目资料正文", kind: "pdf", chars: 6, truncated: false });
    const filled = resourceNode([
      { fileId: "file-a", name: "方案.pdf", mime: "application/pdf", size: 18_432, uploadedAt: 1 },
    ]);
    seedDesk([filled]);
    renderCard(filled);
    const card = screen.getByTestId("blueprint-node-resource-a");
    expect(within(card).getByRole("button", { name: "预览资料 方案.pdf" })).toBeInTheDocument();
    expect(within(card).getAllByText("PDF").length).toBeGreaterThan(0);
    expect(card.querySelector('[data-format="pdf"]')).toBeTruthy();
  });

  it("上传文件后把共享文件元数据写进 resourcesJson", async () => {
    const node = resourceNode();
    seedDesk([node]);
    vi.mocked(uploadFile).mockResolvedValue({
      id: "file-uploaded",
      owner: "member-you",
      name: "需求说明.docx",
      mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      size: 4_096,
      updatedAt: "2026-11-28T00:00:00.000Z",
    });
    vi.mocked(fetchFileBlob).mockResolvedValue(new Blob(["docx"], { type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" }));
    vi.mocked(parseOfficePreview).mockResolvedValue({
      ok: true,
      kind: "document",
      blocks: [{ type: "paragraph", text: "需求说明正文", runs: [] }],
    });
    renderCard(node);
    const file = new File(["demo"], "需求说明.docx", {
      type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    });

    fireEvent.change(screen.getByLabelText("选择资料文件"), { target: { files: [file] } });

    await waitFor(() => expect(uploadFile).toHaveBeenCalledWith(file));
    await waitFor(() => {
      const refs = JSON.parse(String(useBlueprintStore.getState().nodes[0]?.meta?.resourcesJson ?? "[]"));
      expect(refs).toHaveLength(1);
      expect(refs[0]).toMatchObject({ fileId: "file-uploaded", name: "需求说明.docx", size: 4_096 });
    });
  });

  it("PDF 按页面图像预览，而不是显示文本抽取结果", async () => {
    const node = resourceNode([
      { fileId: "pdf-a", name: "方案.pdf", mime: "application/pdf", size: 2_048, uploadedAt: 1 },
    ]);
    seedDesk([node]);
    vi.mocked(fetchFileBlob).mockResolvedValue(new Blob(["pdf"], { type: "application/pdf" }));
    renderCard(node);
    const card = screen.getByTestId("blueprint-node-resource-a");
    expect(await within(card).findByTestId("pdf-page-preview")).toHaveTextContent("PDF 页面 方案.pdf");
    expect(parseDocument).not.toHaveBeenCalled();
  });

  it("DOCX 使用 Word 原版式渲染，不降级成文本或结构化重排", async () => {
    const node = resourceNode([
      { fileId: "docx-a", name: "项目说明.docx", mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", size: 8_192, uploadedAt: 1 },
    ]);
    seedDesk([node]);
    vi.mocked(fetchFileBlob).mockResolvedValue(new Blob(["docx"]));
    renderCard(node);
    const card = screen.getByTestId("blueprint-node-resource-a");
    expect(await within(card).findByTestId("word-page-preview")).toHaveTextContent("Word 页面 项目说明.docx");
    expect(parseOfficePreview).not.toHaveBeenCalled();
    expect(parseDocument).not.toHaveBeenCalled();
  });

  it("资料卡可调到更宽，宽度写回卡片 meta", async () => {
    const node = resourceNode([
      { fileId: "txt-a", name: "说明.txt", mime: "text/plain", size: 20, uploadedAt: 1 },
    ]);
    seedDesk([node]);
    vi.mocked(fetchFileBlob).mockResolvedValue(new Blob(["content"], { type: "text/plain" }));
    vi.mocked(parseDocument).mockResolvedValue({ ok: true, text: "内容", kind: "text", chars: 2, truncated: false });
    renderCard(node);
    const resize = screen.getByRole("button", { name: "调整资料卡大小" });
    fireEvent.keyDown(resize, { key: "ArrowRight" });
    await waitFor(() => expect(useBlueprintStore.getState().nodes[0]?.meta?.resourceWidth).toBe(288));
    expect(screen.getByTestId("blueprint-node-resource-a").style.width).toBe("288px");
  });

  it("Excel 资料按表格显示，并支持表头与单元格", async () => {
    const node = resourceNode([
      { fileId: "sheet-a", name: "预算.xlsx", mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", size: 30_000, uploadedAt: 1 },
    ]);
    seedDesk([node]);
    vi.mocked(fetchFileBlob).mockResolvedValue(new Blob(["xlsx"]));
    vi.mocked(parseOfficePreview).mockResolvedValue({
      ok: true,
      kind: "spreadsheet",
      sheets: [{
        name: "预算表",
        columns: 2,
        rowCount: 2,
        truncated: false,
        rows: [
          [
            { row: 0, col: 0, text: "项目" },
            { row: 0, col: 1, text: "金额" },
          ],
          [
            { row: 1, col: 0, text: "服务器" },
            { row: 1, col: 1, text: "1200" },
          ],
        ],
      }],
    });
    renderCard(node);
    const card = screen.getByTestId("blueprint-node-resource-a");
    expect(await within(card).findByText("服务器")).toBeInTheDocument();
    expect(within(card).getByText("1200")).toBeInTheDocument();
    expect(card.querySelector(".bp-office-table")).toBeTruthy();
  });

  it("PPT 资料显示翻页按钮并可切到下一页", async () => {
    const node = resourceNode([
      { fileId: "ppt-a", name: "分享.pptx", mime: "application/vnd.openxmlformats-officedocument.presentationml.presentation", size: 40_000, uploadedAt: 1 },
    ]);
    seedDesk([node]);
    vi.mocked(fetchFileBlob).mockResolvedValue(new Blob(["pptx"]));
    vi.mocked(parseOfficePreview).mockResolvedValue({
      ok: true,
      kind: "presentation",
      slides: [
        { index: 1, title: "第一页", width: 960, height: 540, blocks: [], elements: [{ type: "text", x: 80, y: 100, width: 400, height: 100, lines: [[{ text: "第一页" }]] }] },
        { index: 2, title: "第二页", width: 960, height: 540, blocks: [], elements: [{ type: "text", x: 80, y: 100, width: 400, height: 100, lines: [[{ text: "第二页" }]] }] },
      ],
    });
    renderCard(node);
    const card = screen.getByTestId("blueprint-node-resource-a");
    expect(await within(card).findByText("第一页")).toBeInTheDocument();
    expect(within(card).getByText("第 1 / 2 页")).toBeInTheDocument();

    fireEvent.click(within(card).getByRole("button", { name: "下一页" }));
    expect(within(card).getByText("第二页")).toBeInTheDocument();
    expect(within(card).getByText("第 2 / 2 页")).toBeInTheDocument();
  });

  it("绑定单一文本资料后直接在卡内预览内容", async () => {
    const node = resourceNode([
      { fileId: "txt-a", name: "说明.txt", mime: "text/plain", size: 20, uploadedAt: 1 },
    ]);
    seedDesk([node]);
    vi.mocked(fetchFileBlob).mockResolvedValue(new Blob(["content"], { type: "text/plain" }));
    vi.mocked(parseDocument).mockResolvedValue({ ok: true, text: "快速预览内容", kind: "text", chars: 6, truncated: false });
    renderCard(node);
    const card = screen.getByTestId("blueprint-node-resource-a");

    expect(within(card).getAllByText(/文本文件/).length).toBeGreaterThan(0);
    expect(card.querySelector('[data-format="text"]')).toBeTruthy();
    expect(await within(card).findByText("快速预览内容")).toBeInTheDocument();
    expect(within(card).queryByLabelText("选择资料文件")).toBeNull();
    expect(parseDocument).toHaveBeenCalledWith(expect.any(Blob), "说明.txt");
  });

  it("旧数据有多份文件时也只占用并显示第一份", () => {
    const node = resourceNode([
      { fileId: "txt-a", name: "说明.txt", mime: "text/plain", size: 20, uploadedAt: 1 },
      { fileId: "doc-a", name: "方案.docx", mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", size: 30, uploadedAt: 2 },
    ]);
    seedDesk([node]);
    vi.mocked(fetchFileBlob).mockResolvedValue(new Blob(["content"], { type: "text/plain" }));
    vi.mocked(parseDocument).mockResolvedValue({ ok: true, text: "第一份内容", kind: "text", chars: 5, truncated: false });
    renderCard(node);
    const card = screen.getByTestId("blueprint-node-resource-a");
    expect(within(card).getByRole("button", { name: "预览资料 说明.txt" })).toBeInTheDocument();
    expect(within(card).queryByRole("button", { name: "预览资料 方案.docx" })).toBeNull();
    expect(card.getAttribute("aria-label")).toContain("1 份资料");
  });


  it("移除资料只删卡片引用，并可通过鉴权 blob 打开", async () => {
    const node = resourceNode([
      { fileId: "file-a", name: "方案.pdf", mime: "application/pdf", size: 2_048, uploadedAt: 1 },
    ]);
    seedDesk([node]);
    vi.mocked(fetchFileBlob).mockResolvedValue(new Blob(["pdf"], { type: "application/pdf" }));
    vi.mocked(parseDocument).mockResolvedValue({ ok: true, text: "方案正文", kind: "pdf", chars: 4, truncated: false });
    vi.mocked(fetchFileBlobUrl).mockResolvedValue("blob:resource-a");
    const anchorClick = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    renderCard(node);

    fireEvent.click(screen.getByRole("button", { name: "打开资料 方案.pdf" }));
    await waitFor(() => expect(fetchFileBlobUrl).toHaveBeenCalledWith("file-a"));
    expect(anchorClick).toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "移除资料 方案.pdf" }));
    await waitFor(() => {
      const refs = JSON.parse(String(useBlueprintStore.getState().nodes[0]?.meta?.resourcesJson ?? "[]"));
      expect(refs).toEqual([]);
    });
  });

  it("资料卡拒绝图片、GIF 和视频，并提示改用媒体卡", () => {
    const node = resourceNode();
    seedDesk([node]);
    renderCard(node);
    const file = new File(["image"], "照片.png", { type: "image/png" });

    fireEvent.change(screen.getByLabelText("选择资料文件"), { target: { files: [file] } });

    expect(uploadFile).not.toHaveBeenCalled();
    expect(screen.getByText("图片、GIF 和视频请使用媒体卡，资料卡只接收文档与资料文件。")).toBeInTheDocument();
    expect(useBlueprintStore.getState().nodes[0]?.meta?.resourcesJson).toBe("[]");
  });});
