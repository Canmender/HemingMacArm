/**
 * 评测的「本机命令」桥（薄壳）——形状折算已下沉到 `@heming/agent-core`（`bridge/shellBridgeRunner.ts`）。
 *
 * 为什么不写一个假的：命令工具的价值一半在工具层，另一半在**主进程**——工作目录必须落在
 * 可写根内、超时要真杀进程树、输出要限长。假实现只能验证前者。这里 `createRequire` 载入
 * 桌面模块，等价于在 Electron 主进程里调同一份代码；用例里的命令必须是无副作用的
 * （`node -e "console.log(...)"` 一类），因为评测在真机上跑。
 *
 * 保留本文件的意义只剩「把桌面模块挂到 core 适配器上」这一件宿主相关的事，
 * 这样 CLI 与评测跑的是同一套折算逻辑，不再各抄一份。
 */

import { createRequire } from "node:module";
import { createShellBridgeFromDesktop, type DesktopShellModuleLike } from "@heming/agent-core";
import type { FileRoot } from "../../packages/web/src/lib/fileEdit/paths.js";
import type { ShellBridge } from "../../packages/web/src/lib/shell/bridge.js";

const requireDesktop = createRequire(import.meta.url);
const desktopShell = requireDesktop("../../packages/desktop/shell-run.js") as DesktopShellModuleLike;

export interface EvalShellBridgeOptions {
  roots: () => FileRoot[];
  /** 缺省由桌面模块自己生成（`local-<ts>-<seq>`）；测试要断言取消时传固定值。 */
  runId?: () => string;
}

export function createEvalShellBridge(options: EvalShellBridgeOptions): ShellBridge {
  return createShellBridgeFromDesktop({
    desktop: desktopShell,
    ...(options.runId ? { runId: options.runId } : {}),
  }) as unknown as ShellBridge;
}
