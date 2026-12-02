/**
 * 本地智能体强类型事件协议（P1-A / 文档01 方向一）。
 *
 * 红线：本协议**只走本地**（桌面主进程 ↔ 渲染进程 IPC、CLI stream-json、
 * 加密 SessionLog）。云端 WebSocket 仍只保留 `schemas.ts` 里的
 * `agent_chunk / agent_finish / agent_error` 密文信封，服务端零明文可见。
 *
 * 事件带单调 `seq`：宿主一次序列锁内返回 `{snapshotItems, pendingApprovals, lastSeq}`，
 * UI 只订阅 `seq > lastSeq` 的增量，消除历史/实时流之间的丢失窗口。
 */
import { z } from "zod";

export const ThreadIdSchema = z.string().min(1).brand<"ThreadId">();
export const TurnIdSchema = z.string().min(1).brand<"TurnId">();
export const ItemIdSchema = z.string().min(1).brand<"ItemId">();
export type ThreadId = z.infer<typeof ThreadIdSchema>;
export type TurnId = z.infer<typeof TurnIdSchema>;
export type ItemId = z.infer<typeof ItemIdSchema>;

/** 协议信封公共字段：threadId/turnId/itemId + 单调 seq + 可选进度标志。 */
export const AgentEnvelopeSchema = z.object({
  threadId: ThreadIdSchema,
  turnId: TurnIdSchema,
  seq: z.number().int().nonnegative(),
  createdAt: z.string().optional(),
  /** true = 这条只是增量提示，UI 可以合并/丢弃，不影响最终 item 状态。 */
  optionalProgress: z.boolean().optional(),
});

const itemBase = {
  itemId: ItemIdSchema,
  threadId: ThreadIdSchema,
  turnId: TurnIdSchema,
  seq: z.number().int().nonnegative(),
};

/** TurnItem 联合体：一轮里发生的全部可恢复事件实体。 */
export const TurnItemSchema = z.discriminatedUnion("type", [
  z.object({ ...itemBase, type: z.literal("userMessage"), text: z.string() }),
  z.object({
    ...itemBase,
    type: z.literal("agentMessage"),
    text: z.string(),
    phase: z.enum(["commentary", "final"]),
  }),
  z.object({ ...itemBase, type: z.literal("reasoning"), text: z.string() }),
  z.object({ ...itemBase, type: z.literal("plan"), text: z.string() }),
  z.object({
    ...itemBase,
    type: z.literal("toolCall"),
    name: z.string().min(1),
    arguments: z.string(),
    status: z.enum(["pending", "running", "ok", "error", "denied", "unknown"]),
    result: z.string().optional(),
  }),
  z.object({
    ...itemBase,
    type: z.literal("fileChange"),
    path: z.string().min(1),
    before: z.string().optional(),
    after: z.string().optional(),
    added: z.number().int().nonnegative().optional(),
    removed: z.number().int().nonnegative().optional(),
  }),
  z.object({
    ...itemBase,
    type: z.literal("commandExecution"),
    command: z.string(),
    exitCode: z.number().int().nullable().optional(),
    output: z.string().optional(),
  }),
  z.object({
    ...itemBase,
    type: z.literal("mcpToolCall"),
    server: z.string().min(1),
    name: z.string().min(1),
    arguments: z.string(),
    result: z.string().optional(),
  }),
  z.object({
    ...itemBase,
    type: z.literal("subagentTask"),
    agentId: z.string().min(1),
    prompt: z.string(),
    status: z.enum(["queued", "running", "done", "failed", "lost"]),
  }),
  z.object({
    ...itemBase,
    type: z.literal("contextCompaction"),
    /** 压缩边界：恢复时从这里之后开始回放，避免全量重放卡顿。 */
    summary: z.string(),
    firstSeq: z.number().int().nonnegative(),
    lastSeq: z.number().int().nonnegative(),
  }),
]);
export type TurnItem = z.infer<typeof TurnItemSchema>;

