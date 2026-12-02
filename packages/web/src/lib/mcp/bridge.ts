import type { HttpMcpClient } from "./httpClient.js";
import type { McpToolRef } from "./types.js";
import { failureResult, type ToolFailure } from "../toolError.js";
import { spillText } from "../spill/store.js";

/**
 * 把 MCP 工具桥接成模型能看懂的「函数调用」。
 *
 * 关键点：**工具名必须全局唯一且合法**（OpenAI 要求 `^[a-zA-Z0-9_-]{1,64}$`），
 * 所以用 `服务名__工具名` 做命名空间；模型返回的调用名再映射回 (serverId, toolName)。
 */
export const TOOL_NAME_SEP = "__";
export const TOOL_NAME_MAX = 64;

/** 把任意显示名压成合法片段（保留中文会破坏 OpenAI 校验，故非 ASCII 一律转成短哈希）。 */
export function slugPart(input: string): string {
  const ascii = input
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (ascii) return ascii.slice(0, 24);
  // 纯中文等：用稳定短哈希，保证同一名字每次都得到同一片段
  let h = 0;
  for (let i = 0; i < input.length; i++) h = (h * 31 + input.charCodeAt(i)) >>> 0;
  return `t${h.toString(36)}`;
}

export interface ToolCatalogEntry {
  /** 暴露给模型的名字（全局唯一）。 */
  openAiName: string;
  ref: McpToolRef;
}

export interface ToolCatalog {
  entries: ToolCatalogEntry[];
  byName: Map<string, ToolCatalogEntry>;
}

/** 构造工具目录（含重名去重：同名时追加 -2、-3）。 */
export function buildToolCatalog(refs: McpToolRef[]): ToolCatalog {
  const entries: ToolCatalogEntry[] = [];
  const byName = new Map<string, ToolCatalogEntry>();
  for (const ref of refs) {
    const base = `${slugPart(ref.serverName)}${TOOL_NAME_SEP}${slugPart(ref.tool.name)}`.slice(
      0,
      TOOL_NAME_MAX,
    );
    let name = base;
    let n = 2;
    while (byName.has(name)) {
      const suffix = `-${n++}`;
      name = base.slice(0, TOOL_NAME_MAX - suffix.length) + suffix;
    }
    const entry = { openAiName: name, ref };
    entries.push(entry);
    byName.set(name, entry);
  }
  return { entries, byName };
}

/**
 * 清洗 MCP 报上来的 inputSchema（MCP 审计 D5）。
 *
 * 以前原样透传：服务器少写 `type`、把 `required` 指向不存在的属性、
 * 或塞进一堆供应商不认的键，请求体就会被对方 400 掉——整轮对话直接失败，
 * 而我们这边看起来只是「模型不调工具」。
 *
 * 这里只做**能明确判定为非法**的最小修正，不猜语义：
 * 顶层强制成 object，`properties` 必须是对象，`required` 只保留真实存在的键。
 */
export function sanitizeSchema(schema: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = { type: "object", properties: {} };
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) return out;
  const src = schema as Record<string, unknown>;
  const props = src.properties;
  const properties: Record<string, unknown> = {};
  if (props && typeof props === "object" && !Array.isArray(props)) {
    for (const [key, value] of Object.entries(props as Record<string, unknown>)) {
      if (value && typeof value === "object" && !Array.isArray(value)) properties[key] = value;
    }
  }
  out.properties = properties;
  if (typeof src.description === "string" && src.description.trim()) {
    out.description = src.description;
  }
  const required = src.required;
  if (Array.isArray(required)) {
    const kept = required.filter(
      (key): key is string => typeof key === "string" && Object.hasOwn(properties, key),
    );
    if (kept.length) out.required = kept;
  }
  if (typeof src.additionalProperties === "boolean") {
    out.additionalProperties = src.additionalProperties;
  }
  return out;
}

/** OpenAI 兼容的 tools 数组（`tools` 字段直接塞进请求体）。 */
export function toOpenAiTools(catalog: ToolCatalog): unknown[] {
  return catalog.entries.map((e) => ({
    type: "function",
    function: {
      name: e.openAiName,
      description: e.ref.tool.description ?? `${e.ref.serverName} 提供的工具 ${e.ref.tool.name}`,
      parameters: sanitizeSchema(e.ref.tool.inputSchema),
    },
  }));
}

