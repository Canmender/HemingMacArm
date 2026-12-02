import { getApiBase } from "./api.js";

/** 复制到外部工具的 API 地址：优先构建注入，其次当前页面同源。 */
export function externalApiBase(): string {
  const base = getApiBase();
  if (base) return base.replace(/\/+$/, "");
  if (typeof location !== "undefined" && location.origin && location.origin !== "null") {
    return location.origin.replace(/\/+$/, "");
  }
  return "http://127.0.0.1:8787";
}

export function buildMcpConfig(teamId: string, apiBase = externalApiBase()): string {
  return [
    "{",
    '  "mcpServers": {',
    '    "heming-team": {',
    '      "command": "heming",',
    '      "args": ["mcp", "serve"],',
    '      "env": {',
    `        "HEMING_TEAM_ID": "${teamId}",`,
    `        "HEMING_SERVER_URL": "${apiBase}",`,
    '        "HEMING_API_TOKEN": "hmk_live_<开放平台签发的令牌>"',
    "      }",
    "    }",
    "  }",
    "}",
  ].join("\n");
}

export function buildSubmitExample(
  teamId: string,
  nodeId = "<任务 id>",
  apiBase = externalApiBase(),
): string {
  return [
    `curl -X POST "${apiBase}/api/v2/external/work-items/${nodeId}/submit" \\`,
    '  -H "Authorization: Bearer hmk_live_<令牌>" \\',
    '  -H "Content-Type: application/json" \\',
    '  -H "Idempotency-Key: 7f3c1a2e-<自备唯一串>" \\',
    `  -d '{"sourcePlatform":"cli","repoFingerprint":"local-repo","branch":"feat/check","summary":"改完了，脚本在 scripts/check.mjs","intentGroups":[],"verificationReceipts":[{"command":"pnpm test","passed":true,"summary":"all passed"}]}'`,
  ].join("\n");
}

export function buildExternalDocs(teamId: string, nodeId?: string): { mcp: string; submit: string } {
  return {
    mcp: buildMcpConfig(teamId),
    submit: buildSubmitExample(teamId, nodeId),
  };
}
