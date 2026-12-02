/**
 * CLI 的工具桥装配：真实文件工具 + `todo_write` + 长输出「再读」+ 可选 `run_command`。
 *
 * 与评测 runner 的关系（D.412.5 起）：**分发规则只有一份**，在 `@heming/agent-core`
 * 的 `bridge/nodeToolBridge.ts`（假工具优先 → 按桥声明的名字分发 → 未配置就明确失败）。
 * CLI 不该 import `evals/runner/*`（生产代码依赖评测代码就是架构倒挂），所以这里只做
 * 「把哪些真桥接进来」这件 CLI 特有的事。
 *
 * 仍然复用的 web 侧模块是**工具实现本体**（`buildFileToolBridge` / `buildTodoToolBridge` /
 * `buildToolOutputBridge` / `buildShellToolBridgeIfAvailable`）：它们是纯逻辑 + 注入式桥，
 * 没有 `window` 强依赖，下沉它们属于 SPEC §3.4 后续批次（真源仍是 web，此处不留第二份副本）。
 */

import { createNodeToolBridge, type ComposableToolBridge } from "@heming/agent-core";
import type { ToolBridge } from "./hostRuntime.js";
import type { FileRoot } from "@heming/agent-core";
import type { FileFsBridge } from "./hostRuntime.js";
import { buildFileToolBridge } from "./hostRuntime.js";
import { buildTodoToolBridge } from "./hostRuntime.js";
import { buildToolOutputBridge } from "./hostRuntime.js";
import { buildShellToolBridgeIfAvailable, SHELL_TOOL } from "./hostRuntime.js";
import { createCliShellBridge } from "./shellBridge.js";

type ToolResult = Awaited<ReturnType<ToolBridge["execute"]>>;

export interface CliToolBridgeOptions {
  bridge: FileFsBridge;
  roots: () => FileRoot[];
  /** 写根外一律 `reject`（CLI 没人可问）。 */
  outOfRoot: () => "ask" | "reject";
  /** 给了会话 id 才挂真实 `todo_write`（否则工具清单会凭空多一件，改变提示词口径）。 */
  conversationId?: string;
  /** 只有 `--allow-danger` / `--ask` 才挂 `run_command`。 */
  shell?: boolean;
}

/** 组合出本轮可用的工具桥（文件工具 → todo → 长输出 → 可选命令）。 */
export function createCliToolBridge(options: CliToolBridgeOptions): ToolBridge {
  const files = buildFileToolBridge({
    bridge: options.bridge,
    roots: options.roots,
    outOfRoot: options.outOfRoot,
  });
  const todo = options.conversationId ? buildTodoToolBridge({ conversationId: options.conversationId }) : null;
  const output = buildToolOutputBridge();
  const shell = options.shell
    ? buildShellToolBridgeIfAvailable({
        bridge: createCliShellBridge(),
        roots: options.roots,
      })
    : null;

  const composed = createNodeToolBridge<ToolResult>({
    files: files as unknown as ComposableToolBridge<ToolResult>,
    extras: [shell, todo, output].filter(Boolean) as unknown as ComposableToolBridge<ToolResult>[],
  });

  /*
   * `run_command` 的显示名/风险在 web 侧工具桥里已声明；core 组合器把 meta 透传过来了。
   * 这里额外保险：万一 shell 桥没挂上却仍收到 `run_command`，组合器会走「未配置」失败分支
   * ——比静默成功安全（后者等于把闸门绕过去真跑命令）。
   */
  void SHELL_TOOL;
  return composed as unknown as ToolBridge;
}
