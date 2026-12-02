import { describe, expect, it } from "vitest";
import { encodeCanvasFileDrag, isMediaMime, parseCanvasFileDrag } from "./fileDrag.js";

describe("画布与文件袋拖拽协议", () => {
  it("文件引用可编码往返，非法数据安全返回 null", () => {
    const payload = {
      fileId: "f1",
      name: "方案.pdf",
      mime: "application/pdf",
      size: 10,
      uploadedAt: 1,
      kind: "resource" as const,
      originScope: "personal" as const,
      originBoardId: "board-a",
      cloudSynced: true,
    };
    expect(parseCanvasFileDrag(encodeCanvasFileDrag(payload))).toEqual(payload);
    expect(parseCanvasFileDrag("bad json")).toBeNull();
    expect(parseCanvasFileDrag(JSON.stringify({ name: "无 id" }))).toBeNull();
  });

  it("图片与视频识别为媒体，其余为资料", () => {
    expect(isMediaMime("image/png")).toBe(true);
    expect(isMediaMime("video/mp4")).toBe(true);
    expect(isMediaMime("application/pdf")).toBe(false);
  });
});
