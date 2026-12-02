import { describe, it, expect, vi } from "vitest";
import type { ChatMessage } from "./types.js";
import { buildCacheSafeSummaryMessages, createAsyncCompaction, CONTEXT_METER_WARN_RATIO } from "./asyncCompaction.js";

const older: ChatMessage[] = [
  { role: "user", content: "旧问题" },
  { role: "assistant", content: "旧回答" },
];

describe("P1 Cache-Safe 异步压缩", () => {
  it("摘要请求把 system/tools 前缀逐字节放在最前面", () => {
    const rows = buildCacheSafeSummaryMessages({
      systemPrompt: "静态人设",
      toolsJson: '[{"name":"file_read"}]',
      older,
    });
    expect(rows[0]).toEqual({ role: "system", content: "静态人设" });
    expect(rows[1].content).toContain('[{"name":"file_read"}]');
    expect(rows.at(-1)?.content).toContain("旧回答");
  });

  it("80% 才预生成，重复 meter 不重复发请求，take 一次性", async () => {
    const summarize = vi.fn(async () => "预生成摘要");
    const compaction = createAsyncCompaction({ summarize });
    const input = { systemPrompt: "s", older };
    compaction.meter(0.5, input);
    expect(summarize).not.toHaveBeenCalled();
    compaction.meter(0.85, input);
    compaction.meter(0.9, input);
    await compaction.flush();
    expect(summarize).toHaveBeenCalledTimes(1);
    expect(compaction.ready()).toBe(true);
    expect(compaction.take()).toBe("预生成摘要");
    expect(compaction.take()).toBeNull();
  });

  it("阈值可注入；失败/invalidate 不污染后续", async () => {
    const summarize = vi.fn(async () => null);
    const compaction = createAsyncCompaction({ summarize, warnRatio: 0.6 });
    compaction.meter(0.7, { systemPrompt: "s", older });
    await compaction.flush();
    expect(compaction.ready()).toBe(false);
    compaction.invalidate();
    expect(CONTEXT_METER_WARN_RATIO).toBe(0.8);
  });
});
