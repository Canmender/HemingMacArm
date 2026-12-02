import { describe, expect, it } from "vitest";
import {
  computeFlowSchedule,
  decodeScheduleMeta,
  encodeScheduleMeta,
  mergeLogsIntoPlanSnapshot,
  topologicalSortNodes,
} from "./scheduleEngine.js";
import type { BlueprintNodeDTO } from "../v2Contract.js";

describe("scheduleEngine", () => {
  it("按流程图前置依赖拓扑排序并检测环", () => {
    const nodes = [
      { id: "a", title: "A", durationMin: 60, priority: 3 as const, locked: false, splittable: false },
      { id: "b", title: "B", durationMin: 60, priority: 3 as const, locked: false, splittable: false },
    ];
    const ok = topologicalSortNodes(nodes, [{ fromNode: "a", toNode: "b" }]);
    expect(ok.cycleNodeIds).toEqual([]);
    expect(ok.order).toEqual(["a", "b"]);

    const cyc = topologicalSortNodes(nodes, [
      { fromNode: "a", toNode: "b" },
      { fromNode: "b", toNode: "a" },
    ]);
    expect(cyc.cycleNodeIds).toEqual(["a", "b"]);
  });

  it("避开课表硬锚点并按流程图依赖安排弹性任务", () => {
    const t0 = 1_700_000_000_000;
    const min = 60_000;
    const res = computeFlowSchedule(
      [
        {
          id: "course1",
          title: "高等数学",
          durationMin: 60,
          priority: 5,
          locked: true,
          splittable: false,
          fixedStartMs: t0,
          fixedEndMs: t0 + 60 * min,
        },
        { id: "t1", title: "整理文献", durationMin: 60, priority: 4, locked: false, splittable: false },
        { id: "t2", title: "写周报", durationMin: 60, priority: 3, locked: false, splittable: false },
      ],
      [{ fromNode: "t1", toNode: "t2" }],
      [{ startMs: t0, endMs: t0 + 300 * min }],
    );

    expect(res.ok).toBe(true);
    const s1 = res.slots.find((s) => s.nodeId === "t1")!;
    const s2 = res.slots.find((s) => s.nodeId === "t2")!;
    expect(s1.startMs).toBe(t0 + 60 * min);
    expect(s2.startMs).toBeGreaterThanOrEqual(s1.endMs);
  });

  it("合并编排日志到日计划时保护用户已手工修改（schedUserEdited=true）的卡片", () => {
    const t0 = 1_700_000_000_000;
    const min = 60_000;
    const editedNode: BlueprintNodeDTO = {
      id: "log:m1",
      teamId: "personal-daily-plan",
      kind: "work",
      code: "LOG-1",
      title: "用户手工修改后的组会",
      summary: "改为晚上讨论",
      ownerId: null,
      ownerName: "WECHAT · 科研群",
      status: "active",
      x: 100,
      y: 100,
      meta: encodeScheduleMeta(undefined, {
        source: "wechat",
        kind: "flexible_task",
        startAtMs: t0 + 120 * min,
        endAtMs: t0 + 180 * min,
        durationMin: 60,
        priority: 5,
        splittable: false,
        locked: false,
        originLabel: "WECHAT · 科研群",
        logSummary: "改为晚上讨论",
        userEdited: true,
      }),
      updatedAt: new Date(t0).toISOString(),
    };

    const merged = mergeLogsIntoPlanSnapshot(
      { nodes: [editedNode], wires: [] },
      [
        {
          logId: "m1",
          originLabel: "WECHAT · 科研群",
          title: "原始组会标题",
          logSummary: "原始摘要",
          startAtMs: t0,
          endAtMs: t0 + 60 * min,
          priority: 4,
        },
        {
          logId: "m2",
          originLabel: "QQ · 课程群",
          title: "交实验报告",
          logSummary: "周五前提交",
          startAtMs: t0 + 60 * min,
          endAtMs: t0 + 120 * min,
          priority: 5,
        },
      ],
      "personal-daily-plan",
      t0,
    );

    expect(merged.nodes).toHaveLength(2);
    const kept = merged.nodes.find((n) => n.id === "log:m1")!;
    expect(kept.title).toBe("用户手工修改后的组会");
    expect(decodeScheduleMeta(kept.meta)?.userEdited).toBe(true);
    expect(merged.nodes.some((n) => n.id === "log:m2")).toBe(true);
  });

  it("导出日志按时间从前到后排序、带时间标志，并依次通过 flow 连线串联", () => {
    const t9 = new Date(2026, 10, 29, 9, 0).getTime();
    const t10 = new Date(2026, 10, 29, 10, 0).getTime();
    const t14 = new Date(2026, 10, 29, 14, 0).getTime();
    const t15 = new Date(2026, 10, 29, 15, 0).getTime();
    const t19 = new Date(2026, 10, 29, 19, 0).getTime();
    const t20 = new Date(2026, 10, 29, 20, 0).getTime();

    const merged = mergeLogsIntoPlanSnapshot(
      {
        nodes: [],
        wires: [
          { id: "user-wire", fromNode: "u1", fromPin: "flow_out", toNode: "u2", toPin: "flow_in", type: "flow" },
          { id: "logwire:stale", fromNode: "log:old1", fromPin: "flow_out", toNode: "log:old2", toPin: "flow_in", type: "flow" },
        ],
      },
      [
        { logId: "c", originLabel: "QQ · 晚间", title: "晚间复盘", logSummary: "总结", startAtMs: t19, endAtMs: t20, priority: 3 },
        { logId: "a", originLabel: "WECHAT · 早间", title: "晨会对齐", logSummary: "同步", startAtMs: t9, endAtMs: t10, priority: 4 },
        { logId: "b", originLabel: "QQ · 下午", title: "实验答疑", logSummary: "答疑", startAtMs: t14, endAtMs: t15, priority: 5 },
      ],
      "personal-daily-plan",
      t9,
    );

    expect(merged.nodes.map((n) => n.id)).toEqual(["log:a", "log:b", "log:c"]);
    expect(merged.nodes[0].dueLabel).toBe("11/29 09:00–10:00");
    expect(merged.nodes[0].meta?.schedTimeCard).toBe(true);
    expect(merged.nodes[1].dueLabel).toBe("11/29 14:00–15:00");
    expect(merged.nodes[2].dueLabel).toBe("11/29 19:00–20:00");

    expect(merged.wires.some((w) => w.id === "user-wire")).toBe(true);
    expect(merged.wires.some((w) => w.id === "logwire:stale")).toBe(false);

    const chain = merged.wires.filter((w) => w.id.startsWith("logwire:"));
    expect(chain).toHaveLength(2);
    expect(chain[0]).toMatchObject({
      id: "logwire:log:a->log:b",
      fromNode: "log:a",
      fromPin: "flow_out",
      toNode: "log:b",
      toPin: "flow_in",
      type: "flow",
    });
    expect(chain[1]).toMatchObject({
      id: "logwire:log:b->log:c",
      fromNode: "log:b",
      fromPin: "flow_out",
      toNode: "log:c",
      toPin: "flow_in",
      type: "flow",
    });
  });
});
