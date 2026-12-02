import { describe, expect, it } from "vitest";
import { applyHunks, findHunk, normalizeInvisibleLine, splitText } from "./match.js";
import { parsePatch } from "./parse.js";

const hunkFrom = (patch: string) => {
  const parsed = parsePatch(patch);
  if (!parsed.ok) throw new Error(parsed.error.message);
  const op = parsed.plan.ops[0];
  if (op.kind !== "update") throw new Error("期望 Update File");
  return op.hunks[0];
};

describe("P0-B 第四级匹配：不可见字符 / 末尾哨兵", () => {
  it("零宽字符差异在前三级失败、第四级命中", () => {
    const patch = [
      "*** Begin Patch",
      "*** Update File: a.md",
      "@@",
      "-原文\u200B",
      "+改后",
      "*** End Patch",
    ].join("\n");
    const hunk = hunkFrom(patch);
    const pos = findHunk(["前文", "原文"], hunk);
    expect(pos?.level).toBe(4);
    expect(pos?.start).toBe(1);
    expect(normalizeInvisibleLine("原\u200B文")).toBe("原文");
  });

  it("末尾的不可见空白哨兵不影响命中，但写回仍取原文", () => {
    const patch = [
      "*** Begin Patch",
      "*** Update File: a.md",
      "@@",
      " 锚点",
      "-旧\u200B",
      "+新",
      "*** End Patch",
    ].join("\n");
    const parsed = parsePatch(patch);
    if (!parsed.ok) throw new Error(parsed.error.message);
    const op = parsed.plan.ops[0];
    if (op.kind !== "update") throw new Error("期望 Update File");
    const applied = applyHunks("锚点\n旧\n\u200B\n", [op.hunks[0]], "a.md");
    expect(applied.ok).toBe(true);
    if (applied.ok) {
      const result = splitText(applied.text);
      expect(result.lines.slice(0, 2)).toEqual(["锚点", "新"]);
    }
  });
});
