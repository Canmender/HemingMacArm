/**
 * 本轮「引用工作区文件」的读取与注入（d.175）。
 *
 * ## 为什么
 *
 * 到 d.174，模型已经能自己 `file_read`，但用户想「就针对这几个文件回答」时，只能靠描述
 * 文件名让模型去猜路径——猜错一次就是一轮工具调用，猜对也要多花一轮。Claude Code / opencode
 * 都有 `@文件` 的做法：用户点选或打出来，内容随这一轮一起给模型。
 *
 * ## 口径
 *
 * - **引用是「这一轮的输入」，不是「授权」**：能读的文件仍然必须是根内可读的；引用一个
 *   根外路径会被丢掉并如实写进「读不到」清单，绝不越权去读。
 * - **有上限**：单文件 6000 字、合计 12000 字、最多 3 个。超了截断并明说「只给了前 N 字，
 *   其余用 file_read 读」——静默截断会让模型以为已经看全。
 * - **读不到要说出来**：文件被删、是二进制、太大，都要在段落里留一行「这几个没读到，
 *   别假装看过；需要就用 file_read 再取一次」。沉默会让模型凭文件名编内容。
 * - **失败不阻断**：桥不在（浏览器端）、一个都读不到 → 段落为空，这一轮照常发。
 */

import type { FileFsBridge } from "./bridge.js";
import { compareKey, isInsideRoot, relFromRoot, toPosixPath } from "./paths.js";
import type { FileRoot } from "./paths.js";

/** 一轮最多引用几个文件。 */
export const MAX_FILE_REFS = 3;

/** 单个引用文件的字数上限。 */
export const MAX_FILE_REF_CHARS = 6000;

/** 一轮引用内容的总字数上限。 */
export const MAX_FILE_REFS_TOTAL_CHARS = 12000;

/** 段落标题。 */
export const FILE_REFS_HEADING = "## 本轮引用的文件";

/**
 * REQ-021：知识库笔记的引用前缀。
 *
 * `@[vault:notes/foo.md]` 与 `@[/abs/path.ts]` 共用同一条注入通道和同一个
 * 3 / 6000 / 12000 的预算——笔记不是另一套体系，只是「这一轮指定的另一类文本」。
 */
export const VAULT_REF_PREFIX = "vault:";

export type FileRefKind = "file" | "note";

/** @ 弹层的一条候选（纯数据，渲染与键盘选择都在 UI 层）。 */
export interface FileRefCandidate {
  /** 插入 badge 的值：文件绝对路径或 `vault:<rel>`。 */
  value: string;
  kind: FileRefKind;
  /** 主标题（文件名 / 笔记标题）。 */
  label: string;
  /** 副标题（相对目录 / 来源提示）。 */
  hint: string;
}

/** 输入框里检测到的 `@...` 片段。 */
export interface AtQuery {
  /** `@` 在文本中的下标。 */
  start: number;
  /** `@` 之后、光标之前的查询串（不含 `@`）。 */
  query: string;
}

/** 笔记正文来源：由调用方（知识库 store）提供，fileRefs 不认识 vault 的实现。 */
export interface NoteRefSource {
  /** 按相对路径读正文；返回 null 表示读不到（会进「没读到」清单）。 */
  read: (rel: string) => string | null;
}

export interface FileRefEntry {
  /** 展示用的相对路径（正斜杠）。 */
  rel: string;
  /** 绝对路径（正斜杠），`file_read` 认这个形状；笔记为 `vault:<rel>`。 */
  path: string;
  text: string;
  truncated: boolean;
  /** REQ-021：文件 / 知识库笔记。缺省按文件处理（兼容旧调用方）。 */
  kind?: FileRefKind;
}

/** 判断一条引用值是否指向知识库笔记。 */
export function isVaultRef(value: string): boolean {
  return value.startsWith(VAULT_REF_PREFIX);
}

/** 从 `vault:rel` 取出 rel；非笔记引用返回 null。 */
export function vaultRelFromToken(value: string): string | null {
  return isVaultRef(value) ? value.slice(VAULT_REF_PREFIX.length) : null;
}

/** 组装一条笔记引用值。 */
export function vaultToken(rel: string): string {
  return `${VAULT_REF_PREFIX}${rel}`;
}

/**
 * 在光标处找 `@` 查询片段。
 *
 * 只在 `@` 前面是行首/空白/常见左括号时触发，`@` 后面不允许空白或 `]`——
 * 这样 `@[path]` badge 内部、URI 里的 `@`、普通邮箱都不会误弹。
 */
