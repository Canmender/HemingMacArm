/**
 * REQ-024 Git Worktree 沙箱桥（`window.__heming_worktrees`）。
 *
 * 主进程已经把六个 channel 注册好并做了 `isTrustedSender` fail-closed 校验
 * （`packages/desktop/file-fs.js:2174-2224`），但 web 侧此前从未接入——
 * 这就是文档01 P0 里说的「Worktree 悬空」。这里只做**探测 + 类型 + 薄封装**：
 * 分支名、Worktree 路径、patch 一律由主进程生成，渲染层不许指定。
 *
 * 浏览器端没有这个桥；调用方必须按「不可用」处理（隐藏/禁用开关），
 * 绝不能造一个内存假桥让用户以为改动真的隔离了。
 */

import type { FileRoot } from "../fileEdit/paths.js";

export interface WorktreeCheckPayload {
  roots: FileRoot[];
  path: string;
}
export interface WorktreeCreatePayload {
  roots: FileRoot[];
  path: string;
}
export interface WorktreeIdPayload {
  roots: FileRoot[];
  id: string;
}

export type WorktreeCheckResponse =
  | { ok: true; available: boolean; repoRoot?: string; code?: string; reason?: string }
  | { ok: false; code?: string; error: string };

export type WorktreeCreateResponse =
  | {
      ok: true;
      id: string;
      path: string;
      branch: string;
      baseBranch: string;
      repoRoot: string;
      workspace: string;
    }
  | { ok: false; code?: string; error: string };

export type WorktreeDiffResponse =
  | {
      ok: true;
      id: string;
      diff: string;
      files: string[];
      truncated: boolean;
      branch: string;
      baseBranch: string;
      path: string;
    }
  | { ok: false; code?: string; error: string };

export type WorktreeWriteResponse =
  | { ok: true; id: string; merged: boolean; cleaned: boolean; nothingToMerge?: boolean }
  | { ok: false; code?: string; error: string; id?: string; diff?: string };

export interface WorktreeListEntry {
  id: string;
  branch: string;
  baseBranch: string;
  workspace: string;
  path: string;
  createdAt: number;
  hasDiff?: boolean;
  truncated?: boolean;
}
export type WorktreeListResponse =
  | { ok: true; worktrees: WorktreeListEntry[] }
  | { ok: false; code?: string; error: string };

export interface WorktreeBridge {
  check(payload: WorktreeCheckPayload): Promise<WorktreeCheckResponse>;
  create(payload: WorktreeCreatePayload): Promise<WorktreeCreateResponse>;
  diff(payload: WorktreeIdPayload): Promise<WorktreeDiffResponse>;
  merge(payload: WorktreeIdPayload): Promise<WorktreeWriteResponse>;
  discard(payload: WorktreeIdPayload): Promise<WorktreeWriteResponse>;
  list(payload: { roots: FileRoot[] }): Promise<WorktreeListResponse>;
}

/** 取桥：只在桌面端存在，形状不全（老安装包）也算没有。 */
export function getWorktreeBridge(): WorktreeBridge | null {
  if (typeof window === "undefined") return null;
  const bridge = (window as unknown as { __heming_worktrees?: Partial<WorktreeBridge> })
    .__heming_worktrees;
  if (!bridge) return null;
  for (const key of ["check", "create", "diff", "merge", "discard", "list"] as const) {
    if (typeof bridge[key] !== "function") return null;
  }
  return bridge as WorktreeBridge;
}

export function hasWorktreeBridge(): boolean {
  return getWorktreeBridge() !== null;
}
