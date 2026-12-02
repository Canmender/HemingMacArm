/**
 * P1 加密 SessionLog 的 web 侧桥（`window.__heming_sessionlog`）。
 *
 * 主进程（packages/desktop/sessionlog-store.js）负责用 safeStorage 加密并把记录
 * 落成 userData/sessions/<threadId>/session.v1.jsonl；这里只做**探测 + 类型 + 薄封装**：
 * - 浏览器端没有这个桥，所有 API 返回 null / 抛「不可用」，绝不造假桥、绝不 fetch 到服务器；
 * - renderer 拿不到密钥，所以 `read()` 返回主进程（经主窗守卫）解密后的记录，
 *   `codec.decode(line)` 只能还原本次会话中由 `codec.encode()` 写入并缓存的密文行；
 * - 记录结构镜像 @heming/agent-core 的 SessionRecord，但 web 不依赖 agent-core 包，
 *   因此在本文件内做结构化镜像（不 import 跨包类型）。
 */

/** 与 agent-core 的 SessionRecordType 逐字一致。 */
export type BridgeSessionRecordType =
  | "turn/start"
  | "item"
  | "approval/request"
  | "item/delta"
  | "surfaceReplace"
  | "turn/end"
  | "tool/unknown"
  | "tool/not-started";

const RECORD_TYPES = new Set<BridgeSessionRecordType>([
  "turn/start",
  "item",
  "approval/request",
  "item/delta",
  "surfaceReplace",
  "turn/end",
  "tool/unknown",
  "tool/not-started",
]);

/** 一条会话记录（threadId 是 shared 的 ThreadId 字符串值）。 */
export interface BridgeSessionRecord {
  seq: number;
  type: BridgeSessionRecordType;
  threadId: string;
  turnId: string;
  itemId?: string;
  payload?: unknown;
  at?: string;
}

/** append 的输入：seq 可省略，由适配器按 lastSeq()+1 补齐。 */
export type SessionLogAppendInput = Omit<BridgeSessionRecord, "seq"> & { seq?: number };

export type SessionLogFailureCode =
  | "invalid-thread"
  | "invalid-record"
  | "seq-conflict"
  | "unavailable"
  | "untrusted-sender"
  | "io";

export type SessionLogReadResponse =
  | { ok: true; threadId: string; records: BridgeSessionRecord[]; skipped: number }
  | { ok: false; code?: SessionLogFailureCode; error: string };

export type SessionLogAppendResponse =
  | { ok: true; threadId: string; record: BridgeSessionRecord; seq: number; line: string }
  | { ok: false; code?: SessionLogFailureCode; error: string };

/** preload 暴露的 `window.__heming_sessionlog` 表面（形状与 preload.js 一一对应）。 */
export interface SessionLogBridge {
  read(payload: { threadId: string }): Promise<SessionLogReadResponse>;
  append(payload: { threadId: string; record: BridgeSessionRecord }): Promise<SessionLogAppendResponse>;
}

/** 形状校验：结构测试与运行期都只认这一种记录形状。 */
export function isBridgeSessionRecord(value: unknown): value is BridgeSessionRecord {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const rec = value as Record<string, unknown>;
  return (
    Number.isSafeInteger(rec.seq) &&
    (rec.seq as number) >= 0 &&
    typeof rec.type === "string" &&
    RECORD_TYPES.has(rec.type as BridgeSessionRecordType) &&
    typeof rec.threadId === "string" &&
    rec.threadId.length > 0 &&
    typeof rec.turnId === "string" &&
    rec.turnId.length > 0 &&
    (rec.itemId === undefined || typeof rec.itemId === "string") &&
    (rec.at === undefined || typeof rec.at === "string")
  );
}

/** 归一化记录（丢掉夹带字段）；非法输入返回 null，绝不猜测/修补。 */
export function normalizeSessionRecord(value: unknown): BridgeSessionRecord | null {
  if (!isBridgeSessionRecord(value)) return null;
  const rec = value as BridgeSessionRecord;
  const out: BridgeSessionRecord = {
    seq: rec.seq,
    type: rec.type,
    threadId: rec.threadId,
    turnId: rec.turnId,
  };
  if (rec.itemId !== undefined) out.itemId = rec.itemId;
  if (rec.payload !== undefined) out.payload = rec.payload;
  if (rec.at !== undefined) out.at = rec.at;
  return out;
}

