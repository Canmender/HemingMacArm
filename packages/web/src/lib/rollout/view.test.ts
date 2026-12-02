import { describe, expect, it } from "vitest";
import {
  ROLLOUT_FILTERS,
  ROLLOUT_EXPORT_VERSION,
  buildRolloutExport,
  cacheHitRateOf,
  counterpartIndex,
  filterRolloutItems,
  relativeLabel,
  relativeOffsetMs,
  rolloutExportFileName,
  failureCounts,
  streamUsageTotals,
  toolTimings,
} from "./view.js";
import { pairToolCalls, turnCompletion } from "./pair.js";
import type { RolloutItem } from "./types.js";

/**
 * 回放展示的纯逻辑：相对时间、类型筛选、悬停配对、单回合导出。
 * 这些判定必须可单测——组件只负责画，出错了要能一眼定位到函数。
 */

const start = "2026-11-02T09:00:00.000Z";
const at = (offsetMs: number) => new Date(Date.parse(start) + offsetMs).toISOString();

const items: RolloutItem[] = [
  { type: "turn_start", seq: 0, at: at(0), conversationId: "c1", streamId: "s1", agentId: "a1", userText: "查" },
  { type: "tool_call", seq: 1, at: at(100), streamId: "s1", id: "t1", name: "srv__read", args: "{}" },
  { type: "tool_result", seq: 2, at: at(3200), streamId: "s1", id: "t1", name: "srv__read", ok: true, text: "内容" },
  { type: "tool_call", seq: 3, at: at(4000), streamId: "s1", id: "t2", name: "srv__write", args: "{}" },
  { type: "tool_result", seq: 4, at: at(4200), streamId: "s1", id: "t2", name: "srv__write", ok: false, denied: true, text: "未执行" },
  { type: "assistant_final", seq: 5, at: at(5000), streamId: "s1", text: "完成" },
  { type: "turn_end", seq: 6, at: at(6000), streamId: "s1", status: "ok" },
];

describe("相对时间", () => {
  it("距开始 +3.2s：排查时比绝对时钟直观", () => {
    expect(relativeOffsetMs(start, at(3200))).toBe(3200);
    expect(relativeLabel(start, at(3200))).toBe("+3.2s");
    expect(relativeLabel(start, at(0))).toBe("+0ms");
    expect(relativeLabel(start, at(500))).toBe("+500ms");
  });

  it("超过一分钟换成 +1m02s、超过一小时换成 +1h02m（不显示一长串秒）", () => {
    expect(relativeLabel(start, at(62_000))).toBe("+1m02s");
    expect(relativeLabel(start, at(3_720_000))).toBe("+1h02m");
  });

  it("秒数四舍五入进位到分钟，不出现 +1m60s", () => {
    expect(relativeLabel(start, at(119_600))).toBe("+2m00s");
    expect(relativeLabel(start, at(179_900))).toBe("+3m00s");
  });

  it("记录早于开始（时钟回拨/坏数据）显示负号，不假装成 0", () => {
    expect(relativeLabel(start, at(-3200))).toBe("-3.2s");
  });

  it("时间戳非法时不显示 NaN，返回空串", () => {
    expect(relativeOffsetMs(start, "not-a-date")).toBeNull();
    expect(relativeLabel("not-a-date", at(1000))).toBe("");
  });
});

describe("类型筛选", () => {
  it("提供四档：全部 / 工具 / 失败 / 被拒", () => {
    expect(ROLLOUT_FILTERS.map((f) => f.key)).toEqual(["all", "tools", "failed", "denied"]);
  });

  it("工具：只看调用与结果（含被拒的）", () => {
    const filtered = filterRolloutItems(items, "tools");
    expect(filtered.map((it) => it.seq)).toEqual([1, 2, 3, 4]);
  });

  it("失败：失败/被拒的工具结果 + 非正常收尾", () => {
    const failed = filterRolloutItems(items, "failed");
    expect(failed.map((it) => it.seq)).toEqual([4]);
    const errorTurn: RolloutItem[] = [...items.slice(0, 6), { type: "turn_end", seq: 6, at: at(6000), streamId: "s1", status: "error", error: "挂了" }];
    expect(filterRolloutItems(errorTurn, "failed").map((it) => it.seq)).toEqual([4, 6]);
  });

  it("被拒：只留 denied 的调用（与「执行失败」分开）", () => {
    expect(filterRolloutItems(items, "denied").map((it) => it.seq)).toEqual([4]);
  });

  it("全部：原样返回（同一份数组引用，避免无谓重算）", () => {
    expect(filterRolloutItems(items, "all")).toBe(items);
  });
});

