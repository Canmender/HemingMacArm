/**
 * 更新日志的数据/展示逻辑兼容层。
 *
 * REQ-009 拆包：
 * - 首屏只需要 `latestUserUpdates` 与版本号 → 读构建期生成的轻量摘要
 *   `generated/changelogSummary.ts`（几 KB，同步导入）；
 * - 全量 `generated/changelog.ts`（13,805 行）/ `generated/releaseNotes.ts`（6,024 行）
 *   仅供需要完整历史的消费者使用；SettingsPage 改为在打开子视图时动态 import，
 *   因此不再从本模块静态引入它们到首屏 chunk。
 * - `CHANGELOG` / `RELEASE_NOTES` 等导出仍然保留（测试与既有消费者按同步方式使用），
 *   `changelog-sync.test.js` 对 `generated/changelog.ts` 的契约完全不变。
 */
import { CHANGELOG, type ChangelogEntry } from "../generated/changelog.js";
import { RELEASE_NOTES, type ReleaseNoteEntry } from "../generated/releaseNotes.js";
import {
  CURRENT_CHANGELOG_VERSION,
  LATEST_USER_UPDATES,
} from "../generated/changelogSummary.js";

export type { ChangelogEntry, ReleaseNoteEntry };
export { CHANGELOG, RELEASE_NOTES, CURRENT_CHANGELOG_VERSION };
// 纯渲染工具移到无数据依赖的小模块；这里继续 re-export，保持旧 import 路径可用。
export {
  logOpenState,
  parseInline,
  stripInline,
  toggleLog,
  type InlineSegment,
} from "./changelogUi.js";

/** 用户版发布说明按版本索引（docs/RELEASE-NOTES.md 生成；未收录的版本为 undefined）。 */
const NOTES_BY_VERSION = new Map<string, ReleaseNoteEntry>(
  RELEASE_NOTES.map((entry) => [entry.version, entry]),
);

/** 某个版本的用户版说明；没有收录时返回 null（界面只展示标题，不端出工程细节）。 */
export function userNotesFor(version: string): ReleaseNoteEntry | null {
  return NOTES_BY_VERSION.get(version) ?? null;
}

/**
 * 首页「最近更新」与关于页共用的用户视角摘要：取最新 N 个版本。
 *
 * 标题在构建期已按「用户版说明优先、缺失回落 CHANGELOG」折叠进轻量摘要，
 * 运行时不再读全量数据；返回副本，调用方改动不会污染共享快照。
 */
export function latestUserUpdates(count: number): { version: string; date: string; title: string }[] {
  return LATEST_USER_UPDATES.slice(0, Math.max(0, count)).map((u) => ({
    version: u.version,
    date: u.date,
    title: u.title,
  }));
}

/** 找不到条目时返回空数组，绝不抛——设置区不该因为日志数据问题白屏。 */
export function entriesUpTo(currentVersion: string | undefined): ChangelogEntry[] {
  if (!currentVersion) return CHANGELOG;
  const index = CHANGELOG.findIndex((e) => e.version === currentVersion);
  // 版本号对不上（开发分支 / 预发）就展示全部，不猜
  return index >= 0 ? CHANGELOG.slice(0, index + 1) : CHANGELOG;
}
