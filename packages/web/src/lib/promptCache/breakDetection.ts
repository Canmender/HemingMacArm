/**
 * 提示缓存断裂检测（REQ：提示缓存断裂检测 + 命中率面板）。
 *
 * 背景：长任务里 system / tools 的字节一旦变化，前缀缓存就会失效，请求变贵。
 * claude-code 的 `promptCacheBreakDetection.ts` 用 systemHash / toolsHash /
 * cacheControlHash 的逐回合对比来定位断裂原因（注释称 77% 的断裂来自工具变化）。
 * 这里把同一口径移植到和鸣：每次模型请求前算一份指纹，和上一段同会话的指纹对比，
 * 把"哪一类变了"记进回合日志的 turn_end.cacheBreak，供面板解释命中率下降。
 *
 * 设计约束：
 * - 纯函数 + 模块级 LRU Map（上限 MAX_TRACKED_CONVERSATIONS=20）；
 * - 首次调用只记录、不报断链（没有"上一段"可比）；
 * - 检测只读不写业务状态，失败（如 JSON 序列化爆栈）不得影响生成。
 */

import {
  cacheControlHash,
  systemHash as hashSystem,
  toolSpecHash,
  toolsHash as hashTools,
} from "./fingerprint.js";

/** 最多跟踪的会话数（防止长期运行内存泄漏）。 */
export const MAX_TRACKED_CONVERSATIONS = 20;
/** 逐工具跟踪上限（与参考实现 MAX_TRACKED_SOURCES=10 对齐）。 */
export const MAX_TRACKED_TOOLS = 10;

export interface PromptFingerprint {
  systemHash: string;
  toolsHash: string;
  cacheControlHash: string;
  /** 逐工具指纹（最多 10 项），用于定位"哪个工具变了"。 */
  perToolHashes: string[];
}

export type CacheBreakReason = "system" | "tools" | "cacheControl";

export interface CacheBreakInfo {
  detected: boolean;
  reasons: CacheBreakReason[];
  /** 变化的工具在 tools 数组中的下标（最多 10 项）。 */
  changedToolIndices?: number[];
  systemHash?: string;
  toolsHash?: string;
}

/** 从一次请求的输入计算指纹。system 取所有 system 消息拼接，tools 为请求携带的工具数组。 */
export function fingerprintOf(
  systemMessages: readonly string[],
  tools: readonly unknown[],
): PromptFingerprint {
  return {
    systemHash: hashSystem(systemMessages.join("\n\n")),
    toolsHash: hashTools(tools as unknown),
    cacheControlHash: cacheControlHash(),
    perToolHashes: tools.slice(0, MAX_TRACKED_TOOLS).map((t) => toolSpecHash(t)),
  };
}

/** 对比两份指纹，返回断链结论（无变化 detected=false）。 */
export function detectBreak(
  prev: PromptFingerprint | undefined,
  current: PromptFingerprint,
): CacheBreakInfo {
  if (!prev) return { detected: false, reasons: [] };
  const reasons: CacheBreakReason[] = [];
  if (prev.systemHash !== current.systemHash) reasons.push("system");
  if (prev.toolsHash !== current.toolsHash) reasons.push("tools");
  if (prev.cacheControlHash !== current.cacheControlHash) reasons.push("cacheControl");
  const changedToolIndices: number[] = [];
  const n = Math.min(prev.perToolHashes.length, current.perToolHashes.length, MAX_TRACKED_TOOLS);
  for (let i = 0; i < n; i += 1) {
    if (prev.perToolHashes[i] !== current.perToolHashes[i]) changedToolIndices.push(i);
  }
  // 工具数量变化（即使前 n 项相同）也算 tools 变化。
  if (prev.perToolHashes.length !== current.perToolHashes.length && !reasons.includes("tools")) {
    reasons.push("tools");
  }
  return {
    detected: reasons.length > 0,
    reasons,
    ...(changedToolIndices.length ? { changedToolIndices } : {}),
    systemHash: current.systemHash.slice(0, 12),
    toolsHash: current.toolsHash.slice(0, 12),
  };
}

/** 会话级"上一段指纹"存储（LRU，超出上限淘汰最早插入的）。 */
const previous = new Map<string, PromptFingerprint>();

/** 记录一段请求指纹并返回断链结论。首次调用只记录、不报断链。 */
export function observeFingerprint(
  key: string,
  current: PromptFingerprint,
): CacheBreakInfo {
  const prev = previous.get(key);
  const info = detectBreak(prev, current);
  previous.delete(key);
  previous.set(key, current);
  if (previous.size > MAX_TRACKED_CONVERSATIONS) {
    const oldest = previous.keys().next().value;
    if (oldest !== undefined) previous.delete(oldest);
  }
  return info;
}

/** 仅供测试：清空内存指纹表。 */
export function resetFingerprints(): void {
  previous.clear();
}
