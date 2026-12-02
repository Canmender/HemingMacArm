import { useCallback, useEffect, useState, type SVGProps } from "react";
import { ConfirmDialog } from "./ConfirmDialog.js";
import {
  DEFAULT_QUOTA_BYTES,
  measureStorageCategories,
  measureStorageUsage,
  probeOfStorage,
  probeQuotaBytes,
  type StorageCategoryId,
} from "../lib/storageUsage.js";
import {
  LOCAL_STORE_CATEGORIES,
  localStore,
  originStorageEstimate,
  type LocalStoreStatus,
} from "../lib/localStore/idb.js";
import {
  msgCacheEncryptionStates,
  type MsgCacheEncryptionReason,
  type MsgCacheEncryptionState,
} from "../lib/e2eSession.js";
import { isMsgCacheAuxKey } from "../lib/e2e/cacheEnvelope.js";
import type { StorageLike } from "../lib/memory/types.js";
import { Button } from "./ui/Button.js";

/**
 * 本机存储水位卡（d.31 · P1-1 ①「水位可见」+ ②b「一键清理」；REQ-018 item 3 更新）。
 *
 * REQ-018 之后，大对象（记忆 / 回退 / 转录 / 消息缓存 / 用量 / 回放）已经从
 * localStorage 迁到 IndexedDB（桌面端走本地 SQLite 文件），localStorage 只留下
 * 轻量偏好与少量旧键。旧口径把一切都按「同源 5MB 预算」展示，是**错误的水位**：
 * 10MB 的消息缓存进了 IndexedDB，卡上却显示「配额爆了」。
 *
 * 现在这张卡做三件事：
 *   1. 按**类别**列占用，并标出每类数据实际落在哪个后端（IndexedDB / SQLite /
 *      localStorage 降级）；字节数仍按 UTF-8 统计，每个键只读一次。
 *   2. 按**真实配额来源**展示水位：桌面 SQLite → 磁盘空间（无浏览器配额）；
 *      IndexedDB → `navigator.storage.estimate()` 的整源用量/配额；
 *      localStorage 降级 → 同源 5MB 预算（估算或整源估算）。配额未知时**不画**
 *      假的 5MB 进度条，只如实显示已写入字节数。
 *   3. 只给**可再生**的类别提供清理入口，统一走 `CachedLocalStore` 已有的
 *      `clearPrefix` / `removeItem`（不发明新的破坏性 API），删除前用 ConfirmDialog 确认。
 *
 * ★ 统计只读**键名**与**字节数**，不读内容也不留内容：消息缓存里是解密后的消息正文，
 * 每个键只 `getItem` 一次，算完字节就丢；「是否已加密」复用同一次读取的结果。
 * ★ 记忆条目、E2E 私钥/棘轮、轻量偏好不提供清理入口（前者是用户资产，后两者删了
 * 会导致永久丢密钥 / 退出登录与界面错乱）。迁移期备份键也不清理。
 */

/** 保守配额估计：Chromium 同源 localStorage 的常见下限（仅在降级路径使用）。 */
const ESTIMATED_QUOTA_BYTES = DEFAULT_QUOTA_BYTES;

/** 水位阈值：≥80% 变黄，≥95% 变红。 */
const WARN_RATIO = 0.8;
const DANGER_RATIO = 0.95;

/**
 * 可枚举的存储接口。
 *
 * `StorageLike` 没有 `length` / `key(i)`，也就没法列出全部键名；这里补上这两个能力。
 */
export interface EnumerableStorage extends StorageLike {
  readonly length: number;
  key(index: number): string | null;
}

/**
 * 卡片依赖的统一存储门面（`CachedLocalStore` 的结构子集，所有新能力都可选）。
 *
 * 可选是为了让测试可以继续只注入一个 `EnumerableStorage` 假对象：
 * 缺 `clearPrefix` 时清理退化为逐键 `removeItem`；缺 `estimateBytes` 时用量
 * 退化为逐键统计的结果；缺 `status` 时按 localStorage 降级展示。
 */
