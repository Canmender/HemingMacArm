/**
 * 真源已下沉到 `@heming/agent-core`（G7 / SPEC §3.4）。
 *
 * 本文件只做同路径重导出，让 40+ 调用点零改动；浏览器侧宿主能力
 * （`localStorage` / preload 文件桥 / 默认根）在 `./coreHost.js` 注册，
 * core 内部只认注入点，不摸 `window`。
 */

import "./coreHost.js";

export * from "@heming/agent-core";
