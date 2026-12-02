import { create } from "zustand";
import {
  SYSTEM_AGENT,
  type Agent,
  type Conversation,
  type Message,
  type Workspace,
  type WsServerEvent,
} from "@heming/shared";
import {
  api,
  fetchConversations,
  createAgentConversation,
  fetchMessages,
  reencryptMessage,
  updateConversationTitle,
  deleteConversation as deleteConversationApi,
  fetchWorkspaces,
  addWorkspace as addWorkspaceApi,
  removeWorkspace as removeWorkspaceApi,
  updateConversationWorkspace,
} from "../lib/api.js";
import { listAgents } from "../lib/agentsApi.js";
import type { RouteAttempt } from "../lib/llmClient.js";
import type { DenyCause } from "../lib/hitl/types.js";
import { sealMessage, msgCache, type E2eDeps, type PlainEnvelope } from "../lib/e2eSession.js";
import { localStore } from "../lib/localStore/idb.js";

// —— E2E Task 4：收信解密注入面（store 不 import e2eSession 的 openMessage 实现，
//    由 ChatPage 组装 deps 后经 setOpenHandler 注入——避免渲染层与会话层的循环依赖）——

/** REQ-011：loadMessages 的可选参数（第二参也接受老式 `alive` 回调）。 */
export interface LoadMessagesOptions {
  /** 只要每个会话最近的 N 条；走服务端 `?limit=N`，不再整段拉取后本地切。 */
  limit?: number;
  /** 静默预取：不写 messagesLoading / messagesError（避免首 token 前列表闪骨架）。 */
  silent?: boolean;
  /** 组件卸载/切会话的存活检查，语义同老式第二参。 */
  alive?: () => boolean;
}

/** 解密 handler 的入参：服务端信封（SealedEnvelope 结构）+ 所属会话 id。 */
export interface E2eOpenInput {
  conversationId: string;
  id: string;
  senderId?: string;
  chainKid?: string;
  n?: number;
  cipher: string;
  createdAt?: string;
}

/**
 * 流式事件的 AAD 上下文：chunk 按设计 §5.3（AAD=convId+streamId+index）；
 * error（fix I2）按 errorAad（convId+streamId，每 stream 恰一条）。
 */
export interface E2eStreamCtx {
  streamId: string;
  kind: "chunk" | "error";
  index?: number; // kind=chunk 必带（调用方保证）
}

/** 密文 agent_error 解不开/未注入 handler 时的降级文案（不含错误原文；agentStream 侧 GENERIC_SEAL_FALLBACK 同口径）。 */
export const E2E_ERROR_FALLBACK = "生成出错（内容无法解密）";

/**
 * 解密结果：ok=明文（chaindist 已在 handler 内落链并扫完暂挂）；defer=缺链暂挂（占位
 * 渲染 + pending 等 chaindist 重试）；failed=永久解不开（占位、不重试）；
 * skip=非本机定向/无缓存的重放（不入列）。
 */
export type E2eOpenOutcome =
  | { status: "ok"; plain: PlainEnvelope }
  | { status: "defer" }
  | { status: "skip" }
  | { status: "failed" };

export type E2eOpenHandler = (
  env: E2eOpenInput,
  ctx?: E2eStreamCtx,
) => Promise<E2eOpenOutcome>;

/** 服务端信封消息 → 解密入参（enc=e2e 时 cipher/chainKid/n 由 schema 保证可达）。 */
function toInput(m: Message): E2eOpenInput {
  return {
    conversationId: m.conversationId,
    id: m.id,
    senderId: m.senderId,
    ...(m.chainKid !== undefined ? { chainKid: m.chainKid } : {}),
    ...(m.n !== undefined ? { n: m.n } : {}),
    cipher: m.cipher ?? "",
    createdAt: m.createdAt,
  };
}

/**
 * 密文明文体 → 可渲染消息形态：payload 的 text/file 全部来自密文（服务端库里的
 * payload 恒为 {text:""} 占位），enc 保持 "e2e"（plain 自迁移扫描依赖 enc 判别，
 * 且渲染层据此找 plainById 占位）。
 *
 * d.54：人类 IM 已删除，密文体只剩 text / file 两类正文（mentions/forward/replyTo
 * 随聊天功能一并下线；chaindist/chunk/error 是协议控制帧，不经此函数）。
 */
function toRenderable(m: Message, plain: PlainEnvelope): Message {
  const payload: Message["payload"] = { text: plain.text ?? "" };
  if (plain.file) payload.file = plain.file;
  return { ...m, payload };
}

/** plain 存量消息 → 重封用明文体（自迁移 §7：file > text 判 kind，载荷全带）。 */
function plainOfExisting(m: Message): PlainEnvelope {
  return {
    kind: m.payload.file ? "file" : "text",
    ...(m.payload.text ? { text: m.payload.text } : {}),
    ...(m.payload.file ? { file: m.payload.file } : {}),
  };
}

/** 单条流式生成的打字机状态（key=streamId）。 */
/** 一次工具调用的可视化轨迹（流式时给本机界面看；会话结束后随消息转录保留）。 */
export interface ToolTrace {
  id: string;
  name: string;
  /** 模型给的原始参数 JSON 字符串。 */
  args: string;
  /**
   * 轨迹状态。
   *
   * `denied` 与 `error` 分开：前者是**用户主动拒绝**（工具根本没执行），
   * 后者是工具跑了但失败。混在一起用户会以为「我拒绝了，但它还是跑了」。
   */
  status: "running" | "ok" | "error" | "denied";
  /**
   * 被拒原因（仅 `status === "denied"` 时可能有）。
   *
   * 为什么要落到轨迹里：会话重开后，历史回放要靠它区分「用户拒绝」与
   * 「工作区 hooks 拒绝」——两者对模型的含义完全不同，不能一律写成「用户拒绝」。
   */
  denyCause?: DenyCause;
  /** 工具返回文本（截断由 UI 负责）。 */
  result?: string;
  startedAt: number;
  endedAt?: number;
}

/**
 * 一条消息的转录附加信息（d.126-C）：思考过程 + 工具调用轨迹。
 *
 * 这是**消息转录的一部分**，不是临时 UI 状态：流式收口时把当时的 reasoning/tools
 * 快照写进消息（本机持久化），切走会话、重开、重启后拉历史仍能展开查看。
 * 两个字段都可选——旧消息/旧服务端没有它们，渲染层按「没有」降级，不占位也不崩。
 *
 * 为什么不进服务端消息体：共享 `MessageSchema` 是服务端入库契约（E2E 下正文在密文里、
 * 服务端只见信封），往里加展示字段会同时改服务端与共享 schema；本轮写范围只到本文件，
 * 因此落本机 localStorage（与草稿/滚动位置同层），历史拉取映射时重新贴回消息对象。
 */
export interface MessageTranscript {
  thinking?: string;
  tools?: ToolTrace[];
  /**
   * 分步叙述（d.350）：一次思考 → 一次工具 → 再思考，按发生顺序排好。
   *
   * 之前只有一个 `thinking` 字符串 + 一组 `tools`，渲染层只能「整段思考在上、
   * 整组工具在下」——模型明明是边想边做，界面却把它压成两大块。`steps` 把两者
   * 交错记下来（`kind:"think"` 带那段文字，`kind:"tool"` 带工具 id），渲染时照序输出。
   * 旧消息没有这个字段，渲染层回落到 `thinking` + `tools`，不崩也不丢。
   */
  steps?: TranscriptStep[];
}

/**
 * 一条分步记录：思考段（自带文字）、工具调用（指向 `tools` 里的 id）或回答段。
 *
 * `answer` 只用于**流式展示**（d.4xx 修复「回答之后的调用/思考要排在回答下方」）：
 * 模型在工具轮里边说边做，正文与工具在时间上交错，但 `text` 是单一累加字符串，
 * 旧版式把它整体摆在步骤下方，于是「全部思考/工具在上、全部回答在下」。
 * 把回答按工具分界切成 `answer` 步骤插进时间线，就能按真实先后铺开。
 * 落盘的 `transcript.steps` 沿用 think/tool（收口时不产 answer），历史消息不受影响。
 */
