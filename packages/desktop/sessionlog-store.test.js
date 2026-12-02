"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const {
  aadFor,
  normalizeThreadId,
  validateRecord,
  encodeLine,
  decodeLine,
  createSessionLogStore,
  registerSessionLogIpc,
} = require("./sessionlog-store.js");

// 测试替身：可逆的 base64「密文」，只用来验证信封与 fail-closed 逻辑；
// 生产路径走 secret-store.encryptAsync / decryptAsync（safeStorage）。
const encrypt = async (plain) => `ENC:${Buffer.from(plain, "utf8").toString("base64")}`;
const decrypt = async (line) =>
  typeof line === "string" && line.startsWith("ENC:")
    ? Buffer.from(line.slice(4), "base64").toString("utf8")
    : null;

const baseRecord = { seq: 0, type: "turn/start", threadId: "t1", turnId: "r1", payload: { input: "你好" } };

test("aadFor 与 agent-core 的口径逐字一致", () => {
  assert.equal(aadFor("t1", 7), "heming-session:t1:7");
  assert.equal(aadFor("abc-1", 0), "heming-session:abc-1:0");
});

test("normalizeThreadId 只放行安全文件名，挡住路径穿越与保留名", () => {
  assert.equal(normalizeThreadId("thread_1.a-b"), "thread_1.a-b");
  for (const bad of ["", "..", "../x", "a/b", "a\\b", "a..b", "CON", "con.txt", "a b", "a\u0000b", "x".repeat(129), null, 42]) {
    assert.equal(normalizeThreadId(bad), null, `不应接受 ${String(bad)}`);
  }
});

test("validateRecord 校验字段、夹带字段与大小上限", () => {
  assert.deepEqual(validateRecord(baseRecord, "t1"), baseRecord);
  assert.equal(validateRecord(baseRecord, "other"), null, "threadId 与路径不一致必须拒绝");
  assert.equal(validateRecord({ ...baseRecord, seq: -1 }, "t1"), null);
  assert.equal(validateRecord({ ...baseRecord, seq: 1.5 }, "t1"), null);
  assert.equal(validateRecord({ ...baseRecord, type: "bogus" }, "t1"), null);
  assert.equal(validateRecord({ ...baseRecord, turnId: 7 }, "t1"), null);
  assert.equal(validateRecord({ ...baseRecord, payload: "x".repeat(600_000) }, "t1"), null);
  const clean = validateRecord({ ...baseRecord, extra: "drop" }, "t1");
  assert.equal(clean.extra, undefined);
});

test("encodeLine/decodeLine：落盘无明文，aad 串号/坏行一律跳过", async () => {
  const line = await encodeLine(baseRecord, encrypt);
  assert.ok(!line.includes("你好"), "密文行不得含会话内容");
  assert.ok(!line.includes("turn/start"), "密文行不得含记录结构明文");
  assert.deepEqual(await decodeLine(line, decrypt, "t1"), baseRecord);
  assert.equal(await decodeLine(line, decrypt, "other"), null, "AAD 绑定 threadId");
  assert.equal(await decodeLine("not-base64!!!", decrypt, "t1"), null);
  assert.equal(await decodeLine(line, async () => null, "t1"), null);

  // 篡改内层 aad（即使外层密文能解开也必须拒绝）
  const forged = await encrypt(JSON.stringify({ v: 1, aad: aadFor("t1", 99), record: baseRecord }));
  assert.equal(await decodeLine(forged, decrypt, "t1"), null);
});

test("createSessionLogStore：append/read 往返、坏行跳过、fail closed", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "heming-sessionlog-test-"));
  t.after(async () => fs.rm(dir, { recursive: true, force: true }));
  const store = createSessionLogStore({ rootDir: dir, encrypt, decrypt });

  assert.deepEqual(await store.read({ threadId: "t1" }), { ok: true, threadId: "t1", records: [], skipped: 0 });
  const appended = await store.append({ threadId: "t1", record: baseRecord });
  assert.equal(appended.ok, true);
  assert.equal(appended.seq, 0);
  const second = await store.append({
    threadId: "t1",
    record: { seq: 1, type: "item", threadId: "t1", turnId: "r1", payload: { text: "secret" } },
  });
  assert.equal(second.ok, true);

  const file = path.join(dir, "t1", "session.v1.jsonl");
  const raw = await fs.readFile(file, "utf8");
  assert.ok(!raw.includes("你好") && !raw.includes("secret"), "磁盘内容必须全是密文");

  // 插入一条坏行 + 一条 aad 串号行：读取时跳过，不抛异常
  const forged = await encrypt(JSON.stringify({ v: 1, aad: aadFor("t1", 42), record: baseRecord }));
  await fs.appendFile(file, `{坏行\n${forged}\n`, "utf8");
  const read = await store.read({ threadId: "t1" });
  assert.equal(read.ok, true);
  assert.deepEqual(read.records.map((r) => r.seq), [0, 1]);
  assert.equal(read.skipped, 2);

  assert.equal((await store.append({ threadId: "t1", record: baseRecord })).code, "seq-conflict");
  assert.equal((await store.append({ threadId: "../bad", record: baseRecord })).code, "invalid-thread");
  assert.equal((await store.append({ threadId: "t1", record: { ...baseRecord, seq: 9, type: "bogus" } })).code, "invalid-record");

  // 加密不可用时绝不落明文
  const broken = createSessionLogStore({ rootDir: dir, encrypt: async () => null, decrypt });
  assert.equal((await broken.append({ threadId: "t2", record: { ...baseRecord, threadId: "t2" } })).code, "unavailable");
  await assert.rejects(fs.stat(path.join(dir, "t2", "session.v1.jsonl")));
});

test("registerSessionLogIpc 用 secureIpc 注册两条守卫通道", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "heming-sessionlog-ipc-test-"));
  try {
    const handlers = new Map();
    const secureIpc = { handle: (channel, listener) => handlers.set(channel, listener) };
    registerSessionLogIpc(secureIpc, { rootDir: dir, encrypt, decrypt });
    assert.deepEqual([...handlers.keys()].sort(), ["sessionlog:append", "sessionlog:read"]);
    const res = await handlers.get("sessionlog:append")({}, { threadId: "t1", record: baseRecord });
    assert.equal(res.ok, true);
    const read = await handlers.get("sessionlog:read")({}, { threadId: "t1" });
    assert.equal(read.records.length, 1);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
