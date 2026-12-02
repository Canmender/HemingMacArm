/**
 * 加密 Append-Only SessionLog（P1-A / 文档01 方向一）。
 *
 * 一行一条 JSON 记录，明文只在 codec 加密前的内存里出现。宿主的 codec
 * 必须走桌面 `secret-store.js` 的 AES-GCM（AAD 绑 threadId+seq）或等价实现；
 * 浏览器无桥时用 identity codec，仅存本地且不上传。
 *
 * 崩溃尾部自愈：读取时截断坏行/残行；`repair()` 为悬空 turn/tool 追加确定性
 * 闭合事件，保证任何异常重启后都能从快照合法续跑。
 */
import type { AgentServerRequest, SendThreadResumeResponse, ThreadId, TurnItem } from "@heming/shared";

export type SessionRecordType =
  | "turn/start"
  | "item"
  | "approval/request"
  | "item/delta"
  | "surfaceReplace"
  | "turn/end"
  | "tool/unknown"
  | "tool/not-started";

export interface SessionRecord {
  seq: number;
  type: SessionRecordType;
  threadId: ThreadId;
  turnId: string;
  itemId?: string;
  payload?: unknown;
  at?: string;
}

/** 行级编解码：加密宿主实现 encode=密文字符串，decode 失败返回 null（坏尾）。 */
export interface SessionCodec {
  encode(record: SessionRecord): string | Promise<string>;
  decode(line: string): SessionRecord | null | Promise<SessionRecord | null>;
}

export interface SessionStorage {
  read(): Promise<string>;
  append(text: string): Promise<void>;
}

export interface SessionLogOptions {
  threadId: ThreadId;
  storage: SessionStorage;
  codec?: SessionCodec;
  now?: () => string;
}

export interface SessionLog {
  append(record: Omit<SessionRecord, "seq" | "threadId" | "at"> & { seq?: number }): Promise<SessionRecord>;
  read(): Promise<SessionRecord[]>;
  repair(): Promise<{ repaired: boolean; added: SessionRecord[] }>;
  snapshot(): Promise<SendThreadResumeResponse>;
  lastSeq(): Promise<number>;
}

export const identityCodec: SessionCodec = {
  encode: (record) => JSON.stringify(record),
  decode: (line) => {
    try {
      const value: unknown = JSON.parse(line);
      if (!value || typeof value !== "object") return null;
      const r = value as Partial<SessionRecord>;
      if (typeof r.seq !== "number" || typeof r.type !== "string" || typeof r.threadId !== "string") return null;
      return r as SessionRecord;
    } catch {
      return null;
    }
  },
};

/** 默认 AAD：threadId + seq，防止跨会话/跨序号重放。 */
export function aadFor(threadId: string, seq: number): string {
  return `heming-session:${threadId}:${seq}`;
}

/** 判断一条 item 是否表示「仍在跑的工具调用」。 */
function isDanglingTool(item: TurnItem): boolean {
  return item.type === "toolCall" && (item.status === "pending" || item.status === "running");
}

export function createSessionLog(options: SessionLogOptions): SessionLog {
  const codec = options.codec ?? identityCodec;
  const now = options.now ?? (() => new Date().toISOString());
  let cache: SessionRecord[] | null = null;

  const load = async (): Promise<SessionRecord[]> => {
    if (cache) return cache;
    const text = await options.storage.read();
    const records: SessionRecord[] = [];
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      const record = await codec.decode(line);
      if (!record) continue; // 坏行/半截密文直接丢弃，绝不让坏尾挡住整个会话
      if (record.threadId !== options.threadId) continue;
      if (records.length && record.seq <= records[records.length - 1].seq) continue;
      records.push(record);
    }
    cache = records;
    return records;
  };

  const writeRecord = async (record: SessionRecord): Promise<SessionRecord> => {
    const line = await codec.encode(record);
    await options.storage.append(`${line}\n`);
    cache = [...(cache ?? []), record];
    return record;
  };

  return {
    async append(input) {
      const records = await load();
      const seq = input.seq ?? (records.length ? records[records.length - 1].seq + 1 : 0);
      if (records.some((r) => r.seq === seq)) throw new Error(`SessionLog 序号冲突：seq=${seq}`);
      return writeRecord({ ...input, seq, threadId: options.threadId, at: now() });
    },

    async read() {
      return [...(await load())];
    },

    async repair() {
      const records = await load();
      const added: SessionRecord[] = [];
      const openTurns = new Set<string>();
      const openTools = new Map<string, string>();
      for (const record of records) {
        if (record.type === "turn/start") openTurns.add(record.turnId);
        else if (record.type === "turn/end") openTurns.delete(record.turnId);
        if (record.type === "item" && record.payload) {
          const item = record.payload as TurnItem;
          if (isDanglingTool(item)) openTools.set(item.itemId, record.turnId);
          else if (item.type === "toolCall") openTools.delete(item.itemId);
        } else if (
          (record.type === "tool/unknown" || record.type === "tool/not-started") &&
          record.itemId
        ) {
          openTools.delete(record.itemId); // 已经补过结论，重复 repair 必须幂等
        }
      }
      let seq = records.length ? records[records.length - 1].seq + 1 : 0;
      for (const [itemId, turnId] of openTools) {
        const item: TurnItem = {
          type: "toolCall",
          itemId: itemId as never,
          threadId: options.threadId,
          turnId,
          seq: seq + added.length,
          name: "unknown",
          arguments: "{}",
          status: "unknown",
          result: "TOOL_OUTCOME_UNKNOWN：宿主重启，工具结果未知",
        } as unknown as TurnItem;
        added.push(
          await writeRecord({
            seq: seq + added.length,
            type: "tool/unknown",
            threadId: options.threadId,
            turnId,
            itemId,
            payload: item,
            at: now(),
          }),
        );
      }
      for (const turnId of openTurns) {
        added.push(
          await writeRecord({
            seq: seq + added.length,
            type: "turn/end",
            threadId: options.threadId,
            turnId,
            payload: { status: "aborted", reason: "HOST_RESTART" },
            at: now(),
          }),
        );
      }
      return { repaired: added.length > 0, added };
    },

    async snapshot() {
      const records = await load();
      const items: TurnItem[] = [];
      const pendingApprovals: AgentServerRequest[] = [];
      let lastSeq = 0;
      let sinceBoundary = 0;
      for (const record of records) {
        lastSeq = Math.max(lastSeq, record.seq);
        if (record.type === "item" && record.payload) {
          const item = record.payload as TurnItem;
          if (item.type === "contextCompaction") {
            items.length = 0;
            sinceBoundary = item.lastSeq + 1;
          } else items.push(item);
        } else if (record.type === "approval/request" && record.payload) {
          pendingApprovals.push(record.payload as AgentServerRequest);
        }
      }
      return {
        ok: true,
        threadId: options.threadId,
        snapshotItems: items.filter((item) => item.seq >= sinceBoundary),
        pendingApprovals,
        lastSeq,
      };
    },

    async lastSeq() {
      const records = await load();
      return records.length ? records[records.length - 1].seq : 0;
    },
  };
}

/** 测试/浏览器用的内存存储，便于无桌面桥时跑完整协议链。 */
export function createMemoryStorage(initial = ""): SessionStorage & { text(): string } {
  let value = initial;
  return {
    read: async () => value,
    append: async (text) => {
      value += text;
    },
    text: () => value,
  };
}
