/**
 * REQ-023 本地混合检索（pure / 零网络 / 零模型下载）
 *
 * 设计取舍：
 * - 词法层完全沿用 `search.ts` / `wiki/query.ts` 的分词与 CJK bigram 口径；本文件只做
 *   段落级向量召回与 RRF 融合，不改动零延迟词法搜索的行为或签名。
 * - Embedding = 确定性哈希 bag-of-ngrams：FNV-1a → 256 维有符号哈希桶 → sublinear tf
 *   → L2 归一化。同一段文本在任何机器上得到完全相同的向量；没有 npm 依赖、没有模型、
 *   没有网络。为让「换个说法问」也能召回，内置一张极小的同义归一化表（本地常量，
 *   不是语义模型），文档与查询两侧同时应用。
 * - 融合使用标准 RRF：score = Σ w_i / (k + rank_i)，k=60；词法权重 1.0，向量权重 1.2
 *   （词法保精确匹配，向量略加权以兜住改写问法）。结果同时带 rel + line/page + heading。
 */

import { matchTerm, tokenizeQuery } from "../wiki/query.js";

/* ───────────────────────────── 常量 ───────────────────────────── */

/** 哈希向量维度（固定，写进持久化 blob 的版本约束里）。 */
export const EMBED_DIMS = 256;
/** RRF 平滑常数（标准取值）。 */
export const RRF_K = 60;
/** 词法排名权重。 */
export const LEXICAL_WEIGHT = 1;
/** 向量排名权重（略高：改写问法靠它召回）。 */
export const VECTOR_WEIGHT = 1.2;
/** 默认段落最大字符数。 */
export const DEFAULT_CHUNK_CHARS = 1200;
/** 长段落切窗重叠字符数。 */
export const DEFAULT_CHUNK_OVERLAP = 180;
/** 本地向量索引的 localStorage key（小 JSON blob，失败时静默降级为内存）。 */
export const VECTOR_INDEX_STORAGE_KEY = "heming:vault:vector-index:v1";
/** 持久化格式版本：字段或维度变化时递增，旧 blob 直接丢弃重建。 */
export const VECTOR_INDEX_VERSION = 1;

/**
 * 极小同义归一化表：每组第一个词是规范词。只覆盖高频问法改写，不假装是语义模型。
 * 文档与查询两侧都会把组内词映射到规范词（额外投一票，不替换原词）。
 */
const SYNONYM_GROUPS: ReadonlyArray<readonly string[]> = [
  ["退款", "退货", "退钱", "退回", "refund", "return"],
  ["预算", "成本", "花费", "费用", "budget", "cost"],
  ["会议", "开会", "例会", "meeting"],
  ["客户", "顾客", "用户", "customer", "client"],
  ["笔记", "文档", "记录", "note", "doc"],
  ["搜索", "检索", "查找", "search", "find"],
  ["错误", "报错", "异常", "error", "bug"],
  ["安装", "部署", "setup", "install"],
];
const SYNONYM_MAP = new Map<string, string>();
for (const group of SYNONYM_GROUPS) {
  for (const word of group) SYNONYM_MAP.set(word.toLowerCase(), group[0].toLowerCase());
}

/* ───────────────────────────── 类型 ───────────────────────────── */

/** 一段可检索文本，附带回指原文的位置（文件相对路径 + 行号 / 页码）。 */
export interface TextChunk {
  /** 稳定 id：`${rel}#L${line}` 或 `${rel}#P${page}L${line}`。 */
  id: string;
  /** 知识库内相对路径（或文档名）。 */
  rel: string;
  /** 段落原文。 */
  text: string;
  /** 1-based 起始行号。 */
  line?: number;
  /** 1-based 页码（PDF / 带 \f 分页的文档）。 */
  page?: number;
  /** 所属标题（最近一个 # 标题）。 */
  heading?: string;
}

/** 融合后的命中项：词法与向量双榜的排名/分数都保留，便于调试与展示。 */
export interface HybridHit {
  id: string;
  rel: string;
  line?: number;
  page?: number;
  heading?: string;
  snippet: string;
  score: number;
  lexicalScore: number;
  vectorScore: number;
  lexicalRank: number;
  vectorRank: number;
  matched: string[];
}

