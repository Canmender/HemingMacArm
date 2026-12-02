/**
 * REQ-012(b)(c) 确定性验收：
 * 200 个连续 5 字 SSE delta → 本地打字机 200 次；封条上行 ≤10 次；
 * DPAPI `encryptAsync` ≤2 次；接收端按 index 解开后拼回原文 100%。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WsClientEvent } from "@heming/shared";
import { runAgentMentions } from "./agentStream.js";
import type { LlmProfile } from "../store/llm.js";
import {
  IDENTITY_KEY,
  chunkAad,
  exportOwnDeviceKeys,
  initSession,
  msgCache,
  openMessage,
  resetChainsView,
  resetE2eAsyncState,
  resetMsgCacheLru,
  resetMsgCacheState,
  sealMessage,
  type E2eDeps,
  type PeerKeys,
  type SealedEnvelope,
} from "./e2eSession.js";
import { resetSecureStorageState } from "./secureStorage.js";

type SendEvent = Extract<WsClientEvent, { type: "send_message" }>;
const profile: LlmProfile = { id: "p1", label: "l", provider: "openai", apiKey: "k", model: "m" };

let registry: Record<string, PeerKeys> = {};
let encryptAsyncCalls = 0;

function installCountingBridge(): void {
  const bridge = {
    available: false,
    mode: "async" as const,
    asyncAvailable: true,
    encrypt: () => null,
    decrypt: () => null,
    encryptAsync: async (plain: string) => {
      encryptAsyncCalls += 1;
      return `enc:${plain}`;
    },
    decryptAsync: async (cipher: string) => (cipher.startsWith("enc:") ? cipher.slice(4) : null),
    encryptManyAsync: async (plains: string[]) => {
      encryptAsyncCalls += plains.length;
      return plains.map((p) => `enc:${p}`);
    },
    decryptManyAsync: async (ciphers: string[]) => ciphers.map((c) => c.slice(4)),
    cachedRead: (key: string) => {
      const raw = localStorage.getItem(key);
      if (raw === null) return undefined;
      try {
        const parsed = JSON.parse(raw) as { __hemingEnc?: string; data?: unknown };
        if (parsed?.__hemingEnc === "v1" && typeof parsed.data === "string") {
          return parsed.data.startsWith("enc:") ? parsed.data.slice(4) : null;
        }
      } catch {
        /* 明文 */
      }
      return raw;
    },
    cacheSet: () => {},
    cacheDelete: () => {},
  };
  (window as unknown as { __heming_secrets?: unknown }).__heming_secrets = bridge;
}

function makeE2eDeps(sent: WsClientEvent[]): E2eDeps {
  return {
    fetchPeerKeys: async (id) => registry[id] ?? null,
    sendRaw: (e) => void sent.push(e),
    now: () => Date.now(),
  };
}

async function bootstrap(userId: string): Promise<string> {
  localStorage.removeItem(IDENTITY_KEY);
  await initSession(`boot-${userId}`, makeE2eDeps([]));
  const snap = localStorage.getItem(IDENTITY_KEY);
  if (!snap) throw new Error("bootstrap 缺身份");
  registry[userId] = [await exportOwnDeviceKeys()];
  return snap;
}

async function asParty<T>(snap: string, fn: () => Promise<T>): Promise<T> {
  const prev = localStorage.getItem(IDENTITY_KEY);
  localStorage.setItem(IDENTITY_KEY, snap);
  try {
    return await fn();
  } finally {
    if (prev === null) localStorage.removeItem(IDENTITY_KEY);
    else localStorage.setItem(IDENTITY_KEY, prev);
  }
}

function toEnv(ev: SendEvent, id: string, senderId: string): SealedEnvelope {
  if (ev.cipher === undefined) throw new Error("缺 cipher");
  return { id, senderId, cipher: ev.cipher, chainKid: ev.chainKid, n: ev.n };
}

