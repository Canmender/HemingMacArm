/**
 * P0-C 复合命令 ExecPolicy：把「一条命令」拆成原子段再判风险。
 *
 * 为什么需要：现有工作区规则用 glob 匹配整条 `command`，`echo ok*` 这类 allow
 * 会把 `echo ok && rm -rf /` 一起放过——而 shell 里真正危险的是 `&&` 后面的那一段。
 * 这里补一层**与 Web / CLI / Desktop 共用的纯 TS 判定**：
 *
 * - 按 `&&` / `||` / `;` / `|` / 换行 / 反引号 / `$(...)` 拆段；
 * - 逐段判定，整条取最严（deny > ask > allow）；
 * - 任何拆不开、看起来像转义的形式一律 ask（fail-closed）；
 * - 触到 `.git/hooks/**`、`.heming/permissions.json`、`.heming/hooks.json`
 *   这类安全配置直接 deny——即便策略是「完全放行」也不许改。
 *
 * 这一层**不替代** HITL：`ask` 只是「必须问人」，不是自动批准；
 * 在无人可问的 CLI 里，`ask` 会继续沿用既有的确定性拒绝路径。
 */

import type { FileRoot } from "../fileEdit/paths.js";

export type ExecVerdict = "allow" | "ask" | "deny";

export interface ExecAssessment {
  verdict: ExecVerdict;
  /** 拆出来的原子段（已 trim，去掉空段）。 */
  segments: string[];
  /** 触发收紧的原因（给确认卡/回灌文案用）。 */
  reasons: string[];
}

const SEVERITY: Record<ExecVerdict, number> = { allow: 0, ask: 1, deny: 2 };

/** 明显破坏性命令：拆到哪一段都不许执行。 */
const DESTRUCTIVE: RegExp[] = [
  /(^|[\s"'\/])rm\s+(-[a-z]*[rf][a-z]*\s+)+/i,
  /(^|[\s"\/])del\s+\/[fsq]\b/i,
  /(^|[\s"\/])(format|mkfs)(\.|\s|$)/i,
  /git\s+(reset\s+--hard|clean\s+-[a-z]*f[a-z]*)\b/i,
  /(shutdown|reboot|halt)\b/i,
  /(taskkill|Stop-Process|Remove-Item)\b/i,
  />\s*(\.?[\/\\])?\.git[\/\\]hooks[\/\\]/i,
  /\.heming[\/\\](permissions|hooks)\.json\b/i,
];

/** 解释器逃逸：允许它们执行等于绕开上面所有按段判定，所以永不 allow。 */
const INTERPRETER: RegExp[] = [
  /\bcmd(\.exe)?\s+\/c\b/i,
  /\bpowershell(\.exe)?\s+(-\w+\s+)*(-Command|-EncodedCommand|-c)\b/i,
  /\bpwsh(\.exe)?\s+(-\w+\s+)*(-Command|-EncodedCommand|-c)\b/i,
  /\b(ba|z|k|da)?sh\s+-[a-z]*[cl][a-z]*\b/i,
  /\bpython[0-9.]*\s+-c\b/i,
  /\bnode\s+(-e|--eval)\b/i,
  /\b(perl|ruby|php)\s+-e\b/i,
];

/** 把一条 shell 命令拆成原子段；引用内的分隔符不拆（简化但足够保守）。 */
function splitSegments(command: string): string[] {
  const normalized = command
    .replace(/`/g, "\n")
    .replace(/\$\(/g, "\n")
    .replace(/&&/g, "\n")
    .replace(/\|\|/g, "\n")
    .replace(/[;|\n]/g, "\n");
  return normalized.split("\n").map((s) => s.trim()).filter(Boolean);
}

/** 单段判定（不含整体严重度合并）。 */
function assessSegment(segment: string): { verdict: ExecVerdict; reason?: string } {
  for (const re of DESTRUCTIVE) {
    if (re.test(segment)) return { verdict: "deny", reason: "包含破坏性命令或改动安全配置" };
  }
  for (const re of INTERPRETER) {
    if (re.test(segment)) return { verdict: "ask", reason: "包含解释器逃逸形式，必须人工确认" };
  }
  // 残留的重定向/命令替换说明这段没被真正拆开：不赌，问人。
  if (/[`]|\$\(|&&|\|\||[;|]/.test(segment)) {
    return { verdict: "ask", reason: "命令形式无法可靠拆分" };
  }
  return { verdict: "allow" };
}

/**
 * 评估整条命令。`roots` 目前只用于将来按工作区路径做更精细的硬保护，
 * 缺省也不影响安全：所有敏感判据都按路径片段匹配。
 */
export function assessExecPolicy(command: string, _roots: FileRoot[] = []): ExecAssessment {
  const raw = typeof command === "string" ? command : "";
  const segments = splitSegments(raw);
  if (segments.length === 0) {
    return { verdict: "ask", segments, reasons: ["命令为空或无法解析"] };
  }
  let verdict: ExecVerdict = "allow";
  const reasons: string[] = [];
  for (const segment of segments) {
    const result = assessSegment(segment);
    if (result.reason && SEVERITY[result.verdict] > SEVERITY.allow) reasons.push(result.reason);
    if (SEVERITY[result.verdict] > SEVERITY[verdict]) verdict = result.verdict;
  }
  return { verdict, segments, reasons: [...new Set(reasons)] };
}

/** 从工具参数 JSON 里取出 command 字段（解析失败返回空串，外层按 ask 处理）。 */
export function commandOfArgs(argsJson: string): string {
  try {
    const parsed: unknown = JSON.parse(argsJson);
    if (parsed && typeof parsed === "object" && typeof (parsed as { command?: unknown }).command === "string") {
      return (parsed as { command: string }).command;
    }
  } catch {
    /* 坏参数不会变成放行理由 */
  }
  return "";
}
