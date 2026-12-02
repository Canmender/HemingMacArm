/**
 * 真源已下沉到 `@heming/agent-core`（G7 / SPEC §3.4）：本文件只做同路径重导出。
 * 浏览器适配（工作区规则读盘走 preload 桥、信任标记走 `localStorage`）在
 * `../fileEdit/coreHost.js` 注册。
 */

import "../fileEdit/coreHost.js";

export * from "@heming/agent-core";
