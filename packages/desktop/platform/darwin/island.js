"use strict";
/**
 * 灵动岛 macOS 几何与窗口层级（platform/darwin/island.js）
 *
 * 1. 刘海安全区：工作区顶部已扣掉菜单栏，刘海机型的菜单栏区域更高，额外留 6px 呼吸缝；
 * 2. 跨 Space 常驻：setVisibleOnAllWorkspaces + visibleOnFullScreen；
 * 3. 不抢输入焦点：panel 类型 + setFocusable(false) + 默认鼠标事件穿透。
 *
 * 全部为纯函数/鸭子类型，Windows 上可直接跑单测。
 */
const CANVAS_WIDTH = 460;
const CANVAS_HEIGHT = 360;

function normalizeRect(rect) {
  if (!rect) return null;
  const values = [rect.x, rect.y, rect.width, rect.height];
  if (!values.every((v) => typeof v === "number" && Number.isFinite(v))) return null;
  if (rect.width <= 0 || rect.height <= 0) return null;
  return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
}

/** 是否刘海屏：显式配置优先，否则用「菜单栏高度超过 24px」推断。 */
function hasNotch(display, options = {}) {
  if (typeof options.notch === "boolean") return options.notch;
  if (typeof display?.notch === "boolean") return display.notch;
  const bounds = normalizeRect(display?.bounds);
  const workArea = normalizeRect(display?.workArea);
  if (!bounds || !workArea) return false;
  return workArea.y - bounds.y >= 32;
}

/**
 * 顶部居中落点：绝不进入刘海/菜单栏区域；屏幕太矮时整体下移保证画布不出界。
 */
function islandBoundsForDarwin(workArea, options = {}) {
  const area = normalizeRect(workArea);
  if (!area) return null;
  const width = Math.min(options.width ?? CANVAS_WIDTH, area.width);
  const height = Math.min(options.height ?? CANVAS_HEIGHT, area.height);
  const gap = options.topGap ?? (hasNotch(options.display, options) ? 14 : 8);
  const rawY = area.y + gap;
  const y = Math.min(rawY, area.y + area.height - height);
  return {
    x: Math.round(area.x + (area.width - width) / 2),
    y: Math.max(area.y, Math.round(y)),
    width,
    height,
  };
}

/** BrowserWindow 构造参数：透明 panel，不进任务栏，默认隐藏（由桥接层按需显示）。 */
function islandWindowOptions(bounds, options = {}) {
  const rect = normalizeRect(bounds) || { x: 0, y: 0, width: CANVAS_WIDTH, height: CANVAS_HEIGHT };
  return {
    type: "panel",
    x: rect.x,
    y: rect.y,
    width: rect.width,
    height: rect.height,
    transparent: true,
    frame: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    closable: false,
    focusable: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    hasShadow: false,
    show: false,
    ...(options.vibrancy ? { vibrancy: options.vibrancy } : {}),
    webPreferences: options.webPreferences,
  };
}

/**
 * 创建后执行的窗口层级设置；任一 API 在旧版 Electron 不存在时静默跳过，
 * 但不能因为跳过就丢掉焦点策略——focusable 已在构造参数里给出。
 */
function applyIslandWindowHooks(win, options = {}) {
  const applied = [];
  const call = (name, args, key) => {
    if (typeof win?.[name] !== "function") return;
    try {
      win[name](...args);
      applied.push(key);
    } catch {
      /* 单条设置失败不影响其它层级策略 */
    }
  };
  call("setAlwaysOnTop", [true, options.level || "floating", options.levelNumber ?? 1], "alwaysOnTop");
  call("setVisibleOnAllWorkspaces", [true, { visibleOnFullScreen: true }], "allWorkspaces");
  call("setFocusable", [false], "focusable");
  call("setIgnoreMouseEvents", [true, { forward: true }], "mousePassthrough");
  return applied;
}

module.exports = {
  CANVAS_WIDTH,
  CANVAS_HEIGHT,
  hasNotch,
  islandBoundsForDarwin,
  islandWindowOptions,
  applyIslandWindowHooks,
};