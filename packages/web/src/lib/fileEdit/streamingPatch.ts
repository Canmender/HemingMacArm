/**
 * 流式 Patch 解析预览（P1 / 文档01 方向四）。
 *
 * 模型输出 `file_patch` 的 JSON 参数是逐块到达的：这里只看**当前已到达的片段**，
 * 尽早给出「正在编辑哪个文件、+N/-M」，不等待参数闭合。预览只喂 UI，
 * 绝不作为落盘依据——真正的写入仍走 parsePatch + planPatch + CAS。
 */
export interface StreamingPatchPreview {
  /** 目标文件（可能还是前缀），没有出现时为 null。 */
  path: string | null;
  patchText: string;
  added: number;
  removed: number;
  /** 参数是否已完整闭合（仅用于 UI 状态，不代表补丁合法）。 */
  complete: boolean;
  /** 已经见到 Begin Patch 标记。 */
  started: boolean;
  /** 已经见到 End Patch 标记。 */
  ended: boolean;
}

const EMPTY: StreamingPatchPreview = {
  path: null,
  patchText: "",
  added: 0,
  removed: 0,
  complete: false,
  started: false,
  ended: false,
};

/** 从可能未闭合的 JSON 片段中读取一个字符串值；支持常见转义。 */
function readStringField(fragment: string, key: string): string | null {
  const match = new RegExp(`"${key}"\\s*:\\s*"`).exec(fragment);
  if (!match) return null;
  let i = match.index + match[0].length;
  let out = "";
  while (i < fragment.length) {
    const ch = fragment[i];
    if (ch === '"') return out;
    if (ch === "\\") {
      const next = fragment[i + 1];
      if (next === undefined) return out; // 半截转义：只交付已解析部分
      if (next === "n") out += "\n";
      else if (next === "r") out += "\r";
      else if (next === "t") out += "\t";
      else out += next;
      i += 2;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out; // 引号还没到：当前值就是前缀
}

/**
 * 解析一段增量 JSON 参数。传入累积文本（不是单个 chunk）即可；
 * 永不抛异常，未识别时返回空预览。
 */
export function parseStreamingPatch(fragment: string): StreamingPatchPreview {
  if (typeof fragment !== "string" || !fragment.trim()) return EMPTY;
  const path = readStringField(fragment, "path");
  const patchText = readStringField(fragment, "patch") ?? "";
  let added = 0;
  let removed = 0;
  for (const raw of patchText.split("\n")) {
    const line = raw.replace(/\r$/, "");
    if (line.startsWith("+") && !line.startsWith("+++")) added += 1;
    else if (line.startsWith("-") && !line.startsWith("---")) removed += 1;
  }
  const started = patchText.includes("*** Begin Patch");
  const ended = patchText.includes("*** End Patch");
  // 只在字符串值闭合且顶层括号闭合时认为 complete；不解析完整 JSON 也够 UI 用。
  const complete = /\}\s*$/.test(fragment) && ended;
  return { path, patchText, added, removed, complete, started, ended };
}

/** TurnDiffTracker：按回合维护基线，避免每次增量预览都重新读盘。 */
export interface TurnDiffSnapshot {
  path: string;
  added: number;
  removed: number;
}

export interface TurnDiffTracker {
  beginTurn(turnId: string): void;
  endTurn(turnId: string): void;
  record(turnId: string, preview: StreamingPatchPreview): TurnDiffSnapshot | null;
  snapshot(turnId: string): TurnDiffSnapshot[];
}

export function createTurnDiffTracker(): TurnDiffTracker {
  const active = new Map<string, Map<string, TurnDiffSnapshot>>();
  return {
    beginTurn(turnId) {
      active.set(turnId, new Map());
    },
    endTurn(turnId) {
      active.delete(turnId);
    },
    record(turnId, preview) {
      if (!preview.path || !preview.started) return null;
      const diffs = active.get(turnId);
      if (!diffs) return null;
      const snapshot = { path: preview.path, added: preview.added, removed: preview.removed };
      diffs.set(snapshot.path, snapshot);
      return { ...snapshot };
    },
    snapshot(turnId) {
      const diffs = active.get(turnId);
      return diffs ? [...diffs.values()].map((d) => ({ ...d })) : [];
    },
  };
}
