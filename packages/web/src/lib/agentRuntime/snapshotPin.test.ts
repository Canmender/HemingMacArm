import { describe, it, expect } from "vitest";
import { compareSnapshotPin, fingerprintSnapshot, hashSnapshotText, stableStringify } from "./snapshotPin.js";

describe("P2 Prompt / Schema Pinning", () => {
  const tools = [
    {
      type: "function",
      function: { name: "file_read", parameters: { type: "object", properties: { path: { type: "string" } } } },
    },
  ];
  const toolsJson = JSON.stringify(tools);

  it("system 逐字节敏感，空白也不能漂移", () => {
    const pin = fingerprintSnapshot({ systemPrompt: "你是和鸣", toolsJson });
    expect(compareSnapshotPin({ systemPrompt: "你是和鸣", toolsJson }, pin)).toEqual([]);
    const drift = compareSnapshotPin({ systemPrompt: "你是和鸣 ", toolsJson }, pin);
    expect(drift).toHaveLength(1);
    expect(drift[0].field).toBe("systemPrompt");
  });

  it("工具 Schema 忽略键顺序，但字段变化可检出", () => {
    const pin = fingerprintSnapshot({ systemPrompt: "s", toolsJson });
    const reordered = JSON.stringify([
      {
        function: { parameters: { properties: { path: { type: "string" } }, type: "object" }, name: "file_read" },
        type: "function",
      },
    ]);
    expect(compareSnapshotPin({ systemPrompt: "s", toolsJson: reordered }, pin)).toEqual([]);
    const changed = toolsJson.replace("file_read", "file_write");
    expect(compareSnapshotPin({ systemPrompt: "s", toolsJson: changed }, pin)[0].field).toBe("toolsJson");
  });

  it("稳定序列化与哈希确定性", () => {
    expect(stableStringify({ b: 1, a: [2, { d: 4, c: 3 }] })).toBe('{"a":[2,{"c":3,"d":4}],"b":1}');
    expect(hashSnapshotText("abc")).toBe(hashSnapshotText("abc"));
    expect(hashSnapshotText("abc")).not.toBe(hashSnapshotText("abd"));
  });
});
