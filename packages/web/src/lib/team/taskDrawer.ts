/**
 * 任务抽屉的数据投影：只展示与我有关的团队任务。
 *
 * - 待接取：无人认领；
 * - 进行中：已经指派给我、尚未完成的全部任务；
 * - 已完成：我名下已经交活的任务。
 */
import type { TeamTask, TeamTaskBagFile, TeamWorkspaceSnapshot } from "@heming/shared";
import type { BlueprintNodeDTO, PatchNodeInput } from "../v2Contract.js";
import { parseAttachedTodos, serializeAttachedTodos } from "../blueprint/todoItems.js";

export type TaskDrawerSection = "inbox" | "active" | "done";

export interface TaskDrawerEntry {
  teamId: string;
  teamName: string;
  task: TeamTask;
  creatorName: string;
  assigneeName: string;
  section: TaskDrawerSection;
  groupId: string | null;
  groupTitle: string;
  bagFiles: TeamTaskBagFile[];
}

export interface TaskDrawerFolder {
  key: string;
  title: string;
  teamId: string;
  groupId: string | null;
  entries: TaskDrawerEntry[];
  bagFiles: TeamTaskBagFile[];
  section: TaskDrawerSection;
}

export function taskDrawerSection(task: TeamTask, currentUserId: string): TaskDrawerSection | null {
  if (task.status === "done") {
    return task.assigneeId === currentUserId ? "done" : null;
  }
  if (!task.assigneeId) return "inbox";
  if (task.assigneeId !== currentUserId) return null;
  return "active";
}


export interface LinkedTodoCanvasPatch {
  nodeId: string;
  patch: PatchNodeInput;
}

function linkedTaskDueLabel(value: string | null | undefined): string {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return `${date.getMonth() + 1}月${date.getDate()}日`;
}

/**
 * 把抽屉里的团队任务状态投影回画布上的待办卡/万能卡内嵌待办。
 * 只返回真正发生变化的节点，避免 30 秒轮询产生无意义的写请求。
 */
export function linkedTodoTaskPatches(
  nodes: readonly BlueprintNodeDTO[],
  teamId: string,
  task: TeamTask,
  assigneeName: string,
): LinkedTodoCanvasPatch[] {
  const done = task.status === "done";
  const ownerId = task.assigneeId;
  const ownerName = ownerId ? assigneeName : "";
  const dueLabel = linkedTaskDueLabel(task.dueAt);
  const patches: LinkedTodoCanvasPatch[] = [];

  for (const node of nodes) {
    const meta = node.meta ?? {};
    let patch: PatchNodeInput | null = null;
    let nextMeta: Record<string, string | number | boolean> = { ...meta };
    const linkedTeamId = typeof meta.linkedTodoTeamId === "string" ? meta.linkedTodoTeamId : "";
    const linkedTaskId = typeof meta.linkedTodoTaskId === "string" ? meta.linkedTodoTaskId : "";
    const directLinked = linkedTaskId === task.id && (!linkedTeamId || linkedTeamId === teamId);

    if (directLinked) {
      nextMeta = {
        ...nextMeta,
        todoDueAt: task.dueAt ?? "",
        todoStatus: task.status,
        ownerIdsJson: ownerId ? JSON.stringify([{ userId: ownerId, displayName: ownerName }]) : "[]",
      };
      const changed = node.status !== (done ? "accepted" : "active")
        || (node.ownerId ?? null) !== ownerId
        || node.ownerName !== ownerName
        || (node.dueLabel ?? "") !== dueLabel
        || meta.todoDueAt !== (task.dueAt ?? "")
        || meta.todoStatus !== task.status
        || meta.ownerIdsJson !== nextMeta.ownerIdsJson;
      if (changed) {
        patch = {
          status: done ? "accepted" : "active",
          ownerId,
          ownerName,
          dueLabel,
          meta: nextMeta,
        };
      }
    }

    const attachedTodos = parseAttachedTodos(meta);
    let attachedChanged = false;
    const nextTodos = attachedTodos.map((item) => {
      if (item.linkedTaskId !== task.id || (item.linkedTeamId && item.linkedTeamId !== teamId)) return item;
      if (item.done === done && (item.ownerId ?? null) === ownerId && item.ownerName === ownerName && item.dueLabel === dueLabel) return item;
      attachedChanged = true;
      return { ...item, done, ownerId, ownerName, dueLabel };
    });
    if (attachedChanged) {
      nextMeta = { ...nextMeta, todoItemsJson: serializeAttachedTodos(nextTodos) };
      patch = { ...(patch ?? {}), meta: nextMeta };
    }

    if (patch) patches.push({ nodeId: node.id, patch });
  }

  return patches;
}

