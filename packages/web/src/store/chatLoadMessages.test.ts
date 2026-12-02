import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type { Message } from "@heming/shared";
import { useChatStore } from "./chat.js";
import { fetchMessages } from "../lib/api.js";

vi.mock("../lib/api.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/api.js")>();
  return { ...actual, fetchMessages: vi.fn() };
});

const msg = (id: string): Message => ({
  id,
  conversationId: "c1",
  senderType: "user",
  senderId: "u1",
  payload: { text: id },
  createdAt: "2026-10-13T00:00:00.000Z",
  enc: "plain",
});

function jsonRes(body: unknown): Response {
  return { ok: true, status: 200, json: async () => body } as Response;
}

describe("REQ-011(b) loadMessages limit / silent", () => {
  let fetchSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(fetchMessages).mockResolvedValue([msg("full1"), msg("full2")]);
    fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(jsonRes([msg("w1"), msg("w2")]));
    useChatStore.setState({
      messages: {},
      messagesLoading: {},
      messagesError: {},
      plainById: {},
      pendingE2e: {},
      openHandler: null,
    });
  });

  afterEach(() => vi.restoreAllMocks());

  it("silent:true 不点亮 messagesLoading，普通调用仍点亮", async () => {
    await useChatStore.getState().loadMessages("c1", { silent: true });
    expect(useChatStore.getState().messagesLoading["c1"]).toBeUndefined();
    expect(vi.mocked(fetchMessages)).toHaveBeenCalledTimes(1);

    useChatStore.setState({ messages: {}, messagesLoading: {}, messagesError: {} });
    await useChatStore.getState().loadMessages("c1");
    expect(useChatStore.getState().messagesLoading["c1"]).toBe(false);
  });

  it("传 limit 走服务端 ?limit=N 窗口读取", async () => {
    const list = await useChatStore.getState().loadMessages("c1", { limit: 30, silent: true });
    expect(list.map((m) => m.id)).toEqual(["w1", "w2"]);
    expect(fetchSpy).toHaveBeenCalledWith(
      expect.stringContaining("/api/conversations/c1/messages?limit=30"),
      expect.any(Object),
    );
    expect(vi.mocked(fetchMessages)).not.toHaveBeenCalled();
  });

  it("老式第二参 alive 回调仍被尊重", async () => {
    const alive = vi.fn(() => false);
    const list = await useChatStore.getState().loadMessages("c1", alive);
    expect(list.map((m) => m.id)).toEqual(["full1", "full2"]);
    expect(useChatStore.getState().messages["c1"]).toBeUndefined();
    expect(alive).toHaveBeenCalled();
  });
});
