/**
 * 和鸣 2.0 团队协同桥：给 MCP 与 `heming submit` 共用的外部 REST 客户端。
 *
 * 只走 HTTP，不碰源码正文：上报的是相对路径、分支、命令凭证与摘要；
 * 发包前统一过 core 的敏感信息门禁，命中就脱敏，仍命中则拒绝发送。
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { SENSITIVE_PATTERNS, containsSensitive } from "@heming/agent-core";

export interface TeamBridgeOptions {
  teamId: string;
  server: string;
  token: string;
  cwd?: string;
  platform?: string;
  fetchImpl?: typeof fetch;
}

export interface TeamToolDescriptor {
  name: string;
  title?: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean; openWorldHint?: boolean };
}

export interface SubmitInput {
  workId: string;
  platform?: string;
  checks?: string[];
  repoFingerprint?: string;
  branch?: string;
  summary?: string;
}

export interface TeamBridge {
  tools: readonly TeamToolDescriptor[];
  resources: ReadonlyArray<{ uri: string; name: string; description: string; mimeType: string }>;
  execute(name: string, args: Record<string, unknown>): Promise<{ ok: boolean; text: string }>;
  readResource(uri: string): Promise<{ ok: boolean; uri: string; mimeType: string; text: string }>;
  submit(input: SubmitInput): Promise<{ ok: boolean; text: string }>;
}

const obj = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: "object", properties, required, additionalProperties: false,
});
const str = (description: string) => ({ type: "string", description });

export const TEAM_TOOL_NAMES = [
  "heming_work_list", "heming_work_claim", "heming_radar_check", "heming_radar_announce",
  "heming_handoff_pull", "heming_handoff_push", "heming_work_submit",
  "heming_conventions_search", "heming_conventions_propose",
] as const;

const TOOLS: TeamToolDescriptor[] = [
  { name: "heming_work_list", title: "团队工作项", description: "列出团队工作项，可按状态与负责人过滤", inputSchema: obj({ status: str("状态，逗号分隔"), mine: { type: "boolean" } }), annotations: { readOnlyHint: true, openWorldHint: true } },
  { name: "heming_work_claim", title: "认领工作", description: "认领一个待办工作项", inputSchema: obj({ workId: str("工作项 id") }, ["workId"]), annotations: { destructiveHint: true, openWorldHint: true } },
  { name: "heming_radar_check", title: "查看防撞车", description: "查看当前仓库文件占用与冲突", inputSchema: obj({}), annotations: { readOnlyHint: true, openWorldHint: true } },
  { name: "heming_radar_announce", title: "报备编辑", description: "把本轮要改的相对路径报备给全队", inputSchema: obj({ workItemId: str("工作项 id"), branch: str("分支名"), intentSummary: str("≤80 字意图"), touchedFiles: { type: "array", items: obj({ path: str("仓库相对路径"), mode: { type: "string", enum: ["reading", "editing"] } }, ["path", "mode"]) } }, ["intentSummary", "touchedFiles"]), annotations: { destructiveHint: true, openWorldHint: true } },
  { name: "heming_handoff_pull", title: "读交接", description: "读取某个工作项的最新交接折笺", inputSchema: obj({ workId: str("工作项 id") }, ["workId"]), annotations: { readOnlyHint: true, openWorldHint: true } },
  { name: "heming_handoff_push", title: "写交接", description: "提交结构化交接折笺供队友接力", inputSchema: obj({ workId: str("工作项 id"), summary: str("结论摘要"), body: str("交接正文") }, ["workId", "summary", "body"]), annotations: { destructiveHint: true, openWorldHint: true } },
  { name: "heming_work_submit", title: "提交验收", description: "提交改动凭证并上桌待验收", inputSchema: obj({ workId: str("工作项 id"), summary: str("改动摘要"), checks: { type: "array", items: str("验证命令") } }, ["workId", "summary"]), annotations: { destructiveHint: true, openWorldHint: true } },
  { name: "heming_conventions_search", title: "查团队约定", description: "按代码路径查询生效的团队工程约定", inputSchema: obj({ paths: str("相对路径，逗号分隔") }), annotations: { readOnlyHint: true, openWorldHint: true } },
  { name: "heming_conventions_propose", title: "提团队约定", description: "把踩坑提为团队约定候选", inputSchema: obj({ title: str("标题"), category: str("分类"), body: str("正文"), anchorPaths: { type: "array", items: str("相对路径") } }, ["title", "body", "anchorPaths"]), annotations: { destructiveHint: true, openWorldHint: true } },
];

const RESOURCES = [
  { uri: "heming://team/conventions", name: "团队工程约定", description: "当前生效的团队约定", mimeType: "application/json" },
  { uri: "heming://team/work-items/mine", name: "我的工作项", description: "分配给我的工作项", mimeType: "application/json" },
] as const;

export function maskSensitive(text: string): string {
  let out = text;
  for (const re of SENSITIVE_PATTERNS) out = out.replace(new RegExp(re.source, re.flags.includes("g") ? re.flags : `${re.flags}g`), "[已脱敏]");
  return out;
}

/** 真跑命令并签发凭证：失败也如实记录 exitCode，交由服务端判定契约是否通过。 */
export function runCheck(command: string, cwd?: string): { command: string; exitCode: number; durationMs: number; tailOutput: string } {
  const started = Date.now();
  try {
    const output = execFileSync(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", command], {
      cwd: cwd ?? process.cwd(), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 8 * 1024 * 1024,
    });
    return { command, exitCode: 0, durationMs: Date.now() - started, tailOutput: maskSensitive(String(output).slice(-6000)) };
  } catch (error) {
    const e = error as { stdout?: Buffer | string; stderr?: Buffer | string; status?: number };
    const combined = `${String(e.stdout ?? "")}\n${String(e.stderr ?? "")}`.trim();
    return {
      command, exitCode: typeof e.status === "number" ? e.status : 1,
      durationMs: Date.now() - started, tailOutput: maskSensitive(combined.slice(-6000)),
    };
  }
}

