"use strict";

/** 和鸣截屏识屏的最长边基准宽度：与旧 PowerShell 路径保持一致。 */
const MAX_CAPTURE_WIDTH = 1600;
const JPEG_QUALITY = 80;

function screenCaptureThumbnailSize(bounds) {
  if (!bounds || !(bounds.width > 0) || !(bounds.height > 0)) {
    throw new Error("无效的显示器尺寸");
  }
  const width = Math.max(1, Math.round(bounds.width));
  const height = Math.max(1, Math.round(bounds.height));
  if (width <= MAX_CAPTURE_WIDTH) return { width, height };
  return {
    width: MAX_CAPTURE_WIDTH,
    height: Math.max(1, Math.round((height * MAX_CAPTURE_WIDTH) / width)),
  };
}

/**
 * 用 Electron 原生 desktopCapturer 截取指定显示器。
 *
 * 不走 PowerShell/System.Drawing：旧实现里的 Add-Type + CopyFromScreen 会被 Windows
 * Defender 误判为恶意脚本，导致按钮在截屏前就失败。
 */
async function captureScreenJpeg({ desktopCapturer, display }) {
  if (!desktopCapturer || typeof desktopCapturer.getSources !== "function") {
    throw new Error("当前环境不支持屏幕截取");
  }
  if (!display || !display.bounds) throw new Error("未找到目标显示器");

  const sources = await desktopCapturer.getSources({
    types: ["screen"],
    thumbnailSize: screenCaptureThumbnailSize(display.bounds),
    fetchWindowIcons: false,
  });
  if (!Array.isArray(sources) || sources.length === 0) {
    throw new Error("未找到可截取的屏幕");
  }

  const targetId = String(display.id);
  const source = sources.find((item) => String(item.display_id) === targetId) || sources[0];
  const image = source && source.thumbnail;
  if (!image || typeof image.isEmpty !== "function" || image.isEmpty()) {
    throw new Error("屏幕截图为空");
  }

  // 某些平台会忽略 thumbnailSize；再兜底缩一次，避免把 4K 原图塞进 IPC。
  let output = image;
  const size = typeof image.getSize === "function" ? image.getSize() : null;
  if (size && size.width > MAX_CAPTURE_WIDTH && typeof image.resize === "function") {
    output = image.resize({
      width: MAX_CAPTURE_WIDTH,
      height: Math.max(1, Math.round((size.height * MAX_CAPTURE_WIDTH) / size.width)),
      quality: "good",
    });
  }

  const jpeg = output.toJPEG(JPEG_QUALITY);
  if (!jpeg || !jpeg.length) throw new Error("屏幕截图编码失败");
  return jpeg;
}

module.exports = { MAX_CAPTURE_WIDTH, JPEG_QUALITY, screenCaptureThumbnailSize, captureScreenJpeg };