export function collectTaskDrawerEntries(
  snapshots: readonly TeamWorkspaceSnapshot[],
  currentUserId: string,
): TaskDrawerEntry[] {
  const entries: TaskDrawerEntry[] = [];
  for (const snapshot of snapshots) {
    const names = new Map(snapshot.members.map((member) => [member.user.id, member.user.displayName]));
    for (const task of snapshot.tasks) {
      const section = taskDrawerSection(task, currentUserId);
      if (!section) continue;
      entries.push({
        teamId: snapshot.team.id,
        teamName: snapshot.team.name,
        task,
        creatorName: names.get(task.createdBy) ?? "队友",
        assigneeName: task.assigneeId ? names.get(task.assigneeId) ?? "队友" : "待认领",
        section,
        groupId: task.todoGroupId?.trim() || null,
        groupTitle: task.todoGroupTitle?.trim() || task.title,
        bagFiles: task.bagFiles ?? [],
      });
    }
  }
  return entries.sort((a, b) => {
    const aDue = a.task.dueAt ? Date.parse(a.task.dueAt) : Number.POSITIVE_INFINITY;
    const bDue = b.task.dueAt ? Date.parse(b.task.dueAt) : Number.POSITIVE_INFINITY;
    if (aDue !== bDue) return aDue - bDue;
    return Date.parse(b.task.updatedAt) - Date.parse(a.task.updatedAt);
  });
}


/** 同一万能卡内的待办合成一个文件袋；独立待办仍各自一袋。 */
export function groupTaskDrawerEntries(entries: readonly TaskDrawerEntry[]): TaskDrawerFolder[] {
  const folders = new Map<string, TaskDrawerFolder>();
  for (const entry of entries) {
    const key = entry.groupId
      ? `group:${entry.teamId}:${entry.groupId}`
      : `task:${entry.teamId}:${entry.task.id}`;
    let folder = folders.get(key);
    if (!folder) {
      folder = {
        key,
        title: entry.groupId ? entry.groupTitle : entry.task.title,
        teamId: entry.teamId,
        groupId: entry.groupId,
        entries: [],
        bagFiles: [],
        section: entry.section,
      };
      folders.set(key, folder);
    }
    folder.entries.push(entry);
    for (const file of entry.bagFiles) {
      if (!folder.bagFiles.some((item) => item.fileId === file.fileId)) folder.bagFiles.push(file);
    }
  }
  return [...folders.values()].sort((a, b) => {
    const aDue = Math.min(...a.entries.map((entry) => entry.task.dueAt ? Date.parse(entry.task.dueAt) : Number.POSITIVE_INFINITY));
    const bDue = Math.min(...b.entries.map((entry) => entry.task.dueAt ? Date.parse(entry.task.dueAt) : Number.POSITIVE_INFINITY));
    return aDue - bDue || b.entries.length - a.entries.length || a.title.localeCompare(b.title, "zh-Hans-CN");
  });
}

/** 按用户拖拽结果重排文件袋；未知 key 保持原相对顺序。 */
export function applyFolderOrder(folders: readonly TaskDrawerFolder[], order: readonly string[]): TaskDrawerFolder[] {
  if (order.length === 0) return [...folders];
  const rank = new Map(order.map((key, index) => [key, index]));
  return [...folders].sort((a, b) => {
    const ar = rank.get(a.key) ?? Number.MAX_SAFE_INTEGER;
    const br = rank.get(b.key) ?? Number.MAX_SAFE_INTEGER;
    return ar - br;
  });
}
