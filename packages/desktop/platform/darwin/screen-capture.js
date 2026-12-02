"use strict";
/**
 * 截屏权限引导（platform/darwin/screen-capture.js）
 *
 * macOS 首次调用 desktopCapturer 会弹系统录屏授权；被拒后再次调用只会得到空白图，
 * 必须显式提示用户去「系统设置 → 隐私与安全性 → 屏幕录制」，而不是静默失败。
 */
const { captureScreenJpeg } = require("../../screen-capture");

const SCREEN_SETTINGS_URL = "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture";
const GUIDE =
  "需要在「系统设置 → 隐私与安全性 → 屏幕录制」中允许和鸣，然后重启应用后重试。";

function screenPermissionStatus(systemPreferences, mediaType = "screen") {
  if (!systemPreferences || typeof systemPreferences.getMediaAccessStatus !== "function") return "unknown";
  try {
    return systemPreferences.getMediaAccessStatus(mediaType) || "unknown";
  } catch {
    return "unknown";
  }
}

/** 是否应该拦下截屏并引导用户（not-determined 交给系统弹窗即可）。 */
function isPermissionBlocked(status) {
  return status === "denied" || status === "restricted";
}

function permissionHint(status) {
  if (isPermissionBlocked(status)) return GUIDE;
  if (status === "unknown") return "无法确认屏幕录制权限，截屏可能失败：可在系统设置中手动授权。";
  return "";
}

function openScreenSettings(shell) {
  if (!shell || typeof shell.openExternal !== "function") return false;
  shell.openExternal(SCREEN_SETTINGS_URL);
  return true;
}

/**
 * 带权限门禁的截屏；返回结构化结果，调用方据此发 IPC，不抛异常打断岛窗交互。
 */
async function captureWithPermission(options = {}) {
  const status = screenPermissionStatus(options.systemPreferences);
  if (isPermissionBlocked(status)) {
    return { ok: false, reason: "permission-denied", status, message: GUIDE, settingsUrl: SCREEN_SETTINGS_URL };
  }
  try {
    const jpeg = await captureScreenJpeg({ desktopCapturer: options.desktopCapturer, display: options.display });
    return { ok: true, status, jpeg };
  } catch (err) {
    return { ok: false, reason: "capture-failed", status, message: err?.message || String(err) };
  }
}

module.exports = {
  SCREEN_SETTINGS_URL,
  GUIDE,
  screenPermissionStatus,
  isPermissionBlocked,
  permissionHint,
  openScreenSettings,
  captureWithPermission,
};