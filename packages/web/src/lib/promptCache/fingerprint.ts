/**
 * 提示缓存指纹（REQ：提示缓存断裂检测 + 命中率面板）。
 *
 * 为什么自己算、且用同步 SHA-256：
 * - WebCrypto (`crypto.subtle`) 在 jsdom / 非安全上下文不可用，测试与浏览器行为会漂移；
 * - 复用 vault 已有的纯 JS SHA-256（`contentHash`，前 16 位十六进制），
 *   同一份输入在任何环境得到同一个值，便于把指纹写进 rollout 日志后跨端比对。
 *
 * 三个字段与参考实现（claude-code `promptCacheBreakDetection.ts`）对齐：
 * - `systemHash`：system 文本（已按 mask 口径，与真实请求一致）；
 * - `toolsHash`：tools 数组的规范化 JSON；
 * - `cacheControlHash`：本产品当前不使用 cache_control 标记，固定常量占位，
 *   将来引入缓存断点标记时改这里即可让"控制块变化"也被识别为断链。
 */

import { contentHash } from "../vault/index.js";

export { contentHash };

/** 确定性 JSON：对象键递归排序，数组保序。用于让 tools 不受键顺序影响。 */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(normalize(value));
}

function normalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalize);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      out[key] = normalize((value as Record<string, unknown>)[key]);
    }
    return out;
  }
  return value;
}

/** system 文本指纹。 */
export function systemHash(systemText: string): string {
  return contentHash(systemText);
}

/** tools 数组指纹（键序无关）。 */
export function toolsHash(tools: unknown): string {
  return contentHash(canonicalJson(tools ?? []));
}

/**
 * 本产品不使用 Anthropic cache_control 前缀标记（magpie 网关翻译），
 * 固定值表示"控制块恒定"。保留字段是为了与参考口径一致、便于将来扩展。
 */
export const CACHE_CONTROL_FINGERPRINT = "none";

export function cacheControlHash(): string {
  return CACHE_CONTROL_FINGERPRINT;
}

/** 单个工具 spec 的指纹，供 perToolHashes 逐项对比（最多跟踪 10 项）。 */
export function toolSpecHash(spec: unknown): string {
  return contentHash(canonicalJson(spec));
}
