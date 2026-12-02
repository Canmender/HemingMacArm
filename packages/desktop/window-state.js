"use strict";
// 桌面壳窗口状态记忆（最小实现，不引入 electron-window-state）：
// resize/move debounce 500ms 及关闭时把 bounds 写入 userData/window-state.json，
// 启动时读取并校验「结构合法 + 仍在某个可见显示区内」后才复用，
// 防止显示器拔掉后窗口不可见。
//
// REQ-013：同一个 JSON 里再记一个 isMaximized。
//   - 首次启动（没有 state 文件）→ 主窗口默认最大化；
//   - 之后启动 → 按上次保存的最大化/还原状态恢复，同时恢复还原态 bounds。
// bounds 仍用 getNormalBounds() 落盘：最大化时 getBounds() 是屏幕尺寸，直接存会覆盖
// 用户的偏好尺寸。
const fs = require("node:fs");
const path = require("node:path");

const DEFAULT_BOUNDS = Object.freeze({ width: 1280, height: 840 });
// 结构校验下限（防止损坏数据恢复出不可用窗口）
const MIN_WIDTH = 400;
const MIN_HEIGHT = 300;
// 至少要有这么多像素落在某个显示器工作区内才算「可见」
const MIN_VISIBLE_WIDTH = 100;
const MIN_VISIBLE_HEIGHT = 80;

function isValidBounds(bounds) {
  if (!bounds || typeof bounds !== "object") return false;
  const { x, y, width, height } = bounds;
  if (!Number.isFinite(x) || !Number.isFinite(y)) return false;
  if (!Number.isFinite(width) || !Number.isFinite(height)) return false;
  if (width < MIN_WIDTH || height < MIN_HEIGHT) return false;
  return true;
}

function visibleOverlap(bounds, workArea) {
  const left = Math.max(bounds.x, workArea.x);
  const top = Math.max(bounds.y, workArea.y);
  const right = Math.min(bounds.x + bounds.width, workArea.x + workArea.width);
  const bottom = Math.min(bounds.y + bounds.height, workArea.y + workArea.height);
  return { width: right - left, height: bottom - top };
}

// workAreas：[{x,y,width,height}]，通常来自 screen.getAllDisplays().map(d => d.workArea)。
// 传空数组视为「拿不到显示器信息」，不拦截（只做结构校验）。
function isOnVisibleDisplay(bounds, workAreas) {
  if (!Array.isArray(workAreas) || workAreas.length === 0) return true;
  return workAreas.some((area) => {
    if (!area || !Number.isFinite(area.x) || !Number.isFinite(area.y)) return false;
    if (!Number.isFinite(area.width) || !Number.isFinite(area.height)) return false;
    const overlap = visibleOverlap(bounds, area);
    return overlap.width >= MIN_VISIBLE_WIDTH && overlap.height >= MIN_VISIBLE_HEIGHT;
  });
}

function isUsableBounds(bounds, workAreas) {
  return isValidBounds(bounds) && isOnVisibleDisplay(bounds, workAreas);
}

// 读原始 JSON：任何损坏/缺失都当「没有状态」，由调用方决定回落策略。
function readState(filePath) {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function writeState(filePath, bounds, isMaximized) {
  if (!isValidBounds(bounds)) return false;
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(
      filePath,
      JSON.stringify(
        {
          bounds: { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height },
          isMaximized: isMaximized === true,
        },
        null,
        2
      ) + "\n",
      "utf8"
    );
    return true;
  } catch {
    return false;
  }
}

// 读取失败（文件缺失/损坏/越界）一律回落默认尺寸；默认不含 x/y，由系统定位。
// 返回形状刻意保持与旧版一致（纯 bounds），调用方 `...bounds` 不会把额外键传给 BrowserWindow。
function loadWindowState(filePath, workAreas) {
  const parsed = readState(filePath);
  const bounds = parsed && parsed.bounds ? parsed.bounds : parsed;
  if (isUsableBounds(bounds, workAreas)) {
    return { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height };
  }
  return { ...DEFAULT_BOUNDS };
}

/**
 * 上次退出时窗口是否处于最大化。
 * 状态文件不存在/损坏/旧版没有该字段 → false（调用方用 hasSavedWindowState 区分首次启动）。
 */
function loadWindowMaximized(filePath) {
  const parsed = readState(filePath);
  return !!(parsed && parsed.isMaximized === true);
}

/** 有没有保存过状态：没有就是首次启动（默认最大化）。 */
function hasSavedWindowState(filePath) {
  try {
    return fs.existsSync(filePath);
  } catch {
    return false;
  }
}

/**
 * 落盘 bounds。第三个参数省略时**保留**文件里已有的 isMaximized，
 * 这样现有的 `saveWindowState(file, win.getNormalBounds())` 调用点不会抹掉最大化标记。
 */
function saveWindowState(filePath, bounds, isMaximized) {
  const flag = typeof isMaximized === "boolean" ? isMaximized : loadWindowMaximized(filePath);
  return writeState(filePath, bounds, flag);
}

/**
 * 单独更新最大化标记（读—改—写，保留 bounds）。
 * 与 saveWindowState 分开，是因为主窗口的 debounce/close 落盘固定用
 * `saveWindowState(windowStateFile(), win.getNormalBounds())` 取还原态尺寸。
 */
function saveWindowMaximized(filePath, isMaximized) {
  const parsed = readState(filePath);
  const stored = parsed && parsed.bounds ? parsed.bounds : parsed;
  const bounds = isValidBounds(stored) ? stored : loadWindowState(filePath, []);
  return writeState(filePath, bounds, isMaximized === true);
}

module.exports = {
  DEFAULT_BOUNDS,
  MIN_WIDTH,
  MIN_HEIGHT,
  MIN_VISIBLE_WIDTH,
  MIN_VISIBLE_HEIGHT,
  isValidBounds,
  isOnVisibleDisplay,
  isUsableBounds,
  loadWindowState,
  loadWindowMaximized,
  hasSavedWindowState,
  saveWindowState,
  saveWindowMaximized,
};