export function findAtQuery(text: string, caret: number): AtQuery | null {
  const end = Math.max(0, Math.min(caret, text.length));
  let i = end - 1;
  while (i >= 0 && !/\s/.test(text[i])) {
    if (text[i] === "]") return null; // 已经在 badge 里了
    i--;
  }
  const start = i + 1;
  if (start >= end || text[start] !== "@") return null;
  if (start > 0 && !/[\s（(，,]/.test(text[start - 1])) return null;
  const query = text.slice(start + 1, end);
  // `[` 是 badge 的左边界：光标停在 `@[path]` 中间时不能把 badge 当成查询重新开始。
  if (query.length > 80 || /[\s\]]/.test(query) || query.startsWith("[")) return null;
  return { start, query };
}

/** 把选中的候选写成 `@[value] ` 并给出新光标位置。 */
export function insertFileRefToken(
  text: string,
  at: AtQuery,
  value: string,
): { text: string; caret: number } {
  const token = `@[${value}] `;
  const after = at.start + at.query.length + 1; // @ 本身也算一个字符
  return { text: text.slice(0, at.start) + token + text.slice(after), caret: at.start + token.length };
}

/**
 * 轻量模糊匹配：精确 > 前缀 > 子串 > 路径包含 > 子序列，稳定排序后取前 limit 条。
 * 不引入依赖；候选由调用方给（文件来自 glob，笔记来自 vault index）。
 */
export function matchFileRefCandidates(
  candidates: readonly FileRefCandidate[],
  query: string,
  limit = 8,
): FileRefCandidate[] {
  const q = query.trim().toLowerCase();
  const scored: { item: FileRefCandidate; score: number; order: number }[] = [];
  candidates.forEach((item, order) => {
    const label = item.label.toLowerCase();
    const value = item.value.toLowerCase();
    let score = -1;
    if (!q) score = 0;
    else if (label === q || value === q) score = 0;
    else if (label.startsWith(q)) score = 1;
    else if (label.includes(q)) score = 2;
    else if (value.includes(q)) score = 3;
    else {
      // 子序列：a-b-c 能匹配 "alphabet-card"
      let cursor = 0;
      for (const ch of label) {
        if (ch === q[cursor]) cursor += 1;
        if (cursor === q.length) break;
      }
      if (cursor === q.length) score = 4;
    }
    if (score >= 0) scored.push({ item, score, order });
  });
  scored.sort((a, b) => a.score - b.score || a.order - b.order);
  return scored.slice(0, Math.max(0, limit)).map((s) => s.item);
}

export interface CollectedFileRefs {
  files: FileRefEntry[];
  /** 读不到的文件（展示用相对路径或原样路径）。 */
  missing: string[];
  /** 拼好的注入段；一个都没读到时为空串。 */
  section: string;
}

const EMPTY: CollectedFileRefs = { files: [], missing: [], section: "" };

/**
 * 引用这一轮「没进来的部分」（d.222）。
 *
 * `collectFileRefs` 早就把读到 / 没读到分开算了，但只有 `section` 进了提示词——
 * 用户完全不知道「我明明勾了那个文件，它怎么像没看见」。引用不等于授权，读不到不是错误，
 * 但**必须说出来**：文件被删了、移走了、是二进制、或者总量超了，模型这一轮就是没看到。
 */
export interface FileRefIssues {
  /** 没读到的（相对路径；根外的会是原样路径）。 */
  missing: readonly string[];
  /** 读到了但只给了前 N 字（超单文件上限）。 */
  truncated: readonly string[];
}

/** 只有真有问题时才返回对象；一切正常返回 null（调用方据此不渲染、不提示）。 */
export function fileRefIssues(collected: CollectedFileRefs): FileRefIssues | null {
  const truncated = collected.files.filter((file) => file.truncated).map((file) => file.rel);
  if (collected.missing.length === 0 && truncated.length === 0) return null;
  return { missing: [...collected.missing], truncated };
}

/** 名字列表压到 3 个，其余用「等 N 个」收口——提示行不该被长名单撑爆。 */
function nameList(names: readonly string[]): string {
  const shown = names.slice(0, 3).map((name) => `「${name}」`).join("、");
  return names.length > 3 ? `${shown} 等 ${names.length} 个` : shown;
}

/**
 * 给用户看的一句话（d.222）：说清「没看到什么」以及**这会影响什么**。
 *
 * 不写「引用失败」：引用本身没失败，是内容没进来；也不假装模型「读到了」。
 */
export function describeFileRefIssues(issues: FileRefIssues): string {
  const parts: string[] = [];
  if (issues.missing.length > 0) {
    parts.push(`${nameList(issues.missing)}没读进来（可能被删、移走、不是文本，或超出这一轮的字数上限）`);
  }
  if (issues.truncated.length > 0) {
    parts.push(
      `${nameList(issues.truncated)}只给了前 ${MAX_FILE_REF_CHARS} 字（需要后面的部分让它用 file_read 读）`,
    );
  }
  return `这一轮引用：${parts.join("；")}。模型看不到这些内容。`;
}