describe("REQ-012 流式封条合批 + 内存链推进", () => {
  beforeEach(() => {
    localStorage.clear();
    registry = {};
    encryptAsyncCalls = 0;
    resetSecureStorageState();
    resetE2eAsyncState();
    resetChainsView();
    resetMsgCacheState();
    resetMsgCacheLru();
    installCountingBridge();
  });

  afterEach(() => {
    delete (window as unknown as { __heming_secrets?: unknown }).__heming_secrets;
    vi.restoreAllMocks();
  });

  it("200×5 字 delta：本地 200 次 / seal ≤10 / DPAPI ≤2 / 收端逐片还原", async () => {
    const snapA = await bootstrap("batch-alice");
    const snapB = await bootstrap("batch-bob");
    const conv = { id: "batch-conv", members: ["batch-alice", "batch-bob"] };
    const e2eSent: WsClientEvent[] = [];
    const e2eDeps = makeE2eDeps(e2eSent);

    const frames: WsClientEvent[] = [];
    const localChunks: string[] = [];
    const streamText = Array.from({ length: 200 }, () => "abcde").join(""); // 1000 字
    const sealChunk = vi.fn(async (_streamId: string, index: number, text: string) => {
      const ev = (await asParty(snapA, () =>
        sealMessage(conv, { kind: "chunk", text }, e2eDeps, {
          aad: chunkAad(conv.id, "s-batch", index),
        }),
      )) as SendEvent;
      return { cipher: ev.cipher!, chainKid: ev.chainKid, n: ev.n };
    });
    const sealFinish = vi.fn(async (text: string) => {
      const ev = (await asParty(snapA, () =>
        sealMessage(conv, { kind: "text", text }, e2eDeps),
      )) as SendEvent;
      return { cipher: ev.cipher!, chainKid: ev.chainKid, n: ev.n };
    });

    const deps = {
      getProfile: () => profile,
      getPrompt: () => "p",
      fetchHistory: async () => [],
      streamChat: vi.fn(async (_p: unknown, _m: unknown, o: { onDelta: (t: string) => void }) => {
        for (let i = 0; i < 200; i += 1) o.onDelta("abcde");
        return streamText;
      }),
      send: (e: WsClientEvent) => void frames.push(e),
      onLocalDelta: (_id: string, acc: string) => void localChunks.push(acc),
      sealChunk,
      sealFinish,
    };

    // bootstrap 自身的落盘不计入本轮
    encryptAsyncCalls = 0;
    await runAgentMentions(conv.id, [{ agentId: "a1", name: "X" }], "hi", deps);

    expect(localChunks).toHaveLength(200); // 打字机逐帧，未被合批吞掉
    expect(localChunks[199]).toBe(streamText);
    expect(sealChunk.mock.calls.length).toBeLessThanOrEqual(10);
    expect(encryptAsyncCalls).toBeLessThanOrEqual(2);

    const chunks = frames
      .map((e) => e as { type: string; index?: number; cipher?: string; chainKid?: string; text?: string })
      .filter((e) => e.type === "agent_chunk" && e.cipher)
      .sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
    expect(chunks.length).toBe(sealChunk.mock.calls.length);
    expect(chunks.every((c) => !c.text && c.cipher)).toBe(true); // 无明文回退

    // 收端：先落首条 seal 附带的 chaindist，再按 index 逐片开
    const dist = e2eSent.find((e) => e.type === "send_message" && e.cipher) as SendEvent | undefined;
    if (!dist) throw new Error("缺 chaindist");
    const distPlain = await asParty(snapB, () =>
      openMessage({ id: conv.id, memberIdOf: () => undefined }, toEnv(dist, "dist", "batch-alice"), msgCache),
    );
    if (typeof distPlain === "string" || distPlain.kind !== "chaindist") {
      throw new Error("chaindist 未解开");
    }

    let restored = "";
    for (const c of chunks) {
      const idx = c.index ?? 0;
      const plain = await asParty(snapB, () =>
        openMessage(
          { id: conv.id, memberIdOf: () => undefined },
          toEnv(c as SendEvent, `c${idx}`, "batch-alice"),
          msgCache,
          { aad: chunkAad(conv.id, "s-batch", idx) },
        ),
      );
      if (typeof plain === "string" || plain.kind !== "chunk") throw new Error(`第 ${idx} 片未解开`);
      restored += plain.text;
    }
    expect(restored).toBe(streamText); // 跨窗口不丢字、不乱序
  });
});
