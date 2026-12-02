#!/usr/bin/env node
/**
 * 基准仓同步器（HemingMacArm）
 *
 * 单向承接 D:\Heming 的通用代码，绝不反向写回基准仓。
 * 用法：node scripts/sync-baseline.mjs [--dry-run] [--baseline=<path>]
 *
 * 设计红线：
 * 1. 只复制源码，不复制 node_modules / 构建产物 / 运行时 / 安装包；
 * 2. OWNED 清单中的文件由本端维护，同步时跳过（这些文件是 macOS 适配的注入点）；
 * 3. 同步结束把基准版本号写回 docs/00-INDEX.md 的 syncedBaselineVersion。
 */
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const argv = process.argv.slice(2);
const dryRun = argv.includes("--dry-run");
const baselineArg = argv.find((a) => a.startsWith("--baseline="));
const baseline = resolve(baselineArg ? baselineArg.slice("--baseline=".length) : process.env.HEMING_BASELINE_DIR || "D:/Heming");

if (!existsSync(join(baseline, "package.json"))) {
  console.error(`[sync] 找不到基准仓：${baseline}`);
  process.exit(1);
}

/** 本端Owned：同步时绝不覆盖。新增适配文件时必须同步登记到这里。 */
const OWNED_PREFIXES = [
  "docs/",
  "build/",
  ".github/",
  ".githooks/",
  "package.json",
  "pnpm-lock.yaml",
  "README.md",
  "packages/web/src/hooks/useExecutionRunner.ts",
  "packages/web/src/lib/agentRuntime/runtimePrompt.ts",
  "packages/web/src/lib/agentRuntime/runtimePrompt.test.ts",
  "packages/web/src/lib/platform.ts",
  "packages/web/src/lib/designScales.test.ts",
  "packages/web/src/lib/shard6Visual.test.ts",
  "packages/web/src/styles/v2-island.css",
  "packages/web/src/components/assistant/ConversationRail.tsx",
  "packages/web/src/components/blueprint/BlueprintDesk.tsx",
  "packages/web/src/components/chat/ConversationSurface.tsx",
  "packages/web/src/components/knowledge/EditorPane.tsx",
  "packages/web/src/components/knowledge/KnowledgePage.tsx",
  "packages/web/src/components/ShortcutsHelp.tsx",
  "packages/desktop/preload.js",
  "packages/web/src/types/heming.d.ts",
  "packages/desktop/package.json",
  "packages/desktop/mcp-stdio.js",
  "packages/desktop/shell-run.js",
  "packages/desktop/scripts/after-mac-pack.js",
  "packages/desktop/data-root.js",
  "packages/desktop/path-guard.js",
  "packages/desktop/island-window.js",
  "packages/desktop/main.js",
  "packages/desktop/title-bar.js",
  "packages/desktop/title-bar.test.js",
  "packages/desktop/island-window.test.js",
  "packages/desktop/package-files.test.js",
  "packages/desktop/smoke-script.test.js",
  "packages/desktop/wordmark-drift.test.js",
  "packages/desktop/update-helper.test.js",
  "packages/desktop/platform/",
  "packages/infohub/infohub/sync.py",
  "packages/infohub/tests/test_macos_guard.py",
  "packages/native-core/build.rs",
  "packages/native-core/macos/",
  "packages/native-core/src/ocr.rs",
  "scripts/sync-baseline.mjs",
  "scripts/build-desktop.mjs",
  "scripts/mac/",
];

/** 同步范围：根目录文件 + 指定目录。packages/setup 不在范围内（macOS 非目标）。 */
const ROOT_FILES = ["pnpm-workspace.yaml", "tsconfig.base.json", ".gitignore", ".gitattributes", ".npmrc", "CHANGELOG.md"];
const PACKAGE_DIRS = ["agent-core", "cli", "desktop", "infohub", "native-core", "server", "shared", "web"];
const TOP_DIRS = ["packages", "scripts", "services", "evals", "icon"];

