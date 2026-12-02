import { describe, it, expect } from "vitest";
import { TurnItemSchema } from "@heming/shared";
import { createTurnItemRecorder } from "./turnItems.js";

describe("P1-A TurnItem 事件映射", () => {
  it("seq 单调、itemId 复用、全部通过协议校验", () => {
    const recorder = createTurnItemRecorder({ threadId: "t1", turnId: "r1" });
    const user = recorder.user("帮我改代码");
    const call = recorder.toolCall({ id: "c1", name: "file_read", arguments: "{}" });
    const result = recorder.toolResult(
      { id: "c1", name: "file_read", arguments: "{}" },
      { ok: true, text: "内容" },
    );
    const final = recorder.agentMessage("改好了");
    const items = [user, call, result, final];
    items.forEach((item) => expect(() => TurnItemSchema.parse(item)).not.toThrow());
    expect(items.map((i) => i.seq)).toEqual([0, 1, 2, 3]);
    expect(result.itemId).toBe(call.itemId);
    expect(result.type === "toolCall" && result.status).toBe("ok");
    expect(recorder.lastSeq).toBe(3);
  });

  it("startSeq 支持原子重连续号，拒绝与失败分开", () => {
    const recorder = createTurnItemRecorder({ threadId: "t", turnId: "r", startSeq: 41 });
    const denied = recorder.toolResult(
      { id: "c", name: "run_command", arguments: "{}" },
      { ok: false, text: "拒绝", denied: true },
    );
    expect(denied.seq).toBe(41);
    expect(denied.type === "toolCall" && denied.status).toBe("denied");
  });
});
