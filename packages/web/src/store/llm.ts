import { create } from "zustand";
import { localStore } from "../lib/localStore/idb.js";
import { createDefaultStorage, readJson, writeJson } from "../lib/memory/storage.js";
import { setOverride, type ModelCapabilityOverride } from "../lib/modelCaps.js";
import {
  DEFAULT_API_CONFIG,
  fetchApiCatalog,
  normalizeApiBaseUrl,
  type ApiConfig,
  type ApiModel,
} from "../lib/apiModelClient.js";

export const DEFAULT_GATEWAY = DEFAULT_API_CONFIG;
export type GatewayModel = ApiModel;
export type GatewayConfig = ApiConfig & { source?: "desktop" | "manual" };

/**
 * 模型层只接受 OpenAI 兼容 API：一组 `baseUrl + key`，模型目录由
 * `GET /models` 读取。和鸣不再内置或托管任何模型网关进程。
 */
export type LlmProvider = "openai";

/**
 * 供既有代码消费的「模型档案」：由 API 模型目录派生，不单独落盘。
 * `baseUrl` / `apiKey` 始终来自当前 API 配置。
 */
export interface LlmProfile {
  id: string;
  label: string;
  provider: LlmProvider;
  baseUrl?: string;
  apiKey: string;
  model: string;
  temperature?: number;
  /** 单次回复的最大输出 token；缺省按模型能力表的 maxOutput（未知模型用默认值）。 */
  maxTokens?: number;
  /** 出站脱敏：对发往 API 的请求生效。 */
  mask?: boolean;
}

/** 路由组的一个成员：一个模型（同一 API 下的不同模型之间也可以 failover）。 */
export interface RouteMember {
  /** 模型档案 id（`mp:<模型 id>`）。 */
  profileId: string;
  /** 覆盖档案里的模型（历史字段；模型档案本身已绑定模型，通常不用）。 */
  model?: string;
  /** 权重（`weight` 档用；缺省 1）。 */
  weight?: number;
}

/** 选路档（数据来自 API 模型目录与本地记账）。 */
export type RouteStrategy =
  | "order"
  | "smart"
  | "usage"
  | "pace"
  | "weight"
  | "fast"
  | "rotate";

export interface RouteGroup {
  id: string;
  label: string;
  members: RouteMember[];
  strategy?: RouteStrategy;
}

/** 模型档案 id 前缀：把模型 id 与「档案」隔开，绑定/候选链里一眼能看出是模型。 */
export const MODEL_PROFILE_PREFIX = "mp:";

export function modelProfileId(modelId: string): string {
  return `${MODEL_PROFILE_PREFIX}${modelId}`;
}

/** 档案 id → 模型 id；不是模型档案返回 null。 */
export function modelIdOfProfile(profileId: string | undefined): string | null {
  if (!profileId || !profileId.startsWith(MODEL_PROFILE_PREFIX)) return null;
  const modelId = profileId.slice(MODEL_PROFILE_PREFIX.length);
  return modelId || null;
}

const KEY_GATEWAY = "heming.apiConfig.v1";
const KEY_MODELS = "heming.apiModels.v1";
/** 同步镜像键（不以 heming. 开头，不会被 localStore 迁移脚本删除），确保启动 t=0ms 立即读到 API Key。 */
const SYNC_MIRROR_GATEWAY = "apiConfig.sync.v1";
const SYNC_MIRROR_MODELS = "apiModels.sync.v1";
const KEY_BINDINGS = "heming.agentLlm";
const KEY_PROMPTS = "heming.agentPrompts";
/** 候选链只存模型档案引用，与绑定/提示词同策略落普通 localStorage。 */
const KEY_ROUTES = "heming.llmRoutes.v1";
/** 旧版本的模型连接键（含安全存储里的供应商 Key）。 */
const KEY_LEGACY_CONFIGS = "heming.llmConfigs";
const KEY_LEGACY_HEALTH = "heming.llmHealth.v1";
/** 迁移只做一次：标记落盘后即使有旧键残留也不再清空用户的新绑定。 */
const KEY_MIGRATED = "heming.api.migrated.v1";
/** d.125：后台任务模型（归档/摘要等不抢主对话的任务用）。空串 = 未设置。 */
const KEY_BACKGROUND_MODEL = "heming.backgroundModel.v1";

/** 智能体绑定指向路由组时的前缀（绑定值仍是字符串，老数据零迁移）。 */
export const ROUTE_PREFIX = "route.";

export function routeRef(groupId: string): string {
  return `${ROUTE_PREFIX}${groupId}`;
}

export function parseRouteRef(ref: string | undefined): string | null {
  return ref && ref.startsWith(ROUTE_PREFIX) ? ref.slice(ROUTE_PREFIX.length) : null;
}

