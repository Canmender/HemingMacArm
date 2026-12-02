"use strict";

const { splashBackgroundColor } = require("./title-bar");

// 新开屏：原 MP4 的前 5 秒，1280×720 / 24fps，按 5000ms 完整播放，不再拆成旧的手写 + 粒子两段。
// 主进程只在视频真实 `ended` 后收尾；BootWave 的 1.3s 声波在遮罩后方接续，不占视频时长。
const VIDEO_MS = 5000;
const GAP_MS = 0;
const WAVE_MS = 1300;
const BOOT_TOTAL_MS = VIDEO_MS + GAP_MS;

// 主窗口 did-finish-load 之后仍需保证 splash 至少留出 200ms，避免视频已结束但主界面尚未落稳时硬切。
const SPLASH_CLOSE_MIN_MS = 200;
function splashCloseDelayMs(elapsedMs) {
  const elapsed = Number.isFinite(elapsedMs) && elapsedMs > 0 ? elapsedMs : 0;
  return Math.max(SPLASH_CLOSE_MIN_MS, BOOT_TOTAL_MS - elapsed);
}

// 主窗口加载既未 did-finish-load 也未 did-fail-load 时的硬上限。
const LOAD_WATCHDOG_MS = 12000;

// Chromium 的 net error code：ERR_ABORTED。用户/代码发起的新导航会取消在途请求，
// 此时也会抛 did-fail-load(-3)，但它不是「页面加载失败」。
const ERR_ABORTED = -3;

// did-fail-load 是否算「主页面加载失败」。
function isFatalLoadFailure(errorCode, isMainFrame) {
  if (!isMainFrame) return false;
  return errorCode !== ERR_ABORTED;
}

// 是否显示启动动画 splash。HEMING_NO_SPLASH=1 时跳过（E2E/无头环境）。
function shouldShowSplash(env) {
  const e = env || process.env;
  return e.HEMING_NO_SPLASH !== "1";
}

// splash 窗口配置：真全屏铺满传入显示器的完整 bounds（覆盖任务栏，兼容多显示器）。
// 底色 #fcfcfc 与视频主背景一致；深色主题也不换底色，否则视频边缘白底会露出发灰边框。
function splashWindowOptions(displayBounds, theme = "light", systemDark = false) {
  const area = displayBounds || { x: 0, y: 0, width: 800, height: 600 };
  return {
    x: area.x,
    y: area.y,
    width: area.width,
    height: area.height,
    show: false,
    backgroundColor: splashBackgroundColor(theme, systemDark),
    frame: false,
    fullscreen: true,
    transparent: false,
    alwaysOnTop: true,
    resizable: false,
    minimizable: false,
    maximizable: false,
    skipTaskbar: true,
    webPreferences: {
      offscreen: false,
      backgroundThrottling: false,
      preload: require("node:path").join(__dirname, "splash-preload.js"),
      contextIsolation: true,
      sandbox: true,
    },
  };
}

module.exports = {
  VIDEO_MS,
  GAP_MS,
  WAVE_MS,
  BOOT_TOTAL_MS,
  LOAD_WATCHDOG_MS,
  ERR_ABORTED,
  splashCloseDelayMs,
  isFatalLoadFailure,
  shouldShowSplash,
  splashWindowOptions,
};
