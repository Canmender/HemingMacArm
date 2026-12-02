import { describe, it, expect } from "vitest";
import {
  AgentNotificationSchema,
  AgentServerRequestSchema,
  AgentStreamEnvelopeSchema,
  SendThreadResumeResponseSchema,
  TurnItemSchema,
  ThreadIdSchema,
} from "./agentProtocol.js";

const ids = { threadId: ThreadIdSchema.parse("t1"), turnId: "r1" as never, itemId: "i1" as never };

describe("P1-A 本地智能体事件协议", () => {
  it("ThreadId 是强类型品牌，空串拒绝", () => {
    expect(() => ThreadIdSchema.parse("")).toThrow();
    expect(ThreadIdSchema.parse("t-1")).toBe("t-1");
  });

  it("TurnItem 覆盖十类实体", () => {
    const kinds = [
      { type: "userMessage", text: "hi" },
      { type: "agentMessage", text: "ok", phase: "final" },
      { type: "reasoning", text: "想" },
      { type: "plan", text: "计划" },
      { type: "toolCall", name: "file_read", arguments: "{}", status: "ok" },
      { type: "fileChange", path: "a.md", added: 1, removed: 0 },
      { type: "commandExecution", command: "echo ok" },
      { type: "mcpToolCall", server: "s", name: "n", arguments: "{}" },
      { type: "subagentTask", agentId: "sub", prompt: "p", status: "running" },
      { type: "contextCompaction", summary: "sum", firstSeq: 0, lastSeq: 10 },
    ];
    expect(kinds).toHaveLength(10);
    for (const kind of kinds) {
      const parsed = TurnItemSchema.parse({ ...ids, seq: 1, ...kind });
      expect(parsed.type).toBe(kind.type);
    }
  });

  it("item/delta 是 optionalProgress，turn/completed 不是", () => {
    const delta = AgentNotificationSchema.parse({
      ...ids,
      seq: 7,
      type: "item/delta",
      itemId: ids.itemId,
      delta: "你",
      optionalProgress: true,
    });
    expect(delta.type).toBe("item/delta");
    const done = AgentNotificationSchema.parse({ ...ids, seq: 8, type: "turn/completed", status: "ok" });
    expect(done.type).toBe("turn/completed");
    expect(() =>
      AgentNotificationSchema.parse({ ...ids, seq: 9, type: "turn/completed", status: "wat" }),
    ).toThrow();
  });

  it("审批请求与原子重连快照可解析", () => {
    const approval = AgentServerRequestSchema.parse({
      ...ids,
      seq: 2,
      type: "approval/request",
      requestId: "q1",
      name: "run_command",
      arguments: "{}",
    });
    const resume = SendThreadResumeResponseSchema.parse({
      ok: true,
      threadId: ids.threadId,
      snapshotItems: [],
      pendingApprovals: [approval],
      lastSeq: 2,
    });
    expect(resume.pendingApprovals).toHaveLength(1);
    const envelope = AgentStreamEnvelopeSchema.parse({ kind: "resume", payload: resume });
    expect(envelope.kind).toBe("resume");
    expect(() => SendThreadResumeResponseSchema.parse({ ...resume, ok: false })).toThrow();
  });
});
