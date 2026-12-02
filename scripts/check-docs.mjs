#!/usr/bin/env node
/**
 * 文档门禁：检查仓库内 Markdown 的本地链接是否仍然存在。
 *
 * 只检查本地文件/目录链接；HTTP(S)、mailto、data、codex、纯锚点全部跳过。
 * 构建产物、依赖、运行时、隐藏 worktree 与归档中的非仓库资料不扫描。
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SKIP_DIRS = new Set([
  ".agents",
  ".claude",
  ".git",
  ".planning",
  ".tmp",
  "node_modules",
  "runtime",
  "web-dist",
  "release",
  "dist",
  "release-offline",
]);

const markdownFiles = [];
function walk(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith(".") && entry.name !== ".github") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      walk(full);
      continue;
    }
    if (entry.isFile() && entry.name.endsWith(".md")) markdownFiles.push(full);
  }
}
walk(ROOT);

const linkRe = /!?\[[^\]]*\]\(([^)]+)\)/g;
const problems = [];
let checked = 0;

for (const file of markdownFiles) {
  const text = readFileSync(file, "utf8");
  let match;
  while ((match = linkRe.exec(text)) !== null) {
    checked += 1;
    let target = match[1].trim();
    if (target.startsWith("<") && target.endsWith(">")) target = target.slice(1, -1).trim();
    if (!target || target.startsWith("#")) continue;
    if (/^(?:https?:|mailto:|data:|codex:|tel:|javascript:)/i.test(target)) continue;

    const withoutAnchor = target.split("#")[0].split("?")[0];
    if (!withoutAnchor) continue;

    let resolved;
    try {
      if (withoutAnchor.startsWith("file://")) {
        resolved = fileURLToPath(withoutAnchor);
      } else {
        const decoded = decodeURIComponent(withoutAnchor);
        resolved = decoded.startsWith("/")
          ? path.resolve(ROOT, `.${decoded}`)
          : path.resolve(path.dirname(file), decoded);
      }
    } catch {
      problems.push(`${path.relative(ROOT, file)} -> ${target} (URL 解析失败)`);
      continue;
    }

    if (!existsSync(resolved)) {
      problems.push(`${path.relative(ROOT, file)} -> ${target}`);
      continue;
    }
    try {
      statSync(resolved);
    } catch {
      problems.push(`${path.relative(ROOT, file)} -> ${target} (无法读取)`);
    }
  }
}

if (problems.length > 0) {
  console.error(`[docs:check] 检查 ${markdownFiles.length} 个 Markdown，${problems.length} 个本地链接失效：`);
  for (const problem of problems) console.error(`- ${problem}`);
  process.exitCode = 1;
} else {
  console.log(`[docs:check] 通过：${markdownFiles.length} 个 Markdown，${checked} 个链接。`);
}
