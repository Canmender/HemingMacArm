"use strict";
/**
 * 灵动岛桌面状态机（island-bridge.js）单测。
 *
 * 用假窗口 + 假屏幕/光标把「显示/穿透/换屏/动作转发」跑到毫秒级断言：
 * 焦点状态机、auto-handoff 克制、穿透兜底、跨屏 150ms 接力都是文档 03 §9 P2 的验收项。
 */
const test = require("node:test");
const assert = require("node:assert/strict");

const { createIslandBridge, normalizePreferences, CURSOR_POLL_MS } = require("./island-bridge");
const { ISLAND_CANVAS_WIDTH, ISLAND_HANDOFF_MS } = require("./island-window");

const flush = () => new Promise((resolve) => setImmediate(resolve));

function makeEnv(overrides = {}) {
  const calls = {
    created: 0,
    bounds: [],
    ignore: [],
    focusable: [],
    showInactive: 0,
    hide: 0,
    focused: 0,
    contentProtection: [],
    snapshots: [],
    toMain: [],
    focusMain: [],
    intervals: [],
    cleared: [],
  };
  const state = {
    mainFocused: overrides.mainFocused !== false,
    mainMinimized: overrides.mainMinimized === true,
    mainVisible: overrides.mainVisible !== false,
    splashVisible: overrides.splashVisible === true,
    cursor: overrides.cursor || { x: 100, y: 100 },
    now: overrides.now ?? 1000,
  };
  const displays = overrides.displays || [{ id: "primary", workArea: { x: 0, y: 0, width: 1920, height: 1040 } }];

  const mainWindow = {
    isDestroyed: () => false,
    isFocused: () => state.mainFocused,
    isMinimized: () => state.mainMinimized,
    isVisible: () => state.mainVisible,
  };

  const win = {
    destroyed: false,
    isDestroyed() {
      return this.destroyed;
    },
    on(event, handler) {
      if (event === "blur") this.blurHandler = handler;
    },
    once(event, handler) {
      if (event === "closed") this.closedHandler = handler;
    },
    destroy() {
      this.destroyed = true;
      if (this.closedHandler) this.closedHandler();
    },
  };

  const bridge = createIslandBridge({
    getMainWindow: () => mainWindow,
    createIslandWindow: () => {
      calls.created += 1;
      return win;
    },
    loadWindow: () => Promise.resolve(),
    showInactive: () => {
      calls.showInactive += 1;
    },
    hide: () => {
      calls.hide += 1;
    },
    isVisible: () => false,
    setBounds: (_win, bounds) => calls.bounds.push(bounds),
    setIgnoreMouseEvents: (_win, ignore) => calls.ignore.push(ignore),
    setFocusable: (_win, focusable) => calls.focusable.push(focusable),
    focusWindow: () => {
      calls.focused += 1;
    },
    setContentProtection: (_win, enabled) => calls.contentProtection.push(enabled),
    isSplashVisible: () => state.splashVisible,
    sendSnapshot: (_win, snapshot) => calls.snapshots.push(snapshot),
    sendToMain: (channel, payload) => {
      calls.toMain.push({ channel, payload });
      return true;
    },
    focusMainWindow: (action) => calls.focusMain.push(action),
    getDisplays: () => displays,
    getCursorPoint: () => state.cursor,
    setInterval: (fn, ms) => {
      calls.intervals.push({ fn, ms });
      return 1;
    },
    clearInterval: (id) => calls.cleared.push(id),
    now: () => state.now,
    log: () => {},
  });

  return { bridge, calls, state, win, displays };
}

function compactSnapshot(overrides = {}) {
  return {
    presentation: "compact",
    theme: "dark",
    primary: {
      id: "turn-progress:c1",
      kind: "turn-progress",
      tone: "accent",
      label: "正在执行 file_grep",
      trailing: "第 3 轮 · 18s",
    },
    queuedCount: 0,
    ...overrides,
  };
}

test("normalizePreferences：非法值退回默认（auto-handoff / 不加密）", () => {
  assert.deepEqual(normalizePreferences(null), { desktopMode: "auto-handoff", contentProtection: false, showWhenDormant: true });
  assert.deepEqual(normalizePreferences({ desktopMode: "evil", contentProtection: "yes" }), {
    desktopMode: "auto-handoff",
    contentProtection: false,
    showWhenDormant: true,
  });
  assert.deepEqual(normalizePreferences({ desktopMode: "always-on", contentProtection: true }), {
    desktopMode: "always-on",
    contentProtection: true,
    showWhenDormant: true,
  });
});

test("start 只装光标轮询，dormant 不建渲染进程（懒建窗）", async () => {
  const { bridge, calls } = makeEnv();
  bridge.start();
  assert.equal(calls.intervals.length, 1);
  assert.equal(calls.intervals[0].ms, CURSOR_POLL_MS);
  assert.equal(calls.created, 0);

  assert.equal(bridge.syncSnapshot({ presentation: "dormant" }), true);
  await flush();
  assert.equal(calls.created, 0);
  assert.equal(calls.showInactive, 0);
});

