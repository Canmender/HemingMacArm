import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { SYSTEM_AGENT, SYSTEM_AGENT_ID } from "@heming/shared";
import type {
  User,
  Message,
  Conversation,
  Agent,
  SharedFileMeta,
  MessageEnvelope,
  E2eDeviceKeys,
  Workspace,
  TeamActivity,
  TeamActivityInput,
  TeamUsageInput,
  TeamItemStatus,
  TeamTaskPriority,
  TeamMemberRole,
  TeamPlanItem,
  TeamTask,
  TeamTaskBagFile,
  TeamTaskComment,
  TeamEvent,
  TeamTaskReviewState,
  TeamWorkspaceSnapshot,
  TeamBrief,
  WorkspaceTeam,
  TeamKnowledgeDoc,
  TeamDirectoryEntry,
  TeamJoinRequest,
  JoinRequestStatus,
} from "@heming/shared";
import { sortTeamBriefMembers, summarizeTeamTasks } from "./teamCounts.js";
import { clipByCodePoints } from "./textClip.js";
import { openDb } from "./db.js";
import { withStatementCache } from "./statementCache.js";

/** 服务端存的一行团队用量（聚合前）：只有白名单维度与数字。 */
export interface TeamUsageRow {
  actorId: string;
  /** 自然日 YYYY-MM-DD（客户端本地日）。 */
  date: string;
  model: string;
  /** 已上报 token 合计；null = 未上报（不是 0）。 */
  tokens: number | null;
  unreported: number;
  /** 连接名快照（用户自命名，白名单字段）。 */
  connections: string[];
}

/** reencryptMessage 结果：ok 携更新后消息；否则三态 reason（app 层映射 404/403/409）。 */
export type ReencryptResult =
  | { ok: true; message: Message }
  | { ok: false; reason: "not_found" | "forbidden" | "conflict" };

/* ───────────────────────── REQ-011 历史消息分页 ───────────────────────── */

/** 单页硬上限：`?limit=999999` 不能把整段会话一次性拉进内存。 */
export const MAX_MESSAGES_PER_PAGE = 500;

/**
 * `listMessages` 的第二个参数：兼容老的「数字 limit」，同时支持游标。
 * `before` 是消息 id——返回该条**之前**（不含它自己）的消息，按时间升序。
 */
export interface ListMessagesOptions {
  limit?: number;
  before?: string;
}

/** 内存版与 sqlite 版共用的入参归一化，保证两条实现口径严格一致。 */
export function normalizeListMessages(
  options?: number | ListMessagesOptions,
): { limit?: number; before?: string } {
  if (typeof options === "number") return { limit: options };
  if (!options) return {};
  const raw = options.limit;
  const limit =
    typeof raw === "number" && Number.isFinite(raw) && raw > 0
      ? Math.min(Math.floor(raw), MAX_MESSAGES_PER_PAGE)
      : undefined;
  return {
    ...(limit !== undefined ? { limit } : {}),
    ...(typeof options.before === "string" && options.before
      ? { before: options.before }
      : {}),
  };
}

/* ───────────────────────── d.92 团队工作台：入参与返回值 ───────────────────────── */

/** 建团队入参（schema 已校验；Store 只做语义，不重复校验长度）。 */
export interface WorkspaceTeamCreateInput {
  name: string;
  goal?: string;
}

/** 改团队入参：只带要改的字段。 */
export interface WorkspaceTeamUpdateInput {
  name?: string;
  goal?: string;
}

export interface TeamPlanCreateInput {
  title: string;
  detail?: string;
  orderIndex?: number;
}

export interface TeamPlanUpdateInput {
  title?: string;
  detail?: string;
  status?: TeamItemStatus;
  orderIndex?: number;
}

export interface TeamTaskCreateInput {
  title: string;
  detail?: string;
  planId?: string | null;
  assigneeId?: string | null;
  dueAt?: string | null;
  attachmentFileId?: string | null;
  todoGroupId?: string | null;
  todoGroupTitle?: string;
  bagFiles?: TeamTaskBagFile[];
  /** 优先级（d.268）：不填 = 普通。 */
  priority?: TeamTaskPriority;
  /** 前置任务 id（d.255）：同团队任务，最多 5 个，不能成环。 */
  blockedBy?: string[];
  /** 文档02 P1：验收标准 / 边界 / 关联知识文档。 */
  acceptanceCriteria?: string;
  constraints?: string;
  knowledgeDocIds?: string[];
}

/** 批量建任务的一条（文档02 §5.1）；dependsOn 指向同批 tempId 或已存在的任务 id。 */
export interface TeamTaskBatchItem extends TeamTaskCreateInput {
  tempId?: string;
  dependsOn?: string[];
}

export interface TeamTaskUpdateInput {
  title?: string;
  detail?: string;
  planId?: string | null;
  assigneeId?: string | null;
  status?: TeamItemStatus;
  /** 优先级（d.268）：调整轻重缓急。 */
  priority?: TeamTaskPriority;
  dueAt?: string | null;
  attachmentFileId?: string | null;
  todoGroupId?: string | null;
  todoGroupTitle?: string;
  bagFiles?: TeamTaskBagFile[];
  /** 交付结论（d.252）：完成时写「做成什么样、怎么验证的」；不要拿它覆盖 detail。 */
  result?: string;
  /** 前置任务 id（d.255）：整体替换；空数组 = 清空依赖。 */
  blockedBy?: string[];
  /** 退回原因（d.261）：assigneeId 传 null 时一起落库，说明为什么做不了。 */
  returnNote?: string;
  /** 最新进展（d.262）：空串 = 清空。 */
  progress?: string;
  /** 催办（d.265）：true = 记一次催办；只能催别人名下、还没完成的任务。 */
  nudge?: boolean;
  /** 验收（d.272）：approve = 通过；changes = 打回重做（必须带 reviewNote）。 */
  review?: "approve" | "changes";
  /** 验收意见（d.272）：打回时说明要改什么；通过时可留一句认可。 */
  reviewNote?: string;
  /** 文档02 P1：交付自证摘要 / 验收标准 / 边界 / 知识文档引用。 */
  verificationSummary?: string;
  acceptanceCriteria?: string;
  constraints?: string;
  knowledgeDocIds?: string[];
}

/**
 * 系统预设 agent 元数据单一真源：内存注册表与 sqlite agents 表 upsert 共用。
 * 产品决策（单智能体）：全产品唯一内置智能体，元数据从 shared 的 SYSTEM_AGENT 派生，
 * 不再另立字面量；systemPrompt 是部署侧内部字段（sqlite 落 system_prompt 列，永不进 API）。
 */
export const SYSTEM_AGENTS: Record<
  string,
  { name: string; avatar: string | null; description: string; systemPrompt: string }
> = {
  [SYSTEM_AGENT_ID]: {
    name: SYSTEM_AGENT.name,
    avatar: SYSTEM_AGENT.avatar ?? null,
    description: SYSTEM_AGENT.description,
    // 系统提示词是服务端部署侧字段：当前版本为空串（客户端本地提示词不落库）。
    systemPrompt: "",
  },
};

/** 消息全文检索的一条候选（正文原样返回，片段裁剪由 app 层统一做，两实现同一口径）。 */
export interface MessageSearchHit {
  conversationId: string;
  messageId: string;
  senderType: string;
  createdAt: string;
  text: string;
}

/** 消息全文检索结果；`scanned` 是索引候选行数（与线性扫描的「扫过多少条消息」同义）。 */
export interface MessageSearchResult {
  hits: MessageSearchHit[];
  truncated: boolean;
  scanned: number;
}

export interface MessageSearchOptions {
  /** 只在这些会话里搜（调用方已按成员关系与最近活跃收口）；顺序决定命中排序。 */
  conversationIds: string[];
  limit: number;
  /** 最多检查多少条索引候选（对应旧实现的扫描上限，防止极端查询拖住单线程事件循环）。 */
  maxScanned: number;
}

export interface Store {
  /** 持久化文件路径；v2 协同库据此派生同目录的 heming-v2.db（测试内存库为 ":memory:"）。 */
  readonly dbPath?: string;
  createUser(username: string, passwordHash: string, displayName: string): User;
  findUserByUsername(username: string): { user: User; passwordHash: string } | null;
  findUserById(id: string): User | null;
  /**
   * 登录会话：只存 token 的 SHA-256 摘要（原文不落库）。
   * 会话与用户数据同库持久化，服务重启后已登录设备无需重新登录。
   *
   * `expiresAt` 是毫秒时间戳。旧版本升级上来的会话行没有过期时间（null）= 永不过期：
   * 升级不能把已经登录的设备全部踢回登录页（那是比「安全」更糟的可用性事故）。
   */
  addSession(tokenDigest: string, userId: string, expiresAt?: number | null): void;
  /** 按 token 摘要取 userId；不存在或已过期返回 null（过期行顺手删除，避免越积越多）。 */
  sessionUserId(tokenDigest: string): string | null;
  /** 吊销单个会话（登出 / 刷新换票）；存在并删除返回 true。 */
  deleteSession(tokenDigest: string): boolean;
  /** 吊销某用户全部会话（所有设备），返回实际吊销数量。 */
  deleteUserSessions(userId: string): number;
  /** avatar 省略时保留原值。返回新 User 对象（不原地篡改旧引用）。 */
  updateProfile(userId: string, patch: { displayName: string; avatar?: string }): User;
  /**
   * 建智能体一对一会话（幂等，已存在则返回原会话 id）。
   * 产品只有唯一内置智能体：`agentId` 参数仅为旧客户端兼容而保留——**忽略传入值**，
   * 一律挂 `SYSTEM_AGENT_ID`（旧版自建 agent id 静默归一，不报错）。
   */
  createAgentConversation(
    userId: string,
    agentId: string,
    options?: { fresh?: boolean; title?: string; workspace?: string },
  ): { id: string; type: "agent"; agent: Agent };
  listConversations(userId: string): Conversation[];
  /** 改会话标题（空串 = 清除）；调用者需先确认成员身份。返回是否落库。 */
  updateConversationTitle(conversationId: string, userId: string, title: string): boolean;
  /**
   * 把会话挪到工作区（d.147.4.91.11）：`null`/空串 = 未分组。
   * 只改归属，不校验路径是否真实存在（目录可能已被删/移走，那是本机的事）。
   * 调用者需先确认成员身份；非成员返回 false，不存在抛 conversation not found。
   */
  updateConversationWorkspace(
    conversationId: string,
    userId: string,
    workspace: string | null,
  ): boolean;
  /** 左栏工作区清单（不含「未分组」，那是隐式组）；按 updated_at 倒序。 */
  listWorkspaces(userId: string): Workspace[];
  /** 加工作区（同路径幂等，只刷新 updated_at）。 */
  addWorkspace(userId: string, path: string): Workspace;
  /**
   * 删工作区（不删会话）：还有会话挂在该路径下 → 抛 `workspace in use`。
   * 删后会话仍留在左栏，只是重新落回「未分组」——调用方无需逐条搬迁。
   */
  removeWorkspace(userId: string, path: string): void;
  /** 删除整段会话（消息一并删）；非成员 forbidden、不存在 conversation not found。 */
  deleteConversation(conversationId: string, userId: string): void;
  isMember(conversationId: string, userId: string): boolean;
  conversationMemberIds(conversationId: string): string[];
  /** 智能体会话对应的 agent id（非 agent 会话 / 不存在返回 null）。 */
  conversationAgentId(conversationId: string): string | null;
  addMessage(
    conversationId: string,
    senderType: "user" | "agent",
    senderId: string,
    payload: { text: string },
    envelope?: MessageEnvelope,
  ): Message;
  listMessages(conversationId: string, options?: number | ListMessagesOptions): Message[];
  /**
   * 按 id 删掉这段会话里的消息（d.291，`/rewind` 的对话那一半），返回真正删掉的条数。
   *
   * 口径：只认属于这个会话的 id——别的会话的 id、已经删掉的 id 一律静默忽略，
   * 所以同一个请求重复发是幂等的（客户端重试不会删多）。会话不存在 → conversation not found。
   */
  deleteMessages(conversationId: string, ids: string[]): number;
  /**
   * 明文重加密（E2E Task 2，设计 §7）：按 messageId 定位，仅当 sender=userId 且当前
   * enc="plain" 时**原子**替换信封（enc/cipher/chain_kid/n），并在**同一更新内**清掉明文：
   * payload 置 {"text":""} 占位（设计 §1/§7：e2e 消息服务端不留内容，
   * 出站 listMessages 对 e2e 不得再含原文）。三态：
   *   消息不存在 → not_found；senderId≠userId → forbidden（只看本人，不看成员身份）；
   *   enc≠"plain"（已 e2e）→ conflict；成功 → ok + 更新后消息。
   */
  reencryptMessage(
    messageId: string,
    userId: string,
    envelope: { cipher: string; chainKid?: string; n?: number },
  ): ReencryptResult;
  /**
   * 消息正文全文检索（可选能力）：SQLite 实现走 FTS5；内存实现没有索引，返回 null
   * 让调用方回退既有的线性扫描。返回 null 也用于「查询 <3 字符 / FTS 不可用」——
   * 调用方只需判断「有没有加速通道」，不需要知道原因。
   */
  searchMessages(query: string, options: MessageSearchOptions): MessageSearchResult | null;
  /**
   * 登记本人设备公钥（E2E Task 2）：按 (userId, ikEcdh) upsert——同设备再登记覆盖
   * （SPK 轮换），新 ikEcdh 追加设备。userId 恒来自登录态，不做用户存在性校验。
   */
  upsertE2eDevice(userId: string, device: E2eDeviceKeys): void;
  /** 全部已登记设备公钥 { [userId]: devices[] }（GET /api/e2e/keys，登录可读）。 */
  listE2eKeys(): Record<string, E2eDeviceKeys[]>;
  /**
   * 智能体名册：恒为唯一内置智能体（`SYSTEM_AGENT_ID`）的单元素数组。
   * 返回结构不含 system_prompt（部署边界：系统提示词永不进 API）。
   */
  listAgents(): Agent[];
  // —— M4 共享文件（app.ts 内存 Map 迁入 Store 的持久化契约，双实现同语义）——
  /** 落库一个共享文件（元数据 + base64 内容），返回入参 meta。 */
  addFile(meta: SharedFileMeta, contentBase64: string): SharedFileMeta;
  /** 取文件（元数据 + base64 内容）；不存在返回 null。 */
  getFile(id: string): { meta: SharedFileMeta; contentBase64: string } | null;
  getFileBuffer(id: string): { meta: SharedFileMeta; buffer: Buffer; contentHash: string } | null;
  /** 全部共享文件元数据，按 updatedAt 降序。 */
  listFiles(): SharedFileMeta[];
  /** 删除文件；存在并删除成功 true，不存在 false。 */
  deleteFile(id: string): boolean;
  /**
   * 把团队任务的交付物引用摘成 NULL（删共享文件时调用），返回受影响任务数。
   *
   * 不摘就会留下指向已删文件的 `attachment_file_id`：任务卡上的「交付物」永远 404，
   * 而任务本身没有「换附件」入口，用户只能删任务重派。
   */
  detachTeamAttachment(fileId: string): number;
  /** 某用户全部共享文件字节数（size 求和，配额用）。 */
  userFileBytes(ownerUsername: string): number;
  // —— d.54 团队系统：在线活跃与动向（单团队，全站用户即成员）——
  /** 刷新用户最近活跃时间；用户不存在时静默忽略（登录态已保证存在）。 */
  touchUser(userId: string): void;
  /** 全站名册（用户 + 最近活跃）；在线态由调用方叠加，不落库。
   *
   * @deprecated d.54 的「全站一个团队」口径已废弃：名册/动向/用量只在**同队成员**之间可见。
   * 这里保留接口只为兼容既有 Store 契约测试与可能的运维脚本；业务路由请用
   * `listTeamCollaborators(viewerId)`（不再有「陌生注册用户」这层泄漏面）。
   */
  listTeamMembers(): { user: User; lastSeenAt: string | null }[];
  /**
   * 可见名册：viewer 自己 + 与 viewer 至少同属一个工作台团队的成员（去重）。
   *
   * 没有加入任何团队时只返回自己——「还没建团队就看见别的注册用户」正是要修的口径。
   * 排序与 `listTeamMembers` 一致：`lastSeenAt` 倒序、null 排最后、同值按
   * `displayName.localeCompare("zh-Hans-CN")`；在线态仍由 app 层叠加。
   */
  listTeamCollaborators(viewerId: string): { user: User; lastSeenAt: string | null }[];
  /**
   * 写入一条动向摘要。按 (actorId, sourceId) 幂等：
   * 已存在返回 false（skipped），新写入返回 true（inserted）。
   */
  addTeamActivity(actorId: string, input: TeamActivityInput): boolean;
  /**
   * 动向流：排序固定 `occurredAt DESC, id DESC`（两 Store 同语义，同刻用 id 兜底保证确定性）。
   * `before` 为游标时间（严格小于）；给了 `beforeId` 时比较 `(occurredAt, id) < (before, beforeId)`，
   * 使同一时间戳的剩余条目也能翻到（旧客户端只传 `before` = 旧语义）。
   * `actorId` 可过滤；`actorIds` 可把范围限定成「可见成员集合」——它必须参与查询/内存过滤，
   * 不能先按 limit 取一批再过滤（否则同队成员的最新动向会被陌生人的行占掉名额）。
   */
  listTeamActivities(opts?: {
    limit?: number;
    before?: string;
    beforeId?: string;
    actorId?: string;
    actorIds?: string[];
  }): TeamActivity[];
  /** 清空某位成员已上传的动向，返回删除条数。 */
  clearTeamActivities(actorId: string): number;
  /** 某位成员已存的动向条数（写侧上限护栏用；不是分页查询）。 */
  countTeamActivities(actorId: string): number;
  /**
   * 记录「本人最后一次清除动向」的时刻（毫秒），与 `setTeamUsageClearedAt` 同构。
   *
   * 客户端本地也有 `activitiesClearedAt`，但换设备/清 localStorage 就没了；
   * 服务端这份是权威那份：POST 丢弃 `occurredAt <= 清除时刻` 的条目，撤回才对所有设备生效。
   */
  setTeamActivityClearedAt(actorId: string, at: number): void;
  /** 动向清除水位；从未清除过返回 null（不是 0——0 会被当成「1970 年清过一次」）。 */
  getTeamActivityClearedAt(actorId: string): number | null;
  /**
   * 删掉 `occurredAt` 严格小于 `before` 的动向，返回删除条数（保留期清理用）。
   *
   * `occurredAt` 入库前已归一成 UTC ISO 毫秒形态，所以字符串比较就是时间比较；
   * 两实现同语义。默认不启用（只有设了 `HEMING_TEAM_ACTIVITY_RETENTION_DAYS` 才会被调用）。
   */
  purgeTeamActivities(before: string): number;
  // —— ②-3 团队用量：白名单摘要的服务端聚合 ——
  /**
   * 幂等写入一天的聚合用量：同一 `(actorId, date, model)` **覆盖更新**。
   *
   * 客户端上报的是「该日该模型的累计值」，不是增量——所以重复上报同一份数据不会翻倍，
   * 补报/修正也只覆盖那一格。用户不存在时抛 "user not found"（与动向同口径）。
   */
  upsertTeamUsage(actorId: string, input: TeamUsageInput): void;
  /**
   * 区间（自然日闭区间）内全部成员的用量行；排行/本人明细由调用方聚合。
   * `actorIds` 可把范围限定成「可见成员集合」（过滤在查询阶段完成）。
   */
  listTeamUsage(opts: { from: string; to: string; actorIds?: string[] }): TeamUsageRow[];
  /**
   * 删除某位成员已上传的全部用量行，返回删除条数。
   *
   * 关闭共享只停「未来上传」，旧行还留在服务端、人仍出现在排行里——那不是隐私口径。
   * 所以清除必须是一个显式动作（对称团队动向的 `clearTeamActivities`）。
   */
  clearTeamUsage(actorId: string): number;
  /**
   * 记录「该成员最后一次清除本人用量」的时刻（毫秒时间戳）。
   *
   * 为什么服务端也要存：客户端水位只在 localStorage（换设备 / 清缓存就没了），
   * 另一台设备下一轮轮询会把 30 天数据原样传回来，等于没删。这份是权威粗判——
   * 上传侧按 `date < dayKeyUtc(clearedAt)` 丢弃旧日条目（见 app.ts 的 POST 处理）。
   */
  setTeamUsageClearedAt(actorId: string, at: number): void;
  /** 该成员最后一次清除时刻（毫秒）；从未清除过 → null。 */
  getTeamUsageClearedAt(actorId: string): number | null;
  // —— d.92 团队工作台：用户自建团队 / 方案 / 任务（智能体接口预留，权限只在服务端判） ——
  //
  // 权限口径（app 层按此映射状态码，两个实现必须一致）：
  // - 非成员访问团队 → 一律返回 null（app 404「团队不存在」），不泄露团队是否存在；
  // - 成员但不是 owner 做 owner-only 动作 → "forbidden"（app 403）；
  // - 方案/任务：团队成员都能读写（`forbidden` 留在联合类型里给后续按项授权用）。
  /** 我是成员的团队，按 updatedAt 降序（最近有动静的在前）。 */
  listWorkspaceTeams(userId: string): WorkspaceTeam[];
  /** 我所在团队的简报（团队名/我在里面的角色/成员名单），给智能体认人用（d.253）。 */
  listTeamBriefs(userId: string): TeamBrief[];
  /** 团队工作台快照（成员 + 方案 + 任务）；不是成员 / 不存在 → null。 */
  getWorkspaceTeam(teamId: string, userId: string): TeamWorkspaceSnapshot | null;
  getTeamMemberRoster(teamId: string, userId: string): Array<{ userId: string; displayName: string; role: string }> | null;
  getCloudSync(userId: string, scope: string): { payload: string; updatedAt: string } | null;
  putCloudSync(userId: string, scope: string, payload: string): string;
  runInTransaction<T>(fn: () => T): T;
  /** 建团队并把自己写成 owner 成员；返回空快照。 */
  createWorkspaceTeam(ownerId: string, body: WorkspaceTeamCreateInput): TeamWorkspaceSnapshot;
  /** 仅 owner 可改名/改目标；非成员 null，成员非 owner "forbidden"。 */
  updateWorkspaceTeam(
    teamId: string,
    actorId: string,
    body: WorkspaceTeamUpdateInput,
  ): TeamWorkspaceSnapshot | "forbidden" | null;
  /** 仅 owner；级联删除成员/方案/任务。非成员 null，成员非 owner "forbidden"。 */
  deleteWorkspaceTeam(teamId: string, actorId: string): boolean | "forbidden" | null;
  /** 仅 owner 按用户名拉人；用户不存在 "user_not_found"，已在团队 "already_member"。 */
  addWorkspaceMember(
    teamId: string,
    actorId: string,
    username: string,
  ): TeamWorkspaceSnapshot | "forbidden" | "user_not_found" | "already_member" | null;
  /** 仅 owner；不能移除 owner（"owner"）。目标不是成员 → null。 */
  removeWorkspaceMember(
    teamId: string,
    actorId: string,
    targetUserId: string,
  ): TeamWorkspaceSnapshot | "forbidden" | "owner" | null;
  /** 仅 owner 可把成员提升/降级为 manager 或 member；owner 只能通过转让变更。 */
  updateWorkspaceMemberRole(
    teamId: string,
    actorId: string,
    targetUserId: string,
    role: "manager" | "member",
  ): TeamWorkspaceSnapshot | "forbidden" | "owner" | null;
  /**
   * 成员自己退出团队（本人操作，不经 owner 同意）。
   *
   * 为什么要有：被误拉进团队的人没有自救入口，只能求 owner 踢——owner 不在就永久留在别人团队里，
   * 还会继续看到方案与任务。与 `removeWorkspaceMember` 的区别只是「谁发起」。
   *
   * - 非成员 / 团队不存在 → null（app 404「团队不存在」，口径同其它入口）
   * - 调用者就是 owner → "owner"（app 409）：团队不能无主，先转让（transferTeamOwnership）或解散
   * - 成功：删成员行 + 把指派给他的任务解绑为「待认领」+ 刷 updated_at，**同一事务**
   *   （否则半截态 = 人已退出、任务还指着一个非成员，正是 removeWorkspaceMember 要避免的非法引用）
   */
  leaveWorkspaceTeam(teamId: string, userId: string): TeamWorkspaceSnapshot | "owner" | null;
  /**
   * 转让队长（仅当前 owner）。
   *
   * 为什么要有：owner 换号 / 离职后，团队没有任何人能做 owner-only 动作（改名、加成员、删团队），
   * 也没人能移除 owner——团队永久僵尸。转让是唯一的交接口子。
   *
   * - 非成员 / 团队不存在 → null（app 404「团队不存在」）
   * - 成员但不是 owner → "forbidden"（app 403）
   * - 目标不是该团队成员 → "not_member"（app 400）——不能把团队交给外人
   * - 成功：teams.owner_id 改目标 + 两人 role 互换（原 owner 降为 member）+ 刷 updated_at，同一事务
   */
  transferTeamOwnership(
    teamId: string,
    actorId: string,
    targetUserId: string,
  ): TeamWorkspaceSnapshot | "forbidden" | "not_member" | null;
  /** 新建方案项（成员可写）；plan 不存在 "not_found"。 */
  createTeamPlan(
    teamId: string,
    actorId: string,
    body: TeamPlanCreateInput,
  ): TeamPlanItem | "forbidden" | "not_found" | null;
  updateTeamPlan(
    teamId: string,
    planId: string,
    actorId: string,
    body: TeamPlanUpdateInput,
  ): TeamPlanItem | "forbidden" | "not_found" | null;
  deleteTeamPlan(teamId: string, planId: string, actorId: string): boolean | "forbidden" | "not_found";
  /**
   * 新建任务（成员可写）。校验两类引用：
   * - assigneeId 必须是团队成员 → "assignee_not_member"（app 400）
   * - planId 必须属于该团队 → "plan_not_found"（app 400）
   */
  createTeamTask(
    teamId: string,
    actorId: string,
    body: TeamTaskCreateInput,
  ):
    | TeamTask
    | "forbidden"
    | "not_found"
    | "not_leader"
    | "assignee_not_member"
    | "plan_not_found"
    | "blocker_not_found"
    | "blocker_cycle"
    | null;
  /**
   * 批量建任务（文档02 §5.1）：事务内解析 tempId → 真实 id、拓扑校验无环，任一失败整批回滚。
   * 错误返回值与 createTeamTask 同语义，另加 "duplicate_temp_id" / "unknown_dependency"。
   */
  createTeamTasksBatch(
    teamId: string,
    actorId: string,
    items: readonly TeamTaskBatchItem[],
  ):
    | { tasks: TeamTask[] }
    | "forbidden"
    | "not_found"
    | "not_leader"
    | "assignee_not_member"
    | "plan_not_found"
    | "blocker_not_found"
    | "blocker_cycle"
    | "duplicate_temp_id"
    | "unknown_dependency"
    | null;
  /** 改任务（成员可写）；任务不存在 "not_found"；引用校验同 createTeamTask。 */
  updateTeamTask(
    teamId: string,
    taskId: string,
    actorId: string,
    body: TeamTaskUpdateInput,
  ):
    | TeamTask
    | "forbidden"
    | "not_found"
    | "not_leader"
    | "assignee_not_member"
    | "plan_not_found"
    | "blocker_not_found"
    | "blocker_cycle"
    | "not_nudgeable"
    | "not_reviewable"
    | "done_locked"
    | null;
  deleteTeamTask(teamId: string, taskId: string, actorId: string): boolean | "forbidden" | "not_found";
  /**
   * 派到我名下、还没完成的任务（跨团队聚合，截止近的在前）。
   * 让队员的智能体一开口就知道「团队里有什么活儿派给我」。
   */
  listAssignedTeamTasks(userId: string): {
    teamId: string;
    teamName: string;
    task: TeamTask;
    /** 还没完成的前置任务（d.255）：非空说明这条活儿现在还不该开始。 */
    openBlockers: { id: string; title: string }[];
  }[];
  /**
   * 我所在团队里「还没人认领」的活（d.260）。
   *
   * 派活时把负责人留空 = 等认领，但此前只有团队页能看到：队员的智能体只知道派到自己名下的，
   * 于是这类活容易一直挂着。这里只返回**我所在团队**的未认领任务（同团队是前提，别人的团队与我无关），
   * 形状与 listAssignedTeamTasks 一致，面板与提示词复用同一套渲染。
   */
  listClaimableTeamTasks(userId: string): {
    teamId: string;
    teamName: string;
    task: TeamTask;
    openBlockers: { id: string; title: string }[];
  }[];
  /** 任务讨论（d.271）：一条任务下的留言，按时间从早到晚。 */
  /** 团队动态（d.273）：只追加；按团队裁剪，返回按时间倒序。 */
  addTeamEvent(event: TeamEvent): void;
  listTeamEvents(teamId: string, limit?: number, taskId?: string | null): TeamEvent[];
  listTeamTaskComments(teamId: string, taskId: string): TeamTaskComment[];
  /**
   * 追加一条讨论（d.271）。
   *
   * 与 progress 的区别：progress 是「最新进展」覆盖式的一条；讨论是追加的时间线，
   * 用来问口径、补约束、回复对方的疑问——所以谁也不能改别人写过的话。
   */
  addTeamTaskComment(
    teamId: string,
    taskId: string,
    actorId: string,
    text: string,
  ): TeamTaskComment | "forbidden" | "not_found";