export interface TranscriptStep {
  kind: "think" | "tool" | "answer";
  text?: string;
  toolId?: string;
}

/** 带转录字段的消息：字段可选 ⇒ 与共享 `Message` 结构兼容；运行时才可能带这两个键。 */
export type TranscriptMessage = Message & MessageTranscript;

/* ------------------------------------------------------------------ REQ-021 */

/** 默认分支（没有分支概念的历史消息都归它）。 */
export const DEFAULT_BRANCH_ID = "1";

/**
 * 分叉点之前、两条分支共用的历史消息标记。
 *
 * 这些消息不属于任何单一分支：切到分支 2 时也要看得到，否则新分支的提问
 * 没有上文，用户没法对照「改之前/改之后」。只在 createBranch 里给前缀改标，
 * 消息本身一条不删——分支 1 的快照仍然完整。
 */
export const SHARED_BRANCH_ID = "*";

/** 消息运行时字段：标记它属于哪条分支（与 transcript 一样是本机字段，不进服务端契约）。 */
export type BranchMessage = Message & { branchId?: string };

/** 读一条消息的分支号；旧消息没有字段 → 默认分支 1。 */
export function branchOf(message: Message): string {
  return (message as BranchMessage).branchId ?? DEFAULT_BRANCH_ID;
}

/** 给消息贴分支号；已有标记保持不动（历史回放不能把新分支的旧消息改标）。 */
function tagBranch(message: Message, branchId: string): Message {
  if ((message as BranchMessage).branchId) return message;
  return { ...message, branchId } as Message;
}

/** 一条会话内分支的元数据。 */
export interface ConversationBranch {
  /** 分支号："1" 为原分支，之后按创建顺序递增。 */
  id: string;
  /** 切换器上的 1 基序号。 */
  index: number;
  /** 从哪条用户消息分叉；原分支为 null。 */
  forkFrom: string | null;
  /** 新分支里编辑后提问的消息 id（发出后由 WS 回填补上）。 */
  forkMessageId: string | null;
  /** 编辑后的提问正文（切分支时给对照提示用）。 */
  prompt: string | null;
  /** 编辑重发时带来的附件（原样保留，分支 1 的附件不受影响）。 */
  file: Message["payload"]["file"] | null;
  /** 分叉时原分支的全部消息 id——切回去必须是这些完整历史，一条不少。 */
  originalIds: string[];
  createdAt: string;
}

/** 一个会话的分支注册中心。 */
export interface ConversationBranches {
  branches: ConversationBranch[];
  activeId: string;
}

/** `createBranch` 的入参：只有 forkFrom / prompt 必填。 */
export interface CreateBranchInput {
  convId: string;
  /** 被编辑的那条已发送用户消息。 */
  forkFrom: string;
  prompt: string;
  file?: Message["payload"]["file"];
  /** 分叉瞬间原分支的消息快照 id（由调用方从 plan.original 取得）。 */
  originalIds?: readonly string[];
}

export type CreateBranchResult =
  | { ok: true; branchId: string }
  | { ok: false; reason: string };

/** 当前会话的可见分支号（没有分支注册中心时即默认分支 1）。 */
export function activeBranchId(branches: Record<string, ConversationBranches>, convId: string): string {
  return branches[convId]?.activeId ?? DEFAULT_BRANCH_ID;
}

/**
 * 转录体积上限（防止长工具结果把 localStorage 与消息内存撑爆）。
 *
 * 只用于**持久化/展示**：流式进行中的 `AgentStreamState` 保有全量（实时展示要完整），
 * 收口写消息时才按这里截断。数值按「够用户回看」定，不做无损存档。
 */
export const TRANSCRIPT_LIMITS = {
  /** 思考过程最多保留字符数（约 1.5k 汉字，够回看推理脉络）。 */
  thinkingChars: 3000,
  /** 单条消息最多保留的工具调用条数（多轮长任务只留前 12 次，避免一条消息几十 KB）。 */
  tools: 12,
  /** 单个工具入参最多保留字符数。 */
  argsChars: 400,
  /** 单个工具结果最多保留字符数（长文档/网页抓取结果必须截断）。 */
  resultChars: 800,
  /** 单条消息最多保留的分步记录数（思考段 + 工具，交错计数）。 */
  steps: 40,
} as const;

/** 单会话转录落盘条数上限：超出淘汰最早写入的（等于消息窗口的两倍量级）。 */
export const MAX_TRANSCRIPTS_PER_CONVERSATION = 120;

/** 转录落盘键（REQ-018：统一本地存储，与 E2E msgCache/草稿同层；不是服务端契约）。 */
const TRANSCRIPT_STORAGE_PREFIX = "heming.transcript.";

/** 会话列表每页条数（d.130）：首屏只拉一页，翻到底再续。 */
const CONVERSATIONS_PAGE_SIZE = 30;

const TOOL_STATUSES = new Set<ToolTrace["status"]>(["running", "ok", "error", "denied"]);

/**
 * REQ-018：统一存储门面。同步 API 由启动水合的内存缓存保证，写操作排队异步落盘；
 * 无可用后端时门面自行降级到 localStorage。恒返回存储对象，避免转录读写被打断。
 */
function transcriptStorage(): { getItem(k: string): string | null; setItem(k: string, v: string): void; removeItem(k: string): void } {
  return localStore;
}

/** 单条工具轨迹清洗+截断：形状不合法的条目直接丢弃（防御手改/旧格式 JSON）。 */
function sanitizeToolTrace(raw: unknown): ToolTrace | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== "string" || !r.id) return null;
  if (typeof r.name !== "string" || !r.name) return null;
  const status =
    typeof r.status === "string" && TOOL_STATUSES.has(r.status as ToolTrace["status"])
      ? (r.status as ToolTrace["status"])
      : "error";
  const tool: ToolTrace = {
    id: r.id,
    name: r.name,
    args: typeof r.args === "string" ? r.args.slice(0, TRANSCRIPT_LIMITS.argsChars) : "",
    status,
    startedAt:
      typeof r.startedAt === "number" && Number.isFinite(r.startedAt) ? r.startedAt : 0,
  };
  if (typeof r.result === "string") tool.result = r.result.slice(0, TRANSCRIPT_LIMITS.resultChars);
  if (
    r.denyCause === "user" ||
    r.denyCause === "rule" ||
    r.denyCause === "gate" ||
    r.denyCause === "hook"
  ) {
    tool.denyCause = r.denyCause;
  }
  if (typeof r.endedAt === "number" && Number.isFinite(r.endedAt)) tool.endedAt = r.endedAt;
  return tool;
}

/**
 * 截断/清洗一条转录：空字段丢弃，超长字段截断，空转录返回 undefined。
 * 收口写消息、落盘、读盘三个入口共用（体积上限的唯一口径）。
 */
export function truncateTranscript(t: MessageTranscript | undefined): MessageTranscript | undefined {
  if (!t) return undefined;
  const thinking =
    typeof t.thinking === "string" && t.thinking.trim().length > 0
      ? t.thinking.slice(0, TRANSCRIPT_LIMITS.thinkingChars)
      : undefined;
  const tools: ToolTrace[] = [];
  const rawTools = Array.isArray(t.tools) ? t.tools : [];
  for (const raw of rawTools) {
    if (tools.length >= TRANSCRIPT_LIMITS.tools) break;
    const tool = sanitizeToolTrace(raw);
    if (tool) tools.push(tool);
  }
  const known = new Set(tools.map((tool) => tool.id));
  const steps: TranscriptStep[] = [];
  for (const raw of Array.isArray(t.steps) ? t.steps : []) {
    if (steps.length >= TRANSCRIPT_LIMITS.steps) break;
    if (!raw || (raw.kind !== "think" && raw.kind !== "tool")) continue;
    if (raw.kind === "tool") {
      const toolId = typeof raw.toolId === "string" ? raw.toolId.slice(0, 120) : "";
      // 工具已被 `tools` 上限裁掉时，这一步没有可渲染的内容：跳过，别留空行。
      if (toolId && known.has(toolId)) steps.push({ kind: "tool", toolId });
      continue;
    }
    const text = typeof raw.text === "string" ? raw.text.trim() : "";
    if (text) steps.push({ kind: "think", text: text.slice(0, TRANSCRIPT_LIMITS.thinkingChars) });
  }
  if (!thinking && tools.length === 0 && steps.length === 0) return undefined;
  return {
    ...(thinking ? { thinking } : {}),
    ...(tools.length > 0 ? { tools } : {}),
    ...(steps.length > 0 ? { steps } : {}),
  };
}

