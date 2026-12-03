"use strict";
/**
 * 桌面悬浮岛（形态 B）的主进程状态机。
 *
 * 职责边界（文档 03 §7.3/§7.4）：
 * - **只镜像**：岛窗口展示的是一份脱敏 `IslandSnapshot`，真正的活动真源在 web 侧
 *   `store/island.ts`。主进程不判断优先级、不攒队列，只做显示/穿透/定位；
 * - 方向严格：`island:sync-snapshot` 只接受主窗口（main.js 里用 secureIpc 收口），
 *   `island:action` 只接受岛窗口（main.js 里用独立 islandIpc 门面收口）；
 * - 交互防死锁：窗口默认 `setIgnoreMouseEvents(true, { forward: true })`，只有指针
 *   进入可见胶囊时才临时放行鼠标；`blur` / 隐藏 / 退回 dormant 时**强制**复位
 *   `setFocusable(false)` + 穿透，杜绝「透明矩形挡住背后 IDE」的幽灵遮挡。
 *
 * 依赖全部注入（与 notify-bridge.js 同风格），这样 node --test 可以用假窗口把
 * 焦点状态机、穿透切换、跨屏接力跑到毫秒级断言，不需要真 Electron。
 */

const {
  ISLAND_HANDOFF_MS,
  DESKTOP_MODES,
  createIslandPlacement,
  sanitizeIslandSnapshot,
  sanitizeIslandAction,
  shouldShowIsland,
} = require("./island-window");
const { cleanText } = require("./notify-bridge");

/** 光标换屏检测周期：留出余量保证「换屏 ≤150ms 落到新屏」。 */
const CURSOR_POLL_MS = 100;

const DEFAULT_PREFERENCES = Object.freeze({
  desktopMode: "auto-handoff",
  contentProtection: false,
});

function normalizePreferences(value) {
  const next = value && typeof value === "object" ? value : {};
  return {
    desktopMode: DESKTOP_MODES.includes(next.desktopMode) ? next.desktopMode : DEFAULT_PREFERENCES.desktopMode,
    contentProtection: next.contentProtection === true,
    showWhenDormant: next.showWhenDormant !== false,
  };
}

/**
 * @param {object} deps
 * @param {() => any} deps.getMainWindow
 * @param {() => any} deps.createIslandWindow 建窗（已带 transparent/focusable:false 等参数）
 * @param {(win: any) => Promise<void>} deps.loadWindow 载入 island.html
 * @param {(win: any) => void} deps.showInactive
 * @param {(win: any) => void} deps.hide
 * @param {(win: any) => boolean} deps.isVisible
 * @param {(win: any, bounds: object) => void} deps.setBounds
 * @param {(win: any, ignore: boolean) => void} deps.setIgnoreMouseEvents
 * @param {(win: any, focusable: boolean) => void} deps.setFocusable
 * @param {(win: any) => void} deps.focusWindow
 * @param {(win: any, enabled: boolean) => void} [deps.setContentProtection]
 * @param {() => boolean} [deps.isSplashVisible]
 * @param {(win: any, snapshot: object) => void} deps.sendSnapshot
 * @param {(channel: string, payload: any) => boolean} deps.sendToMain
 * @param {(action: object) => void} [deps.focusMainWindow]
 * @param {() => any[]} deps.getDisplays
 * @param {() => {x: number, y: number}} deps.getCursorPoint
 * @param {typeof setInterval} deps.setInterval
 * @param {typeof clearInterval} deps.clearInterval
 * @param {() => number} [deps.now]
 * @param {(...args: any[]) => void} [deps.log]
 */
