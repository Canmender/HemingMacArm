"use strict";
/**
 * 和鸣 Rust 原生核心桥（heming-native.exe）：
 * - 通过 stdin/stdout JSON Lines 协议调用原生 Office 流式解析与本地加速能力；
 * - 零外部运行时依赖，冷启动 <15ms，替代 5.8MB 前端 officeparser 并为后续原生采集能力提供统一底座。
 */

const { spawn } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { teardownChild } = require("./child-kill");

const ALLOWED_NATIVE_METHODS = new Set([
  "ping",
  "office.extract",
  "office.preview",
  "ocr.batch",
  "crypto.decrypt_sqlite",
  "config.detect",
  "qqnt.sync",
  "wechat.sync",
  "infohub.sync",
  "messages.recent",
  "search",
  "archive.purge",
]);
const METHOD_TIMEOUTS = {
  "infohub.sync": 10 * 60_000,
  "qqnt.sync": 5 * 60_000,
  "wechat.sync": 5 * 60_000,
  "ocr.batch": 2 * 60_000,
};
const DEFAULT_TIMEOUT_MS = 60_000;

function resolveNativeBinary({ isPackaged = false, resourcesPath = process.resourcesPath } = {}) {
  const exeName = process.platform === "win32" ? "heming-native.exe" : "heming-native";
  const candidates = [];
  if (isPackaged && resourcesPath) {
    candidates.push(path.join(resourcesPath, "bin", exeName));
  }
  candidates.push(
    path.resolve(__dirname, "..", "native-core", "target", "release", exeName),
    path.resolve(__dirname, "..", "native-core", "target", "debug", exeName),
  );
  return candidates.find((p) => fs.existsSync(p)) || null;
}

function createNativeBridge(options = {}) {
  let child = null;
  let readyPromise = null;
  let nextId = 1;
  let buffer = "";
  const pending = new Map();

  const rejectAll = (err) => {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(err);
    }
    pending.clear();
  };

  const ensureStarted = () => {
    if (readyPromise) return readyPromise;
    const binPath = resolveNativeBinary(options);
    if (!binPath) {
      return Promise.reject(new Error("未找到 heming-native 原生核心可执行文件"));
    }

    readyPromise = new Promise((resolve, reject) => {
      let settled = false;
      const proc = spawn(binPath, [], {
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
      child = proc;

      const bootTimer = setTimeout(() => {
        if (settled) return;
        settled = true;
        readyPromise = null;
        void teardownChild(proc);
        reject(new Error("heming-native 启动超时"));
      }, 8_000);

      proc.stdout.setEncoding("utf8");
      proc.stdout.on("data", (chunk) => {
        buffer += chunk;
        let idx = buffer.indexOf("\n");
        while (idx !== -1) {
          const line = buffer.slice(0, idx).trim();
          buffer = buffer.slice(idx + 1);
          idx = buffer.indexOf("\n");
          if (!line) continue;
          let msg;
          try {
            msg = JSON.parse(line);
          } catch {
            continue;
          }
          if (msg.event === "hello" && !settled) {
            settled = true;
            clearTimeout(bootTimer);
            resolve();
            continue;
          }
          if (msg.id !== undefined && pending.has(msg.id)) {
            const entry = pending.get(msg.id);
            pending.delete(msg.id);
            clearTimeout(entry.timer);
            if (msg.ok) entry.resolve(msg.result);
            else entry.reject(new Error(msg.error?.message || "原生核心调用失败"));
          }
        }
      });

      proc.on("error", (err) => {
        clearTimeout(bootTimer);
        child = null;
        readyPromise = null;
        if (!settled) {
          settled = true;
          reject(err);
        }
        rejectAll(err);
      });

      proc.on("exit", () => {
        clearTimeout(bootTimer);
        child = null;
        readyPromise = null;
        buffer = "";
        const err = new Error("heming-native 进程已退出");
        if (!settled) {
          settled = true;
          reject(err);
        }
        rejectAll(err);
      });
    });

    return readyPromise;
  };

  async function call(method, params = {}) {
    if (typeof method !== "string" || !ALLOWED_NATIVE_METHODS.has(method)) {
      throw new Error(`不允许调用的原生方法：${String(method)}`);
    }
    await ensureStarted();
    if (!child || !child.stdin.writable) {
      throw new Error("heming-native 通道不可用");
    }
    const id = nextId++;
    const timeoutMs = METHOD_TIMEOUTS[method] ?? DEFAULT_TIMEOUT_MS;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`原生方法超时：${method}`));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      child.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
    });
  }

  function dispose() {
    if (!child) return Promise.resolve();
    const proc = child;
    child = null;
    readyPromise = null;
    try {
      if (proc.stdin.writable) proc.stdin.write(`${JSON.stringify({ id: 0, method: "shutdown", params: {} })}\n`);
    } catch {
      /* 忽略关闭写入错误 */
    }
    return teardownChild(proc, { killDelayMs: 500 });
  }

  return {
    available: () => Boolean(resolveNativeBinary(options)),
    call,
    dispose,
  };
}

module.exports = {
  ALLOWED_NATIVE_METHODS,
  createNativeBridge,
  resolveNativeBinary,
};
