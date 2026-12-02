import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { render, screen, fireEvent, within, waitFor } from "@testing-library/react";
import {
  StorageUsageCard,
  encryptionStatusLine,
  type EnumerableStorage,
  type StorageUsageCardProps,
  type UsageStore,
} from "./StorageUsageCard.js";
import { utf8Length } from "../lib/memory/storage.js";
import type { LocalStoreStatus } from "../lib/localStore/idb.js";
import { resetMsgCacheState } from "../lib/e2eSession.js";

/** 可控桥：密文 = `enc:` + base64（状态判定只看外壳，不需要真解密）。 */
function installBridge(): void {
  (window as unknown as { __heming_secrets?: unknown }).__heming_secrets = {
    available: true,
    encrypt: (plain: string) => `enc:${Buffer.from(plain, "utf8").toString("base64")}`,
    decrypt: (data: string) =>
      data.startsWith("enc:") ? Buffer.from(data.slice(4), "base64").toString("utf8") : null,
  };
}

function uninstallBridge(): void {
  delete (window as unknown as { __heming_secrets?: unknown }).__heming_secrets;
}

/** 可枚举的假存储；`getItem` 计数用来钉住「每键只读一次」。 */
class FakeStorage implements EnumerableStorage {
  protected readonly map = new Map<string, string>();
  readonly brokenKeys = new Set<string>();
  getItemCalls = 0;
  readonly removeItemCalls: string[] = [];

  get length(): number {
    return this.map.size;
  }
  key(index: number): string | null {
    return [...this.map.keys()][index] ?? null;
  }
  keys(): string[] {
    return [...this.map.keys()];
  }
  getItem(k: string): string | null {
    this.getItemCalls += 1;
    if (this.brokenKeys.has(k)) throw new Error("读取失败");
    return this.map.get(k) ?? null;
  }
  setItem(k: string, v: string): void {
    this.map.set(k, v);
  }
  removeItem(k: string): void {
    this.removeItemCalls.push(k);
    this.map.delete(k);
  }
  put(k: string, v: string): void {
    this.map.set(k, v);
  }
  has(k: string): boolean {
    return this.map.has(k);
  }
  totalBytes(): number {
    let total = 0;
    for (const [key, value] of this.map) {
      if (this.brokenKeys.has(key)) continue;
      total += utf8Length(value);
    }
    return total;
  }
}

/** 模拟统一存储门面：后端状态、estimateBytes、clearPrefix、flush 都可注入/断言。 */
class FakeUsageStore extends FakeStorage implements UsageStore {
  status: Partial<LocalStoreStatus>;
  isDurable: boolean;
  /** null = 按真实键值计算；数字 = 模拟「后端报告的实际写入量」。 */
  estimateValue: number | null = null;
  readonly estimateBytesCalls: string[] = [];
  readonly clearPrefixCalls: string[] = [];
  flushCalls = 0;
  origin: { usage: number; quota: number } | null = null;

  constructor(options: {
    backend?: LocalStoreStatus["backend"];
    durable?: boolean;
    error?: string | null;
    ready?: boolean;
    estimate?: number | null;
    origin?: { usage: number; quota: number } | null;
  } = {}) {
    super();
    this.status = {
      backend: options.backend ?? "localStorage",
      durable: options.durable ?? false,
      ready: options.ready ?? true,
      error: options.error ?? null,
      migration: { scanned: 0, imported: 0, removed: 0, errors: 0 },
    };
    this.isDurable = options.durable ?? false;
    this.estimateValue = options.estimate ?? null;
    this.origin = options.origin ?? null;
  }

  async estimateBytes(): Promise<number> {
    this.estimateBytesCalls.push("estimateBytes");
    return this.estimateValue ?? this.totalBytes();
  }
  async clearPrefix(prefix: string): Promise<number> {
    this.clearPrefixCalls.push(prefix);
    const victims = this.keys().filter((key) => key.startsWith(prefix));
    for (const key of victims) this.map.delete(key);
    return victims.length;
  }
  async flush(): Promise<void> {
    this.flushCalls += 1;
  }
}

/** 卡片根节点。 */
function card(): HTMLElement {
  return screen.getByRole("region", { name: "本机存储" });
}

/** 类别名（每个 li 的第一个文本节点）。 */
function categoryNames(): string[] {
  return Array.from(card().querySelectorAll("ul li")).map((li) => {
    const first = li.querySelector("span");
    return (first?.firstChild?.textContent ?? "").trim();
  });
}