export interface UsageStore extends EnumerableStorage {
  readonly status?: Partial<LocalStoreStatus>;
  readonly isDurable?: boolean;
  estimateBytes?(): Promise<number>;
  clearPrefix?(prefix: string): Promise<number>;
  flush?(): Promise<void>;
}

/** 组件依赖注入点（生产全部走 `localStore` 与浏览器 API）。 */
export interface StorageUsageCardProps {
  /** 可枚举的统计来源（默认 = store）。测试可用它构造极端读数。 */
  storage?: EnumerableStorage;
  /** 统一存储门面（默认 = localStore 单例）。清理入口与后端状态都由它提供。 */
  store?: UsageStore;
  /** 整源配额探测（默认 = originStorageEstimate）。 */
  originEstimate?: () => Promise<{ usage: number; quota: number } | null>;
}

/** 一个类别的占用（沿用旧卡的 `name/bytes/keys` 形状，便于排版）。 */
export interface StorageCategoryUsageView {
  id: StorageCategoryId;
  name: string;
  bytes: number;
  keys: number;
  clearable: boolean;
}

/** 兼容旧导出：一个模块的占用。 */
export interface StorageModuleUsage {
  name: string;
  bytes: number;
  keys: number;
}

/** 兼容旧导出：一次统计的快照（按模块）。 */
export interface StorageUsageSnapshot {
  totalBytes: number;
  modules: StorageModuleUsage[];
  keyCount: number;
}

/** 兼容旧导出：配额信息。 */
export interface QuotaInfo {
  bytes: number;
  estimated: boolean;
  capped?: boolean;
}

/** 一次渲染要用的快照：按类别占用 + 消息缓存的落盘状态。 */
interface UsageSnapshot {
  totalBytes: number;
  keyCount: number;
  categories: StorageCategoryUsageView[];
  cacheStates: Array<{ convId: string; state: MsgCacheEncryptionState }>;
}

/** 类别中文名（与 `LOCAL_STORE_CATEGORIES` 的 label 对齐）。 */
const CATEGORY_LABELS: Record<StorageCategoryId, string> = {
  memory: "记忆",
  rewind: "回退检查点",
  transcript: "会话转录",
  msgCache: "消息缓存",
  tokenUsage: "用量统计",
  rollout: "回放日志",
  lightPreferences: "轻量偏好",
  tasks: "任务记录",
  other: "其它",
};

/** 迁移后进入统一存储层的类别（其余仍在 localStorage）。 */
const MIGRATED_CATEGORIES = new Set<StorageCategoryId>([
  "memory",
  "rewind",
  "transcript",
  "msgCache",
  "tokenUsage",
  "rollout",
]);

/**
 * 兼容旧导出：遍历键名按**模块**统计字节数（REQUIRE 018 之后界面改用类别，
 * 这个入口保留给已有的调用方/测试，口径仍是 `lib/storageUsage.ts`）。
 */
export function readStorageUsage(
  storage: EnumerableStorage,
  onKey?: (key: string, raw: string | null) => void,
): StorageUsageSnapshot {
  const usage = measureStorageUsage(probeOfStorage(storage as unknown as Storage), undefined, onKey);
  return {
    totalBytes: usage.totalBytes,
    keyCount: usage.totalKeys,
    modules: usage.entries.map((entry) => ({
      name: entry.module,
      bytes: entry.bytes,
      keys: entry.keys,
    })),
  };
}

/**
 * 按类别统计 + 消息缓存加密状态，**共用同一次 `getItem`**。
 * 只把 `heming.msgCache.*` 的原始值暂存到局部 Map，算完即丢，不进 React state。
 */
