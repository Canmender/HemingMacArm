"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { attachSplashLifecycle, BOOT_WAVE_SNIPPET } = require("./splash-lifecycle");
const { GAP_MS, LOAD_WATCHDOG_MS, ERR_ABORTED } = require("./splash-config");

// 真实驱动 splash-lifecycle.js（注入假窗口 + 假计时器），覆盖关闭时机与启动信号的所有路径。

/** 极简 EventEmitter：只实现本项目用到的方法。 */
function emitter() {
  const map = new Map();
  return {
    on(ev, fn) {
      if (!map.has(ev)) map.set(ev, new Set());
      map.get(ev).add(fn);
      return this;
    },
    once(ev, fn) {
      const wrap = (...args) => {
        this.removeListener(ev, wrap);
        fn(...args);
      };
      return this.on(ev, wrap);
    },
    removeListener(ev, fn) {
      const set = map.get(ev);
      if (set) set.delete(fn);
      return this;
    },
    listenerCount(ev) {
      return map.get(ev) ? map.get(ev).size : 0;
    },
    emit(ev, ...args) {
      for (const fn of [...(map.get(ev) || [])]) fn(...args);
    },
  };
}

function fakeWebContents() {
  const wc = {
    ...emitter(),
    destroyed: false,
    jsCalls: [],
    isDestroyed() {
      return wc.destroyed;
    },
    executeJavaScript(src) {
      wc.jsCalls.push(src);
      return Promise.resolve();
    },
  };
  return wc;
}

function fakeWindow() {
  const win = {
    ...emitter(),
    webContents: fakeWebContents(),
    destroyed: false,
    visible: false,
    showCalls: 0,
    isDestroyed() {
      return win.destroyed;
    },
    isVisible() {
      return win.visible;
    },
    show() {
      win.showCalls++;
      win.visible = true;
    },
    getBounds() {
      return { x: 0, y: 0, width: 1280, height: 840 };
    },
  };
  return win;
}

function fakeSplash() {
  const s = {
    ...emitter(),
    destroyed: false,
    visible: false,
    closeCalls: 0,
    isDestroyed() {
      return s.destroyed;
    },
    show() {
      s.visible = true;
    },
    close() {
      if (s.destroyed) return;
      s.closeCalls++;
      s.destroyed = true;
      s.emit("closed");
    },
  };
  return s;
}

/** 假计时器队列：advance(ms) 按到期顺序执行回调。 */
function fakeClock() {
  let now = 0;
  let seq = 0;
  const pending = new Map();
  return {
    now: () => now,
    setTimer(fn, ms) {
      const id = ++seq;
      pending.set(id, { fn, at: now + ms });
      return id;
    },
    clearTimer(id) {
      pending.delete(id);
    },
    pendingCount: () => pending.size,
    advance(ms) {
      const target = now + ms;
      for (;;) {
        let nextId = null;
        let nextAt = Infinity;
        for (const [id, t] of pending) {
          if (t.at <= target && t.at < nextAt) {
            nextAt = t.at;
            nextId = id;
          }
        }
        if (nextId === null) break;
        const t = pending.get(nextId);
        pending.delete(nextId);
        now = t.at;
        t.fn();
      }
      now = target;
    },
  };
}

/** 建好一套假环境并完成接线。reducedMotion 可选（默认关闭）。 */
function setup(opts = {}) {
  const clock = fakeClock();
  const mainWin = fakeWindow();
  const splash = fakeSplash();
  const lifecycle = attachSplashLifecycle({
    splash,
    mainWin,
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    reducedMotion: opts.reducedMotion === true,
    onBootDone: opts.onBootDone,
    onSplashReady: opts.onSplashReady,
  });
  return { clock, mainWin, splash, lifecycle };
}

test("首帧未加载且视频未结束时：既不提前关 splash，也不提前发信号", () => {
  const { mainWin, splash } = setup();
  assert.equal(splash.destroyed, false);
  assert.deepEqual(mainWin.webContents.jsCalls, []);
});

test("主窗口已加载但视频未结束：继续等待真实 ended", () => {
  const { clock, mainWin, splash } = setup();
  mainWin.webContents.emit("did-finish-load");
  clock.advance(10_000);
  assert.equal(splash.destroyed, false, "不能按旧时间轴盲关");
  assert.equal(mainWin.visible, false);
});

test("视频先结束、主窗口后加载：两个条件齐备后保留 GAP_MS 再收尾", () => {
  const { clock, mainWin, splash, lifecycle } = setup();
  lifecycle.markVideoEnded();
  assert.equal(splash.destroyed, false, "主窗口未 ready 时不能露出白底");
  mainWin.webContents.emit("did-finish-load");
  clock.advance(GAP_MS - 1);
  assert.equal(splash.destroyed, false);
  clock.advance(1);
  assert.equal(splash.destroyed, true);
  assert.equal(mainWin.visible, true);
  assert.deepEqual(mainWin.webContents.jsCalls, [BOOT_WAVE_SNIPPET]);
});

