import { describe, it, expect, afterEach } from "vitest";
import { createHash, randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  blobKeyFor,
  createSqliteStore,
  defaultBlobsDir,
  migrateSharedFilesToBlobs,
  resolveBlobPath,
} from "./sqliteStore.js";
import { SYSTEM_AGENT_ID } from "@heming/shared";
import { openDb, initSchema, resolveDbPath } from "./db.js";

// node:sqlite 与 db.ts 同法经 createRequire 原生加载（静态 import 会被 vite-node 剥前缀）
const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");

const tmpDirs: string[] = [];
afterEach(() => {
  while (tmpDirs.length) rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});
const newDbPath = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "heming-persist-"));
  tmpDirs.push(dir);
  return join(dir, "p.db");
};

describe("sqlite 持久化专项", () => {
  it("旧库（无信封列）幂等迁移后 reencrypt 同口径：明文 payload 清空", () => {
    const dbPath = newDbPath();
    const legacy = new DatabaseSync(dbPath);
    legacy.exec(`
      CREATE TABLE conversations (id TEXT PRIMARY KEY, kind TEXT NOT NULL, name TEXT, created_by TEXT);
      CREATE TABLE messages (
        id TEXT PRIMARY KEY, conv_id TEXT NOT NULL, sender_type TEXT NOT NULL, sender_id TEXT NOT NULL,
        payload TEXT NOT NULL, reply_to TEXT, created_at TEXT NOT NULL, recalled_at TEXT
      );
      INSERT INTO conversations (id, kind) VALUES ('c-legacy', 'agent');
      INSERT INTO messages (id, conv_id, sender_type, sender_id, payload, reply_to, created_at, recalled_at)
        VALUES ('m-legacy', 'c-legacy', 'user', 'u1', '{"text":"旧库明文"}', 'r-old', '2026-10-01T00:00:00.000Z', NULL);
    `);
    legacy.close();

    const s = createSqliteStore(dbPath);
    // 迁移后存量行：enc 按 DEFAULT 回填 plain，明文尚在（重封前口径）
    const before = s.listMessages("c-legacy")[0];
    expect(before).toMatchObject({ enc: "plain" });
    expect(before.payload.text).toBe("旧库明文");
    // d.54 契约不再有 replyTo 字段（DB 列保留但不再出站）
    expect("replyTo" in before).toBe(false);

    const res = s.reencryptMessage("m-legacy", "u1", { cipher: "Q2lwaGVy", chainKid: "kid1", n: 0 });
    expect(res.ok).toBe(true);

    const after = s.listMessages("c-legacy")[0];
    expect(after).toMatchObject({ enc: "e2e", cipher: "Q2lwaGVy", chainKid: "kid1", n: 0 });
    expect(after.payload).toEqual({ text: "" }); // 明文占位清空（出站无原文）
    s.close();
  });

  it("close 后重开同路径：用户/智能体会话/消息全量保留", () => {
    const dbPath = newDbPath();
    const s1 = createSqliteStore(dbPath);
    const a = s1.createUser("alice", "hash-a", "爱丽丝");
    const conv = s1.createAgentConversation(a.id, SYSTEM_AGENT_ID);
    s1.addMessage(conv.id, "user", a.id, { text: "重启后还在" });
    s1.close();

    const s2 = createSqliteStore(dbPath);
    expect(s2.findUserByUsername("alice")?.user.displayName).toBe("爱丽丝");
    const convs = s2.listConversations(a.id);
    expect(convs).toHaveLength(1);
    expect(convs[0]).toMatchObject({ type: "agent", unreadCount: 0 });
    expect(s2.listMessages(conv.id).map((m) => m.payload.text)).toEqual(["重启后还在"]);
    s2.close();
  });

  it("启动迁移：旧自建智能体会话改挂 system-assistant、删 agent 行、消息保留且幂等", () => {
    const dbPath = newDbPath();
    // 预置「单智能体化之前」的库：用户 + 自建 agent + 挂在它下面的一对一会话 + 消息。
    const legacy = openDb(dbPath);
    legacy.exec(`
      INSERT INTO users (id, username, password_hash, display_name) VALUES ('u1', 'alice', 'h', '爱丽丝');
      INSERT INTO agents (id, owner_id, name, avatar, description, system_prompt)
        VALUES ('a-custom', 'u1', '我的助手', NULL, '自建', '你是我的助手');
      INSERT INTO conversations (id, kind, name, created_by) VALUES ('c-legacy', 'agent', '旧会话', 'u1');
      INSERT INTO conversation_members (conv_id, member_id) VALUES ('c-legacy', 'u1');
      INSERT INTO conversation_agents (conv_id, agent_id) VALUES ('c-legacy', 'a-custom');
      INSERT INTO messages (id, conv_id, sender_type, sender_id, payload, created_at)
        VALUES ('m1', 'c-legacy', 'user', 'u1', '{"text":"历史消息"}', '2026-10-01T00:00:00.000Z');
    `);
    legacy.close();

    const s = createSqliteStore(dbPath);
    expect(s.listAgents().map((a) => a.id)).toEqual([SYSTEM_AGENT_ID]);
    expect(s.conversationAgentId("c-legacy")).toBe(SYSTEM_AGENT_ID);
    expect(s.listConversations("u1").map((c) => c.id)).toEqual(["c-legacy"]);
    expect(s.listMessages("c-legacy").map((m) => m.payload.text)).toEqual(["历史消息"]);
    // 拿旧自建 id 建会话：归一为 system-assistant 并幂等命中迁移后的旧会话（不会新建出挂旧 id 的会话）
    expect(s.createAgentConversation("u1", "a-custom").id).toBe("c-legacy");
    // 幂等：再次显式迁移不改变任何结果
    s.ensureSystemAgents();
    expect(s.listAgents()).toHaveLength(1);
    expect(s.conversationAgentId("c-legacy")).toBe(SYSTEM_AGENT_ID);
    s.close();

    // 重开（再次走构造迁移）仍不重复、不丢数据
    const s2 = createSqliteStore(dbPath);
    expect(s2.listAgents().map((a) => a.id)).toEqual([SYSTEM_AGENT_ID]);
    expect(s2.conversationAgentId("c-legacy")).toBe(SYSTEM_AGENT_ID);
    expect(s2.listMessages("c-legacy").map((m) => m.payload.text)).toEqual(["历史消息"]);
    s2.close();
  });

  it("幂等建表：同路径重复 openDb/initSchema 不报错且数据保留", () => {
    const dbPath = newDbPath();
    const s1 = createSqliteStore(dbPath);
    s1.createUser("x", "hash", "埃克斯");
    s1.close();
    const db = openDb(dbPath);
    initSchema(db);
    initSchema(db);
    db.close();
    const s2 = createSqliteStore(dbPath);
    expect(s2.findUserByUsername("x")?.user.displayName).toBe("埃克斯");
    s2.close();
  });

  it("resolveDbPath：默认 ./data/heming.db；HEMING_DB_PATH 覆盖且 trim", () => {
    const prev = process.env.HEMING_DB_PATH;
    try {
      delete process.env.HEMING_DB_PATH;
      expect(resolveDbPath()).toBe("./data/heming.db");
      process.env.HEMING_DB_PATH = "  /data/x.db  ";
      expect(resolveDbPath()).toBe("/data/x.db");
      process.env.HEMING_DB_PATH = "   ";
      expect(resolveDbPath()).toBe("./data/heming.db");
    } finally {
      if (prev === undefined) delete process.env.HEMING_DB_PATH;
      else process.env.HEMING_DB_PATH = prev;
    }
  });

  it("用户名冲突 / updateProfile / listMessages limit 升序截断", () => {
    const s = createSqliteStore(newDbPath());
    const a = s.createUser("alice", "h", "爱丽丝");
    expect(() => s.createUser("alice", "h", "A2")).toThrow("username taken");
    const renamed = s.updateProfile(a.id, { displayName: "新名" });
    expect(renamed.displayName).toBe("新名");
    expect(renamed.avatar).toBeUndefined();
    expect(s.findUserById(a.id)!.displayName).toBe("新名");
    expect(() => s.updateProfile("nope", { displayName: "X" })).toThrow("user not found");

    const conv = s.createAgentConversation(a.id, SYSTEM_AGENT_ID);
    s.addMessage(conv.id, "user", a.id, { text: "一" });
    s.addMessage(conv.id, "user", a.id, { text: "二" });
    s.addMessage(conv.id, "user", a.id, { text: "三" });
    expect(s.listMessages(conv.id, 2).map((m) => m.payload.text)).toEqual(["二", "三"]);
    s.close();
  });

  it("旧库 sessions 无 expires_at：幂等补列，老会话不过期（升级不踢人）", () => {
    const dbPath = newDbPath();
    const legacy = new DatabaseSync(dbPath);
    legacy.exec(`
      CREATE TABLE users (
        id TEXT PRIMARY KEY, username TEXT UNIQUE NOT NULL, password_hash TEXT NOT NULL,
        display_name TEXT NOT NULL, avatar TEXT
      );
      CREATE TABLE sessions (
        token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, created_at TEXT NOT NULL
      );
      INSERT INTO users (id, username, password_hash, display_name) VALUES ('u1', 'alice', 'h', '爱丽丝');
      INSERT INTO sessions (token_hash, user_id, created_at) VALUES ('legacy-hash', 'u1', '2020-01-01T00:00:00.000Z');
    `);
    legacy.close();

    const s = createSqliteStore(dbPath);
    // 迁移后老行 expires_at 为 NULL → 视为不过期（升级那一刻不把已登录设备踢下线）。
    expect(s.sessionUserId("legacy-hash")).toBe("u1");
    s.close();

    const raw = new DatabaseSync(dbPath);
    const cols = raw.prepare("PRAGMA table_info(sessions)").all() as Array<{ name: string }>;
    expect(cols.some((c) => c.name === "expires_at")).toBe(true);
    raw.close();
  });

  it("FTS：写入即可搜；索引被清空后重启自动回填", () => {
    const dbPath = newDbPath();
    const s1 = createSqliteStore(dbPath);
    const a = s1.createUser("alice", "h", "爱丽丝");
    const conv = s1.createAgentConversation(a.id, SYSTEM_AGENT_ID);
    const msg = s1.addMessage(conv.id, "user", a.id, { text: "回填用的中文消息" });

    // 写入路径同步索引：不用等重启/回填。
    const immediate = s1.searchMessages("中文消息", {
      conversationIds: [conv.id],
      limit: 10,
      maxScanned: 100,
    });
    expect(immediate?.hits.map((h) => h.messageId)).toEqual([msg.id]);
    s1.close();

    // 模拟旧库/索引丢失：清空 messages_fts，重开 store 走启动回填。
    const raw = new DatabaseSync(dbPath);
    raw.exec("DELETE FROM messages_fts");
    raw.close();

    const s2 = createSqliteStore(dbPath);
    const backfilled = s2.searchMessages("中文消息", {
      conversationIds: [conv.id],
      limit: 10,
      maxScanned: 100,
    });
    expect(backfilled?.hits.map((h) => h.messageId)).toEqual([msg.id]);
    s2.close();
  });

  it("团队：最近活跃与动向持久化（重开后仍在，幂等键仍生效）", () => {
    const dbPath = newDbPath();
    const s1 = createSqliteStore(dbPath);
    const a = s1.createUser("alice", "h", "爱丽丝");
    s1.touchUser(a.id);
    const item = {
      kind: "task" as const,
      title: "写周报",
      occurredAt: "2026-11-02T08:00:00.000Z",
      sourceId: "task:1",
    };
    expect(s1.addTeamActivity(a.id, item)).toBe(true);
    expect(s1.addTeamActivity(a.id, item)).toBe(false);
    s1.close();

    const s2 = createSqliteStore(dbPath);
    expect(s2.listTeamMembers().find((m) => m.user.id === a.id)?.lastSeenAt).toBeTruthy();
    expect(s2.listTeamActivities()).toHaveLength(1);
    expect(s2.addTeamActivity(a.id, item)).toBe(false);
    expect(s2.clearTeamActivities(a.id)).toBe(1);
    expect(s2.listTeamActivities()).toEqual([]);
    s2.close();
  });
});