function readSnapshot(storage: EnumerableStorage): UsageSnapshot {
  const cacheRaws = new Map<string, string | null>();
  const stats = measureStorageCategories(
    probeOfStorage(storage as unknown as Storage),
    (key, raw) => {
      if (key.startsWith("heming.msgCache.")) cacheRaws.set(key, raw);
    },
  );
  return {
    totalBytes: stats.totalBytes,
    keyCount: stats.totalKeys,
    categories: stats.entries.map((entry) => ({
      id: entry.id,
      name: CATEGORY_LABELS[entry.id],
      bytes: entry.bytes,
      keys: entry.keys,
      clearable: CLEAR_TARGETS.some((target) => target.category === entry.id),
    })),
    cacheStates: msgCacheEncryptionStates(cacheRaws),
  };
}

/**
 * 兼容旧导出：原来的「写满 5MB 实测配额」算法已不再由卡片自动触发
 * （REQ-018 后大对象不在 localStorage，写探针毫无意义且会短暂占用几 MB）。
 * 保留为薄封装，内部仍复用 `lib/storageUsage.ts` 的实测函数。
 */
export function probeStorageQuota(storage: EnumerableStorage, _usedBytes: number): QuotaInfo {
  const bytes = probeQuotaBytes(storage as unknown as Storage);
  return { bytes: bytes ?? ESTIMATED_QUOTA_BYTES, estimated: bytes == null };
}

