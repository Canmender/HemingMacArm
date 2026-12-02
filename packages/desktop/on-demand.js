"use strict";
/**
 * 按需下载通用件（REQ-014 / REQ-015）。
 *
 * 基础安装包不再携带 Bun / uv / 浏览器驱动这些大块二进制；首次真正用到时由这个
 * 模块把它们拉到用户可写目录（`userData/bin`）。下载具备：
 *   - SHA-256 校验（与构建脚本 / 上游校验和一致，不符即重试）；
 *   - 超时（AbortController，默认 180 秒）；
 *   - 进度回调（progress({downloaded, total, percent})）；
 *   - 重试（默认 3 次，指数退避）；
 *   - 原子落盘（*.part → 目标名），失败不留下半成品。
 *
 * 所有 I/O、fetch、子进程都通过 options 注入，便于 node:test 用内存 fs / 假 fetch 单测。
 */

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { spawnSync } = require("node:child_process");

const DEFAULT_TIMEOUT_MS = 180_000;
const DEFAULT_RETRIES = 3;

/** 镜像列表：环境变量里用逗号/分号分隔，按顺序尝试。 */
function mirrorList(value, fallback) {
  const parts = String(value || "")
    .split(/[,;\s]+/)
    .map((s) => s.trim().replace(/\/$/, ""))
    .filter(Boolean);
  return parts.length ? parts : [fallback.replace(/\/$/, "")];
}

/**
 * 下载并校验一个文件。
 * @param {{url:string, sha256:string, dest:string, timeoutMs?:number, retries?:number,
 *          progress?:(info:{downloaded:number,total:number,percent:number|null})=>void,
 *          log?:(line:string)=>void, fetchImpl?:Function, fsImpl?:typeof fs,
 *          now?:()=>number, sleep?:()=>Promise<void>}} options
 * @returns {Promise<string>} 落盘路径
 */
async function downloadVerified({
  url,
  sha256,
  dest,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  retries = DEFAULT_RETRIES,
  progress = () => {},
  log = () => {},
  fetchImpl,
  fsImpl = fs,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
}) {
  const doFetch = typeof fetchImpl === "function" ? fetchImpl : globalThis.fetch;
  if (typeof doFetch !== "function") throw new Error("没有可用的 fetch（需要 Node 18+ / Electron 内置 Node）");
  if (!/^[0-9a-f]{64}$/i.test(sha256 || "")) throw new Error(`无效的 SHA-256：${sha256}`);

  const io = fsImpl;
  io.mkdirSync(path.dirname(dest), { recursive: true });
  const part = `${dest}.part`;
  let lastError;

  for (let attempt = 1; attempt <= retries; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error("下载超时")), timeoutMs);
    let fd = null;
    try {
      const response = await doFetch(url, { signal: controller.signal, redirect: "follow" });
      if (!response || response.ok === false) {
        throw new Error(`HTTP ${response ? response.status : "无响应"}`);
      }
      const totalRaw = Number(response.headers && response.headers.get("content-length"));
      const total = Number.isFinite(totalRaw) && totalRaw > 0 ? totalRaw : null;
      const hash = crypto.createHash("sha256");
      let downloaded = 0;
      fd = io.openSync(part, "w");
      if (response.body && typeof response.body.getReader === "function") {
        const reader = response.body.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          const chunk = Buffer.from(value);
          hash.update(chunk);
          io.writeSync(fd, chunk, 0, chunk.length, null);
          downloaded += chunk.length;
          progress({ downloaded, total, percent: total ? Math.min(100, Math.round((downloaded * 100) / total)) : null });
        }
      } else if (typeof response.arrayBuffer === "function") {
        const chunk = Buffer.from(await response.arrayBuffer());
        hash.update(chunk);
        io.writeSync(fd, chunk, 0, chunk.length, null);
        downloaded += chunk.length;
        progress({ downloaded, total, percent: total ? 100 : null });
      } else {
        throw new Error("下载响应没有可读 body");
      }
      io.closeSync(fd);
      fd = null;

      const got = hash.digest("hex");
      if (got.toLowerCase() !== sha256.toLowerCase()) {
        throw new Error(`SHA-256 校验不符：期望 ${sha256}，实际 ${got}`);
      }
      io.renameSync(part, dest);
      log(`[on-demand] 已下载并校验 ${path.basename(dest)}（${(downloaded / 1048576).toFixed(1)} MB）`);
      return dest;
    } catch (err) {
      if (fd !== null) {
        try { io.closeSync(fd); } catch { /* ignore */ }
      }
      try { io.rmSync(part, { force: true }); } catch { /* ignore */ }
      lastError = err;
      log(`[on-demand] 第 ${attempt}/${retries} 次下载失败：${err && err.message ? err.message : String(err)}`);
      if (attempt < retries && sleep) await sleep(500 * 2 ** (attempt - 1));
    } finally {
      clearTimeout(timer);
    }
  }
  throw new Error(`下载失败（已重试 ${retries} 次）：${lastError && lastError.message ? lastError.message : String(lastError)}`);
}

/** 解压 zip 到目录，并返回其中第一个匹配 exeName 的文件。 */
function extractZip({ zip, dir, exeName, fsImpl = fs, spawnImpl = spawnSync, log = () => {} }) {
  const io = fsImpl;
  io.mkdirSync(dir, { recursive: true });
  const r = spawnImpl("tar", ["-xf", zip, "-C", dir], { stdio: "ignore" });
  if (r.error || r.status !== 0) {
    throw new Error(`解压失败：${r.error ? r.error.message : `tar exit ${r.status}`}`);
  }
  const find = (current) => {
    for (const entry of io.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        const hit = find(full);
        if (hit) return hit;
      } else if (entry.name === exeName) return full;
    }
    return null;
  };
  const exe = find(dir);
  if (!exe) throw new Error(`解压后找不到 ${exeName}`);
  log(`[on-demand] 解压得到 ${exeName}`);
  return exe;
}

module.exports = { DEFAULT_TIMEOUT_MS, DEFAULT_RETRIES, mirrorList, downloadVerified, extractZip };
