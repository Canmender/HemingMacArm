import { PlugIcon } from "./icons.js";

/**
 * 供应商/工具品牌标记（UPG-MODEL-BADGE-001）。
 *
 * 原先模型页把 Claude / ChatGPT / Gemini / DeepSeek / Trae / 通义 / 智谱 等**已知**厂商
 * 一律画成「纯色实心圆 + 一个白色大写首字母」（`--avatar-1..6` 哈希取色）。这是编辑部
 * 基准明确点名的偷懒形态：品牌辨识度全靠撞运气、每多一个厂商就多一颗高饱和色球，
 * 一页里五六颗彩球直接把「单一朱砂强调色 <3%」的预算吃光。
 *
 * 现在：
 * - 统一挂 `.ic-tile` 瓷片：圆角 `size * 0.28`、`1px` 发丝描边、墨色 7%/10% 淡底、
 *   字母用墨色（不再有高饱和底色），整页只剩朱砂一个强调色；
 * - 已知厂商显示**品牌缩写瓷片**（`Claude → Cl`、`ChatGPT → GPT`、`DeepSeek → DS`…）；
 * - 未知/自建中转显示 `1.5px` 描边的 `PlugIcon` 坐同规格瓷片——一眼区分「认得的品牌」
 *   与「自己接的线」。
 *
 * 诚实边界：基准要求的是**真实品牌 SVG**（simple-icons / gilbarbara-logos，本地打包）。
 * 本仓库没有任何图标资源包、也没有离线 SVG 素材，凭空接 CDN 会破坏离线可用性，
 * 所以本轮先做到「去掉彩色字母球 + 统一瓷片 + 品牌缩写」。等引入本地 logo 资源后，
 * 只需把 `monogramOf` 换成 `<img src={logo}>` 分支，外部 API 不用动。
 */

/** 已知厂商 → 品牌缩写（最多 3 个字符，瓷片内单行放得下）。 */
const BRAND_INITIALS: Record<string, string> = {
  anthropic: "Cl",
  claude: "Cl",
  "claude code": "Cl",
  openai: "GPT",
  chatgpt: "GPT",
  codex: "GPT",
  copilot: "GH",
  github: "GH",
  gemini: "Gm",
  google: "Gm",
  deepseek: "DS",
  qwen: "QW",
  "tongyi qianwen": "QW",
  通义: "QW",
  "通义千问": "QW",
  zhipu: "ZP",
  智谱: "ZP",
  trae: "Tr",
  workbuddy: "WB",
  qoder: "Qd",
  minimax: "MM",
  极狐: "MM",
  mimo: "Mi",
  zcode: "ZC",
  kimi: "KM",
  moonshot: "KM",
  mistral: "MS",
  groq: "GQ",
  ollama: "Ol",
  openrouter: "OR",
  azure: "Az",
  bedrock: "BR",
  vertex: "Vx",
  xai: "xAI",
  grok: "xAI",
};

function normalise(brand: string): string {
  return brand.trim().toLowerCase().replace(/[\s_-]+/g, " ");
}

const CJK = /[\u3400-\u9fff]/;

/**
 * 把用户/配置里五花八门的写法折到已知品牌上：
 * - 精确命中（`claude`、`chatgpt`）；
 * - 带后缀/前缀（`deepseek v3`、`openai gpt-4o`）；
 * - 中文厂商名（`通义千问` → `通义`，中文没有空格分隔，按前缀命中）。
 */
function matchBrand(key: string): string | undefined {
  if (!key) return undefined;
  const exact = BRAND_INITIALS[key];
  if (exact) return exact;
  for (const [known, initials] of Object.entries(BRAND_INITIALS)) {
    if (key.startsWith(`${known} `) || key.endsWith(` ${known}`)) return initials;
    if (CJK.test(known) && key.startsWith(known)) return initials;
  }
  return undefined;
}

/** 是否是我们认得的厂商（决定给品牌缩写还是 `PlugIcon`）。 */
export function isKnownBrand(brand: string): boolean {
  return matchBrand(normalise(brand)) !== undefined;
}

/** 瓷片里显示的字符：已知品牌走缩写，未知走名字首字（中文取 1 字）。 */
export function monogramOf(brand: string): string {
  const label = brand.trim();
  if (!label) return "?";
  const matched = matchBrand(normalise(label));
  if (matched) return matched;
  return label.slice(0, 2).toUpperCase();
}

export interface ProviderBrandMarkProps {
  /** 品牌/工具标识：供应商 id、产品名或 Agent 名。 */
  brand: string;
  /** 尺寸档：28 常规行、32 列表头、40 详情。 */
  size?: number;
  className?: string;
  title?: string;
}

export function ProviderBrandMark({
  brand,
  size = 28,
  className = "",
  title,
}: ProviderBrandMarkProps) {
  const label = brand.trim() || "?";
  const known = isKnownBrand(label);
  // 瓷片圆角按基准给的 28→8px / 40→11px（≈ size * 0.28）线性推导
  const radius = Math.round(size * 0.28);
  const fontSize = size >= 40 ? 14 : size >= 32 ? 13 : size >= 28 ? 12 : 11;

  return (
    <span
      aria-hidden="true"
      title={title ?? label}
      data-brand={known ? normalise(label).split(" ")[0] : undefined}
      className={`ic-tile shrink-0${className ? ` ${className}` : ""}`}
      style={{
        width: size,
        height: size,
        borderRadius: radius,
        fontSize,
      }}
    >
      {known ? (
        <span className="ic-tile__mono">{monogramOf(label)}</span>
      ) : (
        <PlugIcon width={Math.round(size * 0.5)} height={Math.round(size * 0.5)} />
      )}
    </span>
  );
}