/** 取桥：桌面端有、浏览器端没有；形状不全（老安装包）也算没有。 */
export function getSessionLogBridge(): SessionLogBridge | null {
  if (typeof window === "undefined") return null;
  const bridge = (window as unknown as { __heming_sessionlog?: Partial<SessionLogBridge> })
    .__heming_sessionlog;
  if (!bridge || typeof bridge.read !== "function" || typeof bridge.append !== "function") return null;
  return bridge as SessionLogBridge;
}

export function hasSessionLogBridge(): boolean {
  return getSessionLogBridge() !== null;
}

/** SessionCodec 风格的异步编解码：encode 写盘并返回密文行，decode 只解本会话缓存。 */
export interface SessionLogCodecAdapter {
  encode(record: BridgeSessionRecord): Promise<string>;
  decode(line: string): Promise<BridgeSessionRecord | null>;
}

/** 绑定到单个 threadId 的高层适配器（read / append / lastSeq + codec）。 */
export interface SessionLogAdapter {
  readonly threadId: string;
  read(): Promise<BridgeSessionRecord[]>;
  append(input: SessionLogAppendInput): Promise<BridgeSessionRecord>;
  lastSeq(): Promise<number>;
  readonly codec: SessionLogCodecAdapter;
}

/**
 * 创建 thread 级适配器。没有桥（浏览器/老安装包）时返回 null，调用方必须走无日志分支。
 * 显式传 bridge 便于测试与未来依赖注入；传 null 可强制模拟浏览器。
 */
export function createSessionLogAdapter(
  threadId: string,
  bridge: SessionLogBridge | null = getSessionLogBridge(),
): SessionLogAdapter | null {
  if (!bridge || typeof bridge.read !== "function" || typeof bridge.append !== "function") return null;
  if (typeof threadId !== "string" || !threadId || threadId.includes("\u0000")) return null;

  // renderer 没有解密密钥：只缓存本次会话由 encode/append 产生的「密文行 → 记录」映射。
  const decodedThisSession = new Map<string, BridgeSessionRecord>();

  const adapter: SessionLogAdapter = {
    threadId,
    async read() {
      const response = (await bridge.read({ threadId })) as SessionLogReadResponse | null | undefined;
      if (!response || response.ok !== true || !Array.isArray(response.records)) {
        throw new Error(response && !response.ok ? `SessionLog 读取失败：${response.error}` : "SessionLog 读取失败：无效响应");
      }
      return response.records
        .filter((record) => isBridgeSessionRecord(record) && record.threadId === threadId)
        .map((record) => normalizeSessionRecord(record) as BridgeSessionRecord)
        .sort((a, b) => a.seq - b.seq);
    },
    async append(input) {
      const seq = input.seq ?? (await adapter.lastSeq()) + 1;
      const record = normalizeSessionRecord({ ...input, seq, threadId });
      if (!record) throw new Error("SessionLog 写入失败：记录形状不合法");
      const response = (await bridge.append({ threadId, record })) as SessionLogAppendResponse | null | undefined;
      if (!response || response.ok !== true) {
        throw new Error(response && !response.ok ? `SessionLog 写入失败：${response.error}` : "SessionLog 写入失败：无效响应");
      }
      const saved = normalizeSessionRecord(response.record);
      if (!saved || saved.threadId !== threadId) throw new Error("SessionLog 写入失败：返回记录无效");
      if (typeof response.line === "string" && response.line) decodedThisSession.set(response.line, saved);
      return saved;
    },
    async lastSeq() {
      const records = await adapter.read();
      return records.reduce((max, record) => Math.max(max, record.seq), -1);
    },
    codec: {
      async encode(record) {
        const clean = normalizeSessionRecord({ ...record, threadId });
        if (!clean) throw new Error("SessionLog 编码失败：记录形状不合法");
        const response = (await bridge.append({ threadId, record: clean })) as SessionLogAppendResponse | null | undefined;
        if (!response || response.ok !== true || !normalizeSessionRecord(response.record)) {
          throw new Error("SessionLog 编码失败：写入未成功");
        }
        const line = typeof response.line === "string" ? response.line : "";
        if (line) decodedThisSession.set(line, clean);
        return line;
      },
      async decode(line) {
        return typeof line === "string" ? (decodedThisSession.get(line) ?? null) : null;
      },
    },
  };
  return adapter;
}

/** 只要 SessionCodec 风格编解码器时使用（read/lastSeq 仍走 createSessionLogAdapter）。 */
export function createSessionLogCodec(
  threadId: string,
  bridge: SessionLogBridge | null = getSessionLogBridge(),
): SessionLogCodecAdapter | null {
  return createSessionLogAdapter(threadId, bridge)?.codec ?? null;
}
