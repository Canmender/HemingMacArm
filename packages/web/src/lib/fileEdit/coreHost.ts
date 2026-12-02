/**
 * 浏览器侧宿主注入：把 Electron 渲染进程的便利（localStorage、preload 文件桥、
 * 默认根路径）接到 `@heming/agent-core` 的注入面上。
 *
 * 为什么需要这个文件：下沉后的 `fileEdit/roots`、`fileEdit/remember`、`hitl/policy`、
 * `hitl/workspaceRules`、`hitl/gate` 在 core 里**不许**直接摸 `window`；它们只认
 * `host.ts` 的三个注入点。本文件是"装配层"，业务代码不要 import 它（除了同路径的
 * web 重导出 shim，它们需要保证装配先于使用）。
 *
 * CLI 侧的等价物是 `packages/cli/src/fileEditHost.ts`（内存存储 + cwd 作默认根 + 无文件桥）。
 */

import { setFileEditHost, type CoreFileReadBridge, type CoreStorageLike } from "@heming/agent-core";
import { getDefaultRootPath, getFileBridge } from "./bridge.js";

/** 隐私模式 / 非浏览器环境下的降级实现：不持久化，但不抛错。 */
const NO_STORAGE: CoreStorageLike = {
  getItem: () => null,
  setItem: () => {},
  removeItem: () => {},
};

let cachedStorage: CoreStorageLike | null = null;

/** `localStorage` 的适配（每次调用都走 try/catch：隐私模式抛错不能把整轮拖垮）。 */
function browserStorage(): CoreStorageLike {
  if (cachedStorage) return cachedStorage;
  try {
    const ls = window.localStorage;
    if (!ls) return NO_STORAGE;
    cachedStorage = {
      getItem: (k) => {
        try {
          return ls.getItem(k);
        } catch {
          return null;
        }
      },
      setItem: (k, v) => {
        try {
          ls.setItem(k, v);
        } catch {
          /* 隐私模式：只在本次会话生效 */
        }
      },
      removeItem: (k) => {
        try {
          ls.removeItem(k);
        } catch {
          /* 同上 */
        }
      },
    };
    return cachedStorage;
  } catch {
    return NO_STORAGE;
  }
}

setFileEditHost({
  storage: browserStorage,
  // 默认工作区根：preload 桥提供（`window.__heming_files?.defaultRootPath()`）。
  defaultRootPath: () => getDefaultRootPath(),
  // 工作区规则读盘用的桥：复用文件工具同一个 preload 桥（只用到 read）。
  fileBridge: () => getFileBridge() as unknown as CoreFileReadBridge | null,
});
