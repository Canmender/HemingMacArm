/**
 * 快照比较器单测（node:test）。运行：node --import tsx --test evals/runner/snapshotCompare.test.ts
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
  compareSnapshots,
  contentHash,
  DEFAULT_IGNORED_EVENT_KEYS,
  eventsFromRollout,
  normalizeEvent,
  normalizeFileTree,
  renderSnapshotDiff,
  type Snapshot,
} from "./snapshotCompare.js";

const base: Snapshot = {
  events: [
    { type: "tool_call", streamId: "s1", id: "call_1", name: "file_read", args: '{"path":"a.md"}' },
    { type: "tool_result", streamId: "s1", id: "call_1", name: "file_read", ok: true, text: "hello" },
    { type: "assistant_final", streamId: "s1", text: "完成" },
  ],
  files: { "a.md": "hello\n", "src/b.ts": "export const x = 1;\n" },
};

test("完全相同的快照通过", () => {
  const result = compareSnapshots(base, structuredClone(base));
  assert.equal(result.ok, true);
  assert.deepEqual(result.eventDiffs, []);
  assert.deepEqual(result.fileDiffs, []);
  assert.equal(renderSnapshotDiff(result), "快照匹配");
});

test("streamId 噪声被忽略，事件顺序变化报错", () => {
  const actual = structuredClone(base);
  actual.events = actual.events.map((e) => ({ ...e, streamId: "different-run" }));
  assert.equal(compareSnapshots(actual, base).ok, true);

  actual.events[0] = { ...base.events[1] }; // 交换前两条
  actual.events[1] = { ...base.events[0] };
  const result = compareSnapshots(actual, base);
  assert.equal(result.ok, false);
  assert.ok(result.eventDiffs.some((line) => line.startsWith("events[0]")));
  assert.match(renderSnapshotDiff(result), /events\[0\]/);
});

test("对象键顺序不敏感，字段值变化敏感（空白也算）", () => {
  const event = { type: "assistant_final", text: "完成" };
  assert.equal(normalizeEvent(event), normalizeEvent({ text: "完成", type: "assistant_final" }));
  const actual = structuredClone(base);
  actual.events[2] = { type: "assistant_final", text: "完成 " };
  const result = compareSnapshots(actual, base);
  assert.equal(result.ok, false);
  assert.ok(result.eventDiffs[0]?.includes("assistant_final"));
});

test("文件树：缺失/新增/内容变化/占位符", () => {
  const actual = structuredClone(base);
  actual.files = { "a.md": "hello\n", "src/b.ts": "export const x = 2;\n", "extra.txt": "x" };
  const result = compareSnapshots(actual, base);
  assert.equal(result.ok, false);
  assert.ok(result.fileDiffs.some((line) => line.includes("extra.txt") && line.startsWith("文件 -")));
  assert.ok(result.fileDiffs.some((line) => line.includes("src/b.ts") && line.startsWith("文件 ~")));

  const missing = structuredClone(base);
  delete missing.files["a.md"];
  const result2 = compareSnapshots(missing, base);
  assert.ok(result2.fileDiffs.some((line) => line.includes("a.md") && line.startsWith("文件 +")));

  const withPlaceholder = structuredClone(base);
  withPlaceholder.files["src/b.ts"] = `<HASH:${contentHash("whatever").slice(0, 12)}>`;
  // 期望侧用占位符（注意 compare 的 expected 是第二个参数）
  assert.equal(compareSnapshots(base, withPlaceholder).ok, true);
});

test("normalizeFileTree 排序 + 路径分隔符归一", () => {
  const norm = normalizeFileTree({ "b\\c.ts": "x", "a.md": "y" });
  assert.deepEqual(Object.keys(norm), ["a.md", "b/c.ts"]);
  assert.equal(norm["a.md"], contentHash("y"));
});

test("eventsFromRollout 去掉 streamId 但保留工具调用 id", () => {
  const events = eventsFromRollout([
    { type: "tool_call", streamId: "s", id: "c1", name: "f" },
  ] as { type: string; [key: string]: unknown }[]);
  assert.equal(events[0]?.streamId, undefined);
  assert.equal(events[0]?.id, "c1");
  assert.equal(DEFAULT_IGNORED_EVENT_KEYS.has("id"), false);
});
