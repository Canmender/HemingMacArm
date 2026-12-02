import { describe, it, expect } from "vitest";
import type { ThreadId, TurnItem } from "@heming/shared";
import {
  aadFor,
  createMemoryStorage,
  createSessionLog,
  identityCodec,
  type SessionRecord,
} from "./sessionLog.js";

const THREAD = "t1" as ThreadId;
const item = (seq: number, id: string, status: "pending" | "ok" = "ok"): TurnItem => ({
  type: "toolCall",
  itemId: id as never,
  threadId: THREAD,
  turnId: "r1",
  seq,
  name: "file_read",
  arguments: "{}",
  status,
});

describe("P1-A 加密 SessionLog", () => {
  it("append 单调递增 seq；AAD 绑定 threadId+seq", async () => {
    const log = createSessionLog({ threadId: THREAD, storage: createMemoryStorage() });
    expect(await log.append({ type: "turn/start", turnId: "r1", payload: { input: "hi" } })).toMatchObject({
      seq: 0,
    });
    expect(await log.append({ type: "item", turnId: "r1", payload: item(0, "i1") })).toMatchObject({ seq: 1 });
    expect(await log.lastSeq()).toBe(1);
    expect(aadFor("t1", 7)).toBe("heming-session:t1:7");
  });

  it("坏行/残行被跳过，不阻断后续记录", async () => {
    const storage = createMemoryStorage("{坏行\n" + JSON.stringify({ bogus: 1 }) + "\n");
    const log = createSessionLog({ threadId: THREAD, storage });
    await log.append({ type: "turn/start", turnId: "r1" });
    expect(await log.read()).toHaveLength(1);
    expect(storage.text()).toContain('"seq":0');
  });

  it("崩溃尾部修复：悬空工具→TOOL_OUTCOME_UNKNOWN，未闭合 turn→aborted", async () => {
    const storage = createMemoryStorage();
    const log = createSessionLog({ threadId: THREAD, storage });
    await log.append({ type: "turn/start", turnId: "r1" });
    await log.append({ type: "item", turnId: "r1", itemId: "i1", payload: item(0, "i1", "pending") });
    // 模拟新进程：新 log 实例读同一份存储
    const reopened = createSessionLog({ threadId: THREAD, storage: createMemoryStorage(storage.text()) });
    const { repaired, added } = await reopened.repair();
    expect(repaired).toBe(true);
    expect(added.map((a) => a.type)).toEqual(["tool/unknown", "turn/end"]);
    const closers = await reopened.read();
    expect(closers.at(-2)?.type).toBe("tool/unknown");
    expect(closers.at(-1)?.payload).toMatchObject({ status: "aborted", reason: "HOST_RESTART" });
    // 幂等：再次 repair 不应追加
    expect((await reopened.repair()).repaired).toBe(false);
  });

  it("快照只含压缩边界之后的 item，并带上挂起审批与 lastSeq", async () => {
    const log = createSessionLog({ threadId: THREAD, storage: createMemoryStorage() });
    await log.append({ type: "item", turnId: "r1", payload: item(0, "old") });
    await log.append({
      type: "item",
      turnId: "r1",
      payload: {
        type: "contextCompaction",
        itemId: "c1" as never,
        threadId: THREAD,
        turnId: "r1",
        seq: 1,
        summary: "sum",
        firstSeq: 0,
        lastSeq: 1,
      },
    });
    await log.append({ type: "item", turnId: "r1", payload: item(2, "new") });
    await log.append({
      type: "approval/request",
      turnId: "r1",
      payload: {
        type: "approval/request",
        threadId: THREAD,
        turnId: "r1",
        seq: 3,
        requestId: "q1",
        name: "run_command",
        arguments: "{}",
      },
    });
    const snapshot = await log.snapshot();
    expect(snapshot.ok).toBe(true);
    expect(snapshot.snapshotItems).toHaveLength(1);
    expect(snapshot.snapshotItems[0]).toMatchObject({ type: "toolCall" });
    expect(snapshot.pendingApprovals).toHaveLength(1);
    expect(snapshot.lastSeq).toBe(3);
  });

  it("codec 可插拔：自定义 codec 读到的是密文字符串", async () => {
    const storage = createMemoryStorage();
    const codec = {
      encode: (r: SessionRecord) => `ENC:${identityCodec.encode(r)}`,
      decode: (line: string) => identityCodec.decode(line.replace(/^ENC:/, "")),
    };
    const log = createSessionLog({ threadId: THREAD, storage, codec });
    await log.append({ type: "turn/start", turnId: "r1" });
    expect(storage.text()).toMatch(/^ENC:\{/);
    expect(await log.read()).toHaveLength(1);
  });
});
