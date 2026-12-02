/**
 * 宿主注入点（Host seams）。
 *
 * 这一批从 `packages/web/src/lib` 下沉到 `@heming/agent-core` 的模块（`fileEdit/roots`、
 * `fileEdit/remember`、`hitl/{policy,workspaceRules,gate}`）原本直接摸 `window.localStorage`
 * 和浏览器文件桥——那是 Electron 渲染进程的便利，不是逻辑本身。
 *
 * 下沉后它们只认这里的**三个注入点**：
 *
 * 1. `storage()`：键值持久化。浏览器传 `localStorage` 适配器，CLI/评测传内存实现或
 *    `null`（null 表示"不持久化"，隐私模式与无盘环境都走这条，绝不抛错）。
 * 2. `defaultRootPath()`：默认工作区根路径。浏览器从 preload 暴露的桥读；CLI 传 `cwd`。
 * 3. `fileBridge()`：读工作区文件用的桥（`workspaceRules` 读 `.heming/permissions.json`）。
 *    只要求 `read({ roots, path })` 这一个方法，返回 `{ ok, text? }` 形状。
 *
 * 设计红线：core 里**不允许**出现 `window` / `document` / `localStorage` / `process` 的直接引用。
 * 没注入就按"最保守"退化：不持久化、没有默认根、读不到工作区规则（fail-closed 由调用方决定）。
 */

import type { FileRoot } from "./fileEdit/paths.js";

/** 键值存储的最小契约（与 web 侧 `StorageLike` 结构一致，双向可赋值）。 */
export interface CoreStorageLike {
  getItem(k: string): string | null;
  setItem(k: string, v: string): void;
  removeItem(k: string): void;
}

/** 宿主文件桥：只声明 `workspaceRules` 真正用到的读能力（web 侧实现是超集）。 */
export interface CoreFileReadBridge {
  read(payload: { roots: FileRoot[]; path: string }): Promise<{ ok: boolean; content?: string; message?: string }>;
}

/** 宿主注入面。三项都是可选的——缺省即最保守退化。 */
export interface FileEditHost {
  storage(): CoreStorageLike | null;
  defaultRootPath(): string | null;
  fileBridge(): CoreFileReadBridge | null;
}

const ABSENT: FileEditHost = {
  storage: () => null,
  defaultRootPath: () => null,
  fileBridge: () => null,
};

let host: FileEditHost = ABSENT;

/**
 * 注入宿主能力（可分批注入，未覆盖的项保持原样）。
 *
 * 只应由**宿主装配层**调用一次：web 是 `packages/web/src/lib/fileEdit/coreHost.ts`，
 * CLI 是 `packages/cli/src/fileEditHost.ts`。业务代码不要调它——否则同一个进程里
 * 两个装配点互相覆盖，行为会随 import 顺序漂移。
 */
export function setFileEditHost(next: Partial<FileEditHost>): void {
  host = { ...host, ...next };
}

/** 当前注入面（未注入时返回保守空实现，调用方无需判空）。 */
export function getFileEditHost(): FileEditHost {
  return host;
}

/** 恢复"什么都没注入"的状态（只给测试用，避免用例之间互相污染）。 */
export function resetFileEditHost(): void {
  host = ABSENT;
}
