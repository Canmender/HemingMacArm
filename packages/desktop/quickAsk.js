"use strict";
// REQ-023 · Quick Ask 浮窗专用 preload。
// sandbox: true 下 preload 只能用 electron 的 contextBridge / ipcRenderer，
// 所以这个文件刻意不 require 任何本地模块。
//
// 这是**最小白名单桥**：只有「提问 / 收结果 / 转入主会话 / 关闭」四个能力。
// 浮窗拿不到 vault/fs/secret/会话等任何本地能力——检索在【主窗口】完成：
//   ask()        -> quickask:query    -> 主进程 -> quickask:request -> 主窗口 preload
//   onResults()  <- quickask:results  <- 主进程 <- quickask:results <- 主窗口 preload
//   transfer()   -> quickask:transfer -> 主进程 -> quickask:to-main -> 主窗口 preload
//   close()      -> quickask:close    -> 主进程隐藏浮窗
const { contextBridge, ipcRenderer } = require("electron");

const CH_QUERY = "quickask:query";
const CH_RESULTS = "quickask:results";
const CH_TRANSFER = "quickask:transfer";
const CH_CLOSE = "quickask:close";
const CH_GET_SHORTCUT = "quickask:getShortcut";

const pending = new Map();
const resultListeners = new Set();
let sequence = 0;

function notify(payload) {
  for (const listener of [...resultListeners]) {
    try {
      listener(payload);
    } catch {
      // 一个订阅者抛错不能影响其它订阅者，更不能影响 ask() 的 Promise。
    }
  }
}

ipcRenderer.on(CH_RESULTS, (_event, payload) => {
  if (!payload || typeof payload !== "object") return;
  notify(payload);
  const requestId = payload.requestId;
  if (typeof requestId !== "string") return;
  const entry = pending.get(requestId);
  if (!entry) return;
  pending.delete(requestId);
  clearTimeout(entry.timer);
  entry.resolve(payload);
});

/**
 * 提问并等待结果。options.scope：「all」（默认，全部知识库）或「current」（本库）。
 * 范围只是随请求带上，真正的过滤在主窗口 web 侧（浮窗拿不到 vault 身份）。
 */
function ask(question, options) {
  const text = String(question ?? "").trim().slice(0, 2000);
  const scope = options && options.scope === "current" ? "current" : "all";
  if (!text) {
    return Promise.resolve({ requestId: "", question: "", scope, hits: [], error: "请输入问题" });
  }
  const requestId = `qa-${Date.now().toString(36)}-${(++sequence).toString(36)}`;
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      if (!pending.delete(requestId)) return;
      resolve({ requestId, question: text, scope, hits: [], error: "检索超时，请重试" });
    }, 30000);
    pending.set(requestId, { resolve, timer });
    ipcRenderer.send(CH_QUERY, { requestId, question: text, scope });
  });
}

function onResults(handler) {
  if (typeof handler !== "function") return () => {};
  resultListeners.add(handler);
  return () => resultListeners.delete(handler);
}

/** 把当前问题（以及用户选中的检索片段）交回主会话。 */
function transfer(question, hit) {
  const text = String(question ?? "").trim().slice(0, 2000);
  if (!text) return false;
  const selected =
    hit && typeof hit === "object"
      ? {
          id: String(hit.id ?? ""),
          rel: String(hit.rel ?? ""),
          line: Number.isFinite(hit.line) ? hit.line : undefined,
          page: Number.isFinite(hit.page) ? hit.page : undefined,
          heading: typeof hit.heading === "string" ? hit.heading : undefined,
          snippet: String(hit.snippet ?? "").slice(0, 4000),
          score: Number.isFinite(hit.score) ? hit.score : undefined,
        }
      : null;
  ipcRenderer.send(CH_TRANSFER, {
    question: text,
    // web 侧 quickAskBridge.ts 的 onTransfer 契约是 { question, hits }。
    hits: selected ? [selected] : [],
  });
  return true;
}

function close() {
  ipcRenderer.send(CH_CLOSE);
}

function getShortcut() {
  return ipcRenderer.invoke(CH_GET_SHORTCUT);
}

contextBridge.exposeInMainWorld(
  "__heming_quickAskUI",
  Object.freeze({ ask, onResults, transfer, close, getShortcut }),
);
