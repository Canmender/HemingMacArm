/**
 * REQ-018 — 统一本地 KV / 文档存储层。
 *
 * 背景：本机 `localStorage` 是同源一条 5MB 预算，`heming.memory.* /
 * rewind / transcript / msgCache / tokenUsage / rollout` 这些**大数据**全挤在上面，
 * 一处写满就处处 `QuotaExceededError`，各调用点的兜底又是「静默不落」。
 *
 * 本模块给出三层抽象：
 *  1. `AsyncKVStore`：真正干活的异步后端。web = IndexedDB；桌面 = 可选的主进程
 *     SQLite 桥（`window.heming.localStore`，未接桥时自动退回 IndexedDB）；
 *     两者都拿不到时**不假装持久化**（见下面的「失败闭合」）。
 *  2. `CachedLocalStore`：给同步调用方用的**同步门面**（实现 `StorageLike`，
 *     另带 `length`/`key(i)` 可枚举）。为什么同步：仓库里 40+ 个调用点是同步
 *     `getItem/setItem`，把 `MemoryData`、`ChatStore`、`E2E msgCache` 全改成 async
 *     会牵动 REQ-007/008/010/011/012 的热路径。门面在启动时先 hydrate 到内存，
 *     之后**同步读永远命中内存**，写先改内存再排队异步落盘；因此调用方不会看到
 *     `undefined`，也不用 await。
 *  3. `migrateLegacyStorage()`：一次性、幂等的旧键迁移。
 *
 * ★ 失败闭合（fail closed）：拿不到 IndexedDB / SQLite 桥时，门面**不谎报**
 *   `durable=true`，而是标 `status.error`、降级为「内存 + 尽力写 localStorage」，
 *   并让 `StorageUsageCard` 把后端与错误如实显示出来。任何写失败都只记录错误、
 *   绝不静默丢弃内存值；迁移在写成功并回读校验前绝不删旧键。
 *
 * ★ 降级到 localStorage 只是为了让「没有持久后端的环境」（jsdom 测试、隐私模式）
 *   保持与 REQ-007~013 完全一致的同步语义；生产环境有 IndexedDB 时不会走这条路。
 */

import type { StorageLike } from "../memory/types.js";

/** 真正承载数据的后端类型。 */
export type LocalStoreBackendKind = "sqlite" | "indexeddb" | "localStorage" | "memory";

/** 异步 KV 后端。所有方法都不得抛到调用方（抛了由门面记账），这里保留 async 契约。 */
export interface AsyncKVStore {
  readonly kind: LocalStoreBackendKind;
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
  keys(): Promise<string[]>;
  /** 该后端实际占用的字节数（估算即可，但不得把 10MB 说成 0）。 */
  estimateBytes(): Promise<number>;
}

/** 迁移统计（展示在 StorageUsageCard 上）。 */
export interface MigrationStats {
  scanned: number;
  imported: number;
  removed: number;
  errors: number;
}

/** 门面对外暴露的状态（副本，外部改不动内部）。 */
export interface LocalStoreStatus {
  backend: LocalStoreBackendKind;
  /** true = 写会落到 IndexedDB / SQLite 文件。 */
  durable: boolean;
  /** true = 启动迁移 + hydrate 已完成。 */
  ready: boolean;
  /** 最近一次落盘/迁移错误；null = 没有。 */
  error: string | null;
  migration: MigrationStats;
}

/** 旧 localStorage 的来源（可注入，便于测试；生产就是 window.localStorage）。 */
export interface LegacySource {
  keys(): string[];
  getItem(key: string): string | null;
  removeItem(key: string): void;
}

function emptyMigrationStats(): MigrationStats {
  return { scanned: 0, imported: 0, removed: 0, errors: 0 };
}

function utf8Length(text: string): number {
  return new TextEncoder().encode(text).length;
}

/** 坏 JSON 一律回退，绝不把「迁移标记坏了」当成「还没迁移过」之外的异常抛出去。 */
export function safeParseJson<T>(raw: string | null, fallback: T): T {
  if (raw == null) return fallback;
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed === null || parsed === undefined ? fallback : (parsed as T);
  } catch {
    return fallback;
  }
}

