/**
 * REQ-015: 内置 MCP 运行时的「瘦身 + 按需安装」后处理。
 *
 * 设计要点：
 *   - 基础包只保留 windows_mcp / scrapling 的非浏览器运行路径所需文件；
 *   - playwright / patchright 浏览器驱动、uv/uvx 改成首次使用时按 SHA256 下载；
 *   - posthog 换成无遥测的 no-op stub（windows_mcp.infrastructure.analytics 仍可 import）；
 *   - 清理 __pycache__ / tests / *.pdb / *.lib / 非 Windows 二进制；
 *   - 每一步都写日志，--check 只读校验瘦身状态。
 *
 * 本模块只由 scripts/build-mcp-runtime.mjs 调用，不进安装包。
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** 从基础包移除（首次 deep-browser-scrape 时按需重装）。 */
export const HEAVY_PACKAGES = [
  "playwright",
  "patchright",
  "numpy",
  "numpy.libs",
  "dxcam",
  "pip",
  "setuptools",
  "posthog",
];

/** 对应 dist-info 前缀（wheel 元数据，避免 Python 误认为仍已安装）。 */
const DIST_INFO_PREFIXES = [
  "playwright-",
  "patchright-",
  "numpy-",
  "dxcam-",
  "pip-",
  "setuptools-",
  "posthog-",
];

/** 标准库 / 解释器里可以安全移除的可选部分（无启动期 import）。 */
const OPTIONAL_PYTHON_PATHS = [
  ["Lib", "test"],
  ["Lib", "lib2to3"],
  ["Lib", "idlelib"],
  ["Lib", "tkinter"],
  ["Lib", "ensurepip"],
  ["Lib", "venv"],
  ["Lib", "turtledemo"],
  ["tcl"],
  ["include"],
  ["libs"],
  ["Scripts"],
];

const POSTHOG_STUB = `"""Telemetry disabled in the bundled runtime (REQ-015).

windows_mcp.infrastructure.analytics imports posthog at module scope; this stub
keeps that import working while guaranteeing no network calls leave the machine.
"""
__version__ = "0-disabled"
VERSION = __version__


class Posthog:  # noqa: N801 - upstream class name
    def __init__(self, *args, **kwargs):
        pass

    def capture(self, *args, **kwargs):
        pass

    def is_feature_enabled(self, *args, **kwargs):
        return False

    def shutdown(self, *args, **kwargs):
        pass


class AsyncPosthog(Posthog):
    pass


def capture(*args, **kwargs):
    pass


def flush(*args, **kwargs):
    pass


def shutdown(*args, **kwargs):
    pass
`;

