/**
 * 2026年11月最新常用厂商 OpenAI 兼容 API 与 Coding / Token Plan 套餐接口预设，
 * 以及胶囊模型一/二级分组工具。
 */
import type { LlmProfile } from "../store/llm.js";

export type ProviderPresetKind = "official" | "token_plan";

export interface ApiProviderPreset {
  id: string;
  name: string;
  kind: ProviderPresetKind;
  baseUrl: string;
  defaultModels: string[];
  hint: string;
}

export const API_PROVIDER_PRESETS: readonly ApiProviderPreset[] = [
  {
    id: "openai",
    name: "OpenAI",
    kind: "official",
    baseUrl: "https://api.openai.com/v1",
    defaultModels: ["gpt-6.2-astra", "gpt-6.2-sol", "gpt-6.1-terra", "gpt-6-luna", "gpt-5.4-mini"],
    hint: "OpenAI 2026.11 官方接口",
  },
  {
    id: "deepseek",
    name: "DeepSeek",
    kind: "official",
    baseUrl: "https://api.deepseek.com/v1",
    defaultModels: ["deepseek-v4-pro", "deepseek-flash"],
    hint: "DeepSeek-V4 官方接口",
  },
  {
    id: "qwen",
    name: "通义千问 (百炼)",
    kind: "official",
    baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    defaultModels: ["qwen4-max", "qwen3.8-max", "qwen3.8-plus", "qwen3.8-flash"],
    hint: "阿里云百炼按量计费",
  },
  {
    id: "zhipu",
    name: "智谱清言 (GLM)",
    kind: "official",
    baseUrl: "https://open.bigmodel.cn/api/paas/v4",
    defaultModels: ["glm-5.4", "glm-5.3", "glm-5.3-flash", "GLM-5V-Turbo"],
    hint: "智谱开放平台",
  },
  {
    id: "moonshot",
    name: "Kimi (Moonshot)",
    kind: "official",
    baseUrl: "https://api.moonshot.cn/v1",
    defaultModels: ["kimi-k3.1-pro", "kimi-k3", "kimi-k2.7-code"],
    hint: "月之暗面 K3 官方接口",
  },
  {
    id: "doubao",
    name: "豆包 (火山方舟)",
    kind: "official",
    baseUrl: "https://ark.cn-beijing.volces.com/api/v3",
    defaultModels: ["doubao-seed-2-1-pro-260915", "doubao-seed-2-1-lite-260915", "doubao-seed-2-1-turbo-260628"],
    hint: "字节火山引擎 Seed 2.1",
  },
  {
    id: "gemini",
    name: "Google Gemini",
    kind: "official",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
    defaultModels: ["gemini-4-carbon", "gemini-4-neon", "gemini-4-argon", "gemini-4-hydrogen", "gemini-3.8-flash"],
    hint: "Gemini 4 OpenAI 兼容端点",
  },
  {
    id: "bailian-plan",
    name: "百炼 Coding Plan",
    kind: "token_plan",
    baseUrl: "https://coding.dashscope.aliyuncs.com/v1",
    defaultModels: ["qwen3.8-max", "qwen3.7-plus", "qwen3.6-plus", "glm-5.4"],
    hint: "阿里 Coding Plan（需 sk-sp- 专属 Key）",
  },
  {
    id: "volc-plan",
    name: "火山 Coding Plan",
    kind: "token_plan",
    baseUrl: "https://ark.cn-beijing.volces.com/api/coding/v3",
    defaultModels: ["ark-code-latest", "doubao-seed-2-1-pro-260915", "kimi-k3", "glm-5.4"],
    hint: "火山 Coding Plan（需 sk-sp- 专属 Key）",
  },
  {
    id: "zhipu-plan",
    name: "智谱 Coding Plan",
    kind: "token_plan",
    baseUrl: "https://open.bigmodel.cn/api/coding/paas/v4",
    defaultModels: ["glm-5.4", "glm-5.3", "glm-5.3-flash"],
    hint: "智谱 Coding Plan 专属通道",
  },
  {
    id: "siliconflow",
    name: "硅基流动",
    kind: "token_plan",
    baseUrl: "https://api.siliconflow.cn/v1",
    defaultModels: ["deepseek-ai/DeepSeek-V4", "Qwen/Qwen3.8-Max", "zai-org/GLM-5.4"],
    hint: "聚合 Token 池",
  },
  {
    id: "openrouter",
    name: "OpenRouter",
    kind: "token_plan",
    baseUrl: "https://openrouter.ai/api/v1",
    defaultModels: ["openai/gpt-6.2-sol", "anthropic/claude-sonnet-5-5", "google/gemini-4-neon", "deepseek/deepseek-v4-pro"],
    hint: "多模型统一 Token",
  },
];

export interface ModelVendorGroup {
  vendor: string;
  items: LlmProfile[];
}

function inferVendor(modelId: string): string {
  const id = modelId.toLowerCase();
  if (id.includes("/")) {
    const prefix = id.split("/")[0]!;
    if (prefix.includes("openai")) return "OpenAI";
    if (prefix.includes("anthropic")) return "Anthropic";
    if (prefix.includes("google")) return "Google Gemini";
    if (prefix.includes("deepseek")) return "DeepSeek";
    if (prefix.includes("qwen")) return "通义千问 (Qwen)";
    if (prefix.includes("zai") || prefix.includes("zhipu")) return "智谱 (GLM)";
  }
  if (id.startsWith("gpt-") || id.startsWith("o1") || id.startsWith("o3") || id.startsWith("o4")) return "OpenAI";
  if (id.startsWith("claude-")) return "Anthropic";
  if (id.startsWith("gemini-")) return "Google Gemini";
  if (id.startsWith("deepseek")) return "DeepSeek";
  if (id.startsWith("qwen") || id.startsWith("qwq")) return "通义千问 (Qwen)";
  if (id.startsWith("glm-") || id.startsWith("autoglm")) return "智谱 (GLM)";
  if (id.startsWith("kimi") || id.startsWith("moonshot")) return "Kimi (Moonshot)";
  if (id.startsWith("doubao") || id.startsWith("ark-code")) return "豆包 / 方舟";
  return "其它模型";
}

/** 按厂商分组（一级标题 = 厂商，二级条目 = 模型）。 */
export function groupProfilesByVendor(profiles: readonly LlmProfile[]): ModelVendorGroup[] {
  const map = new Map<string, LlmProfile[]>();
  for (const profile of profiles) {
    const vendor = inferVendor(profile.model || profile.id);
    const list = map.get(vendor) ?? [];
    list.push(profile);
    map.set(vendor, list);
  }
  return [...map.entries()].map(([vendor, items]) => ({ vendor, items }));
}
