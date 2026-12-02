/**
 * 长历史 / 会话检索 / 子代理槽位基准（P2 / 文档01 方向六）。
 *
 * 全部使用**合成内存数据**与真实 `prepareHistory`，不发网络、不读用户数据、不写仓库。
 * 运行：node --import tsx evals/bench/runBench.ts [--quick] [--json <path>]
 *
 * 口径：
 * - 500 轮 = 500 组 user/assistant（1000 条）历史；prepareHistory 的确定性摘要路径
 *   每轮都真实执行；外层重复 `samples` 次取 p50/p95（默认 40 次）。
 * - RuntimeContextProjection 在本仓库并不存在同名符号；这里用 evals 内嵌的纯投影
 *   （系统提示词 + 历史角色/token 画像 + 工具名清单）代替，测量的是「历史准备后在
 *   上下文 assemble 路径上必然发生的那次结构化投影」开销，不依赖 UI/网络。
 * - 3000 会话列表/全文检索：合成标题 + 正文，线性扫描，重复 `samples` 次。
 * - 10 并发子代理：模拟 5 槽（对齐 web `subagentJobs.ts` 的 SUBAGENT_MAX_ACTIVE=5）
 *   的获取/归还/切换，断言从未超额占用。
 */

import "../runner/testShims.js";
import { performance } from "node:perf_hooks";
import { prepareHistory } from "../../packages/web/src/lib/agentContext/history.js";
import { DEFAULT_CONTEXT_SETTINGS } from "../../packages/web/src/lib/agentContext/settings.js";
import { estimateRowsTokens } from "../../packages/web/src/lib/agentContext/tokens.js";
import type { ChatMessage } from "../../packages/web/src/lib/agentContext/types.js";
import { currentPromptSnapshot } from "../runner/pinCheck.js";

export interface BenchMetric {
  name: string;
  samples: number;
  p50Ms: number;
  p95Ms: number;
  maxRssDeltaMb: number;
  detail: string;
}

export interface BenchReport {
  history: BenchMetric;
  sessions: { list: BenchMetric; search: BenchMetric };
  subagents: BenchMetric & { maxConcurrent: number; switches: number };
}

/** 纯投影：从准备好的历史里提取「上下文组装」需要的稳定结构。 */
export interface RuntimeContextProjection {
  systemPrompt: string;
  roles: ("system" | "user" | "assistant" | "tool")[];
  estimatedTokens: number;
  toolNames: string[];
  digest: string;
}

export function buildRuntimeContextProjection(
  systemPrompt: string,
  history: ChatMessage[],
  toolNames: string[],
): RuntimeContextProjection {
  return {
    systemPrompt,
    roles: history.map((m) => m.role),
    estimatedTokens: estimateRowsTokens(history),
    toolNames: [...toolNames].sort(),
    digest: `${history.length}:${history[history.length - 1]?.role ?? "none"}:${toolNames.length}`,
  };
}

function percentile(sorted: number[], q: number): number {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1));
  return Number(sorted[idx].toFixed(3));
}

export function makeHistory(turns = 500): ChatMessage[] {
  const rows: ChatMessage[] = [];
  for (let i = 0; i < turns; i += 1) {
    rows.push({ role: "user", content: `第 ${i + 1} 轮：请核对章节 ${i + 1} 的要点与证据。` });
    rows.push({ role: "assistant", content: `已核对第 ${i + 1} 轮，结论：无误。证据：本地检查通过。` });
  }
  return rows;
}

/** 500 轮 prepareHistory + 投影构建延迟。 */
export async function benchHistory(turns = 500, samples = 40): Promise<BenchMetric> {
  const rows = makeHistory(turns);
  const snapshot = currentPromptSnapshot();
  const toolNames = snapshot.toolsJson ? (JSON.parse(snapshot.toolsJson) as { function: { name: string } }[]).map((t) => t.function.name) : [];
  const rssBefore = process.memoryUsage().rss;
  const times: number[] = [];
  let peak = rssBefore;
  let projectionSize = 0;
  for (let i = 0; i < samples; i += 1) {
    const start = performance.now();
    const prepared = await prepareHistory(rows, {
      settings: { ...DEFAULT_CONTEXT_SETTINGS, llmSummary: false, autoBudget: false },
      conversationId: `bench-${i}`,
      systemTokens: 400,
      toolTokens: 100,
    });
    const projection = buildRuntimeContextProjection(snapshot.systemPrompt, prepared, toolNames);
    times.push(performance.now() - start);
    projectionSize = projection.roles.length;
    peak = Math.max(peak, process.memoryUsage().rss);
  }
  times.sort((a, b) => a - b);
  return {
    name: `prepareHistory + projection (${turns} 轮)`,
    samples,
    p50Ms: percentile(times, 0.5),
    p95Ms: percentile(times, 0.95),
    maxRssDeltaMb: Number(((peak - rssBefore) / 1024 / 1024).toFixed(2)),
    detail: `准备后历史 ${projectionSize} 条（摘要路径，确定性；无 LLM 调用）`,
  };
}

export interface SessionRecord {
  id: string;
  title: string;
  messages: string[];
  updatedAt: number;
}

