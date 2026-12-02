"use strict";
/**
 * macOS 路径归一化（platform/darwin/paths.js）
 *
 * 基准仓的 assertNoSymlinkAncestor 逐段 lstat，遇到任何软链一律拒绝。macOS 自带
 * /tmp -> /private/tmp、/var -> /private/var、/etc -> /private/etc 这类系统软链，
 * 直接照搬会把合法工作区全部误杀。这里改为「先 realpath 归一化，再做包含关系判定」：
 * 系统与用户软链走同一套逻辑，不搞平台特例白名单，也就不会有漏网之鱼。
 *
 * 纯函数 + 可注入 fs/path，Windows 上也能跑单测。
 */
const nodeFs = require("node:fs");
const nodePath = require("node:path");

/** 拒绝 Windows 风格盘符（即便宿主是 macOS，也不能让同一份输入得到相反结论）。 */
function isWindowsAbsolute(value) {
  return typeof value === "string" && /^[a-zA-Z]:(?:[\\/]|$)/.test(value);
}

/**
 * 尽力 realpath：路径不存在时向上找到最近的现存祖先，再把缺失段原样拼回去。
 * 这一步是「尚未创建的子目录里的软链」也能被识别的关键。
 */
function canonicalize(input, fsImpl = nodeFs, pathImpl = nodePath) {
  const abs = pathImpl.resolve(input);
  const parsed = pathImpl.parse(abs);
  const root = parsed.root || pathImpl.sep;
  let canonical = root;
  try {
    canonical = fsImpl.realpathSync(root);
  } catch {
    /* 根始终存在；某些注入的假 fs 不实现它，保留 root 即可 */
  }
  for (const segment of abs.slice(root.length).split(pathImpl.sep).filter(Boolean)) {
    canonical = pathImpl.join(canonical, segment);
    try {
      canonical = fsImpl.realpathSync(canonical);
    } catch (err) {
      if (!err || (err.code !== "ENOENT" && err.code !== "ENOTDIR")) throw err;
      // 目录还没创建：后续段只能保持未解析，但已解析的祖先（含软链）保留。
    }
  }
  return canonical;
}
/** canonical path 是否严格落在 root 内（根本身不算）。 */
function isInside(rootAbs, targetAbs, pathImpl = nodePath) {
  const rel = pathImpl.relative(pathImpl.resolve(rootAbs), pathImpl.resolve(targetAbs));
  return rel !== "" && !rel.startsWith("..") && !pathImpl.isAbsolute(rel);
}

/**
 * 校验目标路径是否位于可写根内，并顺带挡掉经软链逃出根目录的写法。
 * @returns {{ok:true, canonicalRoot:string, canonicalTarget:string}|{ok:false, error:string}}
 */
function assertNoSymlinkAncestor(rootAbs, targetAbs, options = {}) {
  const fsImpl = options.fsImpl || nodeFs;
  const pathImpl = options.pathImpl || nodePath;
  if (typeof targetAbs !== "string" || !targetAbs.trim()) return { ok: false, error: "路径不能为空" };
  if (isWindowsAbsolute(targetAbs)) return { ok: false, error: "路径不接受 Windows 盘符" };
  if (targetAbs.includes("\0")) return { ok: false, error: "路径里含非法字符（NUL）" };
  try {
    const canonicalRoot = canonicalize(rootAbs, fsImpl, pathImpl);
    const canonicalTarget = canonicalize(targetAbs, fsImpl, pathImpl);
    if (!isInside(canonicalRoot, canonicalTarget, pathImpl)) {
      return { ok: false, error: "路径不在可写根内" };
    }
    return { ok: true, canonicalRoot, canonicalTarget };
  } catch (err) {
    return { ok: false, error: `检查路径失败：${err && err.message ? err.message : String(err)}` };
  }
}

/**
 * 把相对路径解析到根内；与基准仓 resolveInsideRoot 保持一致（去前导斜杠），
 * realpath 校验交给 assertNoSymlinkAncestor，避免两处口径漂移。
 */
function resolveInsideRoot(rootAbs, rel, options = {}) {
  if (typeof rel !== "string" || !rel) return null;
  if (isWindowsAbsolute(rel) || rel.includes("\0") || rel.length > 300) return null;
  const pathImpl = options.pathImpl || nodePath;
  const norm = rel.replace(/\\/g, "/").replace(/^\/+/, "");
  const root = pathImpl.resolve(rootAbs);
  const abs = pathImpl.resolve(root, norm);
  if (!isInside(root, abs, pathImpl)) return null;
  return abs;
}

module.exports = {
  canonicalize,
  isInside,
  isWindowsAbsolute,
  assertNoSymlinkAncestor,
  resolveInsideRoot,
};