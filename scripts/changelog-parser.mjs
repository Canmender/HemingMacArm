#!/usr/bin/env node

﻿/**
 * 找出「看起来像条目标题、却没被解析」的行（d.391）。
 *
 * 背景：`## d.390.4.131.14 — 标题`（少了日期括号）会被当成普通段落，条目静默消失，
 * 而脚本只报「无变化」，看起来像成功。这个函数把这类行挑出来，让构建脚本直接失败。
 *
 * @param {string} markdown
 * @returns {{ line: number, text: string }[]} 行号从 1 开始
 */
export function findMalformedHeadings(markdown) {
  const lines = String(markdown ?? "").split(/\r?\n/);
  /** @type {{ line: number, text: string }[]} */
  const bad = [];
  for (let i = 0; i < lines.length; i += 1) {
    const text = (lines[i] ?? "").trim();
    if (!text.startsWith("## ")) continue;
    if (HEADING.test(text)) continue;
    // 只盯「像版本标题」的行：d. 开头的；其它二级标题（如 `## 约定`）是文件自己的结构
    if (/^##\s+d\./.test(text)) bad.push({ line: i + 1, text });
  }
  return bad;
}

/**
 * CHANGELOG.md → 结构化条目（纯函数，无依赖）。
 *
 * 识别的版式：
 *   ## d.3.0.3.0（2026-10-19）— 安装包输出迁到 D 盘
 *   正文：段落 + `- 要点` 列表（支持 `**粗体**` 与 `` `代码` `` 行内标记）
 *
 * 刻意只解析这一种版式：够用、可测、渲染端不需要 markdown 依赖。
 * 遇到不认识的行就当普通段落文本，不丢内容也不猜结构。
 */

/**
 * @typedef {object} ChangelogEntry
 * @property {string} version 5 段版本号
 * @property {string} date    YYYY-MM-DD
 * @property {string} title   一句话标题
 * @property {string[]} bullets 要点（去掉列表符号，保留行内标记原文）
 * @property {string[]} paragraphs 要点之外的说明段落
 */

const HEADING = /^##\s+(\S+?)（(\d{4}-\d{2}-\d{2})）\s*(?:—\s*(.*))?$/;

/**
 * 解析整份 CHANGELOG。版本降序由调用方保证（生成脚本不排序，原文顺序即新→旧）。
 * @param {string} markdown
 * @returns {ChangelogEntry[]}
 */
export function parseChangelog(markdown) {
  const lines = String(markdown ?? "").split(/\r?\n/);
  /** @type {ChangelogEntry[]} */
  const entries = [];
  let current = null;
  let inCode = false;
  /** 上一行属于哪种块：用于把硬折行的续行并回去（否则界面会把一句话拆成两段）。 */
  let lastKind = /** @type {"bullet" | "paragraph" | null} */ (null);

  /** 续行拼接：中文折行处不该有空格；两侧都是 ASCII 字母数字时补一个空格。 */
  const joinText = (prev, next) => {
    if (!prev) return next;
    const needSpace = /[A-Za-z0-9]$/.test(prev) && /^[A-Za-z0-9]/.test(next);
    return `${prev}${needSpace ? " " : ""}${next}`;
  };

  const flush = () => {
    if (current) entries.push(current);
    current = null;
  };

  for (const raw of lines) {
    const line = raw.replace(/\s+$/, "");

    // 代码块内的内容不当结构处理
    if (line.trim().startsWith("```")) {
      inCode = !inCode;
      if (current) current.paragraphs.push(line);
      continue;
    }
    if (inCode) {
      if (current) current.paragraphs.push(line);
      continue;
    }

    if (!line.trim()) {
      // 空行是块边界：之后的普通文本开新段落，不能并进上一段
      lastKind = null;
      continue;
    }

    const heading = HEADING.exec(line.trim());
    if (heading) {
      flush();
      current = {
        version: heading[1],
        date: heading[2],
        title: (heading[3] ?? "").trim(),
        bullets: [],
        paragraphs: [],
      };
      continue;
    }

    if (!current) continue; // 文件头（# 标题、说明段）不进条目

    // 先判缩进二级要点：否则 `\s*` 会把缩进行也吃掉，层级就丢了
    const sub = /^\s{2,}[-*]\s+(.*)$/.exec(line);
    if (sub) {
      const text = sub[1].trim();
      if (text) current.bullets.push(`— ${text}`);
      lastKind = "bullet";
      continue;
    }
    const bullet = /^\s*[-*]\s+(.*)$/.exec(line);
    if (bullet) {
      const text = bullet[1].trim();
      if (text) current.bullets.push(text);
      lastKind = "bullet";
      continue;
    }

    // 条目内的小标题（### 一、xxx）：保留文字、去掉井号，界面不再显示字面量 `###`
    const text = line.trim().replace(/^#{1,6}\s+/, "");
    if (!text) continue;
    // 表格行：必须按行保留（表格靠单换行分行），不能并成一段
    if (text.startsWith("|")) {
      const i = current.paragraphs.length - 1;
      if (lastKind === "table" && i >= 0) current.paragraphs[i] += `\n${text}`;
      else current.paragraphs.push(text);
      lastKind = "table";
      continue;
    }
    if (lastKind === "bullet" && current.bullets.length > 0) {
      // 硬折行的续行：并回上一条要点
      const i = current.bullets.length - 1;
      current.bullets[i] = joinText(current.bullets[i], text);
    } else if (lastKind === "paragraph" && current.paragraphs.length > 0) {
      const i = current.paragraphs.length - 1;
      current.paragraphs[i] = joinText(current.paragraphs[i], text);
    } else {
      current.paragraphs.push(text);
    }
    lastKind = "paragraph";
  }
  flush();

  return entries.filter((e) => e.version && e.bullets.length + e.paragraphs.length > 0);
}

/**
 * 生成 TS 模块文本（写进 src/generated/changelog.ts 供界面直接 import）。
 * 纯字符串拼装，产物可 review、可 diff。
 */
export function renderChangelogModule(entries) {
  const json = JSON.stringify(entries, null, 2);
  return `// 本文件由 \`node scripts/build-changelog.mjs\` 从 CHANGELOG.md 生成，请勿手改。
// 改了 CHANGELOG.md 就重跑该脚本（发版流程里已有这一步）。

export interface ChangelogEntry {
  version: string;
  date: string;
  title: string;
  bullets: string[];
  paragraphs: string[];
}

/** 更新日志条目，按 CHANGELOG.md 原文顺序（新 → 旧）。 */
export const CHANGELOG: ChangelogEntry[] = ${json};
`;
}

/**
 * 生成首屏用的**轻量摘要** TS 模块（写进 src/generated/changelogSummary.ts）。
 *
 * REQ-009：全量 CHANGELOG（1.8 MB）与 RELEASE_NOTES（0.4 MB）只在用户打开
 * 「关于 → 更新日志」时动态 import；首屏只需当前版本号 + 最近几条用户视角标题。
 * 这里在构建期就把「用户版说明标题优先」的折叠逻辑算好，运行时不再触碰全量数据。
 *
 * @param {ChangelogEntry[]} entries
 * @param {ChangelogEntry[]} notes 用户版发布说明（同结构）
 * @param {number} limit 摘要条数
 */
export function renderChangelogSummaryModule(entries, notes, limit = 20) {
  const notesByVersion = new Map(notes.map((n) => [n.version, n.title]));
  const summary = entries.slice(0, Math.max(0, limit)).map((e) => ({
    version: e.version,
    date: e.date,
    title: notesByVersion.get(e.version) ?? e.title,
  }));
  const json = JSON.stringify(summary, null, 2);
  return `// 本文件由 \`node scripts/build-changelog.mjs\` 从 CHANGELOG.md + docs/RELEASE-NOTES.md 生成，请勿手改。
// 只含首屏摘要；完整历史在 generated/changelog.ts / generated/releaseNotes.ts（按需加载）。

export interface UserUpdateSummary {
  version: string;
  date: string;
  title: string;
}

/** CHANGELOG 的最新版本号（构建期快照，等于当前应用版本）。 */
export const CURRENT_CHANGELOG_VERSION: string = ${JSON.stringify(entries[0]?.version ?? "")};

/** 最近 ${summary.length} 个版本的用户视角摘要（用户版说明标题优先，不含 bullets/paragraphs）。 */
export const LATEST_USER_UPDATES: UserUpdateSummary[] = ${json};
`;
}

/**
 * 生成「用户版发布说明」的 TS 模块文本（写进 src/generated/releaseNotes.ts）。
 * 版式与 CHANGELOG 相同，因此复用 parseChangelog；内容只面向用户。
 */
export function renderReleaseNotesModule(entries) {
  const json = JSON.stringify(entries, null, 2);
  return `// 本文件由 \`node scripts/build-changelog.mjs\` 从 docs/RELEASE-NOTES.md 生成，请勿手改。
// 改了 RELEASE-NOTES.md 就重跑该脚本（发版流程里已有这一步）。

export interface ReleaseNoteEntry {
  version: string;
  date: string;
  title: string;
  bullets: string[];
  paragraphs: string[];
}

/** 用户版发布说明（与 CHANGELOG 同版本号；未收录的版本，应用内只显示标题）。 */
export const RELEASE_NOTES: ReleaseNoteEntry[] = ${json};
`;
}