describe("悬停配对", () => {
  const pairing = pairToolCalls(items);

  it("停在 tool_result 上能找回它的调用，反之亦然", () => {
    expect(counterpartIndex(pairing, 2)).toBe(1);
    expect(counterpartIndex(pairing, 1)).toBe(2);
  });

  it("没有配对（回合开始/最终答案）返回 null，不高亮错行", () => {
    expect(counterpartIndex(pairing, 0)).toBeNull();
    expect(counterpartIndex(pairing, 5)).toBeNull();
  });
});

describe("单回合导出 JSON", () => {
  it("导出内容与面板同源：条目数、未完成判定、日志版本", () => {
    const text = buildRolloutExport(items, { streamId: "s1", version: 2, exportedAt: start });
    const payload = JSON.parse(text) as {
      format: string;
      version: number;
      exportedAt: string;
      streamId: string;
      rolloutVersion: number;
      incomplete: { incomplete: boolean };
      count: number;
      items: RolloutItem[];
    };
    expect(payload.format).toBe("heming-rollout");
    expect(payload.version).toBe(ROLLOUT_EXPORT_VERSION);
    expect(payload.streamId).toBe("s1");
    expect(payload.rolloutVersion).toBe(2);
    expect(payload.count).toBe(items.length);
    expect(payload.items.map((it) => it.seq)).toEqual(items.map((it) => it.seq));
    // 与面板调用同一份判定：正常回合 → 未完成=false
    expect(payload.incomplete.incomplete).toBe(turnCompletion(items).incomplete);
  });

  it("崩溃回合导出后仍是「未完成」，并指出停在哪一步", () => {
    const crashed = items.slice(0, 3);
    const payload = JSON.parse(buildRolloutExport(crashed, { streamId: "s1", version: 2 })) as {
      incomplete: ReturnType<typeof turnCompletion>;
      exportedAt?: string;
    };
    expect(payload.incomplete.incomplete).toBe(true);
    expect(payload.incomplete.stoppedAtSeq).toBe(2);
    // 未传导出时间就不写这个字段（纯函数可复现，便于对比两次导出）
    expect(payload.exportedAt).toBeUndefined();
  });

  it("文件名带 streamId 且去掉路径分隔符（防止导出成路径）", () => {
    expect(rolloutExportFileName("s1")).toBe("rollout-s1.json");
    expect(rolloutExportFileName("../etc/passwd")).toBe("rollout-.._etc_passwd.json");
    expect(rolloutExportFileName("")).toBe("rollout-rollout.json");
  });
});

