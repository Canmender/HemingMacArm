import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createSessionLogAdapter,
  createSessionLogCodec,
  getSessionLogBridge,
  hasSessionLogBridge,
  isBridgeSessionRecord,
  normalizeSessionRecord,
  type BridgeSessionRecord,
  type SessionLogBridge,
} from "./sessionLogBridge.js";

const record = (seq: number, overrides: Partial<BridgeSessionRecord> = {}): BridgeSessionRecord => ({
  seq,
  type: "turn/start",
  threadId: "t1",
  turnId: "r1",
  ...overrides,
});

function fakeBridge(initial: BridgeSessionRecord[] = []): SessionLogBridge {
  const records = [...initial];
  return {
    read: vi.fn(async ({ threadId }: { threadId: string }) => ({
      ok: true as const,
      threadId,
      records: records.filter((r) => r.threadId === threadId),
      skipped: 0,
    })),
    append: vi.fn(async ({ threadId, record: item }: { threadId: string; record: BridgeSessionRecord }) => {
      records.push(item);
      return { ok: true as const, threadId, record: item, seq: item.seq, line: `cipher-${item.seq}` };
    }),
  };
}

describe("P1 SessionLog web 桥探测", () => {
  afterEach(() => {
    delete (globalThis as { window?: unknown }).window;
    vi.unstubAllGlobals();
  });

  it("无 window（SSR/Node）时返回 null，浏览器无桥时也是 null", () => {
    vi.stubGlobal("window", undefined);
    expect(getSessionLogBridge()).toBeNull();
    expect(hasSessionLogBridge()).toBe(false);
    expect(createSessionLogAdapter("t1")).toBeNull();

    vi.stubGlobal("window", {});
    expect(getSessionLogBridge()).toBeNull();
    expect(hasSessionLogBridge()).toBe(false);
  });

  it("形状不全或方法不是函数视为不可用；齐全时返回原桥", () => {
    const bridge = fakeBridge();
    vi.stubGlobal("window", { __heming_sessionlog: { read: bridge.read } });
    expect(getSessionLogBridge()).toBeNull();
    vi.stubGlobal("window", { __heming_sessionlog: { read: bridge.read, append: "x" } });
    expect(hasSessionLogBridge()).toBe(false);
    vi.stubGlobal("window", { __heming_sessionlog: bridge });
    expect(hasSessionLogBridge()).toBe(true);
    expect(getSessionLogBridge()).toBe(bridge);
  });
});

describe("P1 SessionLog 记录形状校验", () => {
  it("合法记录通过，非法字段一律拒绝", () => {
    expect(isBridgeSessionRecord(record(0))).toBe(true);
    expect(isBridgeSessionRecord(record(0, { type: "bogus" as BridgeSessionRecord["type"] }))).toBe(false);
    expect(isBridgeSessionRecord(record(-1))).toBe(false);
    expect(isBridgeSessionRecord(record(1.5))).toBe(false);
    expect(isBridgeSessionRecord(record(0, { threadId: "", turnId: "r" }))).toBe(false);
    expect(isBridgeSessionRecord(record(0, { turnId: 42 as unknown as string }))).toBe(false);
    expect(isBridgeSessionRecord(record(0, { itemId: 7 as unknown as string }))).toBe(false);
    expect(isBridgeSessionRecord(null)).toBe(false);
  });

  it("normalize 只保留协议字段", () => {
    const normalized = normalizeSessionRecord({ ...record(3, { payload: { text: "hi" } }), extra: "drop" });
    expect(normalized).toEqual(record(3, { payload: { text: "hi" } }));
    expect(normalizeSessionRecord({ bogus: 1 })).toBeNull();
  });
});

describe("P1 SessionLog 适配器", () => {
  it("无桥返回 null（浏览器不造假实现）", () => {
    expect(createSessionLogAdapter("t1", null)).toBeNull();
    expect(createSessionLogCodec("t1", null)).toBeNull();
  });

  it("read 过滤异线程/坏记录并按 seq 排序，lastSeq 单调", async () => {
    const bridge = fakeBridge([record(2), record(0), { ...record(1), threadId: "other" }, { bogus: 1 } as unknown as BridgeSessionRecord]);
    const adapter = createSessionLogAdapter("t1", bridge)!;
    expect((await adapter.read()).map((r) => r.seq)).toEqual([0, 2]);
    expect(await adapter.lastSeq()).toBe(2);
  });

  it("append 自动补 seq，codec.encode 返回密文行且 decode 只解本会话缓存", async () => {
    const bridge = fakeBridge([record(0)]);
    const adapter = createSessionLogAdapter("t1", bridge)!;
    const saved = await adapter.append({ type: "turn/end", threadId: "t1", turnId: "r1" });
    expect(saved.seq).toBe(1);
    expect(await adapter.lastSeq()).toBe(1);

    const codec = createSessionLogCodec("t1", bridge)!;
    const line = await codec.encode(record(2, { type: "item", payload: { text: "secret" } }));
    expect(line).toBe("cipher-2");
    expect(await codec.decode(line)).toMatchObject({ seq: 2, type: "item" });
    expect(await codec.decode("never-written")).toBeNull();
  });

  it("主进程回失败时不吞错", async () => {
    const bridge: SessionLogBridge = {
      read: vi.fn(async () => ({ ok: false as const, code: "unavailable" as const, error: "本机加密不可用" })),
      append: vi.fn(async () => ({ ok: false as const, code: "io" as const, error: "写入会话日志失败" })),
    };
    const adapter = createSessionLogAdapter("t1", bridge)!;
    await expect(adapter.read()).rejects.toThrow("本机加密不可用");
    await expect(adapter.append(record(0))).rejects.toThrow("写入会话日志失败");
  });
});
