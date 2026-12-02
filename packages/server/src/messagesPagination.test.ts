import { describe, it, expect, beforeEach, afterEach } from "vitest";
import request from "supertest";
import { SYSTEM_AGENT_ID } from "@heming/shared";
import { createSqliteStore, MAX_MESSAGES_PER_PAGE, type Store } from "./sqliteStore.js";
import { createApp, type App } from "./app.js";

/**
 * REQ-011：GET /api/conversations/:id/messages 的窗口化读取。
 * REQ-025：store.ts 已删除，统一用内存 SQLite；分页语义（MAX_MESSAGES_PER_PAGE、
 * (created_at,rowid) 游标）全部由 sqliteStore.ts 这一份实现承载并由下列断言覆盖。
 */
type Factory = { name: string; create: () => Store & { close?: () => void } };
const factories: Factory[] = [{ name: "sqliteMemory", create: () => createSqliteStore(":memory:") }];

for (const f of factories) {
  describe(`历史消息分页 route: ${f.name}`, () => {
    let store: Store & { close?: () => void };
    let app: App;
    let token: string;
    let userId: string;
    let convId: string;
    const ids: string[] = [];

    beforeEach(async () => {
      store = f.create();
      app = createApp(store, { allowRegister: true });
      const reg = await request(app).post("/api/auth/register").send({
        username: `alice_${f.name}`,
        password: "secret123",
        displayName: "Alice",
      });
      expect(reg.status).toBe(201);
      token = reg.body.token as string;
      userId = reg.body.user.id as string;
      convId = store.createAgentConversation(userId, SYSTEM_AGENT_ID).id;
      ids.length = 0;
      for (let i = 1; i <= 8; i += 1) {
        ids.push(store.addMessage(convId, "user", userId, { text: `m${i}` }).id);
      }
    });

    afterEach(() => store.close?.());

    const get = (query = "") =>
      request(app)
        .get(`/api/conversations/${convId}/messages${query}`)
        .set("Authorization", `Bearer ${token}`);

    const bodyIds = (res: request.Response): string[] =>
      (res.body as { id: string }[]).map((m) => m.id);

    it("无参数返回全量、按时间升序（向后兼容）", async () => {
      const res = await get();
      expect(res.status).toBe(200);
      expect(bodyIds(res)).toEqual(ids);
    });

    it("?limit=N 返回最后 N 条且升序", async () => {
      expect(bodyIds(await get("?limit=3"))).toEqual(ids.slice(-3));
      expect(bodyIds(await get("?limit=1"))).toEqual(ids.slice(-1));
      expect(bodyIds(await get("?limit=8"))).toEqual(ids);
    });

    it("?before=<cursor> 返回游标之前的消息（不含游标本身）", async () => {
      expect(bodyIds(await get(`?before=${ids[4]}`))).toEqual(ids.slice(0, 4));
      expect(bodyIds(await get(`?before=${ids[0]}`))).toEqual([]);
      // 不存在的游标 → 空列表，绝不退化成「从头开始」
      expect(bodyIds(await get("?before=not-a-real-id"))).toEqual([]);
    });

    it("?before + ?limit 叠加：游标之前再取最后 N 条", async () => {
      expect(bodyIds(await get(`?before=${ids[6]}&limit=2`))).toEqual(ids.slice(4, 6));
      expect(bodyIds(await get(`?before=${ids[2]}&limit=5`))).toEqual(ids.slice(0, 2));
    });

    it("非法 limit 一律 400，不静默改写", async () => {
      for (const q of ["?limit=0", "?limit=-1", "?limit=1.5", "?limit=abc", `?limit=${MAX_MESSAGES_PER_PAGE + 1}`]) {
        const res = await get(q);
        expect(res.status).toBe(400);
      }
      expect((await get(`?limit=${MAX_MESSAGES_PER_PAGE}`)).status).toBe(200);
    });
  });
}
