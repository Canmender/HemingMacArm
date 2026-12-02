/**
 * 快照比较器（P2 / 文档01 方向六）：规范化 Session 事件序列 + 工作区文件树。
 *
 * 用法（回放录制侧自己负责把真实 SessionLog 脱敏成 Snapshot 对象；本模块只比较）：
 *   const result = compareSnapshots(actual, expected);
 *   if (!result.ok) console.log(renderSnapshotDiff(result));
 *
 * 口径：
 * - 事件序列按 `{type, ...rest}` 逐条比较，忽略 `streamId` / `id` 这类每次跑都不稳定的字段
 *   （可用 ignoreKeys 覆盖），但**保留顺序**；`text` / `args` / `ok` 等语义字段必须逐字节一致。
 * - 文件树按路径比较：路径集合差异、内容（默认按内容哈希）差异都报出来；`paths + hashes`
 *   比「整棵目录 JSON 字符串相撞」可读得多。
 */

import { createHash } from "node:crypto";

export interface SnapshotEvent {
  type: string;
  [key: string]: unknown;
}

export type FileTree = Record<string, string>;

export interface Snapshot {
  events: SnapshotEvent[];
  /** 相对路径 → 内容（比较时默认算 sha256，避免把整份正文塞进 diff）。 */
  files: FileTree;
}

export interface SnapshotDiff {
  ok: boolean;
  eventDiffs: string[];
  fileDiffs: string[];
}

/** 每次重跑都会变、与语义无关的字段（调用方可覆盖；工具调用 id 是语义字段，默认保留）。 */
export const DEFAULT_IGNORED_EVENT_KEYS: ReadonlySet<string> = new Set(["streamId", "at", "durationMs"]);

export function contentHash(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex").slice(0, 12);
}

/** 规范化：剔除噪声字段、稳定对象键顺序，输出可逐行比较的 JSON。 */
export function normalizeEvent(event: SnapshotEvent, ignoreKeys: ReadonlySet<string> = DEFAULT_IGNORED_EVENT_KEYS): string {
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(event).sort()) {
    if (ignoreKeys.has(key)) continue;
    sorted[key] = event[key];
  }
  return JSON.stringify(sorted);
}

export function normalizeEvents(events: SnapshotEvent[], ignoreKeys?: ReadonlySet<string>): string[] {
  return events.map((event) => normalizeEvent(event, ignoreKeys));
}

/** 规范化文件树：路径排序 + 内容哈希。 */
export function normalizeFileTree(files: FileTree): Record<string, string> {
  const out: Record<string, string> = {};
  for (const file of Object.keys(files).sort()) {
    const value = files[file] ?? "";
    out[file.replace(/\\/g, "/")] = /^<HASH:[0-9a-f]+>$/.test(value) ? value : contentHash(value);
  }
  return out;
}

/**
 * 比较两个快照。返回可读 diff 行（例如 `events[3] 期望 tool_result(name=file_read) 实际 tool_call(...)`）。
 * 期望文件里含 `<HASH>` 占位（形如 `"README.md": "<HASH:12位>"`）时只比路径存在性，不比内容。
 */
export function compareSnapshots(
  actual: Snapshot,
  expected: Snapshot,
  ignoreKeys: ReadonlySet<string> = DEFAULT_IGNORED_EVENT_KEYS,
): SnapshotDiff {
  const eventDiffs: string[] = [];
  const aEvents = normalizeEvents(actual.events, ignoreKeys);
  const eEvents = normalizeEvents(expected.events, ignoreKeys);
  const len = Math.max(aEvents.length, eEvents.length);
  for (let i = 0; i < len; i += 1) {
    if (aEvents[i] === eEvents[i]) continue;
    eventDiffs.push(`events[${i}] 期望 ${eEvents[i] ?? "<缺失>"}，实际 ${aEvents[i] ?? "<缺失>"}`);
  }

  const fileDiffs: string[] = [];
  const aFiles = normalizeFileTree(actual.files);
  const eFiles = normalizeFileTree(expected.files);
  const paths = new Set([...Object.keys(aFiles), ...Object.keys(eFiles)]);
  for (const p of [...paths].sort()) {
    const expectedValue = eFiles[p];
    const actualValue = aFiles[p];
    if (expectedValue === undefined) {
      fileDiffs.push(`文件 - ${p}（期望中不存在，实际出现，hash=${actualValue}）`);
    } else if (actualValue === undefined) {
      fileDiffs.push(`文件 + ${p}（期望存在，实际缺失）`);
    } else if (/^<HASH:[0-9a-f]+>$/.test(expectedValue)) {
      // 期望侧占位符只锁「路径存在」，用于内容会变但结构必须稳定的场景。
      continue;
    } else if (expectedValue !== actualValue) {
      fileDiffs.push(`文件 ~ ${p}（期望 hash=${expectedValue}，实际 hash=${actualValue}）`);
    }
  }
  return { ok: eventDiffs.length === 0 && fileDiffs.length === 0, eventDiffs, fileDiffs };
}

/** 把 diff 渲染成一段可直接贴进 CI 日志的文本。 */
export function renderSnapshotDiff(diff: SnapshotDiff): string {
  if (diff.ok) return "快照匹配";
  return [
    ...diff.eventDiffs.map((line) => `  · ${line}`),
    ...diff.fileDiffs.map((line) => `  · ${line}`),
  ].join("\n");
}

/** 从 CaseObservation 的 rollout 记录派生快照事件（streamId 是每次跑都变的噪声，直接剔除）。 */
export function eventsFromRollout(records: { type: string; [key: string]: unknown }[]): SnapshotEvent[] {
  return records.map(({ type, streamId: _streamId, ...rest }) => ({ type, ...rest }));
}
