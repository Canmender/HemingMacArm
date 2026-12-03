import type { Message, WsServerEvent } from "@heming/shared";
import { chatSocketCount } from "./chatSocketPresence.js";

/**
 * 手机 → 电脑接力的全局入站桥。
 *
 * 会话页（ConversationSurface）只在浮层打开时挂载，它自己的 WS 也只在那时建立。
 * 手机在电脑停在画桌时发来的消息，会话页收不到——但 App 常驻的「在场」连接
 * （useAppPresence）会收到同一条 message_new。这里用它接管这类消息：
 * 暂存 → 聚焦到目标会话并打开会话浮层 → 会话页挂载后取走并触发一次明文回复。
 *
 * 只在 chatSocketCount() === 0 时接管，避免与会话页自己的连接重复触发。
 */
export interface RelayInbound {
  id: string;
  conversationId: string;
  text: string;
  receivedAt: number;
}

const handled = new Set<string>();
let pending: RelayInbound | null = null;
const listeners = new Set<() => void>();
let version = 0;

function notify(): void {
  version += 1;
  for (const listener of [...listeners]) {
    try {
      listener();
    } catch {
      /* 订阅者异常不影响接力链路 */
    }
  }
}

export function subscribeRelayInbound(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function relayInboundVersion(): number {
  return version;
}

/** 会话页挂载后按会话 id 取走待处理的入站消息；取走即从全局桥移除。 */
export function takeRelayInbound(conversationId: string): RelayInbound | null {
  if (!pending || pending.conversationId !== conversationId) return null;
  const taken = pending;
  pending = null;
  notify();
  return taken;
}

function payloadText(message: Message): string {
  const payload = message.payload as { text?: unknown } | undefined;
  return typeof payload?.text === "string" ? payload.text.trim() : "";
}

/**
 * 应用级连接收到事件时调用。返回非 null 表示这次事件已被接力接管，
 * 调用方应打开会话浮层；返回 null 表示不归这里管。
 */
export function handleGlobalRelayEvent(
  event: WsServerEvent,
  selfUserId: string | undefined,
): RelayInbound | null {
  // 会话页正开着：它自己的 WS 会处理这条消息，全局桥不插手。
  if (chatSocketCount() > 0) return null;
  if (event.type !== "message_new") return null;

  const message = event.message;
  // 手机发来的明文 user 消息：排除本机回声、E2E 密文、流式收口与空消息。
  if (message.senderType !== "user") return null;
  if (!selfUserId || message.senderId === selfUserId) return null;
  if (message.enc === "e2e") return null;
  if (event.streamId) return null;
  const text = payloadText(message);
  if (!text) return null;
  // 同一条 message_new 只接一次；重连/多端回声不能重复触发 agent。
  if (handled.has(message.id)) return null;
  handled.add(message.id);
  if (handled.size > 500) {
    handled.clear();
  }

  pending = {
    id: message.id,
    conversationId: message.conversationId,
    text,
    receivedAt: Date.now(),
  };
  notify();
  return pending;
}

/** 测试隔离：清空去重集合与待处理消息。 */
export function resetRelayBridgeForTest(): void {
  handled.clear();
  pending = null;
  notify();
}
