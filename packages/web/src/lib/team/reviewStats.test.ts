import { describe, expect, it } from "vitest";
import type { TeamTask, TeamWorkspaceSnapshot } from "@heming/shared";
import { blockingChains, planProgress, reworkStats } from "./reviewStats.js";

const AT = "2026-11-20T00:00:00.000Z";
const task = (over: Partial<TeamTask> & Pick<TeamTask, "id" | "title">): TeamTask => ({
  teamId: "t1",
  planId: null,
  detail: "",
  assigneeId: null,
  status: "todo",
  createdBy: "u1",
  createdAt: AT,
  updatedAt: AT,
  dueAt: null,
  attachmentFileId: null,
  ...over,
} as TeamTask);

function snapshot(plans: TeamWorkspaceSnapshot["plans"], tasks: TeamTask[]): TeamWorkspaceSnapshot {
  return {
    team: { id: "t1", name: "增长小组", goal: "", ownerId: "u1", createdAt: AT, updatedAt: AT },
    members: [],
    plans,
    tasks,
  } as TeamWorkspaceSnapshot;
}

const plan = (id: string, title: string) => ({
  id,
  teamId: "t1",
  title,
  detail: "",
  status: "doing" as const,
  orderIndex: 0,
  createdBy: "u1",
  createdAt: AT,
  updatedAt: AT,
});

describe("复盘统计（文档02 §3.5）", () => {
  it("方案达成率只数挂在方案下的任务，空方案不出现", () => {
    const progress = planProgress(
      snapshot(
        [plan("p1", "周报自动化"), plan("p2", "没人认领的方案")],
        [
          task({ id: "a", title: "A", planId: "p1", status: "done" }),
          task({ id: "b", title: "B", planId: "p1" }),
          task({ id: "c", title: "C", planId: "p1" }),
          task({ id: "d", title: "D" }),
        ],
      ),
    );
    expect(progress).toEqual([{ planId: "p1", title: "周报自动化", total: 3, done: 1, rate: 33 }]);
  });

  it("返工率按被打回过的任务占比算，Top 按次数排", () => {
    const stats = reworkStats([
      task({ id: "a", title: "A", reworkCount: 2 }),
      task({ id: "b", title: "B", reworkCount: 1 }),
      task({ id: "c", title: "C", reworkCount: 0 }),
    ]);
    expect(stats.reworkedCount).toBe(2);
    expect(stats.taskCount).toBe(3);
    expect(stats.rate).toBeCloseTo(2 / 3);
    expect(stats.totalReworks).toBe(3);
    expect(stats.top[0]).toMatchObject({ title: "A", reworkCount: 2 });
    expect(reworkStats([]).rate).toBe(0);
  });

  it("阻塞链追到最深的未完成前置，多个任务指向同一根因时合并", () => {
    const chains = blockingChains([
      task({ id: "a", title: "A", blockedBy: ["b"] }),
      task({ id: "c", title: "C", blockedBy: ["b"] }),
      task({ id: "b", title: "B", blockedBy: ["d"] }),
      task({ id: "d", title: "D(根因)" }),
      task({ id: "e", title: "E", blockedBy: ["f"] }),
      task({ id: "f", title: "F", blockedBy: ["e"] }), // 环：不应导致死循环或空指针
    ]);
    // A/C 直接被 B 挡住，B 自己也被根因 D 挡住，因此链路上的受影响任务共 3 条。
    expect(chains[0]).toMatchObject({ rootTitle: "D(根因)", affectedCount: 3 });
    expect(chains[0]!.chainTitles).toEqual(["A", "B", "D(根因)"]);
    expect(chains.length).toBeGreaterThanOrEqual(1);
  });
});
