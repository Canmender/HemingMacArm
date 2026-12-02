import { describe, expect, it } from "vitest";
import { parseArgs } from "./args.js";
import { createTeamBridge, maskSensitive } from "./teamBridge.js";

interface Call { url: string; init: RequestInit }

function fakeFetch(calls: Call[], response: unknown = { ok: true }) {
  return (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    return { ok: true, status: 200, text: async () => JSON.stringify(response) } as Response;
  }) as typeof fetch;
}

describe("2.0 CLI 团队协同桥", () => {
  it("maskSensitive 脱敏密钥与 Bearer", () => {
    const text = "key sk-abcdefghijklmnop and Bearer abcdefghijklmnopqrst";
    const masked = maskSensitive(text);
    expect(masked).not.toContain("sk-abcdefghijklmnop");
    expect(masked).toContain("[已脱敏]");
  });

  it("MCP 九个工具按契约打到外部端点", async () => {
    const calls: Call[] = [];
    const bridge = createTeamBridge({
      teamId: "core", server: "http://127.0.0.1:8686", token: "hmk_live_test",
      fetchImpl: fakeFetch(calls),
    });
    expect(bridge.tools.map((t) => t.name)).toHaveLength(9);
    expect((await bridge.execute("heming_work_list", { status: "active,mine" })).ok).toBe(true);
    expect(calls[0].url).toContain("/api/v2/external/work-items?status=active%2Cmine");
    expect((await bridge.execute("heming_radar_announce", {
      intentSummary: "改支付", touchedFiles: [{ path: "src/pay.ts", mode: "editing" }],
    })).ok).toBe(true);
    const body = JSON.parse(String(calls[1].init.body));
    expect(body.touchedFiles[0].path).toBe("src/pay.ts");
    expect(body.clientKind).toBe("mcp_other");
    expect((await bridge.readResource("heming://team/conventions")).ok).toBe(true);
    expect(calls[2].url).toContain("/api/v2/external/conventions");
  });

  it("submit 解析参数并真的提交凭证", async () => {
    const parsed = parseArgs(["submit", "--work", "w38", "--platform", "cursor", "--check", "node -v", "--team", "core", "--server", "http://x"]);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok || parsed.action !== "submit") return;
    expect(parsed.options.work).toBe("w38");
    expect(parsed.options.checks).toEqual(["node -v"]);
    const calls: Call[] = [];
    const bridge = createTeamBridge({
      teamId: "core", server: "http://x", token: "hmk_live_test", cwd: process.cwd(), platform: "cursor",
      fetchImpl: fakeFetch(calls, { ok: true, proofId: "prf_1", contractCheck: { allRequiredChecksPassed: true } }),
    });
    const result = await bridge.submit({ workId: "w38", summary: "补齐协议", checks: [] });
    expect(result.ok).toBe(true);
    expect(calls[0].url).toContain("/api/v2/external/work-items/w38/submit");
    const body = JSON.parse(String(calls[0].init.body));
    expect(body.sourcePlatform).toBe("cursor");
    expect(body.repoFingerprint).toMatch(/^sha256:/);
  });
});
