"use strict";
// 桌面窗口自定义标题栏配置（设计 §3/§4）：把平台分支抽成纯函数，
// 便于 node:test 直接验证，不 require electron（同 secure-origins.js 的模式）。
//
// 方案选型：titleBarOverlay（保留原生窗口控件）而非全自绘——原生控件带 Win11
// 贴靠布局等系统特性，自绘即丢失。Mica 材质因按壁纸着色、与和鸣灰白调性冲突而不用。
//
// REQ-005：配色不再写死浅色。theme 参数接受 "light" | "dark" | "system"；
// "system" 由调用方注入 nativeTheme.shouldUseDarkColors 解析（本模块保持纯函数，
// 不 require electron，单测可直接跑）。主题切换时由 applyTitleBarTheme 实时
// 调用 win.setTitleBarOverlay，避免冷启动后切换暗色仍留一块亮灰补丁。

/** 标题栏高度：8pt 网格（40px），比 Win 原生（约 32px + 菜单栏）仍紧凑。
 *
 * 这个值会通过 titleBarOverlay.height 注入成 CSS 的 env(titlebar-area-height)，
 * 前端 index.css 的 .desktop-titlebar 直接读它；两处必须一致，否则标题带会多出
 * 一条 2px 的空白（审计 §4-B1 的「38px 空白带」就是这么来的）。
 * 改这里要同步 `packages/web/src/index.css` 的兜底值，title-bar.test.js 会核对。 */
const TITLE_BAR_HEIGHT = 40;

/** 浅色配色（UPG-DESK-DESIGN-003）：与 web 的 Editorial Ink 令牌对齐——
 * 标题栏取 `--panel`（#fbfaf7，与 TopBar/导航轨同色）、控件符号取 `--muted`（#6f6f6f，5.0:1）；
 * 旧的 #fafafa / #666666 是 Tailwind 时代的遗留中性灰，在 #fbfaf7 纸面上会露出一条冷色接缝。 */
const TITLE_BAR_COLOR = "#fbfaf7";
const TITLE_BAR_SYMBOL_COLOR = "#6f6f6f";
/** 浅色窗口底色：取 `--subtle`（#f7f6f2），比标题栏低一档，消除启动白闪又不与标题带同色糊成一片。 */
const WINDOW_BACKGROUND = "#f7f6f2";

/** 暗色配色（UPG-DESK-DESIGN-003）：标题栏 `--surface` #16171a、窗口 `--subtle` #111214、
 * 控件符号 `--ink` #f2f4f7——此前符号色 #e8eaed 是偏蓝的强调色，与纸面墨色不是一个体系。 */
const TITLE_BAR_COLOR_DARK = "#16171a";
const TITLE_BAR_SYMBOL_COLOR_DARK = "#f2f4f7";
const WINDOW_BACKGROUND_DARK = "#111214";
/** splash 浅色底取 `--panel`（#fbfaf7）：冷启动第一帧原来是纯白 #ffffff，
 * 与安装器暖纸 #f5f2ea、主窗 #f7f6f2 之间会闪一下冷白（UPG-DESK-DESIGN-002）。 */
const SPLASH_BACKGROUND_LIGHT = "#fefefe";
const SPLASH_BACKGROUND_DARK = "#fefefe";

/** 主题同步 IPC 的严格枚举（与 widgetTheme.ts 发布的 theme 对齐）。 */
const SUPPORTED_THEMES = Object.freeze(["light", "dark", "system"]);
/** @param {unknown} value @returns {boolean} */
function isSupportedTheme(value) {
  return SUPPORTED_THEMES.includes(value);
}

/** 每种解析后主题对应的原生壳配色（纯数据，便于测试与复用）。 */
const THEME_COLORS = Object.freeze({
  light: Object.freeze({
    color: TITLE_BAR_COLOR,
    symbolColor: TITLE_BAR_SYMBOL_COLOR,
    background: WINDOW_BACKGROUND,
    splashBackground: SPLASH_BACKGROUND_LIGHT,
  }),
  dark: Object.freeze({
    color: TITLE_BAR_COLOR_DARK,
    symbolColor: TITLE_BAR_SYMBOL_COLOR_DARK,
    background: WINDOW_BACKGROUND_DARK,
    splashBackground: SPLASH_BACKGROUND_DARK,
  }),
});

