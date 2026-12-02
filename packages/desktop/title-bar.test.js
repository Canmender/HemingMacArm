"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const {
  TITLE_BAR_HEIGHT,
  TITLE_BAR_COLOR,
  TITLE_BAR_SYMBOL_COLOR,
  WINDOW_BACKGROUND,
  TITLE_BAR_COLOR_DARK,
  TITLE_BAR_SYMBOL_COLOR_DARK,
  WINDOW_BACKGROUND_DARK,
  SUPPORTED_THEMES,
  isSupportedTheme,
  resolveTheme,
  themeColors,
  windowBackgroundColor,
  splashBackgroundColor,
  titleBarOptions,
  applyTitleBarTheme,
} = require("./title-bar");

test("Windows 走 titleBarOverlay：自定义配色与高度", () => {
  const opts = titleBarOptions("win32");
  assert.equal(opts.titleBarStyle, "hidden");
  assert.deepEqual(opts.titleBarOverlay, {
    color: TITLE_BAR_COLOR,
    symbolColor: TITLE_BAR_SYMBOL_COLOR,
    height: TITLE_BAR_HEIGHT,
  });
  assert.equal(opts.trafficLightPosition, undefined);
});

test("macOS 走 hiddenInset + trafficLightPosition，不含 titleBarOverlay", () => {
  const opts = titleBarOptions("darwin");
  assert.equal(opts.titleBarStyle, "hiddenInset");
  assert.deepEqual(opts.trafficLightPosition, { x: 16, y: 14 });
  assert.equal(opts.titleBarOverlay, undefined);
});

test("所有平台都不显示传统标题栏（macOS 用 inset 形态）", () => {
  for (const p of ["win32", "darwin", "linux"]) {
    assert.match(titleBarOptions(p).titleBarStyle, /^hidden/);
  }
});

test("未知平台回退 Windows 分支（不抛错）", () => {
  const opts = titleBarOptions("freebsd");
  assert.equal(opts.titleBarStyle, "hidden");
  assert.ok(opts.titleBarOverlay);
});

test("配色常量与设计规格一致（浅色 + 暗色）", () => {
  assert.equal(TITLE_BAR_HEIGHT, 40);
  assert.equal(TITLE_BAR_COLOR, "#fbfaf7");
  assert.equal(TITLE_BAR_SYMBOL_COLOR, "#6f6f6f");
  assert.equal(WINDOW_BACKGROUND, "#f7f6f2");
  assert.equal(TITLE_BAR_COLOR_DARK, "#16171a");
  assert.equal(TITLE_BAR_SYMBOL_COLOR_DARK, "#f2f4f7");
  assert.equal(WINDOW_BACKGROUND_DARK, "#111214");
});

test("标题栏高度与前端 CSS 兜底值一致（两处写死就必须互相盯住）", () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const css = fs.readFileSync(
    path.join(__dirname, "..", "web", "src", "index.css"),
    "utf8",
  );
  const m =
    /\.desktop-titlebar\s*\{[^}]*titlebar-area-height,\s*(\d+)px/.exec(css);
  assert.ok(m, "index.css 里应保留 .desktop-titlebar 的 env(titlebar-area-height, Npx) 兜底");
  assert.equal(
    Number(m[1]),
    TITLE_BAR_HEIGHT,
    "desktop 注入的高度与 web 的 CSS 兜底值不一致，标题带会出现空白/裁切",
  );
});

// ---- REQ-005: 主题同步（light / dark / system）----

test("主题 IPC 只接受 light / dark / system 严格枚举", () => {
  assert.deepEqual([...SUPPORTED_THEMES], ["light", "dark", "system"]);
  for (const value of ["light", "dark", "system"]) {
    assert.equal(isSupportedTheme(value), true, `${value} 应被接受`);
  }
  for (const value of ["sepia", "DARK", "", null, undefined, 1, {}]) {
    assert.equal(isSupportedTheme(value), false, `${String(value)} 应被拒绝`);
  }
});

test("system 主题按注入的系统暗色偏好解析，非法值 fail-safe 到 light", () => {
  assert.equal(resolveTheme("system", true), "dark");
  assert.equal(resolveTheme("system", false), "light");
  assert.equal(resolveTheme("light", true), "light");
  assert.equal(resolveTheme("dark", false), "dark");
  assert.equal(resolveTheme("sepia", true), "light");
  assert.deepEqual(themeColors("system", true), themeColors("dark"));
  assert.deepEqual(themeColors("system", false), themeColors("light"));
});

test("Windows overlay 随主题切换成暗色底 + 浅色控件符号", () => {
  const dark = titleBarOptions("win32", "dark");
  assert.deepEqual(dark.titleBarOverlay, {
    color: "#16171a",
    symbolColor: "#f2f4f7",
    height: TITLE_BAR_HEIGHT,
  });
  const systemDark = titleBarOptions("win32", "system", true);
  assert.deepEqual(systemDark.titleBarOverlay, dark.titleBarOverlay);
});

test("主窗底色随主题切换，splash 始终匹配新视频白底 #fefefe", () => {
  assert.equal(windowBackgroundColor("light"), WINDOW_BACKGROUND);
  assert.equal(windowBackgroundColor("dark"), WINDOW_BACKGROUND_DARK);
  assert.equal(windowBackgroundColor("system", true), WINDOW_BACKGROUND_DARK);
  assert.equal(splashBackgroundColor("light"), "#fefefe");
  assert.equal(splashBackgroundColor("dark"), "#fefefe");
  assert.equal(splashBackgroundColor("system", true), "#fefefe");
});

test("applyTitleBarTheme 实时下发 setTitleBarOverlay（浅/深/系统）", () => {
  const calls = [];
  const win = { setTitleBarOverlay: (overlay) => calls.push(overlay) };
  assert.deepEqual(applyTitleBarTheme(win, "light"), {
    color: "#fbfaf7",
    symbolColor: "#6f6f6f",
  });
  assert.deepEqual(applyTitleBarTheme(win, "dark"), {
    color: "#16171a",
    symbolColor: "#f2f4f7",
  });
  assert.deepEqual(applyTitleBarTheme(win, "system", true), {
    color: "#16171a",
    symbolColor: "#f2f4f7",
  });
  assert.deepEqual(calls, [
    { color: "#fbfaf7", symbolColor: "#6f6f6f", height: 40 },
    { color: "#16171a", symbolColor: "#f2f4f7", height: 40 },
    { color: "#16171a", symbolColor: "#f2f4f7", height: 40 },
  ]);
});

test("applyTitleBarTheme 在无 overlay 能力 / 调用抛错时静默降级", () => {
  assert.equal(applyTitleBarTheme(null, "dark"), null);
  assert.equal(applyTitleBarTheme({}, "dark"), null);
  assert.equal(
    applyTitleBarTheme(
      {
        setTitleBarOverlay: () => {
          throw new Error("unsupported");
        },
      },
      "dark",
    ),
    null,
  );
});
