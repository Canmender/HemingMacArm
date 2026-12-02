import { describe, it, expect } from "vitest";
import { createTurnDiffTracker, parseStreamingPatch } from "./streamingPatch.js";

describe("P1 流式 Patch 预览", () => {
  it("半截 JSON 仍能报出路径与已到达的增删行", () => {
    const partial = '{"path":"src/foo.ts","patch":"*** Begin Patch\\n*** Update File: src/foo.ts\\n@@\\n-old\\n+new\\n';
    const preview = parseStreamingPatch(partial);
    expect(preview.path).toBe("src/foo.ts");
    expect(preview.started).toBe(true);
    expect(preview.ended).toBe(false);
    expect(preview.complete).toBe(false);
    expect(preview.added).toBe(1);
    expect(preview.removed).toBe(1);
  });

  it("完整 patch 标记 complete，不把 +++ / --- 当增删行", () => {
    const full = JSON.stringify({
      path: "a.md",
      patch: "*** Begin Patch\n*** Update File: a.md\n@@\n--- a.md\n+++ b.md\n-x\n+y\n*** End Patch\n",
    });
    const preview = parseStreamingPatch(full);
    expect(preview.complete).toBe(true);
    expect(preview.ended).toBe(true);
    expect(preview.added).toBe(1);
    expect(preview.removed).toBe(1);
  });

  it("无 path / 垃圾片段返回空预览且不抛", () => {
    expect(parseStreamingPatch("")).toMatchObject({ path: null, added: 0 });
    expect(parseStreamingPatch("{oops")).toMatchObject({ path: null, added: 0 });
  });

  it("TurnDiffTracker 按回合累计，结束回合清空", () => {
    const tracker = createTurnDiffTracker();
    tracker.beginTurn("r1");
    const preview = parseStreamingPatch(
      JSON.stringify({ path: "a.md", patch: "*** Begin Patch\n-a\n+b\n*** End Patch" }),
    );
    expect(tracker.record("r1", preview)).toEqual({ path: "a.md", added: 1, removed: 1 });
    expect(tracker.snapshot("r1")).toHaveLength(1);
    expect(tracker.record("unopened", preview)).toBeNull();
    tracker.endTurn("r1");
    expect(tracker.snapshot("r1")).toEqual([]);
  });
});