test("主窗可见未最小化时哪怕失焦或 always-on 也不显示桌面岛；最小化/托盘才显示", async () => {
  const env = makeEnv({ mainFocused: true });
  env.bridge.setPreferences({ desktopMode: "always-on" });
  assert.equal(env.bridge.syncSnapshot(compactSnapshot()), true);
  await flush();
  assert.equal(env.calls.created, 0);
  assert.equal(env.calls.showInactive, 0);

  // 仅失焦但窗口仍可见未最小化 -> 不显示桌面岛
  env.state.mainFocused = false;
  env.bridge.refresh();
  await flush();
  assert.equal(env.calls.created, 0);

  // 最小化后才显示桌面岛
  env.state.mainMinimized = true;
  env.bridge.refresh();
  await flush();

  assert.equal(env.calls.created, 1);
  assert.equal(env.calls.showInactive, 1);
  assert.equal(env.calls.bounds.length, 1);
  assert.equal(env.calls.bounds[0].x, Math.round((1920 - ISLAND_CANVAS_WIDTH) / 2));
  assert.equal(env.calls.bounds[0].y, 8);
  assert.equal(env.calls.snapshots.length, 1);
  assert.equal(env.calls.snapshots[0].primary.kind, "turn-progress");
  // 新出现的岛默认穿透 + 不可聚焦（杜绝幽灵遮挡）。
  assert.equal(env.calls.ignore.at(-1), true);
  assert.equal(env.calls.focusable.at(-1), false);

  const state = env.bridge.getState();
  assert.equal(state.windowCreated, true);
  assert.equal(state.visible, true);
  assert.equal(state.handoffSlaMs, ISLAND_HANDOFF_MS);
});

test("主窗最小化/隐藏到托盘时显示桌面岛；开屏期不显示，开屏关闭后接管", async () => {
  const env = makeEnv({ mainFocused: true, mainMinimized: false, mainVisible: false, splashVisible: true });
  env.bridge.syncSnapshot(compactSnapshot());
  await flush();
  assert.equal(env.calls.created, 0);

  // 开屏关闭后，主窗仍在托盘隐藏态 -> 桌面岛显示
  env.state.splashVisible = false;
  env.bridge.refresh();
  await flush();
  assert.equal(env.calls.created, 1);
  assert.equal(env.calls.showInactive, 1);

  // 恢复主窗到前台 -> 隐藏桌面岛
  env.state.mainVisible = true;
  env.state.mainFocused = true;
  env.bridge.refresh();
  await flush();
  assert.equal(env.calls.hide, 1);

  // 最小化主窗 -> 重新显示桌面岛
  env.state.mainMinimized = true;
  env.bridge.refresh();
  await flush();
  assert.equal(env.calls.showInactive, 2);
});

test("auto-handoff：主窗可见未最小化不显示，最小化后 refresh 才接管", async () => {
  const env = makeEnv({ mainFocused: true });
  env.bridge.syncSnapshot(compactSnapshot());
  await flush();
  assert.equal(env.calls.created, 0);

  env.state.mainMinimized = true;
  env.bridge.refresh();
  await flush();
  assert.equal(env.calls.created, 1);
  assert.equal(env.calls.showInactive, 1);

  // 还原窗口：隐藏并复位穿透/焦点。
  env.state.mainMinimized = false;
  env.state.mainFocused = true;
  env.bridge.refresh();
  await flush();
  assert.equal(env.calls.hide, 1);
});

test("off 模式即使最小化也不建窗", async () => {
  const env = makeEnv({ mainMinimized: true });
  env.bridge.setPreferences({ desktopMode: "off" });
  env.bridge.syncSnapshot(compactSnapshot());
  await flush();
  assert.equal(env.calls.created, 0);
});

test("setInteractive：只在可见时生效，收回时强制不可聚焦", async () => {
  const env = makeEnv({ mainMinimized: true });
  assert.equal(env.bridge.setInteractive(true), false); // 还没显示

  env.bridge.syncSnapshot(compactSnapshot());
  await flush();

  assert.equal(env.bridge.setInteractive(true), true);
  assert.equal(env.calls.ignore.at(-1), false);

  assert.equal(env.bridge.setInteractive(false), true);
  assert.equal(env.calls.ignore.at(-1), true);
  assert.equal(env.calls.focusable.at(-1), false);

  // 幂等：重复设置同一值不再动窗口
  const before = env.calls.ignore.length;
  assert.equal(env.bridge.setInteractive(false), true);
  assert.equal(env.calls.ignore.length, before);
});

test("requestFocus：放行鼠标 + 可聚焦 + 聚焦窗口", async () => {
  const env = makeEnv({ mainMinimized: true });
  assert.equal(env.bridge.requestFocus(), false);

  env.bridge.syncSnapshot(compactSnapshot());
  await flush();

  assert.equal(env.bridge.requestFocus(), true);
  assert.equal(env.calls.ignore.at(-1), false);
  assert.equal(env.calls.focusable.at(-1), true);
  assert.equal(env.calls.focused, 1);
});

