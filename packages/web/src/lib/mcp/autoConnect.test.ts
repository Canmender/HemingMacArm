import { describe, it, expect, vi, beforeEach } from "vitest";
import { autoConnectAll } from "./runtime.js";
import { McpRegistry } from "./store.js";
import { SYSTEM_WINDOWS_DESKTOP_ID, SYSTEM_SCRAPLING_ID } from "./presets.js";
import type { McpServerConfig } from "./types.js";
import type { StorageLike } from "../memory/types.js";

/**
 * 自动连接的契约测试。
 *
 * 这里不打真实 MCP 服务（那要起子进程、依赖网络），而是把 runtime 依赖的
 * 两个外部点替换掉：`refreshServerTools` 用的 registry，以及 HTTP 客户端。
 * 重点验证的是**编排语义**——哪些服务会被试、失败怎么办、结果长什么样。
 *
 * d.147.4.93.11：系统能力始终存在且启用，浏览器端没有 stdio 桥 → 它们会以
 * `skipped` 结果出现。断言用户服务的部分时统一按 serverId 过滤掉系统能力。
 *
 * 之前第一组 describe 用真实域名（*.example.com / *.invalid）跑，在网络/DNS
 * 受限的机器上会撞到 vitest 默认 5s 超时——测试本身声明「不打真实服务」，却
 * 偷偷依赖网络。现在两组统一用同一个 hoisted mock，完全离线、确定性强。
 */
const httpMock = vi.hoisted(() => ({
  /** initialize 抛错的 URL 片段（模拟坏服务）。 */
  failOn: [] as string[],
  /** initialize 人为延迟（验证并行）。 */
  delayMs: 0,
  /** listTools 返回的清单。 */
  tools: [] as { name: string; description: string; inputSchema: object }[],
}));

vi.mock("./httpClient.js", () => ({
  createHttpMcpClient: (cfg: { url?: string }) => ({
    sessionId: null,
    initialize: async () => {
      if (httpMock.delayMs > 0) await new Promise((r) => setTimeout(r, httpMock.delayMs));
      if (httpMock.failOn.some((frag) => (cfg.url ?? "").includes(frag))) {
        throw new Error("模拟的连接失败");
      }
      return {};
    },
    listTools: async () => httpMock.tools,
    callTool: async () => ({ content: [] }),
  }),
  MCP_PROTOCOL_VERSION: "2024-11-05",
  MCP_HTTP_TIMEOUT_MS: 20_000,
  MCP_TIMEOUT_MIN_MS: 2_000,
  MCP_TIMEOUT_MAX_MS: 600_000,
  resolveTimeoutMs: (r: number | undefined, f: number) => r ?? f,
}));

const SYSTEM_IDS = new Set([SYSTEM_WINDOWS_DESKTOP_ID, SYSTEM_SCRAPLING_ID]);

function memStorage(): StorageLike {
  const map = new Map<string, string>();
  return {
    getItem: (k) => (map.has(k) ? (map.get(k) as string) : null),
    setItem: (k, v) => void map.set(k, v),
    removeItem: (k) => void map.delete(k),
  };
}

function server(over: Partial<McpServerConfig> = {}): McpServerConfig {
  return {
    id: "s1",
    name: "服务一",
    transport: "http",
    url: "https://a.example.com/mcp",
    enabled: true,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...over,
  };
}

/**
 * 建一个带指定用户服务的 registry。系统能力不需要也不允许手工清理，
 * 断言时用 `userResults()` 过滤掉它们。
 */
function registryWith(servers: McpServerConfig[]): McpRegistry {
  const registry = new McpRegistry(memStorage(), () => "2026-10-20T00:00:00.000Z");
  for (const s of servers) registry.add(s);
  return registry;
}

function userResults<T extends { serverId: string }>(results: T[]): T[] {
  return results.filter((r) => !SYSTEM_IDS.has(r.serverId));
}

