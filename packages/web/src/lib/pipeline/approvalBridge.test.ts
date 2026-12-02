import { describe, expect, it } from "vitest";
import { AgentServerRequestSchema, type ThreadId, type TurnId } from "@heming/shared";
import { createApprovalBridge, stringifyApprovalArguments } from "./approvalBridge.js";

const threadId = "t-1" as ThreadId;
const turnId = "turn-1" as TurnId;

describe("pipeline 审批桥", () => {
  it("把流水线审批映射成可通过 zod 校验的本地确认请求", () => {
    const bridge = createApprovalBridge({ threadId, turnId, startSeq: 7 });
    const { request, callId } = bridge.toServerRequest(
      {
        call_id: "call-9",
        tool: "file_write",
        arguments: { path: "src/a.ts" },
        requested_at: 1,
        timeout_s: 60,
      },
      2,
    );
    expect(callId).toBe("call-9");
    expect(request.seq).toBe(9);
    expect(request.type).toBe("approval/request");
    expect(AgentServerRequestSchema.safeParse(request).success).toBe(true);
  });

  it("坏审批直接抛错，不产出空名字的确认卡", () => {
    const bridge = createApprovalBridge({ threadId, turnId });
    expect(() =>
      bridge.toServerRequest({ call_id: "", tool: "x", arguments: {}, requested_at: 0, timeout_s: 1 }),
    ).toThrow();
  });

  it("arguments 字符串/循环对象都不炸", () => {
    expect(stringifyApprovalArguments("{\"a\":1}")).toBe("{\"a\":1}");
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(stringifyApprovalArguments(cyclic)).toBe("{}");
  });
});
