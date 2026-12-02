"use strict";
const { isFatalLoadFailure, LOAD_WATCHDOG_MS, GAP_MS } = require("./splash-config");

// 通知 web 端开始声波扩散段（BootWave）。preload 在隔离世界执行，故走 executeJavaScript
// 注入到主世界；web 端未就绪（无 window.heming）时静默无副作用。
const BOOT_WAVE_SNIPPET =
  "if (window.heming && window.heming.__startBootWave) window.heming.__startBootWave()";

/**
 * splash 生命周期接线（事件驱动 + 安全兜底）。
 *
 * 正常路径必须同时满足：
 *   1. 主窗口 did-finish-load；
 *   2. splash.html 的真实视频触发 ended（异常时由 SVG 兜底时间轴上报）。
 * 两个条件都到后再留 GAP_MS，关闭 splash 并触发 BootWave。
 *
 * 另外三条兜底路径保证任何情况下都不会永久遮挡：
 *   - 主 frame 加载失败；
 *   - 12s 看门狗；
 *   - 用户按 Esc。
 */
function attachSplashLifecycle({
  splash,
  mainWin,
  now,
  setTimer,
  clearTimer,
  reducedMotion = false,
  onBootDone,
  onSplashReady,
}) {
  const splashStartedAt = now();
  let closeTimer = null;
  let watchdog = null;
  let mainLoaded = false;
  let reduced = !!reducedMotion;
  let videoEnded = reduced;
  let settled = false;
  let bootDoneSignaled = false;
  let readySignaled = false;

  let fadeTimer = null;

  const clearTimers = () => {
    if (closeTimer !== null) {
      clearTimer(closeTimer);
      closeTimer = null;
    }
    if (fadeTimer !== null) {
      clearTimer(fadeTimer);
      fadeTimer = null;
    }
    if (watchdog !== null) {
      clearTimer(watchdog);
      watchdog = null;
    }
  };

  const signalBootWave = () => {
    if (mainWin.isDestroyed() || mainWin.webContents.isDestroyed()) return;
    const res = mainWin.webContents.executeJavaScript(BOOT_WAVE_SNIPPET);
    if (res && typeof res.catch === "function") res.catch(() => {});
  };

  const notifyBootDone = () => {
    if (bootDoneSignaled) return;
    bootDoneSignaled = true;
    if (typeof onBootDone === "function") {
      try {
        onBootDone();
      } catch {
        // 恢复节流失败不该拖住 splash 收尾
      }
    }
  };

  const notifySplashReady = () => {
    if (readySignaled || settled) return;
    readySignaled = true;
    if (typeof onSplashReady === "function") {
      try {
        onSplashReady();
      } catch {
        // 显示窗口失败时仍由看门狗露出主窗口
      }
    }
  };

  const closeSplash = (immediate = false) => {
    // 先在置顶 splash 背后把主窗露出并最大化、触发 BootWave，避免关闭 splash 时闪出桌面或跳尺寸。
    if (!mainWin.isDestroyed() && !mainWin.isVisible()) mainWin.show();
    notifyBootDone();
    signalBootWave();
    if (splash.isDestroyed()) return;
    if (!immediate && !reduced && typeof splash.setOpacity === "function") {
      try {
        if (typeof splash.setIgnoreMouseEvents === "function") {
          splash.setIgnoreMouseEvents(true);
        }
      } catch {
        // 忽略不支持忽略鼠标事件的平台
      }
      let step = 0;
      const steps = 18;
      const tick = () => {
        fadeTimer = null;
        if (splash.isDestroyed()) return;
        step += 1;
        if (step >= steps) {
          splash.close();
          return;
        }
        try {
          const progress = step / steps;
          const opacity = Math.max(0, Math.pow(1 - progress, 2));
          splash.setOpacity(opacity);
        } catch {
          splash.close();
          return;
        }
        fadeTimer = setTimer(tick, 16);
      };
      fadeTimer = setTimer(tick, 16);
      return;
    }
    splash.close();
  };

  const finish = (immediate = false) => {
    if (settled) return;
    settled = true;
    clearTimers();
    closeSplash(immediate);
  };

  const maybeFinish = () => {
    if (settled || !mainLoaded || !videoEnded) return;
    if (closeTimer !== null) return;
    const delay = reduced ? 0 : GAP_MS;
    closeTimer = setTimer(() => {
      closeTimer = null;
      finish();
    }, delay);
  };

  function onFinishLoad() {
    if (settled) {
      // 后续重载需要重新触发 BootWave；splash 已关闭，不再重复走计时。
      signalBootWave();
      return;
    }
    mainLoaded = true;
    maybeFinish();
  }

  function markVideoReady() {
    if (settled) return;
    notifySplashReady();
    if (reduced) {
      videoEnded = true;
      maybeFinish();
    }
  }

  function markVideoEnded() {
    if (settled) return;
    notifySplashReady();
    videoEnded = true;
    maybeFinish();
  }

  function skip() {
    if (settled && closeTimer === null) {
      notifyBootDone();
      return;
    }
    finish(true);
  }

  function setReducedMotion(value) {
    if (!value || reduced) return;
    reduced = true;
    notifySplashReady();
    videoEnded = true;
    maybeFinish();
  }

  const abortSplash = () => {
    if (settled) return;
    finish(true);
  };

  function onFailLoad(event, errorCode, errorDescription, validatedURL, isMainFrame) {
    if (!isFatalLoadFailure(errorCode, isMainFrame)) return;
    abortSplash();
  }

  function onMainClosed() {
    abortSplash();
  }

  watchdog = setTimer(abortSplash, LOAD_WATCHDOG_MS);

  mainWin.webContents.on("did-finish-load", onFinishLoad);
  mainWin.webContents.on("did-fail-load", onFailLoad);
  mainWin.on("closed", onMainClosed);
  splash.once("closed", clearTimers);

  return {
    abort: abortSplash,
    setReducedMotion,
    skip,
    notifyBootDone,
    markVideoReady,
    markVideoEnded,
    splashStartedAt,
  };
}

module.exports = { attachSplashLifecycle, BOOT_WAVE_SNIPPET };