function loadJson<T>(key: string, fallback: T, pick: (raw: unknown) => T): T {
  try {
    return readJson(createDefaultStorage(), key, fallback, pick);
  } catch {
    return fallback;
  }
}

function loadRecord(key: string): Record<string, string> {
  return loadJson<Record<string, string>>(key, {}, (raw) =>
    raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, string>) : {},
  );
}

function readSyncMirror<T>(mirrorKey: string, fallback: T, pick: (raw: unknown) => T): T {
  try {
    if (typeof localStorage === "undefined" || !localStorage) return fallback;
    const raw = localStorage.getItem(mirrorKey);
    if (!raw) return fallback;
    return pick(JSON.parse(raw));
  } catch {
    return fallback;
  }
}

function writeSyncMirror(mirrorKey: string, value: unknown): void {
  try {
    if (typeof localStorage === "undefined" || !localStorage) return;
    localStorage.setItem(mirrorKey, JSON.stringify(value));
  } catch {
    /* 隐私模式或配额不足时静默跳过 */
  }
}

function parseGatewayRaw(raw: unknown): GatewayConfig {
  if (!raw || typeof raw !== "object") return { ...DEFAULT_GATEWAY };
  const obj = raw as Record<string, unknown>;
  const baseUrl = typeof obj.baseUrl === "string" ? normalizeApiBaseUrl(obj.baseUrl) : "";
  const key = typeof obj.key === "string" ? obj.key.trim() : "";
  return { baseUrl, key, source: "manual" };
}

function parseModelsRaw(raw: unknown): GatewayModel[] {
  return Array.isArray(raw)
    ? (raw as GatewayModel[]).filter(
        (m) => m && typeof m.id === "string" && typeof m.name === "string",
      )
    : [];
}

function loadGateway(): GatewayConfig {
  const fromStore = loadJson<GatewayConfig>(KEY_GATEWAY, { ...DEFAULT_GATEWAY }, parseGatewayRaw);
  if (fromStore.baseUrl || fromStore.key) return fromStore;
  return readSyncMirror<GatewayConfig>(SYNC_MIRROR_GATEWAY, { ...DEFAULT_GATEWAY }, parseGatewayRaw);
}

function loadModels(): GatewayModel[] {
  const fromStore = loadJson<GatewayModel[]>(KEY_MODELS, [], parseModelsRaw);
  if (fromStore.length > 0) return fromStore;
  return readSyncMirror<GatewayModel[]>(SYNC_MIRROR_MODELS, [], parseModelsRaw);
}

function loadBackgroundModel(): string | null {
  return loadJson<string | null>(KEY_BACKGROUND_MODEL, null, (raw) =>
    typeof raw === "string" && raw.trim() ? raw.trim() : null,
  );
}

function loadRoutes(): RouteGroup[] {
  return loadJson<RouteGroup[]>(
    KEY_ROUTES,
    [],
    (raw) =>
      Array.isArray(raw)
        ? (raw as RouteGroup[]).filter(
            (g) => g && typeof g.id === "string" && Array.isArray(g.members),
          )
        : [],
  );
}

/**
 * 把 API 模型目录映射成聊天/路由层用的模型档案，并同步能力覆盖。
 */
function profilesOf(gateway: GatewayConfig, models: GatewayModel[]): LlmProfile[] {
  return models.map((model) => ({
    id: modelProfileId(model.id),
    label: model.name,
    provider: "openai",
    baseUrl: gateway.baseUrl,
    apiKey: gateway.key,
    model: model.id,
  }));
}

/** 目录 → 能力覆盖（只覆盖目录明确给出的字段；未知保持内置缺省）。 */
function applyCapabilityOverrides(models: GatewayModel[]): void {
  for (const model of models) {
    const patch: ModelCapabilityOverride = {};
    if (model.contextWindow) patch.contextWindow = model.contextWindow;
    if (model.maxOutputTokens) patch.maxOutput = model.maxOutputTokens;
    if (model.vision) patch.supportsVision = true;
    // 本地缓存只校验了 id/name：旧版/手工写入的条目可能没有 reasoningLevels。
    // 这里必须容忍缺失，否则模块加载时（applyCapabilityOverrides 在 import 时执行）
    // 抛 TypeError，整个 web 应用都起不来。
    if (Array.isArray(model.reasoningLevels) && model.reasoningLevels.length > 0) {
      patch.supportsReasoning = true;
    }
    if (Object.keys(patch).length > 0) setOverride("openai", model.id, patch);
  }
}

