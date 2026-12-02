/**
 * OpenAI 兼容 API 客户端。
 *
 * 和鸣只保存一组 API 配置：`baseUrl` + `key`；模型列表从 `GET /models`
 * 读取。聊天请求仍由 `llmClient` 发往同一条 OpenAI 兼容链路。
 */
export interface ApiConfig {
  /** 形如 `https://api.openai.com/v1` 的 OpenAI 兼容根路径。 */
  baseUrl: string;
  key: string;
}

export interface ApiModel {
  id: string;
  name: string;
  ownedBy: string;
  contextWindow?: number;
  maxOutputTokens?: number;
  reasoningLevels: string[];
  vision: boolean;
  priceIn?: number;
  priceOut?: number;
  priceCacheRead?: number;
  priceCacheWrite?: number;
}

export interface ApiCatalog {
  models: ApiModel[];
  version?: string;
}

export const DEFAULT_API_CONFIG: ApiConfig = {
  baseUrl: "",
  key: "",
};

export class ApiConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ApiConfigError";
  }
}

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export function normalizeApiBaseUrl(raw: string): string {
  return String(raw ?? "").trim().replace(/\/+$/, "");
}

/** 清洗 API Key 中误粘贴的零宽字符、全角空格、换行及重复 Bearer 前缀。 */
export function sanitizeApiKey(raw: string): string {
  return String(raw ?? "")
    .replace(/[\u200B-\u200D\uFEFF\u00A0\u3000\r\n]/g, "")
    .trim()
    .replace(/^Bearer\s+/i, "")
    .trim();
}

/** 校验 API Key 仅包含 HTTP Header 允许的可见 ASCII 字符，避免 fetch 报 ISO-8859-1 错误。 */
export function assertAsciiApiKey(raw: string): string {
  const cleaned = sanitizeApiKey(raw);
  if (cleaned && /[^\x21-\x7E]/.test(cleaned)) {
    throw new ApiConfigError("API Key 包含中文、全角符号或非法字符，请检查后重新粘贴纯英文/数字密钥。");
  }
  return cleaned;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function hasImage(modalities: unknown): boolean {
  return Array.isArray(modalities) && modalities.some((item) => String(item).toLowerCase() === "image");
}

function asPerMillion(value: unknown): number | undefined {
  const raw = typeof value === "number" ? value : typeof value === "string" ? Number(value.trim()) : Number.NaN;
  if (!Number.isFinite(raw) || raw < 0) return undefined;
  return Number((raw * 1_000_000).toFixed(6));
}

/** 解析 OpenAI `/models` 响应，并兼容常见的扩展字段。 */
export function parseApiModels(raw: unknown): ApiModel[] {
  const list = raw && typeof raw === "object" && Array.isArray((raw as { data?: unknown }).data)
    ? ((raw as { data: unknown[] }).data as unknown[])
    : null;
  if (!list) throw new ApiConfigError("API 返回的模型目录格式不对（缺少 data 数组）");
  const out: ApiModel[] = [];
  const seen = new Set<string>();
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    const id = asString(obj.id).trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const pricing = obj.pricing && typeof obj.pricing === "object"
      ? (obj.pricing as Record<string, unknown>)
      : undefined;
    const levels = Array.isArray(obj.supported_reasoning_levels)
      ? obj.supported_reasoning_levels.map((entry) =>
          typeof entry === "string" ? entry : asString((entry as { effort?: unknown } | null)?.effort),
        ).filter(Boolean)
      : Array.isArray(obj.reasoning_levels)
        ? obj.reasoning_levels.map((entry) => asString(entry)).filter(Boolean)
        : [];
    out.push({
      id,
      name: asString(obj.display_name).trim() || asString(obj.name).trim() || id,
      ownedBy: asString(obj.owned_by).trim(),
      contextWindow: asNumber(obj.context_window),
      maxOutputTokens: asNumber(obj.max_output_tokens),
      reasoningLevels: levels,
      vision: hasImage(obj.modalities),
      priceIn: asPerMillion(pricing?.prompt),
      priceOut: asPerMillion(pricing?.completion),
      priceCacheRead: asPerMillion(pricing?.input_cache_read),
      priceCacheWrite: asPerMillion(pricing?.input_cache_write),
    });
  }
  return out;
}

export function apiModelsFromIds(ids: readonly string[]): ApiModel[] {
  const seen = new Set<string>();
  return ids
    .map((id) => id.trim())
    .filter((id) => id.length > 0 && !seen.has(id) && Boolean(seen.add(id)))
    .map((id) => ({
      id,
      name: id,
      ownedBy: "",
      reasoningLevels: [],
      vision: false,
    }));
}

export async function fetchApiCatalog(
  config: ApiConfig,
  deps: { fetchImpl?: FetchLike } = {},
): Promise<ApiCatalog> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const base = normalizeApiBaseUrl(config.baseUrl);
  if (!base) throw new ApiConfigError("请先填写 API 地址");
  if (!/^https?:\/\//i.test(base)) {
    throw new ApiConfigError("API 地址必须以 http:// 或 https:// 开头");
  }
  const headers: Record<string, string> = { accept: "application/json" };
  const cleanKey = assertAsciiApiKey(config.key);
  if (cleanKey) headers.authorization = `Bearer ${cleanKey}`;

  let response: Response;
  try {
    response = await fetchImpl(`${base}/models`, {
      headers,
      signal: AbortSignal.timeout(10000),
    });
  } catch (err) {
    throw new ApiConfigError(`连不上 API（${base}）：${err instanceof Error ? err.message : String(err)}`);
  }
  if (!response.ok) {
    throw new ApiConfigError(
      response.status === 401 || response.status === 403
        ? `API 拒绝了当前 Key（HTTP ${response.status}），请检查 API Key。`
        : `读取模型目录失败（HTTP ${response.status}）`,
    );
  }
  const raw = await response.json().catch(() => null);
  return { models: parseApiModels(raw) };
}

export async function fetchApiImageModels(
  config: ApiConfig,
  deps: { fetchImpl?: FetchLike } = {},
): Promise<ApiModel[]> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const base = normalizeApiBaseUrl(config.baseUrl);
  if (!base) return [];
  const headers: Record<string, string> = { accept: "application/json" };
  const cleanKey = assertAsciiApiKey(config.key);
  if (cleanKey) headers.authorization = `Bearer ${cleanKey}`;
  try {
    const response = await fetchImpl(`${base}/models?kind=image`, {
      headers,
      signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) return [];
    return parseApiModels(await response.json().catch(() => null));
  } catch {
    return [];
  }
}