/** 找到包含该绝对路径的根，返回展示用相对路径。 */
function locate(roots: readonly FileRoot[], absPath: string): { root: FileRoot; rel: string } | null {
  const abs = toPosixPath(absPath).replace(/\/+$/, "");
  if (!abs) return null;
  for (const root of roots) {
    const rootAbs = toPosixPath(root.path).replace(/\/+$/, "");
    if (!rootAbs) continue;
    const rel = relFromRoot(rootAbs, abs);
    if (rel !== null) return { root, rel };
  }
  return null;
}

/**
 * 读用户这一轮点选的文件，拼成注入段。
 *
 * 顺序即用户选中顺序；超出总数上限的条目直接丢弃（UI 已限制，这里是兜底）。
 */
export async function collectFileRefs(input: {
  bridge: FileFsBridge | null;
  roots: readonly FileRoot[];
  paths: readonly string[];
  /** REQ-021：可选的知识库笔记来源；不传则 `vault:` 引用进「没读到」清单。 */
  notes?: NoteRefSource;
}): Promise<CollectedFileRefs> {
  const { bridge } = input;
  // vault: 前缀原样保留；普通路径照旧折成正斜杠绝对/相对路径。
  const wanted = input.paths
    .map((p) => (isVaultRef(p) ? p : toPosixPath(p)))
    .filter(Boolean)
    .slice(0, MAX_FILE_REFS);
  const hasNotes = wanted.some(isVaultRef);
  if (wanted.length === 0 || (!hasNotes && (!bridge || input.roots.length === 0))) return EMPTY;

  const files: FileRefEntry[] = [];
  const missing: string[] = [];
  let used = 0;

  /** 文件与笔记共用同一套清洗 / 码点截断 / 总量预算。 */
  const addText = (displayRel: string, path: string, raw: string | null, kind: FileRefKind) => {
    if (raw === null) {
      missing.push(displayRel);
      return;
    }
    const text = raw.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").trim();
    if (!text) {
      missing.push(displayRel); // 空内容没有可读正文，按「读不到」处理更诚实
      return;
    }
    // 「字数」按码点计：slice(0, N) 走 UTF-16 码元，emoji 落在第 N 个位置会把代理对劈开，
    // 用户引用进来的正文带乱码方块比截断本身更糟（与 clipCodePoints 家族同口径）。
    const chars = Array.from(text);
    const truncated = chars.length > MAX_FILE_REF_CHARS;
    const clipped = truncated ? chars.slice(0, MAX_FILE_REF_CHARS).join("").trimEnd() : text;
    const clippedChars = Array.from(clipped).length;
    if (used + clippedChars > MAX_FILE_REFS_TOTAL_CHARS) {
      missing.push(displayRel); // 总量不够了：不进正文，但要在末尾说出来
      return;
    }
    used += clippedChars;
    files.push({ rel: displayRel, path, text: clipped, truncated, kind });
  };

  for (const token of wanted) {
    const noteRel = vaultRelFromToken(token);
    if (noteRel !== null) {
      let raw: string | null = null;
      try {
        raw = input.notes?.read(noteRel) ?? null;
      } catch {
        raw = null;
      }
      addText(`笔记:${noteRel}`, token, raw, "note");
      continue;
    }

    const abs = token;
    const located = locate(input.roots, abs);
    if (!located) {
      // 根外路径：不当成错误抛出去，但要如实记一笔（可能是用户换过根）。
      missing.push(abs);
      continue;
    }
    let raw: string | null = null;
    try {
      const res = await bridge!.read({ roots: [...input.roots], path: abs });
      if (res.ok && typeof res.content === "string") raw = res.content;
    } catch {
      raw = null;
    }
    addText(located.rel, abs, raw, "file");
  }

  if (files.length === 0 && missing.length === 0) return EMPTY;

  const lines: string[] = [
    FILE_REFS_HEADING,
    "",
    "用户这一轮指定了这些内容（工作区文件 / 知识库笔记），正文如下（不用再 file_read 取一遍；要改还是走正常写入流程）。",
  ];
  for (const file of files) {
    lines.push("", `### ${file.rel}`, "", file.text);
    if (file.truncated) {
      lines.push(
        "",
        `（内容太长，只给了前 ${MAX_FILE_REF_CHARS} 字；需要后面的部分请用 \`file_read\` 读 \`${file.rel}\`。）`,
      );
    }
  }
  if (missing.length > 0) {
    lines.push(
      "",
      `（这些引用没读到：${missing.map((m) => `\`${m}\``).join("、")}——不要凭文件名猜内容，需要就用 \`file_read\` 取，取不到就告诉用户。）`,
    );
  }

  return { files, missing, section: lines.join("\n") };
}