/** Anthropic 的 tools 数组（字段名是 input_schema）。 */
export function toAnthropicTools(catalog: ToolCatalog): unknown[] {
  return catalog.entries.map((e) => ({
    name: e.openAiName,
    description: e.ref.tool.description ?? `${e.ref.serverName} 提供的工具 ${e.ref.tool.name}`,
    input_schema: e.ref.tool.inputSchema ?? { type: "object", properties: {} },
  }));
}

/** 工具附带的结构化图片（截图等）。`data` 是 base64，不含 `data:` 前缀。 */
export interface ToolImage {
  mimeType: string;
  data: string;
}

/** 工具调用结果：`ok=false` 时 `text` 是给用户/模型看的失败原因。 */
export interface ToolExecutionResult {
  text: string;
  ok: boolean;
  /**
   * 结构化的图片块。
   *
   * ★ 以前图片在客户端里就被压成 `[图片 image/png]` 一行占位符——截图工具
   * （Windows-MCP 的 Screenshot / Snapshot）的结果等于没返回，模型只能猜坐标。
   * 现在文本里留说明，图片原文交给上层决定怎么投喂（见 agentStream 的图片回灌）。
   */
  images?: ToolImage[];
  /**
   * 本回合真的起了哪些后台作业（d.182）。
   *
   * 让编排层知道「还有活没干完」：后台作业不会被 await，模型这一轮可能先收口，
   * 界面上要能显示「作业还在跑 / 已跑完」。不记这个结构字段，界面就只能从文案里抠 jobId。
   */
  jobs?: string[];
  /**
   * 失败契约（P2-T9）：`ok=false` 时带机器可读的错误码与重试建议。
   *
   * 文本里同样的信息也在（契约行追加在末尾），这里是给上层统计/归因用的结构字段。
   * 可选：老的调用方只读 `text`/`ok` 不受影响。
   */
  error?: ToolFailure;
}

/** 单次工具结果最多带回几张图片：再多就会把上下文预算吃穿。 */
export const MAX_TOOL_IMAGES = 3;

/** 单张图片的 base64 长度上限（约 3MB 原图）；超出的丢掉并在文本里说明。 */
const MAX_IMAGE_CHARS = 4_000_000;

/** 从 MCP 的 content 数组里取出 image 块（其余块由 stringifyContent 负责）。 */
export function imagesFromContent(content: unknown[]): ToolImage[] {
  const out: ToolImage[] = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const b = block as { type?: string; data?: string; mimeType?: string };
    if (b.type !== "image" || typeof b.data !== "string" || !b.data) continue;
    if (b.data.length > MAX_IMAGE_CHARS) continue;
    out.push({ mimeType: b.mimeType || "image/png", data: b.data });
    if (out.length >= MAX_TOOL_IMAGES) break;
  }
  return out;
}

/**
 * 历史上单次工具结果的字符上限（d.350 起默认**不再截断**）。
 *
 * 用户实测「工具返回内容上限」会让一次读取/构建日志被砍掉中段，模型只能凭残文
 * 下结论，最后看起来像会话异常中断。现在完整结果原样回灌；保留这个常量只为
 * 兼容仍显式传 `maxChars` 的调用方与既有测试。
 */
export const MAX_TOOL_RESULT_CHARS = 8000;

/** 截断时头部的占比：头部通常是结构/表头，尾部通常是结论/报错，两头都要留。 */
const TRUNCATE_HEAD_RATIO = 2 / 3;

/**
 * 按字符上限截断工具结果（d.350 起**只作为显式调用的工具函数**保留）。
 *
 * 默认不截断：调用方不传 `maxChars` 时原样返回。需要截断的地方必须自己给出上限，
 * 这样「砍掉中段」是一个显式决定，而不是所有工具都默默被砍。
 */
