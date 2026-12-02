/**
 * 画布媒体：右键选图或拖入图片后，共享文件库引用写入 mediaJson 并渲染媒体卡。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { fetchFileBlob, fetchFileBlobUrl, uploadFile } from "../../lib/api.js";
import { parseDocument } from "../../lib/docs/parse.js";
import { parseMedia } from "../../lib/blueprint/media.js";
import { CANVAS_FILE_DRAG_MIME, encodeCanvasFileDrag } from "../../lib/blueprint/fileDrag.js";
import { useBlueprintStore } from "../../store/blueprint.js";
import { BlueprintDesk } from "./BlueprintDesk.js";
import { resetBlueprintStore, seedDesk } from "./fixtures.test-fixtures.js";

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

function imageFile(name = "风景.png") {
  return new File(["image-bytes"], name, { type: "image/png" });
}

afterEach(() => {
  cleanup();
  resetBlueprintStore();
  vi.mocked(uploadFile).mockReset();
  vi.mocked(fetchFileBlobUrl).mockReset();
  vi.mocked(fetchFileBlob).mockReset();
  vi.mocked(parseDocument).mockReset();
});

describe("画布媒体", () => {
  it("右键选择添加媒体后创建媒体卡，并从共享文件库加载图片", async () => {
    seedDesk([]);
    vi.mocked(uploadFile).mockResolvedValue({
      id: "media-file-a",
      owner: "member-you",
      name: "风景.png",
      mime: "image/png",
      size: 11,
      updatedAt: "2026-11-28T00:00:00.000Z",
    });
    vi.mocked(fetchFileBlobUrl).mockResolvedValue("blob:media-a");
    render(<BlueprintDesk />);

    fireEvent.contextMenu(screen.getByTestId("blueprint-desk"), { clientX: 420, clientY: 260 });
    expect(screen.getByRole("menuitem", { name: "添加媒体" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("menuitem", { name: "添加媒体" }));
    fireEvent.change(screen.getByLabelText("选择要添加到画布的媒体"), { target: { files: [imageFile()] } });

    await waitFor(() => expect(useBlueprintStore.getState().nodes).toHaveLength(1));
    const node = useBlueprintStore.getState().nodes[0]!;
    expect(node.meta?.cardType).toBe("media");
    expect(parseMedia(node.meta)).toMatchObject({ fileId: "media-file-a", name: "风景.png", mime: "image/png" });
    await waitFor(() => expect(fetchFileBlobUrl).toHaveBeenCalledWith("media-file-a"));
    const card = screen.getByTestId(`blueprint-node-${node.id}`);
    expect(card.getAttribute("data-card-type")).toBe("media");
    expect(card.querySelectorAll(".bp-edge-dot")).toHaveLength(0);
    expect(await within(card).findByAltText("风景.png")).toHaveAttribute("src", "blob:media-a");
    expect(within(card).queryByText("风景.png")).toBeNull();
    expect(card.querySelector(".bp-media-print")).not.toHaveAttribute("draggable");
    expect(card.querySelector(".bp-media-tape")).toHaveAttribute("draggable", "true");
    const beforeX = node.x;
    fireEvent.pointerDown(card, { button: 0, pointerId: 91, clientX: 160, clientY: 160 });
    fireEvent.pointerMove(window, { pointerId: 91, clientX: 236, clientY: 208 });
    fireEvent.pointerUp(window, { pointerId: 91, clientX: 236, clientY: 208 });
    await waitFor(() => expect(useBlueprintStore.getState().nodes[0]?.x).toBeGreaterThan(beforeX));
    const beforeWidth = parseMedia(useBlueprintStore.getState().nodes[0]?.meta)?.width ?? 0;
    const beforeRatio = (card.querySelector(".bp-media-print") as HTMLElement).style.aspectRatio;
    const handle = within(card).getByRole("button", { name: "调整媒体大小" });
    fireEvent.pointerDown(handle, { button: 0, pointerId: 44, clientX: 120, clientY: 120 });
    fireEvent.pointerMove(window, { pointerId: 44, clientX: 200, clientY: 180 });
    fireEvent.pointerUp(window, { pointerId: 44, clientX: 200, clientY: 180 });
    await waitFor(() => {
      expect(parseMedia(useBlueprintStore.getState().nodes[0]?.meta)?.width).toBe(beforeWidth + 80);
    });
    expect(card.style.width).toBe(`${beforeWidth + 80}px`);
    expect((card.querySelector(".bp-media-print") as HTMLElement).style.aspectRatio).toBe(beforeRatio);
  });

  it("把图片文件拖进画布也会贴成媒体", async () => {
    seedDesk([]);
    vi.mocked(uploadFile).mockResolvedValue({
      id: "media-file-b",
      owner: "member-you",
      name: "现场.jpg",
      mime: "image/jpeg",
      size: 20,
      updatedAt: "2026-11-28T00:00:00.000Z",
    });
    vi.mocked(fetchFileBlobUrl).mockResolvedValue("blob:media-b");
    render(<BlueprintDesk />);
    const desk = screen.getByTestId("blueprint-desk");
    const file = new File(["image-bytes"], "现场.jpg", { type: "image/jpeg" });

    fireEvent.dragOver(desk, { dataTransfer: { types: ["Files"], files: [file] } });
    expect(screen.getByText("松手生成媒体卡或资料卡")).toBeInTheDocument();
    fireEvent.drop(desk, { dataTransfer: { files: [file] }, clientX: 640, clientY: 360 });

    await waitFor(() => expect(useBlueprintStore.getState().nodes).toHaveLength(1));
    const node = useBlueprintStore.getState().nodes[0]!;
    expect(parseMedia(node.meta)).toMatchObject({ fileId: "media-file-b", name: "现场.jpg" });
  });

  it("任务资料袋里的文件引用可以拖回画布复制资料卡", async () => {
    seedDesk([]);
    render(<BlueprintDesk />);
    const desk = screen.getByTestId("blueprint-desk");
    const payload = encodeCanvasFileDrag({
      fileId: "bag-file-a",
      name: "任务附件.pdf",
      mime: "application/pdf",
      size: 4096,
      uploadedAt: 1,
      kind: "resource",
    });

    fireEvent.dragOver(desk, { dataTransfer: { types: [CANVAS_FILE_DRAG_MIME] } });
    expect(screen.getByText("松手生成媒体卡或资料卡")).toBeInTheDocument();
    fireEvent.drop(desk, {
      clientX: 640,
      clientY: 360,
      dataTransfer: {
        types: [CANVAS_FILE_DRAG_MIME],
        getData: () => payload,
      },
    });

    await waitFor(() => expect(useBlueprintStore.getState().nodes).toHaveLength(1));
    const node = useBlueprintStore.getState().nodes[0]!;
    expect(node.meta?.cardType).toBe("resource");
    expect(JSON.parse(String(node.meta?.resourcesJson))[0]).toMatchObject({
      fileId: "bag-file-a",
      name: "任务附件.pdf",
    });
  });

  it("剪贴板里的图片可以直接按粘贴贴到画布中央", async () => {
    seedDesk([]);
    vi.mocked(uploadFile).mockResolvedValue({
      id: "media-file-c",
      owner: "member-you",
      name: "截图.png",
      mime: "image/png",
      size: 30,
      updatedAt: "2026-11-28T00:00:00.000Z",
    });
    vi.mocked(fetchFileBlobUrl).mockResolvedValue("blob:media-c");
    render(<BlueprintDesk />);
    const file = new File(["image-bytes"], "截图.png", { type: "image/png" });

    fireEvent.paste(window, { clipboardData: { files: [file] } });

    await waitFor(() => expect(useBlueprintStore.getState().nodes).toHaveLength(1));
    expect(parseMedia(useBlueprintStore.getState().nodes[0]?.meta)).toMatchObject({
      fileId: "media-file-c",
      name: "截图.png",
    });
  });
  it("视频会创建媒体卡并直接提供播放控件", async () => {
    seedDesk([]);
    vi.mocked(uploadFile).mockResolvedValue({
      id: "media-file-video",
      owner: "member-you",
      name: "演示.mp4",
      mime: "video/mp4",
      size: 40,
      updatedAt: "2026-11-28T00:00:00.000Z",
    });
    vi.mocked(fetchFileBlobUrl).mockResolvedValue("blob:media-video");
    render(<BlueprintDesk />);

    fireEvent.contextMenu(screen.getByTestId("blueprint-desk"), { clientX: 420, clientY: 260 });
    fireEvent.click(screen.getByRole("menuitem", { name: "添加媒体" }));
    fireEvent.change(screen.getByLabelText("选择要添加到画布的媒体"), {
      target: { files: [new File(["video-bytes"], "演示.mp4", { type: "video/mp4" })] },
    });

    await waitFor(() => expect(useBlueprintStore.getState().nodes).toHaveLength(1));
    const node = useBlueprintStore.getState().nodes[0]!;
    expect(parseMedia(node.meta)).toMatchObject({ fileId: "media-file-video", kind: "video" });
    const card = screen.getByTestId(`blueprint-node-${node.id}`);
    await waitFor(() => expect(card.querySelector("video")).toBeTruthy());
    expect(card.querySelector("video")).toHaveAttribute("src", "blob:media-video");
    expect(card.querySelector("video")).toHaveAttribute("controls");
  });
  it("把文档拖进画布会快速生成单文件资料卡", async () => {
    seedDesk([]);
    vi.mocked(uploadFile).mockResolvedValue({
      id: "drop-doc-a",
      owner: "member-you",
      name: "发布方案.docx",
      mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      size: 128,
      updatedAt: "2026-11-28T00:00:00.000Z",
    });
    vi.mocked(fetchFileBlob).mockResolvedValue(new Blob(["doc"], { type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" }));
    vi.mocked(parseDocument).mockResolvedValue({ ok: true, text: "发布方案正文", kind: "office", chars: 6, truncated: false });
    render(<BlueprintDesk />);
    const file = new File(["doc"], "发布方案.docx", {
      type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    });

    fireEvent.dragOver(screen.getByTestId("blueprint-desk"), { dataTransfer: { types: ["Files"], files: [file] } });
    fireEvent.drop(screen.getByTestId("blueprint-desk"), {
      dataTransfer: { files: [file] },
      clientX: 680,
      clientY: 360,
    });

    await waitFor(() => expect(useBlueprintStore.getState().nodes).toHaveLength(1));
    const node = useBlueprintStore.getState().nodes[0]!;
    expect(node.meta?.cardType).toBe("resource");
    expect(node.title).toBe("发布方案");
    const refs = JSON.parse(String(node.meta?.resourcesJson ?? "[]"));
    expect(refs).toHaveLength(1);
    expect(refs[0]).toMatchObject({ fileId: "drop-doc-a", name: "发布方案.docx" });
    expect(await screen.findByRole("button", { name: "预览资料 发布方案.docx" })).toBeInTheDocument();
  });});