/** 取叶子节点的文本，避开父子 span 的 textContent 互相包含。 */
function leafTexts(re: RegExp): string[] {
  return Array.from(document.querySelectorAll("*"))
    .filter((el) => el.children.length === 0 && re.test(el.textContent ?? ""))
    .map((el) => el.textContent ?? "");
}

/** 已用字节数（从水位条的 aria-valuetext 里取）。 */
function usedBytesFromBar(): number {
  const bar = screen.getByRole("progressbar", { name: "本机存储用量" });
  const m = /已用 ([\d,]+) 字节/.exec(bar.getAttribute("aria-valuetext") ?? "");
  return m ? Number(m[1].replace(/,/g, "")) : NaN;
}

/** 渲染并等待异步配额/后端读数落定。 */
async function renderCard(props: StorageUsageCardProps): Promise<void> {
  render(<StorageUsageCard {...props} />);
  await waitFor(() => expect(screen.getByLabelText("配额来源").textContent).toContain("配额来源："));
}

/** 点确认并等待异步清理（clearPrefix/removeItem → flush → 重算 → 提示）全部落定。 */
async function confirmCleanup(dialog: HTMLElement): Promise<void> {
  fireEvent.click(within(dialog).getByRole("button", { name: "清理" }));
  await waitFor(() => expect(screen.getByLabelText("操作结果").textContent).toContain("已清理"));
}

