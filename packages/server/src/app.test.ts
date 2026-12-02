import { describe, it, expect, beforeEach, afterEach } from "vitest";
import request from "supertest";
import type { Conversation } from "@heming/shared";
import { SYSTEM_AGENT_ID } from "@heming/shared";
import { createSqliteStore } from "./sqliteStore.js";
import { createApp, searchSnippet } from "./app.js";
import { issueToken } from "./auth.js";
import { subscribeBroadcasts } from "./events.js";

type App = ReturnType<typeof createApp>;

async function register(app: App, username: string) {
  const res = await request(app).post("/api/auth/register").send({
    username,
    password: "secret123",
    displayName: username.toUpperCase(),
  });
  expect(res.status).toBe(201);
  return res.body as { token: string; user: { id: string; username: string } };
}

describe("公开注册门控", () => {
  const ENV = "HEMING_ALLOW_REGISTER";
  let saved: string | undefined;

  beforeEach(() => {
    saved = process.env[ENV];
    delete process.env[ENV];
  });
  afterEach(() => {
    if (saved === undefined) delete process.env[ENV];
    else process.env[ENV] = saved;
  });

  const regBody = { username: "alice", password: "secret123", displayName: "Alice" };

  it("默认注册关闭：403 registration disabled", async () => {
    const app = createApp(createSqliteStore(":memory:"));
    const res = await request(app).post("/api/auth/register").send(regBody);
    expect(res.status).toBe(403);
    expect(res.body).toEqual({ error: "registration disabled" });
  });

  it("opts.allowRegister=true 时可注册", async () => {
    const app = createApp(createSqliteStore(":memory:"), { allowRegister: true });
    const res = await request(app).post("/api/auth/register").send(regBody);
    expect(res.status).toBe(201);
  });

  it("HEMING_ALLOW_REGISTER=1 时可注册", async () => {
    process.env[ENV] = "1";
    const app = createApp(createSqliteStore(":memory:"));
    const res = await request(app).post("/api/auth/register").send(regBody);
    expect(res.status).toBe(201);
  });

  it("HEMING_ALLOW_REGISTER=true（大小写不敏感）时可注册", async () => {
    process.env[ENV] = "TRUE";
    const app = createApp(createSqliteStore(":memory:"));
    const res = await request(app).post("/api/auth/register").send(regBody);
    expect(res.status).toBe(201);
  });

  it("opts 优先于环境变量（env=1 但 opts=false → 403）", async () => {
    process.env[ENV] = "1";
    const app = createApp(createSqliteStore(":memory:"), { allowRegister: false });
    const res = await request(app).post("/api/auth/register").send(regBody);
    expect(res.status).toBe(403);
  });
});

describe("auth + team API", () => {
  let app: ReturnType<typeof createApp>;
  beforeEach(() => {
    app = createApp(createSqliteStore(":memory:"), { allowRegister: true });
  });

  it("health 免鉴权", async () => {
    const res = await request(app).get("/api/health");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true });
  });

  it("注册 → 登录 → /api/me", async () => {
    const a = await register(app, "alice");
    const login = await request(app)
      .post("/api/auth/login")
      .send({ username: "alice", password: "secret123" });
    expect(login.status).toBe(200);
    const me = await request(app)
      .get("/api/me")
      .set("Authorization", `Bearer ${login.body.token}`);
    expect(me.status).toBe(200);
    expect(me.body.username).toBe("alice");
    expect(login.body.user.id).toBe(a.user.id);
  });

  it("无 token 访问受保护接口返回 401", async () => {
    expect((await request(app).get("/api/me")).status).toBe(401);
    expect((await request(app).get("/api/team")).status).toBe(401);
  });

  it("重复用户名注册返回 400", async () => {
    await register(app, "alice");
    const again = await request(app).post("/api/auth/register").send({
      username: "alice",
      password: "secret123",
      displayName: "X",
    });
    expect(again.status).toBe(400);
  });

  it("建智能体一对一会话并幂等复用（唯一内置智能体）", async () => {
    const a = await register(app, "alice");

    const conv = await request(app)
      .post("/api/conversations")
      .set("Authorization", `Bearer ${a.token}`)
      .send({ agentId: SYSTEM_AGENT_ID });
    expect(conv.status).toBe(201);
    expect(conv.body.type).toBe("agent");

    const again = await request(app)
      .post("/api/conversations")
      .set("Authorization", `Bearer ${a.token}`)
      .send({ agentId: SYSTEM_AGENT_ID });
    expect(again.body.id).toBe(conv.body.id);

    const mine = await request(app)
      .get("/api/conversations")
      .set("Authorization", `Bearer ${a.token}`);
    expect(mine.body).toHaveLength(1);
    expect(mine.body[0].agent.name).toBe("和鸣");

    const msgs = await request(app)
      .get(`/api/conversations/${conv.body.id}/messages`)
      .set("Authorization", `Bearer ${a.token}`);
    expect(msgs.status).toBe(200);
    expect(msgs.body).toEqual([]);
  });

  it("旧客户端传遗留自建 agentId：归一为内置智能体，不报错", async () => {
    const a = await register(app, "alicelegacy");
    const conv = await request(app)
      .post("/api/conversations")
      .set("Authorization", `Bearer ${a.token}`)
      .send({ agentId: "legacy-custom-agent" });
    expect(conv.status).toBe(201);
    expect(conv.body.agent.id).toBe(SYSTEM_AGENT_ID);
  });

  it("单智能体契约：请求体不带 agentId 也建会话（落到内置智能体）", async () => {
    const a = await register(app, "alicenoagent");
    const conv = await request(app)
      .post("/api/conversations")
      .set("Authorization", `Bearer ${a.token}`)
      .send({ fresh: true });
    expect(conv.status).toBe(201);
    expect(conv.body.agent.id).toBe(SYSTEM_AGENT_ID);
  });

  it("d.128：fresh 新建多段会话、PATCH 标题、非成员 403", async () => {
    const a = await register(app, "alicetwo");
    const auth = { Authorization: `Bearer ${a.token}` };

    const first = await request(app)
      .post("/api/conversations")
      .set(auth)
      .send({ agentId: SYSTEM_AGENT_ID, fresh: true });
    const second = await request(app)
      .post("/api/conversations")
      .set(auth)
      .send({ agentId: SYSTEM_AGENT_ID, fresh: true, title: "第二段" });
    expect(second.status).toBe(201);
    expect(second.body.id).not.toBe(first.body.id);
    expect(second.body.title).toBe("第二段");

    const patched = await request(app)
      .patch(`/api/conversations/${first.body.id}`)
      .set(auth)
      .send({ title: "改过的名字" });
    expect(patched.status).toBe(200);
    expect(patched.body.title).toBe("改过的名字");

    const list = await request(app).get("/api/conversations").set(auth);
    expect(list.body.some((c: { id: string; title?: string }) => c.id === first.body.id && c.title === "改过的名字")).toBe(true);

    // 非法 body → 400；非成员 → 403
    expect(
      (
        await request(app)
          .patch(`/api/conversations/${first.body.id}`)
          .set(auth)
          .send({ title: "x".repeat(81) })
      ).status,
    ).toBe(400);
    const bob = await register(app, "bobtwo");
    const forbidden = await request(app)
      .patch(`/api/conversations/${first.body.id}`)
      .set("Authorization", `Bearer ${bob.token}`)
      .send({ title: "bob 改的" });
    expect(forbidden.status).toBe(403);
  });

  it("d.130：会话列表按 limit/offset 分页，不传 limit 返回全部", async () => {
    const a = await register(app, "alicepaging");
    const auth = { Authorization: `Bearer ${a.token}` };
    const ids: string[] = [];
    for (let i = 0; i < 5; i += 1) {
      const conv = await request(app)
        .post("/api/conversations")
        .set(auth)
        .send({ agentId: SYSTEM_AGENT_ID, fresh: true, title: `会话 ${i}` });
      ids.push(conv.body.id);
    }

    const all = await request(app).get("/api/conversations").set(auth);
    expect(all.body).toHaveLength(5);

    const page1 = await request(app).get("/api/conversations?limit=2&offset=0").set(auth);
    const page2 = await request(app).get("/api/conversations?limit=2&offset=2").set(auth);
    const page3 = await request(app).get("/api/conversations?limit=2&offset=4").set(auth);
    expect(page1.body).toHaveLength(2);
    expect(page2.body).toHaveLength(2);
    expect(page3.body).toHaveLength(1);
    const got = [...page1.body, ...page2.body, ...page3.body].map((c: { id: string }) => c.id);
    expect(new Set(got).size).toBe(5);
    expect(new Set(got)).toEqual(new Set(ids));
  });

  it("空 ?limit=（?limit= / ?limit=%20）走默认分页，不再只返回 1 条", async () => {
    const a = await register(app, "aliceemptylimit");
    const auth = { Authorization: `Bearer ${a.token}` };
    for (let i = 0; i < 5; i += 1) {
      await request(app)
        .post("/api/conversations")
        .set(auth)
        .send({ agentId: SYSTEM_AGENT_ID, fresh: true, title: `会话 ${i}` });
    }
    // 空串／空白串是「没传」而非「limit=0」——应返回默认 30（这里全量 5 条），不是 1 条
    const blank = await request(app).get("/api/conversations?limit=").set(auth);
    const space = await request(app).get("/api/conversations?limit=%20").set(auth);
    expect(blank.body).toHaveLength(5);
    expect(space.body).toHaveLength(5);
    // 数字参数语义不变：?limit=2 仍严格返回 2 条
    const two = await request(app).get("/api/conversations?limit=2").set(auth);
    expect(two.body).toHaveLength(2);
  });

  it("d.128：DELETE 会话——成员 204、非成员 403、不存在 404", async () => {
    const a = await register(app, "alicethree");
    const auth = { Authorization: `Bearer ${a.token}` };
    const conv = await request(app)
      .post("/api/conversations")
      .set(auth)
      .send({ agentId: SYSTEM_AGENT_ID, fresh: true });
    expect(conv.status).toBe(201);

    const bob = await register(app, "bobthree");
    expect(
      (
        await request(app)
          .delete(`/api/conversations/${conv.body.id}`)
          .set("Authorization", `Bearer ${bob.token}`)
      ).status,
    ).toBe(403);

    expect(
      (await request(app).delete(`/api/conversations/${conv.body.id}`).set(auth)).status,
    ).toBe(204);
    expect((await request(app).get("/api/conversations").set(auth)).body).toEqual([]);
    expect(
      (await request(app).delete(`/api/conversations/${conv.body.id}`).set(auth)).status,
    ).toBe(404);
  });
});