function legacyStorage(): Storage | null {
  try {
    if (typeof localStorage !== "undefined" && localStorage) return localStorage;
  } catch {
    /* 隐私模式：访问本身就抛 */
  }
  return null;
}

/** 生产用：把 window.localStorage 包装成可迁移的来源。 */
export function legacyLocalStorageSource(): LegacySource | null {
  const store = legacyStorage();
  if (!store) return null;
  return {
    keys() {
      const out: string[] = [];
      try {
        for (let i = 0; i < store.length; i += 1) {
          const key = store.key(i);
          if (key != null) out.push(key);
        }
      } catch {
        /* 列不出来就当没有，迁移不打断启动 */
      }
      return out;
    },
    getItem(key) {
      try {
        return store.getItem(key);
      } catch {
        return null;
      }
    },
    removeItem(key) {
      store.removeItem(key);
    },
  };
}

/**
 * 需要搬离 localStorage 的键范围。
 *
 * - `heming.rewind` 同时覆盖 `heming.rewindCheckpoints.v1`（实际键）与未来的
 *   `heming.rewind.*`；
 * - `heming.msgCache.` 连 `.__heming_plaintext_backup` / `.__heming_undecryptable`
 *   备份后缀一起搬（它们是 E2E 唯一可恢复副本，一个字节都不能丢）；
 * - **不碰** `heming.token` / 主题 / 折叠状态等轻偏好；
 * - **不碰** `heming.e2e.identity` / `heming.e2e.chains.*`（凭据由 secureStorage
 *   管理，改它属于超出 REQ-018 的范围，且会破坏 REQ-012 的身份缓存口径）。
 */
export const MIGRATION_PREFIXES: readonly string[] = [
  "heming.memory.",
  "heming.rewind",
  "heming.transcript.",
  "heming.msgCache.",
  "heming.rollout",
];

/** 该键是否属于一次性迁移范围。 */
export function isInMigrationScope(key: string): boolean {
  return key === "heming.tokenUsage" || MIGRATION_PREFIXES.some((p) => key.startsWith(p));
}

/** 迁移完成标记（放在新后端里，不放 localStorage）。 */
const MIGRATION_MARKER_KEY = "heming.__localStore.migration.v1";

/**
 * 一次性、幂等迁移：旧 localStorage 键 → 新后端，校验写成功后再删旧键。
 *
 * 冲突规则（「绝不覆盖较新的数据」）：
 *  - 新后端没有该键 → 写入旧值；
 *  - 新后端有该键且**字节相同** → 视为之前已迁过，只补删旧键；
 *  - 新后端有该键但**字节不同**：
 *      · 首轮迁移（无完成标记）→ 旧 localStorage 一直是权威写入方，旧值更新，覆盖；
 *      · 已完成过迁移 → 新后端是权威，旧键是残留，直接删旧键。
 * 任何一步写失败都**保留旧键**并计 errors，下一轮还能重试（lossless）。
 * 旧值不做 JSON.parse：坏 JSON 原样搬运即可，解析反而是多余的损坏面。
 */
export async function migrateLegacyStorage(
  backend: AsyncKVStore,
  source: LegacySource,
): Promise<MigrationStats> {
  const stats = emptyMigrationStats();
  const marker = safeParseJson<{ completedAt?: number } | null>(await safeBackendGet(backend, MIGRATION_MARKER_KEY), null);
  const firstRun = marker === null;

  for (const key of source.keys()) {
    if (!isInMigrationScope(key)) continue;
    stats.scanned += 1;
    let raw: string | null = null;
    try {
      raw = source.getItem(key);
    } catch {
      stats.errors += 1;
      continue;
    }
    if (raw === null) continue;

    let existing: string | null;
    try {
      existing = await backend.get(key);
    } catch {
      stats.errors += 1;
      continue; // 读新后端失败：旧键原样保留
    }

    const takeLegacy = firstRun || existing === null;
    if (takeLegacy && existing !== raw) {
      try {
        await backend.set(key, raw);
        const written = await backend.get(key);
        if (written !== raw) throw new Error("写入回读不一致");
        stats.imported += 1;
      } catch {
        stats.errors += 1;
        continue; // ★ 写没成功就绝不删旧键
      }
    }

    try {
      source.removeItem(key);
      stats.removed += 1;
    } catch {
      stats.errors += 1; // 删不掉只是残留，数据已在新后端，安全
    }
  }

  try {
    await backend.set(
      MIGRATION_MARKER_KEY,
      JSON.stringify({ completedAt: Date.now(), ...stats }),
    );
  } catch {
    stats.errors += 1; // 标记写失败：下一轮重跑仍是幂等的
  }
  return stats;
}

