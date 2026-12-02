"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { captureScreenJpeg } = require("./screen-capture");

function fakeImage({ width, height, jpeg = Buffer.from("jpeg") } = {}) {
  return {
    getSize: () => ({ width, height }),
    isEmpty: () => false,
    resize: (options) => fakeImage({ ...options, jpeg }),
    toJPEG: () => jpeg,
  };
}

test("按光标所在显示器选择 desktopCapturer 源并返回 JPEG", async () => {
  let requested = null;
  const other = { display_id: "2", thumbnail: fakeImage({ width: 100, height: 100, jpeg: Buffer.from("other") }) };
  const target = { display_id: "7", thumbnail: fakeImage({ width: 1600, height: 900, jpeg: Buffer.from("target") }) };
  const buffer = await captureScreenJpeg({
    desktopCapturer: {
      getSources: async (options) => {
        requested = options;
        return [other, target];
      },
    },
    display: { id: 7, bounds: { width: 2560, height: 1440 } },
  });

  assert.equal(buffer.toString(), "target");
  assert.deepEqual(requested, {
    types: ["screen"],
    thumbnailSize: { width: 1600, height: 900 },
    fetchWindowIcons: false,
  });
});

test("目标屏幕缩略图为空时明确报错，不把空图交给识屏", async () => {
  await assert.rejects(
    captureScreenJpeg({
      desktopCapturer: {
        getSources: async () => [{ display_id: "7", thumbnail: { isEmpty: () => true } }],
      },
      display: { id: 7, bounds: { width: 1920, height: 1080 } },
    }),
    /屏幕截图为空/,
  );
});
