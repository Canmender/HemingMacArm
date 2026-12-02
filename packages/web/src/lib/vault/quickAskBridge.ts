/**
 * REQ-023 Quick Ask 的 web 侧接收端。
 *
 * Quick Ask 窗口是**独立的最小渲染进程**（sandbox + contextIsolation，只有本功能的
 * 白名单 IPC），它没有知识库桥、也没有 web app 的状态。因此查询以 IPC 请求的形式
 * 转给主窗口：主窗口用这里的本地混合检索（词法 + 本地向量 + RRF）跑出命中，再把
 * 结果经主进程转回 Quick Ask 窗口。
 *
 * 本模块由 `index.ts` 的 barrel re-export 触发一次副作用安装；没有桥的环境（浏览器
 * 预览、单测）直接 return，零影响。查询所需文本从现有 `__heming_vault` 桥读取，
 * 不新增任何主窗口之外的文件访问能力。
 */

import { chunkNote } from "./searchVector.js";
import {
  buildVectorIndex,
  hybridSearch,
  loadVectorIndex,
  saveVectorIndex,
  type HybridHit,
  type TextChunk,
  type VectorIndexData,
} from "./searchVector.js";
import type { VaultEntry, VaultMeta } from "./types.js";
import { useVaultStore } from "./store.js";

/** 检索范围：全部知识库 / 主窗口当前打开的那个库（UPG-DESK-SELECT-001）。 */
export type QuickAskScope = "all" | "current";

/** 浮窗一次最多展示的片段数。 */
const QUICK_ASK_LIMIT = 8;
/** 「本库」范围下先放宽取，再按库名过滤，避免 8 条里全是别的库。 */
const QUICK_ASK_WIDE_LIMIT = 32;

/** preload 暴露的 Quick Ask 最小传输桥（只含白名单 IPC）。 */
export interface QuickAskTransport {
  onRequest(handler: (payload: { requestId: string; question: string; scope?: string }) => void): () => void;
  replyResults(payload: {
    requestId: string;
    question: string;
    scope?: QuickAskScope;
    hits: HybridHit[];
    error?: string;
  }): void;
  onTransfer(handler: (payload: { question: string; hits: HybridHit[] }) => void): () => void;
}

/** 转入主会话的事件名：ChatPage 可监听它把 question + hits 塞进输入框。 */
export const QUICK_ASK_TRANSFER_EVENT = "heming:quickask-transfer";
/** 无监听者时的兜底交接（下次打开主窗口可读取）。 */
export const QUICK_ASK_PENDING_KEY = "heming:quickask:pending-transfer";

interface QuickAskWindow extends Window {
  __heming_quickAsk?: QuickAskTransport;
  __heming_vault?: {
    list(): Promise<VaultMeta[]>;
    tree(vaultId: string, opts?: { rel?: string; depth?: number }): Promise<VaultEntry[]>;
    read(vaultId: string, rel: string): Promise<{ text: string } | null>;
  };
}

function transport(): QuickAskTransport | null {
  if (typeof window === "undefined") return null;
  return (window as QuickAskWindow).__heming_quickAsk ?? null;
}

function vaultBridge(): QuickAskWindow["__heming_vault"] | null {
  if (typeof window === "undefined") return null;
  return (window as QuickAskWindow).__heming_vault ?? null;
}

/** 单次树遍历上限：避免大库把 IPC 打爆（与 types.ts 的 MAX_TREE_NODES 同量级）。 */
const MAX_FILES = 400;

function collectRel(entries: readonly VaultEntry[], out: string[]): void {
  for (const entry of entries) {
    if (out.length >= MAX_FILES) return;
    if (entry.kind === "dir") collectRel(entry.children ?? [], out);
    else if (/\.(md|txt|markdown)$/i.test(entry.rel)) out.push(entry.rel);
  }
}

let cached: { key: string; chunks: TextChunk[]; index: VectorIndexData } | null = null;