async function safeBackendGet(backend: AsyncKVStore, key: string): Promise<string | null> {
  try {
    return await backend.get(key);
  } catch {
    return null;
  }
}

// ——— 后端实现 ———

/** 桌面主进程可选 SQLite 桥（尚未接入时对 `window.heming.localStore` 做结构探测）。 */
interface DesktopStoreBridge {
  get(key: string): Promise<string | null> | string | null;
  set(key: string, value: string): Promise<void> | void;
  delete?(key: string): Promise<void> | void;
  remove?(key: string): Promise<void> | void;
  keys(): Promise<string[]> | string[];
  estimateBytes?(): Promise<number> | number;
}

function detectDesktopBridge(): DesktopStoreBridge | null {
  try {
    const heming = (globalThis as { heming?: { localStore?: DesktopStoreBridge } }).heming;
    const bridge = heming?.localStore;
    if (
      bridge &&
      typeof bridge.get === "function" &&
      typeof bridge.set === "function" &&
      typeof bridge.keys === "function"
    ) {
      return bridge;
    }
  } catch {
    /* 桥不可用 */
  }
  return null;
}

function createBridgeBackend(bridge: DesktopStoreBridge): AsyncKVStore {
  return {
    kind: "sqlite",
    async get(key) {
      return (await bridge.get(key)) ?? null;
    },
    async set(key, value) {
      await bridge.set(key, value);
    },
    async delete(key) {
      if (typeof bridge.delete === "function") await bridge.delete(key);
      else if (typeof bridge.remove === "function") await bridge.remove(key);
      else throw new Error("SQLite 桥缺少 delete/remove");
    },
    async keys() {
      return (await bridge.keys()) ?? [];
    },
    async estimateBytes() {
      if (typeof bridge.estimateBytes !== "function") return 0;
      return (await bridge.estimateBytes()) || 0;
    },
  };
}

function hasIndexedDb(): boolean {
  try {
    return typeof indexedDB !== "undefined" && typeof indexedDB.open === "function";
  } catch {
    return false;
  }
}

const IDB_NAME = "heming-local-store";
const IDB_VERSION = 1;
const IDB_STORE = "kv";

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(IDB_NAME, IDB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(IDB_STORE)) db.createObjectStore(IDB_STORE);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("IndexedDB 打开失败"));
    req.onblocked = () => reject(new Error("IndexedDB 被其它标签页阻塞"));
  });
}

function idbRequest<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("IndexedDB 操作失败"));
  });
}

function idbTxDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error("IndexedDB 事务失败"));
    tx.onabort = () => reject(tx.error ?? new Error("IndexedDB 事务被中止"));
  });
}

