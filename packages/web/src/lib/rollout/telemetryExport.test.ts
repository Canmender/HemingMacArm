import { describe, expect, it } from "vitest";
import { redactForPreview, sanitizeRollout, serializeSanitizedRollout } from "./telemetryExport.js";
import type { RolloutItem } from "./types.js";

const items: RolloutItem[] = [
  { seq: 1, at: "2026-01-01T00:00:00.000Z", type: "turn_start", conversationId: "secret-conv", streamId: "s1", agentId: "a1", userText: "银行卡密码是 123456" },
  { seq: 2, at: "2026-01-01T00:00:01.000Z", type: "tool_result", streamId: "s1", id: "c1", name: "file_read", ok: true, text: "C:\\Users\\alice\\secrets.env", ms: 12 },
  { seq: 3, at: "2026-01-01T00:00:02.000Z", type: "turn_end", streamId: "s1", status: "ok", telemetry: { cacheHitRatio: 0.7, sandboxEnforcement: "partial", execPolicyVerdict: "ask", subagentTreeDepth: 2 } },
];

describe("脱敏遥测导出", () => {
  it("不泄露对话正文、工具输出与路径用户名", () => {
    const json = serializeSanitizedRollout(items);
    expect(json).not.toContain("银行卡密码");
    expect(json).not.toContain("alice");
    expect(json).not.toContain("secrets.env");
    expect(json).toContain("cacheHitRatio");
    expect(json).toContain("partial");
    expect(sanitizeRollout(items)[0]).toEqual({
      seq: 1,
      at: "2026-01-01T00:00:00.000Z",
      type: "turn_start",
    });
  });

  it("预览也会抹掉路径与密钥", () => {
    const out = redactForPreview("C:\\Users\\alice\\x sk-abcdefgh1234");
    expect(out).not.toContain("alice");
    expect(out).not.toContain("sk-abcdefgh1234");
  });
});
