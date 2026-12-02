/**
 * `SafeEditTransaction` 的 Web 宿主适配层（G5 / SPEC §3.3.2）。
 *
 * 纯逻辑在 `@heming/agent-core`（零 DOM/React 依赖，CLI 也能用）；这里只做两件事：
 * 1. 把桌面 Worktree 桥（`window.__heming_worktrees`）注入成事务的探测/创建/合入/丢弃；
 * 2. 保留浏览器环境适配——没有桥时**返回 null**，让调用方按「不能隔离」处理，
 *    绝不造一个内存假桥骗用户「改动已隔离」。
 *
 * 信任域：所有 channel 仍由主进程 `isTrustedSender` fail-closed 校验，本文件不放宽任何校验。
 */

import {
  SafeEditTransaction,
  createSafeEditTransaction,
  type SafeEditDegradedReason,
  type SafeEditIsolation,
  type SafeEditRoot,
  type SafeEditTransactionDeps,
} from "@heming/agent-core";

import type { FileRoot } from "./paths.js";
import { getWorktreeBridge } from "../worktree/bridge.js";

export {
  SafeEditTransaction,
  createSafeEditTransaction,
  MAX_SAFE_EDIT_COMMANDS,
  MAX_SAFE_EDIT_FILES,
} from "@heming/agent-core";
export type {
  SafeEditDegradedReason,
  SafeEditIsolation,
  SafeEditIsolationResult,
  SafeEditOutcome,
  SafeEditRoot,
  SafeEditSettleResult,
  SafeEditState,
  SafeEditSummary,
  SafeEditTransactionDeps,
  SafeEditWorktreeCreated,
  SafeEditWorktreeProbe,
  SafeEditWorktreeSettled,
} from "@heming/agent-core";

/** `FileRoot`（Web 侧）与 `SafeEditRoot`（核心侧）结构相同，这里显式转换以留住类型检查。 */
function toSafeEditRoots(roots: FileRoot[]): SafeEditRoot[] {
  return roots.map((root) => ({
    name: root.name,
    path: root.path,
    mode: root.mode === "write" ? "write" : "read",
  }));
}

export interface DesktopSafeEditOptions {
  /** 当前工作区根（每轮可变，事务每次懒隔离时才读）。 */
  roots: () => FileRoot[];
  /** 非 Git 降级时打回溯检查点（可选）。 */
  beginCheckpoint?: () => Promise<void> | void;
  onIsolated?: (info: { isolation: SafeEditIsolation; worktreePath?: string; branch?: string }) => void;
  onDegraded?: (info: { reason: SafeEditDegradedReason; message: string }) => void;
}

/**
 * 造一个接桌面桥的事务；没有 Worktree 桥（浏览器端 / 老安装包）返回 `null`。
 *
 * 返回 `null` 不代表「不能编辑」：调用方仍然照常写文件，只是没有可整体回滚的沙箱，
 * 这时应该在界面上如实说明「本轮改动不可整体回滚」，而不是假装隔离成功。
 */
export function createDesktopSafeEditTransaction(
  options: DesktopSafeEditOptions,
): SafeEditTransaction | null {
  const bridge = getWorktreeBridge();
  if (!bridge) return null;

  const deps: SafeEditTransactionDeps = {
    roots: () => toSafeEditRoots(options.roots()),
    checkWorktree: async ({ roots, writeRoot }) => {
      const response = await bridge.check({ roots: roots as FileRoot[], path: writeRoot });
      if (!response.ok) {
        return { ok: false, code: response.code, message: response.error };
      }
      // 非 Git 目录是「可用性结果」而不是错误：把主进程的 code/reason 一并带回，
      // 降级原因才能说清是「不是仓库」还是「仓库但处于 detached HEAD」。
      return {
        ok: true,
        available: response.available,
        ...(response.code ? { code: response.code } : {}),
        ...(response.reason ? { message: response.reason } : {}),
      };
    },
    createWorktree: async ({ roots, writeRoot }) => {
      const response = await bridge.create({ roots: roots as FileRoot[], path: writeRoot });
      if (!response.ok) {
        return { ok: false, code: response.code, message: response.error };
      }
      return { ok: true, id: response.id, path: response.path, branch: response.branch };
    },
    mergeWorktree: async ({ id }) => {
      const response = await bridge.merge({ roots: options.roots(), id });
      if (!response.ok) {
        return { ok: false, code: response.code, message: response.error };
      }
      return { ok: true, merged: response.merged, cleaned: response.cleaned };
    },
    discardWorktree: async ({ id }) => {
      const response = await bridge.discard({ roots: options.roots(), id });
      if (!response.ok) {
        return { ok: false, code: response.code, message: response.error };
      }
      return { ok: true, cleaned: response.cleaned };
    },
    ...(options.beginCheckpoint ? { beginCheckpoint: options.beginCheckpoint } : {}),
    ...(options.onIsolated ? { onIsolated: options.onIsolated } : {}),
    ...(options.onDegraded ? { onDegraded: options.onDegraded } : {}),
  };
  return createSafeEditTransaction(deps);
}
