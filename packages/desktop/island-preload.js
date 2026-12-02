"use strict";
// 桌面悬浮岛专用 preload（形态 B）。
// 运行在 sandbox:true + contextIsolation:true 的独立渲染面里，因此**不 require 任何
// 本地模块**，只暴露文档 §7.4 指定的四个方法：
//   onSnapshot(cb)        ← 主进程推脱敏快照
//   setInteractive(bool)  → 主进程切换 setIgnoreMouseEvents（pointerenter/leave）
//   sendAction(action)    → 主进程白名单净化后转给主窗口 web store
//   requestFocus()        → 主进程 setFocusable(true)+focus()，供键盘 Tab/Esc 使用
// 这份桥不得出现在 TRUSTED_CHANNELS：它拿不到 vault/fs/secret/会话等任何能力。
const { contextBridge, ipcRenderer } = require("electron");

const CH_SNAPSHOT = "island:snapshot";
const CH_INTERACTIVE = "island:set-interactive";
const CH_ACTION = "island:action";
const CH_REQUEST_FOCUS = "island:request-focus";

const listeners = new Set();

ipcRenderer.on(CH_SNAPSHOT, (_event, payload) => {
  if (!payload || typeof payload !== "object") return;
  for (const listener of [...listeners]) {
    try {
      listener(payload);
    } catch {
      // 一个订阅者抛错不影响其它订阅者，也不影响主进程继续推快照。
    }
  }
});

function onSnapshot(handler) {
  if (typeof handler !== "function") return () => {};
  listeners.add(handler);
  return () => listeners.delete(handler);
}

function setInteractive(interactive) {
  ipcRenderer.send(CH_INTERACTIVE, interactive === true);
}

function sendAction(action) {
  if (!action || typeof action !== "object") return false;
  ipcRenderer.send(CH_ACTION, action);
  return true;
}

function requestFocus() {
  ipcRenderer.send(CH_REQUEST_FOCUS);
}

contextBridge.exposeInMainWorld(
  "__heming_islandUI",
  Object.freeze({ onSnapshot, setInteractive, sendAction, requestFocus }),
);
