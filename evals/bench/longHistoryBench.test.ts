/**
 * Bench 冒烟测试（node:test，--quick 规模）。运行：node --import tsx --test evals/bench/longHistoryBench.test.ts
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
  benchHistory,
  benchSessions,
  benchSubagents,
  buildRuntimeContextProjection,
  makeHistory,
  makeSessions,
  searchFullText,
  SubagentSlotPool,
} from "./longHistoryBench.js";

test("500 轮合成历史 + 真实 prepareHistory 投影可完成", async () => {
  const rows = makeHistory(500);
  assert.equal(rows.length, 1000);
  const projection = buildRuntimeContextProjection("sys", rows, ["file_read", "file_patch"]);
  assert.equal(projection.roles.length, 1000);
  assert.ok(projection.estimatedTokens > 0);
  assert.deepEqual(projection.toolNames, ["file_patch", "file_read"]);

  const metric = await benchHistory(500, 2);
  assert.equal(metric.samples, 2);
  assert.ok(metric.p95Ms >= 0);
});

test("3000 会话列表与全文检索", () => {
  const sessions = makeSessions(3000);
  assert.equal(sessions.length, 3000);
  assert.equal(searchFullText(sessions, "nevermatch-p2-needle", 5).length, 5);
  const result = benchSessions(3000, 2);
  assert.equal(result.list.samples, 2);
  assert.ok(result.search.p95Ms >= 0);
});

test("10 并发子代理不超过 5 槽", async () => {
  const pool = new SubagentSlotPool(5);
  const seen: number[] = [];
  await Promise.all(Array.from({ length: 10 }, async () => {
    const release = await pool.acquire();
    try {
      seen.push(pool.inUse);
      await Promise.resolve();
    } finally {
      release();
    }
  }));
  assert.ok(Math.max(...seen) <= 5);
  assert.equal(pool.inUse, 0);
  const metric = await benchSubagents(10, 2, 5);
  assert.equal(metric.maxConcurrent, 5);
  assert.equal(metric.switches, 20);
});