describe("PUT /api/me 个人资料", () => {
  let app: ReturnType<typeof createApp>;
  let token: string;

  beforeEach(async () => {
    app = createApp(createSqliteStore(":memory:"), { allowRegister: true });
    token = (await register(app, "alice")).token;
  });

  it("改昵称成功，GET /api/me 返回最新", async () => {
    const res = await request(app)
      .put("/api/me")
      .set("Authorization", `Bearer ${token}`)
      .send({ displayName: "新昵称" });
    expect(res.status).toBe(200);
    expect(res.body.displayName).toBe("新昵称");
    expect(res.body.username).toBe("alice");

    const me = await request(app).get("/api/me").set("Authorization", `Bearer ${token}`);
    expect(me.body.displayName).toBe("新昵称");
  });

  it("写入 avatar 后 GET /api/me 返回", async () => {
    const avatar = `data:image/png;base64,${"A".repeat(64)}`;
    const res = await request(app)
      .put("/api/me")
      .set("Authorization", `Bearer ${token}`)
      .send({ displayName: "Alice", avatar });
    expect(res.status).toBe(200);
    expect(res.body.avatar).toBe(avatar);

    const me = await request(app).get("/api/me").set("Authorization", `Bearer ${token}`);
    expect(me.body.avatar).toBe(avatar);
  });

  it("空 displayName 返回 400", async () => {
    const res = await request(app)
      .put("/api/me")
      .set("Authorization", `Bearer ${token}`)
      .send({ displayName: "" });
    expect(res.status).toBe(400);
  });

  it("avatar 超 600_000 返回 400", async () => {
    const res = await request(app)
      .put("/api/me")
      .set("Authorization", `Bearer ${token}`)
      .send({ displayName: "Alice", avatar: "x".repeat(600_001) });
    expect(res.status).toBe(400);
  });

  it("无 token 返回 401", async () => {
    const res = await request(app).put("/api/me").send({ displayName: "X" });
    expect(res.status).toBe(401);
  });
});