describe("StorageUsageCard", () => {
  beforeEach(() => {
    uninstallBridge();
    resetMsgCacheState();
  });

  afterEach(() => {
    uninstallBridge();
    resetMsgCacheState();
  });

  describe("类别统计", () => {
    it("按 7 个迁移类别 + 任务/其它分别列占用，备份键计入消息缓存", async () => {
      const store = new FakeUsageStore({ origin: null });
      store.put("heming.memory.working.v1", "a".repeat(3000));
      store.put("heming.rewindCheckpoints.v1", "b".repeat(1500));
      store.put("heming.transcript.t1", "c".repeat(1200));
      store.put("heming.msgCache.c1", "d".repeat(1000));
      store.put("heming.msgCache.c1.__heming_plaintext_backup", "e".repeat(500));
      store.put("heming.tokenUsage.v1", "f".repeat(800));
      store.put("heming.rollout.v1.t1", "g".repeat(600));
      store.put("heming.theme.v1", "h".repeat(300));
      store.put("heming.tasks.v1", "i".repeat(2000));
      store.put("heming.other.v1", "j".repeat(100));

      await renderCard({ store });

      expect(categoryNames()).toEqual(
        expect.arrayContaining([
          "记忆",
          "回退检查点",
          "会话转录",
          "消息缓存",
          "用量统计",
          "回放日志",
          "轻量偏好",
          "任务记录",
          "其它",
        ]),
      );
      // 备份键占的 500 字节算在消息缓存里（1000 + 500）
      expect(leafTexts(/1,500 字节/).length).toBeGreaterThan(0);
      expect(leafTexts(/3,000 字节/).length).toBeGreaterThan(0);
      expect(usedBytesFromBar()).toBe(11_000);
    });

    it("tokenUsage 不被轻量偏好的 heming.token 前缀抢走", async () => {
      const store = new FakeUsageStore();
      store.put("heming.tokenUsage.v1", "a".repeat(700));
      store.put("heming.token", "b".repeat(200));

      await renderCard({ store });

      const rows = Array.from(card().querySelectorAll("ul li"));
      const row = (name: string) => rows.find((li) => li.textContent?.includes(name));
      expect(row("用量统计")?.textContent).toContain("700 字节");
      expect(row("轻量偏好")?.textContent).toContain("200 字节");
    });

    it("每个键只读一次值，不重复读消息缓存正文", async () => {
      const store = new FakeUsageStore();
      store.put("heming.msgCache.c1", "a".repeat(100));
      store.put("heming.tasks.v1", "b".repeat(100));
      store.put("heming.memory.working.v1", "c".repeat(100));

      await renderCard({ store });

      expect(store.getItemCalls).toBe(3);
    });

    it("坏数据（读异常 / 非 JSON）不抛，统计照常渲染", async () => {
      const store = new FakeUsageStore();
      store.put("heming.msgCache.c1", "这不是 JSON，是垃圾");
      store.put("heming.tasks.v1", "x".repeat(1000));
      store.brokenKeys.add("heming.broken.v1");
      store.put("heming.broken.v1", "z");

      await expect(renderCard({ store })).resolves.toBeUndefined();

      expect(screen.getByRole("progressbar", { name: "本机存储用量" })).toBeInTheDocument();
      expect(categoryNames()).toContain("消息缓存");
      expect(categoryNames()).toContain("其它");
    });

    it("空存储：显示空态且不抛", async () => {
      await renderCard({ store: new FakeUsageStore() });

      expect(card().textContent).toContain("本机还没有存储内容。");
      // 降级口径下仍有 5MB 参考水位，但用量必须是 0；桌面/IDB 分支另有断言。
      expect(usedBytesFromBar()).toBe(0);
    });
  });

  describe("真实配额来源与降级", () => {
    it("桌面 SQLite：不画 5MB 进度条，标明本地文件与磁盘空间", async () => {
      const store = new FakeUsageStore({ backend: "sqlite", durable: true, estimate: 12 * 1024 * 1024 });
      store.put("heming.memory.working.v1", "a".repeat(100));
      const originEstimate = vi.fn(async () => null);

      await renderCard({ store, originEstimate });

      expect(screen.queryByRole("progressbar")).not.toBeInTheDocument();
      expect(screen.getByLabelText("配额来源").textContent).toContain("本地 SQLite 文件");
      expect(card().textContent).toContain("不受浏览器 5MB 预算限制");
      expect(card().textContent).not.toContain("5.00 MB");
      expect(card().textContent).toContain("本地 SQLite 文件");
      expect(originEstimate).toHaveBeenCalled();
    });

    it("IndexedDB + 整源估算：进度条用 navigator.storage.estimate 的真实配额", async () => {
      const store = new FakeUsageStore({ backend: "indexeddb", durable: true });
      store.put("heming.msgCache.c1", "a".repeat(100));
      const originEstimate = vi.fn(async () => ({ usage: 12 * 1024 * 1024, quota: 100 * 1024 * 1024 }));

      await renderCard({ store, originEstimate });

      const bar = screen.getByRole("progressbar", { name: "本机存储用量" });
      expect(bar.getAttribute("aria-valuetext")).toContain("104,857,600 字节");
      expect(screen.getByLabelText("配额来源").textContent).toContain("navigator.storage.estimate");
      expect(Array.from(card().querySelectorAll("ul li"))[0].textContent).toContain("IndexedDB");
    });

    it("IndexedDB 但浏览器不给配额：只报实际写入字节，不套 5MB 预算", async () => {
      const store = new FakeUsageStore({ backend: "indexeddb", durable: true, estimate: 9 * 1024 * 1024 });
      store.put("heming.msgCache.c1", "a".repeat(100));

      await renderCard({ store, originEstimate: async () => null });

      expect(screen.queryByRole("progressbar")).not.toBeInTheDocument();
      expect(card().textContent).toContain("配额未知");
      expect(card().textContent).toContain("9.00 MB");
      expect(card().textContent).not.toContain("5.00 MB");
      expect(card().textContent).toContain("不套用 localStorage 的 5MB 预算");
    });

    it("localStorage 降级 + 后端报错：如实显示错误并保留 5MB 水位", async () => {
      const store = new FakeUsageStore({ backend: "localStorage", error: "IDB blocked" });
      store.put("heming.tasks.v1", "a".repeat(1024));

      await renderCard({ store, originEstimate: async () => null });

      expect(card().textContent).toContain("IndexedDB 不可用，已回退 localStorage：IDB blocked");
      expect(screen.getByLabelText("配额来源").textContent).toContain("localStorage 同源预算");
      expect(usedBytesFromBar()).toBe(1024);
      expect(screen.getByRole("status", { name: "存储水位" }).className).toContain("text-warn");
    });

    it("localStorage 降级且无整源估算：默认 5MB 并标注估算", async () => {
      const store = new FakeUsageStore();
      store.put("heming.tasks.v1", "a".repeat(1024));

      await renderCard({ store, originEstimate: async () => null });

      const bar = screen.getByRole("progressbar", { name: "本机存储用量" });
      expect(bar.getAttribute("aria-valuetext")).toContain("配额 5,242,880 字节");
      expect(leafTexts(/估算/).length).toBeGreaterThan(0);
    });

    it("阈值：≥80% 变黄", async () => {
      const store = new FakeUsageStore();
      store.put("heming.msgCache.c1", "x".repeat(4_300_000));
      await renderCard({ store, originEstimate: async () => null });

      const status = screen.getByRole("status", { name: "存储水位" });
      expect(status.textContent).toContain("本机存储已用掉八成以上");
      expect(status.className).toContain("text-warn");
      expect(status.className).not.toContain("text-danger");
    });

    it("阈值：≥95% 变红", async () => {
      const store = new FakeUsageStore();
      store.put("heming.msgCache.c1", "x".repeat(5_000_000));
      await renderCard({ store, originEstimate: async () => null });

      const status = screen.getByRole("status", { name: "存储水位" });
      expect(status.textContent).toContain("本机存储快满了");
      expect(status.className).toContain("text-danger");
    });

    it("阈值：低水位不用红黄", async () => {
      const store = new FakeUsageStore();
      store.put("heming.tasks.v1", "x".repeat(1000));
      await renderCard({ store, originEstimate: async () => null });

      const status = screen.getByRole("status", { name: "存储水位" });
      expect(status.textContent).toContain("本机存储还有余量");
      expect(status.className).toContain("text-muted");
      expect(status.className).not.toContain("text-danger");
      expect(status.className).not.toContain("text-warn");
    });
  });

  describe("按类别清理（调用已有 API + 确认框）", () => {
    it.each([
      ["会话转录", "heming.transcript.", "heming.transcript.t1"],
      ["回退检查点", "heming.rewind", "heming.rewindCheckpoints.v1"],
      ["回放日志", "heming.rollout", "heming.rollout.v1.t1"],
      ["用量统计", "heming.tokenUsage", "heming.tokenUsage.v1"],
    ])("清理%s 调用 clearPrefix(%s)", async (label, prefix, key) => {
      const store = new FakeUsageStore();
      store.put(key, "a".repeat(1000));
      store.put("heming.memory.working.v1", "b".repeat(500));

      await renderCard({ store, originEstimate: async () => null });
      fireEvent.click(screen.getByRole("button", { name: `清理${label}` }));
      const dialog = screen.getByRole("dialog", { name: `清理${label}` });
      expect(store.clearPrefixCalls).toEqual([]);
      await confirmCleanup(dialog);

      expect(store.clearPrefixCalls).toEqual([prefix]);
      expect(store.has(key)).toBe(false);
      expect(store.has("heming.memory.working.v1")).toBe(true);
      expect(store.flushCalls).toBe(1);
      expect(screen.getByLabelText("操作结果").textContent).toContain("已清理");
    });

    it("消息缓存逐键 removeItem，备份键与 clearPrefix 都不碰", async () => {
      const store = new FakeUsageStore();
      store.put("heming.msgCache.c1", "a".repeat(1000));
      store.put("heming.msgCache.c2", "a".repeat(1000));
      store.put("heming.msgCache.c1.__heming_plaintext_backup", "b".repeat(500));
      store.put("heming.msgCache.c2.__heming_undecryptable", "c".repeat(400));

      await renderCard({ store, originEstimate: async () => null });
      fireEvent.click(screen.getByRole("button", { name: "清理消息缓存" }));
      const dialog = screen.getByRole("dialog", { name: "清理消息缓存" });
      // 旧口径的可恢复边界说明不能丢
      expect(dialog.textContent).toContain("窗口内");
      expect(dialog.textContent).toContain("无法解密");
      expect(dialog.textContent).toContain("不可再生");
      await confirmCleanup(dialog);

      expect(store.clearPrefixCalls).toEqual([]);
      expect(store.removeItemCalls).toEqual(["heming.msgCache.c1", "heming.msgCache.c2"]);
      expect(store.has("heming.msgCache.c1.__heming_plaintext_backup")).toBe(true);
      expect(store.has("heming.msgCache.c2.__heming_undecryptable")).toBe(true);
      expect(categoryNames()).toContain("消息缓存"); // 备份仍占字节
    });

    it("取消确认框不调用任何清理 API", async () => {
      const store = new FakeUsageStore();
      store.put("heming.transcript.t1", "a".repeat(1000));

      await renderCard({ store, originEstimate: async () => null });
      fireEvent.click(screen.getByRole("button", { name: "清理会话转录" }));
      fireEvent.click(
        within(screen.getByRole("dialog", { name: "清理会话转录" })).getByRole("button", {
          name: "取消",
        }),
      );

      expect(store.clearPrefixCalls).toEqual([]);
      expect(store.removeItemCalls).toEqual([]);
      expect(store.has("heming.transcript.t1")).toBe(true);
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    });

    it("门面没有 clearPrefix 时退化为逐键 removeItem（老式 storage 注入）", async () => {
      const storage = new FakeStorage();
      storage.put("heming.rollout.v1.t1", "a".repeat(800));
      storage.put("heming.memory.working.v1", "b".repeat(500));

      await renderCard({ storage, originEstimate: async () => null });
      fireEvent.click(screen.getByRole("button", { name: "清理回放日志" }));
      await confirmCleanup(screen.getByRole("dialog", { name: "清理回放日志" }));

      expect(storage.removeItemCalls).toEqual(["heming.rollout.v1.t1"]);
      expect(storage.has("heming.memory.working.v1")).toBe(true);
    });

    it("不可再生类别没有清理按钮，且界面解释原因", async () => {
      await renderCard({ store: new FakeUsageStore(), originEstimate: async () => null });

      expect(screen.queryByRole("button", { name: "清理记忆" })).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "清理轻量偏好" })).not.toBeInTheDocument();
      expect(card().textContent).toContain("私钥");
      expect(card().textContent).toContain("不可再生");
    });

    it("任务记录只删流水，不动模板", async () => {
      const store = new FakeUsageStore();
      store.put("heming.tasks.v1", "b".repeat(2000));
      store.put("heming.taskTemplates.v1", "c".repeat(500));

      await renderCard({ store, originEstimate: async () => null });
      fireEvent.click(screen.getByRole("button", { name: "清理任务记录" }));
      await confirmCleanup(screen.getByRole("dialog", { name: "清理任务记录" }));

      expect(store.has("heming.tasks.v1")).toBe(false);
      expect(store.has("heming.taskTemplates.v1")).toBe(true);
    });
  });

  describe("消息缓存加密状态", () => {
    it("密文容器 + 桥可用 ⇒ 已加密", async () => {
      installBridge();
      const store = new FakeUsageStore();
      store.put(
        "heming.msgCache.c1",
        JSON.stringify({ __hemingMsgCache: "v2", items: [{ id: "m-1", d: "cipher" }] }),
      );

      await renderCard({ store, originEstimate: async () => null });

      const status = screen.getByRole("status", { name: "消息缓存加密状态" });
      expect(status.textContent).toContain("消息缓存已加密");
      expect(status.textContent).not.toContain("未加密");
    });

    it("浏览器无桥 + 明文 ⇒ 如实说未加密及原因", async () => {
      const store = new FakeUsageStore();
      store.put(
        "heming.msgCache.c1",
        JSON.stringify([{ id: "m-1", senderId: "u", at: 1, plain: { kind: "text", text: "明文" } }]),
      );

      await renderCard({ store, originEstimate: async () => null });

      const status = screen.getByRole("status", { name: "消息缓存加密状态" });
      expect(status.textContent).toContain("未加密");
      expect(status.textContent).toContain("浏览器端没有可用的系统安全存储");
    });

    it("密文外壳但解不开 ⇒ 说无法解密，不说未加密", async () => {
      const store = new FakeUsageStore();
      store.put("heming.msgCache.c1", "{ 这不是容器也不是明文数组");

      await renderCard({ store, originEstimate: async () => null });

      const status = screen.getByRole("status", { name: "消息缓存加密状态" });
      expect(status.textContent).toContain("无法解密");
      expect(status.textContent).not.toContain("未加密");
    });

    it("纯函数文案：配额不足时说明为保住消息以明文保存", () => {
      const line = encryptionStatusLine([
        {
          convId: "c1",
          state: {
            desktop: true,
            available: true,
            form: "plaintext",
            encrypted: false,
            reason: "quota",
          },
        },
      ]);
      expect(line?.text).toContain("未加密");
      expect(line?.text).toContain("配额不足");
      expect(line?.text).toContain("为保住消息，本次以明文保存");
    });
  });

  describe("刷新用量", () => {
    it("重新读取实际占用，不写入探针数据", async () => {
      const store = new FakeUsageStore({ estimate: 2048 });
      store.put("heming.tasks.v1", "a".repeat(100));

      await renderCard({ store, originEstimate: async () => null });
      expect(store.estimateBytesCalls.length).toBeGreaterThan(0);

      fireEvent.click(screen.getByRole("button", { name: "刷新用量" }));
      await waitFor(() => expect(store.estimateBytesCalls.length).toBeGreaterThan(1));
      expect(store.removeItemCalls).toEqual([]);
      expect(card().textContent).not.toContain("临时写入");
    });
  });
});