export function makeSessions(count = 3000): SessionRecord[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `session-${i}`,
    title: `会话 ${i} · ${i % 7 === 0 ? "和鸣评测" : "日常记录"}`,
    messages: [`第 ${i} 条正文：关键词 ${i % 13 === 0 ? "nevermatch-p2-needle" : "普通内容"}，其余为填充文本。`],
    updatedAt: i,
  }));
}

export function listSessions(sessions: SessionRecord[], limit = 50, offset = 0): SessionRecord[] {
  return [...sessions].sort((a, b) => b.updatedAt - a.updatedAt).slice(offset, offset + limit);
}

export function searchFullText(sessions: SessionRecord[], query: string, limit = 50): SessionRecord[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [];
  const hits: SessionRecord[] = [];
  for (const session of sessions) {
    if (
      session.title.toLowerCase().includes(needle) ||
      session.messages.some((m) => m.toLowerCase().includes(needle))
    ) {
      hits.push(session);
      if (hits.length >= limit) break;
    }
  }
  return hits;
}

/** 3000 会话列表 / 全文检索延迟。 */
export function benchSessions(count = 3000, samples = 40): { list: BenchMetric; search: BenchMetric } {
  const sessions = makeSessions(count);
  const measure = (name: string, fn: () => number): BenchMetric => {
    const rssBefore = process.memoryUsage().rss;
    const times: number[] = [];
    let peak = rssBefore;
    let resultSize = 0;
    for (let i = 0; i < samples; i += 1) {
      const start = performance.now();
      resultSize = fn();
      times.push(performance.now() - start);
      peak = Math.max(peak, process.memoryUsage().rss);
    }
    times.sort((a, b) => a - b);
    return {
      name,
      samples,
      p50Ms: percentile(times, 0.5),
      p95Ms: percentile(times, 0.95),
      maxRssDeltaMb: Number(((peak - rssBefore) / 1024 / 1024).toFixed(2)),
      detail: `每次返回 ${resultSize} 条（共 ${count} 会话）`,
    };
  };
  return {
    list: measure("session list (3000)", () => listSessions(sessions).length),
    search: measure("session full-text search (3000)", () => searchFullText(sessions, "nevermatch-p2-needle", 50).length),
  };
}

/** 单槽分配器（5 槽，FIFO 排队；归还即唤醒等待者，模拟子代理槽位切换）。 */
export class SubagentSlotPool {
  readonly capacity: number;
  private active = 0;
  private readonly queue: ((release: () => void) => void)[] = [];

  constructor(capacity = 5) {
    if (!Number.isInteger(capacity) || capacity < 1) throw new Error("capacity 必须为正整数");
    this.capacity = capacity;
  }

  get inUse(): number {
    return this.active;
  }

  acquire(): Promise<() => void> {
    if (this.active < this.capacity) {
      this.active += 1;
      return Promise.resolve(this.makeRelease());
    }
    return new Promise((resolve) => {
      // 槽位移交时不增加 active（原持有者归还时也不减少），总数始终 ≤ capacity。
      this.queue.push((release) => resolve(release));
    });
  }

  private makeRelease(): () => void {
    let done = false;
    return () => {
      if (done) return;
      done = true;
      const next = this.queue.shift();
      if (next) next(this.makeRelease());
      else this.active -= 1;
    };
  }
}

/** 10 并发子代理下的槽位切换延迟与容量断言。 */
export async function benchSubagents(concurrent = 10, rounds = 40, capacity = 5): Promise<BenchMetric & { maxConcurrent: number; switches: number }> {
  const pool = new SubagentSlotPool(capacity);
  const rssBefore = process.memoryUsage().rss;
  const times: number[] = [];
  let peak = rssBefore;
  let maxConcurrent = 0;
  let switches = 0;
  for (let round = 0; round < rounds; round += 1) {
    const tasks = Array.from({ length: concurrent }, async (_, index) => {
      const start = performance.now();
      const release = await pool.acquire();
      try {
        maxConcurrent = Math.max(maxConcurrent, pool.inUse);
        times.push(performance.now() - start);
        switches += 1;
        // 模拟一次短切换：让出事件循环，使等待者有机会接槽
        await Promise.resolve();
        if (index % 3 === 0) await new Promise((r) => setTimeout(r, 0));
      } finally {
        release();
      }
    });
    await Promise.all(tasks);
    peak = Math.max(peak, process.memoryUsage().rss);
  }
  if (maxConcurrent > capacity) throw new Error(`槽位超额：${maxConcurrent} > ${capacity}`);
  times.sort((a, b) => a - b);
  return {
    name: `subagent slot switching (${concurrent} 并发 / ${capacity} 槽)`,
    samples: times.length,
    p50Ms: percentile(times, 0.5),
    p95Ms: percentile(times, 0.95),
    maxRssDeltaMb: Number(((peak - rssBefore) / 1024 / 1024).toFixed(2)),
    detail: `完成 ${switches} 次获取/归还；峰值并发 ${maxConcurrent}（未超额）`,
    maxConcurrent,
    switches,
  };
}

export async function runAllBench(opts: { quick?: boolean } = {}): Promise<BenchReport> {
  const scale = opts.quick ? 0.04 : 1;
  return {
    history: await benchHistory(500, Math.max(2, Math.round(40 * scale))),
    sessions: benchSessions(3000, Math.max(2, Math.round(40 * scale))),
    subagents: await benchSubagents(10, Math.max(2, Math.round(40 * scale)), 5),
  };
}
