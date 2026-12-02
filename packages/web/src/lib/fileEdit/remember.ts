/**
 * 真源已下沉到 `@heming/agent-core`（G7 / SPEC §3.4）：本文件只做同路径重导出。
 * 浏览器适配在 `./coreHost.js` 注册（`remember` 经 `currentFileRoots` 间接依赖它）。
 */

import "./coreHost.js";

export * from "@heming/agent-core";
