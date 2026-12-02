/**
 * 内部事件 → 强类型 TurnItem（P1-A / 文档01 方向一）。
 *
 * 只做结构映射与单调 seq 分配，不碰 UI、不碰网络；SessionLog / 灵动岛 /
 * CLI stream-json 可以共用同一条事件序列。云端 WS 仍然零明文。
 */
import type { ItemId, ThreadId, TurnId, TurnItem } from "@heming/shared";

export interface TurnItemRecorderOptions {
  threadId: string;
  turnId: string;
  /** 原子重连时传入上次 lastSeq + 1，避免历史与实时流之间出现空洞。 */
  startSeq?: number;
}

type TurnItemBody = TurnItem extends infer T
  ? T extends TurnItem
    ? Omit<T, "threadId" | "turnId" | "seq" | "itemId">
    : never
  : never;

export interface TurnItemRecorder {
  readonly lastSeq: number;
  user(text: string): TurnItem;
  toolCall(call: { id: string; name: string; arguments: string }): TurnItem;
  toolResult(call: { id: string; name: string; arguments: string }, result: { ok: boolean; text: string; denied?: boolean }): TurnItem;
  agentMessage(text: string, phase?: "commentary" | "final"): TurnItem;
}

export function createTurnItemRecorder(options: TurnItemRecorderOptions): TurnItemRecorder {
  const threadId = options.threadId as ThreadId;
  const turnId = options.turnId as TurnId;
  let seq = Math.max(0, Math.trunc(options.startSeq ?? 0));
  const itemId = (prefix: string, raw: string): ItemId =>
    `${prefix}:${raw || "0"}` as ItemId;
  const next = (id: ItemId, item: TurnItemBody): TurnItem => {
    const full = { ...item, threadId, turnId, seq: seq++, itemId: id } as TurnItem;
    return full;
  };
  return {
    get lastSeq() {
      return Math.max(0, seq - 1);
    },
    user(text) {
      return next(itemId("user", `${seq}`), { type: "userMessage", text });
    },
    toolCall(call) {
      return next(itemId("call", call.id), {
        type: "toolCall",
        name: call.name,
        arguments: call.arguments,
        status: "running",
      });
    },
    toolResult(call, result) {
      return next(itemId("call", call.id), {
        type: "toolCall",
        name: call.name,
        arguments: call.arguments,
        status: result.denied ? "denied" : result.ok ? "ok" : "error",
        result: result.text,
      });
    },
    agentMessage(text, phase = "final") {
      return next(itemId("msg", `${seq}`), { type: "agentMessage", text, phase });
    },
  };
}