export function createTeamBridge(opts: TeamBridgeOptions): TeamBridge {
  const base = opts.server.replace(/\/$/, "");
  const doFetch = opts.fetchImpl ?? fetch;
  const headers = (): Record<string, string> => ({
    authorization: `Bearer ${opts.token}`,
    "content-type": "application/json",
    "x-heming-client": "cli",
  });
  async function call(path: string, method: string, body?: unknown, idempotencyKey?: string): Promise<{ ok: boolean; text: string; data: unknown }> {
    try {
      const res = await doFetch(`${base}${path}`, {
        method,
        headers: { ...headers(), ...(idempotencyKey ? { "idempotency-key": idempotencyKey } : {}) },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      const text = await res.text();
      let data: unknown;
      try { data = JSON.parse(text); } catch { data = text; }
      return { ok: res.ok, text: res.ok ? text : `调用失败（${res.status}）：${text.slice(0, 1000)}`, data };
    } catch (error) {
      return { ok: false, text: `无法连接和鸣服务：${(error as Error).message}`, data: null };
    }
  }
  const team = `/api/teams/${encodeURIComponent(opts.teamId)}`;
  const external = "/api/v2/external";
  const work = (id: unknown) => `${external}/work-items/${encodeURIComponent(String(id ?? ""))}`;

  async function submit(input: SubmitInput): Promise<{ ok: boolean; text: string }> {
    if (!input.workId) return { ok: false, text: "submit 缺少 --work <工作项 id>" };
    if (!opts.token) return { ok: false, text: "submit 需要 HEMING_API_TOKEN（团队作用域令牌）" };
    const cwd = opts.cwd ?? process.cwd();
    let branch = input.branch ?? "";
    let fingerprint = input.repoFingerprint ?? "";
    try {
      branch = branch || String(execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd, encoding: "utf8" })).trim();
      const head = String(execFileSync("git", ["rev-parse", "HEAD"], { cwd, encoding: "utf8" })).trim();
      fingerprint = fingerprint || `sha256:${createHash("sha256").update(head).digest("hex")}`;
    } catch { /* 不是 git 仓库时允许显式提供指纹与分支 */ }
    const diff = (() => {
      try { return String(execFileSync("git", ["diff", "--stat"], { cwd, encoding: "utf8" })).trim(); } catch { return ""; }
    })();
    const summary = maskSensitive(input.summary ?? (diff || `提交 ${input.workId}`));
    const files = diff.split("\n").filter((line) => line.includes("|")).map((line) => {
      const [pathRaw, change] = line.split("|").map((s) => s.trim());
      const nums = change?.match(/\d+/g) ?? [];
      return { path: pathRaw, additions: Number(nums[0] ?? 0), deletions: Number(nums[1] ?? 0) };
    }).filter((f) => f.path);
    const receipts = (input.checks ?? []).map((cmd) => runCheck(cmd, cwd));
    const body = {
      sourcePlatform: input.platform ?? opts.platform ?? "codex",
      repoFingerprint: fingerprint || "local",
      branch: branch || "unknown",
      summary,
      intentGroups: [{ title: "本地改动", rationale: summary, files }],
      verificationReceipts: receipts,
    };
    if (containsSensitive(JSON.stringify(body))) return { ok: false, text: "提交内容仍含疑似密钥，已拒绝发包" };
    const result = await call(work(input.workId) + "/submit", "POST", body, `cli-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
    if (!result.ok) return { ok: false, text: result.text };
    const data = result.data as { proofId?: string; contractCheck?: { allRequiredChecksPassed?: boolean } };
    return {
      ok: true,
      text: `已提交待验收：${data.proofId ?? "（无凭证号）"}；验证${data.contractCheck?.allRequiredChecksPassed ? "全部通过" : "未全部通过"}`,
    };
  }

  return {
    tools: TOOLS,
    resources: RESOURCES,
    submit,
    async execute(name, args) {
      const text = (key: string) => String(args[key] ?? "");
      switch (name) {
        case "heming_work_list": {
          const qs = new URLSearchParams();
          if (text("status")) qs.set("status", text("status"));
          if (args.mine) qs.set("mine", "1");
          return await call(`${external}/work-items${qs.size ? `?${qs}` : ""}`, "GET");
        }
        case "heming_work_claim":
          return await call(`${work(text("workId"))}/claim`, "POST", {}, `claim-${text("workId")}-${Date.now()}`);
        case "heming_radar_check":
          return await call(`${external}/radar/leases`, "GET");
        case "heming_radar_announce":
          return await call(`${external}/radar/heartbeat`, "POST", {
            repoFingerprint: text("repoFingerprint") || "local", branch: text("branch") || "unknown",
            clientKind: "mcp_other", intentSummary: maskSensitive(text("intentSummary")),
            touchedFiles: Array.isArray(args.touchedFiles) ? args.touchedFiles : [],
            ...(text("workItemId") ? { workItemId: text("workItemId") } : {}),
          });
        case "heming_handoff_pull":
          return await call(work(text("workId")), "GET");
        case "heming_handoff_push":
          return await call(`${work(text("workId"))}/handoff`, "POST", {
            summary: maskSensitive(text("summary")), bodyCiphertext: maskSensitive(text("body")),
          });
        case "heming_work_submit":
          return await submit({ workId: text("workId"), summary: text("summary"), checks: Array.isArray(args.checks) ? args.checks.map(String) : [] });
        case "heming_conventions_search":
          return await call(`${external}/conventions${text("paths") ? `?paths=${encodeURIComponent(text("paths"))}` : ""}`, "GET");
        case "heming_conventions_propose":
          return await call(`${external}/conventions/propose`, "POST", {
            category: text("category") || "pitfall", title: maskSensitive(text("title")),
            bodyCiphertext: maskSensitive(text("body")),
            anchorPaths: Array.isArray(args.anchorPaths) ? args.anchorPaths.map(String) : [],
          });
        default:
          return { ok: false, text: `未知团队工具：${name}` };
      }
    },
    async readResource(uri) {
      const path = uri === "heming://team/conventions" ? `${external}/conventions`
        : uri === "heming://team/work-items/mine" ? `${external}/work-items?mine=1` : null;
      if (!path) return { ok: false, uri, mimeType: "text/plain", text: "未知团队资源" };
      const result = await call(path, "GET");
      return { ok: result.ok, uri, mimeType: "application/json", text: result.text };
    },
  };
}
