/**
 * CLI 的「本机命令」桥：把桌面 `shell-run.js` 折成 `ShellBridge`。
 *
 * 为什么 CLI 也要这份：`--allow-danger` / `--ask` 时 `run_command` 必须**真跑**，
 * 而且必须与桌面端同一套主进程实现（工作目录落可写根内、超时杀进程树、输出限长）——
 * 自己用 `child_process` 写一份，等于把安全语义重写一遍，两边迟早不一致。
 * 折算逻辑本身在 `@heming/agent-core`（`bridge/shellBridgeRunner.ts`），这里只提供桌面模块。
 *
 * 与评测 runner 的关系：同一份 core 适配器、同一个桌面模块，装载方式不同而已
 * （之所以各自 `createRequire`，是因为两边的模块解析起点不同，硬共享路径会互相绑死）。
 */

import { createShellBridgeFromDesktop } from "@heming/agent-core";
import { loadDesktopShellModule, type ShellBridge } from "./hostRuntime.js";

export interface CliShellBridgeOptions {
  /** 缺省 `cli-<ts>-<seq>`；测试要断言取消时传固定值。 */
  runId?: () => string;
}

export function createCliShellBridge(options: CliShellBridgeOptions = {}): ShellBridge {
  return createShellBridgeFromDesktop({
    desktop: loadDesktopShellModule(),
    ...(options.runId ? { runId: options.runId } : {}),
  }) as unknown as ShellBridge;
}
