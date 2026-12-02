/**
 * 出站脱敏的核心形状与开关判定（G7 / SPEC §3.4.1：`security/llmMaskCore.ts`）。
 *
 * 下沉原因：CLI 也要用同一套脱敏判据，而 `lib/llmMask.ts` 依赖 `localStorage`
 * （对照表、本机钥匙、自定义词都在浏览器存储里）。这里只保留**纯逻辑**——
 * 形状表 + 端点公私网判定 + 是否脱敏，宿主各自负责存取。
 *
 * 规则来源：magpie（github.com/yetone/magpie，MIT）的 Privacy masking。
 *
 * 三条设计约束（原样保留，别改语义）：
 * 1. **只改出站副本**：本机历史、E2E 明文、界面文本一律不动。
 * 2. **不还原回复**：占位符可能跨 chunk 断开，还原等于把原文再送回网络一次。
 * 3. **不猜**：认不出的形状不动。宁可漏掉一个奇怪的 Token，也不要把用户正常说话打码。
 */

/** 命中的理由：凭据 / 证件号 / 用户自定义词。 */
export type MaskReason = "credential" | "idCard" | "word";

/** 内置形状表里的一条。`re` 必须带 `g`（或 `gi`）标志，调用方按序 replace。 */
export interface MaskShape {
  re: RegExp;
  reason: MaskReason;
}

/**
 * 内置形状：只认「几乎不可能是正常说话」的凭据长相。
 * 每条都要带 `\b` 边界，避免在长文本里吃掉半个词。
 */
export const MASK_SHAPES: MaskShape[] = [
  // Anthropic 的 Key：放在通用 sk- 之前，显式形状优先认领
  { re: /\bsk-ant-[A-Za-z0-9_-]{16,}\b/g, reason: "credential" },
  // OpenAI/DeepSeek 那一系的 Key（含 sk-proj- 变体）
  { re: /\bsk-[A-Za-z0-9_-]{16,}\b/g, reason: "credential" },
  // AWS Access Key ID：20 位大写字母/数字，固定 AKIA 开头
  { re: /\bAKIA[0-9A-Z]{16}\b/g, reason: "credential" },
  // PEM 私钥头（RSA / EC / OPENSSH / PKCS8 等）：整行头不猜正文
  { re: /-----BEGIN (?:[A-Z ]+PRIVATE KEY)-----/g, reason: "credential" },
  // GitHub 令牌
  { re: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, reason: "credential" },
  // 裸 JWT（三段式，第四段没有——多了就不是 JWT）
  { re: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\b/g, reason: "credential" },
  // Authorization 头的整段值（粘进对话里的 curl 常见）
  { re: /\bBearer\s+[A-Za-z0-9._~+/-]{20,}/gi, reason: "credential" },
  // 18 位身份证号（末位可为 X）
  { re: /\b\d{17}[\dXx]\b/g, reason: "idCard" },
];

/**
 * 出站端点是否为本机回环：本机 magpie 网关（`http://127.0.0.1:3425/v1`）不脱敏，
 * 公网服务商默认脱敏。未配置 / 非 URL 形状按本机默认网关处理（诚实回落）。
 */
export function isLoopbackEndpoint(baseUrl?: string): boolean {
  if (!baseUrl || !baseUrl.trim()) return true;
  try {
    const host = new URL(baseUrl).hostname.replace(/^\[|\]$/g, "").toLowerCase();
    return host === "localhost" || host === "127.0.0.1" || host === "::1" || host.endsWith(".localhost");
  } catch {
    return true;
  }
}

/** 是否对出站副本脱敏：显式开关优先，未设置时按端点公私网判定。 */
export function shouldMaskOutbound(profile: { baseUrl?: string; mask?: boolean }): boolean {
  if (profile.mask === false) return false;
  if (profile.mask === true) return true;
  return !isLoopbackEndpoint(profile.baseUrl);
}