/** 单个榜的条目。 */
export interface RankItem {
  chunk: TextChunk;
  score: number;
}

/** 可序列化/可持久化的向量索引。 */
export interface VectorIndexData {
  version: number;
  dims: number;
  chunks: TextChunk[];
  vectors: number[][];
}

export interface ChunkOptions {
  maxChars?: number;
  overlap?: number;
  /** 页码起始值；传入后所有 chunk 都带该 page。 */
  page?: number;
}

export interface HybridOptions {
  index?: VectorIndexData;
  limit?: number;
  rrfK?: number;
  lexicalWeight?: number;
  vectorWeight?: number;
}

/* ───────────────────────────── 文本工具 ───────────────────────────── */

/** 判断 index 是否落在代理对中间（切窗不能把 emoji 劈成两半）。 */
function isHalfSurrogate(text: string, index: number): boolean {
  const code = text.charCodeAt(index);
  if (code >= 0xd800 && code <= 0xdbff) {
    const next = text.charCodeAt(index + 1);
    return !(next >= 0xdc00 && next <= 0xdfff);
  }
  if (code >= 0xdc00 && code <= 0xdfff) {
    const prev = text.charCodeAt(index - 1);
    return !(prev >= 0xd800 && prev <= 0xdbff);
  }
  return false;
}

/** 起点落在代理对中间（低代理项，或落单代理项）时不合法。 */
function invalidStart(text: string, index: number): boolean {
  if (index <= 0 || index >= text.length) return false;
  const code = text.charCodeAt(index);
  const prev = text.charCodeAt(index - 1);
  if (code >= 0xdc00 && code <= 0xdfff && prev >= 0xd800 && prev <= 0xdbff) return true;
  return isHalfSurrogate(text, index);
}

/** 终点落在代理对中间（高代理项被留在片尾，或落单代理项）时不合法。 */
function invalidEnd(text: string, index: number): boolean {
  if (index <= 0 || index >= text.length) return false;
  const code = text.charCodeAt(index - 1);
  const next = text.charCodeAt(index);
  if (code >= 0xd800 && code <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) return true;
  return isHalfSurrogate(text, index - 1);
}

/** 安全切片：两端都不切碎 emoji 代理对。 */
export function safeChunkSlice(text: string, start: number, end: number): string {
  let from = Math.max(0, Math.min(start, text.length));
  let to = Math.max(from, Math.min(end, text.length));
  while (from < to && invalidStart(text, from)) from += 1;
  while (to > from && invalidEnd(text, to)) to -= 1;
  return text.slice(from, to);
}

/** 把过长文本切成带重叠的窗口（永不切碎 emoji 代理对）。 */
function splitLongText(text: string, maxChars: number, overlap: number): string[] {
  if (text.length <= maxChars) return [text];
  const step = Math.max(1, maxChars - Math.max(0, overlap));
  const out: string[] = [];
  let start = 0;
  while (start < text.length) {
    const piece = safeChunkSlice(text, start, start + maxChars);
    if (piece.length === 0) break;
    out.push(piece);
    if (start + maxChars >= text.length) break;
    start += step;
    // 重叠起点不能落在代理对中间
    while (start < text.length && invalidStart(text, start)) start += 1;
  }
  return out;
}

/**
 * 通用段落/标题切块：按空行分段，跟随最近的 `#{1,6}` 标题，长段落二次切窗。
 * 行号始终指向该段落在原文中的起始行（1-based）。
 */
