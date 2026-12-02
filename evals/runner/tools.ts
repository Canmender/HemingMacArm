/**
 * 评测用的工具桥：真实 `fileEdit` 工具 + 真实 `todo_write` + 用例声明的假工具。
 *
 * 为什么要「真文件工具 + 假外部工具」：
 * - 文件链路是 P0 要度量的对象（补丁、越界、自恢复），必须跑真实实现；
 * - MCP / 记忆 / 技能在确定性模式下连真实服务不可行，用 `fake_tools` 声明返回值，
 *   只验证「编排层有没有把工具调起来、结果有没有进上下文」。
 *
 * 组合逻辑本身（假工具优先 → 按桥声明的名字分发 → 未配置就明确失败）已下沉到
 * `@heming/agent-core` 的 `bridge/nodeToolBridge.ts`（SPEC §3.4.1）：CLI 与评测
 * 共用同一套分发规则，这里只负责「把哪些真桥接进来」这件评测特有的事。
 */

import { createNodeToolBridge, type ComposableToolBridge } from "@heming/agent-core";
import type { ToolBridge } from "../../packages/web/src/lib/agentStream.js";
import type { FileRoot } from "../../packages/web/src/lib/fileEdit/paths.js";
import type { FileFsBridge } from "../../packages/web/src/lib/fileEdit/bridge.js";
import { buildFileToolBridge } from "../../packages/web/src/lib/fileEdit/tools.js";
import { buildTodoToolBridge } from "../../packages/web/src/lib/todo/tool.js";
import { buildToolOutputBridge } from "../../packages/web/src/lib/spill/tool.js";
import { buildShellToolBridgeIfAvailable } from "../../packages/web/src/lib/shell/tool.js";
import { createEvalShellBridge } from "./shellBridge.js";
import type { FakeTool } from "./types.js";

type ToolResult = Awaited<ReturnType<ToolBridge["execute"]>>;

export interface EvalToolBridgeOptions {
  bridge: FileFsBridge;
  roots: () => FileRoot[];
  outOfRoot: () => "ask" | "reject";
  fakeTools?: FakeTool[];
  /**
   * 给了会话 id 才挂真实的 `todo_write`（d.163）。
   *
   * 为什么：清单终态只能从真实 store 读出来断言；用 `fake_tools` 代替的话，
   * `todo_state` 断言的永远是假工具的返回，测不到「清单到底写没写进去」。
   */
  conversationId?: string;
  /**
   * 为 true 时挂真实的 `run_command`（d.165）。
   *
   * 为什么默认不挂：`run_command` 的风险是 `danger`，确定性闸门默认拒绝它；
   * 给所有用例都挂上会改变工具清单与提示词（基线被无关改动带偏），
   * 也让「本来不该跑命令的用例」多一个可能被误用的入口。
   * 声明 `shell: true` 的用例还要配合 `allow_danger: true` 才会被闸门放行。
   */
  shell?: boolean;
  /** P0-B：是否开启 Read-Before-Edit CAS（按用例声明，避免带偏既有基线）。 */
  enableCas?: boolean;
}

/** 组合出本轮可用的工具桥。 */
export function createEvalToolBridge(options: EvalToolBridgeOptions): ToolBridge {
  const files = buildFileToolBridge({
    bridge: options.bridge,
    roots: options.roots,
    outOfRoot: options.outOfRoot,
    ...(options.enableCas ? { enableCas: true } : {}),
  });

  // `todo_write` 只在用例声明了会话 id 时才挂（没挂的用例工具清单保持原样，
  // 不会因为「评测顺带多一件工具」而改变既有用例的提示词与轮次）。
  const todo = options.conversationId ? buildTodoToolBridge({ conversationId: options.conversationId }) : null;
  // d.181：长输出截断后的「再读」工具在真实运行里始终注入，评测也必须一致，
  // 否则「spill handle + tool_output_read」这条链在评测里根本不存在。
  const output = buildToolOutputBridge();

  // `run_command` 只在用例声明 `shell: true` 时挂（同上：不改变既有用例的工具清单）。
  const shell = options.shell
    ? buildShellToolBridgeIfAvailable({
        bridge: createEvalShellBridge({ roots: options.roots }),
        roots: options.roots,
      })
    : null;

  // 挂载顺序：文件工具 → 假工具 → shell → todo → output（与 d.163/d.165/d.181 的基线口径一致）。
  const composed = createNodeToolBridge<ToolResult>({
    files: files as unknown as ComposableToolBridge<ToolResult>,
    fakeTools: options.fakeTools,
    extras: [shell, todo, output].filter(Boolean) as unknown as ComposableToolBridge<ToolResult>[],
  });
  return composed as unknown as ToolBridge;
}