/** 字节数 → 人类可读（KB/MB 保留两位小数，字节以下原样）。 */
export function formatBytes(bytes: number): string {
  const n = Math.max(0, Math.round(bytes));
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

/** 精确字节数（千分位）。 */
export function formatExactBytes(bytes: number): string {
  return String(Math.max(0, Math.round(bytes))).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

/** 清理目标：只用**已有的** `clearPrefix` / `removeItem`，且只列可再生类别。 */
interface ClearTarget {
  id: string;
  label: string;
  category: StorageCategoryId;
  prefix: string;
  match: (key: string) => boolean;
  explain: string;
  /** prefix = 整前缀可安全删除；keys = 必须逐键挑（排除迁移期备份键）。 */
  mode: "prefix" | "keys";
}

/** 从 `LOCAL_STORE_CATEGORIES` 取真实说明文案，避免界面和清理 API 说两套话。 */
function localStoreNote(id: string, fallback: string): string {
  return LOCAL_STORE_CATEGORIES.find((c) => c.id === id)?.note ?? fallback;
}

const CLEAR_TARGETS: readonly ClearTarget[] = [
  {
    id: "msgCache",
    label: "消息缓存",
    category: "msgCache",
    prefix: "heming.msgCache.",
    // 备份键（`.__heming_plaintext_backup` / `.__heming_undecryptable`）可能是
    // 唯一可恢复副本，绝不能跟着删——所以这一类走逐键 removeItem。
    match: (key) => key.startsWith("heming.msgCache.") && !isMsgCacheAuxKey(key),
    explain:
      "会删除本机保存的消息缓存（每个会话一份；有桌面安全存储时是密文，浏览器端是明文）。" +
      "注意：清理后**只有链窗口内的近期消息**能重新拉取并解密；更早的消息本机若已无缓存，会永久显示为「无法解密」——" +
      "自己发出的消息尤其不可再生（发送链已推进，旧密钥无法再派生）。" +
      "更早版本留下的备份不会被清理（它们可能是唯一的可恢复副本）。",
    mode: "keys",
  },
  {
    id: "transcript",
    label: "会话转录",
    category: "transcript",
    prefix: "heming.transcript.",
    match: (key) => key.startsWith("heming.transcript."),
    explain: localStoreNote("transcript", "删除本机保存的会话转录。"),
    mode: "prefix",
  },
  {
    id: "rewind",
    label: "回退检查点",
    category: "rewind",
    prefix: "heming.rewind",
    match: (key) => key.startsWith("heming.rewind"),
    explain: localStoreNote("rewind", "删除文件编辑前的回退快照。"),
    mode: "prefix",
  },
  {
    id: "rollout",
    label: "回放日志",
    category: "rollout",
    prefix: "heming.rollout",
    match: (key) => key.startsWith("heming.rollout"),
    explain: localStoreNote("rollout", "删除本机 agent 回放日志。"),
    mode: "prefix",
  },
  {
    id: "tokenUsage",
    label: "用量统计",
    category: "tokenUsage",
    prefix: "heming.tokenUsage",
    match: (key) => key.startsWith("heming.tokenUsage"),
    explain: localStoreNote("tokenUsage", "删除本机 token 用量流水。"),
    mode: "prefix",
  },
  {
    id: "tasks",
    label: "任务记录",
    category: "tasks",
    prefix: "heming.tasks.",
    match: (key) => key.startsWith("heming.tasks."),
    explain:
      "会删除本机的任务流水记录（模板、自动化等其它数据不受影响）。任务记录只是本机流水，" +
      "重新投递一次任务就能重建历史。",
    // 旧卡的口径是只删 `heming.tasks.v1`，逐键删更保守（例如不动 `.runs` 之外的键）。
    mode: "keys",
  },
];

/** 系统安全存储的名字（与 d.36「密钥存储」卡同一口径）。 */
function secureStorageName(): string {
  const platform = typeof window !== "undefined" ? window.heming?.platform : undefined;
  if (platform === "win32") return "Windows DPAPI";
  if (platform === "darwin") return "macOS 钥匙串";
  return "系统安全存储";
}

/** 未加密原因的一句话口径（Q1/Q2：如实说明，不谎报）。 */
function reasonText(reason: MsgCacheEncryptionReason | undefined): string {
  switch (reason) {
    case "no-bridge":
      return "浏览器端没有可用的系统安全存储";
    case "unavailable":
      return "本机安全存储不可用";
    case "encrypt-failed":
      return "加密失败";
    case "quota":
      return "配额不足——为保住消息，本次以明文保存";
    case "unreadable":
      return "无法解密（密文仍在，可能来自其他设备或系统账户）";
    case "backup-failed":
      return "迁移备份写入失败，暂未加密";
    case "pending-migration":
      return "旧明文待迁移";
    default:
      return "原因未知";
  }
}

/** 消息缓存加密状态行：**已加密 / 未加密（原因）/ 无法解密** 三种如实口径。 */
export function encryptionStatusLine(
  states: Array<{ convId: string; state: MsgCacheEncryptionState }>,
): { text: string; tone: string } | null {
  const visible = states.filter((s) => s.state.form !== "absent");
  if (visible.length === 0) return null;
  const encrypted = visible.filter((s) => s.state.encrypted).length;
  const unreadable = visible.filter(
    (s) => s.state.form === "unreadable" || s.state.reason === "unreadable",
  ).length;
  const plaintext = visible.filter(
    (s) => !s.state.encrypted && s.state.form !== "unreadable" && s.state.reason !== "unreadable",
  );
  const reasons = [...new Set(plaintext.map((s) => s.state.reason))];

  if (encrypted > 0 && unreadable === 0 && plaintext.length === 0) {
    return { text: `消息缓存已加密（${secureStorageName()}），磁盘上是逐条密文。`, tone: "text-muted" };
  }
  const parts: string[] = [];
  if (encrypted > 0) parts.push(`${encrypted} 个已加密`);
  if (unreadable > 0) parts.push(`${unreadable} 个无法解密`);
  if (plaintext.length > 0) {
    parts.push(`${plaintext.length} 个未加密（原因：${reasons.map(reasonText).join("；")}）`);
  }
  return { text: `消息缓存：${parts.join("，")}。`, tone: "text-amber-700" };
}

/** 存储图标：细线 1.5px，与 `icons.tsx` 同一套画法。 */
function StorageIcon(props: SVGProps<SVGSVGElement>) {
  return (
    <svg
      width={16}
      height={16}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      {...props}
    >
      <ellipse cx="12" cy="6" rx="7" ry="3" />
      <path d="M5 6v6c0 1.7 3.1 3 7 3s7-1.3 7-3V6" />
      <path d="M5 12v6c0 1.7 3.1 3 7 3s7-1.3 7-3v-6" />
    </svg>
  );
}

/** 列键名（隐私模式下可能抛）：拿不到就当空表，绝不把界面搞崩。 */
function listKeys(storage: EnumerableStorage): string[] {
  try {
    const out: string[] = [];
    for (let i = 0; i < storage.length; i += 1) {
      const key = storage.key(i);
      if (key != null) out.push(key);
    }
    return out;
  } catch {
    return [];
  }
}

/** 配额视图：把「真实来源 + 已用 + 是否可画进度条」收在一处，避免界面到处判空。 */
interface QuotaView {
  /** 对比基准（字节）；null = 配额未知，不画假的 5MB 条。 */
  bytes: number | null;
  /** 当前用量（用于条与百分比）。 */
  used: number;
  /** 来源说明（界面直接展示）。 */
  source: string;
  estimated: boolean;
  percent: number | null;
  level: "ok" | "warn" | "danger";
  statusText: string;
}

function quotaLevel(ratio: number): "ok" | "warn" | "danger" {
  if (ratio >= DANGER_RATIO) return "danger";
  if (ratio >= WARN_RATIO) return "warn";
  return "ok";
}

function levelText(level: "ok" | "warn" | "danger"): string {
  if (level === "danger")
    return "本机存储快满了。继续写入很可能失败，记忆权重、任务记录会悄悄回退或消失，请立刻清理。";
  if (level === "warn")
    return "本机存储已用掉八成以上。再涨下去新数据可能写不进去（各处会静默不落），建议先清理可再生的内容。";
  return "本机存储还有余量，暂不需要清理。";
}

/**
 * 本机存储水位卡。
 *
 * `storage` / `store` / `originEstimate` 都可注入：测试用假对象构造极端读数、
 * 断言清理走的是哪条 API；生产环境全部走 `localStore` 与浏览器 API。
 */
export function StorageUsageCard({
  storage,
  store,
  originEstimate,
}: StorageUsageCardProps = {}) {
  // useState 惰性初始化：localStore 单例和假存储都应是稳定的引用。
  const [facade] = useState<UsageStore>(() => store ?? storage ?? localStore);
  const [source] = useState<EnumerableStorage>(() => storage ?? facade);
  const [snapshot, setSnapshot] = useState<UsageSnapshot>(() => readSnapshot(source));

  const [estimate, setEstimate] = useState<number | null>(null);
  const [origin, setOrigin] = useState<{ usage: number; quota: number } | null>(null);
  const [refreshToken, setRefreshToken] = useState(0);
  const [refreshing, setRefreshing] = useState(false);

  const status = facade.status ?? {};
  const backend = status.backend ?? "localStorage";
  const durable = facade.isDurable ?? status.durable ?? false;
  const statusError = status.error ?? null;

  /** 真正的数据落点：迁移出去的类别看后端状态，其余一直在 localStorage。 */
  const locationOf = useCallback(
    (id: StorageCategoryId): string => {
      if (!MIGRATED_CATEGORIES.has(id)) return "localStorage";
      if (backend === "sqlite") return "本地 SQLite 文件";
      if (backend === "indexeddb") return durable ? "IndexedDB" : "IndexedDB · 初始化中";
      if (backend === "memory") return "内存暂存";
      return "localStorage（降级）";
    },
    [backend, durable],
  );

  // 异步读取「本应用实际写入字节数」与「浏览器整源配额」；不写任何探针数据。
  const measure = originEstimate ?? originStorageEstimate;
  useEffect(() => {
    let alive = true;
    void (async () => {
      const [bytes, originInfo] = await Promise.all([
        Promise.resolve()
          .then(() => facade.estimateBytes?.())
          .then((value) => value ?? null)
          .catch(() => null),
        Promise.resolve()
          .then(() => measure())
          .then((value) => value ?? null)
          .catch(() => null),
      ]);
      if (!alive) return;
      setEstimate(bytes);
      setOrigin(originInfo);
      setRefreshing(false);
    })();
    return () => {
      alive = false;
    };
  }, [facade, measure, refreshToken]);

  const refresh = useCallback(() => {
    setSnapshot(readSnapshot(source));
    setRefreshToken((token) => token + 1);
  }, [source]);

  const onRefresh = () => {
    if (refreshing) return;
    setRefreshing(true);
    refresh();
  };

  /** 真实配额来源 → 界面口径。绝不在 IndexedDB / SQLite 路径冒充 5MB 预算。 */
  const quota: QuotaView = (() => {
    // 桌面本地文件：配额由磁盘决定，浏览器配额 API 与它无关。
    if (backend === "sqlite") {
      return {
        bytes: null,
        used: estimate ?? snapshot.totalBytes,
        source: "本地 SQLite 文件（桌面端）· 配额取决于磁盘空间，不受浏览器 5MB 预算限制",
        estimated: false,
        percent: null,
        level: "ok",
        statusText:
          "数据保存在桌面端本地文件存储。占用是实际写入字节数；这里不按浏览器的 5MB localStorage 预算展示。",
      };
    }
    // 纯内存暂存（辅助/测试后端）：没有配额，也没有持久化。
    if (backend === "memory") {
      return {
        bytes: null,
        used: estimate ?? snapshot.totalBytes,
        source: "内存暂存（不落盘）",
        estimated: false,
        percent: null,
        level: "ok",
        statusText: "当前数据只在内存里，刷新页面就会丢失；没有可用的持久化配额。",
      };
    }
    // IndexedDB：浏览器提供整源估算时用真实来源；否则只报实际写入字节数。
    if (backend === "indexeddb") {
      if (origin && origin.quota > 0) {
        const ratio = origin.usage / origin.quota;
        const level = quotaLevel(ratio);
        return {
          bytes: origin.quota,
          used: origin.usage,
          source: "浏览器整源配额（navigator.storage.estimate）",
          estimated: false,
          percent: ratio * 100,
          level,
          statusText: levelText(level),
        };
      }
      return {
        bytes: null,
        used: estimate ?? snapshot.totalBytes,
        source: "浏览器未提供整源配额估算 · 显示应用实际写入字节数",
        estimated: false,
        percent: null,
        level: statusError ? "warn" : "ok",
        statusText:
          "已按 IndexedDB 实际写入量统计。浏览器没有给出整源配额，因此不套用 localStorage 的 5MB 预算；" +
          "数据不受该预算限制。",
      };
    }
    // localStorage 降级（含未知后端）：这才是 5MB 单源预算真正适用的地方。
    const quotaBytes = origin && origin.quota > 0 ? origin.quota : ESTIMATED_QUOTA_BYTES;
    const used = origin && origin.quota > 0 ? origin.usage : snapshot.totalBytes;
    const ratio = quotaBytes > 0 ? used / quotaBytes : 0;
    const level = quotaLevel(ratio);
    return {
      bytes: quotaBytes,
      used,
      source:
        origin && origin.quota > 0
          ? "浏览器整源配额（navigator.storage.estimate）· localStorage 降级"
          : "localStorage 同源预算（保守估算 5MB）",
      estimated: !(origin && origin.quota > 0),
      percent: ratio * 100,
      level: statusError ? "warn" : level,
      statusText: statusError ? `IndexedDB 不可用，已回退 localStorage：${statusError}` : levelText(level),
    };
  })();

  const barColor =
    quota.level === "danger" ? "bg-danger" : quota.level === "warn" ? "bg-warn" : "bg-muted";
  const statusColor =
    quota.level === "danger" ? "text-danger" : quota.level === "warn" ? "text-warn" : "text-muted";

  const [pending, setPending] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  /** 执行清理：先确认，再调用门面已有的 clearPrefix / removeItem，最后刷新读数。 */
  const runClear = async (target: ClearTarget) => {
    const before = snapshot.categories.find((c) => c.id === target.category)?.bytes ?? 0;
    let removed = 0;
    try {
      if (target.mode === "prefix" && facade.clearPrefix) {
        removed = await facade.clearPrefix(target.prefix);
      } else {
        // 先收集再删：边遍历边删会让索引错位、漏掉后面的键。
        const victims = listKeys(source).filter(target.match);
        for (const key of victims) {
          try {
            facade.removeItem(key);
            removed += 1;
          } catch {
            /* 删不掉（配额/权限）：跳过，不影响其余键 */
          }
        }
      }
      await facade.flush?.();
    } catch (err) {
      setPending(null);
      setNotice(`清理失败：${err instanceof Error ? err.message : String(err)}`);
      return;
    }

    const next = readSnapshot(source);
    setSnapshot(next);
    setRefreshToken((token) => token + 1);
    setPending(null);
    const after = next.categories.find((c) => c.id === target.category)?.bytes ?? 0;
    const freed = Math.max(0, before - after);
    setNotice(
      freed > 0
        ? `已清理${target.label} ${removed} 项，释放约 ${formatBytes(freed)}。`
        : `已清理${target.label} ${removed} 项（本次没有可释放的空间）。`,
    );
  };

  const encryptionLine = encryptionStatusLine(snapshot.cacheStates);

  return (
    <section aria-label="本机存储" className="ui-card mt-3 p-4">
      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
        <div className="flex items-center gap-1.5 text-ui-sm font-semibold text-muted">
          <StorageIcon className="text-muted" />
          本机存储
        </div>
      </div>
      <div className="mt-1 ui-caption">
        大对象已迁出 localStorage；这里按类别展示真实占用与配额来源，清理入口只给可再生的数据。
      </div>

      {/* 水位条：只有配额可知时才画，避免拿 5MB 冒充 IndexedDB / SQLite 的预算。 */}
      <div className="mt-3">
        <div className="flex flex-wrap items-baseline justify-between gap-x-2 ui-caption">
          <span>
            已用 {formatBytes(quota.used)}（{formatExactBytes(quota.used)} 字节）
          </span>
          {quota.bytes != null ? (
            <span>
              配额 {formatBytes(quota.bytes)}（{formatExactBytes(quota.bytes)} 字节）
              {quota.estimated ? " · 估算" : " · 实测"}
            </span>
          ) : (
            <span>配额未知</span>
          )}
        </div>
        {quota.percent != null && (
          <div
            role="progressbar"
            aria-label="本机存储用量"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={Math.round(quota.percent)}
            aria-valuetext={`已用 ${formatExactBytes(quota.used)} 字节（${formatBytes(
              quota.used,
            )}），占配额 ${Math.round(quota.percent)}%（配额 ${formatExactBytes(
              quota.bytes ?? 0,
            )} 字节）`}
            className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-subtle-3"
          >
            <div
              className={`h-full rounded-full ${barColor}`}
              style={{ width: `${Math.min(100, Math.max(0, quota.percent))}%` }}
            />
          </div>
        )}
        <div role="status" aria-label="存储水位" className={`mt-1 text-ui-sm ${statusColor}`}>
          {quota.statusText}
          {quota.percent != null && (
            <span className="text-muted">（{Math.round(quota.percent)}%）</span>
          )}
        </div>
        <div aria-label="配额来源" className="mt-1 ui-caption">
          配额来源：{quota.source}
        </div>
        {backend === "localStorage" && !statusError && !durable && (
          <div className="mt-1 ui-caption text-warn">
            当前走 localStorage 降级路径：大对象写入仍可能受同源 5MB 预算限制。
          </div>
        )}
        {statusError && (
          <div className="mt-1 ui-caption text-warn">
            统一存储层报告异常：{statusError}（已按降级路径统计，不会因此丢数据）。
          </div>
        )}
      </div>

      {/* 明细：按类别、按字节数降序；每行标出数据实际落点。 */}
      <div className="mt-3 border-t border-line-soft pt-2">
        <div className="text-ui-sm font-semibold text-muted">
          按类别{snapshot.keyCount ? `（${snapshot.keyCount} 个键）` : ""}
        </div>
        {snapshot.categories.length === 0 ? (
          <div className="mt-1 ui-caption">本机还没有存储内容。</div>
        ) : (
          <ul className="mt-1 flex flex-col gap-1">
            {snapshot.categories.map((category) => (
              <li
                key={category.id}
                className="flex items-baseline justify-between gap-2 border-b border-line-soft pb-1 text-ui-sm last:border-b-0"
              >
                <span className="min-w-0 truncate text-body">
                  {category.name}
                  <span className="ml-1 text-ui-sm text-muted">{category.keys} 键</span>
                  <span className="ml-1 text-ui-sm text-muted">{locationOf(category.id)}</span>
                </span>
                <span className="shrink-0 font-mono text-muted">
                  {formatBytes(category.bytes)}
                  <span className="ml-1 text-ui-sm text-muted">
                    {formatExactBytes(category.bytes)} 字节
                  </span>
                </span>
              </li>
            ))}
          </ul>
        )}
        {encryptionLine && (
          <div
            role="status"
            aria-label="消息缓存加密状态"
            className={`mt-2 text-ui-sm ${encryptionLine.tone}`}
          >
            {encryptionLine.text}
          </div>
        )}
      </div>

      {/* 按类别清理：全部走门面已有的 clearPrefix / removeItem。 */}
      <div className="mt-3 flex flex-wrap items-center gap-2">
        {CLEAR_TARGETS.map((target) => (
          <Button
            key={target.id}
            type="button"
            onClick={() => {
              setNotice(null);
              setPending(target.id);
            }}
            size="md"
            variant="ghost"
            className="text-danger"
          >
            清理{target.label}
          </Button>
        ))}
        <Button
          type="button"
          onClick={onRefresh}
          disabled={refreshing}
          size="sm"
          variant="ghost"
          className="disabled:opacity-60"
        >
          {refreshing ? "刷新中…" : "刷新用量"}
        </Button>
        <span className="ui-caption">
          「刷新用量」只读实际占用与浏览器配额，不会写入探针数据。
        </span>
      </div>

      <div className="mt-2 ui-caption">
        记忆条目、加密会话的私钥与棘轮、轻量偏好（主题 / 登录 Token / UI 折叠）都不可再生或删了会破坏登录状态，
        所以不提供清理入口；迁移期备份键也不清理（它们可能是唯一的可恢复副本）。
        以上按钮只清理能重新生成或重建的本机数据。
      </div>

      {notice && (
        <div role="status" aria-label="操作结果" className="mt-2 ui-caption">
          {notice}
        </div>
      )}

      {pending && (() => {
        const target = CLEAR_TARGETS.find((item) => item.id === pending);
        if (!target) return null;
        return (
          <ConfirmDialog
            title={`清理${target.label}`}
            onCancel={() => setPending(null)}
            footer={
              <>
                <Button
                  type="button"
                  onClick={() => setPending(null)}
                  size="md"
                  variant="ghost"
                  className="ui-caption"
                >
                  取消
                </Button>
                <Button
                  type="button"
                  onClick={() => void runClear(target)}
                  size="sm"
                  variant="danger"
                >
                  清理
                </Button>
              </>
            }
          >
            <p className="text-ui-sm leading-6">{target.explain}</p>
          </ConfirmDialog>
        );
      })()}
    </section>
  );
}
