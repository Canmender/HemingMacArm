import { describe, expect, it } from "vitest";
import type { TeamTask, TeamWorkspaceSnapshot } from "@heming/shared";
import { describeTriageSuggestions, triageSuggest } from "./triageSuggest.js";

const NOW = Date.parse("2026-11-24T00:00:00.000Z");
const task = (over: Partial<TeamTask> & Pick<TeamTask, "id" | "title">): TeamTask =>
  ({
    teamId: "t1",
    planId: null,
    detail: "",
    assigneeId: null,
    status: "todo",
    createdBy: "u1",
    createdAt: new Date(NOW).toISOString(),
    updatedAt: new Date(NOW).toISOString(),
    dueAt: null,
    attachmentFileId: null,
    ...over,
  }) as TeamTask;

const snapshot = (tasks: TeamTask[]): TeamWorkspaceSnapshot =>
  ({
    team: { id: "t1", name: "增长小组", goal: "", ownerId: "u1", createdAt: "", updatedAt: "" },
    members: [
      { user: { id: "u1", username: "alice", displayName: "阿鸣" } },
      { user: { id: "u2", username: "bob", displayName: "鲍勃" } },
    ],
    plans: [],
    tasks,
  }) as unknown as TeamWorkspaceSnapshot;

describe("智能分诊建议（文档02 §3.4）", () => {
  it("只给待认领与被退回的任务出建议，并按负载与同类经验排序", () => {
    const items = triageSuggest(
      snapshot([
        task({ id: "a", title: "A", planId: "p1", dueAt: "2026-11-23T00:00:00.000Z" }),
        task({ id: "b", title: "B", assigneeId: "u2", status: "doing" }),
        task({ id: "c", title: "C", assigneeId: "u2", status: "done", planId: "p1" }),
        task({ id: "d", title: "D", assigneeId: "u1", reviewState: "changes", status: "todo" }),
      ]),
      { now: NOW },
    );
    expect(items.map((i) => i.taskId)).toEqual(["a", "d"]);
    // 鲍勃在本方案下已交付过同类任务，同方案经验加分排第一；两人都有可解释理由。
    expect(items[0]!.suggestions.map((s) => s.userId)).toEqual(["u2", "u1"]);
    expect(items[0]!.why).toContain("过截止");
    expect(items[1]!.why).toContain("被打回");
    expect(describeTriageSuggestions(items)).toContain("压力分");
  });

  it("没有候选任务时给出空态，而不是编造建议", () => {
    const items = triageSuggest(snapshot([task({ id: "x", title: "X", assigneeId: "u1", status: "doing" })]), {
      now: NOW,
    });
    expect(items).toEqual([]);
    expect(describeTriageSuggestions(items)).toContain("不需要分诊");
  });
});
