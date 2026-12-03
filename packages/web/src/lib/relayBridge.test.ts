import { beforeEach, describe, expect, it } from "vitest";
import {
  handleGlobalRelayEvent,
  relayInboundVersion,
  resetRelayBridgeForTest,
  takeRelayInbound,
} from "./relayBridge.js";
import {
  registerChatSocket,
  resetChatSocketPresenceForTest,
} from "./chatSocketPresence.js";
import type { WsServerEvent } from "@heming/shared";

function inbound(overrides: Record<string, unknown> = {}): Extract<WsServerEvent, { type: "message_new" }> {
  return {
    type: "message_new",
    message: {
      id: "m1",
      conversationId: "c1",
      senderType: "user",
      senderId: "phone-user",
      payload: { text: " 你好，和鸣 " },
      enc: "plain",
      createdAt: new Date().toISOString(),
      ...overrides,
    },
  } as Extract<WsServerEvent, { type: "message_new" }>;
}

describe("lib/relayBridge", () => {
  beforeEach(() => {
    resetRelayBridgeForTest();
    resetChatSocketPresenceForTest();
  });

  it("其他设备的明文 user 消息：暂存并等待会话页取走", () => {
    const version = relayInboundVersion();
    const taken = handleGlobalRelayEvent(inbound(), "desktop-user");
    expect(taken).toMatchObject({ id: "m1", conversationId: "c1", text: "你好，和鸣" });
    expect(relayInboundVersion()).toBe(version + 1);
    expect(takeRelayInbound("c1")).toMatchObject({ id: "m1" });
    expect(takeRelayInbound("c1")).toBeNull();
    expect(handleGlobalRelayEvent(inbound(), "desktop-user")).toBeNull(); // 去重
  });

  it("本机回声 / E2E / 流式收口 / agent 回复都不接管", () => {
    expect(handleGlobalRelayEvent(inbound(), "phone-user")).toBeNull();
    expect(handleGlobalRelayEvent(inbound({ enc: "e2e" }), "desktop-user")).toBeNull();
    expect(
      handleGlobalRelayEvent(
        { type: "message_new", streamId: "s1", message: inbound().message } as never,
        "desktop-user",
      ),
    ).toBeNull();
    expect(handleGlobalRelayEvent(inbound({ senderType: "agent" }), "desktop-user")).toBeNull();
    expect(handleGlobalRelayEvent(inbound({ payload: { text: "   " } }), "desktop-user")).toBeNull();
    expect(takeRelayInbound("c1")).toBeNull();
  });

  it("会话页持有 WS 时不插手，避免双连接重复触发", () => {
    const unregister = registerChatSocket();
    expect(handleGlobalRelayEvent(inbound(), "desktop-user")).toBeNull();
    unregister();
    expect(handleGlobalRelayEvent(inbound(), "desktop-user")).not.toBeNull();
  });

  it("只按会话 id 交付，别的会话取不走", () => {
    handleGlobalRelayEvent(inbound(), "desktop-user");
    expect(takeRelayInbound("other")).toBeNull();
    expect(takeRelayInbound("c1")).not.toBeNull();
  });
});
