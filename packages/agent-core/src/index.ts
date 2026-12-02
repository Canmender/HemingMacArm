/**
 * `@heming/agent-core` 公共出口。
 *
 * 分层约定（G7 / SPEC §3.4）：
 * - 顶层旧模块（sessionLog / durableInbox / agentCoordination / sandboxPolicy /
 *   ralphLoop / safeEditTransaction）保持原样；
 * - `fileEdit/*`、`hitl/*`、`context/*`、`security/*`、`bridge/*` 是**核心逻辑的下沉目标**：
 *   `packages/web/src/lib/**` 里对应文件已经退化成同路径重导出，CLI 直接从这里取，
 *   跨包相对导入（尤其 `../../../packages/web/src/lib/...` 与 `../../../evals/runner/...`）
 *   因此可以切断。
 *
 * 这些子域全部零 React / DOM / Zustand 依赖；需要 `localStorage`、`window` 桥、
 * IPC 的部分留在宿主（web / cli / desktop）侧，通过 `host.ts` 的注入点或参数传入。
 */

export * from "./sessionLog.js";
export * from "./durableInbox.js";
export * from "./agentCoordination.js";
export * from "./sandboxPolicy.js";
export * from "./ralphLoop.js";
export * from "./safeEditTransaction.js";

/* ── 宿主注入面（storage / 默认根 / 文件桥；core 内不出现 window） ── */
export * from "./host.js";

/* ── 下沉：文件编辑核心 ── */
export * from "./fileEdit/limits.js";
export * from "./fileEdit/types.js";
export * from "./fileEdit/paths.js";
export * from "./fileEdit/parse.js";
export * from "./fileEdit/resolve.js";
export * from "./fileEdit/safety.js";
export * from "./fileEdit/turnDiff.js";
export * from "./fileEdit/argDiff.js";
export * from "./fileEdit/ruleTargets.js";
export * from "./fileEdit/roots.js";
export * from "./fileEdit/remember.js";

/* ── 下沉：HITL 核心 ── */
export * from "./hitl/types.js";
export * from "./hitl/guardian.js";
export * from "./hitl/execPolicy.js";
export * from "./hitl/classify.js";
export * from "./hitl/policy.js";
export * from "./hitl/workspaceRules.js";
export * from "./hitl/gate.js";

/* ── 下沉：上下文预算与缓存分层 ── */
export * from "./context/tokens.js";
export * from "./context/cacheSafeContext.js";

/* ── 下沉：安全核心 ── */
export * from "./security/sensitive.js";
export * from "./security/llmMaskCore.js";

/* ── 下沉：Node 桥 ── */
export * from "./bridge/nodeFsBridge.js";
export * from "./bridge/nodeToolBridge.js";
export * from "./bridge/shellBridgeRunner.js";
