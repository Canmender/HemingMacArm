/**
 * 岛内「撤回本轮改动」的文件桥封装。
 *
 * 与 `ChatPageRuntime.undoTurnWrites` 共用同一套 `file_undo` 语义（文档 §4.4 场景五）：
 * - 桌面端 `__heming_files.undo` 把主进程写入前留的备份写回；备份只能用一次；
 * - 没有任何桥（浏览器端）时明确失败，而不是假装成功；
 * - 失败码可读：`no-backup`/`no-backup-dir` → 「没有可用的旧版本」。
 *
 * 这里刻意不引 ChatPageRuntime：那个文件是会话页的巨型组件，岛不能反向依赖它。
 */
import { getFileBridge, hasUndoBridge } from "../fileEdit/bridge.js";
import { useChatStore } from "../../store/chat.js";

export interface UndoTurnSuccess {
  path: string;
}

export interface UndoTurnFailure {
  path: string;
  reason: string;
}

export interface UndoTurnResult {
  ok: UndoTurnSuccess[];
  failed: UndoTurnFailure[];
}

function failureReason(code: string | undefined, error: string): string {
  if (code === "no-backup" || code === "no-backup-dir") return "没有可用的旧版本";
  if (code === "outside-roots") return "文件不在可写工作区内";
  if (code === "no-write-root" || code === "no-roots") return "当前会话还没有可写工作区";
  if (code === "symlink") return "符号链接不允许撤回";
  return error || "撤回失败";
}

/**
 * 逐个撤回给定路径。不抛异常：部分失败也把成功项返回，调用方据此收缩活动。
 *
 * `conversationId` 用来解析会话工作区（`fileRootsFor(conversation.workspace)`）。
 */
export async function undoTurnPaths(
  conversationId: string,
  paths: readonly string[],
): Promise<UndoTurnResult> {
  const ok: UndoTurnSuccess[] = [];
  const failed: UndoTurnFailure[] = [];

  const bridge = getFileBridge();
  const undo = bridge?.undo;
  if (!bridge || !undo || !hasUndoBridge(bridge)) {
    for (const path of paths) failed.push({ path, reason: "当前端不支持文件撤回" });
    return { ok, failed };
  }

  const workspace =
    useChatStore.getState().conversations.find((conversation) => conversation.id === conversationId)
      ?.workspace ?? null;
  // `fileEdit/roots` 的重导出会求值 agent-core 根 barrel（含 Node 专用文件桥），
  // 静态导入会让浏览器 dev 首屏当场抛 `node:fs externalized`。这里本来就在 async 流程里。
  const { fileRootsFor } = await import("../fileEdit/roots.js");
  const roots = fileRootsFor(workspace);

  for (const path of paths) {
    try {
      const result = await undo({ roots, path });
      if (result.ok) ok.push({ path });
      else failed.push({ path, reason: failureReason(result.code, result.error) });
    } catch (error) {
      failed.push({ path, reason: error instanceof Error ? error.message : "撤回失败" });
    }
  }

  return { ok, failed };
}
