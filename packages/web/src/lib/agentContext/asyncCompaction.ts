/**
 * Cache-Safe 异步推测压缩（P1 / 文档01 方向三）。
 *
 * 1) 摘要请求复用「当前 system + 工具 Schema + 待压缩历史前缀」，只在尾部
 *    追加摘要指令——前面字节完全不动，最大化命中 magpie 侧前缀缓存。
 * 2) 上下文表到 80% 就开始后台预生成摘要；真正撞到阈值时零等待替换。
 * 3) 预生成失败/返回空 → 不缓存，下游照常走确定性摘要，绝不阻断生成。
 */
import type { ChatMessage } from "./types.js";
import { buildSummaryPrompt } from "./summary.js";

export const CONTEXT_METER_WARN_RATIO = 0.8;

export interface CacheSafeSummaryInput {
  systemPrompt: string;
  /** 已序列化的工具 Schema（与发给主请求的顺序、字节完全一致）。 */
  toolsJson?: string;
  older: ChatMessage[];
  maxChars?: number;
}

/** 摘要消息序列：前缀逐字节复用主请求的 system/tools。 */
export function buildCacheSafeSummaryMessages(input: CacheSafeSummaryInput): ChatMessage[] {
  const prefix: ChatMessage[] = [];
  if (input.systemPrompt) prefix.push({ role: "system", content: input.systemPrompt });
  if (input.toolsJson) {
    prefix.push({ role: "system", content: `本轮可用工具 Schema（原样）：\n${input.toolsJson}` });
  }
  const tail = buildSummaryPrompt(input.older, input.maxChars);
  return [...prefix, ...tail];
}

export interface AsyncCompactionOptions {
  summarize: (messages: ChatMessage[]) => Promise<string | null>;
  /** 达到该比例开始预生成（默认 0.8）。 */
  warnRatio?: number;
  /** 由调用方在每次 meter 变化时推进进度（0–1），便于测试与复用。 */
  now?: () => number;
}

export interface AsyncCompaction {
  /** 当前是否已有可用的预生成摘要。 */
  ready(): boolean;
  /** -meter 更新；首次越过阈值时启动一次后台摘要（不重复启动）。 */
  meter(ratio: number, input: CacheSafeSummaryInput): void;
  /** 取走预生成摘要（一次性）；没有则返回 null。 */
  take(): string | null;
  /** 上下文/工具清单变化时作废，防止拿旧前缀的摘要混进新会话。 */
  invalidate(): void;
  /** 等待在途预生成完成（测试/关窗前收尾），没有在途立即返回。 */
  flush(): Promise<void>;
}

export function createAsyncCompaction(options: AsyncCompactionOptions): AsyncCompaction {
  const threshold = options.warnRatio ?? CONTEXT_METER_WARN_RATIO;
  let prefetched: string | null = null;
  let job: Promise<void> | null = null;
  let started = false;
  let signature = "";

  return {
    ready() {
      return prefetched !== null;
    },
    meter(ratio, input) {
      if (!Number.isFinite(ratio) || ratio < threshold) return;
      const nextSignature = `${input.systemPrompt}\u0000${input.toolsJson ?? ""}\u0000${input.older.length}`;
      if (signature !== nextSignature) {
        signature = nextSignature;
        prefetched = null;
        started = false;
      }
      if (started) return;
      started = true;
      job = (async () => {
        try {
          const summary = await options.summarize(buildCacheSafeSummaryMessages(input));
          if (summary && summary.trim()) prefetched = summary.trim();
        } catch {
          prefetched = null; // fail-soft：预生成失败照常走同步压缩
        }
      })();
    },
    take() {
      const value = prefetched;
      prefetched = null;
      return value;
    },
    invalidate() {
      prefetched = null;
      job = null;
      started = false;
      signature = "";
    },
    async flush() {
      if (job) await job;
    },
  };
}