/** web 端真正的 IndexedDB 后端。 */
export function createIndexedDbBackend(): AsyncKVStore | null {
  if (!hasIndexedDb()) return null;
  let dbPromise: Promise<IDBDatabase> | null = null;
  const db = (): Promise<IDBDatabase> => (dbPromise ??= openDatabase());

  return {
    kind: "indexeddb",
    async get(key) {
      const database = await db();
      const tx = database.transaction(IDB_STORE, "readonly");
      const value = await idbRequest<string | undefined>(tx.objectStore(IDB_STORE).get(key));
      return value ?? null;
    },
    async set(key, value) {
      const database = await db();
      const tx = database.transaction(IDB_STORE, "readwrite");
      tx.objectStore(IDB_STORE).put(value, key);
      await idbTxDone(tx);
    },
    async delete(key) {
      const database = await db();
      const tx = database.transaction(IDB_STORE, "readwrite");
      tx.objectStore(IDB_STORE).delete(key);
      await idbTxDone(tx);
    },
    async keys() {
      const database = await db();
      const tx = database.transaction(IDB_STORE, "readonly");
      const keys = await idbRequest<IDBValidKey[]>(tx.objectStore(IDB_STORE).getAllKeys());
      return keys.filter((k): k is string => typeof k === "string");
    },
    async estimateBytes() {
      const database = await db();
      const tx = database.transaction(IDB_STORE, "readonly");
      const store = tx.objectStore(IDB_STORE);
      // 两个请求必须在同一个同步块里发出：await 之间事务会转为 inactive。
      const valuesReq = idbRequest<IDBValidKey[]>(store.getAll());
      const keysReq = idbRequest<IDBValidKey[]>(store.getAllKeys());
      const [values, keys] = await Promise.all([valuesReq, keysReq]);
      let total = 0;
      for (let i = 0; i < values.length; i += 1) {
        total += utf8Length(String(keys[i] ?? "")) + utf8Length(String(values[i] ?? ""));
      }
      return total;
    },
  };
}

/** 浏览器整源用量（含 IDB / Cache Storage）；拿不到返回 null。 */
export async function originStorageEstimate(): Promise<{ usage: number; quota: number } | null> {
  try {
    const nav = navigator as Navigator & {
      storage?: { estimate(): Promise<{ usage?: number; quota?: number }> };
    };
    if (typeof nav?.storage?.estimate !== "function") return null;
    const estimate = await nav.storage.estimate();
    return { usage: estimate.usage ?? 0, quota: estimate.quota ?? 0 };
  } catch {
    return null;
  }
}

// ——— 同步门面 ———

/** 无后端环境下写入被记在这里，等后端接上后重放（新值优先）。 */
type PendingWrite = { deleted: true } | { deleted: false; value: string };

/**
 * 同步门面。构造出来即可用（此时后端为空，行为等同 localStorage）；
 * `attachBackend()` 在启动迁移完成后切换成「内存读 + 异步落盘」。
 */
export class CachedLocalStore implements StorageLike {
  private readonly cache = new Map<string, string>();
  private readonly pending = new Map<string, PendingWrite>();
  private backend: AsyncKVStore | null = null;
  private queue: Promise<void> = Promise.resolve();
  private statusState: LocalStoreStatus = {
    backend: legacyStorage() ? "localStorage" : "memory",
    durable: false,
    ready: false,
    error: null,
    migration: emptyMigrationStats(),
  };
  private readonly readyListeners = new Set<() => void>();

  /** 订阅持久后端 hydrate 完成事件（若已就绪则立即同步触发）。 */
  onReady(listener: () => void): () => void {
    if (this.statusState.ready) {
      try {
        listener();
      } catch {
        /* 忽略回调异常 */
      }
      return () => {};
    }
    this.readyListeners.add(listener);
    return () => {
      this.readyListeners.delete(listener);
    };
  }

  get status(): LocalStoreStatus {
    return { ...this.statusState, migration: { ...this.statusState.migration } };
  }

  /** 只有「后端已接上且 hydrate 完成」才算持久化。 */
  get isDurable(): boolean {
    return this.backend !== null && this.statusState.ready;
  }

  getItem(key: string): string | null {
    if (!this.isDurable) {
      // 降级/启动窗口：直接读旧 localStorage，保证「测试里直接 setItem  seeding」
      // 与生产首屏（迁移尚未完成）都读到最新值，不读陈旧的 hydrate 快照。
      const ls = legacyStorage();
      if (ls) {
        try {
          const raw = ls.getItem(key);
          if (raw !== null) return raw;
        } catch {
          /* 读不了就走内存 */
        }
      }
    }
    return this.cache.has(key) ? (this.cache.get(key) as string) : null;
  }

  setItem(key: string, value: string): void {
    this.cache.set(key, value);
    if (!this.isDurable) {
      this.pending.set(key, { deleted: false, value });
      const ls = legacyStorage();
      if (ls) {
        try {
          ls.setItem(key, value);
        } catch (err) {
          this.noteError("localStorage 写入失败（数据仍在内存中）", err);
        }
      }
      return;
    }
    this.enqueue(() => this.backend!.set(key, value));
  }

