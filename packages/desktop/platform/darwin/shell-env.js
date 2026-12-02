"use strict";
/**
 * Login Shell PATH 注入（platform/darwin/shell-env.js）
 *
 * 从 Finder / Dock 启动的 GUI 应用不会加载 ~/.zshrc / ~/.zprofile，PATH 只有四个
 * 系统目录，node / git / python3 / npx（stdio MCP 全靠它）全部找不到。
 * 这里启动一次 login interactive shell 取 PATH，缓存后合并给 shell-run / mcp-stdio。
 *
 * 依赖全部可注入，Windows 上也能跑单测。
 */
const nodeChild = require("node:child_process");
const nodeFs = require("node:fs");
const nodeOs = require("node:os");
const nodePath = require("node:path");

const DEFAULT_TIMEOUT_MS = 5000;
const DEFAULT_EXTRAS = ["/opt/homebrew/bin", "/usr/local/bin", ".local/bin"];

function splitPath(value, pathImpl = nodePath) {
  return String(value || "")
    .split(pathImpl.delimiter)
    .map((part) => part.trim())
    .filter(Boolean);
}

/** zsh 启动脚本可能往 stdout 打日志；PATH 取最后一行非空输出。 */
function parseLoginPath(stdout) {
  const lines = String(stdout || "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  return lines.length ? lines[lines.length - 1] : "";
}

/** 合并去重：login PATH 优先，其次 brew / 用户本地目录，最后保留 GUI 继承的 PATH。 */
function mergePath(loginPath, currentPath, extras = DEFAULT_EXTRAS, options = {}) {
  const pathImpl = options.pathImpl || nodePath;
  const home = options.home || (nodeOs.homedir ? nodeOs.homedir() : "");
  const expanded = extras.map((entry) => (entry === ".local/bin" && home ? pathImpl.join(home, ".local", "bin") : entry));
  const result = [];
  const seen = new Set();
  for (const group of [loginPath, expanded.join(pathImpl.delimiter), currentPath]) {
    for (const part of splitPath(group, pathImpl)) {
      if (seen.has(part)) continue;
      seen.add(part);
      result.push(part);
    }
  }
  return result.join(pathImpl.delimiter);
}

/**
 * 异步探测 login shell 的 PATH；失败/超时返回 null，绝不阻断主进程启动。
 */
function probeLoginPath(options = {}) {
  const execFile = options.execFile || nodeChild.execFile;
  const shell = options.shell || "/bin/zsh";
  const timeout = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  return new Promise((resolve) => {
    execFile(
      shell,
      ["-ilc", "printf \"%s\" \"$PATH\""],
      { timeout, maxBuffer: 1024 * 1024, env: { ...process.env, ...(options.env || {}) } },
      (err, stdout) => {
        if (err && !options.allowPartial) return resolve(null);
        const value = parseLoginPath(stdout);
        resolve(value || null);
      },
    );
  });
}

/**
 * 带 TTL 与并发合并的 PATH 提供器：多个 IPC 同时请求也只跑一次 login shell。
 */
function createPathResolver(options = {}) {
  const ttlMs = options.ttlMs ?? 60_000;
  const now = options.now || Date.now;
  let cached = null;
  let inFlight = null;

  async function get({ force = false } = {}) {
    const stamp = now();
    if (!force && cached && stamp - cached.at < ttlMs) return cached.value;
    if (inFlight) return inFlight;
    inFlight = probeLoginPath(options)
      .then((value) => {
        cached = { at: now(), value };
        return value;
      })
      .finally(() => {
        inFlight = null;
      });
    return inFlight;
  }

  return {
    get,
    clear() {
      cached = null;
    },
    get cachedValue() {
      return cached ? cached.value : null;
    },
  };
}

/** 生成注入给子进程的环境副本（不改原 env）。 */
function buildChildEnv(options = {}) {
  const env = { ...(options.env || process.env) };
  const loginPath = options.loginPath || "";
  if (!loginPath) return env;
  const pathImpl = options.pathImpl || nodePath;
  const key = pathImpl.delimiter === ";" ? "Path" : "PATH";
  const current = env.PATH || env.Path || "";
  env[key] = mergePath(loginPath, current, options.extras, { pathImpl, home: options.home });
  env.HEMING_LOGIN_PATH = loginPath;
  return env;
}

/**
 * 主进程启动期安装 login PATH：直接改 process.env.PATH，让后续 spawn 的子进程
 * （shell-run / mcp-stdio / stdio MCP）都继承到 brew / node / uv 等路径。
 */
async function installLoginPath(options = {}) {
  const targetEnv = options.targetEnv || process.env;
  const original = targetEnv.PATH || targetEnv.Path || "";
  const resolved = await createPathResolver(options).get();
  if (!resolved) return { ok: false, path: original };
  targetEnv.PATH = mergePath(resolved, original, options.extras, { home: options.home });
  targetEnv.HEMING_LOGIN_PATH = resolved;
  return { ok: true, path: targetEnv.PATH };
}
/** 系统能力诊断：逐项列出常见 CLI 是否能在合并后的 PATH 中找到。 */
function diagnoseShellEnv(options = {}) {
  const pathImpl = options.pathImpl || nodePath;
  const fsImpl = options.fsImpl || nodeFs;
  const pathValue = options.pathValue || "";
  const names = options.required || ["node", "git", "python3", "npx", "uv"];
  const dirs = splitPath(pathValue, pathImpl);
  return names.map((name) => {
    let found = "";
    for (const dir of dirs) {
      const candidate = pathImpl.join(dir, name);
      if (fsImpl.existsSync(candidate)) {
        found = candidate;
        break;
      }
    }
    return { name, found, ok: !!found };
  });
}

module.exports = {
  DEFAULT_TIMEOUT_MS,
  DEFAULT_EXTRAS,
  splitPath,
  parseLoginPath,
  mergePath,
  probeLoginPath,
  createPathResolver,
  buildChildEnv,
  installLoginPath,
  diagnoseShellEnv,
};