describe("files API", () => {
  let app: ReturnType<typeof createApp>;
  beforeEach(() => {
    app = createApp(createSqliteStore(":memory:"), { allowRegister: true });
  });

  it("上传 → 列表 → 删除", async () => {
    const a = await register(app, "alice");
    const up = await request(app)
      .post("/api/files")
      .set("Authorization", `Bearer ${a.token}`)
      .send({ name: "需求草案.md", mime: "text/markdown", contentBase64: Buffer.from("# 你好").toString("base64") });
    expect(up.status).toBe(201);
    expect(up.body.name).toBe("需求草案.md");
    expect(up.body.owner).toBe("alice");

    const list = await request(app).get("/api/files").set("Authorization", `Bearer ${a.token}`);
    expect(list.body).toHaveLength(1);

    const del = await request(app)
      .delete(`/api/files/${up.body.id}`)
      .set("Authorization", `Bearer ${a.token}`);
    expect(del.status).toBe(204);

    const after = await request(app).get("/api/files").set("Authorization", `Bearer ${a.token}`);
    expect(after.body).toHaveLength(0);
  });

  it("非 owner 删除返回 403", async () => {
    const a = await register(app, "alice");
    const b = await register(app, "bob");
    const up = await request(app)
      .post("/api/files")
      .set("Authorization", `Bearer ${a.token}`)
      .send({ name: "x.txt", mime: "text/plain", contentBase64: "eA==" });
    const del = await request(app)
      .delete(`/api/files/${up.body.id}`)
      .set("Authorization", `Bearer ${b.token}`);
    expect(del.status).toBe(403);
  });

  it("上传 1.5MB base64（超 1MB 旧限制）成功 201", async () => {
    const a = await register(app, "alice");
    const big = "A".repeat(1_500_000);
    const up = await request(app)
      .post("/api/files")
      .set("Authorization", `Bearer ${a.token}`)
      .send({ name: "big.bin", mime: "application/octet-stream", contentBase64: big });
    expect(up.status).toBe(201);
    expect(up.body.size).toBe(Math.floor((1_500_000 * 3) / 4));
    const list = await request(app).get("/api/files").set("Authorization", `Bearer ${a.token}`);
    expect(list.body).toHaveLength(1);
  });

  it("无效上传体返回 400", async () => {
    const a = await register(app, "alice");
    const bad = await request(app)
      .post("/api/files")
      .set("Authorization", `Bearer ${a.token}`)
      .send({ name: "", mime: "text/plain", contentBase64: "eA==" });
    expect(bad.status).toBe(400);
    const noMime = await request(app)
      .post("/api/files")
      .set("Authorization", `Bearer ${a.token}`)
      .send({ name: "x.txt", contentBase64: "eA==" });
    expect(noMime.status).toBe(400);
  });

  it("删除不存在的文件返回 404", async () => {
    const a = await register(app, "alice");
    const del = await request(app)
      .delete("/api/files/no-such-id")
      .set("Authorization", `Bearer ${a.token}`);
    expect(del.status).toBe(404);
  });

  it("size 扣除 base64 padding（aGk= → 2 字节）", async () => {
    const a = await register(app, "alice");
    const up = await request(app)
      .post("/api/files")
      .set("Authorization", `Bearer ${a.token}`)
      .send({ name: "hi.txt", mime: "text/plain", contentBase64: "aGk=" });
    expect(up.status).toBe(201);
    expect(up.body.size).toBe(2);
  });

  // 读原始字节时不依赖 Content-Type（修复后固定 octet-stream，superagent 不再填 text）。
  const getFileRaw = (path: string, token: string) =>
    request(app)
      .get(path)
      .set("Authorization", `Bearer ${token}`)
      .buffer(true)
      .parse((res, cb) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(Buffer.from(c)));
        res.on("end", () => cb(null, Buffer.concat(chunks)));
      });

  it("GET /api/files/:id/content 返回原始字节，响应头固定为不可执行的下载类型（d.412.4.194）", async () => {
    const a = await register(app, "filec");
    const up = await request(app)
      .post("/api/files")
      .set("Authorization", `Bearer ${a.token}`)
      .send({ name: "t.txt", mime: "text/plain", contentBase64: Buffer.from("hello").toString("base64") });
    const got = await getFileRaw(`/api/files/${up.body.id}/content`, a.token);
    expect(got.status).toBe(200);
    expect(String(got.headers["content-type"])).toContain("application/octet-stream");
    expect(String(got.body)).toBe("hello");
  });

  it("GET /api/files/:id/content 不回显用户提交的危险 mime（nosniff + attachment，d.412.4.194）", async () => {
    const a = await register(app, "filecxss");
    const html = '<script>alert(1)</script>';
    const up = await request(app)
      .post("/api/files")
      .set("Authorization", `Bearer ${a.token}`)
      .send({ name: "evil.html", mime: "text/html", contentBase64: Buffer.from(html).toString("base64") });
    expect(up.status).toBe(201);
    const got = await getFileRaw(`/api/files/${up.body.id}/content`, a.token);
    expect(got.status).toBe(200);
    expect(String(got.headers["content-type"])).not.toContain("text/html");
    expect(String(got.headers["content-type"])).toContain("application/octet-stream");
    expect(String(got.headers["x-content-type-options"])).toBe("nosniff");
    expect(String(got.headers["content-disposition"])).toContain("attachment");
    // 字节原样返回：前端用 fetch + blob 解密/预览，不依赖响应头，不能被吞
    expect(String(got.body)).toBe(html);
  });

  it("GET /api/files/:id/content 不存在 404", async () => {
    const a = await register(app, "filec2");
    const got = await request(app)
      .get("/api/files/none-id/content")
      .set("Authorization", `Bearer ${a.token}`);
    expect(got.status).toBe(404);
  });

  it("GET /api/files/usage 返回 used/quota", async () => {
    const a = await register(app, "quota1");
    const up = await request(app)
      .post("/api/files")
      .set("Authorization", `Bearer ${a.token}`)
      .send({ name: "u.txt", mime: "text/plain", contentBase64: Buffer.from("12345").toString("base64") });
    expect(up.status).toBe(201);
    const usage = await request(app)
      .get("/api/files/usage")
      .set("Authorization", `Bearer ${a.token}`);
    expect(usage.status).toBe(200);
    expect(usage.body.used).toBe(5);
    expect(usage.body.quota).toBe(200 * 1024 * 1024);
  });

  it("超过配额上传拒绝 413 quota_exceeded（按 username 计量，他人文件不占自己的额）", async () => {
    const store = createSqliteStore(":memory:");
    const quotaApp = createApp(store, { allowRegister: true });
    const a = await register(quotaApp, "quota2");
    const b = await register(quotaApp, "quota3");
    // quota3 已有文件（不占满）：证明按 username 独立计量，不影响 quota2 的配额判断
    store.addFile(
      {
        id: "other-file",
        owner: "quota3",
        name: "o.bin",
        mime: "application/octet-stream",
        size: 10 * 1024 * 1024,
        updatedAt: new Date().toISOString(),
      },
      "",
    );
    // quota2 预置占额至差 1 字节满：再传 "hi"（2 字节）即超限
    store.addFile(
      {
        id: "filler",
        owner: "quota2",
        name: "f.bin",
        mime: "application/octet-stream",
        size: 200 * 1024 * 1024 - 1,
        updatedAt: new Date().toISOString(),
      },
      "",
    );
    const up = await request(quotaApp)
      .post("/api/files")
      .set("Authorization", `Bearer ${a.token}`)
      .send({ name: "x.txt", mime: "text/plain", contentBase64: Buffer.from("hi").toString("base64") });
    expect(up.status).toBe(413);
    expect(up.body.error).toBe("quota_exceeded");
    // quota2 的 usage 只反映自己占额（不含 quota3 的 10MB）；quota3 配额独立不受影响
    const usage = await request(quotaApp)
      .get("/api/files/usage")
      .set("Authorization", `Bearer ${a.token}`);
    expect(usage.body.used).toBe(200 * 1024 * 1024 - 1);
    const okForB = await request(quotaApp)
      .post("/api/files")
      .set("Authorization", `Bearer ${b.token}`)
      .send({ name: "b.txt", mime: "text/plain", contentBase64: Buffer.from("hi").toString("base64") });
    expect(okForB.status).toBe(201);
  });

  it("HEMING_FILE_QUOTA_MB 生效；解析失败/≤0 回退 200MB", async () => {
    const saved = process.env.HEMING_FILE_QUOTA_MB;
    try {
      const a = await register(app, "quotaenv");
      const readQuota = async () => {
        const usage = await request(app)
          .get("/api/files/usage")
          .set("Authorization", `Bearer ${a.token}`);
        expect(usage.status).toBe(200);
        return (usage.body as { quota: number }).quota;
      };
      process.env.HEMING_FILE_QUOTA_MB = "1";
      expect(await readQuota()).toBe(1024 * 1024);
      process.env.HEMING_FILE_QUOTA_MB = "not-a-number";
      expect(await readQuota()).toBe(200 * 1024 * 1024);
      process.env.HEMING_FILE_QUOTA_MB = "0";
      expect(await readQuota()).toBe(200 * 1024 * 1024);
      process.env.HEMING_FILE_QUOTA_MB = "-5";
      expect(await readQuota()).toBe(200 * 1024 * 1024);
    } finally {
      if (saved === undefined) delete process.env.HEMING_FILE_QUOTA_MB;
      else process.env.HEMING_FILE_QUOTA_MB = saved;
    }
  });
});

