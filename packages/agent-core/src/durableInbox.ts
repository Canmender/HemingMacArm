/**
 * Durable Inbox（P1-A）：steer（插到下一步）/ followup（下一轮）双车道持久化队列。
 *
 * 关窗重启后队列仍在；`inbox/spliced` 由宿主在 splice 时发到 SessionLog，
 * UI 可以明确看到「这条指令已插入」。无存储桥时退化为内存队列，不上传。
 */
import type { ThreadId } from "@heming/shared";

export type InboxLane = "steer" | "followup";

export interface InboxItem {
  id: string;
  threadId: ThreadId;
  lane: InboxLane;
  text: string;
  createdAt: string;
}

export interface InboxStorage {
  read(): Promise<string>;
  write(text: string): Promise<void>;
}

export interface DurableInboxOptions {
  threadId: ThreadId;
  storage: InboxStorage;
  now?: () => string;
}

export interface DurableInbox {
  push(lane: InboxLane, text: string): Promise<InboxItem>;
  pending(lane?: InboxLane): Promise<InboxItem[]>;
  take(lane: InboxLane): Promise<InboxItem | null>;
  remove(id: string): Promise<boolean>;
  clear(): Promise<void>;
}

export function createMemoryInboxStorage(initial = ""): InboxStorage & { text(): string } {
  let value = initial;
  return {
    read: async () => value,
    write: async (text) => {
      value = text;
    },
    text: () => value,
  };
}

export function createDurableInbox(options: DurableInboxOptions): DurableInbox {
  const now = options.now ?? (() => new Date().toISOString());
  let items: InboxItem[] | null = null;

  const load = async (): Promise<InboxItem[]> => {
    if (items) return items;
    try {
      const parsed: unknown = JSON.parse((await options.storage.read()) || "[]");
      items = Array.isArray(parsed)
        ? (parsed.filter(
            (i): i is InboxItem =>
              !!i && typeof i === "object" && typeof (i as InboxItem).id === "string" &&
              (i as InboxItem).threadId === options.threadId &&
              ((i as InboxItem).lane === "steer" || (i as InboxItem).lane === "followup"),
          ))
        : [];
    } catch {
      items = []; // 坏文件不阻断：按空队列起，绝不把坏内容注入模型
    }
    return items;
  };

  const persist = async () => {
    await options.storage.write(JSON.stringify(items ?? []));
  };

  return {
    async push(lane, text) {
      const list = await load();
      const item: InboxItem = {
        id: `inbox-${Date.now().toString(36)}-${list.length.toString(36)}`,
        threadId: options.threadId,
        lane,
        text,
        createdAt: now(),
      };
      list.push(item);
      await persist();
      return item;
    },

    async pending(lane) {
      const list = await load();
      return list.filter((i) => !lane || i.lane === lane).map((i) => ({ ...i }));
    },

    async take(lane) {
      const list = await load();
      const index = list.findIndex((i) => i.lane === lane);
      if (index < 0) return null;
      const [item] = list.splice(index, 1);
      await persist();
      return item;
    },

    async remove(id) {
      const list = await load();
      const index = list.findIndex((i) => i.id === id);
      if (index < 0) return false;
      list.splice(index, 1);
      await persist();
      return true;
    },

    async clear() {
      items = [];
      await persist();
    },
  };
}
