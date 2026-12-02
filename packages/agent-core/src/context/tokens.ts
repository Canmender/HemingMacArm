/**
 * Token 估算（设计 §3.1）：零依赖、CJK 感知，为「预算」服务——宁可高估不可低估。
 * 口径：CJK 及其标点 1 token/字；ASCII 连续段每 4 字符 1 token（向上取整）；
 * 其余（西里尔、emoji 等）2 字符 1 token。每条消息另加 4 token 结构开销。
 *
 * 下沉说明（D.415）：这里只认**结构**，不认 web 的 `ChatMessage` 类。宿主传进来的行
 * 只要满足 `TokenRow` 即可（web 的 `ChatMessage` 是它的超集，直接传不用断言）。
 */

/** 估算用的最小行契约：正文、内容片、工具调用、工具回执标识。 */
export interface TokenRow {
  content?: unknown;
  contentParts?: ReadonlyArray<{ type: string; text?: string | null }> | null;
  tool_calls?: ReadonlyArray<{ function?: { name?: string | null; arguments?: string | null } | null }> | null;
  tool_call_id?: string | null;
  name?: string | null;
}

/** 单条消息的结构开销（role 字段、分隔符等），与内容一起计入预算。 */
export const ROW_TOKEN_OVERHEAD = 4;

/**
 * 是否按「一字一 token」计（CJK 及日韩文字、CJK 标点、全角符号）。
 * 覆盖：谚文字母/音节、CJK 部首与符号、假名与注音、CJK 扩展 A/基本区/兼容区、
 * 全角形式，以及扩展 B 及以上的补充平面（代理对，按码点判断）。
 */
function isWideCodePoint(cp: number): boolean {
  return (
    (cp >= 0x1100 && cp <= 0x115f) || // 谚文字母
    (cp >= 0x2e80 && cp <= 0x303f) || // CJK 部首/符号/标点（含「【】」等）
    (cp >= 0x3041 && cp <= 0x33ff) || // 假名、注音、CJK 兼容
    (cp >= 0x3400 && cp <= 0x4dbf) || // CJK 扩展 A
    (cp >= 0x4e00 && cp <= 0x9fff) || // CJK 基本区
    (cp >= 0xa000 && cp <= 0xa4cf) || // 彝文
    (cp >= 0xac00 && cp <= 0xd7a3) || // 谚文音节
    (cp >= 0xf900 && cp <= 0xfaff) || // CJK 兼容表意文字
    (cp >= 0xfe30 && cp <= 0xfe4f) || // CJK 兼容形式
    (cp >= 0xff00 && cp <= 0xff60) || // 全角形式
    (cp >= 0xffe0 && cp <= 0xffe6) || // 全角符号
    (cp >= 0x20000 && cp <= 0x3ffff) // CJK 扩展 B–F
  );
}

/**
 * 估算单段文本的 token 数（空串 0，非空至少 1）。
 *
 * 用 `charCodeAt` 下标循环（手动合并 UTF-16 代理对还原码点），把 flush 展开成内联表达式：
 * 这是压缩链、用量校准、工具折叠里调用最密的纯函数，语义与按码点迭代逐字节一致。
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  let tokens = 0;
  let ascii = 0;
  let other = 0;
  const len = text.length;
  for (let i = 0; i < len; i += 1) {
    let cp = text.charCodeAt(i);
    // 合并高低代理对为真实码点，对齐按码点迭代（补充平面 CJK 才能命中 isWide）。
    if (cp >= 0xd800 && cp <= 0xdbff && i + 1 < len) {
      const lo = text.charCodeAt(i + 1);
      if (lo >= 0xdc00 && lo <= 0xdfff) {
        cp = 0x10000 + ((cp - 0xd800) << 10) + (lo - 0xdc00);
        i += 1;
      }
    }
    if (isWideCodePoint(cp)) {
      tokens += Math.ceil(ascii / 4) + Math.ceil(other / 2) + 1;
      ascii = 0;
      other = 0;
    } else if (cp < 0x80) {
      ascii += 1;
    } else {
      other += 1;
    }
  }
  return tokens + Math.ceil(ascii / 4) + Math.ceil(other / 2);
}

/**
 * 一张图片按多少 token 计（估算口径，宁可高估）。
 *
 * 只看正文会让带图历史按 4 token 算，而供应商要花上千 token 读图：预算说「还能塞 5000」
 * 实际已超限，撞 400 之后收紧也收不回来——超的是图片，不是文字。1280×720 一档图约
 * 1.1k token，取 1500 留余量。
 */
export const IMAGE_TOKEN_COST = 1500;

/**
 * 一次工具调用的结构开销（id / type / 分隔符等）。
 * 调用本身要占字段，名字短的也有这条固定成本；单列出来，断言里就能写
 * 「这一条 = 结构 + 名字 + 参数」，不用猜。
 */
export const TOOL_CALL_OVERHEAD = 8;

/**
 * 单条消息的估算 token：正文 + 内容片（图片按固定成本、文本按字数）+ 工具调用参数 + 结构开销。
 *
 * 不计 `tool_calls` 会让 assistant 行上的 `arguments`（可以是几万字符）完全免费，
 * 带工具历史时的预算判断因此系统性偏低。
 */
export function estimateRowTokens(row: TokenRow): number {
  let sum = ROW_TOKEN_OVERHEAD;
  const parts = row?.contentParts;
  if (!Array.isArray(parts) || !parts.length) {
    sum += estimateTokens(String(row?.content ?? ""));
  } else {
    for (const part of parts) {
      if (!part) continue;
      sum += part.type === "image" ? IMAGE_TOKEN_COST : estimateTokens(String(part.text ?? ""));
    }
  }
  for (const call of row?.tool_calls ?? []) {
    if (!call?.function) continue;
    sum += TOOL_CALL_OVERHEAD;
    sum += estimateTokens(String(call.function.name ?? ""));
    sum += estimateTokens(String(call.function.arguments ?? ""));
  }
  if (row?.tool_call_id) sum += estimateTokens(String(row.tool_call_id));
  if (row?.name) sum += estimateTokens(String(row.name));
  return sum;
}

/** 整段历史的 token 估算：逐条内容 + 每条约 4 token 结构开销。 */
export function estimateRowsTokens(rows: readonly TokenRow[]): number {
  if (!Array.isArray(rows) || !rows.length) return 0;
  let sum = 0;
  for (const row of rows) {
    sum += estimateRowTokens(row);
  }
  return sum;
}