/**
 * 一次性清掉旧版模型连接体系（d.89 的产品决定：**直接清除**，不迁移 Key）。
 *
 * 清的范围：供应商连接（含安全存储里的 Key 与其备份键）、指向这些连接的绑定、
 * 候选链、按「连接×模型」记账的冷却。提示词与历史用量是用户内容，保留。
 */
export function clearLegacyModelConfig(): void {
  try {
    const storage = createDefaultStorage();
    for (const suffix of [
      "",
      ".__heming_undecryptable",
      ".__heming_plaintext_backup",
    ]) {
      storage.removeItem(`${KEY_LEGACY_CONFIGS}${suffix}`);
    }
    storage.removeItem(KEY_BINDINGS);
    storage.removeItem(KEY_ROUTES);
    storage.removeItem(KEY_LEGACY_HEALTH);
    storage.setItem(KEY_MIGRATED, new Date().toISOString());
  } catch {
    // 隐私模式/配额异常：清不掉也继续启动，下一次启动会再试（标记没落盘）
  }
}

function migrateLegacy(): void {
  const storage = createDefaultStorage();
  try {
    if (storage.getItem(KEY_MIGRATED)) return;
  } catch {
    return;
  }
  clearLegacyModelConfig();
}

let migrated = false;
function ensureMigrated(): void {
  if (migrated) return;
  migrated = true;
  migrateLegacy();
}

/** 测试隔离：允许用例重新执行一次迁移。 */
export function resetLlmMigrationState(): void {
  migrated = false;
}

/** 测试隔离：清掉 hydrate 补读标记（旧版；保留导出避免破坏既有测试导入）。 */
export function resetLlmHydrationState(): void {
  /* d.89 起没有需要 hydrate 的供应商 Key，函数保留为空实现以兼容既有导入。 */
}

export interface GatewayCatalogResult {
  models: GatewayModel[];
  version?: string;
}

interface LlmState {
  gateway: GatewayConfig;
  /** API 模型目录缓存（离线也能展示上次的模型列表）。 */
  models: GatewayModel[];
  /** 兼容旧 UI 的目录版本字段；API 模式通常为空。 */
  gatewayVersion?: string;
  /**
   * 后台任务模型（d.125）：归档、摘要、议程提取这类后台任务用的模型 id。
   * `null` = 未设置（插件不会自动调用模型）；只存 id，模型目录变化后由 UI 判失效。
   */
  backgroundModel: string | null;
  /** 由目录派生的模型档案（不落盘）。 */
  profiles: LlmProfile[];
  bindings: Record<string, string>;
  prompts: Record<string, string>;
  routes: RouteGroup[];
  setGateway: (next: GatewayConfig) => void;
  /** 兼容旧页面的空实现；API 模式不再自动采用桌面网关。 */
  adoptDesktopGateway: (baseUrl: string) => boolean;
  /** 从 API 重新读目录；成功后同步模型档案与能力覆盖。 */
  refreshCatalog: () => Promise<GatewayCatalogResult>;
  /** 直接写入目录（测试与离线恢复用）。 */
  setModels: (models: GatewayModel[], version?: string) => void;
  /** 设置后台任务模型；传 null / 空串表示不设置。 */
  setBackgroundModel: (modelId: string | null) => void;
  setBinding: (agentId: string, profileId: string | null) => void;
  setPrompt: (agentId: string, text: string) => void;
  /**
   * 删除某个智能体的自定义提示词，回到「内置人设」。
   *
   * 为什么要单独一个方法而不是 `setPrompt(id, "")`：空串也会在
   * `heming.agentPrompts` 里留一个键，设置卡再判「有没有自定义」时
   * 就要同时排除空串，容易漏；删除键让「没有 = 用内置」成为唯一判据。
   */
  clearPrompt: (agentId: string) => void;
  getProfile: (id: string) => LlmProfile | undefined;
  addRoute: (g: RouteGroup) => void;
  updateRoute: (id: string, patch: Partial<Omit<RouteGroup, "id">>) => void;
  removeRoute: (id: string) => void;
  getRoute: (id: string) => RouteGroup | undefined;
}

ensureMigrated();

const initialGateway = loadGateway();
const initialModels = loadModels();
applyCapabilityOverrides(initialModels);