/** 读一条消息的转录附加信息：没有（旧消息）返回 undefined。 */
export function transcriptOf(m: Message): MessageTranscript | undefined {
  const t = m as TranscriptMessage;
  if (!t.thinking && !(t.tools && t.tools.length > 0) && !(t.steps && t.steps.length > 0)) return undefined;
  return {
    ...(t.thinking ? { thinking: t.thinking } : {}),
    ...(t.tools && t.tools.length > 0 ? { tools: t.tools } : {}),
    ...(t.steps && t.steps.length > 0 ? { steps: t.steps } : {}),
  };
}

/**
 * 给消息贴上转录字段（返回**新对象**；转录为空则原样返回，保持引用稳定）。
 *
 * 字段挂在运行时对象上，共享 `Message` 类型不变——服务端消息体/WS 帧照旧，
 * 渲染层用 `transcriptOf` 读。旧消息读出来是 undefined，不渲染任何块。
 */
export function withTranscript(m: Message, t: MessageTranscript | undefined): Message {
  const clean = truncateTranscript(t);
  if (!clean) return m;
  return { ...m, ...clean } as TranscriptMessage;
}

/** 落盘条目：id + 转录字段（数组顺序 = 写入顺序，末位最新）。 */
type PersistedTranscriptItem = MessageTranscript & { id: string };

/** 读某会话已落盘的转录条目（清洗后；坏 JSON/坏条目静默跳过）。 */
function readPersistedTranscriptItems(convId: string): PersistedTranscriptItem[] {
  const storage = transcriptStorage();
  if (!storage) return [];
  let raw: string | null = null;
  try {
    raw = storage.getItem(TRANSCRIPT_STORAGE_PREFIX + convId);
  } catch {
    return [];
  }
  if (!raw) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  // 兼容两种形状：裸数组（当前）与 {items:[...]}（旧/外部写入）
  const items = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === "object" && Array.isArray((parsed as { items?: unknown }).items)
      ? ((parsed as { items: unknown[] }).items ?? [])
      : [];
  const out: PersistedTranscriptItem[] = [];
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    const r = item as Record<string, unknown>;
    if (typeof r.id !== "string" || !r.id) continue;
    const clean = truncateTranscript({
      thinking: typeof r.thinking === "string" ? r.thinking : undefined,
      tools: Array.isArray(r.tools) ? (r.tools as ToolTrace[]) : undefined,
      // d.350 分步叙述必须跟着读回来：漏传会让交错时间线（think→tool→think）
      // 在重载后塌回「思考在上、工具在下」；写盘时又会顺手把旧条目的 steps 抹掉。
      steps: Array.isArray(r.steps) ? (r.steps as TranscriptStep[]) : undefined,
    });
    if (clean) out.push({ id: r.id, ...clean });
  }
  return out;
}

/** 把某会话已落盘的转录按消息 id 建索引（loadMessages 历史回放用）。 */
function readPersistedTranscripts(convId: string): Record<string, MessageTranscript> {
  const out: Record<string, MessageTranscript> = {};
  for (const item of readPersistedTranscriptItems(convId)) {
    const { id, ...rest } = item;
    out[id] = rest;
  }
  return out;
}

/** 写一条消息的转录（同 id 覆盖；超单会话上限淘汰最早写入的）。 */
function writePersistedTranscript(
  convId: string,
  messageId: string,
  transcript: MessageTranscript,
): void {
  const storage = transcriptStorage();
  if (!storage) return;
  const items = readPersistedTranscriptItems(convId);
  const at = items.findIndex((x) => x.id === messageId);
  const entry: PersistedTranscriptItem = { id: messageId, ...transcript };
  if (at >= 0) items[at] = entry;
  else items.push(entry);
  const capped = items.slice(-MAX_TRANSCRIPTS_PER_CONVERSATION);
  try {
    storage.setItem(TRANSCRIPT_STORAGE_PREFIX + convId, JSON.stringify(capped));
  } catch {
    // 配额满/隐私模式：转录落盘失败不影响对话本身（当前会话内仍可展开）
  }
}

export interface AgentStreamState {
  agentId: string;
  conversationId: string;
  text: string;
  /** 模型的思考过程（reasoning/thinking 增量累积）；不支持该能力的模型为空。 */
  reasoning?: string;
  /** 本轮发生的工具调用（按发生顺序）。 */
  tools?: ToolTrace[];
  /**
   * 候选链留痕（d.48 路由组，仅本机）：绑路由组且真的换过候选才有内容。
   * 连接名与失败原因是本机口径，**绝不上行**，所以不进消息体、不参与 E2E。
   */
  attempts?: RouteAttempt[];
  status: "streaming" | "error";
  errorMessage?: string;
  /** 最后一次写入（含文本累积/事件到达）的毫秒时间戳；他机流 watchdog 据此判「长时间无响应」。 */
  lastAt: number;
}

/** upsert 补丁：必带归属字段（创建首帧即定 agent/会话），其余字段缺省继承/补默认。 */
export type AgentStreamPatch = Partial<AgentStreamState> &
  Pick<AgentStreamState, "agentId" | "conversationId">;

/** 他机流 agent_error 的「短暂显示」时长（本机流不走此路径——保留供重试）。 */
const REMOTE_ERROR_TTL_MS = 6000;

/**
 * 他机流「无响应」判定阈值（Task 7 watchdog）：距最后一次写入超过此时长仍未收尾
 * （message_new/agent_error）即判为中断，置 error 行——本机流不自动重试，error 行已有手动重试 UI。
 * 取舍：TTFT 或流内间隔超过此值的慢模型会被短暂误报「生成可能已中断」，下个 chunk 到达即自愈
 * （patch 会清掉 errorMessage 并回到 streaming）；60s 对常规对话式生成足够宽松，误报成本可接受。
 */
/** 他机流「长时间没刷新」阈值：watchdog 据此把打字机项判死（60s）。导出给页面挂载清扫用。 */
export const STREAM_STALE_MS = 60_000;
/**
 * `streamOwner` 的回收窗口（毫秒）。
 *
 * 这个标记必须比流项活得久一点：finish 的 `message_new` 先到、`agent_error` 回声后到，
 * 没了它就会把本机流的错误误判成他机流、走自清丢掉重试入口。但一直不删就是按 streamId
 * 只增不删的表（页面开一整天、每轮都留一个键）。120s 远超任何回声延迟。
 */
const STREAM_OWNER_TTL_MS = 120_000;