/** 这些目录/文件是基准仓的构建产物或宿主专用资产，永远不进本仓。 */
const EXCLUDED_NAMES = new Set([
  "node_modules", "release", "runtime", "update-helper", "target", "dist", "web-dist",
  ".git", ".turbo", "coverage", ".cache", ".tmp", "__pycache__", ".pytest_cache", ".venv",
  "pnpm-lock.yaml", "package-lock.json", "yarn.lock",
]);
const EXCLUDED_REL = new Set([
  "scripts/build-setup.mjs",
  "scripts/build-setup.test.mjs",
  "scripts/make-setup-assets.py",
  "scripts/make-installer-assets.py",
  "scripts/release.mjs",
  "scripts/release.test.mjs",
]);

function toPosix(p) {
  return p.split(sep).join("/");
}

function isOwned(rel) {
  return OWNED_PREFIXES.some((prefix) => rel === prefix.replace(/\/$/, "") || rel.startsWith(prefix));
}

function excluded(rel) {
  if (EXCLUDED_REL.has(rel)) return true;
  return rel.split("/").some((segment) => EXCLUDED_NAMES.has(segment));
}

let copied = 0;
let skipped = 0;

function copyFile(rel) {
  const targetRel = isOwned(rel) ? null : rel;
  if (targetRel === null) {
    skipped += 1;
    return;
  }
  const from = join(baseline, rel);
  const to = join(root, targetRel);
  if (dryRun) {
    console.log(`[sync] 复制 ${rel}`);
    copied += 1;
    return;
  }
  mkdirSync(dirname(to), { recursive: true });
  cpSync(from, to, { force: true });
  copied += 1;
}

function walkDir(rel) {
  const abs = join(baseline, rel);
  if (!existsSync(abs)) return;
  for (const entry of readdirSync(abs, { withFileTypes: true })) {
    const childRel = `${rel}/${entry.name}`;
    if (excluded(childRel)) continue;
    if (entry.isDirectory()) walkDir(childRel);
    else if (entry.isFile()) copyFile(childRel);
  }
}

for (const name of ROOT_FILES) {
  if (existsSync(join(baseline, name))) copyFile(name);
}
for (const dir of TOP_DIRS) {
  if (dir === "packages") {
    for (const pkg of PACKAGE_DIRS) walkDir(`packages/${pkg}`);
  } else {
    walkDir(dir);
  }
}

/** 版本锚点：同步完成后写回规划总纲，避免版本漂移。 */
const basePkg = JSON.parse(readFileSync(join(baseline, "package.json"), "utf8"));
const syncedVersion = basePkg.hemingVersion || basePkg.version;
const indexPath = join(root, "docs", "00-INDEX.md");
if (!dryRun && syncedVersion && existsSync(indexPath)) {
  const original = readFileSync(indexPath, "utf8");
  const updated = original.replace(
    /\*\*对齐基准版本（`syncedBaselineVersion`）\*\*：`[^`]+`/,
    "**对齐基准版本（`syncedBaselineVersion`）**：`" + syncedVersion + "`",
  );
  if (updated !== original) writeFileSync(indexPath, updated, "utf8");
}

const postSyncPatches = [
  "scripts/mac/apply-main-patches.cjs",
  "scripts/mac/apply-runtime-patches.cjs",
];
if (!dryRun) {
  for (const patch of postSyncPatches) {
    const patchPath = join(root, patch);
    if (!existsSync(patchPath)) continue;
    console.log(`[sync] 重放补丁 ${patch}`);
    const result = spawnSync(process.execPath, [patchPath], { cwd: root, stdio: "inherit" });
    if (result.status !== 0) {
      console.error(`[sync] 补丁失败：${patch}`);
      process.exit(result.status ?? 1);
    }
  }
}

console.log(`[sync] 复制 ${copied} 个文件，跳过 ${skipped} 个本端 Owned 文件${dryRun ? "（dry-run，未落盘）" : ""}`);