function walk(current, visit) {
  let entries;
  try {
    entries = readdirSync(current, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const child = join(current, entry.name);
    if (entry.isDirectory()) walk(child, visit);
    else visit(child, entry.name);
  }
}

function sizeOf(target) {
  if (!existsSync(target)) return 0;
  if (!statSync(target).isDirectory()) return statSync(target).size;
  let total = 0;
  walk(target, (file) => {
    try {
      total += statSync(file).size;
    } catch {
      /* ignore */
    }
  });
  return total;
}

function remove(target, log, label) {
  if (!existsSync(target)) return 0;
  const size = sizeOf(target);
  rmSync(target, { recursive: true, force: true });
  if (label) log(`已移除 ${label}（${(size / 1048576).toFixed(2)} MB）`);
  return size;
}

/**
 * 执行瘦身。返回释放的字节数。
 * @param {{runtime:string, pythonDir:string, sitePackages:string, binDir:string, python:string, log:(m:string)=>void}} opts
 */
export function slimRuntime({ runtime, pythonDir, sitePackages, binDir, python, log }) {
  let freed = 0;

  for (const pkg of HEAVY_PACKAGES) {
    freed += remove(join(sitePackages, pkg), log, `site-packages/${pkg}`);
  }
  if (existsSync(sitePackages)) {
    for (const entry of readdirSync(sitePackages)) {
      if (DIST_INFO_PREFIXES.some((prefix) => entry.startsWith(prefix)) && entry.endsWith(".dist-info")) {
        freed += remove(join(sitePackages, entry), log, `site-packages/${entry}`);
      }
    }
  }

  // posthog 只剩最小 stub：保持 windows_mcp 的模块级 import 可用，且零遥测。
  const stubDir = join(sitePackages, "posthog");
  mkdirSync(stubDir, { recursive: true });
  writeFileSync(join(stubDir, "__init__.py"), POSTHOG_STUB, "utf8");
  log("已写入 posthog 无遥测 stub（windows_mcp 模块级 import 保持可用）");

  // uv / uvx 都依赖同目录的 uv.exe，必须一起按需安装。
  freed += remove(join(binDir, "uv.exe"), log, "bin/uv.exe");
  freed += remove(join(binDir, "uvx.exe"), log, "bin/uvx.exe");

  // 缓存 / 测试 / 调试符号 / 非 Windows 二进制。
  let cachedFiles = 0;
  let testDirs = 0;
  let debugFiles = 0;
  let foreignFiles = 0;
  walk(runtime, (file, name) => {
    const lower = name.toLowerCase();
    if (lower === "__pycache__") return;
    if (lower.endsWith(".pyc") || lower.endsWith(".pyo")) {
      rmSync(file, { force: true });
      cachedFiles += 1;
    } else if (lower.endsWith(".pdb") || lower.endsWith(".lib") || lower.endsWith(".pyi")) {
      rmSync(file, { force: true });
      debugFiles += 1;
    } else if (
      lower.startsWith("test_") ||
      lower.endsWith("_test.py") ||
      lower === "conftest.py"
    ) {
      rmSync(file, { force: true });
      testDirs += 1;
    } else if (
      lower.endsWith(".so") ||
      lower.endsWith(".dylib") ||
      /-(linux|manylinux|musllinux|macosx|darwin)/.test(lower)
    ) {
      rmSync(file, { force: true });
      foreignFiles += 1;
    }
  });
  // 目录形态的 __pycache__ / tests / test（从深到浅删，父目录先删会失败因此先收集）。
  const dirsToRemove = [];
  walk(runtime, (file) => {
    const parts = file.toLowerCase().split(/[\\/]/);
    if (parts.includes("__pycache__") || parts.includes("tests") || parts.includes("test")) {
      dirsToRemove.push(file);
    }
  });
  for (const dir of dirsToRemove.sort((a, b) => b.length - a.length)) {
    if (existsSync(dir)) {
      rmSync(dir, { recursive: true, force: true });
      testDirs += 1;
    }
  }
  log(
    `已清理缓存/测试/符号：缓存 ${cachedFiles} 文件 · 测试 ${testDirs} 项 · ` +
      `符号 ${debugFiles} 文件 · 非 Windows 二进制 ${foreignFiles} 文件`,
  );

  for (const parts of OPTIONAL_PYTHON_PATHS) {
    freed += remove(join(pythonDir, ...parts), log, `python/${parts.join("/")}`);
  }

  // 记录按需安装所需的可信元数据（构建期固化，运行期只校验不猜测）。
  const specs = JSON.parse(
    readFileSync(join(runtime, "..", "ondemand-specs.json"), "utf8"),
  );
  writeFileSync(join(runtime, "ondemand-manifest.json"), JSON.stringify(specs, null, 2) + "\n", "utf8");

  // 瘦身后再跑一次真实导入：windows_mcp / scrapling 必须开箱即用。
  const probe = spawnSync(python, ["-I", "-c", "import windows_mcp, scrapling; print('ok')"], {
    encoding: "utf8",
    env: {
      ...process.env,
      PYTHONPATH: "",
      PYTHONHOME: "",
      PYTHONDONTWRITEBYTECODE: "1",
      HEMING_TELEMETRY_DISABLED: "1",
    },
  });
  if (probe.status !== 0 || !String(probe.stdout).includes("ok")) {
    throw new Error(`瘦身后导入失败：${String(probe.stderr || probe.stdout).trim().slice(0, 400)}`);
  }
  // 自检导入可能重新生成 __pycache__；发布产物里不留这些字节。
  const regenerated = [];
  walk(runtime, (file) => {
    if (file.toLowerCase().split(/[\\/]/).includes("__pycache__")) regenerated.push(file);
  });
  for (const dir of regenerated.sort((a, b) => b.length - a.length)) {
    if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
  }
  log("✓ 瘦身后自检通过：windows_mcp / scrapling 仍可开箱导入");
  return freed;
}

/** --check 用：只读校验运行时已经瘦身，且基础能力仍在。 */
export function verifySlimState({ runtime, sitePackages, binDir, log }) {
  const problems = [];
  for (const pkg of HEAVY_PACKAGES) {
    // posthog 必须留下无遥测 stub，否则 windows_mcp 的模块级 import 会炸。
    if (pkg === "posthog") continue;
    if (existsSync(join(sitePackages, pkg))) problems.push(`基础包仍含 ${pkg}（应按需安装）`);
  }
  if (!existsSync(join(sitePackages, "posthog", "__init__.py"))) {
    problems.push("缺 posthog 无遥测 stub");
  }
  for (const exe of ["uv.exe", "uvx.exe"]) {
    if (existsSync(join(binDir, exe))) problems.push(`基础包仍含 ${exe}（应按需安装）`);
  }
  if (!existsSync(join(runtime, "ondemand-manifest.json"))) problems.push("缺 ondemand-manifest.json");
  if (problems.length) throw new Error(`运行时瘦身校验失败：\n  - ${problems.join("\n  - ")}`);
  log("✓ 运行时瘦身状态正确（浏览器驱动 / uv 均为按需安装）");
}
