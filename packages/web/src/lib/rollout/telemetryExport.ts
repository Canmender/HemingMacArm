/**
 * 本地脱敏导出（doc01 方向六）。
 *
 * 默认 100% 本地保留；只有用户点「导出排障包」时才运行这里。
 * 红线：对话正文、工具参数、文件路径里的用户名一律不出去。
 * 输出只保留诊断需要的形状：事件类型、耗时、成败、失败归因、缓存/沙箱/策略标量。
 */
import type { RolloutItem } from "./types.js";

export interface SanitizedRolloutRow {
  seq: number;
  at: string;
  type: RolloutItem["type"];
  ok?: boolean;
  denied?: boolean;
  ms?: number;
  status?: "ok" | "aborted" | "error";
  failure?: string;
  telemetry?: Record<string, number | string | boolean>;
}

const USER_PATH = /(?:[\\/]Users[\\/]|C:[\\/]Users[\\/]|home[\\/])([^\\/]+)/gi;

/** 文本不进导出；只在极端情况下给一个长度，用于判断是不是异常超长。 */
function safeNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function sanitizeRollout(items: readonly RolloutItem[]): SanitizedRolloutRow[] {
  return items.map((item) => {
    const row: SanitizedRolloutRow = { seq: item.seq, at: item.at, type: item.type };
    if (item.type === "tool_result") {
      if (typeof item.ok === "boolean") row.ok = item.ok;
      if (typeof item.denied === "boolean") row.denied = item.denied;
      const ms = safeNumber((item as { ms?: unknown }).ms);
      if (ms !== undefined) row.ms = ms;
    } else if (item.type === "turn_end") {
      row.status = item.status;
      if (item.failure) row.failure = String(item.failure);
      const telemetry: Record<string, number | string | boolean> = {};
      const source = item.telemetry ?? {};
      for (const key of [
        "cacheHitRatio",
        "compactionSavedTokens",
        "subagentTreeDepth",
      ] as const) {
        const value = safeNumber(source[key]);
        if (value !== undefined) telemetry[key] = value;
      }
      if (source.sandboxEnforcement) telemetry.sandboxEnforcement = source.sandboxEnforcement;
      if (source.execPolicyVerdict) telemetry.execPolicyVerdict = source.execPolicyVerdict;
      if (Object.keys(telemetry).length) row.telemetry = telemetry;
    }
    return row;
  });
}

/** 导出为 JSONL；调用方负责写入用户选择的位置（绝不自动上传）。 */
export function serializeSanitizedRollout(items: readonly RolloutItem[]): string {
  return sanitizeRollout(items)
    .map((row) => JSON.stringify(row))
    .join("\n");
}

/** 给 UI 预览脱敏效果用：抹掉用户目录名与常见密钥前缀。 */
export function redactForPreview(text: string): string {
  return String(text)
    .replace(USER_PATH, (_all, name: string) => `/Users/<redacted:${String(name).length}>`)
    .replace(/(sk-[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9]{8,})/g, "<redacted-secret>");
}