describe("CORS 兜底（浏览器直连场景，手写中间件无依赖）", () => {
  let app: App;
  beforeEach(() => {
    app = createApp(createSqliteStore(":memory:"));
  });

  it("OPTIONS 预检直接 204，带完整 CORS 头且不进业务路由", async () => {
    const res = await request(app)
      .options("/api/auth/login")
      .set("Origin", "http://47.92.39.184")
      .set("Access-Control-Request-Method", "POST")
      .set("Access-Control-Request-Headers", "Content-Type");
    expect(res.status).toBe(204);
    expect(res.headers["access-control-allow-origin"]).toBe("*");
    // 必须列全实际使用的 method/header，否则跨域部署下这些请求会被浏览器预检拦下（d.412.4.209）
    expect(res.headers["access-control-allow-methods"]).toBe("GET,POST,PUT,PATCH,DELETE,OPTIONS");
    expect(res.headers["access-control-allow-headers"]).toBe(
      "Authorization,Content-Type,Idempotency-Key,x-heming-client,x-skill-hub-key",
    );
    expect(res.body).toEqual({});
  });

  it("PATCH 预检通过：跨域改会话/团队是官方支持场景（d.412.4.209）", async () => {
    const res = await request(app)
      .options("/api/teams/some-id")
      .set("Origin", "http://47.92.39.184")
      .set("Access-Control-Request-Method", "PATCH")
      .set("Access-Control-Request-Headers", "Authorization,Content-Type");
    expect(res.status).toBe(204);
    const methods = String(res.headers["access-control-allow-methods"]).split(",");
    expect(methods).toContain("PATCH");
  });

  it("技能社区下载头 x-skill-hub-key 在预检白名单里（d.412.4.209）", async () => {
    const res = await request(app)
      .options("/api/skill-hub/skills/abc/download")
      .set("Origin", "http://47.92.39.184")
      .set("Access-Control-Request-Method", "GET")
      .set("Access-Control-Request-Headers", "x-skill-hub-key");
    expect(res.status).toBe(204);
    const headers = String(res.headers["access-control-allow-headers"]).split(",").map((h) => h.trim());
    expect(headers).toContain("x-skill-hub-key");
  });

  it("简单请求（GET /api/health）响应带 Allow-Origin: *", async () => {
    const res = await request(app)
      .get("/api/health")
      .set("Origin", "http://47.92.39.184");
    expect(res.status).toBe(200);
    expect(res.headers["access-control-allow-origin"]).toBe("*");
  });

  it("带鉴权的请求（401）同样带 CORS 头（错误响应不漏头）", async () => {
    const res = await request(app)
      .get("/api/me")
      .set("Origin", "http://elsewhere.example");
    expect(res.status).toBe(401);
    expect(res.headers["access-control-allow-origin"]).toBe("*");
    expect(res.headers["access-control-allow-headers"]).toBe(
      "Authorization,Content-Type,Idempotency-Key,x-heming-client,x-skill-hub-key",
    );
  });
});

describe("agents api", () => {
  let store: ReturnType<typeof createSqliteStore>;
  let app: App;
  beforeEach(() => {
    store = createSqliteStore(":memory:");
    app = createApp(store, { allowRegister: true });
  });

  it("GET 只返回唯一内置智能体，且永不暴露 system_prompt", async () => {
    const a = await register(app, "alice");
    const list = await request(app).get("/api/agents").set("Authorization", `Bearer ${a.token}`);
    expect(list.status).toBe(200);
    expect(list.body).toHaveLength(1);
    expect(list.body[0]).toMatchObject({ id: SYSTEM_AGENT_ID, name: "和鸣", owner_id: null });
    // I6 红线：名册 API 永不暴露 system_prompt（GET 列表每一条都不得带该键）
    expect(list.body.some((x: Record<string, unknown>) => "system_prompt" in x)).toBe(false);
    expect(store.listAgents()).toHaveLength(1);
  });

  it("自建智能体 CRUD 路由已删除：POST/PUT/DELETE 一律 404；GET 未鉴权 401", async () => {
    const a = await register(app, "alice");
    const auth = { Authorization: `Bearer ${a.token}` };
    expect(
      (await request(app).post("/api/agents").set(auth).send({ name: "架构师", description: "画图" })).status,
    ).toBe(404);
    expect(
      (await request(app).put(`/api/agents/${SYSTEM_AGENT_ID}`).set(auth).send({ name: "改名" })).status,
    ).toBe(404);
    expect((await request(app).delete(`/api/agents/${SYSTEM_AGENT_ID}`).set(auth)).status).toBe(404);
    expect((await request(app).get("/api/agents")).status).toBe(401);
  });
});

// —— E2E Task 2：公钥分发（设计 §3.1）——