  /**
   * 与 `setItem` 相同，但**不吞掉**降级存储（localStorage）的写入异常。
   *
   * 用途：e2eSession 的 msgCache 有「配额不足 → 退回明文、绝不截短消息」的契约，
   * 它必须能观察到 `QuotaExceededError` 才能走兜底。普通写入方仍用静默的 setItem。
   */
  setItemStrict(key: string, value: string): void {
    this.cache.set(key, value);
    if (!this.isDurable) {
      this.pending.set(key, { deleted: false, value });
      const ls = legacyStorage();
      if (ls) ls.setItem(key, value); // 配额异常如实抛给调用方
      return;
    }
    this.enqueue(() => this.backend!.set(key, value));
  }

  removeItem(key: string): void {
    this.cache.delete(key);
    if (!this.isDurable) {
      this.pending.set(key, { deleted: true });
      const ls = legacyStorage();
      if (ls) {
        try {
          ls.removeItem(key);
        } catch (err) {
          this.noteError("localStorage 删除失败", err);
        }
      }
      return;
    }
    this.enqueue(() => this.backend!.delete(key));
  }

  /** 可枚举能力（StorageUsageCard / listMsgCacheKeys 用）。 */
  get length(): number {
    return this.keys().length;
  }

  key(index: number): string | null {
    return this.keys()[index] ?? null;
  }

  keys(): string[] {
    if (this.isDurable) return [...this.cache.keys()];
    const out = new Set<string>(this.cache.keys());
    const ls = legacyStorage();
    if (ls) {
      try {
        for (let i = 0; i < ls.length; i += 1) {
          const key = ls.key(i);
          if (key != null) out.add(key);
        }
      } catch {
        /* 列不出来就用内存键 */
      }
    }
    return [...out];
  }

  /** 等待所有排队写入落盘（E2E 收发等「不能丢」的路径会 await）。 */
  flush(): Promise<void> {
    return this.queue;
  }

  /** 估算本层占用字节数（含键名，口径与 storageUsage.utf8Length 一致）。 */
  async estimateBytes(): Promise<number> {
    if (this.isDurable && this.backend) {
      try {
        return await this.backend.estimateBytes();
      } catch (err) {
        this.noteError("无法估算持久后端用量", err);
      }
    }
    let total = 0;
    for (const key of this.keys()) {
      const raw = this.getItem(key);
      if (raw !== null) total += utf8Length(key) + utf8Length(raw);
    }
    return total;
  }

  /** 清理某个前缀下的全部键（StorageUsageCard 的分类清理入口）。 */
  async clearPrefix(prefix: string): Promise<number> {
    const victims = this.keys().filter((key) => key.startsWith(prefix));
    for (const key of victims) this.removeItem(key);
    await this.flush();
    return victims.length;
  }

  /** 接上持久后端：hydrate（不覆盖本会话新值）→ 重放启动期写入 → 标 ready。 */
  async attachBackend(backend: AsyncKVStore): Promise<void> {
    this.backend = backend;
    this.statusState.backend = backend.kind;
    this.statusState.durable = true;
    const keys = await backend.keys();
    for (const key of keys) {
      if (this.cache.has(key)) continue; // 本会话写过的键更新，不能被旧快照盖掉
      const value = await backend.get(key);
      if (value !== null) this.cache.set(key, value);
    }
    this.statusState.ready = true;
    for (const listener of [...this.readyListeners]) {
      try {
        listener();
      } catch {
        /* 忽略回调异常 */
      }
    }
    this.readyListeners.clear();
    // 启动窗口里的写入重放：它们可能晚于迁移，必须最终落到新后端。
    for (const [key, write] of this.pending) {
      if (write.deleted) this.enqueue(() => this.backend!.delete(key));
      else this.enqueue(() => this.backend!.set(key, write.value));
    }
    this.pending.clear();
    await this.flush();
  }

  setMigrationStats(stats: MigrationStats): void {
    this.statusState.migration = { ...stats };
  }