export const useLlmStore = create<LlmState>((set, get) => ({
  gateway: initialGateway,
  models: initialModels,
  gatewayVersion: undefined,
  backgroundModel: loadBackgroundModel(),
  profiles: profilesOf(initialGateway, initialModels),
  bindings: loadRecord(KEY_BINDINGS),
  prompts: loadRecord(KEY_PROMPTS),
  routes: loadRoutes(),
  setGateway(next) {
    const gateway: GatewayConfig = {
      baseUrl: normalizeApiBaseUrl(next.baseUrl),
      key: next.key.trim(),
      source: "manual",
    };
    writeJson(createDefaultStorage(), KEY_GATEWAY, gateway, 4 * 1024);
    writeSyncMirror(SYNC_MIRROR_GATEWAY, gateway);
    set({ gateway, profiles: profilesOf(gateway, get().models) });
  },
  adoptDesktopGateway() {
    return false;
  },
  async refreshCatalog() {
    const catalog = await fetchApiCatalog(get().gateway);
    const models = catalog.models;
    writeJson(createDefaultStorage(), KEY_MODELS, models, 512 * 1024);
    writeSyncMirror(SYNC_MIRROR_MODELS, models);
    applyCapabilityOverrides(models);
    set({
      models,
      gatewayVersion: catalog.version,
      profiles: profilesOf(get().gateway, models),
    });
    return catalog;
  },
  setModels(models, version) {
    applyCapabilityOverrides(models);
    writeJson(createDefaultStorage(), KEY_MODELS, models, 512 * 1024);
    writeSyncMirror(SYNC_MIRROR_MODELS, models);
    set({
      models,
      gatewayVersion: version,
      profiles: profilesOf(get().gateway, models),
    });
  },
  setBackgroundModel(modelId) {
    const next = typeof modelId === "string" && modelId.trim() ? modelId.trim() : null;
    writeJson(createDefaultStorage(), KEY_BACKGROUND_MODEL, next, 512);
    set({ backgroundModel: next });
  },
  setBinding(agentId, profileId) {
    const bindings = { ...get().bindings };
    if (profileId === null) delete bindings[agentId];
    else bindings[agentId] = profileId;
    writeJson(createDefaultStorage(), KEY_BINDINGS, bindings, 256 * 1024);
    set({ bindings });
  },
  setPrompt(agentId, text) {
    const prompts = { ...get().prompts, [agentId]: text };
    writeJson(createDefaultStorage(), KEY_PROMPTS, prompts, 512 * 1024);
    set({ prompts });
  },
  clearPrompt(agentId) {
    const prompts = { ...get().prompts };
    delete prompts[agentId];
    writeJson(createDefaultStorage(), KEY_PROMPTS, prompts, 512 * 1024);
    set({ prompts });
  },
  getProfile(id) {
    return get().profiles.find((x) => x.id === id);
  },
  addRoute(g) {
    const routes = [...get().routes, g];
    writeJson(createDefaultStorage(), KEY_ROUTES, routes, 128 * 1024);
    set({ routes });
  },
  updateRoute(id, patch) {
    const routes = get().routes.map((g) => (g.id === id ? { ...g, ...patch, id } : g));
    writeJson(createDefaultStorage(), KEY_ROUTES, routes, 128 * 1024);
    set({ routes });
  },
  removeRoute(id) {
    const routes = get().routes.filter((g) => g.id !== id);
    writeJson(createDefaultStorage(), KEY_ROUTES, routes, 128 * 1024);
    const bindings = Object.fromEntries(
      Object.entries(get().bindings).filter(([, ref]) => ref !== routeRef(id)),
    );
    writeJson(createDefaultStorage(), KEY_BINDINGS, bindings, 256 * 1024);
    set({ routes, bindings });
  },
  getRoute(id) {
    return get().routes.find((g) => g.id === id);
  },
}));

// 持久存储（IndexedDB / SQLite）异步 hydrate 完成后补回已有配置，避免启动窗口期读空导致每次重配 API Key
localStore.onReady(() => {
  const cur = useLlmStore.getState();
  const hydratedGateway = loadJson<GatewayConfig>(KEY_GATEWAY, { ...DEFAULT_GATEWAY }, parseGatewayRaw);
  const hydratedModels = loadJson<GatewayModel[]>(KEY_MODELS, [], parseModelsRaw);
  const nextGateway =
    !cur.gateway.baseUrl && !cur.gateway.key && (hydratedGateway.baseUrl || hydratedGateway.key)
      ? hydratedGateway
      : cur.gateway;
  const nextModels = cur.models.length === 0 && hydratedModels.length > 0 ? hydratedModels : cur.models;
  if (nextGateway !== cur.gateway || nextModels !== cur.models) {
    if (nextGateway.baseUrl || nextGateway.key) writeSyncMirror(SYNC_MIRROR_GATEWAY, nextGateway);
    if (nextModels.length > 0) {
      applyCapabilityOverrides(nextModels);
      writeSyncMirror(SYNC_MIRROR_MODELS, nextModels);
    }
    useLlmStore.setState({
      gateway: nextGateway,
      models: nextModels,
      profiles: profilesOf(nextGateway, nextModels),
    });
  }
});
