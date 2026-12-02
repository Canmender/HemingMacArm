"use strict";
/**
 * P1 加密 SessionLog 的桌面端落盘桥（Thread/Turn/Item + JSONL）。
 *
 * 设计红线（docs/ARCHITECTURE.md P1）：
 * - 会话记录**只在本地**以密文 JSONL 存在：`userData/sessions/<threadId>/session.v1.jsonl`；
 * - 每行就是一条 base64 密文，明文（对话内容、工具参数、审批内容）绝不进日志、绝不上传；
 * - 复用 `secret-store.js` 的 `encryptAsync` / `decryptAsync`（Electron safeStorage，
 *   Windows DPAPI / macOS 钥匙串 / Linux 密钥环），不另造一套密钥；
 * - safeStorage 没有 AAD 入参，所以把 `aadFor(threadId, seq)` 放进**被加密的**内层信封；
 *   解密后逐条核对信封 aad 与记录所属 threadId/seq，任何不符都当坏行跳过（fail closed）。
 *   密文本身由 safeStorage 的 AEAD 保护，外层没有明文头。
 *
 * 本模块不引网络能力，也不打印记录内容；失败只回通用错误码，便于结构测试钉住。
 */

const fs = require("node:fs/promises");
const path = require("node:path");

const SESSIONLOG_READ_CHANNEL = "sessionlog:read";
const SESSIONLOG_APPEND_CHANNEL = "sessionlog:append";
const SESSIONLOG_CHANNELS = Object.freeze([SESSIONLOG_READ_CHANNEL, SESSIONLOG_APPEND_CHANNEL]);

const LOG_FILENAME = "session.v1.jsonl";
const MAX_THREAD_ID_CHARS = 128;
/** 单条记录序列化后的字符上限（与 secret-store MAX_SECRET_CHARS 同量级）。 */
const MAX_RECORD_CHARS = 512 * 1024;
/** 单行密文上限：base64 膨胀 + 内层信封开销留一点余量。 */
const MAX_LINE_CHARS = 768 * 1024;
/** 单次读取最多扫描多少行，防止超大文件把主进程卡死。 */
const MAX_LINES_PER_READ = 20_000;

// 与 packages/agent-core/src/sessionLog.ts 的 SessionRecordType 保持逐字一致。
const RECORD_TYPES = new Set([
  "turn/start",
  "item",
  "approval/request",
  "item/delta",
  "surfaceReplace",
  "turn/end",
  "tool/unknown",
  "tool/not-started",
]);

/** Windows 保留设备名（含扩展名形式，如 CON.txt）不能当目录名。 */
const WINDOWS_RESERVED = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;

/** AAD 口径必须与 agent-core 的 `aadFor` 完全一致（同串、同分隔）。 */
function aadFor(threadId, seq) {
  return `heming-session:${threadId}:${seq}`;
}

/**
 * 会话 ID → 安全的目录名。
 *
 * threadId 来自渲染层（不可信），只允许一层简单名字：ASCII 字母数字/_ . -，
 * 不带空白、点段、分隔符、NUL 或 Windows 保留名 → 绝对拼不出 `..` / 绝对路径。
 * 不合法一律返回 null（调用方 fail closed），绝不「修一修继续用」。
 */
function normalizeThreadId(raw) {
  if (typeof raw !== "string") return null;
  const id = raw;
  if (!id || id.length > MAX_THREAD_ID_CHARS) return null;
  if (!/^[A-Za-z0-9._-]+$/.test(id)) return null;
  if (id === "." || id === ".." || id.includes("..") || id.includes("\u0000")) return null;
  if (WINDOWS_RESERVED.test(id)) return null;
  return id;
}

/**
 * 记录形状校验（不信任渲染层传来的对象）。
 *
 * @param {unknown} raw 待校验记录
 * @param {string} [expectedThreadId] 若给出，threadId 必须与之完全相等
 * @returns {Record<string, unknown> | null} 归一化后的新对象，或 null
 */
function validateRecord(raw, expectedThreadId) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const { seq, type, threadId, turnId, itemId, payload, at } = raw;
  if (!Number.isSafeInteger(seq) || seq < 0) return null;
  if (typeof type !== "string" || !RECORD_TYPES.has(type)) return null;
  if (typeof threadId !== "string" || !threadId) return null;
  if (expectedThreadId !== undefined && threadId !== expectedThreadId) return null;
  if (typeof turnId !== "string" || !turnId) return null;
  if (itemId !== undefined && typeof itemId !== "string") return null;
  if (at !== undefined && typeof at !== "string") return null;

  let serialized;
  try {
    serialized = JSON.stringify(raw);
  } catch {
    return null; // 循环引用 / BigInt 等不可序列化内容
  }
  if (!serialized || serialized.length > MAX_RECORD_CHARS) return null;

  // 只保留协议字段，丢掉调用方可能夹带的额外属性（含 __proto__ 等）。
  const clean = { seq, type, threadId, turnId };
  if (itemId !== undefined) clean.itemId = itemId;
  if (payload !== undefined) clean.payload = payload;
  if (at !== undefined) clean.at = at;
  return clean;
}

/** 把一条记录封成「一行密文」；加密不可用 / 密文异常都抛错，绝不退回明文。 */
async function encodeLine(record, encrypt) {
  if (typeof encrypt !== "function" || !record) throw new Error("sessionlog: encryption unavailable");
  const plain = JSON.stringify({ v: 1, aad: aadFor(record.threadId, record.seq), record });
  if (plain.length > MAX_LINE_CHARS) throw new Error("sessionlog: record too large");
  const line = await encrypt(plain);
  if (typeof line !== "string" || !line || line.length > MAX_LINE_CHARS) {
    throw new Error("sessionlog: invalid ciphertext");
  }
  if (line.includes("\n") || line.includes("\r")) throw new Error("sessionlog: invalid ciphertext");
  return line;
}

