import { describe, expect, it } from "vitest";
import { readSpill, resetSpills } from "./store.js";
import { spillLongToolResult } from "./toolResultSpill.js";

describe("spillLongToolResult", () => {
  it("未超限原样返回，不产生 handle", () => {
    resetSpills();
    const text = "x".repeat(100);
    expect(spillLongToolResult(text, "file_read", 200)).toEqual({ content: text, spilled: false });
  });

  it("超限时保留头尾并给出可分段读回的 handle", () => {
    resetSpills();
    const text = "开头".padEnd(100, "A") + "MIDDLE_MARKER" + "结尾".padStart(100, "B");
    const result = spillLongToolResult(text, "file_read", 50);
    expect(result.spilled).toBe(true);
    expect(result.handle).toMatch(/^spill-\d+$/);
    expect(result.content).toContain("开头");
    expect(result.content).toContain("结尾");
    expect(result.content).toContain(result.handle);
    expect(result.content).toContain("tool_output_read");
    const full = readSpill(result.handle!, 0, 40000);
    expect(full.ok).toBe(true);
    if (full.ok) expect(full.text).toBe(text);
  });
});

