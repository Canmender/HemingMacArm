import { describe, it, expect } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SYSTEM_AGENT_ID } from "@heming/shared";
import { startServer } from "./index.js";
import { issueToken, userIdFromToken } from "./auth.js";
import { openDb } from "./db.js";

describe("SQLite 持久化", () => {
  it("重启后用户、智能体会话与消息仍在，系统助手已登记", async () => {
    const dir = mkdtempSync(join(tmpdir(), "heming-persist-"));
    const dbPath = join(dir, "p.db");
    try {
      const ctx1 = await startServer(0, "127.0.0.1", dbPath);
      const a = ctx1.store.createUser("alice", "hash-x", "爱丽丝");
      const conv = ctx1.store.createAgentConversation(a.id, SYSTEM_AGENT_ID);
      ctx1.store.addMessage(conv.id, "user", a.id, { text: "重启后我要还在" });
      await ctx1.close();

      const ctx2 = await startServer(0, "127.0.0.1", dbPath);
      expect(ctx2.store.findUserByUsername("alice")?.user.displayName).toBe("爱丽丝");
      expect(ctx2.store.listAgents().some((x) => x.id === "system-assistant")).toBe(true);
      const convs = ctx2.store.listConversations(a.id);
      const msgs = ctx2.store.listMessages(convs[0].id);
      expect(msgs.map((m) => m.payload.text)).toContain("重启后我要还在");
      await ctx2.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("每条连接都设 busy_timeout：跨进程锁竞争先等待而不是立刻 SQLITE_BUSY", () => {
    const dir = mkdtempSync(join(tmpdir(), "heming-busy-"));
    try {
      const db = openDb(join(dir, "b.db"));
      try {
        // node:sqlite 默认 0ms：热重启两个进程短暂重叠时，启动期的 DDL 会立刻
        // "database is locked"；与参考实现一致，连接级给 5s 宽限期。
        expect(db.prepare("PRAGMA busy_timeout").get()).toMatchObject({ timeout: 5000 });
        expect(db.prepare("PRAGMA journal_mode").get()).toMatchObject({ journal_mode: "wal" });
        expect(db.prepare("PRAGMA foreign_keys").get()).toMatchObject({ foreign_keys: 1 });
      } finally {
        db.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("登录会话随库持久化：重启后旧 token 仍可识别", async () => {
    const dir = mkdtempSync(join(tmpdir(), "heming-session-"));
    const dbPath = join(dir, "s.db");
    try {
      const ctx1 = await startServer(0, "127.0.0.1", dbPath);
      const a = ctx1.store.createUser("alice", "hash-x", "爱丽丝");
      const token = issueToken(ctx1.store, a.id);
      await ctx1.close();

      const ctx2 = await startServer(0, "127.0.0.1", dbPath);
      expect(userIdFromToken(ctx2.store, token)).toBe(a.id);
      expect(userIdFromToken(ctx2.store, "not-a-real-token")).toBeNull();
      await ctx2.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