export function truncateToolResult(
  text: string,
  maxChars?: number,
  /** 估算 token 时只要长度，不该再往溢出存储里塞一份（否则同一条结果被存两次）。 */
  options: { spill?: boolean } = {},
): string {
  const raw = String(text ?? "");
  if (maxChars === undefined || !Number.isFinite(maxChars) || maxChars <= 0) return raw;
  // 上限一律按码点计：raw.length 是 UTF-16 码元数，遇到 emoji/扩展汉字会翻倍，
  // 既会把 60 个 emoji 误判成 120 字符而截断，还会算出「省略 -40 字符」这种负数。
  // 但码点数不会多于码元数：长度已经不超上限时直接返回，避免为每条普通工具结果
  // 都建一个上万个元素的码点数组（工具结果是每轮热路径，长任务里调用几百次）。
  if (raw.length <= maxChars) return raw;
  // 只需要头 tail 个码点与总码点数，不必把整段结果折成数组（A126）：
  // 工具结果是每轮热路径，长 build/grep 结果可达数万字符，整段 [...raw] 是纯浪费。
  const head = Math.floor(maxChars * TRUNCATE_HEAD_RATIO);
  const tail = maxChars - head;
  let codePoints = 0;
  let headEnd = 0;
  for (let i = 0; i < raw.length; ) {
    const unit = raw.charCodeAt(i);
    const next = i + 1 < raw.length ? raw.charCodeAt(i + 1) : 0;
    const step = unit >= 0xd800 && unit <= 0xdbff && next >= 0xdc00 && next <= 0xdfff ? 2 : 1;
    codePoints += 1;
    if (codePoints <= head) headEnd = i + step;
    i += step;
  }
  if (codePoints <= maxChars) return raw;
  let tailStart = raw.length;
  for (let left = tail; left > 0 && tailStart > 0; left -= 1) {
    const unit = raw.charCodeAt(tailStart - 1);
    const before = tailStart >= 2 ? raw.charCodeAt(tailStart - 2) : 0;
    tailStart -=
      unit >= 0xdc00 && unit <= 0xdfff && before >= 0xd800 && before <= 0xdbff ? 2 : 1;
  }
  const dropped = codePoints - head - tail;
  // d.181：超限不再「丢掉中间那一段」，而是整份留在溢出存储里，只把头尾 + handle 交给模型。
  // 长任务的失败大多发生在中段（一次 build 几千行日志、一次 grep 命中几百条），
  // 丢掉中段等于让模型只能凭头尾猜；有了 handle，它可以用 tool_output_read 精确读回。
  const spilled = options.spill === false ? { id: "（未保存）" } : spillText(raw);
  // headEnd/tailStart 都落在码点边界：不会像 slice(0,N) 那样把 emoji 劈成落单代理。
  const headText = raw.slice(0, headEnd);
  const tailText = raw.slice(tailStart);
  return `${headText}\n\n…（工具结果过长：共 ${codePoints} 字符，中间省略 ${dropped} 字符；完整内容已保存为 ${
    spilled.id
  }，用 tool_output_read 按 offset/limit 分段读回，比重新调用一次工具更省）…\n\n${tailText}`;
}

/** 执行一次工具调用的可选控制项。 */
export interface ToolCallOptions {
  /**
   * 中断信号：用户按「中断」或整轮放弃时透传进来，让在途的工具调用尽快收手。
   *
   * 没有它的时候，用户已经点了中断，MCP 那边还在跑——结果没人收，副作用却已经发生。
   */
  signal?: AbortSignal;
}

/** 编辑距离（Levenshtein），只用来给「工具名记岔了」找近邻。 */
function editDistance(a: string, b: string): number {
  const rows = a.length + 1;
  const cols = b.length + 1;
  let prev = Array.from({ length: cols }, (_, j) => j);
  for (let i = 1; i < rows; i += 1) {
    const cur = new Array<number>(cols);
    cur[0] = i;
    for (let j = 1; j < cols; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
    }
    prev = cur;
  }
  return prev[cols - 1];
}

/**
 * 找出与 `name` 最像的若干个工具名（最多 3 个）。
 *
 * 同时比「整名」和「`__` 之后那半截」：模型有时只写工具那一半（`Screenshot`），
 * 有时把服务名写成 `windows-mcp`，两种都算「像」。相似度按编辑距离/长度归一，
 * 低于 0.5 的不提——凑数的近邻比没有更糟（会让模型以为名字就是这个）。
 */
export function nearestToolNames(name: string, names: string[], limit = 3): string[] {
  const target = name.trim().toLowerCase();
  if (!target) return [];
  const scored: { name: string; score: number }[] = [];
  for (const full of names) {
    const tool = full.includes("__") ? full.split("__").slice(1).join("__") : full;
    const candidates = [full.toLowerCase(), tool.toLowerCase()];
    let best = 0;
    for (const candidate of candidates) {
      if (!candidate) continue;
      const distance = editDistance(target, candidate);
      const score = 1 - distance / Math.max(target.length, candidate.length);
      if (score > best) best = score;
    }
    if (best >= 0.5) scored.push({ name: full, score: best });
  }
  // 同分时用码元定序（A116）：这份近邻列表会写进给模型的错误文案，
  // localeCompare 在不同 ICU/locale 下会换序，破坏同一输入的可复现性。
  scored.sort(
    (a, b) => b.score - a.score || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0),
  );
  return scored.slice(0, limit).map((item) => item.name);
}

