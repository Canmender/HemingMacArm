/**
 * 通用卡内嵌待办组件：只存通用卡 meta，不新增服务端表或 DTO 字段。
 */
import type { BlueprintNodeDTO } from "../v2Contract.js";
import { getCardColor, isCardColor, type CardColor } from "./cardColors.js";

export interface AttachedTodoItem {
  id: string;
  text: string;
  dueLabel: string;
  ownerId: string | null;
  ownerName: string;
  done: boolean;
  color: CardColor;
  createdAt: number;
  linkedTaskId: string | null;
  linkedTeamId: string | null;
}

export function parseAttachedTodos(
  meta?: Record<string, string | number | boolean>,
): AttachedTodoItem[] {
  const raw = meta?.todoItemsJson;
  if (typeof raw !== "string" || !raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object")
      .map((item, index) => ({
        id: typeof item.id === "string" && item.id ? item.id : `todo-${index}`,
        text: typeof item.text === "string" ? item.text.trim() : "",
        dueLabel: typeof item.dueLabel === "string" ? item.dueLabel : "",
        ownerId: typeof item.ownerId === "string" ? item.ownerId : null,
        ownerName: typeof item.ownerName === "string" ? item.ownerName : "",
        done: item.done === true,
        color: isCardColor(item.color) ? item.color : "paper",
        createdAt: typeof item.createdAt === "number" ? item.createdAt : Date.now(),
        linkedTaskId: typeof item.linkedTaskId === "string" ? item.linkedTaskId : null,
        linkedTeamId: typeof item.linkedTeamId === "string" ? item.linkedTeamId : null,
      }))
      .filter((item) => item.text.length > 0);
  } catch {
    return [];
  }
}

export function serializeAttachedTodos(items: readonly AttachedTodoItem[]): string {
  return JSON.stringify(items);
}

export function createAttachedTodoItem(node: BlueprintNodeDTO): AttachedTodoItem {
  return {
    id: node.id,
    text: node.title.trim() || "待办",
    dueLabel: node.dueLabel ?? "",
    ownerId: node.ownerId,
    ownerName: node.ownerName,
    done: node.status === "accepted",
    color: getCardColor(node),
    createdAt: Date.now(),
    linkedTaskId: typeof node.meta?.linkedTodoTaskId === "string" ? node.meta.linkedTodoTaskId : null,
    linkedTeamId: typeof node.meta?.linkedTodoTeamId === "string" ? node.meta.linkedTodoTeamId : null,
  };
}