describe("回合用量与工具耗时（v3）", () => {
  const withUsage: RolloutItem[] = [
    ...items.slice(0, 6),
    {
      type: "turn_end",
      seq: 6,
      at: at(6000),
      streamId: "s1",
      status: "ok",
      usage: { input: 1200, output: 300, cacheRead: 900, cacheWrite: 40, rounds: 3 },
    },
  ];

  it("turn_end.usage 求和，缓存 0 与「未上报」必须分得清", () => {
    expect(streamUsageTotals(withUsage)).toEqual({
      input: 1200,
      output: 300,
      cacheRead: 900,
      cacheWrite: 40,
      rounds: 3,
      reported: true,
    });
    // 没有 usage 的回合：全 0 但 reported=false —— 界面据此说「未上报」而不是「0 token」。
    const none = streamUsageTotals(items);
    expect(none).toMatchObject({ input: 0, output: 0, rounds: 0, reported: false });
  });

  it("cacheHitRateOf：cacheRead/input，未上报/无缓存字段都返回 null 而非 0", () => {
    expect(cacheHitRateOf(streamUsageTotals(withUsage))).toBeCloseTo(900 / 1200);
    // 没上报 usage：null（不是 0）。
    expect(cacheHitRateOf(streamUsageTotals(items))).toBeNull();
    // 上报了 usage 但没有缓存字段：也返回 null（无法区分真 0 与未上报）。
    expect(
      cacheHitRateOf(
        streamUsageTotals([
          ...items.slice(0, 6),
          { type: "turn_end", seq: 6, at: at(6000), streamId: "s1", status: "ok", usage: { input: 100, output: 20, rounds: 1 } },
        ]),
      ),
    ).toBeNull();
    // 分母为 0：null。
    expect(cacheHitRateOf({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, rounds: 0, reported: true })).toBeNull();
  });

  it("多条 turn_end（外部拼接的日志）累加，不假设唯一", () => {
    const merged: RolloutItem[] = [
      ...withUsage,
      {
        type: "turn_end",
        seq: 7,
        at: at(7000),
        streamId: "s1",
        status: "ok",
        usage: { input: 100, output: 50, rounds: 1 },
      },
    ];
    expect(streamUsageTotals(merged)).toMatchObject({ input: 1300, output: 350, rounds: 4 });
  });

  it("工具耗时按调用顺序给出；被拒调用没有耗时字段就是 undefined（不填 0 冒充）", () => {
    const rows = toolTimings([
      { type: "tool_call", seq: 0, at: at(0), streamId: "s1", id: "t1", name: "srv__read", args: "{}" },
      { type: "tool_result", seq: 1, at: at(100), streamId: "s1", id: "t1", name: "srv__read", ok: true, text: "r", ms: 132 },
      {
        type: "tool_result",
        seq: 2,
        at: at(200),
        streamId: "s1",
        id: "t2",
        name: "srv__write",
        ok: false,
        denied: true,
        text: "未执行",
      },
    ]);
    expect(rows).toEqual([
      { id: "t1", name: "srv__read", ok: true, denied: false, ms: 132 },
      { id: "t2", name: "srv__write", ok: false, denied: true },
    ]);
    // tool_call 只是模型的决策，没执行就没有耗时可言。
    expect(toolTimings([{ type: "tool_call", seq: 0, at: at(0), streamId: "s1", id: "t1", name: "x", args: "{}" }])).toEqual([]);
  });
});

describe("失败归因计数（P3-T16：五抽屉 + 兜底）", () => {
  it("按失败归因聚合，六个抽屉固定顺序、没出现的补 0", () => {
    const items = [
      { type: "turn_end", seq: 0, at: at(0), streamId: "s1", status: "error", failure: "tool_error" },
      { type: "turn_end", seq: 1, at: at(1), streamId: "s1", status: "error", failure: "tool_error" },
      { type: "turn_end", seq: 2, at: at(2), streamId: "s1", status: "ok", failure: "max_rounds" },
    ] as RolloutItem[];
    expect(failureCounts(items)).toEqual([
      { failure: "context_overflow", count: 0 },
      { failure: "tool_error", count: 2 },
      { failure: "model_refusal", count: 0 },
      { failure: "hitl_denied", count: 0 },
      { failure: "max_rounds", count: 1 },
      { failure: "provider_error", count: 0 },
    ]);
  });

  it("v3 旧回合没有 failure：不计入任何抽屉（不能算成「没失败」也不要瞎猜）", () => {
    const items = [
      { type: "turn_end", seq: 0, at: at(0), streamId: "s1", status: "ok" },
      { type: "turn_end", seq: 1, at: at(1), streamId: "s1", status: "aborted" },
    ] as RolloutItem[];
    expect(failureCounts(items).reduce((sum, row) => sum + row.count, 0)).toBe(0);
  });

  it("空日志也是六行 0：面板要能回答「这一类一次都没有」", () => {
    expect(failureCounts([])).toHaveLength(6);
  });
});
