"use strict";
/**
 * macOS 数据根（platform/darwin/data-root.js）
 *
 * App Bundle 内部严格只读：写文件不仅会失败，还会破坏代码签名让应用直接起不来。
 * 因此 macOS 下所有数据强制落在 Electron userData（~/Library/Application Support/Heming），
 * 缓存与日志分别落 Caches / Logs。HEMING_DATA_ROOT 仅作为开发调试覆盖口保留。
 */
const nodeOs = require("node:os");
const nodePath = require("node:path");
const { isInside } = require("./paths");

/** 从可执行文件路径向上找 .app 包根；找不到返回空串。 */
function appBundleRoot(execPath, pathImpl = nodePath) {
  if (typeof execPath !== "string" || !execPath) return "";
  let current = pathImpl.resolve(execPath);
  for (;;) {
    if (current.endsWith(".app")) return current;
    const parent = pathImpl.dirname(current);
    if (parent === current) return "";
    current = parent;
  }
}

/** 目录是否位于 .app 包内部（含包根本身）。 */
function isInsideAppBundle(dir, execPath, pathImpl = nodePath) {
  if (!dir || !execPath) return false;
  const bundle = appBundleRoot(execPath, pathImpl);
  if (!bundle) return false;
  const target = pathImpl.resolve(dir);
  return target === bundle || isInside(bundle, target, pathImpl);
}

/**
 * 解析 macOS 数据根。
 * @param {{env?:object, userData?:string, execPath?:string, isPackaged?:boolean, pathImpl?:object}} [options]
 * @returns {string} 空串表示保持 Electron 默认 userData
 */
function resolveDataRoot(options = {}) {
  const env = options.env || process.env;
  const pathImpl = options.pathImpl || nodePath;
  const override = env.HEMING_DATA_ROOT;
  if (typeof override === "string" && override.trim()) return pathImpl.resolve(override.trim());
  const userData = options.userData;
  if (typeof userData !== "string" || !userData.trim()) return "";
  const resolved = pathImpl.resolve(userData.trim());
  // 即便调用方误传了 .app 内部路径，也要兜住——绝不能让写入破签。
  if (isInsideAppBundle(resolved, options.execPath || env.HEMING_EXEC_PATH, pathImpl)) return "";
  return resolved;
}

/** 缓存 / 日志根目录：macOS 约定不塞进 Application Support。 */
function resolveAuxRoot(kind, options = {}) {
  const env = options.env || process.env;
  const pathImpl = options.pathImpl || nodePath;
  const overrideKey = kind === "cache" ? "HEMING_CACHE_ROOT" : "HEMING_LOG_ROOT";
  const override = env[overrideKey];
  if (typeof override === "string" && override.trim()) return pathImpl.resolve(override.trim());
  const home = options.home || (nodeOs.homedir ? nodeOs.homedir() : env.HOME || "");
  if (!home) return "";
  const folder = kind === "cache" ? "Caches" : "Logs";
  return pathImpl.join(pathImpl.resolve(home), "Library", folder, "Heming");
}

module.exports = {
  appBundleRoot,
  isInsideAppBundle,
  resolveDataRoot,
  resolveAuxRoot,
};