  /**
   * 仅供测试：清空内存缓存、待写队列与写队列。
   *
   * 生产里门面随页面存活、数据从后端 hydrate，没有「重置」语义；但 vitest 每个用例
   * 会清 localStorage，若不把门面缓存同步清掉，上一个用例写入的值会从内存复活
   * （REQ-018 接入后 e2e/context 用例曾因此误判）。全局 test-setup 在 beforeEach 调用。
   */
  resetForTests(): void {
    this.cache.clear();
    this.pending.clear();
    this.queue = Promise.resolve();
  }

  /** 没有可用持久后端：如实标记，不留「durable」的假象。 */
  markUnavailable(message: string): void {
    this.statusState.error = message;
    this.statusState.durable = false;
  }

  private enqueue(op: () => Promise<void>): void {
    // 串行队列：后写覆盖先写，任何一步失败都记账，但**继续**后续写入（不静默停摆）。
    this.queue = this.queue.then(op).catch((err: unknown) => {
      this.noteError("异步落盘失败", err);
    });
  }

  private noteError(message: string, err?: unknown): void {
    const detail = err instanceof Error ? err.message : typeof err === "string" ? err : "";
    this.statusState.error = detail ? `${message}: ${detail}` : message;
  }
}

/** 全仓共用的门面单例（在模块加载时即可用）。 */
export const localStore = new CachedLocalStore();

// ——— 启动引导 ———

let bootstrapPromise: Promise<void> | null = null;

/** 探测后端 → 迁移旧键 → hydrate 门面。幂等，可重复调用。 */
export function bootstrapLocalStore(): Promise<void> {
  if (!bootstrapPromise) bootstrapPromise = doBootstrap();
  return bootstrapPromise;
}

async function doBootstrap(): Promise<void> {
  try {
    const bridge = detectDesktopBridge();
    const backend = bridge
      ? createBridgeBackend(bridge)
      : hasIndexedDb()
        ? createIndexedDbBackend()
        : null;
    if (!backend) {
      localStore.markUnavailable(
        "IndexedDB / 本地 SQLite 桥均不可用：数据仅保留在内存与 localStorage，未持久化到新存储层。",
      );
      return;
    }
    const source = legacyLocalStorageSource();
    if (source) localStore.setMigrationStats(await migrateLegacyStorage(backend, source));
    await localStore.attachBackend(backend);
  } catch (err) {
    localStore.markUnavailable(
      `本地存储层启动失败：${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

// 生产环境在模块被首次 import 时自启动：本模块由 memory/storage.ts 在应用入口链路里
// 引入，因此不需要改 main.tsx（它不在 REQ-018 的可改文件清单里）。
// 只在**确实存在持久后端**时启动；jsdom 测试没有 IndexedDB，门面因此保持在
// localStorage 直连模式，RE Q-007~013 的既有测试语义完全不变。
if (typeof window !== "undefined" && (hasIndexedDb() || detectDesktopBridge() !== null)) {
  void bootstrapLocalStore();
}

/** StorageUsageCard 的分类清理入口（不含记忆/E2E 凭据：它们不可再生）。 */
export interface LocalStoreCategory {
  id: string;
  label: string;
  prefix: string;
  note: string;
}

export const LOCAL_STORE_CATEGORIES: readonly LocalStoreCategory[] = [
  {
    id: "msgCache",
    label: "消息缓存",
    prefix: "heming.msgCache.",
    note: "删除每个会话的本机消息缓存；更早的消息可能永久显示为无法解密。备份键不删。",
  },
  {
    id: "transcript",
    label: "会话转录",
    prefix: "heming.transcript.",
    note: "删除本机保存的工具/思考转录；服务端消息本身不受影响。",
  },
  {
    id: "rewind",
    label: "回退检查点",
    prefix: "heming.rewind",
    note: "删除文件编辑前的回退快照；下一次对话会重新采集。",
  },
  {
    id: "rollout",
    label: "回放日志",
    prefix: "heming.rollout",
    note: "删除本机 agent 回放日志；仅影响本地排查。",
  },
  {
    id: "tokenUsage",
    label: "用量统计",
    prefix: "heming.tokenUsage",
    note: "删除本机 token 用量流水；界面统计会归零。",
  },
];