/** REQ-025：共享文件二进制外置 + 路径夹逼 + 旧库迁移 + DB 体积回归。 */
describe("REQ-025 共享文件 blobs 外置", () => {
  const meta = (id: string, size: number) => ({
    id,
    owner: "u1",
    name: `${id}.bin`,
    mime: "application/octet-stream",
    size,
    updatedAt: "2026-11-22T00:00:00.000Z",
  });

  it("新行：字节写进 <dataDir>/blobs/，SQLite 只留元数据/哈希；读取、列举、删除一致", () => {
    const dbPath = newDbPath();
    const bytes = Buffer.from("REQ-025 二进制载荷".repeat(40), "utf8");
    const b64 = bytes.toString("base64");
    const m = meta("file-1", bytes.length);
    const s = createSqliteStore(dbPath);
    expect(s.addFile(m, b64)).toEqual(m);

    const raw = new DatabaseSync(dbPath);
    const row = raw.prepare("SELECT content_base64, blob_key, content_hash FROM shared_files WHERE id = ?").get(m.id) as {
      content_base64: string;
      blob_key: string;
      content_hash: string;
    };
    raw.close();
    expect(row.content_base64).toBe("");
    expect(row.blob_key).toBe(blobKeyFor(m.id));
    expect(row.content_hash).toBe(createHash("sha256").update(bytes).digest("hex"));
    expect(statSync(join(defaultBlobsDir(dbPath), row.blob_key)).size).toBe(bytes.length);

    expect(s.getFile(m.id)).toEqual({ meta: m, contentBase64: b64 });
    expect(s.listFiles()).toEqual([m]);
    expect(s.deleteFile(m.id)).toBe(true);
    expect(existsSync(join(defaultBlobsDir(dbPath), row.blob_key))).toBe(false);
    expect(s.getFile(m.id)).toBeNull();
    expect(s.deleteFile(m.id)).toBe(false);
    s.close();
  });

  it("旧行：blob_key 为空时惰性读 content_base64；一键迁移后清空该列且可重复跑", () => {
    const dbPath = newDbPath();
    const bytes = Buffer.from("legacy payload", "utf8");
    const b64 = bytes.toString("base64");
    const legacy = openDb(dbPath);
    legacy.exec(
      `INSERT INTO shared_files (id, owner, name, mime, size, updated_at, content_base64)
       VALUES ('old', 'u1', 'old.txt', 'text/plain', ${bytes.length}, '2026-01-01T00:00:00.000Z', '${b64}')`,
    );
    legacy.close();

    const s1 = createSqliteStore(dbPath);
    expect(s1.getFile("old")?.contentBase64).toBe(b64);
    s1.close();

    expect(migrateSharedFilesToBlobs(dbPath)).toEqual({ migrated: 1, skipped: 0 });
    const raw = new DatabaseSync(dbPath);
    const row = raw.prepare("SELECT content_base64, blob_key, content_hash FROM shared_files WHERE id = 'old'").get() as {
      content_base64: string;
      blob_key: string;
      content_hash: string;
    };
    raw.close();
    expect(row.content_base64).toBe("");
    expect(row.blob_key).toBe(blobKeyFor("old"));
    expect(row.content_hash).toBe(createHash("sha256").update(bytes).digest("hex"));

    // 幂等：已迁移行只跳过，不重搬、不覆盖 blob。
    expect(migrateSharedFilesToBlobs(dbPath)).toEqual({ migrated: 0, skipped: 1 });
    const s2 = createSqliteStore(dbPath);
    expect(s2.getFile("old")?.contentBase64).toBe(b64);
    s2.close();
  });

  it("路径夹逼：越界/绝对/带分隔符的键一律拒绝；DB 被篡改也不会越界读写", () => {
    const root = join(tmpdir(), "heming-blob-confine-root");
    const valid = blobKeyFor("safe-id");
    expect(resolveBlobPath(root, valid)).toBe(join(resolve(root), valid));
    const bad = [
      "../secret.blob",
      "..\\secret.blob",
      "sub/secret.blob",
      `${resolve(root)}/secret.blob`,
      "not-a-blobkey",
      "A".repeat(64) + ".blob",
      "",
    ];
    for (const key of bad) expect(() => resolveBlobPath(root, key)).toThrow();

    // 真实 DB 行被篡改成越界键：getFile 拒绝读取，deleteFile 绝不删 blobs 目录外的文件。
    const dbPath = newDbPath();
    const outside = join(dirname(dbPath), "secret.blob");
    writeFileSync(outside, "outside-body", "utf8");
    const m = meta("file-tampered", 2);
    const s1 = createSqliteStore(dbPath);
    s1.addFile(m, Buffer.from("ok").toString("base64"));
    s1.close();
    const raw = new DatabaseSync(dbPath);
    raw.prepare("UPDATE shared_files SET blob_key = ?, content_base64 = '' WHERE id = ?").run("../secret.blob", m.id);
    raw.close();

    const s2 = createSqliteStore(dbPath);
    expect(s2.getFile(m.id)).toBeNull();
    expect(s2.deleteFile(m.id)).toBe(true);
    expect(existsSync(outside)).toBe(true);
    s2.close();
  });

  it("大文件：1 MiB 载荷写 blob，SQLite 体积不随二进制线性增长", () => {
    const dbPath = newDbPath();
    const s = createSqliteStore(dbPath);
    s.addFile(meta("warmup", 1), "QQ==");
    const before = statSync(dbPath).size;

    const bytes = randomBytes(1024 * 1024);
    const b64 = bytes.toString("base64");
    expect(b64.length).toBeGreaterThan(1_000_000); // 若按旧方案整串入 TEXT，至少 1.3MB
    const m = meta("big", bytes.length);
    s.addFile(m, b64);
    const after = statSync(dbPath).size;

    expect(statSync(join(defaultBlobsDir(dbPath), blobKeyFor(m.id))).size).toBe(bytes.length);
    expect(after - before).toBeLessThan(64 * 1024); // 只增元数据行，不增 ~1.4MB base64
    expect(s.getFile(m.id)?.contentBase64).toBe(b64);
    s.close();
  });
});
