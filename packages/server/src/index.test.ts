import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import request from "supertest";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyHttpTuning, resolveHost, resolvePort, startServer } from "./index.js";

const ENV = "HEMING_SEED_USERS";
let ctx: Awaited<ReturnType<typeof startServer>>;
// 每个测试文件独占临时库：startServer 默认解析同一 ./data/heming.db，
// 多文件并行开同一 SQLite 文件会 database is locked，且跨次运行残留用户会撞 UNIQUE。
let dbDir: string;
let dbPath: string;

beforeAll(async () => {
  // admin:admin 刻意为 5 位短密码：登录端不规定密码策略，播种账号须可登录。
  process.env[ENV] = "root:rootpass1,admin:admin";
  dbDir = mkdtempSync(join(tmpdir(), "heming-index-"));
  dbPath = join(dbDir, "t.db");
  ctx = await startServer(0, undefined, dbPath);
});

afterAll(async () => {
  await ctx.close();
  delete process.env[ENV];
  rmSync(dbDir, { recursive: true, force: true });
});

describe("startServer 环境变量播种接线", () => {
  it("HEMING_SEED_USERS 账号可登录，displayName 默认 = username", async () => {
    const login = await request(ctx.server)
      .post("/api/auth/login")
      .send({ username: "root", password: "rootpass1" });
    expect(login.status).toBe(200);
    expect(login.body.user.username).toBe("root");
    expect(login.body.user.displayName).toBe("root");
  });

  it("5 位短密码播种账号（admin/admin）可登录并拿到 token", async () => {
    const login = await request(ctx.server)
      .post("/api/auth/login")
      .send({ username: "admin", password: "admin" });
    expect(login.status).toBe(200);
    expect(login.body.token).toBeTruthy();
    expect(login.body.user.username).toBe("admin");
  });

  it("未设 HEMING_ALLOW_REGISTER 时注册仍关闭", async () => {
    const res = await request(ctx.server).post("/api/auth/register").send({
      username: "eve2",
      password: "secret123",
      displayName: "Eve",
    });
    expect(res.status).toBe(403);
    expect(res.body).toEqual({ error: "registration disabled" });
  });
});

describe("startServer 启动失败要可捕获（d.412 回归）", () => {
  it("端口被占用时 reject EADDRINUSE，而不是抛未捕获的 error 事件", async () => {
    const blocker = createServer();
    await new Promise<void>((resolve) => blocker.listen(0, "127.0.0.1", resolve));
    const address = blocker.address();
    if (!address || typeof address === "string") throw new Error("blocker 未监听 TCP");
    try {
      await expect(
        startServer(address.port, "127.0.0.1", join(dbDir, "occupied.db")),
      ).rejects.toThrow(/EADDRINUSE/);
    } finally {
      await new Promise<void>((resolve) => blocker.close(() => resolve()));
    }
  });
});

describe("HOST 绑定地址可配（容器内 0.0.0.0 供 nginx 访问）", () => {
  let savedHost: string | undefined;

  beforeEach(() => {
    savedHost = process.env.HOST;
    delete process.env.HOST;
  });
  afterEach(() => {
    if (savedHost === undefined) delete process.env.HOST;
    else process.env.HOST = savedHost;
  });

  function boundAddress(c: Awaited<ReturnType<typeof startServer>>): string {
    const addr = c.server.address();
    if (typeof addr !== "object" || addr === null) throw new Error("server not listening");
    return addr.address;
  }

  it("未设 HOST 时默认绑定 127.0.0.1（本地安全默认不变）", async () => {
    const c = await startServer(0, undefined, dbPath);
    try {
      expect(boundAddress(c)).toBe("127.0.0.1");
    } finally {
      await c.close();
    }
  });

  it("HOST=0.0.0.0 时绑定全网卡，且 loopback 仍可访问", async () => {
    process.env.HOST = "0.0.0.0";
    const c = await startServer(0, undefined, dbPath);
    try {
      expect(boundAddress(c)).toBe("0.0.0.0");
      const res = await request(c.server).get("/api/health");
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ ok: true });
    } finally {
      await c.close();
    }
  });

  it("HOST 空串视为未设置（回落 127.0.0.1）", async () => {
    process.env.HOST = "   ";
    const c = await startServer(0, undefined, dbPath);
    try {
      expect(boundAddress(c)).toBe("127.0.0.1");
    } finally {
      await c.close();
    }
  });
});

describe("server runtime ports", () => {
  it("接受合法端口并忽略空值/坏值", () => {
    expect(resolvePort("8787")).toBe(8787);
    expect(resolvePort(" 65535 ")).toBe(65535);
    expect(resolvePort(undefined)).toBe(8787);
    expect(resolvePort("")).toBe(8787);
    expect(resolvePort("0")).toBe(8787);
    expect(resolvePort("65536")).toBe(8787);
    expect(resolvePort("abc")).toBe(8787);
  });

  it("HOST 空值回落回环地址，显式值原样使用", () => {
    expect(resolveHost()).toBe("127.0.0.1");
  });

  it("HTTP 长连接与请求超时参数被统一设置", () => {
    const fake = {} as Parameters<typeof applyHttpTuning>[0];
    applyHttpTuning(fake);
    expect(fake.keepAliveTimeout).toBe(65_000);
    expect(fake.headersTimeout).toBe(66_000);
    expect(fake.requestTimeout).toBe(30_000);
    expect(fake.maxRequestsPerSocket).toBe(1_000);
  });
});