interface ChatState {
  conversations: Conversation[];
  /** 左栏工作区清单（本机文件夹；「未分组」是隐式组，不在清单里）。 */
  workspaces: Workspace[];
  messages: Record<string, Message[]>;
  /**
   * REQ-021：每个会话的分支注册中心。原分支消息从不删除，新分支消息按 branchId 标记，
   * 切换只是视图过滤。纯客户端能力——服务端仍只有一份消息流。
   */
  branches: Record<string, ConversationBranches>;
  /** 名册全量（GET /api/agents；智能体页列表与编辑弹窗取 owner/description 用）。 */
  agentsRoster: Agent[];
  /** 各会话历史拉取进行中（ChatPage 首屏骨架的数据源；按 convId 分桶防切会话串态）。 */
  messagesLoading: Record<string, boolean>;
  /**
   * 各会话最近一次历史拉取失败原因；成功后清空。
   * 与「真的没有消息」分开，「失败」才给「加载失败 + 重试」。
   */
  messagesError: Record<string, string | null>;
  /** 流式生成打字机项（key=streamId；本机触发端本地累积写入，他机流由 WS 回声累积）。 */
  streaming: Record<string, AgentStreamState>;
  /** 本机发起的流（key=streamId）：自身 agent_chunk 回声跳过，agent_error 走可重试分支。 */
  streamOwner: Record<string, true>;
  /** E2E 解密 handler（ChatPage 注入）：null 时 e2e 收信按占位入列并挂 pending，注入后冲刷。 */
  openHandler: E2eOpenHandler | null;
  /** 已解密明文（convId → msgId → plain）：渲染层据此判 kind（reaction 不画气泡）与占位。 */
  plainById: Record<string, Record<string, PlainEnvelope>>;
  /** 解不开（defer）的 e2e 消息 id：chaindist 到达/重新注入 handler 后重试。 */
  pendingE2e: Record<string, string[]>;
  /**
   * 工作区首帧是否成功拉到过。加载失败时列表就是空的，而空列表原本只渲染
   * 「暂无会话」——把失败说成没数据，用户不知道该重试还是该去建会话。
   */
  workspaceReady: boolean;
  /** 会话列表是否还有下一页（服务端按 limit 返回，等于页大小即「可能有」）。 */
  conversationsHasMore: boolean;
  conversationsLoadingMore: boolean;
  /** 首帧失败原因（服务端/网络错误原文）；成功一次后清空。后台刷新失败不写这里。 */
  workspaceError: string | null;
  loadWorkspace: () => Promise<void>;
  /** 拉左栏工作区清单（失败不抛：工作区是分组装饰，拉不到就退化成「未分组」一组）。 */
  loadWorkspaces: () => Promise<void>;
  /** 加一个工作区（同路径幂等）；成功后刷新清单，失败抛错由调用方提示。 */
  addWorkspace: (path: string) => Promise<void>;
  /** 删工作区（还有会话挂在下面时服务端 409，抛错由调用方提示）。 */
  removeWorkspace: (path: string) => Promise<void>;
  /** 把会话挪到工作区（null = 未分组）；成功后就地更新该会话，不整表刷新。 */
  moveConversation: (convId: string, workspace: string | null) => Promise<void>;
  /** 翻下一页会话（按最近活跃序；没有更多/正在加载时是 no-op）。 */
  loadMoreConversations: () => Promise<void>;
  /** 开智能体一对一会话（幂等，服务端已存在则复用），返回会话 id。 */
  /** 打开/新建与某智能体的会话。fresh=true 时新建一段（同一智能体多段对话）。 */
  openAgent: (
    agentId: string,
    options?: { fresh?: boolean; title?: string; workspace?: string },
  ) => Promise<string>;
  /** 改会话标题（空串 = 清除）；成功后同步本地会话列表，失败抛错由调用方决定是否提示。 */
  renameConversation: (convId: string, title: string) => Promise<void>;
  /** 删除整段会话（服务端删除消息；本地同步移除会话与缓存消息）。 */
  deleteConversation: (convId: string) => Promise<void>;
  loadAgentsRoster: () => Promise<void>;
  appendMessage: (m: Message) => void;
  /** REQ-021：编辑一条已发送的用户消息 → 建分支 2（或更多），并切到新分支。 */
  createBranch: (input: CreateBranchInput) => CreateBranchResult;
  /** REQ-021：切换当前会话的可见分支；不做任何删除，消息全留着。 */
  switchBranch: (convId: string, branchId: string) => void;
  /** 历史消息入列（按 id 与本地独有条目合并；不改动消息的转录字段）。 */
  setMessages: (convId: string, msgs: Message[]) => void;
  /**
   * 从本地消息列表里摘掉几条（d.292，`/rewind` 的对话那一半）：
   * 服务端已经删掉了，这里只做本地镜像，避免刷新前还看得见。
   */
  removeMessages: (convId: string, ids: string[]) => void;
  /**
   * 记录一条消息的转录附加信息（思考过程 + 工具调用轨迹）：
   * 清洗截断后写本机 localStorage（`heming.transcript.<convId>`），
   * 并给内存里同 id 的消息贴上字段——刚收口的回复与历史回放都能展开查看。
   * 旧消息没有转录 → 不调用即不渲染任何块（向后兼容）。
   */
  recordTranscript: (convId: string, messageId: string, transcript: MessageTranscript) => void;
  /**
   * 注入 E2E 解密 handler（ChatPage 挂载时组装 e2eSession 依赖后调用；卸载置 null）。
   * 注入非 null 时冲刷全部 pendingE2e——handler 建立前到达的占位由此补齐。
   */
  setOpenHandler: (fn: E2eOpenHandler | null) => void;
  /**
   * 拉历史并做 E2E 合并（设计 §6 读取顺序）：plain 直通；e2e 信封按「已有明文 → handler
   * 解密 → 占位」落列，chaindist/非本机定向过滤出列表；defer 的 id 挂 pendingE2e。
   * 返回合并后的列表（store 状态同步写入）；alive 为假（组件已卸载/切会话）则不写 store
   * ——晚到的 fetch 结果不得污染新挂载的状态。
   */
  /**
   * REQ-011：第二参既兼容老的 `alive` 回调，也可传选项：
   * `limit` 走服务端窗口化读取（`?limit=N`），`silent:true` 不点亮全局 loading
   * （首 token 前的静默预取不能让列表闪成骨架屏）。
   */
  loadMessages: (
    convId: string,
    options?: (() => boolean) | LoadMessagesOptions,
  ) => Promise<Message[]>;
  /**
   * 断线重连之后的「对齐」（d.300）：拉一次历史，以服务端为准**替换**这一会话的消息，
   * 而不是只做合并。
   *
   * 为什么不能只合并：`/rewind` 与「重答」会在别处删消息，断线期间删掉的几条永远等不到
   * `messages_deleted` 广播；合并语义又会把本地那些「服务端已经没有」的条目保留下来——
   * 结果就是刷新才对齐。这里的规则是：服务端没有、且断线前就在本地的 → 视为已删，摘掉；
   * 拉取期间刚到的（不在断线前的快照里）→ 留下，否则等于吞掉刚收到的回复。
   *
   * `removed` 是这次被摘掉的条数（0 表示本来就一致），供上层决定要不要提示。
   */
  resyncMessages: (
    convId: string,
    alive?: () => boolean,
  ) => Promise<{ ok: boolean; removed: number; kept: number }>;
  /**
   * 存量自迁移（设计 §7）：本会话 `enc:"plain"` 且 `senderId===meId` 的消息逐条
   * sealMessage 重封 → `PUT /api/messages/:id/reencrypt`，**20/s 节流**（首条立即、
   * 后续每条间隔 50ms）。成功后本地替换为服务端返回的 e2e 形态；
   * `attempted`（组件 ref）跨 effect 批次去重，失败条目（含 409 冲突）本挂载不再重试。
   */
  migrateOwnPlain: (
    convId: string,
    members: string[],
    deps: E2eDeps,
    attempted: Set<string>,
    meId: string,
    alive?: () => boolean,
  ) => Promise<void>;
  upsertStream: (id: string, patch: AgentStreamPatch) => void;
  removeStream: (id: string) => void;
  markStreamOwner: (id: string) => void;
  /**
   * 清掉某会话的全部打字机项连同其 streamOwner 键（I1）：ChatPage 新挂载时调用——
   * runsRef 随组件重建必为空，该 convId 下不可能还有进行中流，残留项均为卸载后
   * echo 收不到的孤儿（会一直渲染「生成中」且中断按钮 no-op）。
   */
  clearStreamsForConversation: (convId: string) => void;
  /** 流式三事件收口（chunk/error/message_new{streamId}），由 ChatPage 的 onEvent 转发。 */
  onWsEvent: (e: WsServerEvent) => void;
  /**
   * 他机流 watchdog（Task 7）：扫描 streaming 项，status==="streaming" 且距 lastAt 超过
   * STREAM_STALE_MS 未刷新者置 error（长时间无响应，生成可能已中断）。由 ChatPage 定时器调用。
   */
  sweepStaleStreams: (now: number) => void;
  /**
   * 心跳：把该流的 lastAt 推到 `now`（缺省 Date.now()），让看门狗别再把它当卡死。
   *
   * 只对「存在且仍在 streaming」的流生效：已经收口的流不该被心跳复活；
   * 不存在的 id 直接忽略（回声可能比心跳先到）。
   */
  touchStream: (streamId: string, now?: number) => void;
}

