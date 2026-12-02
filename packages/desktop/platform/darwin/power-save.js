"use strict";
/**
 * App Nap 防护（macOS 专属）：智能体长任务与手机中继宿主共用一个引用计数锁。
 *
 * Electron 的 powerSaveBlocker 是进程级单例，多次 start 只会产生多个 id，
 * 但 stop 一次就可能把别人的锁也放掉。所以这里统一成「引用计数 → 一把锁」，
 * 任一任务 acquire，结束时 release，只有计数归零才真正 stop。
 * 非 macOS / 非 Electron 环境下所有操作都是安全的空操作。
 */

const VALID_REASONS = new Set(["agent", "relay", "both"]);

function electronBlocker() {
  if (process.platform !== "darwin") return null;
  try {
    const electron = require("electron");
    const blocker = electron && electron.powerSaveBlocker;
    return blocker && typeof blocker.start === "function" && typeof blocker.stop === "function"
      ? blocker
      : null;
  } catch {
    return null;
  }
}

function createPowerSave(options = {}) {
  const platform = options.platform || process.platform;
  const blocker = options.blocker || electronBlocker();
  let refs = 0;
  let blockerId = null;
  let reason = "";

  function supported() {
    return platform === "darwin" && !!blocker;
  }

  function acquire(nextReason) {
    if (!supported()) return false;
    reason = VALID_REASONS.has(nextReason) ? nextReason : "agent";
    refs += 1;
    if (blockerId === null) {
      try {
        blockerId = blocker.start("prevent-app-suspension");
      } catch {
        refs = 0;
        reason = "";
        return false;
      }
    }
    return true;
  }

  function release() {
    if (refs === 0) return false;
    refs -= 1;
    if (refs === 0 && blockerId !== null) {
      try {
        blocker.stop(blockerId);
      } catch {
        /* 锁已经被系统回收，按已释放处理 */
      }
      blockerId = null;
      reason = "";
    }
    return true;
  }

  function releaseAll() {
    const released = refs > 0;
    refs = 0;
    if (blockerId !== null) {
      try {
        blocker.stop(blockerId);
      } catch {
        /* 同上 */
      }
      blockerId = null;
      reason = "";
    }
    return released;
  }

  function status() {
    return { supported: supported(), active: blockerId !== null, refs, reason };
  }

  return { acquire, release, releaseAll, status };
}

const singleton = createPowerSave();

module.exports = {
  createPowerSave,
  acquire: singleton.acquire,
  release: singleton.release,
  releaseAll: singleton.releaseAll,
  status: singleton.status,
};