test("receiveAction：净化后转发给主窗，动作后收回交互", async () => {
  const env = makeEnv({ mainMinimized: true });
  env.bridge.syncSnapshot(compactSnapshot());
  await flush();
  env.bridge.setInteractive(true);

  assert.equal(
    env.bridge.receiveAction({ type: "hitl:decide", requestId: "r1", verdicts: [{ callId: "1", decision: "allow" }] }),
    true,
  );
  assert.equal(env.calls.toMain.length, 1);
  assert.equal(env.calls.toMain[0].channel, "island:remote-action");
  assert.equal(env.calls.toMain[0].payload.type, "hitl:decide");
  assert.equal(env.calls.ignore.at(-1), true); // 点完立即收回穿透

  // 畸形动作不转发
  assert.equal(env.bridge.receiveAction({ type: "evil:run" }), false);
  assert.equal(env.calls.toMain.length, 1);

  // 导航类动作保留交互（用户接下来在主窗里操作）
  env.bridge.setInteractive(true);
  env.bridge.receiveAction({ type: "nav:open-conversation", conversationId: "c1" });
  assert.equal(env.calls.toMain.at(-1).payload.conversationId, "c1");
  assert.equal(env.calls.ignore.at(-1), false);
});

test("blur 兜底：无论状态都回到不可聚焦 + 全穿透", async () => {
  const env = makeEnv({ mainMinimized: true });
  env.bridge.syncSnapshot(compactSnapshot());
  await flush();
  env.bridge.requestFocus();

  env.win.blurHandler();
  assert.equal(env.calls.ignore.at(-1), true);
  assert.equal(env.calls.focusable.at(-1), false);
});

test("tick：同屏不动窗口，换屏才 setBounds 并记录接力", async () => {
  const env = makeEnv({ mainMinimized: true });
  env.bridge.syncSnapshot(compactSnapshot());
  await flush();
  const firstCount = env.calls.bounds.length;

  env.state.cursor = { x: 600, y: 300 };
  env.bridge._tick();
  assert.equal(env.calls.bounds.length, firstCount);

  env.displays.push({ id: "secondary", workArea: { x: 1920, y: 0, width: 1280, height: 1024 } });
  env.state.cursor = { x: 2400, y: 300 };
  env.bridge._tick();
  assert.equal(env.calls.bounds.length, firstCount + 1);
  assert.equal(env.calls.bounds.at(-1).x, 1920 + Math.round((1280 - ISLAND_CANVAS_WIDTH) / 2));
  assert.equal(env.bridge.getState().lastDisplayId, "secondary");
  assert.equal(env.bridge.getState().lastHandoffAt, 1000);
});

test("暂停/隐藏后 tick 不再定位；stop 清轮询并隐藏", async () => {
  const env = makeEnv({ mainMinimized: true });
  env.bridge.start();
  env.bridge.syncSnapshot(compactSnapshot());
  await flush();
  const boundsBefore = env.calls.bounds.length;

  env.bridge.stop();
  assert.deepEqual(env.calls.cleared, [1]);
  assert.equal(env.calls.hide, 1);

  env.displays.push({ id: "secondary", workArea: { x: 1920, y: 0, width: 1280, height: 1024 } });
  env.state.cursor = { x: 2400, y: 300 };
  env.bridge._tick();
  assert.equal(env.calls.bounds.length, boundsBefore);
});

test("destroy：销毁岛窗（否则 window-all-closed 永远不触发）", async () => {
  const env = makeEnv({ mainMinimized: true });
  env.bridge.syncSnapshot(compactSnapshot());
  await flush();

  env.bridge.destroy();
  assert.equal(env.win.destroyed, true);
  assert.equal(env.bridge.getState().windowCreated, false);
});

test("内容保护偏好透传到窗口（隐私：锁屏/录屏时岛不露出 diff）", async () => {
  const env = makeEnv({ mainMinimized: true });
  env.bridge.setPreferences({ desktopMode: "auto-handoff", contentProtection: true });
  env.bridge.syncSnapshot(compactSnapshot());
  await flush();
  assert.equal(env.calls.contentProtection.at(-1), true);
  env.bridge.setPreferences({ desktopMode: "auto-handoff", contentProtection: false });
  assert.equal(env.calls.contentProtection.at(-1), false);
});

test("syncSnapshot：畸形快照返回 false 且不建窗", async () => {
  const { bridge, calls } = makeEnv();
  assert.equal(bridge.syncSnapshot(null), false);
  assert.equal(bridge.syncSnapshot("nope"), false);
  assert.equal(calls.created, 0);
  assert.equal(bridge.getState().snapshot, null);
});

test("receiveAction：nav:* 导航动作触发 focusMainWindow 恢复并聚焦主工作台", async () => {
  const env = makeEnv({ mainMinimized: true });
  env.bridge.syncSnapshot(compactSnapshot());
  await flush();
  env.bridge.setInteractive(true);

  assert.equal(env.bridge.receiveAction({ type: "nav:open-blueprint" }), true);
  assert.equal(env.calls.toMain.at(-1).payload.type, "nav:open-blueprint");
  assert.equal(env.calls.focusMain.length, 1);
  assert.equal(env.calls.focusMain[0].type, "nav:open-blueprint");
  assert.equal(env.calls.ignore.at(-1), true);
});