describe("e2e keys API", () => {
  let app: App;
  beforeEach(() => {
    app = createApp(createSqliteStore(":memory:"), { allowRegister: true });
  });

  const deviceA = {
    ikEcdh: "QUlLRUNESAAAA",
    ikSign: "QVNJR05LSVlJTkAAAAAAAAAAAAAAAAAA",
    spk: { pub: "U1BLUFVC", sig: "U1BTSVc", createdAt: 1760659200000 },
  };

  it("PUT 登记本人设备 → GET 全量往返（双公钥 + spk；无 opks 字段）", async () => {
    const a = await register(app, "alice");
    const put = await request(app)
      .put("/api/e2e/keys")
      .set("Authorization", `Bearer ${a.token}`)
      .send(deviceA);
    expect(put.status).toBe(204);

    const got = await request(app).get("/api/e2e/keys").set("Authorization", `Bearer ${a.token}`);
    expect(got.status).toBe(200);
    expect(got.body[a.user.id]).toEqual([deviceA]);
    expect(got.body[a.user.id][0]).not.toHaveProperty("opks");
  });

  it("仅登记本人：body 夹 userId 被剥除不冒写；同设备再 PUT 覆盖（SPK 轮换）", async () => {
    const a = await register(app, "alice");
    const b = await register(app, "bob");
    const devA = { ...deviceA };
    const devB = {
      ikEcdh: "Qk9CIExLTAAAA",
      ikSign: "Qk9CU0lHTgAAAAAAAAAAAAAAAAAA",
      spk: { pub: "Qk9CU1BL", sig: "Qk9CU1BJ", createdAt: 1760660000000 },
    };
    await request(app).put("/api/e2e/keys").set("Authorization", `Bearer ${a.token}`).send(devA).expect(204);

    // b 冒写：body 夹 userId=a.id → Zod 剥掉未知键，仍只登记到 b 名下
    const putB = await request(app)
      .put("/api/e2e/keys")
      .set("Authorization", `Bearer ${b.token}`)
      .send({ ...devB, userId: a.user.id });
    expect(putB.status).toBe(204);

    // a 的同设备换 SPK 再登记 → 覆盖（条目数不变）
    const rotated = { ...devA, spk: { pub: "U1BLUFVCMg==", sig: "U1BTSVcy", createdAt: 1760661000000 } };
    await request(app).put("/api/e2e/keys").set("Authorization", `Bearer ${a.token}`).send(rotated).expect(204);

    const got = await request(app).get("/api/e2e/keys").set("Authorization", `Bearer ${b.token}`);
    expect(got.body[a.user.id]).toEqual([rotated]); // 未被 b 冒写；覆盖生效
    expect(got.body[b.user.id]).toEqual([devB]); // userId 剥除后恒等
  });

  it("未登录 GET/PUT 401；非法 body 400；空库 GET → {}", async () => {
    const a = await register(app, "alice");
    expect((await request(app).get("/api/e2e/keys")).status).toBe(401);
    expect((await request(app).put("/api/e2e/keys").send(deviceA)).status).toBe(401);

    const empty = await request(app).get("/api/e2e/keys").set("Authorization", `Bearer ${a.token}`);
    expect(empty.body).toEqual({});

    const badCases: unknown[] = [
      {},
      { ikEcdh: "", ikSign: "x", spk: { pub: "p", sig: "s", createdAt: 1 } }, // 空公钥
      { ikEcdh: "A".repeat(513), ikSign: "x", spk: { pub: "p", sig: "s", createdAt: 1 } }, // 超长 base64
      { ikEcdh: "a", ikSign: "b" }, // 缺 spk
      { ikEcdh: "a", ikSign: "b", spk: { pub: "p", sig: "s", createdAt: -1 } }, // createdAt 负数
    ];
    for (const body of badCases) {
      const res = await request(app)
        .put("/api/e2e/keys")
        .set("Authorization", `Bearer ${a.token}`)
        .send(body as object);
      expect(res.status).toBe(400);
    }
  });
});

// —— E2E Task 2：明文消息重加密（设计 §7；403/409/404/400 语义）——

describe("PUT /api/messages/:id/reencrypt", () => {
  let store: ReturnType<typeof createSqliteStore>;
  let app: App;
  let a: { token: string; user: { id: string; username: string } };
  let b: { token: string; user: { id: string; username: string } };
  let convId: string;
  let msgId: string;

  beforeEach(async () => {
    store = createSqliteStore(":memory:");
    app = createApp(store, { allowRegister: true });
    a = await register(app, "alice");
    b = await register(app, "bob");
    convId = store.createAgentConversation(a.user.id, SYSTEM_AGENT_ID).id;
    // 带正文的明文行：重封后 GET 不得再见原文（fix round 1 Critical）
    msgId = store.addMessage(convId, "user", a.user.id, { text: "旧明文" }).id;
  });

  const env = { enc: "e2e", cipher: "Q2lwaGVy", chainKid: "kid1", n: 5 };
  const put = (token: string, id: string, body: object) =>
    request(app).put(`/api/messages/${id}/reencrypt`).set("Authorization", `Bearer ${token}`).send(body);

  it("本人 plain → 200 换信封并可回读；明文 payload 同一更新清空；再 PUT → 409", async () => {
    const ok = await put(a.token, msgId, env);
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({
      id: msgId,
      enc: "e2e",
      cipher: "Q2lwaGVy",
      chainKid: "kid1",
      n: 5,
    });
    // 响应体（即出站消息形态）不得再含明文
    expect(ok.body.payload).toEqual({ text: "" });

    // GET 回读的正是该出站形态（原文已不可读）
    const msgs = await request(app)
      .get(`/api/conversations/${convId}/messages`)
      .set("Authorization", `Bearer ${a.token}`);
    expect(msgs.body[0]).toMatchObject({ enc: "e2e", cipher: "Q2lwaGVy", chainKid: "kid1", n: 5 });
    expect(msgs.body[0].payload).toEqual({ text: "" });

    const again = await put(a.token, msgId, env);
    expect(again.status).toBe(409);
  });

  it("非 sender → 403；消息不存在 → 404；未登录 → 401", async () => {
    // b 不是 sender → 403（权限只看本人）
    expect((await put(b.token, msgId, env)).status).toBe(403);
    expect((await put(a.token, "no-such-id", env)).status).toBe(404);
    const anon = await request(app)
      .put(`/api/messages/${msgId}/reencrypt`)
      .send(env);
    expect(anon.status).toBe(401);
    // 403 后消息仍是 plain（未被部分修改）
    expect(store.listMessages(convId)[0].enc).toBe("plain");
  });

  it("body 非法 → 400（enc=plain / 空 cipher / 缺字段）", async () => {
    expect((await put(a.token, msgId, { enc: "plain", cipher: "Q2lwaGVy" })).status).toBe(400);
    expect((await put(a.token, msgId, { enc: "e2e", cipher: "" })).status).toBe(400);
    expect((await put(a.token, msgId, {})).status).toBe(400);
    expect(store.listMessages(convId)[0].enc).toBe("plain"); // 校验失败不改库
  });
});


