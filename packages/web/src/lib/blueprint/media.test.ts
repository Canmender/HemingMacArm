import { describe, expect, it } from "vitest";
import { mediaKindFor, parseMedia } from "./media.js";

describe("媒体文件识别", () => {
  it("区分照片、GIF 与视频", () => {
    expect(mediaKindFor("风景.png", "image/png")).toBe("image");
    expect(mediaKindFor("动图.gif", "image/gif")).toBe("gif");
    expect(mediaKindFor("动图.GIF", "application/octet-stream")).toBe("gif");
    expect(mediaKindFor("演示.mp4", "video/mp4")).toBe("video");
    expect(mediaKindFor("演示.webm", "video/webm")).toBe("video");
    expect(mediaKindFor("说明书.pdf", "application/pdf")).toBeNull();
  });

  it("兼容旧版 photoJson 数据并按图片读取", () => {
    const parsed = parseMedia({
      photoJson: JSON.stringify({
        fileId: "old-photo",
        name: "旧照片.png",
        mime: "image/png",
        size: 10,
        width: 260,
        aspectRatio: 1.5,
        tilt: -1,
        uploadedAt: 1,
      }),
    });
    expect(parsed).toMatchObject({
      fileId: "old-photo",
      name: "旧照片.png",
      kind: "image",
      width: 260,
      aspectRatio: 1.5,
    });
  });
});