/**
 * "light" | "dark" | "system" → "light" | "dark"。
 * system 由调用方注入的系统暗色偏好决定；非法值 fail-safe 到 light（不放大输入错误）。
 * @param {unknown} theme
 * @param {boolean} [systemDark]
 * @returns {"light"|"dark"}
 */
function resolveTheme(theme, systemDark = false) {
  if (theme === "dark") return "dark";
  if (theme === "system") return systemDark === true ? "dark" : "light";
  return "light";
}

/** @returns {{color:string, symbolColor:string, background:string, splashBackground:string}} */
function themeColors(theme, systemDark = false) {
  return THEME_COLORS[resolveTheme(theme, systemDark)];
}

/** 主窗 BrowserWindow.backgroundColor（浅色 #f7f6f2 / 暗色 #111214）。 */
function windowBackgroundColor(theme, systemDark = false) {
  return themeColors(theme, systemDark).background;
}

/** splash BrowserWindow.backgroundColor（浅色 #ffffff / 暗色 #16171a）。 */
function splashBackgroundColor(theme, systemDark = false) {
  return themeColors(theme, systemDark).splashBackground;
}

function overlayFor(theme, systemDark) {
  const colors = themeColors(theme, systemDark);
  return { color: colors.color, symbolColor: colors.symbolColor, height: TITLE_BAR_HEIGHT };
}

/**
 * 按平台返回 BrowserWindow 的标题栏相关选项（调用方展开进构造参数）。
 * - win32/linux：titleBarOverlay 自定义控件配色与高度（Linux 不支持 overlay，但
 *   传入无害且当前只构建 Win 安装包）；
 * - darwin：控件在左上，用 trafficLightPosition 微调，避免与内容顶部贴太近；
 *   灯组约 12px 高，y = (40 - 12) / 2 = 14 才在 40px 标题带里垂直居中（原来 12 是
 *   按 38px 带配的，抬高 2px 后不居中）。
 *
 * @param {string} platform
 * @param {"light"|"dark"|"system"} [theme] 默认 light，保持旧调用方行为
 * @param {boolean} [systemDark] theme === "system" 时的系统暗色偏好
 */
function titleBarOptions(platform, theme = "light", systemDark = false) {
  if (platform === "darwin") {
    // macOS 用 hiddenInset 让红绿灯嵌在内容区上缘，并为灯组预留左侧安全拖曳区；
    // 40px 标题带内 y=(40-12)/2=14。
    return {
      titleBarStyle: "hiddenInset",
      trafficLightPosition: { x: 16, y: 14 },
    };
  }
  return {
    titleBarStyle: "hidden",
    titleBarOverlay: overlayFor(theme, systemDark),
  };
}

/**
 * 主题变化时实时刷新原生控件配色（Electron 允许窗口存活期调用 setTitleBarOverlay）。
 * macOS 不支持 overlay、个别平台调用会抛——统一吞掉：外观更新失败不该让 IPC 处理器崩掉。
 * @param {object} win 目标 BrowserWindow（鸭子类型，便于单测）
 * @param {"light"|"dark"|"system"} theme
 * @param {boolean} [systemDark]
 * @returns {{color:string, symbolColor:string}|null} 实际下发的配色，不可用时 null
 */
function applyTitleBarTheme(win, theme, systemDark = false) {
  if (!win || typeof win.setTitleBarOverlay !== "function") return null;
  const overlay = overlayFor(theme, systemDark);
  try {
    win.setTitleBarOverlay(overlay);
  } catch {
    return null;
  }
  return { color: overlay.color, symbolColor: overlay.symbolColor };
}

module.exports = {
  TITLE_BAR_HEIGHT,
  TITLE_BAR_COLOR,
  TITLE_BAR_SYMBOL_COLOR,
  WINDOW_BACKGROUND,
  TITLE_BAR_COLOR_DARK,
  TITLE_BAR_SYMBOL_COLOR_DARK,
  WINDOW_BACKGROUND_DARK,
  SPLASH_BACKGROUND_LIGHT,
  SPLASH_BACKGROUND_DARK,
  SUPPORTED_THEMES,
  THEME_COLORS,
  isSupportedTheme,
  resolveTheme,
  themeColors,
  windowBackgroundColor,
  splashBackgroundColor,
  titleBarOptions,
  applyTitleBarTheme,
};
