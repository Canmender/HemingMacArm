// 清理脚本的回归测试：消息被删后，FTS 索引不能留下孤儿行占空间。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";

function makeLegacyDb() {
  const dir = mkdtempSync(join(tmpdir(), "heming-purge-"));
  const path = join(dir, "legacy.db");
  const db = new DatabaseSync(path);
  db.exec(`
    CREATE TABLE conversations (id TEXT PRIMARY KEY, kind TEXT);
    CREATE TABLE messages (id TEXT PRIMARY KEY, conv_id TEXT, text TEXT);
    CREATE TABLE message_reads (id TEXT PRIMARY KEY, conv_id TEXT);
    CREATE TABLE conversation_members (conv_id TEXT);
    CREATE TABLE conversation_agents (conv_id TEXT);
    CREATE TABLE users (id TEXT);
    CREATE TABLE friend_requests (id TEXT);
    CREATE TABLE agents (id TEXT);
    CREATE VIRTUAL TABLE messages_fts USING fts5(message_id, conv_id, text);
    INSERT INTO conversations VALUES ('im-1', 'human'), ('ai-1', 'agent');
    INSERT INTO messages VALUES ('m1', 'im-1', '老聊天'), ('m2', 'ai-1', '要保留');
    INSERT INTO messages_fts(rowid, message_id, conv_id, text) VALUES
      (1, 'm1', 'im-1', '老聊天'), (2, 'm2', 'ai-1', '要保留');
  `);
  db.close();
  return { dir, path };
}

test("--yes 清理 IM 会话时同步删除 messages_fts 中的对应行", () => {
  const { dir, path } = makeLegacyDb();
  try {
    const script = fileURLToPath(new URL("./purge-im-data.mjs", import.meta.url));
    const result = spawnSync(process.execPath, [script, "--db", path, "--yes"], {
      stdio: "ignore",
    });
    assert.equal(result.status, 0);
    const db = new DatabaseSync(path, { readOnly: true });
    const count = (sql) => db.prepare(sql).get().n;
    assert.equal(count("SELECT COUNT(*) AS n FROM messages WHERE conv_id='im-1'"), 0);
    assert.equal(count("SELECT COUNT(*) AS n FROM messages WHERE conv_id='ai-1'"), 1);
    assert.equal(count("SELECT COUNT(*) AS n FROM messages_fts"), 1);
    db.close();
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Windows 上 -wal/-shm 由 sqlite 延迟释放，测试临时目录留着也无妨。
    }
  }
});