export interface ToolExecutionDeps {
  /** 按服务 id 拿客户端（同一次对话里应复用，保持 MCP 会话）。 */
  clientFor: (serverId: string) => HttpMcpClient;
}

/**
 * 执行一次模型发起的工具调用。
 *
 * 永不抛出：失败信息作为工具结果回给模型（模型可据此换策略），这也符合
 * 「工具失败不应该让整轮对话崩掉」的常识。返回文本一律经 `truncateToolResult` 封顶。
 */
export async function executeToolCall(
  call: { name: string; arguments: string },
  catalog: ToolCatalog,
  deps: ToolExecutionDeps,
  opts?: ToolCallOptions,
): Promise<ToolExecutionResult> {
  const fail = (title: string, message: string, failure: ToolFailure): ToolExecutionResult => {
    const result = failureResult(title, message, failure);
    return { ...result, text: truncateToolResult(result.text) };
  };

  const entry = catalog.byName.get(call.name);
  if (!entry) {
    // 模型偶尔会把工具名记岔（少个前缀、大小写不同、把「服务 · 工具」当名字）。
    // 只回「未知工具 x」等于让它再猜一次；给出最近的名字，它下一轮就能改对。
    const names = [...catalog.byName.keys()];
    const near = nearestToolNames(call.name, names);
    const hint = near.length
      ? `；相近的有：${near.join("、")}`
      : names.length
        ? "；可用工具的名字请先用 tool_search 查一下"
        : "；当前没有任何可用的外部工具";
    return fail("工具调用失败", `未知工具 ${call.name}（共 ${names.length} 个可用工具${hint}）`, {
      error_code: "unknown-tool",
      ...(near.length
        ? { retry_with: `改用相近的工具名 ${near[0]} 再调用一次` }
        : names.length
          ? { retry_with: "先调用 tool_search 查工具名，再按返回的完整名字重试" }
          : { hint: "当前没有外部工具可用，别重试这个调用" }),
    });
  }

  let args: Record<string, unknown> = {};
  const raw = call.arguments?.trim();
  if (raw) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        args = parsed as Record<string, unknown>;
      } else {
        return fail("工具调用失败", "参数必须是 JSON 对象", {
          error_code: "invalid-arguments",
          retry_with: 'arguments 传 {"参数名": 值} 形式的 JSON 对象，不要传数组或字符串',
        });
      }
    } catch {
      return fail("工具调用失败", `参数不是合法 JSON（${raw.slice(0, 120)}）`, {
        error_code: "invalid-arguments",
        retry_with: "按该工具的 parameters 重写 arguments，必须是合法 JSON（双引号、无尾逗号）",
      });
    }
  }

  // 调用前就已被中断：不必再发请求（stdio 侧会把副作用留在子进程里）
  if (opts?.signal?.aborted) {
    return fail("工具调用失败", "本轮已中断，未执行", {
      error_code: "aborted",
      hint: "用户已中断本轮，不要重试同一调用",
    });
  }

  try {
    const client = deps.clientFor(entry.ref.serverId);
    const result = await client.callTool(entry.ref.tool.name, args, { signal: opts?.signal });
    if (result.isError) {
      // 保留既有开头「工具返回错误：」——上层与用户都按它识别工具侧失败。
      return {
        text: truncateToolResult(
          [
            `工具返回错误：${result.text || "（无详情）"}`,
            `可重试：按上面的错误信息修正参数后重新调用一次（同一错误连续两次就换方案）`,
          ].join("\n"),
        ),
        ok: false,
        error: { error_code: "mcp-error", retry_with: "按错误信息修正参数后重新调用一次" },
      };
    }
    const images = imagesFromContent(result.content ?? []);
    const note = images.length ? `\n（工具返回 ${images.length} 张图片，已在下面单独附上）` : "";
    return {
      text: truncateToolResult(result.text || "（工具没有返回文本内容）") + note,
      ok: true,
      ...(images.length ? { images } : {}),
    };
  } catch (err) {
    return fail("工具调用失败", err instanceof Error ? err.message : String(err), {
      error_code: "mcp-exception",
      retry_with: "同一个调用重试一次；再失败就改用其它工具或换做法",
      hint: "这是调用通道异常（网络/进程），不是参数写错",
    });
  }
}