  /* ───────────────── 团队知识库（用户显式发布；按 team_id 硬隔离） ───────────────── */

  /** 列出团队知识文档：置顶优先、更新时间倒序；非成员返回 null（映射 404）。 */
  listTeamKnowledge(teamId: string, actorId: string): TeamKnowledgeDoc[] | null;
  /** 新建文档：非成员 null（404）；限制见 schema（Store 只做语义）。 */
  createTeamKnowledge(
    teamId: string,
    actorId: string,
    body: {
      title: string;
      content: string;
      sourceVault?: string | null;
      tags?: string[];
      docType?: TeamKnowledgeDoc["docType"];
    },
  ): TeamKnowledgeDoc | null;
  /** 取单篇：非成员 null（404）。 */
  getTeamKnowledge(teamId: string, actorId: string, docId: string): TeamKnowledgeDoc | null;
  /**
   * 改文档：非成员/文档不存在 null（404）；只有作者或团队 owner 可改，否则 "forbidden"（403）。
   */
  updateTeamKnowledge(
    teamId: string,
    actorId: string,
    docId: string,
    body: {
      title?: string;
      content?: string;
      tags?: string[];
      docType?: TeamKnowledgeDoc["docType"];
    },
  ): TeamKnowledgeDoc | "forbidden" | null;
  /** 删除：权限口径同 update；成功返回 true。 */
  deleteTeamKnowledge(teamId: string, actorId: string, docId: string): true | "forbidden" | null;
  /**
   * 全文搜索（trigram 子串命中，标题+正文）：非成员 null（404）。
   * query <3 字符回退线性扫描（与 messages 搜索同口径）。
   */
  searchTeamKnowledge(teamId: string, actorId: string, query: string): TeamKnowledgeDoc[] | null;

  /* ───────────────── 团队发现 + 加入申请（社交化加入，去 IM） ───────────────── */

  /**
   * 团队目录（发现）：只暴露元数据（id/name/goal/memberCount/createdAt），
   * 不含成员名单/方案/任务/动态/知识文档——非成员可搜到团队存在，敏感数据仍按同队收口。
   */
  listTeamDirectory(query: string): TeamDirectoryEntry[];
  /**
   * 提交加入申请：团队不存在 null（404）；已是成员 "already_member"（409）；
   * 已有待审申请 "already_pending"（409）；成功返回申请行。
   */
  createJoinRequest(
    teamId: string,
    userId: string,
    message: string,
  ): TeamJoinRequest | "already_member" | "already_pending" | null;
  /** 我的申请（按时间倒序）；给「我申请加入的团队」列表用。 */
  listMyJoinRequests(userId: string): TeamJoinRequest[];
  /** 团队的申请列表（仅队长可见）；非成员 null（404），成员非队长 "forbidden"（403）。 */
  listJoinRequests(teamId: string, actorId: string): TeamJoinRequest[] | "forbidden" | null;
  /**
   * 队长审批：非成员/申请不存在 null（404），成员非队长 "forbidden"（403），
   * 申请已审 "already_reviewed"（409）。
   * approve 时原子写入成员行（幂等：已在团队也算通过）+ 置申请 approved。
   */
  reviewJoinRequest(
    teamId: string,
    requestId: string,
    actorId: string,
    action: "approve" | "reject",
  ): TeamJoinRequest | "forbidden" | "already_reviewed" | null;
  /** 幂等登记系统预设 agent（新库没有预设群后仍要能开「和小鸣」对话）。 */
  ensureSystemAgents(): void;
}

export type SqliteStore = Store & { close(): void };

/* ───────────────────── REQ-025 shared_files 二进制外置存储 ───────────────────── */

/** 生成的 blob 键形状：sha256(id) 的 64 位十六进制 + ".blob"，天然不含任何路径分隔符。 */
const BLOB_KEY_RE = /^[0-9a-f]{64}\.blob$/;

/** id → 稳定的相对 blob 键（不含用户可控字符，同 id 永远同键）。 */
export function blobKeyFor(id: string): string {
  return `${createHash("sha256").update(id).digest("hex")}.blob`;
}

/**
 * 把 SQLite 里读到的相对 blob 键夹逼在 <dataDir>/blobs 目录内。
 *
 * 这是防「DB 被篡改 → 任意路径读写」的边界：绝对路径、目录分隔符、`.`/`..`、
 * 反斜杠、NUL 与任何不符合生成形状的键一律拒绝。addFile/getFile/deleteFile
 * 以及迁移函数都必须经由此处，绝不直接拼路径。
 */
export function resolveBlobPath(blobsDir: string, key: string): string {
  if (typeof key !== "string" || !BLOB_KEY_RE.test(key)) throw new Error("invalid blob key");
  if (basename(key) !== key || key === "." || key === "..") throw new Error("invalid blob key");
  const root = resolve(blobsDir);
  const full = resolve(root, key);
  if (full !== join(root, key) || !full.startsWith(root + sep)) {
    throw new Error("blob key escapes blobs directory");
  }
  return full;
}

/** 数据库文件 → 默认 blobs 目录（与数据库同级的 blobs/）。 */
export function defaultBlobsDir(dbPath: string): string {
  return join(dirname(dbPath), "blobs");
}

export interface SqliteStoreOptions {
  /** 覆盖 blobs 目录：生产默认取 defaultBlobsDir(dbPath)，测试可显式给临时目录。 */
  blobsDir?: string;
}

/**
 * 一键迁移：把旧库里仍存在 content_base64 的行搬到 blobs 目录并清空该列。
 * 幂等——已迁移（blob_key 非空）的行直接跳过；可在服务启动前对既有 DB 调用。
 */
export function migrateSharedFilesToBlobs(
  dbPath: string,
  options: SqliteStoreOptions = {},
): { migrated: number; skipped: number } {
  const db: DatabaseSync = withStatementCache(openDb(dbPath));
  try {
    if (dbPath === ":memory:" && !options.blobsDir) {
      throw new Error("migrateSharedFilesToBlobs requires a file db path or explicit blobsDir");
    }
    const blobsDir = options.blobsDir ? resolve(options.blobsDir) : defaultBlobsDir(dbPath);
    mkdirSync(blobsDir, { recursive: true });
    const rows = db
      .prepare("SELECT id, content_base64, blob_key FROM shared_files")
      .all() as Array<{ id: string; content_base64: string | null; blob_key: string | null }>;
    const update = db.prepare(
      "UPDATE shared_files SET blob_key = ?, content_hash = ?, content_base64 = '' WHERE id = ?",
    );
    let migrated = 0;
    let skipped = 0;
    for (const row of rows) {
      if (row.blob_key) {
        // 已是新格式：保留原 blob，不动它（幂等重跑安全）。
        skipped += 1;
        continue;
      }
      if (!row.content_base64) continue;
      const bytes = Buffer.from(row.content_base64, "base64");
      const key = blobKeyFor(row.id);
      writeFileSync(resolveBlobPath(blobsDir, key), bytes);
      update.run(key, createHash("sha256").update(bytes).digest("hex"), row.id);
      migrated += 1;
    }
    return { migrated, skipped };
  } finally {
    db.close();
  }
}

function rowToUser(r: { id: string; username: string; display_name: string; avatar: string | null }): User {
  return {
    id: r.id,
    username: r.username,
    displayName: r.display_name,
    // `!= null` 而非真值判断：空串 avatar 是合法用户输入（清空头像），与内存实现同语义
    ...(r.avatar != null ? { avatar: r.avatar } : {}),
  };
}

/** agents 表行（列名 snake_case，永不 SELECT system_prompt——它是部署侧内部字段）。 */
type AgentRow = {
  id: string;
  owner_id: string | null;
  name: string;
  avatar: string | null;
  description: string;
};

/** agents 行 → Agent。avatar 为 null 时不写字段（与 AgentSchema 可选语义一致）。 */
function rowToAgent(r: AgentRow): Agent {
  return {
    id: r.id,
    owner_id: r.owner_id,
    name: r.name,
    avatar: r.avatar ?? null,
    description: r.description,
  };
}

interface TeamEventRow {
  id: string;
  team_id: string;
  task_id: string | null;
  task_title: string;
  actor_id: string;
  kind: string;
  summary: string;
  created_at: string;
}