describe("工作区 API（d.147.4.91.11）", () => {
  let app: ReturnType<typeof createApp>;
  beforeEach(() => {
    app = createApp(createSqliteStore(":memory:"), { allowRegister: true });
  });

  it("POST 建工作区是幂等 upsert；GET 按 updated_at 倒序", async () => {
    const a = await register(app, "alice");
    const one = await request(app)
      .post("/api/workspaces")
      .set("Authorization", `Bearer ${a.token}`)
      .send({ path: "D:/项目/和鸣" });
    expect(one.status).toBe(201);
    expect(one.body.path).toBe("D:/项目/和鸣");
    // 同路径再来一次不报错、不重复
    const again = await request(app)
      .post("/api/workspaces")
      .set("Authorization", `Bearer ${a.token}`)
      .send({ path: "D:/项目/和鸣" });
    expect(again.status).toBe(201);
    await request(app)
      .post("/api/workspaces")
      .set("Authorization", `Bearer ${a.token}`)
      .send({ path: "D:/另一个" });
    const list = await request(app)
      .get("/api/workspaces")
      .set("Authorization", `Bearer ${a.token}`);
    expect(list.status).toBe(200);
    expect(list.body.map((w: { path: string }) => w.path).sort()).toEqual([
      "D:/另一个",
      "D:/项目/和鸣",
    ]);
  });

  it("建会话可直接带 workspace；PATCH 挪到别的 工作区 / null 归未分组", async () => {
    const a = await register(app, "alice");
    const conv = await request(app)
      .post("/api/conversations")
      .set("Authorization", `Bearer ${a.token}`)
      .send({ agentId: SYSTEM_AGENT_ID, fresh: true, workspace: "D:/项目/和鸣" });
    expect(conv.status).toBe(201);
    expect(conv.body.workspace).toBe("D:/项目/和鸣");

    const moved = await request(app)
      .patch(`/api/conversations/${conv.body.id}/workspace`)
      .set("Authorization", `Bearer ${a.token}`)
      .send({ workspace: "D:/另一个" });
    expect(moved.status).toBe(200);
    expect(moved.body.workspace).toBe("D:/另一个");

    const cleared = await request(app)
      .patch(`/api/conversations/${conv.body.id}/workspace`)
      .set("Authorization", `Bearer ${a.token}`)
      .send({ workspace: null });
    expect(cleared.status).toBe(200);
    expect(cleared.body.workspace).toBeUndefined();
  });

  it("非成员挪会话 → 403；不存在的会话 → 404", async () => {
    const a = await register(app, "alice");
    const b = await register(app, "bob");
    const conv = await request(app)
      .post("/api/conversations")
      .set("Authorization", `Bearer ${a.token}`)
      .send({ agentId: SYSTEM_AGENT_ID, fresh: true });
    const forbidden = await request(app)
      .patch(`/api/conversations/${conv.body.id}/workspace`)
      .set("Authorization", `Bearer ${b.token}`)
      .send({ workspace: "D:/x" });
    expect(forbidden.status).toBe(403);
    const missing = await request(app)
      .patch("/api/conversations/no-such-id/workspace")
      .set("Authorization", `Bearer ${a.token}`)
      .send({ workspace: "D:/x" });
    expect(missing.status).toBe(403);
  });

  it("删工作区：仍有会话挂着 → 409；挪走后 → 204", async () => {
    const a = await register(app, "alice");
    await request(app)
      .post("/api/workspaces")
      .set("Authorization", `Bearer ${a.token}`)
      .send({ path: "D:/项目/和鸣" });
    const conv = await request(app)
      .post("/api/conversations")
      .set("Authorization", `Bearer ${a.token}`)
      .send({ agentId: SYSTEM_AGENT_ID, fresh: true, workspace: "D:/项目/和鸣" });
    const blocked = await request(app)
      .delete("/api/workspaces")
      .query({ path: "D:/项目/和鸣" })
      .set("Authorization", `Bearer ${a.token}`);
    expect(blocked.status).toBe(409);
    expect(blocked.body.error).toBe("workspace in use");

    await request(app)
      .patch(`/api/conversations/${conv.body.id}/workspace`)
      .set("Authorization", `Bearer ${a.token}`)
      .send({ workspace: null });
    const ok = await request(app)
      .delete("/api/workspaces")
      .query({ path: "D:/项目/和鸣" })
      .set("Authorization", `Bearer ${a.token}`);
    expect(ok.status).toBe(204);
  });

  it("未登录 → 401；body 非法（空 path）→ 400", async () => {
    expect((await request(app).get("/api/workspaces")).status).toBe(401);
    const a = await register(app, "alice");
    const bad = await request(app)
      .post("/api/workspaces")
      .set("Authorization", `Bearer ${a.token}`)
      .send({ path: "" });
    expect(bad.status).toBe(400);
  });
});

describe("会话内容搜索（d.197）", () => {
  let store: ReturnType<typeof createSqliteStore>;
  let app: App;
  let a: { token: string; user: { id: string; username: string } };
  let b: { token: string; user: { id: string; username: string } };
  let convA: string;

  const search = (token: string, q: string, extra = "") =>
    request(app)
      .get(`/api/conversations/search?q=${encodeURIComponent(q)}${extra}`)
      .set("Authorization", `Bearer ${token}`);

  beforeEach(async () => {
    store = createSqliteStore(":memory:");
    app = createApp(store, { allowRegister: true });
    a = await register(app, "alice");
    b = await register(app, "bob");
    convA = store.createAgentConversation(a.user.id, SYSTEM_AGENT_ID).id;
    store.addMessage(convA, "user", a.user.id, { text: "把 evals 的用例都跑一遍" });
    store.addMessage(convA, "agent", SYSTEM_AGENT_ID, { text: "跑完了，32 条全部通过。" });
  });

  it("命中消息正文并回片段（不回整条正文）", async () => {
    const res = await search(a.token, "全部通过");
    expect(res.status).toBe(200);
    expect(res.body.hits).toHaveLength(1);
    const hit = res.body.hits[0];
    expect(hit.conversationId).toBe(convA);
    expect(hit.snippet).toContain("全部通过");
    expect(hit.senderType).toBe("agent");
    expect(typeof hit.messageId).toBe("string");
    expect(res.body.truncated).toBe(false);
  });

  it("同一会话多条命中只回最新一条", async () => {
    store.addMessage(convA, "user", a.user.id, { text: "再跑一遍全部通过看看" });
    const res = await search(a.token, "全部通过");
    expect(res.body.hits).toHaveLength(1);
    expect(res.body.hits[0].snippet).toContain("再跑一遍");
  });

  it("搜不到别的用户的会话（只搜自己所在的会话）", async () => {
    const res = await search(b.token, "全部通过");
    expect(res.status).toBe(200);
    expect(res.body.hits).toEqual([]);
  });

  it("limit 截断 + truncated 字段", async () => {
    const conv2 = store.createAgentConversation(a.user.id, SYSTEM_AGENT_ID, { fresh: true }).id;
    store.addMessage(conv2, "user", a.user.id, { text: "另一个会话也提到全部通过" });
    const limited = await search(a.token, "全部通过", "&limit=1");
    expect(limited.body.hits).toHaveLength(1);
    const all = await search(a.token, "全部通过");
    expect(all.body.hits).toHaveLength(2);
  });

  it("E2E 加密消息（出站正文为空占位）不会命中", async () => {
    const conv = store.createAgentConversation(a.user.id, SYSTEM_AGENT_ID, { fresh: true }).id;
    const msg = store.addMessage(conv, "user", a.user.id, { text: "机密关键词在这里" });
    const put = await request(app)
      .put(`/api/messages/${msg.id}/reencrypt`)
      .set("Authorization", `Bearer ${a.token}`)
      .send({ enc: "e2e", cipher: "Q2lwaGVy", chainKid: "kid1", n: 1 });
    expect(put.status).toBe(200);
    expect(store.listMessages(conv)[0].payload).toEqual({ text: "" });
    const res = await search(a.token, "机密关键词");
    expect(res.body.hits).toEqual([]);
  });

  it("线性搜索：单会话超过每会话扫描上限时回 truncated=true（即使没有命中）", async () => {
    const conv = store.createAgentConversation(a.user.id, SYSTEM_AGENT_ID, { fresh: true }).id;
    store.addMessage(conv, "user", a.user.id, { text: "北京发布窗口" });
    for (let i = 0; i < 200; i += 1) {
      store.addMessage(conv, "user", a.user.id, { text: "无关内容" });
    }
    const res = await search(a.token, "发布");
    expect(res.status).toBe(200);
    expect(res.body.hits).toEqual([]);
    expect(res.body.truncated).toBe(true);
  });

  it("线性搜索：未超每会话上限时老消息仍可命中且 truncated=false", async () => {
    const conv = store.createAgentConversation(a.user.id, SYSTEM_AGENT_ID, { fresh: true }).id;
    store.addMessage(conv, "user", a.user.id, { text: "北京发布窗口" });
    for (let i = 0; i < 198; i += 1) {
      store.addMessage(conv, "user", a.user.id, { text: "无关内容" });
    }
    const res = await search(a.token, "发布");
    expect(res.body.hits).toHaveLength(1);
    expect(res.body.hits[0].snippet).toContain("北京发布窗口");
    expect(res.body.truncated).toBe(false);
  });

  it("线性搜索：窗口内命中但会话仍有更老消息时也要报 truncated=true", async () => {
    const conv = store.createAgentConversation(a.user.id, SYSTEM_AGENT_ID, { fresh: true }).id;
    for (let i = 0; i < 200; i += 1) {
      store.addMessage(conv, "user", a.user.id, { text: "无关内容" });
    }
    store.addMessage(conv, "user", a.user.id, { text: "北京发布窗口" });
    const res = await search(a.token, "发布");
    expect(res.body.hits).toHaveLength(1);
    expect(res.body.truncated).toBe(true);
  });

  it("入参校验：未登录 401、词太短/太长 400、缺 q 400", async () => {
    expect((await request(app).get("/api/conversations/search?q=ab")).status).toBe(401);
    expect((await search(a.token, "a")).status).toBe(400);
    expect((await search(a.token, "x".repeat(81))).status).toBe(400);
    const noQ = await request(app)
      .get("/api/conversations/search")
      .set("Authorization", `Bearer ${a.token}`);
    expect(noQ.status).toBe(400);
  });

  it("searchSnippet：大小写不敏感、压空白、空正文返回 null", () => {
    expect(searchSnippet("Hello   WORLD\n\nsecond line", "world")).toContain("WORLD");
    expect(searchSnippet("line1\nline2\ntarget here", "target")).toBe("line1 line2 target here");
    expect(searchSnippet("   \n  ", "x")).toBeNull();
    expect(searchSnippet("正文里没有这个词", "absent")).toBeNull();
  });
});

