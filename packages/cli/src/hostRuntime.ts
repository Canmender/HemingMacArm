/**
 * CLI 的唯一宿主接缝（HANDOFF §5 P0-2 / G7 SPEC §3.4 后续批次）。
 *
 * 为什么需要这一层：CLI 的无头循环必须与桌面端共用**同一份**运行时真源
 * （`agentStream.ts` 的工具轮次、`llmClient.ts` 的流式契约、`runtimePrompt.ts` 的提示词、
 * `fileEdit/tools.ts` 的工具实现……）。复制一份「简化实现」会让同一个会话在终端和窗口
 * 里表现不同，这是不可接受的。于是这些模块在整体下沉到 `@heming/agent-core` 之前，
 * 只允许在本文件出现一次跨包相对导入；其余 CLI 代码一律从 `./hostRuntime.js` 取。
 *
 * 边界纪律（由 `dependencyBoundary.test.ts` 静态守卫）：
 * - 业务文件不得再写 `../../../packages/web/src/...` 或 `../../desktop/...`；
 * - 已经有 core 真源的模块（paths / ruleTargets / tokens / workspaceRules）不经过这里，
 *   直接 import `@heming/agent-core`，避免把 core 的能力倒挂回 web 路径；
 * - 桌面 shell 模块用 `loadDesktopShellModule()` 惰性装载：需要真的 run_command 时才 require，
 *   避免只跑「解析参数」这类轻量命令也把主进程的命令桥拖进进程。
 */

import { createRequire } from "node:module";
import type { DesktopShellModuleLike } from "@heming/agent-core";

/* ── 会话循环与流式契约 ── */
export {
  CONSECUTIVE_ERROR_FUSE,
  DEFAULT_MAX_ROUNDS,
  MAX_TOOL_ROUNDS,
  runAgentMentions,
} from "../../../packages/web/src/lib/agentStream.js";
export type {
  RunSettled,
  ToolBridge,
  TriggerDeps,
  TurnProgressEvent,
} from "../../../packages/web/src/lib/agentStream.js";
export { streamChat as realStreamChat } from "../../../packages/web/src/lib/llmClient.js";
export type {
  ChatMessage,
  StreamChatOpts,
  ToolCall,
} from "../../../packages/web/src/lib/llmClient.js";
export type { ContextSettings } from "../../../packages/web/src/lib/agentContext/settings.js";
export { countFoldedMessages, prepareHistory } from "../../../packages/web/src/lib/agentContext/history.js";
export type { LlmProfile } from "../../../packages/web/src/store/llm.js";

/* ── 提示词与工具装配 ── */
export { buildAgentContext } from "../../../packages/web/src/lib/agentRuntime/context.js";
export { resolveBasePrompt } from "../../../packages/web/src/lib/agentRuntime/defaultPrompt.js";
export {
  buildRuntimeSection,
  runtimeToolsFromSpecs,
} from "../../../packages/web/src/lib/agentRuntime/runtimePrompt.js";
export { SHELL_TOOL } from "../../../packages/web/src/lib/shell/tool.js";
export { buildFileToolBridge } from "../../../packages/web/src/lib/fileEdit/tools.js";
export { buildTodoToolBridge } from "../../../packages/web/src/lib/todo/tool.js";
export { buildToolOutputBridge } from "../../../packages/web/src/lib/spill/tool.js";
export { buildShellToolBridgeIfAvailable } from "../../../packages/web/src/lib/shell/tool.js";
export type {
  FileFsBridge,
  FileReadResponse,
} from "../../../packages/web/src/lib/fileEdit/bridge.js";
export type { ShellBridge } from "../../../packages/web/src/lib/shell/bridge.js";

/* ── 项目约定、斜杠命令与 HITL 钩子 ── */
export {
  CUSTOM_COMMANDS_DIR,
  CUSTOM_COMMAND_NAME_RE,
  commandNameOf,
  parseCustomCommands,
} from "../../../packages/web/src/lib/agentRuntime/customCommands.js";
export type {
  CustomCommand,
  CustomCommandSource,
} from "../../../packages/web/src/lib/agentRuntime/customCommands.js";
export {
  collectProjectRules,
  MAX_PROJECT_RULE_CHARS,
  MAX_PROJECT_RULES_TOTAL_CHARS,
  PROJECT_RULES_HEADING,
  PROJECT_RULE_FILES,
} from "../../../packages/web/src/lib/agentRuntime/projectRules.js";
export type { CollectedProjectRules } from "../../../packages/web/src/lib/agentRuntime/projectRules.js";
export {
  buildHookPayload,
  hookDeniedText,
  interpretHookResult,
  interpretPostHookResult,
  matchHooks,
  MAX_TOOL_HOOKS,
  parseHooksConfig,
  postHookNoteText,
  TOOL_HOOKS_CONFIG_REL,
  TOOL_HOOKS_TMP_REL,
} from "../../../packages/web/src/lib/hitl/hooks.js";
export type {
  ToolHookDecision,
  ToolHookPayload,
  ToolHookRule,
  ToolPostHookNote,
} from "../../../packages/web/src/lib/hitl/hooks.js";

/* ── 记忆文本工具（尚未下沉 core 的纯函数） ── */
export { clipCodePoints } from "../../../packages/web/src/lib/memory/extract.js";
export { tokenize } from "../../../packages/web/src/lib/memory/tokenize.js";

/* ── 桌面命令桥：惰性装载，且只在这里写死相对路径 ── */
const requireDesktop = createRequire(import.meta.url);

export function loadDesktopShellModule(): DesktopShellModuleLike {
  return requireDesktop("../../desktop/shell-run.js") as DesktopShellModuleLike;
}
