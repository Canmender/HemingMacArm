import { localStore } from "../localStore/idb.js";
import type { StorageLike } from "./types.js";

/**
 * 本机存储层（设计 §8）：键名带 `.v1` 便于后续迁移；损坏数据回退空集、
 * 写入异常静默——记忆/技能失败绝不影响聊天主链路。
 */

/** 记忆四键：三层各一键 + 设置。 */
export const MEMORY_KEYS = {
  working: "heming.memory.working.v1",
  episodic: "heming.memory.episodic.v1",
  semantic: "heming.memory.semantic.v1",
  settings: "heming.memory.settings.v1",
} as const;

/**
 * 沉淀节奏计数器键：**计数器**，不是记忆内容。
 *
 * 形状是 `{ [会话键]: 累计轮次 }`，会话键形如 `${agentId}\u0000${conversationId}`
 * （分隔符是 NUL，与 store.ts 里 `recordTurn` 的拼法一致）。
 *
 * 为什么独立成键、而不并进 working 键：
 * - working 键有 1.2MB 上限与淘汰逻辑，计数器混进去会被那些逻辑误伤；
 * - working 是「内容」，pending 是「计数器」——混在一起会让导出/导入把计数器当内容搬走。
 */
export const MEMORY_PENDING_KEY = "heming.memory.pending.v1";

/** 单键 JSON 上限 1.2MB（设计 §8）：超限先淘汰，仍写不下就放弃落盘（仅内存可用）。 */
export const KEY_SIZE_LIMIT = Math.floor(1.2 * 1024 * 1024);

const encoder: TextEncoder | null = typeof TextEncoder !== "undefined" ? new TextEncoder() : null;

/** 文本 UTF-8 字节数（配额按字节算：中文一字三字节）。 */
export function utf8Length(text: string): number {
  return encoder ? encoder.encode(text).length : text.length;
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 纯内存 StorageLike：localStorage 不可用或配额爆掉时的兜底（仅本次会话可读）。 */
export function createMemoryStorage(): StorageLike {
  const map = new Map<string, string>();
  return {
    getItem: (k) => (map.has(k) ? (map.get(k) as string) : null),
    setItem: (k, v) => {
      map.set(k, v);
    },
    removeItem: (k) => {
      map.delete(k);
    },
  };
}

/**
 * REQ-018：默认存储改为统一本地存储门面（web=IndexedDB / 桌面=SQLite 桥）。
 *
 * 为什么返回同步门面而不是 AsyncKVStore：`readJson/writeJson` 与全部调用方都是
 * 同步的；门面在启动时 hydrate 到内存，读写同步命中内存，写入在后台串行落盘。
 * 门面在没有持久后端时会如实降级并暴露 `status.error`，不会假装持久化。
 * SSR / 无 DOM 环境门面退化为纯内存（localStorage 也访问不到），依旧绝不抛出。
 */
export function createDefaultStorage(): StorageLike {
  return localStore;
}

/** 读取 JSON：缺键、损坏、结构不符一律回退 fallback（与 store/llm.ts 同策略）。 */
export function readJson<T>(
  storage: StorageLike,
  key: string,
  fallback: T,
  pick?: (raw: unknown) => T,
): T {
  try {
    const raw = storage.getItem(key);
    if (raw == null) return fallback;
    const parsed: unknown = JSON.parse(raw);
    return pick ? pick(parsed) : (parsed as T);
  } catch {
    return fallback;
  }
}

/**
 * 写入 JSON：序列化失败、超配额、storage 抛错一律返回 false（调用方静默降级）。
 * 返回 false 表示「本次只留在内存里」，不表示数据损坏。
 */
export function writeJson(
  storage: StorageLike,
  key: string,
  value: unknown,
  limit: number = KEY_SIZE_LIMIT,
): boolean {
  let text: string;
  try {
    text = JSON.stringify(value);
  } catch {
    return false;
  }
  if (utf8Length(text) > limit) return false;
  try {
    storage.setItem(key, text);
    return true;
  } catch {
    return false;
  }
}