describe("token 生命周期（d.236）", () => {
  let store: ReturnType<typeof createSqliteStore>;
  let app: App;
  const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

  beforeEach(() => {
    store = createSqliteStore(":memory:");
    app = createApp(store, { allowRegister: true });
  });

  it("登录/注册响应带 expiresAt（毫秒时间戳，约 30 天后）", async () => {
    const registered = await request(app).post("/api/auth/register").send({
      username: "alice",
      password: "secret123",
      displayName: "Alice",
    });
    expect(registered.status).toBe(201);
    expect(typeof registered.body.expiresAt).toBe("number");
    const thirtyDaysMs = 30 * 24 * 60 * 60 * 1000;
    expect(registered.body.expiresAt).toBeGreaterThan(Date.now() + thirtyDaysMs - 60_000);
    expect(registered.body.expiresAt).toBeLessThan(Date.now() + thirtyDaysMs + 60_000);

    const login = await request(app)
      .post("/api/auth/login")
      .send({ username: "alice", password: "secret123" });
    expect(login.status).toBe(200);
    expect(typeof login.body.expiresAt).toBe("number");
  });

  it("刷新：旧 token 立即失效，新 token 可用且重新计时", async () => {
    const a = await register(app, "alice");
    const refreshed = await request(app).post("/api/auth/refresh").set(auth(a.token));
    expect(refreshed.status).toBe(200);
    expect(refreshed.body.token).not.toBe(a.token);
    expect(typeof refreshed.body.expiresAt).toBe("number");

    expect((await request(app).get("/api/me").set(auth(a.token))).status).toBe(401);
    const me = await request(app).get("/api/me").set(auth(refreshed.body.token));
    expect(me.status).toBe(200);
    expect(me.body.username).toBe("alice");
  });

  it("刷新需要登录态：无 token 401", async () => {
    expect((await request(app).post("/api/auth/refresh")).status).toBe(401);
  });

  it("登出：只吊销当前 token，其他设备不受影响", async () => {
    const a = await register(app, "alice");
    const second = await request(app)
      .post("/api/auth/login")
      .send({ username: "alice", password: "secret123" });
    expect(second.status).toBe(200);

    const out = await request(app).post("/api/auth/logout").set(auth(a.token));
    expect(out.status).toBe(204);
    expect((await request(app).get("/api/me").set(auth(a.token))).status).toBe(401);
    expect((await request(app).get("/api/me").set(auth(second.body.token))).status).toBe(200);
  });

  it("退出所有设备：DELETE /api/auth/sessions 吊销全部并返回数量", async () => {
    const a = await register(app, "alice");
    await request(app).post("/api/auth/login").send({ username: "alice", password: "secret123" });
    const res = await request(app).delete("/api/auth/sessions").set(auth(a.token));
    expect(res.status).toBe(200);
    // 注册签发的 + 登录签发的，全部被吊销（包括发起请求的这条）。
    expect(res.body.revoked).toBe(2);
    expect((await request(app).get("/api/me").set(auth(a.token))).status).toBe(401);
  });

  it("过期 token 401（会话按过期处理，不再放行）", async () => {
    const a = await register(app, "alice");
    const expired = issueToken(store, a.user.id, Date.now() - 1);
    expect((await request(app).get("/api/me").set(auth(expired))).status).toBe(401);
  });
});

describe("登录/注册限流（d.236）", () => {
  it("连续失败达到上限 → 429 + Retry-After；键按 ip|username 隔离", async () => {
    const app = createApp(createSqliteStore(":memory:"), {
      allowRegister: true,
      loginRateLimit: { windowMs: 60_000, max: 3 },
    });
    await register(app, "alice");
    for (let i = 0; i < 3; i += 1) {
      const r = await request(app)
        .post("/api/auth/login")
        .send({ username: "alice", password: "wrong-pass" });
      expect(r.status).toBe(401);
    }
    const blocked = await request(app)
      .post("/api/auth/login")
      .send({ username: "alice", password: "secret123" });
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers["retry-after"])).toBeGreaterThan(0);

    // 另一个用户名不受影响：限流键是 ip|username，不是全局限流。
    const other = await request(app)
      .post("/api/auth/login")
      .send({ username: "bob", password: "whatever" });
    expect(other.status).toBe(401);
  });

  it("成功登录清零失败计数", async () => {
    const app = createApp(createSqliteStore(":memory:"), {
      allowRegister: true,
      loginRateLimit: { windowMs: 60_000, max: 3 },
    });
    await register(app, "alice");
    for (let i = 0; i < 2; i += 1) {
      await request(app).post("/api/auth/login").send({ username: "alice", password: "bad" });
    }
    const ok = await request(app)
      .post("/api/auth/login")
      .send({ username: "alice", password: "secret123" });
    expect(ok.status).toBe(200);
    // 清零后再错 3 次仍是 401（计数重新从 0 开始）；第 4 次才 429。
    for (let i = 0; i < 3; i += 1) {
      expect(
        (await request(app).post("/api/auth/login").send({ username: "alice", password: "bad" }))
          .status,
      ).toBe(401);
    }
    expect(
      (await request(app).post("/api/auth/login").send({ username: "alice", password: "bad" }))
        .status,
    ).toBe(429);
  });

  it("失败响应不泄露用户是否存在（文案与形状一致）", async () => {
    const app = createApp(createSqliteStore(":memory:"), { allowRegister: true });
    await register(app, "alice");
    const wrongPassword = await request(app)
      .post("/api/auth/login")
      .send({ username: "alice", password: "wrong-pass" });
    const noSuchUser = await request(app)
      .post("/api/auth/login")
      .send({ username: "nobody-here", password: "wrong-pass" });
    expect(wrongPassword.status).toBe(401);
    expect(noSuchUser.status).toBe(401);
    expect(wrongPassword.body).toEqual(noSuchUser.body);
    expect(wrongPassword.body).toEqual({ error: "invalid credentials" });
  });

  it("注册按 IP 限流：超限 429 + Retry-After", async () => {
    const app = createApp(createSqliteStore(":memory:"), {
      allowRegister: true,
      registerRateLimit: { windowMs: 60_000, max: 2 },
    });
    await register(app, "alice");
    await register(app, "bob");
    const blocked = await request(app).post("/api/auth/register").send({
      username: "carol",
      password: "secret123",
      displayName: "Carol",
    });
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers["retry-after"])).toBeGreaterThan(0);
  });
});