describe("autoConnectAll：自动连接编排", () => {
  let registry: McpRegistry;

  beforeEach(() => {
    httpMock.failOn = [];
    httpMock.delayMs = 0;
    httpMock.tools = [{ name: "t", description: "", inputSchema: { type: "object" } }];
    registry = new McpRegistry(memStorage(), () => "2026-10-20T00:00:00.000Z");
  });

  it("用户没有服务时只出现系统能力，且浏览器端按「跳过」处理、不报成连接失败", async () => {
    const results = await autoConnectAll(registry);
    expect(results).toHaveLength(2);
    expect(results.map((r) => r.serverId).sort()).toEqual(
      [SYSTEM_WINDOWS_DESKTOP_ID, SYSTEM_SCRAPLING_ID].sort(),
    );
    for (const row of results) {
      // 浏览器 jsdom 没有 stdio 桥：跳过而不是硬失败
      expect(row.skipped).toBe(true);
      expect(row.ok).toBe(false);
      expect(row.error).toContain("桌面端");
    }
  });

  it("用户的启用服务都会被尝试：成功的带工具数，失败的不抛异常", async () => {
    httpMock.failOn = ["bad"];
    registry = registryWith([
      server({ id: "ok", name: "好的", url: "https://ok.example.com/mcp" }),
      server({ id: "bad", name: "坏的", url: "https://bad.invalid/mcp" }),
    ]);
    const results = userResults(await autoConnectAll(registry));
    expect(results).toHaveLength(2);
    // 两台都不该让 autoConnectAll 抛出去——一个 MCP 坏了不该挡住整个应用
    const bad = results.find((r) => r.name === "坏的");
    const good = results.find((r) => r.name === "好的");
    expect(good).toBeDefined();
    expect(bad).toBeDefined();
    expect(good!.ok).toBe(true);
    expect(good!.tools).toBe(1);
    expect(bad!.ok).toBe(false);
    // 失败必须留下状态痕迹（MCP 审计 D3）：界面据此显示「连接失败」而不是「已连接」
    const status = registry.status("bad");
    expect(status?.state).toBe("error");
    expect(status?.error).toBeTruthy();
  });

  it("结果里带 serverId 与名字，界面可直接展示", async () => {
    registry = registryWith([
      server({ id: "obs", name: "可观测的", url: "https://obs.example.com/mcp" }),
    ]);
    const results = userResults(await autoConnectAll(registry));
    const row = results.find((r) => r.name === "可观测的")!;
    expect(row.serverId).toBe("obs");
    expect(row.name).toBe("可观测的");
    expect(typeof row.ok).toBe("boolean");
    expect(typeof row.tools).toBe("number");
  });

  it("停用的用户服务不会被尝试连接", async () => {
    const base = registryWith([
      server({ id: "off", name: "停用的", enabled: false, url: "https://off.invalid/mcp" }),
    ]);
    const results = userResults(await autoConnectAll(base));
    expect(results.find((r) => r.serverId === "off")).toBeUndefined();
  });

  it("多台服务的结果顺序与启用顺序一致", async () => {
    registry = registryWith([
      server({ id: "a", name: "甲", url: "https://a.invalid/mcp" }),
      server({ id: "b", name: "乙", url: "https://b.invalid/mcp" }),
      server({ id: "c", name: "丙", url: "https://c.invalid/mcp" }),
    ]);
    const results = userResults(await autoConnectAll(registry));
    expect(results.length, "三台都要被试过").toBe(3);
    // 界面按 index 取名字，顺序错位会张冠李戴
    expect(results.map((r) => r.serverId)).toEqual(["a", "b", "c"]);
  });
});

/**
 * 并行语义（单独 describe：靠 httpMock.delayMs 控制延迟，验证「快且顺序对」）。
 *
 * 为什么要测：串行改并行是性能优化（实测 7.8s → 5.4s），但并行会引入
 * 「结果顺序随完成先后变化」的风险。这两条同时守住「快」和「顺序对」。
 */
describe("autoConnectAll：并行而非串行", () => {
  beforeEach(() => {
    httpMock.failOn = [];
    httpMock.delayMs = 0;
    httpMock.tools = [{ name: "t", description: "", inputSchema: { type: "object" } }];
  });

  it("三台各延迟 80ms，总耗时接近 80ms 而不是 240ms", async () => {
    httpMock.delayMs = 80;
    const registry = registryWith([
      server({ id: "p1", name: "一", url: "https://p1.invalid/mcp" }),
      server({ id: "p2", name: "二", url: "https://p2.invalid/mcp" }),
      server({ id: "p3", name: "三", url: "https://p3.invalid/mcp" }),
    ]);

    const started = Date.now();
    const results = userResults(await autoConnectAll(registry));
    const elapsed = Date.now() - started;

    expect(results).toHaveLength(3);
    // 串行至少要 240ms；并行约 80-90ms。取 180ms 作分界，留足抖动余量。
    expect(elapsed).toBeLessThan(180);
  });

  it("并行下结果顺序仍与启用顺序一致", async () => {
    // 所有服务同延迟，顺序必须仍按启用顺序（不按完成顺序 push）
    httpMock.delayMs = 20;
    const registry = registryWith([
      server({ id: "first", name: "先", url: "https://x.invalid/mcp" }),
      server({ id: "second", name: "后", url: "https://y.invalid/mcp" }),
    ]);
    const results = userResults(await autoConnectAll(registry));
    expect(results.map((r) => r.serverId)).toEqual(["first", "second"]);
  });
});