export const useChatStore = create<ChatState>((set, get) => {
  // P2-2：首屏可能有多处（App 挂载 / WS 事件 / 建会话）同时触发 workspace 刷新，
  // 用模块内槽位把「在途的那一次」合并给所有调用方，避免重复 GET。
  let loadingWorkspace: Promise<void> | null = null;
  let loadingWorkspaces: Promise<void> | null = null;

  // —— E2E Task 4 内部辅助（解密结果应用 / pending 重试）——

  /**
   * 解密成功后的入列（替换或追加）：defer 占位 → 明文补齐靠同 id 替换完成。
   * REQ-021：新到的消息贴当前分支；替换既有 id 时沿用原分支，避免解密补齐把分叉消息改标。
   */
  const upsertMessage = (m: Message) => {
    const list = get().messages[m.conversationId] ?? [];
    const i = list.findIndex((x) => x.id === m.id);
    const activeId = get().branches[m.conversationId]?.activeId ?? DEFAULT_BRANCH_ID;
    const tagged = tagBranch(m, i >= 0 ? branchOf(list[i]!) : activeId);
    if (i === -1) {
      set({ messages: { ...get().messages, [m.conversationId]: [...list, tagged] } });
      noteForkMessage(m.conversationId, tagged, branchOf(tagged));
      return;
    }
    const next = [...list];
    next[i] = tagged;
    set({ messages: { ...get().messages, [m.conversationId]: next } });
  };

  /**
   * 新分支的第一条用户消息 id 由服务端 echo（E2E）或本地生成（guest）决定，
   * 建分支时拿不到——第一条用户消息入列时在这里补记，供 UI 在它上面渲染切换器。
   */
  const noteForkMessage = (convId: string, message: Message, branchId: string) => {
    if (message.senderType !== "user") return;
    const registry = get().branches[convId];
    const at = registry?.branches.findIndex((b) => b.id === branchId) ?? -1;
    if (!registry || at < 0 || registry.branches[at]!.forkMessageId !== null) return;
    const branches = [...registry.branches];
    branches[at] = { ...branches[at]!, forkMessageId: message.id };
    set({ branches: { ...get().branches, [convId]: { ...registry, branches } } });
  };

  const recordPlain = (convId: string, msgId: string, plain: PlainEnvelope) => {
    set({
      plainById: {
        ...get().plainById,
        [convId]: { ...(get().plainById[convId] ?? {}), [msgId]: plain },
      },
    });
  };

  const addPending = (convId: string, id: string) => {
    const cur = get().pendingE2e[convId] ?? [];
    if (cur.includes(id)) return;
    set({ pendingE2e: { ...get().pendingE2e, [convId]: [...cur, id] } });
  };

  const dropPending = (convId: string, id: string) => {
    const cur = get().pendingE2e[convId];
    if (!cur?.includes(id)) return;
    set({ pendingE2e: { ...get().pendingE2e, [convId]: cur.filter((x) => x !== id) } });
  };

  /** 重扫全部 defer 占位：chaindist 落链（handler 内已 await sweep）或 handler 重新注入后调用。 */
  const retryPending = async (convId: string): Promise<void> => {
    const h = get().openHandler;
    if (!h) return;
    for (const id of [...(get().pendingE2e[convId] ?? [])]) {
      const m = (get().messages[convId] ?? []).find((x) => x.id === id);
      if (!m) {
        dropPending(convId, id);
        continue;
      }
      try {
        applyOutcome(m, await h(toInput(m)));
      } catch {
        applyOutcome(m, { status: "failed" });
      }
    }
  };

  /** 把一次解密结果落到 store（列表/pending/plainById 的唯一出口）。 */
  const applyOutcome = (m: Message, out: E2eOpenOutcome): void => {
    const convId = m.conversationId;
    if (out.status === "ok") {
      dropPending(convId, m.id);
      recordPlain(convId, m.id, out.plain);
      if (out.plain.kind === "chaindist") {
        // 控制消息不入列；handler 已 await 完暂挂重扫 → 此刻重试占位可直接命中明文缓存
        void retryPending(convId);
        return;
      }
      upsertMessage(toRenderable(m, out.plain));
      return;
    }
    if (out.status === "defer") {
      upsertMessage(m); // 占位入列（渲染层按「enc=e2e 且无明文」显示无法解密）
      addPending(convId, m.id);
      return;
    }
    if (out.status === "failed") {
      dropPending(convId, m.id);
      upsertMessage(m); // 永久失败：占位且不重试
      return;
    }
    // skip：非本机定向 chaindist / 无缓存的重放——不入列、不重试
    dropPending(convId, m.id);
  };

  /**
   * 拉一次历史并解开（d.300）：`loadMessages` 与 `resyncMessages` 的唯一实现，
   * 免得「刷新」和「对齐」两套解密规则慢慢走偏。
   * 失败不写状态（要不要落错误态由调用方决定：重连对齐失败不该弹「加载失败」）。
   */
  const resolveHistory = async (
    convId: string,
    limit?: number,
  ): Promise<{ ok: true; list: Message[]; landed: boolean } | { ok: false; error: string }> => {
    let fetched: Message[];
    try {
      if (limit && limit > 0) {
        // REQ-011：窗口化读取。api.ts 的 fetchMessages 保持老签名不动，
        // 这里直接带查询串调用同一 fetch 面（后端与内存 store 口径一致）。
        fetched = await api<Message[]>(
          `/api/conversations/${convId}/messages?limit=${Math.floor(limit)}`,
        );
      } else {
        fetched = await fetchMessages(convId);
      }
    } catch (err) {
      return { ok: false, error: err instanceof Error && err.message ? err.message : "网络异常" };
    }
    const h = get().openHandler;
    const resolved: Message[] = [];
    let landed = false; // 本次拉取里是否解开了 chaindist（落链 → 需重试占位）
    for (const m of fetched) {
      if (m.enc !== "e2e") {
        resolved.push(m);
        continue;
      }
      const known = get().plainById[convId]?.[m.id];
      if (known) {
        // 缓存优先（§6）：已解密过的信封不再回调 handler
        if (known.kind !== "chaindist") resolved.push(toRenderable(m, known));
        continue;
      }
      if (!h) {
        resolved.push(m); // 未注入：占位 + pending，注入后冲刷
        addPending(convId, m.id);
        continue;
      }
      let out: E2eOpenOutcome;
      try {
        out = await h(toInput(m));
      } catch {
        out = { status: "failed" };
      }
      if (out.status === "ok") {
        recordPlain(convId, m.id, out.plain);
        dropPending(convId, m.id);
        if (out.plain.kind === "chaindist") landed = true;
        else resolved.push(toRenderable(m, out.plain));
      } else if (out.status === "defer") {
        resolved.push(m);
        addPending(convId, m.id);
      } else if (out.status === "failed") {
        resolved.push(m); // 占位（解不开的不进 LLM 提示词，渲染层显示无法解密）
        dropPending(convId, m.id);
      } else {
        dropPending(convId, m.id); // skip → 过滤出列表（非本机 chaindist 等）
      }
    }
    // 历史回放带上转录（d.126-C）：思考/工具轨迹按消息 id 从本机落盘取回并贴到消息对象上。
    // 旧消息/旧会话没有条目 → withTranscript 原样返回，渲染层不渲染任何块（向后兼容）。
    const persistedTranscripts = readPersistedTranscripts(convId);
    return {
      ok: true,
      list: resolved.map((m) => withTranscript(m, persistedTranscripts[m.id])),
      landed,
    };
  };

  return {
  conversations: [],
  messages: {},
  branches: {},
  agentsRoster: [],
  messagesLoading: {},
  messagesError: {},
  streaming: {},
  streamOwner: {},
  openHandler: null,
  plainById: {},
  pendingE2e: {},
  workspaceReady: false,
  workspaces: [],
  conversationsHasMore: false,
  conversationsLoadingMore: false,
  workspaceError: null,
  async loadWorkspace() {
    // 并发合并：同一时刻的多次触发复用同一个 Promise（失败也一起收到）。
    if (loadingWorkspace) return loadingWorkspace;
    const run = (async () => {
      // 首帧才管状态：之后的每次刷新（WS 事件、建会话后）都只更新数据，
      // 失败也保留旧列表——为一次后台刷新失败把整页打回重试态是倒退。
      const first = !get().workspaceReady;
      try {
        // 已有更多页时按当前长度续拉（刷新不能把用户翻出来的历史又缩回一页）。
        const limit = Math.max(CONVERSATIONS_PAGE_SIZE, get().conversations.length);
        const conversations = await fetchConversations({ limit });
        set({
          conversations,
          conversationsHasMore: conversations.length === limit,
          workspaceReady: true,
          workspaceError: null,
        });
      } catch (err) {
        if (first) {
          set({ workspaceError: err instanceof Error && err.message ? err.message : "网络异常" });
        }
        throw err;
      }
    })();
    loadingWorkspace = run;
    try {
      await run;
    } finally {
      loadingWorkspace = null;
    }
  },
  async loadWorkspaces() {
    if (loadingWorkspaces) return loadingWorkspaces;
    const run = (async () => {
      try {
        set({ workspaces: await fetchWorkspaces() });
      } catch {
        // 工作区只是分组装饰：拉不到就把所有会话显示成一组，不打断主流程。
        set({ workspaces: [] });
      }
    })();
    loadingWorkspaces = run;
    try {
      await run;
    } finally {
      loadingWorkspaces = null;
    }
  },
  async addWorkspace(path) {
    try {
      await addWorkspaceApi(path);
    } finally {
      // 幂等 upsert：成功与否都刷新一次，让「同路径已存在」也回到一致状态。
      await get().loadWorkspaces();
    }
  },
  async removeWorkspace(path) {
    await removeWorkspaceApi(path);
    await get().loadWorkspaces();
  },
  async moveConversation(convId, workspace) {
    const updated = await updateConversationWorkspace(convId, workspace);
    set({
      conversations: get().conversations.map((c) =>
        c.id === convId
          ? { ...c, ...(updated.workspace ? { workspace: updated.workspace } : { workspace: undefined }) }
          : c,
      ),
    });
  },
  async loadMoreConversations() {
    const { conversations, conversationsHasMore, conversationsLoadingMore } = get();
    if (!conversationsHasMore || conversationsLoadingMore) return;
    set({ conversationsLoadingMore: true });
    try {
      const page = await fetchConversations({
        limit: CONVERSATIONS_PAGE_SIZE,
        offset: conversations.length,
      });
      const seen = new Set(conversations.map((c) => c.id));
      set({
        conversations: [...conversations, ...page.filter((c) => !seen.has(c.id))],
        conversationsHasMore: page.length === CONVERSATIONS_PAGE_SIZE,
        conversationsLoadingMore: false,
      });
    } catch (err) {
      set({ conversationsLoadingMore: false });
      throw err;
    }
  },
  async openAgent(agentId, options = {}) {
    const conv = await createAgentConversation(agentId, options);
    // 服务端幂等：已存在则返回原会话。这里仍走一次全量刷新而不是就地插入——
    // 就地插入要自己补 unreadCount 等字段，与服务端口径容易漂移。
    await get().loadWorkspace();
    return conv.id;
  },
  async renameConversation(convId, title) {
    const updated = await updateConversationTitle(convId, title);
    // 服务端口径为准（trim/截断在服务端做），本地只替换这一条，避免整表刷新打断正在看的会话。
    set({
      // 空串 = 清除：服务端删掉 title 字段后响应里就没有 title，
      // 这里必须显式写 undefined 才能抹掉本地旧标题（与 moveConversation 的 workspace 同口径）。
      conversations: get().conversations.map((c) =>
        c.id === convId ? { ...c, ...(updated.title ? { title: updated.title } : { title: undefined }) } : c,
      ),
    });
  },
  async deleteConversation(convId) {
    await deleteConversationApi(convId);
    // 本机会话级残留一起清：转录缓存、该会话的流式项与流归属；否则换设备前一直占 localStorage。
    try {
      localStore.removeItem(TRANSCRIPT_STORAGE_PREFIX + convId);
    } catch {
      /* 隐私模式/无 storage：删服务器成功即算成功，本地清不掉不影响结果 */
    }
    // 该会话的打字机项与流归属复用已有清理动作（与 ChatPage 卸载时同一口径）。
    get().clearStreamsForConversation(convId);
    const nextMessages = { ...get().messages };
    delete nextMessages[convId];
    const nextBranches = { ...get().branches };
    delete nextBranches[convId];
    set({
      conversations: get().conversations.filter((c) => c.id !== convId),
      messages: nextMessages,
      branches: nextBranches,
    });
  },
  async loadAgentsRoster() {
    const agentsRoster = await listAgents();
    set({ agentsRoster });
  },
  appendMessage(m) {
    if (m.enc === "e2e") {
      // E2E Task 4：先过注入的解密 handler 再进列表——ok 明文入列 / defer 占位挂起 /
      // failed 占位不重试 / skip 丢弃；handler 未注入（挂载竞态）按占位入列并挂 pending。
      const h = get().openHandler;
      if (!h) {
        upsertMessage(m);
        addPending(m.conversationId, m.id);
        return;
      }
      void h(toInput(m))
        .then((out) => applyOutcome(m, out))
        .catch(() => applyOutcome(m, { status: "failed" }));
      return;
    }
    const list = get().messages[m.conversationId] ?? [];
    if (list.some((x) => x.id === m.id)) return;
    const activeId = activeBranchId(get().branches, m.conversationId);
    const tagged = tagBranch(m, activeId);
    const next = [...list, tagged];
    set({ messages: { ...get().messages, [m.conversationId]: next } });
    noteForkMessage(m.conversationId, tagged, activeId);

  },
  /**
   * REQ-021：编辑已发送的用户消息 → 建派生分支并切过去。
   * 原分支的 id 快照写进 `originalIds`，原消息一条不删；新消息由调用方发出后
   * 经 appendMessage/upsertMessage 自动贴上新分支号。
   */
  createBranch(input) {
    const { convId, forkFrom, prompt } = input;
    const registry = get().branches[convId];
    const existing = registry?.branches ?? [];
    const now = new Date().toISOString();
    const originalIds = input.originalIds
      ? [...input.originalIds]
      : (get().messages[convId] ?? []).map((m) => m.id);
    // 分叉点之前的历史对所有分支可见：把前缀标成共享，而不是复制或删除。
    const forkIndex = (get().messages[convId] ?? []).findIndex((m) => m.id === forkFrom);
    if (forkIndex > 0) {
      const list = get().messages[convId] ?? [];
      const shared = list.map((m, i) =>
        i < forkIndex ? ({ ...m, branchId: SHARED_BRANCH_ID } as Message) : m,
      );
      set({ messages: { ...get().messages, [convId]: shared } });
    }
    const base: ConversationBranch[] = existing.length
      ? existing
      : [
          {
            id: DEFAULT_BRANCH_ID,
            index: 1,
            forkFrom: null,
            forkMessageId: null,
            prompt: null,
            file: null,
            originalIds,
            createdAt: now,
          },
        ];
    const branchId = String(base.length + 1);
    const branch: ConversationBranch = {
      id: branchId,
      index: base.length + 1,
      forkFrom,
      forkMessageId: null,
      prompt,
      file: input.file ?? null,
      originalIds,
      createdAt: now,
    };
    set({
      branches: {
        ...get().branches,
        [convId]: { branches: [...base, branch], activeId: branchId },
      },
    });
    return { ok: true, branchId };
  },
  switchBranch(convId, branchId) {
    const registry = get().branches[convId];
    if (!registry?.branches.some((b) => b.id === branchId) || registry.activeId === branchId) return;
    set({
      branches: {
        ...get().branches,
        [convId]: { ...registry, activeId: branchId },
      },
    });
  },
  setMessages(convId, msgs) {
    // 历史响应落定前可能已有 message_new 入列（fetch 与 WS 交错）：
    // 以历史为底，保留本地独有的条目（按 id 去重，按 createdAt 插回原时间位）
    const previous = get().messages[convId] ?? [];
    const tagsById = new Map(previous.map((m) => [m.id, branchOf(m)]));
    const localOnly = previous.filter((m) => !msgs.some((x) => x.id === m.id));
    const merged = msgs.map((m) => tagBranch(m, tagsById.get(m.id) ?? DEFAULT_BRANCH_ID));
    for (const m of localOnly) {
      const at = merged.findIndex((x) => x.createdAt > m.createdAt);
      if (at === -1) merged.push(m);
      else merged.splice(at, 0, m);
    }
    set({ messages: { ...get().messages, [convId]: merged } });

  },
  removeMessages(convId, ids) {
    if (ids.length === 0) return;
    const list = get().messages[convId] ?? [];
    const drop = new Set(ids);
    const kept = list.filter((m) => !drop.has(m.id));
    // 一条都没少就不写 state：避免无意义的整树重渲染
    if (kept.length === list.length) return;
    set({ messages: { ...get().messages, [convId]: kept } });

  },
  recordTranscript(convId, messageId, transcript) {
    const clean = truncateTranscript(transcript);
    if (!clean) return; // 空转录（既没思考也没工具）不落盘：旧消息没有字段 = 正常状态
    writePersistedTranscript(convId, messageId, clean);
    // 内存里同 id 消息同步贴字段：消息已渲染时（历史回放/他机流收口）展开块立刻可点
    const list = get().messages[convId] ?? [];
    const at = list.findIndex((m) => m.id === messageId);
    if (at === -1) return;
    const next = [...list];
    next[at] = withTranscript(next[at], clean);
    set({ messages: { ...get().messages, [convId]: next } });
  },
  setOpenHandler(fn) {
    set({ openHandler: fn });
    // 注入即冲刷：handler 建立前到达的 e2e 占位（loadMessages/WS 竞态窗口）现在可解
    if (fn) for (const convId of Object.keys(get().pendingE2e)) void retryPending(convId);
  },
  async loadMessages(convId, options) {
    const opts: LoadMessagesOptions =
      typeof options === "function" ? { alive: options } : (options ?? {});
    const alive = opts.alive;
    // A1：加载中/失败是可见状态。只有「加载成功且为空」才该显示「还没有消息」。
    // REQ-011：silent 预取（发消息前的历史窗口）不点亮 loading，否则输入框旁会闪骨架。
    if (!opts.silent) {
      set({
        messagesLoading: { ...get().messagesLoading, [convId]: true },
        messagesError: { ...get().messagesError, [convId]: null },
      });
    }
    const result = await resolveHistory(convId, opts.limit);
    if (!result.ok) {
      // 自己吞异常并落错误（此前直接抛给未 await 的调用方 = unhandled rejection）。
      // 组件卸载/切会话后的晚到失败不写（同下方 alive 口径），但仍把结果返回给调用方。
      if (!opts.silent && (!alive || alive())) {
        set({
          messagesLoading: { ...get().messagesLoading, [convId]: false },
          messagesError: { ...get().messagesError, [convId]: result.error },
        });
      }
      return get().messages[convId] ?? [];
    }
    if (alive && !alive()) return result.list; // 卸载/切会话后晚到：结果返回但不写 store
    get().setMessages(convId, result.list);
    if (!opts.silent) {
      set({
        messagesLoading: { ...get().messagesLoading, [convId]: false },
        messagesError: { ...get().messagesError, [convId]: null },
      });
    }
    if (result.landed) void retryPending(convId);
    return result.list;
  },
  async resyncMessages(convId, alive) {
    // 断线前的本地快照：用来区分「断线前就有、服务端却没有」（= 别处删了）
    // 与「拉取期间刚到的」（= 新消息，不能因为快照里没有就丢掉）。
    const before = new Set((get().messages[convId] ?? []).map((m) => m.id));
    const result = await resolveHistory(convId);
    if (!result.ok) return { ok: false, removed: 0, kept: 0 };
    if (alive && !alive()) return { ok: false, removed: 0, kept: 0 };
    const current = get().messages[convId] ?? [];
    const fetchedIds = new Set(result.list.map((m) => m.id));
    const arrivedDuring = current.filter((m) => !before.has(m.id) && !fetchedIds.has(m.id));
    const removed = current.filter((m) => !fetchedIds.has(m.id) && before.has(m.id)).length;
    // 服务端顺序为准，拉取期间新到的接在后面（它们的 createdAt 本来就更新）
    const next = [...result.list, ...arrivedDuring];
    const changed = removed > 0 || arrivedDuring.length > 0;
    if (changed) set({ messages: { ...get().messages, [convId]: next } });
    if (result.landed) void retryPending(convId);
    return { ok: true, removed, kept: arrivedDuring.length };
  },
  async migrateOwnPlain(convId, members, deps, attempted, meId, alive) {
    const targets = (get().messages[convId] ?? []).filter(
      (m) => m.enc === "plain" && m.senderId === meId,
    );
    let sent = 0;
    for (const m of targets) {
      if (attempted.has(m.id)) continue; // 组件 ref 去重：跨 effect 批次不重复 PUT
      attempted.add(m.id);
      if (sent > 0) await new Promise((r) => setTimeout(r, 50)); // 分批 20/s 防风暴（§7）
      sent += 1;
      try {
        const plain = plainOfExisting(m);
        const ev = await sealMessage({ id: convId, members }, plain, deps);
        if (ev.type !== "send_message" || !ev.cipher) throw new Error("seal 未产出信封");
        const updated = await reencryptMessage(m.id, {
          enc: "e2e",
          cipher: ev.cipher,
          ...(ev.chainKid !== undefined ? { chainKid: ev.chainKid } : {}),
          ...(ev.n !== undefined ? { n: ev.n } : {}),
        });
        if (alive && !alive()) return; // 卸载后晚到：不写本地（服务端已重封，重进走缓存）
        // 本地替换为服务端返回的 e2e 形态：明文本就是自己刚封的——直接记进 plainById
        // 并按明文回填 payload（否则列表会退化成「无法解密」占位；后续 loadMessages
        // 命中 plainById 同样按明文合并，见 §6 缓存优先）。
        recordPlain(convId, updated.id, plain);
        // 同步落明文缓存（§6）：plainById 仅本会话内存——重载后自发消息没有 recv 链，
        // 只能靠 msgCache 的「缓存优先」自解。
        msgCache.append(convId, {
          id: updated.id,
          senderId: updated.senderId,
          at: Date.parse(updated.createdAt) || Date.now(),
          plain,
        });
        upsertMessage(toRenderable(updated, plain));
      } catch {
        // 409（他端已重封）/网络/公钥校验失败：跳过该条继续（attempted 已挡本挂载重试）
      }
    }
  },
  upsertStream(id, patch) {
    const prev = get().streaming[id];
    // 无既有项时用补丁归属字段 + 默认值起底，再整体打补丁（有既有项则在其上合并）
    const base: AgentStreamState = prev ?? {
      agentId: patch.agentId,
      conversationId: patch.conversationId,
      text: "",
      status: "streaming",
      lastAt: Date.now(),
    };
    set({
      streaming: {
        ...get().streaming,
        [id]: { ...base, ...patch },
      },
    });
  },
  removeStream(id) {
    // streamOwner 刻意不立即清理：finish 的 message_new 先到、agent_error 回声后到时，
    // 仍能按本机流归类（置 error 供重试），否则会被误当他机流走去自清。
    const { [id]: _removed, ...rest } = get().streaming;
    set({ streaming: rest });
    // 但也不能永远留着：回声窗口过去后再收，表就不会随会话长度单调上涨。
    setTimeout(() => {
      if (get().streaming[id] || !get().streamOwner[id]) return;
      const { [id]: _gone, ...kept } = get().streamOwner;
      set({ streamOwner: kept });
    }, STREAM_OWNER_TTL_MS);
  },
  markStreamOwner(id) {
    set({ streamOwner: { ...get().streamOwner, [id]: true } });
  },
  clearStreamsForConversation(convId) {
    const { streaming, streamOwner } = get();
    const kept: Record<string, AgentStreamState> = {};
    const removed: string[] = [];
    for (const [id, s] of Object.entries(streaming)) {
      if (s.conversationId === convId) removed.push(id);
      else kept[id] = s;
    }
    if (removed.length === 0) return;
    const keptOwner = { ...streamOwner };
    for (const id of removed) delete keptOwner[id];
    // 只动本 convId 的条目：其他会话的流式项（含他机流）原样保留
    set({ streaming: kept, streamOwner: keptOwner });
  },
  onWsEvent(e) {
    if (e.type === "message_new") {
      // agent_finish 入库后的收口：打字机项移除，正式消息由 ChatPage appendMessage 入列
      if (e.streamId) get().removeStream(e.streamId);
      return;
    }
    /**
     * 消息被删掉了（d.298）：`/rewind` 的对话那一半在另一个窗口/另一台设备上执行了。
     *
     * 只摘本地镜像，不再回打服务端——删除的发起方已经把库改好了，广播只是通知。
     * 按 id 摘是幂等的：同一条广播重放一次也只是白过滤一遍。
     */
    if (e.type === "messages_deleted") {
      get().removeMessages(e.conversationId, e.ids);
      return;
    }
    if (e.type === "agent_chunk") {
      // 本机流已在触发端本地累积（onLocalDelta），回声不再重复 upsert
      if (get().streamOwner[e.streamId]) return;
      if (
        e.cipher !== undefined &&
        e.chainKid !== undefined &&
        e.n !== undefined &&
        e.index !== undefined
      ) {
        // E2E 流式片（设计 §5.3）：按 AAD=convId+streamId+index 解密后累积；
        // 解不开/未注入 handler → 跳过该片不崩（流式容错，finish 的全文信封兜底展示）
        const h = get().openHandler;
        if (!h) return;
        void h(
          {
            conversationId: e.conversationId,
            id: `chunk:${e.streamId}:${e.index}`,
            senderId: e.agentId,
            cipher: e.cipher,
            chainKid: e.chainKid,
            n: e.n,
          },
          { streamId: e.streamId, kind: "chunk", index: e.index },
        )
          .then((out) => {
            if (out.status !== "ok" || out.plain.kind !== "chunk") return;
            const prev = get().streaming[e.streamId];
            get().upsertStream(e.streamId, {
              agentId: e.agentId,
              conversationId: e.conversationId,
              text: (prev?.text ?? "") + (out.plain.text ?? ""),
              status: "streaming",
              lastAt: Date.now(),
              errorMessage: undefined,
            });
          })
          .catch(() => {
            /* 解密异常同「解不开」：跳过该片 */
          });
        return;
      }
      const prev = get().streaming[e.streamId];
      get().upsertStream(e.streamId, {
        agentId: e.agentId,
        conversationId: e.conversationId,
        text: (prev?.text ?? "") + e.text,
        status: "streaming",
        lastAt: Date.now(), // Task 7：累积即刷新，watchdog 以此为「仍有活动」依据
        errorMessage: undefined, // 清掉可能残留的 watchdog 误报（恢复即自愈）
      });
      return;
    }
    if (e.type === "agent_error") {
      const local = !!get().streamOwner[e.streamId];
      /**
       * 中断收口不该再造一个空气泡：触发端先 `finish(partial)`（message_new 已把流项移除、
       * 正式消息入库），随后才补 `agent_error(aborted)`。这时 streaming 里已经没有这一项，
       * 再 `upsertStream` 会以 `text: ""` 起底，界面上就多出一个空白的错误气泡——
       * 用户看到的就是「点中断后冒出来一条空气泡」。
       *
       * 三条同时成立才忽略：本机流、code=aborted、流项已被 finish 收走。
       * provider_error（finish 失败、部分内容没入库）仍然照常显示错误行供重试。
       */
      if (local && e.code === "aborted" && !get().streaming[e.streamId]) return;
      const applyError = (errorMessage: string) => {
        get().upsertStream(e.streamId, {
          agentId: e.agentId,
          conversationId: e.conversationId,
          status: "error",
          errorMessage,
        });
        if (!local) {
          // 他机流失败：短暂显示原因后自清（本机流保留错误行供重试）
          const id = e.streamId;
          setTimeout(() => {
            if (!get().streamOwner[id] && get().streaming[id]?.status === "error") {
              get().removeStream(id);
            }
          }, REMOTE_ERROR_TTL_MS);
        }
      };
      if (e.cipher !== undefined && e.chainKid !== undefined && e.n !== undefined) {
        // 密文错误（fix I2）：正文只在 cipher 里——解密得正文；解不开/未注入 → 通用降级
        // 文案（绝不把密文当正文显示）；code 非敏感明文保留。
        const h = get().openHandler;
        if (!h) {
          applyError(E2E_ERROR_FALLBACK);
          return;
        }
        void h(
          {
            conversationId: e.conversationId,
            id: `err:${e.streamId}`,
            senderId: e.agentId,
            cipher: e.cipher,
            chainKid: e.chainKid,
            n: e.n,
          },
          { kind: "error", streamId: e.streamId },
        )
          .then((out) =>
            applyError(
              out.status === "ok" && out.plain.kind === "error" && typeof out.plain.text === "string"
                ? out.plain.text
                : E2E_ERROR_FALLBACK,
            ),
          )
          .catch(() => applyError(E2E_ERROR_FALLBACK));
        return;
      }
      applyError(e.message); // 明文 legacy（服务端自产 forbidden / 旧端）
      return;
    }
  },
  touchStream(streamId, now) {
    const current = get().streaming[streamId];
    if (!current || current.status !== "streaming") return;
    const at = now ?? Date.now();
    // 只在真的往后走时才写：心跳很密，无事发生就不该触发重渲染。
    if (at <= (current.lastAt ?? 0)) return;
    set({ streaming: { ...get().streaming, [streamId]: { ...current, lastAt: at } } });
  },
  sweepStaleStreams(now) {
    const entries = get().streaming;
    let changed = false;
    const next = { ...entries };
    const selfClear: string[] = [];
    for (const [id, s] of Object.entries(entries)) {
      if (s.status === "streaming" && now - (s.lastAt ?? 0) > STREAM_STALE_MS) {
        next[id] = { ...s, status: "error", errorMessage: "长时间无响应，生成可能已中断" };
        changed = true;
        // 他机流（非本机触发）：无 agent_error 回声来收口，与 agent_error 分支同款短暂显示后自清；
        // 本机流保留 error 行供手动重试（不自清）。
        if (!get().streamOwner[id]) selfClear.push(id);
      }
    }
    if (!changed) return; // 无变更则不写（保引用稳定，不触发多余重渲染）
    set({ streaming: next });
    for (const id of selfClear) {
      setTimeout(() => {
        // 兜底：期间若该流自愈（回到 streaming）或已换归属，则不自清
        if (!get().streamOwner[id] && get().streaming[id]?.status === "error") {
          get().removeStream(id);
        }
      }, REMOTE_ERROR_TTL_MS);
    }
  },
  };
});