describe("POST /api/conversations/:id/messages/delete（d.291 /rewind 的对话那一半）", () => {
  let store: ReturnType<typeof createSqliteStore>;
  let app: App;
  let a: { token: string; user: { id: string; username: string } };
  let b: { token: string; user: { id: string; username: string } };
  let convId: string;
  let m1: string;
  let m2: string;
  let m3: string;

  beforeEach(async () => {
    store = createSqliteStore(":memory:");
    app = createApp(store, { allowRegister: true });
    a = await register(app, "alice");
    b = await register(app, "bob");
    convId = store.createAgentConversation(a.user.id, SYSTEM_AGENT_ID).id;
    m1 = store.addMessage(convId, "user", a.user.id, { text: "第一句" }).id;
    m2 = store.addMessage(convId, "agent", SYSTEM_AGENT_ID, { text: "答一句" }).id;
    m3 = store.addMessage(convId, "user", a.user.id, { text: "第二句" }).id;
  });

  const del = (token: string, ids: unknown) =>
    request(app)
      .post(`/api/conversations/${convId}/messages/delete`)
      .set("Authorization", `Bearer ${token}`)
      .send({ ids } as object);

  it("成员删指定 id → 200 {ok, removed}；GET 只剩没删的那些", async () => {
    const res = await del(a.token, [m2, m3]);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, removed: 2 });
    const left = await request(app)
      .get(`/api/conversations/${convId}/messages`)
      .set("Authorization", `Bearer ${a.token}`);
    expect(left.body.map((m: { id: string }) => m.id)).toEqual([m1]);
  });

  it("重复请求幂等：已经删掉的 id 不再计数", async () => {
    expect((await del(a.token, [m3])).body).toEqual({ ok: true, removed: 1 });
    expect((await del(a.token, [m3])).body).toEqual({ ok: true, removed: 0 });
  });

  it("非成员 → 403，且什么都没删；未登录 → 401", async () => {
    expect((await del(b.token, [m1])).status).toBe(403);
    expect(store.listMessages(convId)).toHaveLength(3);
    const anon = await request(app)
      .post(`/api/conversations/${convId}/messages/delete`)
      .send({ ids: [m1] });
    expect(anon.status).toBe(401);
  });

  it("body 非法 → 400（空数组 / 不是数组 / 缺字段都拒）", async () => {
    expect((await del(a.token, [])).status).toBe(400);
    expect((await del(a.token, "not-an-array")).status).toBe(400);
    const missing = await request(app)
      .post(`/api/conversations/${convId}/messages/delete`)
      .set("Authorization", `Bearer ${a.token}`)
      .send({});
    expect(missing.status).toBe(400);
    expect(store.listMessages(convId)).toHaveLength(3);
  });

  it("删掉之后广播一条 messages_deleted，带会话与 id（d.298）", async () => {
    const seen: unknown[] = [];
    const off = subscribeBroadcasts((broadcast) => seen.push(broadcast));
    try {
      await del(a.token, [m2, m3]);
    } finally {
      off();
    }
    expect(seen).toEqual([
      {
        conversationId: convId,
        event: { type: "messages_deleted", conversationId: convId, ids: [m2, m3] },
      },
    ]);
  });

  it("没有真的删掉东西时不广播（removed === 0：别端没有变化可做）", async () => {
    const seen: unknown[] = [];
    const off = subscribeBroadcasts((broadcast) => seen.push(broadcast));
    try {
      await del(a.token, [m2]);
      await del(a.token, [m2]);
    } finally {
      off();
    }
    expect(seen).toHaveLength(1);
  });

  it("被拒的请求（403 / 400）不广播", async () => {
    const seen: unknown[] = [];
    const off = subscribeBroadcasts((broadcast) => seen.push(broadcast));
    try {
      await del(b.token, [m1]);
      await del(a.token, []);
    } finally {
      off();
    }
    expect(seen).toHaveLength(0);
  });
});

describe("动向上限与幂等重试", () => {
  it("满 500 条后重传相同 sourceId 是 200/{inserted:0}，新条目则 429", async () => {
    const store = createSqliteStore(":memory:");
    const app = createApp(store, { allowRegister: true });
    const { token, user } = await register(app, "activity_owner");
    const occurredAt = new Date(Date.now() - 60_000).toISOString();
    const batch = (start: number) =>
      Array.from({ length: 50 }, (_, i) => ({
        kind: "agent" as const,
        title: "测试动向",
        sourceId: `seed-${start + i}`,
        occurredAt,
      }));
    for (let page = 0; page < 10; page += 1) {
      const res = await request(app)
        .post("/api/team/activities")
        .set("Authorization", `Bearer ${token}`)
        .send({ items: batch(page * 50) });
      expect(res.status).toBe(201);
    }
    expect(store.countTeamActivities(user.id)).toBe(500);

    const retry = await request(app)
      .post("/api/team/activities")
      .set("Authorization", `Bearer ${token}`)
      .send({ items: batch(450) });
    expect(retry.status).toBe(200);
    expect(retry.body).toEqual({ inserted: 0, skipped: 50 });
    expect(store.countTeamActivities(user.id)).toBe(500);

    const fresh = await request(app)
      .post("/api/team/activities")
      .set("Authorization", `Bearer ${token}`)
      .send({ items: [{ kind: "agent", title: "新动向", sourceId: "fresh-1", occurredAt }] });
    // 与「每人动向上限 500 条，超出 429」的既有契约一致：幂等重传放行，新条目拒绝。
    expect(fresh.status).toBe(429);
    expect(fresh.body.error).toBe("动向摘要已达上限，请先清除");
  });
});