/** 读库 → 切块 → 内存索引（命中缓存时零 IPC）；索引 blob 落 localStorage。 */
async function indexVaults(): Promise<{ chunks: TextChunk[]; index: VectorIndexData }> {
  const bridge = vaultBridge();
  if (!bridge) return { chunks: [], index: buildVectorIndex([]) };
  const vaults = await bridge.list();
  const key = JSON.stringify(vaults.map((vault) => [vault.id, vault.name]));
  if (cached?.key === key) return cached;

  const chunks: TextChunk[] = [];
  for (const vault of vaults) {
    const entries = await bridge.tree(vault.id, { depth: 8 });
    const rels: string[] = [];
    collectRel(entries, rels);
    for (const rel of rels) {
      const doc = await bridge.read(vault.id, rel);
      if (doc && typeof doc.text === "string" && doc.text.trim()) {
        chunks.push(...chunkNote(`${vault.name}/${rel}`, doc.text));
      }
    }
  }
  const persisted = loadVectorIndex();
  const reusable =
    persisted &&
    persisted.chunks.length === chunks.length &&
    persisted.chunks.every((chunk, index) => chunk.id === chunks[index].id);
  const index = reusable && persisted ? persisted : buildVectorIndex(chunks);
  if (!reusable) saveVectorIndex(index);
  cached = { key, chunks, index };
  return cached;
}

/** 让外部（库变化后）能主动丢弃缓存。 */
export function invalidateQuickAskIndex(): void {
  cached = null;
}

/**
 * 主窗口当前打开的知识库名。索引里 chunk 的 rel 是 `${库名}/${相对路径}`（见 indexVaults），
 * 所以「本库」范围直接按这个前缀过滤，不需要给每个 chunk 再加字段。
 */
function activeVaultName(): string {
  try {
    const state = useVaultStore.getState();
    const vault = state.vaults.find((item) => item.id === state.activeVaultId);
    return vault?.name ?? "";
  } catch {
    // store 尚未初始化（例如极早的启动阶段）：当作「没有本库」
    return "";
  }
}

/** 按范围裁剪命中：全部直接取前 N 条；本库只留 rel 以「库名/」开头的。 */
export function scopeQuickAskHits(
  hits: readonly HybridHit[],
  scope: QuickAskScope,
): HybridHit[] {
  if (scope !== "current") return hits.slice(0, QUICK_ASK_LIMIT);
  const name = activeVaultName();
  if (!name) return [];
  const prefix = `${name}/`;
  return hits.filter((hit) => hit.rel.startsWith(prefix)).slice(0, QUICK_ASK_LIMIT);
}

/** 主窗口收到请求后执行检索并回传。 */
export async function answerQuickAsk(
  payload: { requestId: string; question: string; scope?: string },
  transportOverride?: QuickAskTransport,
): Promise<void> {
  const target = transportOverride ?? transport();
  if (!target) return;
  const scope: QuickAskScope = payload?.scope === "current" ? "current" : "all";
  const question = typeof payload?.question === "string" ? payload.question.trim().slice(0, 2000) : "";
  if (!question) {
    target.replyResults({ requestId: payload?.requestId ?? "", question: "", scope, hits: [], error: "请输入问题" });
    return;
  }
  if (scope === "current" && !activeVaultName()) {
    target.replyResults({
      requestId: payload.requestId,
      question,
      scope,
      hits: [],
      error: "还没打开知识库，先切到「全部」",
    });
    return;
  }
  try {
    const { chunks, index } = await indexVaults();
    const limit = scope === "current" ? QUICK_ASK_WIDE_LIMIT : QUICK_ASK_LIMIT;
    const raw = hybridSearch(chunks, question, { index, limit });
    target.replyResults({
      requestId: payload.requestId,
      question,
      scope,
      hits: scopeQuickAskHits(raw, scope),
    });
  } catch (error) {
    target.replyResults({
      requestId: payload.requestId,
      question,
      scope,
      hits: [],
      error: error instanceof Error ? error.message : "检索失败",
    });
  }
}

let installed = false;

/** 安装 IPC 监听（幂等）。返回是否真的装上。 */
export function installQuickAskBridge(): boolean {
  if (installed) return true;
  const target = transport();
  if (!target) return false;
  installed = true;
  target.onRequest((payload) => {
    void answerQuickAsk(payload, target);
  });
  target.onTransfer((payload) => {
    if (typeof window === "undefined") return;
    try {
      window.dispatchEvent(new CustomEvent(QUICK_ASK_TRANSFER_EVENT, { detail: payload }));
      localStorage.setItem(QUICK_ASK_PENDING_KEY, JSON.stringify(payload));
    } catch {
      // 存储不可用（隐私模式）时事件本身仍然已投递，不影响主会话接线。
    }
  });
  return true;
}

// barrel 被 import 时触发；无桥环境（web 预览 / 单测）自然跳过。
installQuickAskBridge();