function createIslandBridge(deps) {
  const {
    getMainWindow,
    createIslandWindow,
    loadWindow,
    showInactive,
    hide,
    isVisible,
    setBounds,
    setIgnoreMouseEvents,
    setFocusable,
    focusWindow,
    setContentProtection,
    isSplashVisible,
    sendSnapshot,
    sendToMain,
    focusMainWindow,
    getDisplays,
    getCursorPoint,
    setInterval: setIntervalFn,
    clearInterval: clearIntervalFn,
    now = () => Date.now(),
    log = () => {},
  } = deps || {};

  let win = null;
  let loaded = false;
  let visible = false;
  let interactive = false;
  let snapshot = null;
  let preferences = { ...DEFAULT_PREFERENCES };
  let pollTimer = null;
  let placement = createIslandPlacement();
  let lastHandoffAt = 0;
  let lastDisplayId = null;
  let stopped = false;

  function windowAlive() {
    return !!win && !(typeof win.isDestroyed === "function" && win.isDestroyed());
  }

  function applyContentProtection() {
    if (!windowAlive() || typeof setContentProtection !== "function") return;
    try {
      setContentProtection(win, preferences.contentProtection === true);
    } catch (error) {
      log("[heming] 灵动岛内容保护设置失败：", (error && error.message) || error);
    }
  }

  function ensureWindow() {
    if (windowAlive()) return win;
    stopped = false;
    win = createIslandWindow();
    loaded = false;
    placement = createIslandPlacement();
    if (win && typeof win.once === "function") {
      win.once("closed", () => {
        win = null;
        loaded = false;
        visible = false;
        interactive = false;
      });
      // 用户按 Alt+Tab 切走 / 点了别的应用：立刻收回键盘焦点与鼠标放行，重新穿透。
      win.on("blur", () => handleBlur());
    }
    applyContentProtection();
    let loadPromise = null;
    try {
      loadPromise = loadWindow(win);
    } catch (error) {
      log("[heming] 灵动岛页面加载失败：", (error && error.message) || error);
    }
    Promise.resolve(loadPromise).then(
      () => {
        if (!windowAlive()) return;
        loaded = true;
        if (snapshot) pushSnapshot();
        applyVisibility();
      },
      (error) => log("[heming] 灵动岛页面加载失败：", (error && error.message) || error),
    );
    return win;
  }

  function pushSnapshot() {
    if (!windowAlive() || !loaded || !snapshot) return;
    try {
      sendSnapshot(win, snapshot);
    } catch (error) {
      log("[heming] 灵动岛快照推送失败：", (error && error.message) || error);
    }
  }

  function placeWindow() {
    if (!windowAlive()) return;
    const result = placement.update(getDisplays(), getCursorPoint());
    if (result.bounds) {
      try {
        setBounds(win, result.bounds);
      } catch (error) {
        log("[heming] 灵动岛定位失败：", (error && error.message) || error);
      }
      if (result.displayChanged) lastDisplayId = result.displayId;
    }
  }

  function resetInteraction() {
    if (!windowAlive()) return;
    interactive = false;
    try {
      setFocusable(win, false);
      setIgnoreMouseEvents(win, true);
    } catch (error) {
      log("[heming] 灵动岛收回穿透失败：", (error && error.message) || error);
    }
  }

  function currentMainWindowState() {
    const main = typeof getMainWindow === "function" ? getMainWindow() : null;
    const alive = !!main && !(typeof main.isDestroyed === "function" && main.isDestroyed());
    const visible = alive && (typeof main.isVisible !== "function" || main.isVisible());
    const minimized = alive && typeof main.isMinimized === "function" && main.isMinimized();
    const focused = visible && !minimized && typeof main.isFocused === "function" && main.isFocused();
    const splashVisible = typeof isSplashVisible === "function" && isSplashVisible() === true;
    return {
      focused,
      minimized,
      visible,
      splashVisible,
    };
  }

  function applyVisibility() {
    const mainState = currentMainWindowState();
    const show = shouldShowIsland({
      snapshot,
      preferences,
      mainWindowFocused: mainState.focused,
      mainWindowMinimized: mainState.minimized,
      mainWindowVisible: mainState.visible,
      splashVisible: mainState.splashVisible,
    });
    if (!windowAlive()) {
      // 该展示才建窗；建完由 loadWindow 的 then 回调再进一次这里。
      if (show) ensureWindow();
      return;
    }
    if (show) {
      if (!visible) {
        placeWindow();
        visible = true;
        try {
          showInactive(win);
        } catch (error) {
          log("[heming] 灵动岛显示失败：", (error && error.message) || error);
        }
        // 新出现的岛默认穿透；指针进入胶囊后 island.html 会请求放行。
        resetInteraction();
      }
    } else if (visible) {
      visible = false;
      resetInteraction();
      try {
        hide(win);
      } catch (error) {
        log("[heming] 灵动岛隐藏失败：", (error && error.message) || error);
      }
    }
  }

  function handleBlur() {
    // 失焦兜底：无论当前处于什么状态，都回到「不可聚焦 + 完全穿透」。
    if (!windowAlive()) return;
    resetInteraction();
  }

  function setInteractive(next) {
    if (!windowAlive() || !visible) return false;
    const desired = next === true;
    if (desired === interactive) return true;
    try {
      setIgnoreMouseEvents(win, !desired);
      if (!desired) setFocusable(win, false);
      interactive = desired;
      return true;
    } catch (error) {
      log("[heming] 灵动岛穿透切换失败：", (error && error.message) || error);
      return false;
    }
  }

  function requestFocus() {
    if (!windowAlive() || !visible) return false;
    try {
      setIgnoreMouseEvents(win, false);
      interactive = true;
      setFocusable(win, true);
      focusWindow(win);
      return true;
    } catch (error) {
      log("[heming] 灵动岛聚焦失败：", (error && error.message) || error);
      return false;
    }
  }

  /** 岛窗口 → 主窗口：动作原样转发给 web store 的动作分发器（已白名单净化）。 */
  function receiveAction(rawAction) {
    const action = sanitizeIslandAction(rawAction, cleanText);
    if (!action) return false;
    let delivered = false;
    try {
      delivered = sendToMain("island:remote-action", action) !== false;
    } catch (error) {
      log("[heming] 灵动岛动作转发失败：", (error && error.message) || error);
    }
    if (action.type.startsWith("nav:") && typeof focusMainWindow === "function") {
      try {
        focusMainWindow(action);
      } catch (error) {
        log("[heming] 灵动岛唤起主窗口失败：", (error && error.message) || error);
      }
    }
    // 点完立即收回交互（除非动作本身是让用户继续在主窗里操作）。
    if (action.type !== "nav:open-conversation" && action.type !== "nav:open-team" && action.type !== "model:switch") {
      resetInteraction();
    }
    return delivered;
  }

  function tick() {
    if (stopped || !windowAlive() || !visible) return;
    const result = placement.update(getDisplays(), getCursorPoint());
    if (!result.bounds) return;
    // 只有「换屏」才 setBounds；同屏光标移动不碰窗口，避免 DWM 闪烁。
    if (result.displayChanged) {
      try {
        setBounds(win, result.bounds);
      } catch (error) {
        log("[heming] 灵动岛跨屏接力失败：", (error && error.message) || error);
      }
      lastDisplayId = result.displayId;
      lastHandoffAt = now();
    }
  }

  function start() {
    stopped = false;
    // 懒建窗：dormant（无活动）或「主窗在前台 + auto-handoff」时不该起渲染进程。
    // 窗口只会在 applyVisibility() 判定「确实要展示」时创建，见 ensureWindow()。
    if (!pollTimer && typeof setIntervalFn === "function") {
      pollTimer = setIntervalFn(tick, CURSOR_POLL_MS);
    }
    applyVisibility();
  }

  function stop() {
    stopped = true;
    if (pollTimer !== null && typeof clearIntervalFn === "function") {
      clearIntervalFn(pollTimer);
      pollTimer = null;
    }
    if (windowAlive()) {
      visible = false;
      resetInteraction();
      try {
        hide(win);
      } catch {
        // 退出阶段：窗口可能已在销毁，忽略
      }
    }
  }

  function destroy() {
    stop();
    if (windowAlive()) {
      try {
        win.destroy();
      } catch {
        // 同上
      }
    }
    win = null;
    loaded = false;
  }

  function syncSnapshot(rawSnapshot) {
    const next = sanitizeIslandSnapshot(rawSnapshot, cleanText);
    if (!next) return false;
    snapshot = next;
    if (!windowAlive()) {
      // 没有活动/未开启时不必建窗——省一个渲染进程。
      const mainState = currentMainWindowState();
      if (!shouldShowIsland({
        snapshot,
        preferences,
        mainWindowFocused: mainState.focused,
        mainWindowMinimized: mainState.minimized,
        mainWindowVisible: mainState.visible,
        splashVisible: mainState.splashVisible,
      })) return true;
      ensureWindow();
    }
    pushSnapshot();
    applyVisibility();
    return true;
  }

  function setPreferences(nextPreferences) {
    preferences = normalizePreferences(nextPreferences);
    applyContentProtection();
    applyVisibility();
    return preferences;
  }

  function getState() {
    return {
      windowCreated: windowAlive(),
      loaded,
      visible,
      interactive,
      handoffSlaMs: ISLAND_HANDOFF_MS,
      lastDisplayId,
      lastHandoffAt,
      preferences: { ...preferences },
      snapshot,
    };
  }

  return {
    start,
    stop,
    destroy,
    syncSnapshot,
    setPreferences,
    setInteractive,
    requestFocus,
    receiveAction,
    handleBlur,
    /** 主窗 focus/blur/minimize/restore 时重算可见性（焦点状态机的一部分）。 */
    refresh: applyVisibility,
    handleDisplaysChanged: () => {
      if (visible) placeWindow();
    },
    getState,
    _tick: tick,
  };
}

module.exports = { createIslandBridge, normalizePreferences, CURSOR_POLL_MS, DEFAULT_PREFERENCES };