interface TeamTaskCommentRow {
  id: string;
  team_id: string;
  task_id: string;
  author_id: string;
  text: string;
  created_at: string;
}

interface TeamKnowledgeRow {
  id: string;
  team_id: string;
  author_id: string;
  title: string;
  content: string;
  source_vault: string | null;
  tags: string;
  pinned: number;
  /** 文档02 P2：老库迁移后按 "doc" / 1 读。 */
  doc_type?: string | null;
  version?: number | null;
  created_at: string;
  updated_at: string;
}

interface TeamJoinRequestRow {
  id: string;
  team_id: string;
  user_id: string;
  message: string;
  status: string;
  created_at: string;
  reviewed_at: string | null;
}

function rowToJoinRequest(r: TeamJoinRequestRow): TeamJoinRequest {
  return {
    id: r.id,
    teamId: r.team_id,
    userId: r.user_id,
    message: r.message,
    status: r.status as JoinRequestStatus,
    createdAt: r.created_at,
    reviewedAt: r.reviewed_at,
  };
}

function rowToKnowledge(r: TeamKnowledgeRow): TeamKnowledgeDoc {
  let tags: string[] = [];
  try {
    const parsed: unknown = JSON.parse(r.tags);
    if (Array.isArray(parsed)) tags = parsed.filter((t): t is string => typeof t === "string");
  } catch {
    // 坏数据不炸列表：按无标签处理（与 tags 默认 '[]' 对齐）
  }
  return {
    id: r.id,
    teamId: r.team_id,
    authorId: r.author_id,
    title: r.title,
    content: r.content,
    sourceVault: r.source_vault,
    tags,
    pinned: r.pinned === 1,
    docType: (r.doc_type as TeamKnowledgeDoc["docType"]) ?? "doc",
    version: r.version ?? 1,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

export function createSqliteStore(dbPath: string, options: SqliteStoreOptions = {}): SqliteStore {
  // d.412.4.182：node:sqlite 每次 prepare 都重新编译；高频列表/搜索路径套一层
  // 有界 LRU 语句缓存，命中即复用编译好的 StatementSync（见 statementCache.ts）。
  const db: DatabaseSync = withStatementCache(openDb(dbPath));

  /**
   * REQ-025：二进制荷载写到 <dataDir>/blobs/，SQLite 只留元数据 + 相对键。
   * 目录懒惰创建：绝大多数测试/会话从不上传文件，不该在磁盘上留下空目录。
   * 内存库没有 dataDir，第一次写入时分配一个私有临时目录，close() 时清理。
   */
  let blobsDir: string | null = null;
  let ownBlobsDir = false;
  const getBlobsDir = (): string => {
    if (blobsDir !== null) return blobsDir;
    if (options.blobsDir) {
      blobsDir = resolve(options.blobsDir);
    } else if (dbPath === ":memory:") {
      blobsDir = mkdtempSync(join(tmpdir(), "heming-blobs-"));
      ownBlobsDir = true;
    } else {
      blobsDir = defaultBlobsDir(dbPath);
    }
    mkdirSync(blobsDir, { recursive: true });
    return blobsDir;
  };

  /**
   * 显式事务：node:sqlite 没有 transaction 助手（同 deleteConversation 的写法）。
   *
   * 团队的多语句写（建团队+建 owner 成员、删团队级联、移除成员+解绑任务、删方案+解绑任务、
   * 判重+加成员）中途失败会留下**看不见也删不掉**的半截态：团队行在、成员行没了 →
   * visibleTeam/listWorkspaceTeams 都查不到它，但 DELETE 也 404，任何 API 都清不掉。
   * db.ts 的建表注释本来就把「四个删除口在事务里清干净」写成契约。
   */
  function runTx<T>(fn: () => T): T {
    db.exec("BEGIN");
    try {
      const out = fn();
      db.exec("COMMIT");
      return out;
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
  }

  /* ───────────────── d.236 消息全文索引（FTS5 trigram） ─────────────────
   *
   * 索引表在 db.ts 建（失败只记一次日志）；这里做三件事：
   *  1) 探测 messages_fts 是否存在，运行中任何 FTS 语句失败都永久降级为线性扫描——
   *     「搜索慢一点」远好于「写消息失败 / 启动失败」；
   *  2) 消息写入/重加密/删会话时同步索引（应用层写，不用 json_extract 触发器）；
   *  3) 启动时把存量明文消息分批回填（幂等，可中断续跑）。
   */

  /** FTS 表是否存在（db.ts 建表失败或无 FTS5 时为 false）。 */
  function detectFtsReady(): boolean {
    const row = db
      .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'messages_fts'")
      .get();
    return !!row;
  }
  let ftsReady = detectFtsReady();

  /** 降级：只记一次日志，之后所有索引操作变 no-op，搜索走 app 层线性扫描。 */
  function disableFts(reason: unknown): void {
    if (!ftsReady) return;
    ftsReady = false;
    console.warn(
      "[fts] 消息全文索引停用，搜索回退线性扫描：",
      reason instanceof Error ? reason.message : reason,
    );
  }

  /** 从 payload JSON 里取明文正文；解析失败/非字符串一律空串（不索引的内容搜不到，行为可预期）。 */
  function messageText(payload: string): string {
    try {
      const parsed = JSON.parse(payload) as { text?: unknown };
      return typeof parsed.text === "string" ? parsed.text : "";
    } catch {
      return "";
    }
  }

  /**
   * FTS5 trigram 的短语匹配对空白**敏感**：索引里的 "hello\nworld" 不会被
   * `"hello world"` 命中；而 snippet 与线性回退都会把连续空白折叠成单空格。
   * 工具输出/日志/代码块里换行和缩进极常见，两边口径不一致会让「明明有」的消息搜不到。
   * 索引与查询统一按这里归一化，空白序列在搜索语义上等价。
   */
  function normalizeFtsText(text: string): string {
    return text.replace(/\s+/g, " ").trim();
  }

  /** 索引一条消息；rowid 与 messages.rowid 相同，删除/重建都按它定位。 */
  function indexMessage(
    rowid: number | bigint,
    messageId: string,
    conversationId: string,
    text: string,
  ): void {
    if (!ftsReady) return;
    try {
      db.prepare(
        "INSERT OR REPLACE INTO messages_fts(rowid, message_id, conv_id, text) VALUES (?, ?, ?, ?)",
      ).run(rowid, messageId, conversationId, normalizeFtsText(text));
    } catch (err) {
      disableFts(err);
    }
  }

  /** 删除一条消息的索引（重加密清明文、删会话时用）。 */
  function unindexMessage(rowid: number | bigint): void {
    if (!ftsReady) return;
    try {
      db.prepare("DELETE FROM messages_fts WHERE rowid = ?").run(rowid);
    } catch (err) {
      disableFts(err);
    }
  }

  /** 删除整段会话的索引（删会话时用；conv_id 是 UNINDEXED 列，按它扫一遍即可）。 */
  function unindexConversation(conversationId: string): void {
    if (!ftsReady) return;
    try {
      db.prepare("DELETE FROM messages_fts WHERE conv_id = ?").run(conversationId);
    } catch (err) {
      disableFts(err);
    }
  }

  /* ───────────────── 团队知识库全文索引（FTS5 trigram，应用层同步） ─────────────────
   * 与 messages_fts 独立探测：一张表建失败不影响另一张。写/删文档时显式同步；
   * 搜索用 MATCH，query <3 字符或索引不可用时回退 LIKE 线性扫描。
   */
  const kbFtsReady: boolean = (() => {
    try {
      return !!db
        .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'team_knowledge_fts'")
        .get();
    } catch {
      return false;
    }
  })();

  function indexKnowledgeDoc(doc: TeamKnowledgeDoc): void {
    if (!kbFtsReady) return;
    try {
      const rowid = (db.prepare("SELECT rowid FROM team_knowledge_docs WHERE id = ?").get(doc.id) as
        | { rowid: number | bigint }
        | undefined)?.rowid;
      if (rowid === undefined) return;
      db.prepare(
        "INSERT OR REPLACE INTO team_knowledge_fts(rowid, doc_id, team_id, title, content) VALUES (?, ?, ?, ?, ?)",
      ).run(rowid, doc.id, doc.teamId, doc.title, doc.content);
    } catch (err) {
      // 单条索引失败不阻断文档写入；下次写会 INSERT OR REPLACE 重试
      console.warn("[fts] 团队知识文档索引失败：", (err as Error).message);
    }
  }

  function unindexKnowledgeDoc(id: string): void {
    if (!kbFtsReady) return;
    try {
      // doc_id 是 UNINDEXED 列，直接按它删（无需先查 rowid）
      db.prepare("DELETE FROM team_knowledge_fts WHERE doc_id = ?").run(id);
    } catch (err) {
      console.warn("[fts] 团队知识文档移除索引失败：", (err as Error).message);
    }
  }

  /**
   * 首次启动回填存量消息。
   *
   * 快速路径：FTS 行数 >= 可索引（enc='plain'）行数就直接跳过——每次启动不必全表重扫。
   * 回填按 rowid 分批前进（LIMIT 500），中途失败下次重启能继续（INSERT OR REPLACE 幂等）。
   * 加密消息（enc != 'plain'）永不入索引；明文空占位写空串，保证行数口径可对齐。
   */
  function backfillFts(): void {
    if (!ftsReady) return;
    try {
      const count = (sql: string): number =>
        Number((db.prepare(sql).get() as { c: number }).c);
      const eligible = count("SELECT COUNT(*) AS c FROM messages WHERE enc = 'plain'");
      const indexed = count("SELECT COUNT(*) AS c FROM messages_fts");
      if (indexed >= eligible) return;

      let lastRowid = -1;
      let indexedNow = 0;
      for (;;) {
        const rows = db
          .prepare(
            `SELECT rowid AS rid, id, conv_id, payload FROM messages
             WHERE enc = 'plain' AND rowid > ? ORDER BY rowid LIMIT 500`,
          )
          .all(lastRowid) as Array<{
          rid: number;
          id: string;
          conv_id: string;
          payload: string;
        }>;
        if (rows.length === 0) break;
        for (const r of rows) {
          lastRowid = Number(r.rid);
          indexMessage(r.rid, r.id, r.conv_id, messageText(r.payload));
          indexedNow += 1;
        }
      }
      if (indexedNow > 0) {
        console.log(`[fts] 回填消息索引 ${indexedNow} 条（存量明文消息）`);
      }
    } catch (err) {
      // 回填失败不影响服务启动：索引缺失的部分由线性扫描兜底（搜索可能漏老消息）。
      disableFts(err);
    }
  }

  /**
   * 把用户输入包成 FTS5 字符串字面量。
   * 引号内的一切（AND/OR/NEAR、星号、减号、括号）都按字面量处理；内部 `"` 按 FTS5 规则双写转义。
   * 这样用户输入永远不会变成 FTS 操作符，也不会抛 MATCH 语法错。
   */
  function ftsPhrase(query: string): string {
    return `"${normalizeFtsText(query).replace(/"/g, '""')}"`;
  }

  /**
   * 一次性迁移：老库的 messages_fts 里存的是未归一化原文，光改写入口径救不了存量消息。
   * 用独立 marker 表记录「索引已按空白归一化语义重建过」；首次启动时清空 FTS，让
   * backfillFts 的全量回填重建（行数从 0 开始，快速路径不会误跳过）。
   */
  function migrateFtsWhitespace(): void {
    if (!ftsReady) return;
    try {
      db.exec("CREATE TABLE IF NOT EXISTS fts_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
      const marker = db
        .prepare("SELECT value FROM fts_meta WHERE key = 'messages_ws_normalized'")
        .get() as { value: string } | undefined;
      if (!marker) {
        db.exec("DELETE FROM messages_fts");
        db.exec("INSERT INTO fts_meta(key, value) VALUES ('messages_ws_normalized', '1')");
      }
    } catch (err) {
      disableFts(err);
    }
  }

  /**
   * 把查询词转成 LIKE 子串模式，转义 LIKE 通配符（% / _ / \），
   * 让 `LIKE ? ESCAPE '\'` 的语义对齐内存实现的字面量 includes。
   */
  function likeContains(query: string): string {
    const escaped = query.toLowerCase().replace(/[\\%_]/g, (c) => `\\${c}`);
    return `%${escaped}%`;
  }

  /** messages 行 → Message（listMessages 与 reencrypt 回读共用，防映射口径漂移）。 */
  function rowToMessage(r: {
    id: string;
    conv_id: string;
    sender_type: string;
    sender_id: string;
    payload: string;
    created_at: string;
    // E2E 信封列（Task 2）：enc 迁移列恒有（DEFAULT 'plain'）；cipher/chain_kid/n 可空
    enc?: string | null;
    cipher?: string | null;
    chain_kid?: string | null;
    n?: number | null;
  }): Message {
    return {
      id: r.id,
      conversationId: r.conv_id,
      senderType: r.sender_type as "user" | "agent",
      senderId: r.sender_id,
      payload: JSON.parse(r.payload),
      createdAt: r.created_at,
      // enc 迁移列 NOT NULL DEFAULT 'plain'：老行回读恒 plain；信封可空列 → 缺省不带键
      enc: (r.enc as "plain" | "e2e" | null | undefined) ?? "plain",
      ...(r.cipher != null ? { cipher: r.cipher } : {}),
      ...(r.chain_kid != null ? { chainKid: r.chain_kid } : {}),
      ...(r.n != null ? { n: Number(r.n) } : {}),
    };
  }

  const mustUser = (id: string): User => {
    const row = db
      .prepare("SELECT id, username, display_name, avatar FROM users WHERE id = ?")
      .get(id) as { id: string; username: string; display_name: string; avatar: string | null } | undefined;
    if (!row) throw new Error("user not found");
    return rowToUser(row);
  };

  /* ───────────────── d.92 团队工作台：行映射与可见性判定 ───────────────── */

  type TeamRow = {
    id: string;
    name: string;
    goal: string;
    owner_id: string;
    created_at: string;
    updated_at: string;
  };
  const rowToTeam = (r: TeamRow): WorkspaceTeam => ({
    id: r.id,
    name: r.name,
    goal: r.goal,
    ownerId: r.owner_id,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  });

  type PlanRow = {
    id: string;
    team_id: string;
    title: string;
    detail: string;
    status: string;
    order_index: number;
    created_by: string;
    created_at: string;
    updated_at: string;
  };
  const rowToPlan = (r: PlanRow): TeamPlanItem => ({
    id: r.id,
    teamId: r.team_id,
    title: r.title,
    detail: r.detail,
    status: r.status as TeamItemStatus,
    orderIndex: Number(r.order_index),
    createdBy: r.created_by,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  });

  type TaskRow = {
    id: string;
    team_id: string;
    plan_id: string | null;
    title: string;
    detail: string;
    assignee_id: string | null;
    status: string;
    priority?: string | null;
    created_by: string;
    created_at: string;
    updated_at: string;
    due_at: string | null;
    attachment_file_id: string | null;
    /** d.252：交付结论（旧库迁移后为 ""）。 */
    result?: string | null;
    /** d.252：完成时刻与完成者（旧库迁移后为 null）。 */
    completed_at?: string | null;
    completed_by?: string | null;
    /** d.255：前置任务 id 的 JSON 数组（旧库迁移后为 "[]"）。 */
    blocked_by?: string | null;
    /** d.261：退回原因、退回时刻、退回人（旧库迁移后为 ''/null）。 */
    return_note?: string | null;
  progress?: string | null;
  progress_at?: string | null;
  progress_by?: string | null;
    nudged_at?: string | null;
    nudged_by?: string | null;
    nudge_count?: number | null;
  review_state?: string | null;
  review_note?: string | null;
  reviewed_at?: string | null;
  reviewed_by?: string | null;
  /** 文档02 P1：老库迁移后分别是 "" / "" / '[]' / "" / 0。 */
  acceptance_criteria?: string | null;
  constraints_text?: string | null;
  knowledge_doc_ids?: string | null;
  verification_summary?: string | null;
  rework_count?: number | null;
  todo_group_id?: string | null;
  todo_group_title?: string | null;
  bag_files_json?: string | null;
    returned_at?: string | null;
    returned_by?: string | null;
  };

  /** 解析 blocked_by 列（坏数据一律当空，不让一条脏记录毁掉整个任务列表）。 */
  const parseBlockedBy = (raw: string | null | undefined): string[] => {
    if (!raw) return [];
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!Array.isArray(parsed)) return [];
      return parsed
        .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
        .slice(0, 5);
    } catch {
      return [];
    }
  };
  const parseBagFiles = (raw: string | null | undefined): TeamTaskBagFile[] => {
    if (!raw) return [];
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!Array.isArray(parsed)) return [];
      return parsed
        .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object")
        .map((item) => ({
          fileId: typeof item.fileId === "string" ? item.fileId : "",
          name: typeof item.name === "string" ? item.name : "未命名文件",
          mime: typeof item.mime === "string" ? item.mime : "application/octet-stream",
          size: typeof item.size === "number" ? item.size : 0,
          uploadedAt: typeof item.uploadedAt === "number" ? item.uploadedAt : Date.now(),
        }))
        .filter((item) => item.fileId.length > 0)
        .slice(0, 20);
    } catch {
      return [];
    }
  };

  const rowToTask = (r: TaskRow): TeamTask => ({
    id: r.id,
    teamId: r.team_id,
    planId: r.plan_id ?? null,
    title: r.title,
    detail: r.detail,
    assigneeId: r.assignee_id ?? null,
    status: r.status as TeamItemStatus,
    // d.268：老库没有 priority 列时按 normal 读（与内存库同口径）。
    priority: (r.priority as TeamTask["priority"]) ?? "normal",
    createdBy: r.created_by,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    dueAt: r.due_at ?? null,
    attachmentFileId: r.attachment_file_id ?? null,
    result: r.result ?? "",
    completedAt: r.completed_at ?? null,
    completedBy: r.completed_by ?? null,
    blockedBy: parseBlockedBy(r.blocked_by),
    returnNote: r.return_note ?? "",
  progress: r.progress ?? "",
  progressAt: r.progress_at ?? null,
  progressBy: r.progress_by ?? null,
    nudgedAt: r.nudged_at ?? null,
    nudgedBy: r.nudged_by ?? null,
    nudgeCount: r.nudge_count ?? 0,
    // 验收（d.272）：老库没有这一列时按 pending 读。
    reviewState: (r.review_state as TeamTaskReviewState) ?? "pending",
    reviewNote: r.review_note ?? "",
    reviewedAt: r.reviewed_at ?? null,
    reviewedBy: r.reviewed_by ?? null,
    acceptanceCriteria: r.acceptance_criteria ?? "",
    constraints: r.constraints_text ?? "",
    knowledgeDocIds: parseBlockedBy(r.knowledge_doc_ids).slice(0, 3),
    verificationSummary: r.verification_summary ?? "",
    reworkCount: r.rework_count ?? 0,
    returnedAt: r.returned_at ?? null,
    returnedBy: r.returned_by ?? null,
    todoGroupId: r.todo_group_id ?? null,
    todoGroupTitle: r.todo_group_title ?? "",
    bagFiles: parseBagFiles(r.bag_files_json),
  });

  /**
   * 校验任务依赖（d.255，与内存实现同口径）：前置必须同团队；不能依赖自己、不能成环。
   * 只校验「依赖表达式」是否合法，不做「前置没完成就禁止开始」的硬阻断。
   */
  const validateBlockers = (
    teamId: string,
    taskId: string | null,
    ids: readonly string[],
  ): "blocker_not_found" | "blocker_cycle" | null => {
    const clean = [...new Set(ids.map((id) => id.trim()).filter((id) => id.length > 0))];
    for (const id of clean) {
      const dep = db.prepare("SELECT team_id FROM team_tasks WHERE id = ?").get(id) as
        | { team_id: string }
        | undefined;
      if (!dep || dep.team_id !== teamId) return "blocker_not_found";
    }
    if (taskId === null) return null;
    const stack = [...clean];
    const visited = new Set<string>();
    while (stack.length > 0) {
      const id = stack.pop() as string;
      if (visited.has(id)) continue;
      visited.add(id);
      if (id === taskId) return "blocker_cycle";
      const row = db.prepare("SELECT blocked_by FROM team_tasks WHERE id = ?").get(id) as
        | { blocked_by: string | null }
        | undefined;
      for (const b of parseBlockedBy(row?.blocked_by)) stack.push(b);
    }
    return null;
  };

  const teamMemberRole = (teamId: string, userId: string): TeamMemberRole | null => {
    const row = db
      .prepare("SELECT role FROM team_members WHERE team_id = ? AND user_id = ?")
      .get(teamId, userId) as { role: string } | undefined;
    return row ? (row.role as TeamMemberRole) : null;
  };

  /** 可见团队：存在且本人是成员；否则 null（app 层一律 404，不泄露存在性）。 */
  /** 团队创建者即组长：只有组长能把任务派给别人（成员可自派 / 认领）。 */
  const isTeamOwner = (teamId: string, userId: string): boolean => {
    const row = db.prepare("SELECT owner_id FROM teams WHERE id = ?").get(teamId) as
      | { owner_id: string }
      | undefined;
    return row?.owner_id === userId;
  };

  /** 团队管理者：owner 或 manager。可建卡、派活、催办与验收，但不能改团队所有者/成员角色。 */
  const isTeamManager = (teamId: string, userId: string): boolean => {
    const role = teamMemberRole(teamId, userId);
    return role === "owner" || role === "manager";
  };

  const visibleTeam = (teamId: string, actorId: string): WorkspaceTeam | null => {
    const row = db.prepare("SELECT * FROM teams WHERE id = ?").get(teamId) as TeamRow | undefined;
    if (!row) return null;
    if (!teamMemberRole(teamId, actorId)) return null;
    return rowToTeam(row);
  };

  /** 团队内有任何动静就刷新 updated_at：列表按它倒序排（与内存实现同语义）。 */
  const touchTeam = (teamId: string): void => {
    db.prepare("UPDATE teams SET updated_at = ? WHERE id = ?").run(new Date().toISOString(), teamId);
  };

  const snapshotOf = (teamId: string): TeamWorkspaceSnapshot => {
    const teamRow = db.prepare("SELECT * FROM teams WHERE id = ?").get(teamId) as TeamRow | undefined;
    if (!teamRow) throw new Error("team not found");
    const memberRows = db
      .prepare(
        `SELECT u.id, u.username, u.display_name, u.avatar, m.role, m.joined_at
         FROM team_members m JOIN users u ON u.id = m.user_id WHERE m.team_id = ?`,
      )
      .all(teamId) as Array<{
      id: string;
      username: string;
      display_name: string;
      avatar: string | null;
      role: string;
      joined_at: string;
    }>;
    // 成员排序在 JS 里做：SQLite 的排序规则与 JS localeCompare 不同，
    // 放在一处（与内存实现逐字一致）才能保证「两实现同一契约」的断言稳定。
    const members = memberRows
      .map((r) => ({
        user: rowToUser(r),
        role: r.role as TeamMemberRole,
        joinedAt: r.joined_at,
      }))
      .sort(
        (a, b) =>
          (a.role === b.role ? 0 : a.role === "owner" ? -1 : b.role === "owner" ? 1 : a.role === "manager" ? -1 : 1) ||
          (a.joinedAt < b.joinedAt ? -1 : a.joinedAt > b.joinedAt ? 1 : 0) ||
          a.user.displayName.localeCompare(b.user.displayName, "zh-Hans-CN") ||
          // 显示名可以重名（用户自己填的）：再用 id 兜底，保证名册顺序稳定、两实现一致。
          a.user.id.localeCompare(b.user.id),
      );
    const plans = (
      db
        .prepare(
          "SELECT * FROM team_plans WHERE team_id = ? ORDER BY order_index ASC, created_at ASC, id ASC",
        )
        .all(teamId) as PlanRow[]
    ).map(rowToPlan);
    const tasks = (
      db
        .prepare("SELECT * FROM team_tasks WHERE team_id = ? ORDER BY created_at ASC, id ASC")
        .all(teamId) as TaskRow[]
    ).map(rowToTask);
    return { team: rowToTeam(teamRow), members, plans, tasks };
  };

  /**
   * 幂等登记唯一内置智能体 + 旧数据迁移（单智能体产品；构造与 index.ts 启动各调一次）。
   *  1) upsert 内置智能体行（owner_id 归 NULL；system_prompt 是部署侧内部字段）；
   *  2) 旧版自建智能体会话改挂内置智能体：conversation_agents 主键 (conv_id, agent_id)，
   *     直接 UPDATE 可能与既有 system 行撞主键，故先 INSERT OR IGNORE 目标行再删旧行；
   *  3) 删除自建 agent 行（owner_id IS NOT NULL）——会话行、成员、消息全部保留。
   * 迁移幂等：重复调用只会重复选中零行。
   */
  const ensureSystemAgentRows = (): void => {
    const upsert = db.prepare(
      `INSERT INTO agents (id, owner_id, name, avatar, description, system_prompt)
       VALUES (?, NULL, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET owner_id = NULL, name = excluded.name,
         avatar = excluded.avatar, description = excluded.description,
         system_prompt = excluded.system_prompt`,
    );
    for (const [id, meta] of Object.entries(SYSTEM_AGENTS)) {
      upsert.run(id, meta.name, meta.avatar, meta.description, meta.systemPrompt);
    }
    // 迁移放在事务里：中途失败整体回滚，不留「旧 agent 已删、会话未改挂」的半截态。
    db.exec("BEGIN");
    try {
      db.prepare(
        `INSERT OR IGNORE INTO conversation_agents (conv_id, agent_id)
         SELECT conv_id, ? FROM conversation_agents WHERE agent_id <> ?`,
      ).run(SYSTEM_AGENT_ID, SYSTEM_AGENT_ID);
      db.prepare("DELETE FROM conversation_agents WHERE agent_id <> ?").run(SYSTEM_AGENT_ID);
      db.prepare("DELETE FROM agents WHERE owner_id IS NOT NULL").run();
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
  };
  // 构造即完成单智能体化：直接 new store 的测试/调用方同样得到「名册恒一条」的不变量。
  ensureSystemAgentRows();
  // 老库索引按原文建过：先一次性清空并打标，再回填成归一化文本（幂等）。
  migrateFtsWhitespace();
  // 存量消息回填 FTS（幂等；FTS 不可用时内部直接跳过）。
  backfillFts();

  /** 单条与批量建任务共用的插入语句，保证两条路径落库字段完全一致。 */
  const insertTaskRow = (args: {
    id: string;
    teamId: string;
    at: string;
    actorId: string;
    body: TeamTaskCreateInput;
    blockedBy: string[];
  }): void => {
    const { id, teamId, at, actorId, body, blockedBy } = args;
    db.prepare(
      `INSERT INTO team_tasks
       (id, team_id, plan_id, title, detail, assignee_id, status, priority, created_by, created_at, updated_at, due_at, attachment_file_id, result, completed_at, completed_by, blocked_by, return_note, returned_at, returned_by, progress, progress_at, progress_by, nudged_at, nudged_by, nudge_count, review_state, review_note, reviewed_at, reviewed_by, acceptance_criteria, constraints_text, knowledge_doc_ids, verification_summary, rework_count, todo_group_id, todo_group_title, bag_files_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      teamId,
      body.planId ?? null,
      body.title,
      body.detail ?? "",
      body.assigneeId ?? null,
      "todo",
      body.priority ?? "normal",
      actorId,
      at,
      at,
      body.dueAt ?? null,
      body.attachmentFileId ?? null,
      "",
      null,
      null,
      JSON.stringify(blockedBy),
      "",
      null,
      null,
      "",
      null,
      null,
      null,
      null,
      0,
      "pending",
      "",
      null,
      null,
      body.acceptanceCriteria ?? "",
      body.constraints ?? "",
      JSON.stringify((body.knowledgeDocIds ?? []).slice(0, 3)),
      "",
      0,
      body.todoGroupId ?? null,
      body.todoGroupTitle ?? "",
      JSON.stringify((body.bagFiles ?? []).slice(0, 20)),
    );
  };

  /** 建任务前的引用/权限校验，单条与批量共用；错误返回值直接映射 HTTP 状态码。 */
  const checkTaskCreateRefs = (
    teamId: string,
    actorId: string,
    body: TeamTaskCreateInput,
  ): "plan_not_found" | "assignee_not_member" | "not_leader" | null => {
    if (!isTeamManager(teamId, actorId)) return "not_leader";
    if (body.planId) {
      const plan = db.prepare("SELECT team_id FROM team_plans WHERE id = ?").get(body.planId) as
        | { team_id: string }
        | undefined;
      if (!plan || plan.team_id !== teamId) return "plan_not_found";
    }
    if (body.assigneeId && !teamMemberRole(teamId, body.assigneeId)) return "assignee_not_member";
    if (body.assigneeId && body.assigneeId !== actorId && !isTeamManager(teamId, actorId)) {
      return "not_leader";
    }
    return null;
  };

  return {
    dbPath,
    close() {
      db.close();
      // 内存库专用的临时 blobs 目录是 store 私有的：关库时一并清掉，避免测试反复跑留下垃圾。
      // （文件库的 blobs/ 是数据的一部分，绝不能在这里删。）
      if (ownBlobsDir && blobsDir !== null) {
        try {
          rmSync(blobsDir, { recursive: true, force: true });
        } catch {
          // 清理失败不影响关库语义（平台锁文件等），best effort。
        }
      }
    },

    createUser(username, passwordHash, displayName) {
      const id = randomUUID();
      try {
        db.prepare("INSERT INTO users (id, username, password_hash, display_name) VALUES (?, ?, ?, ?)").run(
          id,
          username,
          passwordHash,
          displayName,
        );
      } catch (e) {
        if (String(e).includes("UNIQUE")) throw new Error("username taken");
        throw e;
      }
      return { id, username, displayName };
    },
    findUserByUsername(username) {
      const row = db
        .prepare("SELECT id, username, display_name, avatar, password_hash FROM users WHERE username = ?")
        .get(username) as
        | { id: string; username: string; display_name: string; avatar: string | null; password_hash: string }
        | undefined;
      return row ? { user: rowToUser(row), passwordHash: row.password_hash } : null;
    },
    findUserById(id) {
      const row = db.prepare("SELECT id, username, display_name, avatar FROM users WHERE id = ?").get(id) as
        | { id: string; username: string; display_name: string; avatar: string | null }
        | undefined;
      return row ? rowToUser(row) : null;
    },
    addSession(tokenDigest, userId, expiresAt = null) {
      db.prepare(
        "INSERT OR REPLACE INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)",
      ).run(tokenDigest, userId, new Date().toISOString(), expiresAt);
    },
    sessionUserId(tokenDigest) {
      const row = db
        .prepare("SELECT user_id, expires_at FROM sessions WHERE token_hash = ?")
        .get(tokenDigest) as { user_id: string; expires_at: number | bigint | null } | undefined;
      if (!row) return null;
      // NULL = 本列引入前的老会话（不过期）；过了期就顺手删掉，免得死会话越积越多。
      if (row.expires_at !== null && Number(row.expires_at) <= Date.now()) {
        db.prepare("DELETE FROM sessions WHERE token_hash = ?").run(tokenDigest);
        return null;
      }
      return row.user_id;
    },
    deleteSession(tokenDigest) {
      return db.prepare("DELETE FROM sessions WHERE token_hash = ?").run(tokenDigest).changes > 0;
    },
    deleteUserSessions(userId) {
      return Number(
        db.prepare("DELETE FROM sessions WHERE user_id = ?").run(userId).changes,
      );
    },
    updateProfile(userId, patch) {
      const existing = db.prepare("SELECT id, username, display_name, avatar FROM users WHERE id = ?").get(userId) as
        | { id: string; username: string; display_name: string; avatar: string | null }
        | undefined;
      if (!existing) throw new Error("user not found");
      const nextAvatar = patch.avatar !== undefined ? patch.avatar : existing.avatar;
      db.prepare("UPDATE users SET display_name = ?, avatar = ? WHERE id = ?").run(patch.displayName, nextAvatar, userId);
      return {
        id: existing.id,
        username: existing.username,
        displayName: patch.displayName,
        ...(nextAvatar != null ? { avatar: nextAvatar } : {}),
      };
    },
    isMember(conversationId, userId) {
      const row = db
        .prepare("SELECT 1 AS x FROM conversation_members WHERE conv_id = ? AND member_id = ?")
        .get(conversationId, userId);
      return !!row;
    },
    conversationMemberIds(conversationId) {
      const rows = db
        .prepare("SELECT member_id FROM conversation_members WHERE conv_id = ?")
        .all(conversationId) as Array<{ member_id: string }>;
      return rows.map((r) => r.member_id);
    },
    conversationAgentId(conversationId) {
      const row = db
        .prepare("SELECT agent_id FROM conversation_agents WHERE conv_id = ? LIMIT 1")
        .get(conversationId) as { agent_id: string } | undefined;
      return row?.agent_id ?? null;
    },
    addMessage(conversationId, senderType, senderId, payload, envelope) {
      const conv = db.prepare("SELECT id FROM conversations WHERE id = ?").get(conversationId);
      if (!conv) throw new Error("conversation not found");
      const msg: Message = {
        id: randomUUID(),
        conversationId,
        senderType,
        senderId,
        payload,
        createdAt: new Date().toISOString(),
        // 信封（E2E Task 2）：省略 envelope → plain；列值与回读映射同口径
        enc: envelope?.enc ?? "plain",
        ...(envelope?.cipher !== undefined ? { cipher: envelope.cipher } : {}),
        ...(envelope?.chainKid !== undefined ? { chainKid: envelope.chainKid } : {}),
        ...(envelope?.n !== undefined ? { n: envelope.n } : {}),
      };
      const inserted = db.prepare(
        `INSERT INTO messages (id, conv_id, sender_type, sender_id, payload, reply_to, created_at, recalled_at, enc, cipher, chain_kid, n)
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)`,
      ).run(
        msg.id,
        conversationId,
        senderType,
        senderId,
        JSON.stringify(payload),
        null,
        msg.createdAt,
        msg.enc,
        envelope?.cipher ?? null,
        envelope?.chainKid ?? null,
        envelope?.n ?? null,
      );
      // 明文消息立即进全文索引（写入后就能搜到）；e2e 信封服务端只有密文，不入索引。
      if (msg.enc === "plain") {
        indexMessage(inserted.lastInsertRowid, msg.id, conversationId, payload.text);
      }
      return msg;
    },
    listMessages(conversationId, options) {
      const conv = db.prepare("SELECT id FROM conversations WHERE id = ?").get(conversationId);
      if (!conv) throw new Error("conversation not found");
      const { limit, before } = normalizeListMessages(options);
      // 游标用 (created_at,rowid) 行值比较：与 created_at ASC,rowid ASC 的排序同源，
      // 游标不存在时子查询为 NULL → 比较为 false → 空列表（与内存版一致）。
      const where =
        "FROM messages WHERE conv_id = ?" +
        (before
          ? " AND (created_at, rowid) < (SELECT created_at, rowid FROM messages WHERE conv_id = ? AND id = ?)"
          : "");
      const params: SQLInputValue[] = before ? [conversationId, conversationId, before] : [conversationId];
      const rows = (
        limit !== undefined && limit > 0
          ? db
              .prepare(
                `SELECT * FROM (SELECT *, rowid AS __rid ${where} ORDER BY created_at DESC, rowid DESC LIMIT ?) ORDER BY created_at ASC, __rid ASC`,
              )
              .all(...params, limit)
          : db.prepare(`SELECT * ${where} ORDER BY created_at ASC, rowid ASC`).all(...params)
      ) as Parameters<typeof rowToMessage>[0][];
      return rows.map(rowToMessage);
    },
    deleteMessages(conversationId, ids) {
      const conv = db.prepare("SELECT id FROM conversations WHERE id = ?").get(conversationId);
      if (!conv) throw new Error("conversation not found");
      // 去重 + 丢空串：同一个 id 传两次不该让 changes 少算；空 id 直接忽略（不让 SQL 里出现 "" 条件）。
      const unique = [...new Set(ids.filter((id) => typeof id === "string" && id.length > 0))];
      if (unique.length === 0) return 0;
      // 分批跑 IN：SQLite 的变量上限是 999，请求体上限 500 已经挡住大部分，
      // 这里再切一次更稳（调用方也可能不是 HTTP，比如测试直接传大数组）。
      const CHUNK = 400;
      let removed = 0;
      for (let start = 0; start < unique.length; start += CHUNK) {
        const slice = unique.slice(start, start + CHUNK);
        const placeholders = slice.map(() => "?").join(",");
        const rows = db
          .prepare(`SELECT rowid AS rid FROM messages WHERE conv_id = ? AND id IN (${placeholders})`)
          .all(conversationId, ...slice) as { rid: number }[];
        if (rows.length === 0) continue;
        runTx(() => {
          db.prepare(`DELETE FROM messages WHERE conv_id = ? AND id IN (${placeholders})`).run(
            conversationId,
            ...slice,
          );
          for (const row of rows) unindexMessage(row.rid);
        });
        removed += rows.length;
      }
      return removed;
    },
    reencryptMessage(messageId, userId, envelope) {
      // 单条件 UPDATE 完成鉴权与写入（sender + enc='plain'）→ 原子替换信封四字段，
      // 并在**同一条 UPDATE** 内清明文：payload 置 {"text":""} 占位（列 NOT NULL 不能
      // 置 NULL）、reply_to 置 NULL——出站 listMessages 对 e2e 不再含原文。
      // changes=0 时回读分类三态（sender 先于 enc 判，与内存实现同优先级）。
      // FTS 索引同事务删除：重加密后服务端不再有明文，索引里也不能留（否则搜索会命中
      // 用户以为已经加密的内容）。
      const rowidRow = db.prepare("SELECT rowid AS rid FROM messages WHERE id = ?").get(messageId) as
        | { rid: number }
        | undefined;
      const res = runTx(() => {
        const updated = db
          .prepare(
            `UPDATE messages SET enc = 'e2e', cipher = ?, chain_kid = ?, n = ?,
               payload = ?, reply_to = NULL
             WHERE id = ? AND sender_id = ? AND enc = 'plain'`,
          )
          .run(
            envelope.cipher,
            envelope.chainKid ?? null,
            envelope.n ?? null,
            JSON.stringify({ text: "" }),
            messageId,
            userId,
          );
        if (updated.changes > 0 && rowidRow) unindexMessage(rowidRow.rid);
        return updated;
      });
      if (res.changes > 0) {
        const row = db.prepare("SELECT * FROM messages WHERE id = ?").get(messageId) as
          | Parameters<typeof rowToMessage>[0]
          | undefined;
        if (row) return { ok: true, message: rowToMessage(row) };
        return { ok: false, reason: "not_found" }; // 刚更新成功却回读缺失：理论不可达，兜底
      }
      const row = db.prepare("SELECT sender_id, enc FROM messages WHERE id = ?").get(messageId) as
        | { sender_id: string; enc: string }
        | undefined;
      if (!row) return { ok: false, reason: "not_found" };
      if (row.sender_id !== userId) return { ok: false, reason: "forbidden" };
      return { ok: false, reason: "conflict" };
    },
    searchMessages(query, options) {
      // 没有索引就走线性扫描（app 层看到 null 即回退）。
      if (!ftsReady) return null;
      // trigram 以 3 字符为最小索引单元：更短的词（如「ab」）在 FTS 里永远搜不到，
      // 交给线性扫描，语义与内存实现一致。
      if (Array.from(query).length < 3) return null;
      const { conversationIds, limit, maxScanned } = options;
      if (conversationIds.length === 0) return { hits: [], truncated: false, scanned: 0 };

      const placeholders = conversationIds.map(() => "?").join(", ");
      let rows: Array<{
        message_id: string;
        conv_id: string;
        text: string;
        sender_type: string;
        created_at: string;
      }>;
      try {
        // 只碰用户所在的会话（IN 收口），多取一条用于判断是否因扫描上限被截断。
        // d.412.4.193：把「每会话只取最新一条命中」下沉到 SQL 层（ROW_NUMBER 分区）。
        // 旧实现是「全局按时间倒序 LIMIT maxScanned+1 → slice → JS 再按会话去重」，
        // 若某会话的大量近期命中占满窗口，其他会话的命中会被 slice 挤掉、静默丢失。
        // 现在内层先按会话取一条，LIMIT 作用于去重后的会话列表（上限 200），不再串台。
        rows = db
          .prepare(
            `SELECT message_id, conv_id, text, sender_type, created_at FROM (
               SELECT messages_fts.message_id AS message_id, messages_fts.conv_id AS conv_id,
                      messages_fts.text AS text, m.sender_type AS sender_type,
                      m.created_at AS created_at, m.rowid AS rid,
                      ROW_NUMBER() OVER (
                        PARTITION BY messages_fts.conv_id
                        ORDER BY m.created_at DESC, m.rowid DESC
                      ) AS rn
               FROM messages_fts JOIN messages m ON m.rowid = messages_fts.rowid
               WHERE messages_fts MATCH ? AND messages_fts.conv_id IN (${placeholders})
             )
             WHERE rn = 1
             ORDER BY created_at DESC, rid DESC
             LIMIT ?`,
          )
          .all(ftsPhrase(query), ...conversationIds, maxScanned + 1) as typeof rows;
      } catch (err) {
        // 语法/索引损坏：立刻降级，本次与以后都走线性扫描（搜索不能因此 500）。
        disableFts(err);
        return null;
      }

      const truncated = rows.length > maxScanned;
      if (truncated) rows = rows.slice(0, maxScanned);
      // 同一会话只保留最新一条：结果按时间倒序，第一次遇到某会话的那条就是最新命中。
      const newest = new Map<string, MessageSearchHit>();
      for (const r of rows) {
        if (newest.has(r.conv_id)) continue;
        newest.set(r.conv_id, {
          conversationId: r.conv_id,
          messageId: r.message_id,
          senderType: r.sender_type,
          createdAt: r.created_at,
          text: r.text ?? "",
        });
      }
      // 输出顺序沿用 SQL 的「最近消息时间 + rowid」倒序。只在 JS 里按会话 ID
      // 顺序回填会在两条消息同一毫秒时把新建会话排到后面，导致 limit=1 返回旧会话。
      // limit 仍截「前 N 个有命中的会话」，不重复返回同一会话。
      const hits: MessageSearchHit[] = [];
      for (const r of rows) {
        const hit = newest.get(r.conv_id);
        if (!hit) continue;
        hits.push(hit);
        if (hits.length >= limit) break;
      }
      return { hits, truncated, scanned: rows.length };
    },
    upsertE2eDevice(userId, device) {
      // (user_id, ik_ecdh) 主键冲突 → 覆盖（SPK 轮换）；UPDATE 不动 rowid → 设备序保持
      db.prepare(
        `INSERT INTO e2e_keys (user_id, ik_ecdh, ik_sign, spk_pub, spk_sig, spk_created_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(user_id, ik_ecdh) DO UPDATE SET
           ik_sign = excluded.ik_sign, spk_pub = excluded.spk_pub,
           spk_sig = excluded.spk_sig, spk_created_at = excluded.spk_created_at`,
      ).run(userId, device.ikEcdh, device.ikSign, device.spk.pub, device.spk.sig, device.spk.createdAt);
    },
    listE2eKeys() {
      // rowid 序 = 登记序（同内存 Map 插入序口径；冲突 UPDATE 保留原 rowid）
      const rows = db
        .prepare(
          `SELECT user_id, ik_ecdh, ik_sign, spk_pub, spk_sig, spk_created_at
           FROM e2e_keys ORDER BY rowid`,
        )
        .all() as {
        user_id: string;
        ik_ecdh: string;
        ik_sign: string;
        spk_pub: string;
        spk_sig: string;
        spk_created_at: number;
      }[];
      const out: Record<string, E2eDeviceKeys[]> = {};
      for (const r of rows) {
        (out[r.user_id] ??= []).push({
          ikEcdh: r.ik_ecdh,
          ikSign: r.ik_sign,
          spk: { pub: r.spk_pub, sig: r.spk_sig, createdAt: Number(r.spk_created_at) },
        });
      }
      return out;
    },
    listConversations(userId) {
      // d.412.4.181：原来每条会话各查一次最近消息时间 + 一次 agent（N 条 = 1+2N 次 prepare/查询）。
      // 合成单条语句：LEFT JOIN 语义靠子查询收敛到每会话一个 agent，INNER JOIN agents 保留
      // 「agent 已删则不出此会话」的口径；最近消息时间用相关子查询。ORDER BY c.rowid 对齐
      // 原来无 ORDER BY 时的 conversations 扫描顺序（行 = 建表插入序）。
      const rows = db
        .prepare(
          `SELECT c.id, c.title, c.workspace,
                  (SELECT created_at FROM messages WHERE conv_id = c.id
                   ORDER BY created_at DESC LIMIT 1) AS last_message_at,
                  a.id AS a_id, a.owner_id AS a_owner_id, a.name AS a_name,
                  a.avatar AS a_avatar, a.description AS a_description
           FROM conversations c
           JOIN conversation_members m ON m.conv_id = c.id
           JOIN (SELECT conv_id, MIN(agent_id) AS agent_id FROM conversation_agents GROUP BY conv_id) ca
             ON ca.conv_id = c.id
           JOIN agents a ON a.id = ca.agent_id
           WHERE m.member_id = ? AND c.kind = 'agent'
           ORDER BY c.rowid`,
        )
        .all(userId) as {
        id: string;
        title: string | null;
        workspace: string | null;
        last_message_at: string | null;
        a_id: string;
        a_owner_id: string | null;
        a_name: string;
        a_avatar: string | null;
        a_description: string;
      }[];
      const out: Conversation[] = [];
      for (const r of rows) {
        out.push({
          id: r.id,
          type: "agent",
          agent: rowToAgent({
            id: r.a_id,
            owner_id: r.a_owner_id,
            name: r.a_name,
            avatar: r.a_avatar,
            description: r.a_description,
          }),
          ...(r.title ? { title: r.title } : {}),
          ...(r.workspace ? { workspace: r.workspace } : {}),
          // 智能体会话没有「别人发来」的概念，未读恒为 0（读状态随人类 IM 一起删除）。
          unreadCount: 0,
          lastMessageAt: r.last_message_at,
        });
      }
      return out;
    },
    deleteConversation(conversationId, userId) {
      const conv = db.prepare("SELECT id FROM conversations WHERE id = ?").get(conversationId);
      if (!conv) throw new Error("conversation not found");
      const member = db
        .prepare("SELECT 1 FROM conversation_members WHERE conv_id = ? AND member_id = ?")
        .get(conversationId, userId);
      if (!member) throw new Error("forbidden");
      // 先删消息/关联再删会话；显式事务保证中途失败不留半截会话（node:sqlite 无 transaction 助手）。
      db.exec("BEGIN");
      try {
        db.prepare("DELETE FROM messages WHERE conv_id = ?").run(conversationId);
        // 全文索引同事务清掉：否则删掉的会话仍会出现在搜索结果里。
        unindexConversation(conversationId);
        db.prepare("DELETE FROM message_reads WHERE conv_id = ?").run(conversationId);
        db.prepare("DELETE FROM conversation_members WHERE conv_id = ?").run(conversationId);
        db.prepare("DELETE FROM conversation_agents WHERE conv_id = ?").run(conversationId);
        db.prepare("DELETE FROM conversations WHERE id = ?").run(conversationId);
        db.exec("COMMIT");
      } catch (err) {
        db.exec("ROLLBACK");
        throw err;
      }
    },
    updateConversationTitle(conversationId, userId, title) {
      const conv = db.prepare("SELECT id FROM conversations WHERE id = ?").get(conversationId);
      if (!conv) return false;
      const member = db
        .prepare("SELECT 1 FROM conversation_members WHERE conv_id = ? AND member_id = ?")
        .get(conversationId, userId);
      if (!member) return false;
      const next = clipByCodePoints(title.trim(), 80);
      db.prepare("UPDATE conversations SET title = ? WHERE id = ?").run(next || null, conversationId);
      return true;
    },
    updateConversationWorkspace(conversationId, userId, workspace) {
      const conv = db.prepare("SELECT id FROM conversations WHERE id = ?").get(conversationId);
      if (!conv) throw new Error("conversation not found");
      const member = db
        .prepare("SELECT 1 FROM conversation_members WHERE conv_id = ? AND member_id = ?")
        .get(conversationId, userId);
      if (!member) return false;
      const next = clipByCodePoints((workspace ?? "").trim(), 1024);
      db.prepare("UPDATE conversations SET workspace = ? WHERE id = ?").run(next || null, conversationId);
      return true;
    },
    listWorkspaces(userId) {
      mustUser(userId);
      const rows = db
        .prepare(
          // 同一毫秒加的多个工作区要有确定顺序（否则每次刷新列表会跳）：updated_at 并列时按 path。
          "SELECT path, updated_at FROM workspaces WHERE user_id = ? ORDER BY updated_at DESC, path ASC",
        )
        .all(userId) as { path: string; updated_at: string }[];
      return rows.map((r) => ({ path: r.path, updatedAt: r.updated_at }));
    },
    addWorkspace(userId, path) {
      mustUser(userId);
      const next = clipByCodePoints(path.trim(), 1024);
      if (!next) throw new Error("invalid path");
      const now = new Date().toISOString();
      // 同一路径幂等：已存在只刷新 updated_at，不报错、不改 created_at。
      db.prepare(
        `INSERT INTO workspaces (user_id, path, created_at, updated_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(user_id, path) DO UPDATE SET updated_at = excluded.updated_at`,
      ).run(userId, next, now, now);
      return { path: next, updatedAt: now };
    },
    removeWorkspace(userId, path) {
      mustUser(userId);
      const next = clipByCodePoints(path.trim(), 1024);
      const inUse = db
        .prepare(
          `SELECT 1 FROM conversations c JOIN conversation_members m ON m.conv_id = c.id
           WHERE m.member_id = ? AND c.workspace = ? LIMIT 1`,
        )
        .get(userId, next);
      if (inUse) throw new Error("workspace in use");
      db.prepare("DELETE FROM workspaces WHERE user_id = ? AND path = ?").run(userId, next);
    },
    createAgentConversation(userId, _agentId, options = {}) {
      mustUser(userId);
      // 单智能体产品：忽略传入 agentId（旧客户端可能仍传自建 id），一律挂唯一内置智能体；
      // 构造时 ensureSystemAgentRows 已保证该行存在，此处不再做名册/属主校验。
      const row = db
        .prepare("SELECT id, owner_id, name, avatar, description FROM agents WHERE id = ?")
        .get(SYSTEM_AGENT_ID) as AgentRow | undefined;
      if (!row) throw new Error("agent not found");
      const agent = rowToAgent(row);
      // 幂等：同用户与同 agent 只留一个会话。conversation_agents 存「会话挂了哪些 agent」，
      // agent 一对一恰好只挂一个，据此反查即可，不必另建映射表。
      const title = clipByCodePoints((options.title ?? "").trim(), 80);
      const workspace = clipByCodePoints((options.workspace ?? "").trim(), 1024);
      if (!options.fresh) {
        const existing = db
          .prepare(
            `SELECT c.id FROM conversations c
             JOIN conversation_members m ON m.conv_id = c.id AND m.member_id = ?
             JOIN conversation_agents ca ON ca.conv_id = c.id AND ca.agent_id = ?
             WHERE c.kind = 'agent'`,
          )
          .get(userId, SYSTEM_AGENT_ID) as { id: string } | undefined;
        if (existing) return { id: existing.id, type: "agent", agent };
      }
      const id = randomUUID();
      db.prepare("INSERT INTO conversations (id, kind, title, workspace) VALUES (?, 'agent', ?, ?)").run(
        id,
        title || null,
        workspace || null,
      );
      db.prepare("INSERT INTO conversation_members (conv_id, member_id) VALUES (?, ?)").run(id, userId);
      db.prepare("INSERT OR IGNORE INTO conversation_agents (conv_id, agent_id) VALUES (?, ?)").run(
        id,
        SYSTEM_AGENT_ID,
      );
      return { id, type: "agent", agent };
    },
    listAgents() {
      // 单智能体产品：只读内置智能体那唯一一行。
      // 永不 SELECT system_prompt：系统提示词是部署侧内部字段，名册 API 契约不含它。
      const row = db
        .prepare("SELECT id, owner_id, name, avatar, description FROM agents WHERE id = ?")
        .get(SYSTEM_AGENT_ID) as AgentRow | undefined;
      return row ? [rowToAgent(row)] : [];
    },
    // —— M4 共享文件（REQ-025：字节落 <dataDir>/blobs/，SQLite 只留相对键 + 元数据）——
    addFile(meta, contentBase64) {
      const bytes = Buffer.from(contentBase64, "base64");
      const key = blobKeyFor(meta.id);
      const target = resolveBlobPath(getBlobsDir(), key);
      writeFileSync(target, bytes);
      try {
        db.prepare(
          "INSERT INTO shared_files (id, owner, name, mime, size, updated_at, content_base64, blob_key, content_hash) VALUES (?, ?, ?, ?, ?, ?, '', ?, ?)",
        ).run(
          meta.id,
          meta.owner,
          meta.name,
          meta.mime,
          meta.size,
          meta.updatedAt,
          key,
          createHash("sha256").update(bytes).digest("hex"),
        );
      } catch (err) {
        // 落库失败不留孤儿 blob（同 id 重试还能成功）。
        try {
          unlinkSync(target);
        } catch {
          // 忽略：文件可能本就不存在。
        }
        throw err;
      }
      return meta;
    },
    getFile(id) {
      const row = db
        .prepare(
          "SELECT id, owner, name, mime, size, updated_at, content_base64, blob_key FROM shared_files WHERE id = ?",
        )
        .get(id) as
        | {
            id: string;
            owner: string;
            name: string;
            mime: string;
            size: number;
            updated_at: string;
            content_base64: string | null;
            blob_key: string | null;
          }
        | undefined;
      if (!row) return null;
      const meta: SharedFileMeta = {
        id: row.id,
        owner: row.owner,
        name: row.name,
        mime: row.mime,
        size: row.size,
        updatedAt: row.updated_at,
      };
      // 新行：从受夹逼的 blob 文件读；旧行（blob_key 为空）：惰性读 content_base64。
      if (row.blob_key) {
        let path: string;
        try {
          path = resolveBlobPath(getBlobsDir(), row.blob_key);
        } catch {
          // DB 里的键被篡改成越界路径：拒绝读取，绝不在 blobs 目录外打开任何文件。
          return null;
        }
        if (existsSync(path)) return { meta, contentBase64: readFileSync(path).toString("base64") };
        // blob 文件意外丢失时退回旧列（若旧库恰好还留着字节），否则视为不存在。
        return row.content_base64 ? { meta, contentBase64: row.content_base64 } : null;
      }
      return { meta, contentBase64: row.content_base64 ?? "" };
    },
    getFileBuffer(id) {
      const row = db
        .prepare("SELECT id, owner, name, mime, size, updated_at, content_base64, blob_key, content_hash FROM shared_files WHERE id = ?")
        .get(id) as {
          id: string; owner: string; name: string; mime: string;
          size: number; updated_at: string; content_base64: string | null;
          blob_key: string | null; content_hash: string | null;
        } | undefined;
      if (!row) return null;
      const meta: SharedFileMeta = { id: row.id, owner: row.owner, name: row.name, mime: row.mime, size: row.size, updatedAt: row.updated_at };
      let buffer: Buffer | null = null;
      if (row.blob_key) {
        try {
          const p = resolveBlobPath(getBlobsDir(), row.blob_key);
          if (existsSync(p)) buffer = readFileSync(p);
        } catch { return null; }
      }
      if (!buffer) {
        if (!row.content_base64) return null;
        buffer = Buffer.from(row.content_base64, "base64");
      }
      const contentHash = row.content_hash || createHash("sha256").update(buffer).digest("hex");
      return { meta, buffer, contentHash };
    },
    listFiles() {
      const rows = db
        // updatedAt 相同时按 id 兜底，避免同毫秒上传的文件顺序随 rowid 漂移（与内存版同口径，d.412.4.207）。
        .prepare("SELECT id, owner, name, mime, size, updated_at FROM shared_files ORDER BY updated_at DESC, id ASC")
        .all() as Array<{ id: string; owner: string; name: string; mime: string; size: number; updated_at: string }>;
      return rows.map((row) => ({ id: row.id, owner: row.owner, name: row.name, mime: row.mime, size: row.size, updatedAt: row.updated_at }));
    },
    deleteFile(id) {
      const row = db.prepare("SELECT blob_key FROM shared_files WHERE id = ?").get(id) as
        | { blob_key: string | null }
        | undefined;
      const removed = db.prepare("DELETE FROM shared_files WHERE id = ?").run(id).changes > 0;
      if (removed && row?.blob_key) {
        try {
          unlinkSync(resolveBlobPath(getBlobsDir(), row.blob_key));
        } catch {
          // 越界键或文件已不在：只删库行，绝不在 blobs 目录外动手。
        }
      }
      return removed;
    },
    detachTeamAttachment(fileId) {
      return Number(
        db
          .prepare(
            "UPDATE team_tasks SET attachment_file_id = NULL, updated_at = ? WHERE attachment_file_id = ?",
          )
          .run(new Date().toISOString(), fileId).changes,
      );
    },
    userFileBytes(ownerUsername) {
      const row = db
        .prepare("SELECT COALESCE(SUM(size), 0) AS total FROM shared_files WHERE owner = ?")
        .get(ownerUsername) as { total: number };
      return row.total;
    },
    touchUser(userId) {
      db.prepare("UPDATE users SET last_seen_at = ? WHERE id = ?").run(new Date().toISOString(), userId);
    },
    listTeamMembers() {
      const rows = db
        .prepare(
          `SELECT id, username, display_name, avatar, last_seen_at FROM users
           ORDER BY last_seen_at IS NULL, last_seen_at DESC, display_name COLLATE NOCASE`,
        )
        .all() as Array<{
        id: string;
        username: string;
        display_name: string;
        avatar: string | null;
        last_seen_at: string | null;
      }>;
      return rows.map((r) => ({ user: rowToUser(r), lastSeenAt: r.last_seen_at ?? null }));
    },
    listTeamCollaborators(viewerId) {
      // viewer 自己 + 与之共享至少一个工作台团队的人（跨队不串、去重）。
      // 排序放在 JS 里用与内存实现逐字相同的比较器：SQLite 的 COLLATE NOCASE 与
      // JS 的 localeCompare("zh-Hans-CN") 对中文显示名不等价，两 Store 必须同序。
      const rows = db
        .prepare(
          `SELECT DISTINCT u.id, u.username, u.display_name, u.avatar, u.last_seen_at
             FROM users u
            WHERE u.id = ?
               OR u.id IN (
                    SELECT m2.user_id
                      FROM team_members m1
                      JOIN team_members m2 ON m2.team_id = m1.team_id
                     WHERE m1.user_id = ?
                  )`,
        )
        .all(viewerId, viewerId) as Array<{
        id: string;
        username: string;
        display_name: string;
        avatar: string | null;
        last_seen_at: string | null;
      }>;
      return rows
        .map((r) => ({ user: rowToUser(r), lastSeenAt: r.last_seen_at ?? null }))
        .sort((a, b) => {
          if (a.lastSeenAt !== b.lastSeenAt) {
            if (a.lastSeenAt === null) return 1;
            if (b.lastSeenAt === null) return -1;
            return a.lastSeenAt < b.lastSeenAt ? 1 : -1;
          }
          return a.user.displayName.localeCompare(b.user.displayName, "zh-Hans-CN");
        });
    },
    addTeamActivity(actorId, input: TeamActivityInput) {
      mustUser(actorId);
      const now = new Date().toISOString();
      const res = db
        .prepare(
          `INSERT OR IGNORE INTO team_activities
             (id, actor_id, kind, title, detail, status, source_id, occurred_at, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          randomUUID(),
          actorId,
          input.kind,
          input.title,
          input.detail ?? null,
          input.status ?? null,
          input.sourceId,
          input.occurredAt,
          now,
        );
      if (res.changes === 0 && input.kind === "agenda") {
        // 日程档位随时间的推移会变（今天到期 → 已逾期），sourceId 稳定但展示字段要跟着刷新，
        // 否则 INSERT OR IGNORE 会把这一行永远冻结在首次上报时的档位（W2-01，内存 Store 同语义）。
        // detail/status 与内存版一致按「省略即保留」处理：老客户端重传省略这两字段时不能被清成 null
        // （null 会让 listTeamActivities 丢弃整键，造成档位/说明静默丢失）。列名硬编码、值走绑定。
        const sets = ["title = ?", "occurred_at = ?"];
        const vals: SQLInputValue[] = [input.title, input.occurredAt];
        if (input.detail !== undefined) {
          sets.push("detail = ?");
          vals.push(input.detail);
        }
        if (input.status !== undefined) {
          sets.push("status = ?");
          vals.push(input.status);
        }
        vals.push(actorId, input.sourceId);
        db.prepare(
          `UPDATE team_activities SET ${sets.join(", ")} WHERE actor_id = ? AND source_id = ?`,
        ).run(...vals);
      }
      return res.changes > 0;
    },
    listTeamActivities(opts = {}) {
      const limit = Math.min(100, Math.max(1, opts.limit ?? 50));
      const where: string[] = [];
      const params: string[] = [];
      if (opts.before) {
        if (opts.beforeId) {
          // 组合游标：同 occurredAt 的剩余条目按 id 继续翻（内存 Store 同语义）
          where.push("(occurred_at < ? OR (occurred_at = ? AND id < ?))");
          params.push(opts.before, opts.before, opts.beforeId);
        } else {
          where.push("occurred_at < ?");
          params.push(opts.before);
        }
      }
      if (opts.actorId) {
        where.push("actor_id = ?");
        params.push(opts.actorId);
      }
      // 可见范围进 SQL：不能先 LIMIT 再过滤，否则不可见成员的行会占掉名额。
      if (opts.actorIds) {
        if (opts.actorIds.length === 0) return [];
        where.push(`actor_id IN (${opts.actorIds.map(() => "?").join(", ")})`);
        params.push(...opts.actorIds);
      }
      const sql = `SELECT id, actor_id, kind, title, detail, status, source_id, occurred_at, created_at
                   FROM team_activities
                   ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
                   ORDER BY occurred_at DESC, id DESC
                   LIMIT ?`;
      const rows = db.prepare(sql).all(...params, limit) as Array<{
        id: string;
        actor_id: string;
        kind: TeamActivity["kind"];
        title: string;
        detail: string | null;
        status: string | null;
        source_id: string;
        occurred_at: string;
        created_at: string;
      }>;
      return rows.map((r) => ({
        id: r.id,
        actorId: r.actor_id,
        kind: r.kind,
        title: r.title,
        ...(r.detail != null ? { detail: r.detail } : {}),
        ...(r.status != null ? { status: r.status } : {}),
        sourceId: r.source_id,
        occurredAt: r.occurred_at,
        createdAt: r.created_at,
      }));
    },
    countTeamActivities(actorId) {
      const row = db
        .prepare("SELECT COUNT(*) AS n FROM team_activities WHERE actor_id = ?")
        .get(actorId) as { n: number } | undefined;
      return Number(row?.n ?? 0);
    },
    clearTeamActivities(actorId) {
      return Number(db.prepare("DELETE FROM team_activities WHERE actor_id = ?").run(actorId).changes);
    },
    purgeTeamActivities(before) {
      // occurred_at 入库前已归一成 UTC ISO 毫秒形态，字典序即时间序（与内存实现同口径）。
      return Number(
        db.prepare("DELETE FROM team_activities WHERE occurred_at < ?").run(before).changes,
      );
    },
    setTeamActivityClearedAt(actorId, at) {
      mustUser(actorId);
      db.prepare(
        `INSERT INTO team_activity_clears (actor_id, cleared_at) VALUES (?, ?)
         ON CONFLICT(actor_id) DO UPDATE SET cleared_at = excluded.cleared_at`,
      ).run(actorId, at);
    },
    getTeamActivityClearedAt(actorId) {
      const row = db
        .prepare("SELECT cleared_at FROM team_activity_clears WHERE actor_id = ?")
        .get(actorId) as { cleared_at: number } | undefined;
      return row === undefined ? null : Number(row.cleared_at);
    },
    upsertTeamUsage(actorId, input: TeamUsageInput) {
      mustUser(actorId);
      // 覆盖更新：客户端上报的是「该日该模型累计值」，不是增量（重复上报不会翻倍）。
      db.prepare(
        `INSERT INTO team_usage (actor_id, date, model, tokens, unreported, connections, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(actor_id, date, model) DO UPDATE SET
           tokens = excluded.tokens,
           unreported = excluded.unreported,
           connections = excluded.connections,
           updated_at = excluded.updated_at`,
      ).run(
        actorId,
        input.date,
        input.model,
        input.tokens,
        input.unreported ?? 0,
        JSON.stringify(input.connections ?? []),
        new Date().toISOString(),
      );
    },
    listTeamUsage({ from, to, actorIds }) {
      // 可见范围进 SQL（同 listTeamActivities）：先过滤再排序，不可见成员的数据不参与聚合。
      let sql = `SELECT actor_id, date, model, tokens, unreported, connections
           FROM team_usage WHERE date >= ? AND date <= ?`;
      const params: Array<string | number> = [from, to];
      if (actorIds) {
        if (actorIds.length === 0) return [];
        sql += ` AND actor_id IN (${actorIds.map(() => "?").join(", ")})`;
        params.push(...actorIds);
      }
      sql += " ORDER BY date ASC, actor_id ASC, model ASC";
      const rows = db.prepare(sql).all(...params) as Array<{
        actor_id: string;
        date: string;
        model: string;
        tokens: number | null;
        unreported: number;
        connections: string;
      }>;
      return rows.map((r) => {
        let connections: string[] = [];
        try {
          const parsed: unknown = JSON.parse(r.connections);
          if (Array.isArray(parsed)) connections = parsed.filter((x): x is string => typeof x === "string");
        } catch {
          connections = []; // 坏数据不整段失败：连接名只是展示用
        }
        const row: TeamUsageRow = {
          actorId: r.actor_id,
          date: r.date,
          model: r.model,
          tokens: typeof r.tokens === "number" ? r.tokens : null,
          unreported: Number(r.unreported) || 0,
          connections,
        };
        return row;
      });
    },
    clearTeamUsage(actorId) {
      return Number(db.prepare("DELETE FROM team_usage WHERE actor_id = ?").run(actorId).changes);
    },
    setTeamUsageClearedAt(actorId, at) {
      mustUser(actorId);
      db.prepare(
        `INSERT INTO team_usage_clears (actor_id, cleared_at) VALUES (?, ?)
         ON CONFLICT(actor_id) DO UPDATE SET cleared_at = excluded.cleared_at`,
      ).run(actorId, at);
    },
    getTeamUsageClearedAt(actorId) {
      const row = db
        .prepare("SELECT cleared_at FROM team_usage_clears WHERE actor_id = ?")
        .get(actorId) as { cleared_at: number } | undefined;
      return row === undefined ? null : Number(row.cleared_at);
    },
    listWorkspaceTeams(userId) {
      const rows = db
        .prepare(
          `SELECT t.* FROM teams t JOIN team_members m ON m.team_id = t.id
           WHERE m.user_id = ? ORDER BY t.updated_at DESC, t.id ASC`,
        )
        .all(userId) as TeamRow[];
      return rows.map(rowToTeam);
    },
    listTeamBriefs(userId) {
      // 成员顺序在 JS 侧用 sortTeamBriefMembers 统一（d.412.4.189）：
      // 这里只按团队排序；若把成员塞进 SQL 的 ORDER BY，BINARY 下 'member' < 'owner'
      // 会让组长垫底，与内存实现相反。两实现必须共用同一套成员口径。
      const rows = db
        .prepare(
          `SELECT t.id AS team_id, t.name AS team_name, t.goal AS team_goal, t.owner_id,
                  u.id AS user_id, u.display_name, m.role AS member_role
           FROM teams t
           JOIN team_members me ON me.team_id = t.id AND me.user_id = ?
           JOIN team_members m ON m.team_id = t.id
           JOIN users u ON u.id = m.user_id
           ORDER BY t.updated_at DESC, t.id ASC`,
        )
        .all(userId) as {
        team_id: string;
        team_name: string;
        team_goal: string;
        owner_id: string;
        user_id: string;
        display_name: string;
        member_role: TeamMemberRole;
      }[];
      const briefs = new Map<string, TeamBrief>();
      for (const row of rows) {
        let brief = briefs.get(row.team_id);
        if (brief === undefined) {
          brief = {
            id: row.team_id,
            name: row.team_name,
            goal: row.team_goal,
            ownerId: row.owner_id,
            role: row.member_role,
            members: [],
            counts: {
              open: 0,
              done: 0,
              overdue: 0,
              unassigned: 0,
              blocked: 0,
              actionable: 0,
              pendingReview: 0,
            },
          };
          briefs.set(row.team_id, brief);
        }
        brief.members.push({
          id: row.user_id,
          displayName: row.display_name,
          role: row.member_role,
          open: 0,
        });
      }
      // d.256：概览按团队一次性算好（任务表按 team_id 查，团队数量很小）。
      const teamIds = [...briefs.keys()];
      const tasksByTeam = new Map<string, TaskRow[]>();
      if (teamIds.length > 0) {
        const placeholders = teamIds.map(() => "?").join(", ");
        const allTaskRows = db
          .prepare(`SELECT * FROM team_tasks WHERE team_id IN (${placeholders})`)
          .all(...teamIds) as TaskRow[];
        for (const t of allTaskRows) {
          let list = tasksByTeam.get(t.team_id);
          if (!list) { list = []; tasksByTeam.set(t.team_id, list); }
          list.push(t);
        }
      }
      for (const brief of briefs.values()) {
        const taskRows = tasksByTeam.get(brief.id) ?? [];
        const summary = summarizeTeamTasks(taskRows.map(rowToTask));
        brief.counts = summary.counts;
        // 与内存实现同口径：组长在前、同类按中文名排序（d.412.4.189）。
        // 不能靠 SQL 的 `ORDER BY role ASC`——BINARY 下 'member' < 'owner' 会让组长垫底，
        // 组长被 web/teamBrief.ts 的 slice(0,10) 截掉后模型就看不到「谁是组长」。
        brief.members = sortTeamBriefMembers(brief.members);
        brief.role = brief.members.find((member) => member.id === userId)?.role ?? "member";
        for (const member of brief.members) {
          member.open = summary.perMember.get(member.id) ?? 0;
        }
      }
      return [...briefs.values()];
    },
    getWorkspaceTeam(teamId, userId) {
      return visibleTeam(teamId, userId) ? snapshotOf(teamId) : null;
    },
    getTeamMemberRoster(teamId, userId) {
      if (!visibleTeam(teamId, userId)) return null;
      const rows = db
        .prepare(`SELECT u.id, u.display_name, m.role FROM team_members m JOIN users u ON u.id = m.user_id WHERE m.team_id = ?`)
        .all(teamId) as Array<{ id: string; display_name: string; role: string }>;
      return rows.map((r) => ({ userId: r.id, displayName: r.display_name, role: r.role }));
    },
    getCloudSync(userId, scope) {
      const row = db
        .prepare("SELECT payload, updated_at FROM cloud_sync_blobs WHERE user_id = ? AND scope = ?")
        .get(userId, scope) as { payload: string; updated_at: string } | undefined;
      return row ? { payload: row.payload, updatedAt: row.updated_at } : null;
    },
    putCloudSync(userId, scope, payload) {
      const at = new Date().toISOString();
      db.prepare(`INSERT INTO cloud_sync_blobs (user_id, scope, payload, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(user_id, scope) DO UPDATE SET payload = excluded.payload, updated_at = excluded.updated_at`).run(userId, scope, payload, at);
      return at;
    },
    runInTransaction(fn) {
      return runTx(fn);
    },
    createWorkspaceTeam(ownerId, body) {
      const id = randomUUID();
      const at = new Date().toISOString();
      return runTx(() => {
        db.prepare(
          "INSERT INTO teams (id, name, goal, owner_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
        ).run(id, body.name, body.goal ?? "", ownerId, at, at);
        db.prepare(
          "INSERT INTO team_members (team_id, user_id, role, joined_at) VALUES (?, ?, ?, ?)",
        ).run(id, ownerId, "owner", at);
        return snapshotOf(id);
      });
    },
    updateWorkspaceTeam(teamId, actorId, body) {
      const team = visibleTeam(teamId, actorId);
      if (!team) return null;
      if (team.ownerId !== actorId) return "forbidden";
      db.prepare("UPDATE teams SET name = ?, goal = ?, updated_at = ? WHERE id = ?").run(
        body.name ?? team.name,
        body.goal ?? team.goal,
        new Date().toISOString(),
        teamId,
      );
      return snapshotOf(teamId);
    },
    deleteWorkspaceTeam(teamId, actorId) {
      const team = visibleTeam(teamId, actorId);
      if (!team) return null;
      if (team.ownerId !== actorId) return "forbidden";
      // 显式级联：建表时没加外键（内存实现也无法表达），四个删除口要一起清干净。
      // 必须在事务里：断在删 teams 之前就会留下「有 team 行、没成员行」的孤儿团队。
      return runTx(() => {
        // 团队知识库：索引与文档一起清（doc_id 是 FTS 的 UNINDEXED 列，按 team_id 扫一遍）
        if (kbFtsReady) {
          const docs = db
            .prepare("SELECT id FROM team_knowledge_docs WHERE team_id = ?")
            .all(teamId) as Array<{ id: string }>;
          for (const d of docs) unindexKnowledgeDoc(d.id);
        }
        db.prepare("DELETE FROM team_knowledge_docs WHERE team_id = ?").run(teamId);
        // 加入申请：团队没了，待审/历史申请一并清掉（显式级联）
        db.prepare("DELETE FROM team_join_requests WHERE team_id = ?").run(teamId);
        // 任务讨论/动态：建表时没外键，按团队显式级联清掉，不留孤儿（与内存实现同口径）
        db.prepare("DELETE FROM team_task_comments WHERE team_id = ?").run(teamId);
        db.prepare("DELETE FROM team_events WHERE team_id = ?").run(teamId);
        db.prepare("DELETE FROM team_tasks WHERE team_id = ?").run(teamId);
        db.prepare("DELETE FROM team_plans WHERE team_id = ?").run(teamId);
        db.prepare("DELETE FROM team_members WHERE team_id = ?").run(teamId);
        db.prepare("DELETE FROM teams WHERE id = ?").run(teamId);
        return true;
      });
    },
    addWorkspaceMember(teamId, actorId, username) {
      const team = visibleTeam(teamId, actorId);
      if (!team) return null;
      if (team.ownerId !== actorId) return "forbidden";
      const target = db.prepare("SELECT id FROM users WHERE username = ?").get(username) as
        | { id: string }
        | undefined;
      if (!target) return "user_not_found";
      // 先查后插之间有窗口（owner 双击 / 两个请求并发）：事务里再判一次，并把唯一约束
      // 冲突翻译成 already_member —— 否则 Express 默认 500 HTML，和内存实现语义分叉。
      try {
        return runTx(() => {
          if (teamMemberRole(teamId, target.id)) return "already_member" as const;
          db.prepare(
            "INSERT INTO team_members (team_id, user_id, role, joined_at) VALUES (?, ?, ?, ?)",
          ).run(teamId, target.id, "member", new Date().toISOString());
          touchTeam(teamId);
          return snapshotOf(teamId);
        });
      } catch (err) {
        if (err instanceof Error && /UNIQUE|PRIMARY KEY|constraint/i.test(err.message)) {
          return "already_member";
        }
        throw err;
      }
    },
    removeWorkspaceMember(teamId, actorId, targetUserId) {
      const team = visibleTeam(teamId, actorId);
      if (!team) return null;
      if (team.ownerId !== actorId) return "forbidden";
      if (targetUserId === team.ownerId) return "owner";
      if (!teamMemberRole(teamId, targetUserId)) return null;
      // 两条语句必须同生共死：只删成员不解绑会留下「指给非成员」的非法引用。
      return runTx(() => {
        db.prepare("DELETE FROM team_members WHERE team_id = ? AND user_id = ?").run(
          teamId,
          targetUserId,
        );
        // 被移出的人不该继续挂任务：指给他的任务解绑成「待认领」
        db.prepare(
          "UPDATE team_tasks SET assignee_id = NULL, updated_at = ? WHERE team_id = ? AND assignee_id = ?",
        ).run(new Date().toISOString(), teamId, targetUserId);
        touchTeam(teamId);
        return snapshotOf(teamId);
      });
    },
    updateWorkspaceMemberRole(teamId, actorId, targetUserId, role) {
      const team = visibleTeam(teamId, actorId);
      if (!team) return null;
      if (team.ownerId !== actorId) return "forbidden";
      if (targetUserId === team.ownerId) return "owner";
      if (!teamMemberRole(teamId, targetUserId)) return null;
      db.prepare("UPDATE team_members SET role = ? WHERE team_id = ? AND user_id = ?").run(
        role,
        teamId,
        targetUserId,
      );
      touchTeam(teamId);
      return snapshotOf(teamId);
    },

    leaveWorkspaceTeam(teamId, userId) {
      const team = visibleTeam(teamId, userId);
      if (!team) return null;
      // 团队不能无主：owner 先转让或解散，不能自己走掉把团队变成孤儿。
      if (team.ownerId === userId) return "owner";
      // 两条语句必须同生共死：只删成员不解绑会留下「指给非成员」的非法引用。
      return runTx(() => {
        db.prepare("DELETE FROM team_members WHERE team_id = ? AND user_id = ?").run(teamId, userId);
        db.prepare(
          "UPDATE team_tasks SET assignee_id = NULL, updated_at = ? WHERE team_id = ? AND assignee_id = ?",
        ).run(new Date().toISOString(), teamId, userId);
        touchTeam(teamId);
        return snapshotOf(teamId);
      });
    },
    transferTeamOwnership(teamId, actorId, targetUserId) {
      const team = visibleTeam(teamId, actorId);
      if (!team) return null;
      if (team.ownerId !== actorId) return "forbidden";
      if (!teamMemberRole(teamId, targetUserId)) return "not_member";
      // 三条语句必须同生共死：owner_id 改了但角色没换，会让「谁是队长」出现两个答案。
      return runTx(() => {
        const at = new Date().toISOString();
        db.prepare("UPDATE teams SET owner_id = ?, updated_at = ? WHERE id = ?").run(
          targetUserId,
          at,
          teamId,
        );
        // 先降自己再升目标：同一人时第二次写覆盖第一次，最终仍是 owner。
        db.prepare("UPDATE team_members SET role = 'member' WHERE team_id = ? AND user_id = ?").run(
          teamId,
          actorId,
        );
        db.prepare("UPDATE team_members SET role = 'owner' WHERE team_id = ? AND user_id = ?").run(
          teamId,
          targetUserId,
        );
        return snapshotOf(teamId);
      });
    },
    createTeamPlan(teamId, actorId, body) {
      if (!visibleTeam(teamId, actorId)) return null;
      const at = new Date().toISOString();
      const count = db.prepare("SELECT COUNT(*) AS n FROM team_plans WHERE team_id = ?").get(teamId) as {
        n: number;
      };
      const id = randomUUID();
      db.prepare(
        `INSERT INTO team_plans (id, team_id, title, detail, status, order_index, created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        id,
        teamId,
        body.title,
        body.detail ?? "",
        "todo",
        body.orderIndex ?? Number(count.n),
        actorId,
        at,
        at,
      );
      touchTeam(teamId);
      const row = db.prepare("SELECT * FROM team_plans WHERE id = ?").get(id) as PlanRow;
      return rowToPlan(row);
    },
    updateTeamPlan(teamId, planId, actorId, body) {
      if (!visibleTeam(teamId, actorId)) return null;
      const row = db.prepare("SELECT * FROM team_plans WHERE id = ?").get(planId) as
        | PlanRow
        | undefined;
      if (!row || row.team_id !== teamId) return "not_found";
      const current = rowToPlan(row);
      const next: TeamPlanItem = {
        ...current,
        ...(body.title !== undefined ? { title: body.title } : {}),
        ...(body.detail !== undefined ? { detail: body.detail } : {}),
        ...(body.status !== undefined ? { status: body.status } : {}),
        ...(body.orderIndex !== undefined ? { orderIndex: body.orderIndex } : {}),
        updatedAt: new Date().toISOString(),
      };
      db.prepare(
        "UPDATE team_plans SET title = ?, detail = ?, status = ?, order_index = ?, updated_at = ? WHERE id = ?",
      ).run(next.title, next.detail, next.status, next.orderIndex, next.updatedAt, planId);
      touchTeam(teamId);
      return next;
    },
    deleteTeamPlan(teamId, planId, actorId) {
      // 非成员与「方案不存在」同口径（都是 404），不泄露团队存在性
      if (!visibleTeam(teamId, actorId)) return "not_found";
      const row = db
        .prepare("SELECT team_id FROM team_plans WHERE id = ?")
        .get(planId) as { team_id: string } | undefined;
      if (!row || row.team_id !== teamId) return "not_found";
      // 删方案不删任务：归属它的任务解绑成独立任务；两条语句同生共死，
      // 否则只删方案会留下 plan_id 指向不存在方案的悬空引用。
      return runTx(() => {
        db.prepare("DELETE FROM team_plans WHERE id = ?").run(planId);
        db.prepare(
          "UPDATE team_tasks SET plan_id = NULL, updated_at = ? WHERE team_id = ? AND plan_id = ?",
        ).run(new Date().toISOString(), teamId, planId);
        touchTeam(teamId);
        return true;
      });
    },
    listAssignedTeamTasks(userId) {
      const rows = db
        .prepare(
          `SELECT t.*, tm.name AS team_name FROM team_tasks t JOIN teams tm ON tm.id = t.team_id
            WHERE t.assignee_id = ? AND t.status != 'done'
            ORDER BY (t.due_at IS NULL), t.due_at ASC, t.updated_at ASC`,
        )
        .all(userId) as unknown as (TaskRow & { team_name: string })[];
      const out = rows.map((row) => {
        const task = rowToTask(row);
        const openBlockers = (task.blockedBy ?? [])
          .map(
            (id) =>
              db.prepare("SELECT id, title, status FROM team_tasks WHERE id = ?").get(id) as
                | { id: string; title: string; status: string }
                | undefined,
          )
          .filter(
            (dep): dep is { id: string; title: string; status: string } =>
              dep !== undefined && dep.status !== "done",
          )
          .map((dep) => ({ id: dep.id, title: dep.title }));
        return { teamId: row.team_id, teamName: row.team_name, task, openBlockers };
      });
      // 能做的排前面（SQL 已按截止排序，这里只把「还轮不到」的往后挪）。
      out.sort((a, b) => a.openBlockers.length - b.openBlockers.length);
      return out;
    },
    listClaimableTeamTasks(userId) {
      // 「我所在团队 + 没人认领 + 没完成」；JOIN team_members 保证只看得到自己的团队。
      const rows = db
        .prepare(
          `SELECT t.*, tm.name AS team_name FROM team_tasks t
             JOIN teams tm ON tm.id = t.team_id
             JOIN team_members mem ON mem.team_id = t.team_id AND mem.user_id = ?
            WHERE t.assignee_id IS NULL AND t.status != 'done'
            ORDER BY (t.due_at IS NULL), t.due_at ASC, t.updated_at ASC`,
        )
        .all(userId) as unknown as (TaskRow & { team_name: string })[];
      const out = rows.map((row) => {
        const task = rowToTask(row);
        const openBlockers = (task.blockedBy ?? [])
          .map(
            (id) =>
              db.prepare("SELECT id, title, status FROM team_tasks WHERE id = ?").get(id) as
                | { id: string; title: string; status: string }
                | undefined,
          )
          .filter(
            (dep): dep is { id: string; title: string; status: string } =>
              dep !== undefined && dep.status !== "done",
          )
          .map((dep) => ({ id: dep.id, title: dep.title }));
        return { teamId: row.team_id, teamName: row.team_name, task, openBlockers };
      });
      out.sort((a, b) => a.openBlockers.length - b.openBlockers.length);
      return out;
    },
    createTeamTask(teamId, actorId, body) {
      if (!visibleTeam(teamId, actorId)) return null;
      const refError = checkTaskCreateRefs(teamId, actorId, body);
      if (refError !== null) return refError;
      const blockedBy = [
        ...new Set((body.blockedBy ?? []).map((item) => item.trim()).filter((item) => item.length > 0)),
      ];
      const blockerError = validateBlockers(teamId, null, blockedBy);
      if (blockerError !== null) return blockerError;
      const id = randomUUID();
      const at = new Date().toISOString();
      insertTaskRow({ id, teamId, at, actorId, body, blockedBy });
      touchTeam(teamId);
      const row = db.prepare("SELECT * FROM team_tasks WHERE id = ?").get(id) as TaskRow;
      return rowToTask(row);
    },

    createTeamTasksBatch(teamId, actorId, items) {
      if (!visibleTeam(teamId, actorId)) return null;
      // 全部校验与写入放在一个事务里：任何一条引用错误/环路 → 整批回滚，不留半截方案。
      return runTx(() => {
        const tempToId = new Map<string, string>();
        for (const item of items) {
          const tempId = item.tempId?.trim();
          if (!tempId) continue;
          if (tempToId.has(tempId)) return "duplicate_temp_id" as const;
          tempToId.set(tempId, randomUUID());
        }
        const ids = items.map((item) => {
          const tempId = item.tempId?.trim();
          return (tempId && tempToId.get(tempId)) || randomUUID();
        });
        // 现有任务的依赖图（用于跨批环路检测）；新任务之间用上面的 ids 映射。
        const existing = db
          .prepare("SELECT id, blocked_by FROM team_tasks WHERE team_id = ?")
          .all(teamId) as Array<{ id: string; blocked_by: string | null }>;
        const graph = new Map<string, string[]>(existing.map((row) => [row.id, parseBlockedBy(row.blocked_by)]));
        for (let i = 0; i < items.length; i += 1) {
          const item = items[i];
          const refError = checkTaskCreateRefs(teamId, actorId, item);
          if (refError !== null) return refError;
          const dependsOn = [
            ...new Set((item.dependsOn ?? []).map((value) => value.trim()).filter((value) => value.length > 0)),
          ];
          const resolved: string[] = [];
          for (const dep of dependsOn) {
            const mapped = tempToId.get(dep);
            if (mapped) {
              resolved.push(mapped);
              continue;
            }
            const row = db.prepare("SELECT team_id FROM team_tasks WHERE id = ?").get(dep) as
              | { team_id: string }
              | undefined;
            if (!row || row.team_id !== teamId) {
              return tempToId.has(dep) ? ("blocker_cycle" as const) : ("unknown_dependency" as const);
            }
            resolved.push(dep);
          }
          if (item.blockedBy) {
            const extra = item.blockedBy.filter((value) => !resolved.includes(value));
            if (extra.length > 0) {
              const blockerError = validateBlockers(teamId, null, extra);
              if (blockerError !== null) return blockerError;
              resolved.push(...extra);
            }
          }
          if (resolved.length > 5) return "blocker_not_found" as const;
          graph.set(ids[i], resolved);
        }
        // DFS 判环：包括「新任务依赖旧任务、旧任务不反过来依赖新任务」的跨批环路。
        const visiting = new Set<string>();
        const visited = new Set<string>();
        const hasCycle = (id: string): boolean => {
          if (visiting.has(id)) return true;
          if (visited.has(id)) return false;
          visiting.add(id);
          for (const dep of graph.get(id) ?? []) {
            if (hasCycle(dep)) return true;
          }
          visiting.delete(id);
          visited.add(id);
          return false;
        };
        if (ids.some((id) => hasCycle(id))) return "blocker_cycle" as const;

        const at = new Date().toISOString();
        const created: TeamTask[] = [];
        for (let i = 0; i < items.length; i += 1) {
          const item = items[i];
          insertTaskRow({
            id: ids[i],
            teamId,
            at,
            actorId,
            body: { ...item, blockedBy: graph.get(ids[i]) },
            blockedBy: graph.get(ids[i]) ?? [],
          });
          const row = db.prepare("SELECT * FROM team_tasks WHERE id = ?").get(ids[i]) as TaskRow;
          created.push(rowToTask(row));
        }
        touchTeam(teamId);
        return { tasks: created };
      });
    },
    listTeamTaskComments(teamId, taskId) {
      const rows = db
        .prepare(
          "SELECT * FROM team_task_comments WHERE team_id = ? AND task_id = ? ORDER BY created_at ASC, id ASC",
        )
        .all(teamId, taskId) as unknown as TeamTaskCommentRow[];
      return rows.map((r) => ({
        id: r.id,
        teamId: r.team_id,
        taskId: r.task_id,
        authorId: r.author_id,
        text: r.text,
        createdAt: r.created_at,
      }));
    },

    addTeamTaskComment(teamId, taskId, actorId, text) {
      const snapshot = this.getWorkspaceTeam(teamId, actorId);
      if (!snapshot) return "forbidden";
      if (!snapshot.tasks.some((task) => task.id === taskId)) return "not_found";
      const comment = {
        id: randomUUID(),
        teamId,
        taskId,
        authorId: actorId,
        text,
        createdAt: new Date().toISOString(),
      } satisfies TeamTaskComment;
      db.prepare(
        "INSERT INTO team_task_comments (id, team_id, task_id, author_id, text, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      ).run(comment.id, comment.teamId, comment.taskId, comment.authorId, comment.text, comment.createdAt);
      touchTeam(teamId);
      return comment;
    },

    addTeamEvent(event) {
      db.prepare(
        "INSERT INTO team_events (id, team_id, task_id, task_title, actor_id, kind, summary, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      ).run(
        event.id,
        event.teamId,
        event.taskId,
        event.taskTitle,
        event.actorId,
        event.kind,
        event.summary,
        event.createdAt,
      );
    },

    listTeamEvents(teamId, limit = 50, taskId) {
      const size = Math.max(0, Math.min(Math.floor(limit), 200));
      // taskId（d.276）：只回某一件活的流水；空字符串/未传都按「全队」处理。
      const byTask = typeof taskId === "string" && taskId !== "";
      const rows = (
        byTask
          ? db
              .prepare(
                "SELECT * FROM team_events WHERE team_id = ? AND task_id = ? ORDER BY created_at DESC, id DESC LIMIT ?",
              )
              .all(teamId, taskId, size)
          : db
              .prepare(
                "SELECT * FROM team_events WHERE team_id = ? ORDER BY created_at DESC, id DESC LIMIT ?",
              )
              .all(teamId, size)
      ) as unknown as TeamEventRow[];
      return rows.map((r) => ({
        id: r.id,
        teamId: r.team_id,
        taskId: r.task_id,
        taskTitle: r.task_title,
        actorId: r.actor_id,
        kind: r.kind as TeamEvent["kind"],
        summary: r.summary,
        createdAt: r.created_at,
      }));
    },

    /* ───────────────── 团队知识库（SQLite 实现） ───────────────── */

    listTeamKnowledge(teamId, actorId) {
      if (!visibleTeam(teamId, actorId)) return null;
      const rows = db
        .prepare(
          "SELECT * FROM team_knowledge_docs WHERE team_id = ? ORDER BY pinned DESC, updated_at DESC, id ASC",
        )
        .all(teamId) as unknown as TeamKnowledgeRow[];
      return rows.map(rowToKnowledge);
    },

    createTeamKnowledge(teamId, actorId, body) {
      if (!visibleTeam(teamId, actorId)) return null;
      const now = new Date().toISOString();
      const doc: TeamKnowledgeDoc = {
        id: randomUUID(),
        teamId,
        authorId: actorId,
        title: body.title,
        content: body.content,
        sourceVault: body.sourceVault ?? null,
        tags: (body.tags ?? []).slice(),
        pinned: false,
        docType: body.docType ?? "doc",
        version: 1,
        createdAt: now,
        updatedAt: now,
      };
      db.prepare(
        `INSERT INTO team_knowledge_docs
          (id, team_id, author_id, title, content, source_vault, tags, pinned, doc_type, version, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        doc.id, doc.teamId, doc.authorId, doc.title, doc.content, doc.sourceVault,
        JSON.stringify(doc.tags), 0, doc.docType ?? "doc", doc.version ?? 1, doc.createdAt, doc.updatedAt,
      );
      indexKnowledgeDoc(doc);
      return { ...doc, tags: [...doc.tags] };
    },

    getTeamKnowledge(teamId, actorId, docId) {
      if (!visibleTeam(teamId, actorId)) return null;
      const row = db
        .prepare("SELECT * FROM team_knowledge_docs WHERE id = ? AND team_id = ?")
        .get(docId, teamId) as unknown as TeamKnowledgeRow | undefined;
      return row ? rowToKnowledge(row) : null;
    },

    updateTeamKnowledge(teamId, actorId, docId, body) {
      if (!visibleTeam(teamId, actorId)) return null;
      const row = db
        .prepare("SELECT * FROM team_knowledge_docs WHERE id = ? AND team_id = ?")
        .get(docId, teamId) as unknown as TeamKnowledgeRow | undefined;
      if (!row) return null;
      if (row.author_id !== actorId && !isTeamOwner(teamId, actorId)) return "forbidden";
      const prev = rowToKnowledge(row);
      const next: TeamKnowledgeDoc = {
        ...prev,
        title: body.title ?? prev.title,
        content: body.content ?? prev.content,
        tags: body.tags ? body.tags.slice() : prev.tags,
        docType: body.docType ?? prev.docType,
        // 内容版本只在正文/标题真的变了时 +1；改标签/置顶不算新版本。
        version:
          body.content !== undefined || body.title !== undefined
            ? (prev.version ?? 1) + 1
            : prev.version ?? 1,
        updatedAt: new Date().toISOString(),
      };
      db.prepare(
        `UPDATE team_knowledge_docs SET title = ?, content = ?, tags = ?, doc_type = ?, version = ?, updated_at = ? WHERE id = ?`,
      ).run(
        next.title,
        next.content,
        JSON.stringify(next.tags),
        next.docType ?? "doc",
        next.version ?? 1,
        next.updatedAt,
        docId,
      );
      indexKnowledgeDoc(next);
      return { ...next, tags: [...next.tags] };
    },

    deleteTeamKnowledge(teamId, actorId, docId) {
      if (!visibleTeam(teamId, actorId)) return null;
      const row = db
        .prepare("SELECT author_id FROM team_knowledge_docs WHERE id = ? AND team_id = ?")
        .get(docId, teamId) as unknown as { author_id: string } | undefined;
      if (!row) return null;
      if (row.author_id !== actorId && !isTeamOwner(teamId, actorId)) return "forbidden";
      db.prepare("DELETE FROM team_knowledge_docs WHERE id = ?").run(docId);
      unindexKnowledgeDoc(docId);
      return true;
    },

    searchTeamKnowledge(teamId, actorId, query) {
      if (!visibleTeam(teamId, actorId)) return null;
      const q = query.trim();
      if (q.length < 3 || !kbFtsReady) {
        // 短查询 / 索引不可用：LIKE 线性扫描（与内存实现同口径）
        const like = likeContains(q);
        const rows = db
          .prepare(
            `SELECT * FROM team_knowledge_docs
             WHERE team_id = ? AND (lower(title) LIKE ? ESCAPE '\\' OR lower(content) LIKE ? ESCAPE '\\' OR lower(tags) LIKE ? ESCAPE '\\')
             ORDER BY updated_at DESC`,
          )
          .all(teamId, like, like, like) as unknown as TeamKnowledgeRow[];
        return rows.map(rowToKnowledge);
      }
      try {
        // FTS MATCH 只覆盖 title/content（索引无 tags 列），标签命中得靠 tags 列 LIKE 补齐（d.412.4.190）。
        // 两条路用 OR 合并在一条 SQL 里：id 天然唯一，不会重复；仍严格按 team_id 过滤防跨队串数据。
        // 标签存的是 JSON 字符串，LIKE 子串匹配等价于内存版 tags.some(t => t.includes(q))。
        const hits = db
          .prepare(
            `SELECT * FROM team_knowledge_docs
             WHERE team_id = ? AND (
               id IN (SELECT doc_id FROM team_knowledge_fts WHERE team_knowledge_fts MATCH ?)
               OR lower(tags) LIKE ? ESCAPE '\\'
             )
             ORDER BY updated_at DESC`,
          )
          .all(teamId, ftsPhrase(q), likeContains(q)) as unknown as TeamKnowledgeRow[];
        return hits.map(rowToKnowledge);
      } catch (err) {
        // MATCH 语法异常等：回退线性扫描，不让搜索报错（与 messages 的降级策略一致）
        console.warn("[fts] 团队知识库 MATCH 失败，回退扫描：", (err as Error).message);
        const like = likeContains(q);
        const rows = db
          .prepare(
            `SELECT * FROM team_knowledge_docs
             WHERE team_id = ? AND (lower(title) LIKE ? ESCAPE '\\' OR lower(content) LIKE ? ESCAPE '\\' OR lower(tags) LIKE ? ESCAPE '\\')
             ORDER BY updated_at DESC`,
          )
          .all(teamId, like, like, like) as unknown as TeamKnowledgeRow[];
        return rows.map(rowToKnowledge);
      }
    },

    listTeamDirectory(query) {
      const q = query.trim().toLowerCase();
      // 与内存版字面量 includes 同口径：用 likeContains 转义 %/_/\，
      // 否则用户输入里的通配符会放大搜索结果（d.412 同类漂移修复）。
      const like = likeContains(q);
      // 只暴露元数据；成员数按 team_id 聚合，敏感数据一律不查。
      const rows = db
        .prepare(
          `SELECT t.id, t.name, t.goal, t.created_at,
                  (SELECT COUNT(*) FROM team_members m WHERE m.team_id = t.id) AS member_count
           FROM teams t
           WHERE ? = '' OR lower(t.name) LIKE ? ESCAPE '\\' OR lower(t.goal) LIKE ? ESCAPE '\\'
           ORDER BY t.created_at DESC`,
        )
        .all(q, like, like) as unknown as Array<{
        id: string;
        name: string;
        goal: string;
        created_at: string;
        member_count: number;
      }>;
      return rows.map((r) => ({
        id: r.id,
        name: r.name,
        goal: r.goal,
        memberCount: Number(r.member_count),
        createdAt: r.created_at,
      }));
    },
    createJoinRequest(teamId, userId, message) {
      if (!db.prepare("SELECT 1 FROM teams WHERE id = ?").get(teamId)) return null;
      if (db.prepare("SELECT 1 FROM team_members WHERE team_id = ? AND user_id = ?").get(teamId, userId)) {
        return "already_member";
      }
      if (
        db
          .prepare("SELECT 1 FROM team_join_requests WHERE team_id = ? AND user_id = ? AND status = 'pending'")
          .get(teamId, userId)
      ) {
        return "already_pending";
      }
      const req: TeamJoinRequest = {
        id: randomUUID(),
        teamId,
        userId,
        message,
        status: "pending",
        createdAt: new Date().toISOString(),
        reviewedAt: null,
      };
      db.prepare(
        `INSERT INTO team_join_requests (id, team_id, user_id, message, status, created_at, reviewed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run(req.id, req.teamId, req.userId, req.message, req.status, req.createdAt, req.reviewedAt);
      return { ...req };
    },
    listMyJoinRequests(userId) {
      const rows = db
        .prepare("SELECT * FROM team_join_requests WHERE user_id = ? ORDER BY created_at DESC")
        .all(userId) as unknown as TeamJoinRequestRow[];
      return rows.map(rowToJoinRequest);
    },
    listJoinRequests(teamId, actorId) {
      if (!visibleTeam(teamId, actorId)) return null;
      if (!isTeamOwner(teamId, actorId)) return "forbidden";
      const rows = db
        .prepare("SELECT * FROM team_join_requests WHERE team_id = ? ORDER BY created_at ASC")
        .all(teamId) as unknown as TeamJoinRequestRow[];
      return rows.map(rowToJoinRequest);
    },
    reviewJoinRequest(teamId, requestId, actorId, action) {
      if (!visibleTeam(teamId, actorId)) return null;
      if (!isTeamOwner(teamId, actorId)) return "forbidden";
      const row = db.prepare("SELECT * FROM team_join_requests WHERE id = ?").get(requestId) as
        | TeamJoinRequestRow
        | undefined;
      if (!row || row.team_id !== teamId) return null;
      if (row.status !== "pending") return "already_reviewed";
      const at = new Date().toISOString();
      // approve 时原子写成员行（幂等：可能已被 owner 手动拉进来）+ 置状态，同一事务。
      return runTx(() => {
        if (action === "approve") {
          const added = db
            .prepare(
              `INSERT OR IGNORE INTO team_members (team_id, user_id, role, joined_at) VALUES (?, ?, 'member', ?)`,
            )
            .run(teamId, row.user_id, at);
          // 审批通过=成员变更，真插了新成员行时刷新团队 updatedAt（与内存版 !has(key) 同口径；
          // 申请人已被 owner 手动拉进来时 INSERT OR IGNORE 不改行、也不该刷新）。
          if (added.changes > 0) touchTeam(teamId);
        }
        db.prepare("UPDATE team_join_requests SET status = ?, reviewed_at = ? WHERE id = ?").run(
          action === "approve" ? "approved" : "rejected",
          at,
          requestId,
        );
        const next = db.prepare("SELECT * FROM team_join_requests WHERE id = ?").get(requestId) as unknown as
          TeamJoinRequestRow;
        return rowToJoinRequest(next);
      });
    },

    updateTeamTask(teamId, taskId, actorId, body) {
      if (!visibleTeam(teamId, actorId)) return null;
      const row = db.prepare("SELECT * FROM team_tasks WHERE id = ?").get(taskId) as
        | TaskRow
        | undefined;
      if (!row || row.team_id !== teamId) return "not_found";
      if (body.planId) {
        const plan = db.prepare("SELECT team_id FROM team_plans WHERE id = ?").get(body.planId) as
          | { team_id: string }
          | undefined;
        if (!plan || plan.team_id !== teamId) return "plan_not_found";
      }
      if (body.assigneeId && !teamMemberRole(teamId, body.assigneeId)) return "assignee_not_member";
      // 改派给别人 = 派活，同样只有组长可以做（保持原负责人或改回未认领不算）。
      if (
        body.assigneeId !== undefined &&
        body.assigneeId !== null &&
        body.assigneeId !== actorId &&
        body.assigneeId !== row.assignee_id &&
        !isTeamManager(teamId, actorId)
      ) {
        return "not_leader";
      }
      // 任务级权限（d.254）：成员只能动「自己名下」和「还没人认领」的任务；组长不受限。
      if (
        !isTeamManager(teamId, actorId) &&
        row.assignee_id !== null &&
        row.assignee_id !== actorId
      ) {
        return "forbidden";
      }
      const blockedBy =
        body.blockedBy === undefined
          ? undefined
          : [
              ...new Set(
                body.blockedBy.map((item) => item.trim()).filter((item) => item.length > 0),
              ),
            ];
      if (blockedBy !== undefined) {
        const blockerError = validateBlockers(teamId, taskId, blockedBy);
        if (blockerError !== null) return blockerError;
      }
      const at = new Date().toISOString();
      // 退回（d.261，与内存实现同口径）：清空负责人 = 装回待认领，并记下谁退的、为什么。
      // 催办（d.265，与内存实现同口径）。
      const nudged = body.nudge === true;
      if (nudged) {
        if (!isTeamManager(teamId, actorId)) return "forbidden";
        if (row.assignee_id === null || row.assignee_id === actorId || row.status === "done") {
          return "not_nudgeable";
        }
      }
      // 验收（d.272，与内存实现同口径）：只有组长能验收已完成的活。
      const reviewed = body.review !== undefined;
      if (reviewed) {
        if (!isTeamManager(teamId, actorId)) return "forbidden";
        if (row.status !== "done") return "not_reviewable";
      }
      // 状态机收紧（1.3）：已完成任务的胶囊循环是 done→todo（直接回到待认领），
      // 一键就把完成/验收痕迹抹成新任务，绕过验收且不理由。这里堵住这条裸改路径。
      // 注意：done→doing（本人重开继续做、保留结论，见 d.252 测试）是正当代开，仍允许；
      // 组长打回 review:"changes"（带原因、回到 doing）也不受此限。
      if (!reviewed && row.status === "done" && body.status === "todo") {
        return "done_locked";
      }
      const returned = body.assigneeId === null && row.assignee_id !== null;
      const reclaimed = body.assigneeId !== undefined && body.assigneeId !== null;
      const next: TeamTask = {
        ...rowToTask(row),
        ...(body.title !== undefined ? { title: body.title } : {}),
        ...(body.detail !== undefined ? { detail: body.detail } : {}),
        ...(body.planId !== undefined ? { planId: body.planId } : {}),
        ...(body.assigneeId !== undefined ? { assigneeId: body.assigneeId } : {}),
        ...(body.status !== undefined ? { status: body.status } : {}),
        ...(body.priority !== undefined ? { priority: body.priority } : {}),
        ...(body.dueAt !== undefined ? { dueAt: body.dueAt } : {}),
        ...(body.attachmentFileId !== undefined
          ? { attachmentFileId: body.attachmentFileId }
          : {}),
        ...(body.todoGroupId !== undefined ? { todoGroupId: body.todoGroupId } : {}),
        ...(body.todoGroupTitle !== undefined ? { todoGroupTitle: body.todoGroupTitle } : {}),
        ...(body.bagFiles !== undefined ? { bagFiles: body.bagFiles.slice(0, 20) } : {}),
        ...(body.result !== undefined ? { result: body.result } : {}),
        ...(body.progress !== undefined
          ? body.progress === ""
            ? { progress: "", progressAt: null, progressBy: null }
            : { progress: body.progress, progressAt: at, progressBy: actorId }
          : {}),
        // 催办（d.265）：累计次数不清零。
        ...(nudged
          ? { nudgedAt: at, nudgedBy: actorId, nudgeCount: (row.nudge_count ?? 0) + 1 }
          : {}),
        // 验收（d.272）：通过只打标；打回把任务装回进行中，保留 result 作为上一版结论。
        ...(reviewed
          ? body.review === "approve"
            ? {
                reviewState: "approved" as const,
                reviewNote: body.reviewNote ?? row.review_note ?? "",
                reviewedAt: at,
                reviewedBy: actorId,
              }
            : {
                reviewState: "changes" as const,
                reviewNote: body.reviewNote ?? "",
                reviewedAt: at,
                reviewedBy: actorId,
                status: "doing" as const,
                completedAt: null,
                completedBy: null,
              }
          : {}),
        ...(returned
          ? { returnedAt: at, returnedBy: actorId, returnNote: body.returnNote ?? "" }
          : reclaimed
            ? { returnedAt: null, returnedBy: null, returnNote: "" }
            : {}),
        ...(blockedBy !== undefined ? { blockedBy } : {}),
        ...(body.acceptanceCriteria !== undefined
          ? { acceptanceCriteria: body.acceptanceCriteria }
          : {}),
        ...(body.constraints !== undefined ? { constraints: body.constraints } : {}),
        ...(body.knowledgeDocIds !== undefined ? { knowledgeDocIds: body.knowledgeDocIds } : {}),
        ...(body.verificationSummary !== undefined
          ? { verificationSummary: body.verificationSummary }
          : {}),
        // 文档02 P1：每次打回重做累加一次，便于看「返工次数」。
        ...(body.review === "changes"
          ? { reworkCount: (row.rework_count ?? 0) + 1 }
          : {}),
        ...(body.status === "done" && row.status !== "done"
          ? // 打回后重新标完成（d.275）：要重新进待验收，否则组长再也看不到这条。
            { completedAt: at, completedBy: actorId, reviewState: "pending" as const }
          : {}),
        ...(body.status !== undefined && body.status !== "done" && row.status === "done"
          ? { completedAt: null, completedBy: null }
          : {}),
        updatedAt: at,
      };
      db.prepare(
        `UPDATE team_tasks SET plan_id = ?, title = ?, detail = ?, assignee_id = ?, status = ?, priority = ?,
           due_at = ?, attachment_file_id = ?, result = ?, completed_at = ?, completed_by = ?,
           blocked_by = ?, return_note = ?, returned_at = ?, returned_by = ?,
           progress = ?, progress_at = ?, progress_by = ?,
           nudged_at = ?, nudged_by = ?, nudge_count = ?,
           review_state = ?, review_note = ?, reviewed_at = ?, reviewed_by = ?,
           acceptance_criteria = ?, constraints_text = ?, knowledge_doc_ids = ?,
           verification_summary = ?, rework_count = ?,
           todo_group_id = ?, todo_group_title = ?, bag_files_json = ?,
           updated_at = ? WHERE id = ?`,
      ).run(
        next.planId,
        next.title,
        next.detail,
        next.assigneeId,
        next.status,
        next.priority ?? "normal",
        next.dueAt,
        next.attachmentFileId,
        next.result ?? "",
        next.completedAt ?? null,
        next.completedBy ?? null,
        JSON.stringify(next.blockedBy ?? []),
        next.returnNote ?? "",
        next.returnedAt ?? null,
        next.returnedBy ?? null,
        next.progress ?? "",
        next.progressAt ?? null,
        next.progressBy ?? null,
        next.nudgedAt ?? null,
        next.nudgedBy ?? null,
        next.nudgeCount ?? 0,
        next.reviewState ?? "pending",
        next.reviewNote ?? "",
        next.reviewedAt ?? null,
        next.reviewedBy ?? null,
        next.acceptanceCriteria ?? "",
        next.constraints ?? "",
        JSON.stringify((next.knowledgeDocIds ?? []).slice(0, 3)),
        next.verificationSummary ?? "",
        next.reworkCount ?? 0,
        next.todoGroupId ?? null,
        next.todoGroupTitle ?? "",
        JSON.stringify((next.bagFiles ?? []).slice(0, 20)),
        next.updatedAt,
        taskId,
      );
      touchTeam(teamId);
      return next;
    },
    deleteTeamTask(teamId, taskId, actorId) {
      if (!visibleTeam(teamId, actorId)) return "not_found";
      const row = db
        .prepare("SELECT team_id, assignee_id, created_by FROM team_tasks WHERE id = ?")
        .get(taskId) as { team_id: string; assignee_id: string | null; created_by: string } | undefined;
      if (!row || row.team_id !== teamId) return "not_found";
      // 任务级权限（d.254）：组长可删任何任务；成员只能删自己名下的，或自己创建、还没人认领的。
      const ownsTask =
        row.assignee_id === actorId ||
        (row.assignee_id === null && row.created_by === actorId);
      if (!isTeamManager(teamId, actorId) && !ownsTask) return "forbidden";
      db.prepare("DELETE FROM team_tasks WHERE id = ?").run(taskId);
      // 任务讨论（d.271）：删任务时清掉留言，不留孤儿（与内存实现同口径）。
      db.prepare("DELETE FROM team_task_comments WHERE task_id = ?").run(taskId);
      // d.255：删掉的任务不能再当别人的前置。只改 blocked_by，不碰 updated_at
      //（清依赖不是那条任务自己的进度，不该把「多久没动」重置）。
      const dependents = db
        .prepare("SELECT id, blocked_by FROM team_tasks WHERE team_id = ? AND blocked_by LIKE ?")
        .all(teamId, `%${taskId}%`) as Array<{ id: string; blocked_by: string | null }>;
      for (const dep of dependents) {
        const kept = parseBlockedBy(dep.blocked_by).filter((id) => id !== taskId);
        db.prepare("UPDATE team_tasks SET blocked_by = ? WHERE id = ?").run(
          JSON.stringify(kept),
          dep.id,
        );
      }
      touchTeam(teamId);
      return true;
    },
    ensureSystemAgents() {
      // 幂等：登记唯一内置智能体 + 迁移旧自建智能体数据（构造时已跑过一次）。
      ensureSystemAgentRows();
    },
  };
}