/** 单向事件流：所有通知都有全局单调 seq，delta 带 optionalProgress。 */
export const AgentNotificationSchema = z.discriminatedUnion("type", [
  z.object({
    ...AgentEnvelopeSchema.shape,
    type: z.literal("turn/started"),
    input: z.string(),
  }),
  z.object({
    ...AgentEnvelopeSchema.shape,
    type: z.literal("item/started"),
    item: TurnItemSchema,
  }),
  z.object({
    ...AgentEnvelopeSchema.shape,
    type: z.literal("item/delta"),
    itemId: ItemIdSchema,
    delta: z.string(),
  }),
  z.object({
    ...AgentEnvelopeSchema.shape,
    type: z.literal("item/completed"),
    item: TurnItemSchema,
  }),
  z.object({
    ...AgentEnvelopeSchema.shape,
    type: z.literal("turn/diffUpdated"),
    path: z.string().min(1),
    added: z.number().int().nonnegative(),
    removed: z.number().int().nonnegative(),
  }),
  z.object({
    ...AgentEnvelopeSchema.shape,
    type: z.literal("turn/compacted"),
    item: TurnItemSchema,
  }),
  z.object({
    ...AgentEnvelopeSchema.shape,
    type: z.literal("turn/completed"),
    status: z.enum(["ok", "error", "aborted"]),
    summary: z.string().optional(),
  }),
]);
export type AgentNotification = z.infer<typeof AgentNotificationSchema>;

/** 宿主向 UI 挂起的请求：审批 / 追问 / MCP elicitation。 */
export const AgentServerRequestSchema = z.discriminatedUnion("type", [
  z.object({
    ...AgentEnvelopeSchema.shape,
    type: z.literal("approval/request"),
    requestId: z.string().min(1),
    name: z.string().min(1),
    arguments: z.string(),
    reason: z.string().optional(),
  }),
  z.object({
    ...AgentEnvelopeSchema.shape,
    type: z.literal("userInput/request"),
    requestId: z.string().min(1),
    question: z.string().min(1),
  }),
  z.object({
    ...AgentEnvelopeSchema.shape,
    type: z.literal("mcp/elicitation"),
    requestId: z.string().min(1),
    server: z.string().min(1),
    message: z.string().min(1),
  }),
]);
export type AgentServerRequest = z.infer<typeof AgentServerRequestSchema>;

/** 原子重连：单次序列锁内返回快照 + 挂起请求 + lastSeq。 */
export const SendThreadResumeResponseSchema = z.object({
  ok: z.literal(true),
  threadId: ThreadIdSchema,
  snapshotItems: z.array(TurnItemSchema),
  pendingApprovals: z.array(AgentServerRequestSchema),
  lastSeq: z.number().int().nonnegative(),
});
export type SendThreadResumeResponse = z.infer<typeof SendThreadResumeResponseSchema>;

/** Surface 遮蔽投影：压缩/裁剪只追加 replace 事件，审计日志永不改写。 */
export const SurfaceReplaceSchema = z.object({
  type: z.literal("surfaceReplace"),
  threadId: ThreadIdSchema,
  turnId: TurnIdSchema,
  itemId: ItemIdSchema,
  fromSeq: z.number().int().nonnegative(),
  toSeq: z.number().int().nonnegative(),
  maskedText: z.string(),
});
export type SurfaceReplace = z.infer<typeof SurfaceReplaceSchema>;

/** CLI `--output-format stream-json` 与本地 IPC 共用的顶层包络。 */
export const AgentStreamEnvelopeSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("notification"), payload: AgentNotificationSchema }),
  z.object({ kind: z.literal("request"), payload: AgentServerRequestSchema }),
  z.object({ kind: z.literal("resume"), payload: SendThreadResumeResponseSchema }),
]);
export type AgentStreamEnvelope = z.infer<typeof AgentStreamEnvelopeSchema>;
