/**
 * Durable Inbox 的浏览器落盘适配（doc01 方向一）。
 *
 * agent-core 的 `createDurableInbox` 只要求一个异步 `read/write` 存储；这里用
 * localStorage（桌面端渲染进程同样可用）把它接上。队列按 threadId 分键，
 * 坏数据按空队列起，绝不把坏内容注入模型；无 window 时退化为纯内存，测试可控。
 *
 * 红线：这里只存用户在本机输入的 steer/followup 意图，绝不上行服务端。
 */
import { createDurableInbox, type DurableInbox, type InboxStorage } from "@heming/agent-core";
import type { ThreadId } from "@heming/shared";

const KEY_PREFIX = "heming.inbox.v1:";

export function createLocalStorageInboxStorage(key: string): InboxStorage {
  let memory = "";
  const storage: InboxStorage = {
    async read() {
      try {
        if (typeof window !== "undefined" && window.localStorage) {
          return window.localStorage.getItem(key) ?? memory;
        }
      } catch {
        /* 隐私模式/配额炸了就用内存兜底 */
      }
      return memory;
    },
    async write(text) {
      memory = text;
      try {
        if (typeof window !== "undefined" && window.localStorage) window.localStorage.setItem(key, text);
      } catch {
        /* 落盘失败不阻断本轮：队列仍在内存里 */
      }
    },
  };
  return storage;
}

export function createDurableInboxForThread(threadId: ThreadId): DurableInbox {
  return createDurableInbox({
    threadId,
    storage: createLocalStorageInboxStorage(`${KEY_PREFIX}${threadId}`),
  });
}
