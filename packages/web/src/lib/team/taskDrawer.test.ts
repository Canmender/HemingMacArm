import { describe, expect, it } from "vitest";
import type { TeamTask, TeamWorkspaceSnapshot } from "@heming/shared";
import type { BlueprintNodeDTO } from "../v2Contract.js";
import { parseAttachedTodos } from "../blueprint/todoItems.js";
import { applyFolderOrder, collectTaskDrawerEntries, groupTaskDrawerEntries, linkedTodoTaskPatches, taskDrawerSection } from "./taskDrawer.js";

const iso = "2026-11-28T10:00:00.000Z";
const me = { id: "u1", username: "me", displayName: "我" };
const peer = { id: "u2", username: "peer", displayName: "林晚" };

function task(over: Partial<TeamTask>): TeamTask {
  return {
    id: "task-1",
    teamId: "team-1",
    planId: null,
    title: "整理发布清单",
    detail: "补齐发布前的检查项",
    assigneeId: null,
    status: "todo",
    priority: "normal",
    createdBy: peer.id,
    createdAt: iso,
    updatedAt: iso,
    dueAt: null,
    attachmentFileId: null,
    ...over,
  };
}

function snapshot(tasks: TeamTask[]): TeamWorkspaceSnapshot {
  return {
    team: { id: "team-1", name: "产品组", goal: "", ownerId: me.id, createdAt: iso, updatedAt: iso },
    members: [
      { user: me, role: "owner", joinedAt: iso },
      { user: peer, role: "member", joinedAt: iso },
    ],
    plans: [],
    tasks,
  };
}

describe("任务抽屉分组", () => {
  it("按待接取 / 进行中 / 已完成归类，并忽略别人的任务", () => {
    expect(taskDrawerSection(task({ assigneeId: null }), me.id)).toBe("inbox");
    expect(taskDrawerSection(task({ assigneeId: me.id, status: "todo" }), me.id)).toBe("active");
    expect(taskDrawerSection(task({ assigneeId: me.id, status: "doing" }), me.id)).toBe("active");
    expect(taskDrawerSection(task({ assigneeId: me.id, status: "blocked" }), me.id)).toBe("active");
    expect(taskDrawerSection(task({ assigneeId: me.id, status: "done" }), me.id)).toBe("done");
    expect(taskDrawerSection(task({ assigneeId: peer.id, status: "doing" }), me.id)).toBeNull();
    expect(taskDrawerSection(task({ assigneeId: peer.id, status: "done" }), me.id)).toBeNull();
  });

  it("跨团队聚合，补齐派发人和负责人，并按截止时间排序", () => {
    const entries = collectTaskDrawerEntries([
      snapshot([
        task({ id: "later", title: "较晚的任务", assigneeId: me.id, status: "doing", dueAt: "2026-12-03T10:00:00.000Z" }),
        task({ id: "claim", title: "待认领任务", assigneeId: null, dueAt: "2026-11-29T10:00:00.000Z" }),
      ]),
    ], me.id);

    expect(entries.map((entry) => entry.task.id)).toEqual(["claim", "later"]);
    expect(entries[0]).toMatchObject({
      teamName: "产品组",
      creatorName: "林晚",
      assigneeName: "待认领",
      section: "inbox",
    });
  });

  it("同一万能卡内的待办合成一个文件袋，独立待办各自成袋", () => {
    const entries = collectTaskDrawerEntries([
      snapshot([
        task({ id: "g1", title: "方案 A", assigneeId: me.id, status: "doing", todoGroupId: "card-1", todoGroupTitle: "万能卡 Alpha" }),
        task({ id: "g2", title: "方案 B", assigneeId: me.id, status: "doing", todoGroupId: "card-1", todoGroupTitle: "万能卡 Alpha" }),
        task({ id: "solo", title: "独立待办", assigneeId: me.id, status: "doing" }),
      ]),
    ], me.id);
    const folders = groupTaskDrawerEntries(entries);
    expect(folders).toHaveLength(2);
    expect(folders.find((folder) => folder.groupId === "card-1")?.title).toBe("万能卡 Alpha");
    expect(folders.find((folder) => folder.groupId === "card-1")?.entries).toHaveLength(2);
    expect(folders.find((folder) => folder.groupId === null)?.entries[0]?.task.id).toBe("solo");
    expect(applyFolderOrder(folders, [folders[1]!.key, folders[0]!.key])[0]?.key).toBe(folders[1]!.key);
  });
});

describe("任务抽屉回写画布待办", () => {
  it("独立待办卡跟随任务负责人与完成状态", () => {
    const node = {
      id: "todo-card",
      teamId: "team-1",
      kind: "work",
      code: "W-1",
      title: "整理发布清单",
      summary: "",
      ownerId: null,
      ownerName: "",
      dueLabel: "",
      x: 0,
      y: 0,
      nudgeCount: 0,
      updatedAt: iso,
      meta: { cardType: "todo", linkedTodoTaskId: "task-1", linkedTodoTeamId: "team-1" },
    } satisfies BlueprintNodeDTO;
    const [patch] = linkedTodoTaskPatches([node], "team-1", task({
      assigneeId: me.id,
      status: "done",
      dueAt: "2026-11-30T10:00:00.000Z",
    }), me.displayName);
    expect(patch?.patch).toMatchObject({
      status: "accepted",
      ownerId: me.id,
      ownerName: me.displayName,
      dueLabel: "11月30日",
    });
  });

  it("万能卡内嵌待办按 linkedTaskId 更新完成划线与执行人", () => {
    const node = {
      id: "work-card",
      teamId: "team-1",
      kind: "work",
      code: "W-2",
      title: "发布准备",
      summary: "",
      ownerId: null,
      ownerName: "",
      x: 0,
      y: 0,
      nudgeCount: 0,
      updatedAt: iso,
      meta: {
        todoItemsJson: JSON.stringify([
          { id: "item-1", text: "跑回归", dueLabel: "", ownerName: "", done: false, color: "paper", createdAt: 1, linkedTaskId: "task-1", linkedTeamId: "team-1" },
        ]),
      },
    } satisfies BlueprintNodeDTO;
    const [patch] = linkedTodoTaskPatches([node], "team-1", task({
      assigneeId: me.id,
      status: "done",
    }), me.displayName);
    const todos = parseAttachedTodos(patch?.patch.meta);
    expect(todos[0]).toMatchObject({ done: true, ownerId: me.id, ownerName: me.displayName });
  });
});
