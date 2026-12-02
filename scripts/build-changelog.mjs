#!/usr/bin/env node
/**
 * 从 CHANGELOG.md 生成 `packages/web/src/generated/changelog.ts`（设置区的更新日志直接读它）。
 *
 * 为什么不直接读 md：浏览器/渲染层读不到仓库文件，而引入 markdown 渲染库又太重。
 * 所以构建期转成结构化 TS，产物可 review、可 diff、无运行时依赖。
 *
 * 用法：node scripts/build-changelog.mjs（发版流程：bump 之后、打包之前跑一次）
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  findMalformedHeadings,
  parseChangelog,
  renderChangelogModule,
  renderChangelogSummaryModule,
  renderReleaseNotesModule,
} from "./changelog-parser.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const source = join(root, "CHANGELOG.md");
const target = join(root, "packages", "web", "src", "generated", "changelog.ts");
const notesSource = join(root, "docs", "RELEASE-NOTES.md");
const notesTarget = join(root, "packages", "web", "src", "generated", "releaseNotes.ts");
// 首屏轻量摘要（版本 + 最近几条标题）：完整历史仍留在 changelog.ts，按需加载。
const summaryTarget = join(root, "packages", "web", "src", "generated", "changelogSummary.ts");
const SUMMARY_LIMIT = 20;

if (!existsSync(source)) {
  console.error(`找不到 CHANGELOG.md（${source}）`);
  process.exit(1);
}

const changelogText = readFileSync(source, "utf8");
const badHeadings = findMalformedHeadings(changelogText);
if (badHeadings.length) {
  console.error("[build-changelog] 这些标题看起来是版本条目，但格式不对，会被静默跳过：");
  for (const bad of badHeadings) console.error(`  CHANGELOG.md:${bad.line}  ${bad.text}`);
  console.error("正确格式：`## d.x.y.z（YYYY-MM-DD）— 标题`——日期括号不能省。");
  process.exit(1);
}
const entries = parseChangelog(changelogText);

// d.398：标题里的版本号容易写错（并行会话会推高 build 段），与 package.json 对一下就报警。
// 只警告不失败：并行会话可能先 bump、还没来得及写条目——那种情况本来就该让人看见。
try {
  const pkg = JSON.parse(readFileSync(join(root, "packages", "web", "package.json"), "utf8"));
  const declared = String(pkg.hemingVersion ?? "").replace(/^d\./, "");
  const newest = String(entries[0]?.version ?? "").replace(/^d\./, "");
  if (declared && newest !== declared) {
    console.warn(
      `[build-changelog] 注意：CHANGELOG 最新条目是 d.${newest}，package.json 自报 d.${declared}。`,
    );
  }
} catch {
  // 读不到就不检查：这只是提醒，别让它挡住构建
}
if (!entries.length) {
  console.error("CHANGELOG.md 里没解析出任何条目：检查标题格式是否为 `## d.x.y.z（YYYY-MM-DD）— 标题`");
  process.exit(1);
}

mkdirSync(dirname(target), { recursive: true });
const next = renderChangelogModule(entries);
const previous = existsSync(target) ? readFileSync(target, "utf8") : "";
if (previous === next) {
  console.log(`[build-changelog] 无变化（${entries.length} 条）`);
} else {
  writeFileSync(target, next);
  console.log(`[build-changelog] 已写入 ${target.replace(root, ".")}（${entries.length} 条，最新 ${entries[0].version}）`);
}

// 用户版发布说明（可选文件）：与 CHANGELOG 同一套解析器，内容只面向用户。
let notes = [];
if (existsSync(notesSource)) {
  const notesText = readFileSync(notesSource, "utf8");
  const badNotes = findMalformedHeadings(notesText);
  if (badNotes.length) {
    console.error("[build-changelog] docs/RELEASE-NOTES.md 里有格式不对的版本标题：");
    for (const bad of badNotes) console.error(`  docs/RELEASE-NOTES.md:${bad.line}  ${bad.text}`);
    console.error("正确格式：`## d.x.y.z（YYYY-MM-DD）— 标题`——日期括号不能省。");
    process.exit(1);
  }
  notes = parseChangelog(notesText);
  const nextNotes = renderReleaseNotesModule(notes);
  const prevNotes = existsSync(notesTarget) ? readFileSync(notesTarget, "utf8") : "";
  if (prevNotes === nextNotes) {
    console.log(`[build-changelog] 用户版发布说明无变化（${notes.length} 条）`);
  } else {
    writeFileSync(notesTarget, nextNotes);
    console.log(
      `[build-changelog] 已写入 ${notesTarget.replace(root, ".")}（${notes.length} 条，最新 ${notes[0]?.version ?? "—"}）`,
    );
  }
} else {
  console.log("[build-changelog] 没有 docs/RELEASE-NOTES.md，跳过用户版发布说明");
}

// REQ-009：首屏摘要单独成产物（几 KB），避免把全量 changelog.ts 拖进首屏 chunk。
const nextSummary = renderChangelogSummaryModule(entries, notes, SUMMARY_LIMIT);
const prevSummary = existsSync(summaryTarget) ? readFileSync(summaryTarget, "utf8") : "";
if (prevSummary === nextSummary) {
  console.log(`[build-changelog] 首屏摘要无变化（${SUMMARY_LIMIT} 条上限）`);
} else {
  writeFileSync(summaryTarget, nextSummary);
  console.log(`[build-changelog] 已写入 ${summaryTarget.replace(root, ".")}（最多 ${SUMMARY_LIMIT} 条）`);
}
