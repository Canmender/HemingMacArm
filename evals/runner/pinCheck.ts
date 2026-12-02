/**
 * Prompt / Schema pin 校验（P2 / 文档01 方向六）。
 *
 * 为什么要 pin：system 前缀与工具 Schema 是 KV Cache 的键。任何未经登记的字节修改
 * （包括一个空格）都会让缓存命中率掉到 0，而评测分数看起来却毫无变化。这里把
 * `snapshotPin.ts` 的指纹函数接到「本地 pin 文件」与「当前静态定义」上，漂移即失败。
 *
 * 口径：
 * - `system-prompt.pin` 锁定 `resolveBasePrompt(undefined)`（默认人设）的**逐字节**指纹；
 * - `tool-schemas.pin` 锁定核心文件工具（`FILE_TOOLS` 转 OpenAI 声明）的语义指纹（键顺序不敏感）；
 * - 两个文件都可选：缺失时给出明确提示（不静默当作通过）；存在时必须 version=1 且哈希匹配。
 */

import { readFile } from "node:fs/promises";
import path from "node:path";
import { resolveBasePrompt } from "../../packages/web/src/lib/agentRuntime/defaultPrompt.js";
import {
  compareSnapshotPin,
  hashSnapshotText,
  stableStringify,
  type PinFile,
  type PinDrift,
  type PromptSnapshot,
} from "../../packages/web/src/lib/agentRuntime/snapshotPin.js";
import { FILE_TOOLS } from "../../packages/web/src/lib/fileEdit/tools.js";

export type { PinFile, PinDrift, PromptSnapshot };

export const PIN_FILES = {
  system: "system-prompt.pin",
  tools: "tool-schemas.pin",
} as const;

/** 当前系统提示词原文（评测与运行时的唯一口径：resolveBasePrompt(undefined)）。 */
export function currentSystemPrompt(): string {
  return resolveBasePrompt(undefined);
}

/** 当前核心工具 Schema 的 JSON 文本（OpenAI 格式，顺序稳定）。 */
export function currentToolSchemasJson(): string {
  return JSON.stringify(
    FILE_TOOLS.map((spec) => ({
      type: "function",
      function: {
        name: spec.name,
        description: spec.description,
        parameters: spec.parameters,
      },
    })),
  );
}

/** 当前静态 prompt + tool schema 快照（可喂给 fingerprintSnapshot 生成 pin 文件）。 */
export function currentPromptSnapshot(): PromptSnapshot {
  return { systemPrompt: currentSystemPrompt(), toolsJson: currentToolSchemasJson() };
}

/** 供外部 helper 使用的通用函数：比较任意快照与任意 pin，返回同一套漂移结构。 */
export function checkSnapshotAgainstPin(snapshot: PromptSnapshot, pin: PinFile): PinDrift[] {
  return compareSnapshotPin(snapshot, pin);
}

/** 解析并校验一个 pin 文件；格式错误直接抛（含文件名，方便定位）。 */
export function parsePin(raw: string, label: string): PinFile {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    throw new Error(`${label} 不是合法 JSON：${e instanceof Error ? e.message : String(e)}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`${label} 顶层必须是对象`);
  }
  const record = parsed as Record<string, unknown>;
  if (record.version !== 1) throw new Error(`${label} version 必须是 1（收到 ${JSON.stringify(record.version)}）`);
  if (typeof record.systemHash !== "string" || !/^[0-9a-f]{8}$/.test(record.systemHash)) {
    throw new Error(`${label} systemHash 必须是 8 位十六进制字符串`);
  }
  if (record.toolsHash !== undefined && (typeof record.toolsHash !== "string" || !/^[0-9a-f]{8}$/.test(record.toolsHash))) {
    throw new Error(`${label} toolsHash 必须是 8 位十六进制字符串`);
  }
  return {
    version: 1,
    systemHash: record.systemHash,
    ...(record.toolsHash === undefined ? {} : { toolsHash: record.toolsHash }),
    ...(typeof record.savedAt === "string" ? { savedAt: record.savedAt } : {}),
  };
}

export interface PinCheckResult {
  ok: boolean;
  /** 逐文件的结论（路径、是否缺失、漂移列表、错误）。 */
  checks: {
    label: "systemPrompt" | "toolsJson";
    file: string;
    present: boolean;
    drifts: PinDrift[];
    error?: string;
  }[];
}

/** 缺失文件的提示行（不把「没文件」伪装成通过）。 */
export function formatPinResult(result: PinCheckResult): string[] {
  const lines: string[] = [];
  for (const check of result.checks) {
    if (!check.present) {
      lines.push(`  ! ${check.file} 不存在（未启用 pin；不存在 ≠ 通过）`);
      continue;
    }
    if (check.error) {
      lines.push(`  ✗ ${check.file}: ${check.error}`);
      continue;
    }
    if (check.drifts.length === 0) {
      lines.push(`  ✓ ${check.file}: 指纹匹配（${check.label}）`);
      continue;
    }
    for (const drift of check.drifts) {
      lines.push(`  ✗ ${check.file}: ${drift.field} 漂移，期望 ${drift.expected}，实际 ${drift.actual}`);
    }
  }
  return lines;
}

/**
 * 读取目录中的两个 pin 文件并校验当前快照。
 * @param dir pin 所在目录（CLI 用 evals/pins）
 * @param snapshot 默认值取当前静态定义；测试可注入自定义文本
 */
export async function checkPins(
  dir: string,
  snapshot: PromptSnapshot = currentPromptSnapshot(),
): Promise<PinCheckResult> {
  const targets = [
    { label: "systemPrompt" as const, file: PIN_FILES.system },
    { label: "toolsJson" as const, file: PIN_FILES.tools },
  ];
  const checks: PinCheckResult["checks"] = [];
  for (const target of targets) {
    const full = path.join(dir, target.file);
    let raw: string;
    try {
      raw = await readFile(full, "utf8");
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === "ENOENT") {
        checks.push({ label: target.label, file: full, present: false, drifts: [] });
        continue;
      }
      checks.push({ label: target.label, file: full, present: true, drifts: [], error: `读取失败：${String(e)}` });
      continue;
    }
    try {
      const pin = parsePin(raw, target.file);
      // prompt pin 只看 system；tool pin 只看 tools（互不串线）。
      let drifts: PinDrift[];
      if (target.label === "systemPrompt") {
        const actual = hashSnapshotText(snapshot.systemPrompt);
        drifts = actual === pin.systemHash
          ? []
          : [{ field: "systemPrompt", expected: pin.systemHash, actual }];
      } else {
        const actual = hashSnapshotText(stableStringify(JSON.parse(snapshot.toolsJson ?? "null")));
        const expected = pin.toolsHash ?? pin.systemHash;
        drifts = actual === expected ? [] : [{ field: "toolsJson", expected, actual }];
      }
      checks.push({ label: target.label, file: full, present: true, drifts });
    } catch (e) {
      checks.push({ label: target.label, file: full, present: true, drifts: [], error: e instanceof Error ? e.message : String(e) });
    }
  }
  return {
    ok: checks.every((c) => c.present && c.drifts.length === 0 && !c.error),
    checks,
  };
}