test("主窗口先加载、视频后结束：ended 到达后才开始收尾", () => {
  const { clock, mainWin, splash, lifecycle } = setup();
  mainWin.webContents.emit("did-finish-load");
  clock.advance(3_000);
  assert.equal(splash.destroyed, false);
  lifecycle.markVideoEnded();
  clock.advance(GAP_MS);
  assert.equal(splash.destroyed, true);
  assert.equal(mainWin.webContents.jsCalls.length, 1);
});

test("视频 ready 会通知外层显示 splash，但不会提前关闭", () => {
  let ready = 0;
  const { mainWin, splash, lifecycle } = setup({ onSplashReady: () => ready++ });
  lifecycle.markVideoReady();
  lifecycle.markVideoReady();
  assert.equal(ready, 1, "ready 幂等");
  assert.equal(splash.destroyed, false);
  assert.deepEqual(mainWin.webContents.jsCalls, []);
});

test("12s 看门狗：两端都卡住时仍能露出主窗口并揭开 BootWave", () => {
  const { clock, mainWin, splash } = setup();
  clock.advance(LOAD_WATCHDOG_MS - 1);
  assert.equal(splash.destroyed, false);
  clock.advance(1);
  assert.equal(splash.destroyed, true);
  assert.equal(mainWin.visible, true);
  assert.deepEqual(mainWin.webContents.jsCalls, [BOOT_WAVE_SNIPPET]);
});

test("主 frame 加载失败与主窗口关闭：立即收尾", () => {
  const first = setup();
  first.mainWin.webContents.emit("did-fail-load", {}, -105, "NAME_NOT_RESOLVED", "x", true);
  assert.equal(first.splash.destroyed, true);
  assert.equal(first.mainWin.visible, true);

  const second = setup();
  second.mainWin.emit("closed");
  assert.equal(second.splash.destroyed, true);
  assert.equal(second.mainWin.webContents.jsCalls.length, 1);
});

test("子 frame 失败 / ERR_ABORTED 不误伤 splash", () => {
  const { mainWin, splash } = setup();
  mainWin.webContents.emit("did-fail-load", {}, -105, "x", "x", false);
  assert.equal(splash.destroyed, false);
  mainWin.webContents.emit("did-fail-load", {}, ERR_ABORTED, "aborted", "x", true);
  assert.equal(splash.destroyed, false);
});

test("用户按 Esc 跳过：立即关闭、露出主窗口并触发声波段", () => {
  const { mainWin, splash, lifecycle } = setup();
  lifecycle.skip();
  assert.equal(splash.destroyed, true);
  assert.equal(mainWin.visible, true);
  assert.deepEqual(mainWin.webContents.jsCalls, [BOOT_WAVE_SNIPPET]);
});

test("减弱动态：不等待视频，加载完即收尾", () => {
  const { clock, mainWin, splash } = setup({ reducedMotion: true });
  mainWin.webContents.emit("did-finish-load");
  clock.advance(0);
  assert.equal(splash.destroyed, true);
  assert.equal(mainWin.webContents.jsCalls.length, 1);
});

test("运行中切到减弱动态：就地结束等待并收尾", () => {
  const { clock, mainWin, splash, lifecycle } = setup();
  mainWin.webContents.emit("did-finish-load");
  lifecycle.setReducedMotion(true);
  clock.advance(0);
  assert.equal(splash.destroyed, true);
});

test("重载与兜底路径：splash 关闭后每次 did-finish-load 都重发启动信号", () => {
  const { mainWin, splash } = setup();
  mainWin.webContents.emit("did-finish-load");
  mainWin.webContents.emit("did-fail-load", {}, -105, "x", "x", true);
  assert.equal(splash.destroyed, true);
  assert.equal(mainWin.webContents.jsCalls.length, 1);

  mainWin.webContents.emit("did-finish-load");
  mainWin.webContents.emit("did-finish-load");
  assert.equal(mainWin.webContents.jsCalls.length, 3);
  assert.equal(splash.closeCalls, 1);
});

test("onBootDone 在正常 / 跳过 / 兜底路径只回调一次", () => {
  let calls = 0;
  const { clock, mainWin, splash, lifecycle } = setup({ onBootDone: () => calls++ });
  mainWin.webContents.emit("did-finish-load");
  lifecycle.markVideoEnded();
  clock.advance(GAP_MS);
  assert.equal(calls, 1);
  lifecycle.skip();
  lifecycle.notifyBootDone();
  assert.equal(calls, 1);
  assert.equal(splash.closeCalls, 1);
});