/** 解一行密文；任何异常（坏 base64 / 解不开 / 信封不匹配 / 形状不对）都返回 null。 */
async function decodeLine(line, decrypt, threadId) {
  if (typeof line !== "string" || typeof decrypt !== "function" || !threadId) return null;
  const cipher = line.trim(); // 容忍 CRLF 与行尾空白
  if (!cipher || cipher.length > MAX_LINE_CHARS || /[\r\n]/.test(cipher)) return null;

  let plain;
  try {
    plain = await decrypt(cipher);
  } catch {
    return null;
  }
  if (typeof plain !== "string" || !plain) return null;

  let envelope;
  try {
    envelope = JSON.parse(plain);
  } catch {
    return null;
  }
  if (!envelope || envelope.v !== 1) return null;
  const record = validateRecord(envelope.record, threadId);
  if (!record) return null;
  // AAD 绑定的是「路径所属 threadId + 记录自身 seq」；串号 / 改 seq 的行一律丢弃。
  if (envelope.aad !== aadFor(threadId, record.seq)) return null;
  return record;
}

function failure(code, error) {
  return { ok: false, code, error };
}

/**
 * 创建存储实例。encrypt/decrypt 必须是 `secret-store.js` 的异步函数（或测试替身），
 * rootDir 由主进程给到 `userData/sessions`，渲染层不能指定。
 */
function createSessionLogStore({ rootDir, encrypt, decrypt } = {}) {
  if (typeof rootDir !== "string" || !rootDir) throw new TypeError("sessionlog: rootDir required");
  if (typeof encrypt !== "function" || typeof decrypt !== "function") {
    throw new TypeError("sessionlog: encrypt/decrypt functions required");
  }
  const root = path.resolve(rootDir);
  /** @type {Map<string, Promise<unknown>>} 按 threadId 串行的写队列 */
  const queues = new Map();

  function fileFor(id) {
    return path.join(root, id, LOG_FILENAME);
  }

  async function read(payload) {
    const id = normalizeThreadId(payload && payload.threadId);
    if (!id) return failure("invalid-thread", "无效会话 ID");

    let text;
    try {
      text = await fs.readFile(fileFor(id), "utf8");
    } catch (err) {
      if (err && err.code === "ENOENT") return { ok: true, threadId: id, records: [], skipped: 0 };
      return failure("io", "读取会话日志失败"); // 不回传 err，避免把内容碎片带给渲染层
    }

    const lines = text.split(/\r?\n/);
    const records = [];
    let skipped = Math.max(0, lines.length - MAX_LINES_PER_READ);
    for (const line of lines.slice(0, MAX_LINES_PER_READ)) {
      if (!line.trim()) continue;
      const record = await decodeLine(line, decrypt, id);
      if (record) records.push(record);
      else skipped += 1; // 坏行/残行跳过，不阻断后续记录
    }
    return { ok: true, threadId: id, records, skipped };
  }

  async function appendLocked(id, record) {
    const dir = path.join(root, id);
    const file = fileFor(id);
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });

    const existing = await read({ threadId: id });
    if (!existing.ok) return existing;
    let maxSeq = -1;
    for (const old of existing.records) if (old.seq > maxSeq) maxSeq = old.seq;
    if (record.seq <= maxSeq) return failure("seq-conflict", "seq 必须严格单调递增");

    let line;
    try {
      line = await encodeLine(record, encrypt);
    } catch {
      return failure("unavailable", "本机加密不可用");
    }
    try {
      await fs.appendFile(file, `${line}\n`, { encoding: "utf8", mode: 0o600 });
    } catch {
      return failure("io", "写入会话日志失败");
    }
    return { ok: true, threadId: id, record, seq: record.seq, line };
  }

  async function append(payload) {
    const id = normalizeThreadId(payload && payload.threadId);
    if (!id) return failure("invalid-thread", "无效会话 ID");
    const record = validateRecord(payload.record, id);
    if (!record) return failure("invalid-record", "无效会话记录");

    // 同一 thread 的 append 串行执行：seq 检查 + 落盘是一段临界区。
    const prev = queues.get(id) || Promise.resolve();
    const next = prev.then(() => appendLocked(id, record));
    const guarded = next.catch(() => undefined);
    queues.set(id, guarded);
    try {
      return await next;
    } catch {
      return failure("io", "写入会话日志失败");
    } finally {
      if (queues.get(id) === guarded) queues.delete(id);
    }
  }

  return { read, append };
}

/** 用主进程的 secureIpc 门面注册；清单在 main.js 的 TRUSTED_CHANNELS 里同步。 */
function registerSessionLogIpc(secureIpc, options) {
  if (!secureIpc || typeof secureIpc.handle !== "function") {
    throw new TypeError("sessionlog: secureIpc required");
  }
  const store = createSessionLogStore(options);
  // 通道名写在这里而不是用常量：main.test.js 的结构测试按字面量扫描注册点，
  // 保证 TRUSTED_CHANNELS / preload / 主进程注册三处不会漂移。
  secureIpc.handle("sessionlog:read", async (_event, payload) => store.read(payload));
  secureIpc.handle("sessionlog:append", async (_event, payload) => store.append(payload));
  return store;
}

module.exports = {
  SESSIONLOG_CHANNELS,
  SESSIONLOG_READ_CHANNEL,
  SESSIONLOG_APPEND_CHANNEL,
  LOG_FILENAME,
  MAX_LINES_PER_READ,
  aadFor,
  normalizeThreadId,
  validateRecord,
  encodeLine,
  decodeLine,
  createSessionLogStore,
  registerSessionLogIpc,
};