export function chunkText(
  rel: string,
  body: string,
  options: ChunkOptions = {},
): TextChunk[] {
  const maxChars = Math.max(120, options.maxChars ?? DEFAULT_CHUNK_CHARS);
  const overlap = Math.max(0, Math.min(options.overlap ?? DEFAULT_CHUNK_OVERLAP, maxChars - 1));
  const chunks: TextChunk[] = [];
  const lines = body.split(/\r?\n/);
  let heading = "";
  let paragraph: string[] = [];
  let paragraphLine = 1;

  const flush = () => {
    if (paragraph.length === 0) return;
    const text = paragraph.join("\n").trim();
    paragraph = [];
    if (!text) return;
    splitLongText(text, maxChars, overlap).forEach((piece, index) => {
      const suffix = `${rel}#L${paragraphLine}`;
      const id = piece.length === text.length ? suffix : `${suffix}-${index}`;
      chunks.push({
        id,
        rel,
        text: piece,
        line: paragraphLine,
        ...(heading ? { heading } : {}),
        ...(options.page !== undefined ? { page: options.page } : {}),
      });
    });
  };

  lines.forEach((rawLine, index) => {
    const lineNo = index + 1;
    const trimmed = rawLine.trim();
    const headingMatch = /^(#{1,6})\s+(.+)$/.exec(trimmed);
    if (headingMatch) {
      flush();
      heading = headingMatch[2].trim();
      return;
    }
    if (!trimmed) {
      flush();
      return;
    }
    if (paragraph.length === 0) paragraphLine = lineNo;
    paragraph.push(rawLine);
    if (paragraph.join("\n").length >= maxChars * 2) flush();
  });
  flush();
  return chunks;
}

/** 知识库笔记切块（入口语义化，供 bridge 与测试直接调用）。 */
export function chunkNote(rel: string, body: string, options: ChunkOptions = {}): TextChunk[] {
  return chunkText(rel, body, options);
}

/* ───────────────────────────── Embedding ───────────────────────────── */

/** FNV-1a 32bit，逐 code point 处理，跨引擎稳定。 */
function hashToken(token: string): number {
  let hash = 2166136261 >>> 0;
  for (const character of token) {
    hash ^= character.codePointAt(0) ?? 0;
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return hash >>> 0;
}

/**
 * 与 wiki/query.ts 同口径的分词：拉丁整词 + CJK 单字/相邻 bigram；
 * 同义词额外投一票到规范词。返回 token→权重 的 Map。
 */
function tokenWeights(text: string): Map<string, number> {
  const weights = new Map<string, number>();
  const add = (token: string, weight: number) => {
    if (!token) return;
    weights.set(token, (weights.get(token) ?? 0) + weight);
  };
  const canonical = (token: string) => {
    const group = SYNONYM_MAP.get(token.toLowerCase());
    if (group && group !== token.toLowerCase()) add(group, 1.5);
  };
  const lower = text.toLowerCase();
  for (const match of lower.matchAll(/[a-z0-9]+/g)) {
    add(match[0], 1);
    canonical(match[0]);
  }
  for (const match of lower.matchAll(/[\u3400-\u9fff\uf900-\ufaff]+/g)) {
    const run = match[0];
    for (let index = 0; index < run.length; index += 1) {
      const unit = run[index];
      add(unit, 0.5);
      canonical(unit);
      if (index + 1 < run.length) {
        const bigram = run.slice(index, index + 2);
        add(bigram, 1);
        canonical(bigram);
      }
    }
  }
  return weights;
}

/** 本地确定性 embedding：256 维有符号哈希袋，sublinear tf + L2 归一化。 */
export function embedText(text: string): number[] {
  const vector = new Array<number>(EMBED_DIMS).fill(0);
  for (const [token, weight] of tokenWeights(text)) {
    const hash = hashToken(token);
    const dimension = hash % EMBED_DIMS;
    const sign = (hash & 0x8000) !== 0 ? -1 : 1;
    vector[dimension] += sign * weight * (1 + Math.log(weight));
  }
  let norm = 0;
  for (const value of vector) norm += value * value;
  if (norm > 0) {
    const root = Math.sqrt(norm);
    for (let index = 0; index < vector.length; index += 1) vector[index] /= root;
  }
  return vector;
}

/** 余弦相似度（两个向量都已归一化，直接点积）。 */
export function cosineSimilarity(a: readonly number[], b: readonly number[]): number {
  const size = Math.min(a.length, b.length);
  let dot = 0;
  for (let index = 0; index < size; index += 1) dot += a[index] * b[index];
  return dot;
}

/* ───────────────────────────── 索引 / 检索 ───────────────────────────── */

/** 为一批段落建立内存向量索引（每次调用都是纯函数，不改入参）。 */
export function buildVectorIndex(chunks: readonly TextChunk[]): VectorIndexData {
  return {
    version: VECTOR_INDEX_VERSION,
    dims: EMBED_DIMS,
    chunks: chunks.map((chunk) => ({ ...chunk })),
    vectors: chunks.map((chunk) => embedText(`${chunk.heading ?? ""}\n${chunk.text}`)),
  };
}

/** 向量召回：按余弦降序返回前 topK 段。 */
export function vectorSearch(
  index: VectorIndexData,
  query: string,
  topK = 8,
): RankItem[] {
  if (!index || index.version !== VECTOR_INDEX_VERSION || index.dims !== EMBED_DIMS) return [];
  const queryVector = embedText(query);
  const scored: RankItem[] = [];
  index.chunks.forEach((chunk, position) => {
    const vector = index.vectors[position];
    if (!vector || vector.length !== EMBED_DIMS) return;
    const score = cosineSimilarity(vector, queryVector);
    if (score > 0) scored.push({ chunk, score });
  });
  scored.sort((a, b) => b.score - a.score || (a.chunk.id < b.chunk.id ? -1 : 1));
  return scored.slice(0, Math.max(0, topK));
}

/** 轻量词法打分：与 wiki/query.ts 的 matchTerm 同口径，标题命中额外加权。 */
export function lexicalSearch(chunks: readonly TextChunk[], query: string, topK = 20): RankItem[] {
  const terms = tokenizeQuery(query);
  if (terms.length === 0) return [];
  const scored: RankItem[] = [];
  for (const chunk of chunks) {
    const body = chunk.text;
    const title = chunk.heading ?? "";
    let score = 0;
    for (const term of terms) {
      score += matchTerm(term, body);
      if (title) score += matchTerm(term, title) * 0.5;
    }
    if (score > 0) scored.push({ chunk, score });
  }
  scored.sort((a, b) => b.score - a.score || (a.chunk.id < b.chunk.id ? -1 : 1));
  return scored.slice(0, Math.max(0, topK));
}

/** 给命中项做展示用摘要，命中词优先（长度上限与 emoji 安全）。 */
function chunkSnippet(chunk: TextChunk, query: string, maxChars = 180): string {
  const normalized = chunk.text.replace(/\s+/g, " ").trim();
  const firstTerm = tokenizeQuery(query)[0]?.text ?? "";
  const at = firstTerm ? normalized.toLowerCase().indexOf(firstTerm.toLowerCase()) : -1;
  const start = at > 40 ? at - 20 : 0;
  const snippet = safeChunkSlice(normalized, start, start + maxChars);
  return `${snippet.length < normalized.length ? "…" : ""}${snippet}${start > 0 ? "…" : ""}`;
}

/**
 * Reciprocal Rank Fusion：两榜各按名次贡献 w/(k+rank)，同名段落分数相加。
 * rank 从 1 开始；未上榜的一票记 0，分数/名次写到命中项里便于展示。
 */
export function rrfFuse(
  lexical: readonly RankItem[],
  vector: readonly RankItem[],
  options: { k?: number; lexicalWeight?: number; vectorWeight?: number } = {},
): HybridHit[] {
  const k = options.k ?? RRF_K;
  const lexicalWeight = options.lexicalWeight ?? LEXICAL_WEIGHT;
  const vectorWeight = options.vectorWeight ?? VECTOR_WEIGHT;
  const byId = new Map<string, { chunk: TextChunk; score: number; lr: number; vr: number; ls: number; vs: number }>();

  const collect = (list: readonly RankItem[], weight: number, isVector: boolean) => {
    list.forEach((item, index) => {
      const rank = index + 1;
      let row = byId.get(item.chunk.id);
      if (!row) {
        row = { chunk: item.chunk, score: 0, lr: 0, vr: 0, ls: 0, vs: 0 };
        byId.set(item.chunk.id, row);
      }
      row.score += weight / (k + rank);
      if (isVector) {
        row.vs = item.score;
        if (!row.vr) row.vr = rank;
      } else {
        row.ls = item.score;
        if (!row.lr) row.lr = rank;
      }
    });
  };
  collect(lexical, lexicalWeight, false);
  collect(vector, vectorWeight, true);

  const rows = [...byId.values()].sort(
    (a, b) => b.score - a.score || (a.chunk.id < b.chunk.id ? -1 : 1),
  );
  return rows.map((row) => ({
    id: row.chunk.id,
    rel: row.chunk.rel,
    ...(row.chunk.line !== undefined ? { line: row.chunk.line } : {}),
    ...(row.chunk.page !== undefined ? { page: row.chunk.page } : {}),
    ...(row.chunk.heading ? { heading: row.chunk.heading } : {}),
    snippet: row.chunk.text,
    score: row.score,
    lexicalScore: row.ls,
    vectorScore: row.vs,
    lexicalRank: row.lr,
    vectorRank: row.vr,
    matched: [],
  }));
}

/** 一站式混合检索：词法榜 + 本地向量榜 → RRF。 */
export function hybridSearch(
  chunks: readonly TextChunk[],
  query: string,
  options: HybridOptions = {},
): HybridHit[] {
  const trimmed = query.trim();
  if (!trimmed || chunks.length === 0) return [];
  const lexical = lexicalSearch(chunks, trimmed, Math.max(20, (options.limit ?? 8) * 3));
  const index = options.index ?? buildVectorIndex(chunks);
  const vector = vectorSearch(index, trimmed, Math.max(20, (options.limit ?? 8) * 3));
  const hits = rrfFuse(lexical, vector, {
    k: options.rrfK,
    lexicalWeight: options.lexicalWeight,
    vectorWeight: options.vectorWeight,
  });
  const terms = tokenizeQuery(trimmed).map((term) => term.text);
  return hits.slice(0, Math.max(0, options.limit ?? 8)).map((hit) => ({
    ...hit,
    snippet: chunkSnippet(chunks.find((chunk) => chunk.id === hit.id) ?? { id: hit.id, rel: hit.rel, text: hit.snippet }, trimmed),
    matched: terms.filter((term) =>
      `${hit.heading ?? ""} ${hit.snippet}`.toLowerCase().includes(term.toLowerCase()),
    ),
  }));
}

/* ───────────────────────────── 小 JSON blob 持久化 ───────────────────────────── */

/** 浮点裁剪到 4 位小数：blob 明显变小，检索精度足够。 */
function round4(value: number): number {
  return Math.round(value * 10000) / 10000;
}

export function serializeVectorIndex(index: VectorIndexData): string {
  return JSON.stringify({
    version: VECTOR_INDEX_VERSION,
    dims: EMBED_DIMS,
    chunks: index.chunks,
    vectors: index.vectors.map((vector) => vector.map(round4)),
  });
}

/** 读取 blob；版本/维度/长度不符一律返回 null（调用方重建即可）。 */
export function deserializeVectorIndex(raw: string | null | undefined): VectorIndexData | null {
  if (typeof raw !== "string" || raw.length === 0) return null;
  try {
    const data = JSON.parse(raw) as Partial<VectorIndexData>;
    if (data.version !== VECTOR_INDEX_VERSION || data.dims !== EMBED_DIMS) return null;
    if (!Array.isArray(data.chunks) || !Array.isArray(data.vectors)) return null;
    if (data.chunks.length !== data.vectors.length) return null;
    for (const vector of data.vectors) {
      if (!Array.isArray(vector) || vector.length !== EMBED_DIMS) return null;
    }
    return data as VectorIndexData;
  } catch {
    return null;
  }
}

function storage(): Storage | null {
  try {
    if (typeof localStorage === "undefined") return null;
    return localStorage;
  } catch {
    return null;
  }
}

/** 落盘失败（隐私模式/配额）不算错误：内存索引仍然可用。 */
export function saveVectorIndex(index: VectorIndexData): boolean {
  const store = storage();
  if (!store) return false;
  try {
    store.setItem(VECTOR_INDEX_STORAGE_KEY, serializeVectorIndex(index));
    return true;
  } catch {
    return false;
  }
}

export function loadVectorIndex(): VectorIndexData | null {
  const store = storage();
  if (!store) return null;
  try {
    return deserializeVectorIndex(store.getItem(VECTOR_INDEX_STORAGE_KEY));
  } catch {
    return null;
  }
}
