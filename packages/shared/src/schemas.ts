import { z } from "zod";

export const UserSchema = z.object({
  id: z.string().min(1),
  username: z.string().min(3).max(32),
  displayName: z.string().min(1).max(64),
  // data URL base64 头像，与 UpdateProfileBodySchema.avatar 同上限（约 450KB 图片）
  avatar: z.string().max(600_000).optional(),
});
export type User = z.infer<typeof UserSchema>;

/**
 * 智能体名册项。
 *
 * 位置说明：ConversationSchema 的 agent 分支要引用它，而 `const` 有 TDZ——
 * 若 AgentSchema 定义在后面，模块初始化时构造 discriminatedUnion 会撞
 * "Cannot access 'AgentSchema' before initialization"。
 */
export const AgentSchema = z.object({
  id: z.string().min(1),
  owner_id: z.string().nullable(),
  name: z.string().min(1).max(32),
  avatar: z.string().max(600_000).nullable(),
  description: z.string().max(500),
});
export type Agent = z.infer<typeof AgentSchema>;

/**
 * 唯一内置智能体的稳定 id。
 *
 * 产品形态（对齐 Codex / Claude Code）：全产品只有一个智能体，用户不能创建、
 * 修改或删除；会话仍以「agent」形态存在（Conversation.agent / Message.senderType
 * 沿用既有契约），但 agentId 恒等于本常量。
 */
export const SYSTEM_AGENT_ID = "system-assistant";

/**
 * 唯一内置智能体的元数据真源：服务端种子数据与前端展示共用，避免多处字面量漂移。
 * owner_id 必须为 null（表示公共资源，不属于任何用户）。
 */
export const SYSTEM_AGENT: Agent = {
  id: SYSTEM_AGENT_ID,
  owner_id: null,
  name: "和鸣",
  avatar: null,
  description: "和鸣官方预设智能体",
};

export const MessagePayloadSchema = z.object({
  // 上限 20000：与 agent_finish.text 对齐（agent 回复经 finish 直接入库，两处不齐会「入库即违规」）
  text: z.string().max(20000),
  // 消息附件（M4 前置）：引用共享库文件；text 可空串（纯附件消息）
  // E2E Task 5：key=附件密钥 base64（32B→44 字符），随消息进密文（PlainEnvelope.file.key 同源）；
  // legacy 明文附件无 key → 渲染层走明文 content 直通（规格 §2.4 文件边界）。空串/超长拒绝。
  file: z
    .object({
      id: z.string().min(1),
      name: z.string().min(1).max(255),
      mime: z.string().min(1).max(128),
      size: z.number().int().min(0),
      key: z.string().min(1).max(128).optional(),
      // 文档解析出的文本（PDF/Office 在前端解析，随消息重新加密上行）。
      // 上限与正文 text 对齐：它是给模型的上下文，过大只会挤掉对话本身。
      // 客户端解析时已截断到 16000，这里留余量到 20000。
      text: z.string().max(20000).optional(),
    })
    .optional(),
});
export type MessagePayload = z.infer<typeof MessagePayloadSchema>;

export const MessageSchema = z.object({
  id: z.string().min(1),
  conversationId: z.string().min(1),
  senderType: z.enum(["user", "agent"]),
  senderId: z.string().min(1),
  payload: MessagePayloadSchema,
  createdAt: z.string(),
  // E2E 信封（Task 2，设计 §3.3）：enc 恒有；default 只作用于解析侧——
  // 存量 JSON（旧服务端/旧缓存）无 enc → 视为 plain，输出侧类型仍为必填。
  enc: z.enum(["plain", "e2e"]).default("plain"),
  // 信封公开元数据（仅 enc="e2e" 时出现）：cipher 上限 262144（约 196KB 密文，
  // 覆盖附件消息）；chainKid=发送链指纹上限 64（sha256 base64url 43 字符留余量）；n=链索引。
  cipher: z.string().max(262144).optional(),
  chainKid: z.string().max(64).optional(),
  n: z.number().int().min(0).optional(),
});
export type Message = z.infer<typeof MessageSchema>;

/** Store.addMessage 信封入参（服务端内部契约）：enc="plain" 可整体省略（缺省 plain）。 */
export interface MessageEnvelope {
  enc: "plain" | "e2e";
  cipher?: string;
  chainKid?: string;
  n?: number;
}

const WsClientEventUnion = z.discriminatedUnion("type", [
  // —— 首帧鉴权（d.30 · P0-3）——
  // 连接建立后**第一帧**必须是这个：token 走消息体，不再走 URL query
  // （query 会进 nginx access_log 与任何中间代理日志）。
  //
  // 约定：auth 帧是**唯一**允许在未鉴权状态下发送的事件；服务端在收到它之前
  // 不登记 socket，因此未鉴权连接收不到任何业务事件。
  z.object({
    type: z.literal("auth"),
    token: z.string().min(1).max(512),
  }),
  z.object({
    type: z.literal("send_message"),
    conversationId: z.string().min(1),
    payload: MessagePayloadSchema,
    // 信封判别（Task 2）：enc 缺省 plain（旧客户端直发兼容）；cipher/chainKid/n 仅 e2e 用。
    enc: z.enum(["plain", "e2e"]).default("plain"),
    cipher: z.string().max(262144).optional(),
    chainKid: z.string().max(64).optional(),
    n: z.number().int().min(0).optional(),
  }),
  z.object({
    type: z.literal("agent_chunk"),
    conversationId: z.string().min(1),
    agentId: z.string().min(1),
    streamId: z.string().min(1),
    // min(1) 下沉到联合体 superRefine：密文 chunk 的 text 恒为空串（内容只进 cipher），
    // 明文 chunk（无 cipher，旧客户端兼容）仍要求非空——成员级直接 min(1) 会拒掉密文形态。
    text: z.string().max(4000),
    // E2E 流式信封（Task 4，设计 §5.3）：cipher 必带 chainKid/n（收端开信封）与 index
    //（AAD=convId+streamId+index 绑定）。缺 cipher = 明文 chunk（legacy 路径）。
    cipher: z.string().max(262144).optional(),
    chainKid: z.string().max(64).optional(),
    n: z.number().int().min(0).optional(),
    index: z.number().int().min(0).optional(),
  }),
  z.object({
    type: z.literal("agent_finish"),
    conversationId: z.string().min(1),
    agentId: z.string().min(1),
    streamId: z.string().min(1),
    // 与 MessagePayloadSchema.text 同上限：finish 文本直接入 messages.payload（不改写），
    // 宽于 payload 会出现「schema 过了、入库即违规」的缝
    text: z.string().max(20000),
    // E2E（Task 4）：finish 也走信封——text 置空、全文进 cipher，服务端按信封入库（§5.3）
    cipher: z.string().max(262144).optional(),
    chainKid: z.string().max(64).optional(),
    n: z.number().int().min(0).optional(),
  }),
  // 双向事件（设计 §3）：客户端上报流失败（aborted/provider_error），服务端回 forbidden。
  // 形状与 WsServerEventSchema 的 agent_error 成员一致（同构复用，见 ws.ts）。
  // E2E（fix I2）：错误正文可回显供应商请求片段 → 同款信封（message 置空、全文进 cipher，
  // 明文路径的 min(1) 约束由联合体 superRefine 按形态分派）。
  z.object({
    type: z.literal("agent_error"),
    conversationId: z.string().min(1),
    agentId: z.string().min(1),
    streamId: z.string().min(1),
    code: z.string().min(1),
    message: z.string().max(1000),
    cipher: z.string().max(262144).optional(),
    chainKid: z.string().max(64).optional(),
    n: z.number().int().min(0).optional(),
  }),
]);

/**
 * send_message 信封跨字段约束（superRefine 挂在联合体上：Zod 3 的 discriminatedUnion
 * 不接受 ZodEffects 成员，且 superRefine 需看到 enc 的 default 结果）：
 *   enc="e2e" → cipher 必带且非空（空串按缺处理），且必须同时带 chainKid/n；
 *               否则服务端会存下无法解密的密封消息（其它 agent_* 密封分支同口径）。
 *   enc="plain" → 必不带 cipher（明文路径不得夹带信封字段）。
 * agent 流式信封（Task 4，设计 §5.3）同口径：
 *   agent_chunk 无 cipher → text min(1)（明文 legacy 路径，成员级已放宽）；
 *   agent_chunk 有 cipher → 必带 chainKid/n/index 且 text 必须为空串（防明文夹带泄漏）；
 *   agent_finish 有 cipher → 必带 chainKid/n 且 text 必须为空串。
 */
export const WsClientEventSchema = WsClientEventUnion.superRefine((ev, ctx) => {
  if (ev.type === "send_message") {
    if (ev.enc === "e2e") {
      if (!ev.cipher) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["cipher"],
          message: "e2e message requires cipher",
        });
      }
      // 只带 cipher 不足以解密：openMessage 缺少 chainKid/n 会永久 defer。
      if (ev.chainKid === undefined || ev.n === undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["chainKid"],
          message: "sealed send_message requires chainKid and n",
        });
      }
    } else if (ev.cipher !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["cipher"],
        message: "plain message must not carry cipher",
      });
    }
    return;
  }
  if (ev.type === "agent_chunk") {
    if (ev.cipher !== undefined) {
      if (!ev.cipher) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["cipher"],
          message: "agent_chunk cipher must be non-empty",
        });
        return;
      }
      if (ev.chainKid === undefined || ev.n === undefined || ev.index === undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["chainKid"],
          message: "sealed agent_chunk requires chainKid, n and index",
        });
      }
      if (ev.text !== "") {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["text"],
          message: "sealed agent_chunk must not carry plaintext text",
        });
      }
    } else if (ev.text.length < 1) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["text"],
        message: "agent_chunk text required",
      });
    }
    return;
  }
  if (ev.type === "agent_error") {
    if (ev.cipher !== undefined) {
      if (!ev.cipher) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["cipher"],
          message: "agent_error cipher must be non-empty",
        });
        return;
      }
      if (ev.chainKid === undefined || ev.n === undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["chainKid"],
          message: "sealed agent_error requires chainKid and n",
        });
      }
      if (ev.message !== "") {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["message"],
          message: "sealed agent_error must not carry plaintext message",
        });
      }
    } else if (ev.message.length < 1) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["message"],
        message: "agent_error message required",
      });
    }
    return;
  }
  if (ev.type === "agent_finish" && ev.cipher !== undefined) {
    if (!ev.cipher) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["cipher"],
        message: "agent_finish cipher must be non-empty",
      });
      return;
    }
    if (ev.chainKid === undefined || ev.n === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["chainKid"],
        message: "sealed agent_finish requires chainKid and n",
      });
    }
    if (ev.text !== "") {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["text"],
        message: "sealed agent_finish must not carry plaintext text",
      });
    }
  }
});
/**
 * 客户端事件类型取 **input** 侧：enc 带 default("plain")——构造 send_message 时可省略
 * （旧客户端直发兼容由 schema default 落地）；服务端经 safeParse 拿到的仍是 output
 * （enc 恒有）。与 Message（消费侧，取 output/恒有字段）方向相反，属刻意区分。
 */
export type WsClientEvent = z.input<typeof WsClientEventSchema>;

/**
 * 团队协作信号的脱敏载荷（文档02 §3.6）。
 *
 * 隐私铁律：只允许出现团队名/任务标题摘要（≤60 字）、人名与语义动作；
 * 不携带任务 detail、讨论正文、本地对话内容或文件路径。
 * 与 web `lib/team/teamSignals.ts` 的 TeamIslandSignal 一一对应（服务端不下发 primaryAction，
 * 由收端按 kind 本地生成，避免把导航结构写进 WS 契约）。
 */
export const TeamSignalSchema = z.object({
  /** 去重键（如 `team:nudge:<taskId>:<nudgeCount>`），重连重复推送按它折叠。 */
  dedupeKey: z.string().min(1).max(160),
  tier: z.enum(["p0_interrupt", "p1_aggregate", "p2_silent"]),
  kind: z.string().min(1).max(40),
  teamId: z.string().min(1),
  teamName: z.string().min(1).max(60),
  taskId: z.string().optional(),
  /** 任务标题或信号主标题（单行、≤60 字）。 */
  title: z.string().min(1).max(60),
  summary: z.string().max(60),
  occurredAt: z.string().min(1),
  /** 操作发起人显示名（可选；用于「谁催了你」）。 */
  actorName: z.string().max(60).optional(),
});
export type TeamSignal = z.infer<typeof TeamSignalSchema>;
export type TeamSignalTier = TeamSignal["tier"];
export type TeamSignalKind = TeamSignal["kind"];

export const WsServerEventSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("message_new"),
    message: MessageSchema,
    streamId: z.string().optional(),
  }),
  z.object({
    type: z.literal("error"),
    code: z.string().min(1),
    message: z.string().min(1),
  }),
  z.object({
    type: z.literal("agent_chunk"),
    conversationId: z.string().min(1),
    agentId: z.string().min(1),
    streamId: z.string().min(1),
    // 收端两种形态并存：明文 text（legacy 触发端）/ 密文信封（text 空串 + cipher 字段）——
    // 广播面不加约束（客户端事件侧的 superRefine 已卡住源头）
    text: z.string().max(4000),
    cipher: z.string().max(262144).optional(),
    chainKid: z.string().max(64).optional(),
    n: z.number().int().min(0).optional(),
    index: z.number().int().min(0).optional(),
  }),
  /**
   * 消息被删掉了（d.298）：现在只有「按 id 删」这一条路（`/rewind` 的对话那一半），
   * 删除是**幂等**的——别的窗口收到后按 id 摘本地镜像即可，重复收到也只是白摘一次。
   *
   * 为什么必须广播：d.293 的删除只回了发起方，另一个窗口/另一台设备上的同一段对话
   * 会一直留着，直到手动刷新才「突然消失」。
   */
  z.object({
    type: z.literal("messages_deleted"),
    conversationId: z.string().min(1),
    ids: z.array(z.string().min(1).max(64)).min(1).max(500),
  }),
  z.object({
    type: z.literal("agent_error"),
    conversationId: z.string().min(1),
    agentId: z.string().min(1),
    streamId: z.string().min(1),
    code: z.string().min(1),
    // 密文错误（fix I2）message 为空串 + cipher 透传；明文（服务端自产 forbidden 等）非空
    message: z.string().max(1000),
    cipher: z.string().max(262144).optional(),
    chainKid: z.string().max(64).optional(),
    n: z.number().int().min(0).optional(),
  }),
  /**
   * 团队高价值协作信号（文档02 §3.6 / §5.1）：只走摘要，绝不携带任务正文、
   * 评论长文或任何本地会话内容。收端按 tier 分级路由（通知中心 / 静默刷新）。
   */
  z.object({
    type: z.literal("team_signal"),
    signal: TeamSignalSchema,
  }),
]);
export type WsServerEvent = z.infer<typeof WsServerEventSchema>;

export const RegisterBodySchema = z.object({
  username: z.string().min(3).max(32).regex(/^[a-zA-Z0-9_]+$/),
  password: z.string().min(6).max(128),
  displayName: z.string().min(1).max(64),
});
export type RegisterBody = z.infer<typeof RegisterBodySchema>;

export const LoginBodySchema = z.object({
  username: z.string().min(3).max(32),
  // 登录端不规定密码策略（策略在注册侧 RegisterBodySchema），
  // 否则 HEMING_SEED_USERS 播种的短密码账号（如 admin/admin）无法登录。
  password: z.string().min(1).max(128),
});
export type LoginBody = z.infer<typeof LoginBodySchema>;

/** PUT /api/me：avatar 为 data URL base64 字符串（如 data:image/png;base64,...），上限约 450KB 图片。 */
export const UpdateProfileBodySchema = z.object({
  displayName: z.string().min(1).max(64),
  avatar: z.string().max(600_000).optional(),
});
export type UpdateProfileBody = z.infer<typeof UpdateProfileBodySchema>;

/**
 * d.54 团队系统：人类私聊 / 群聊已删除，会话只剩「用户 ↔ 智能体」一种是聊天。
 * 不再用 discriminatedUnion——保留 type 字段是为了旧缓存解析时的向后兼容。
 */
export const ConversationSchema = z.object({
  type: z.literal("agent"),
  id: z.string().min(1),
  agent: AgentSchema,
  unreadCount: z.number().int().min(0),
  /** 会话名（用户/客户端起的标题；空 = 尚未命名，界面按首条消息或时间兜底）。 */
  title: z.string().max(80).optional(),
  /** 最后一条消息时间（ISO）；无消息为 null。 */
  lastMessageAt: z.string().nullable().optional(),
  /**
   * 归属的工作区 = 本机一个文件夹的绝对路径。
   *
   * 两种用途：
   * 1. 左栏按文件夹分组（d.147.4.91.11）；
   * 2. **文件权限**（d.153.4.95.11 起）：这个文件夹自动成为本会话智能体的可写根，
   *    智能体能在其中建/读/改/搜文件；写根之外仍然走 HITL 询问或拒绝。
   *
   * 语义变化前（d.152 及以前）这里只做分组，路径不参与任何工具权限判断。缺省/空 =
   * 「未分组」：不自动开放任何目录（但仍可用「设置 → 文件编辑」里手动加的可写根）。
   */
  workspace: z.string().max(1024).optional(),
});
export type Conversation = z.infer<typeof ConversationSchema>;

/** 工作区 = 本机一个文件夹（绝对路径）。用户自己加进列表的，用于给会话归类。 */
export const WorkspaceSchema = z.object({
  path: z.string().min(1).max(1024),
  updatedAt: z.string(),
});
export type Workspace = z.infer<typeof WorkspaceSchema>;

/**
 * 建会话：产品只有一个内置智能体（`SYSTEM_AGENT`），`agentId` 已无意义。
 *
 * - `agentId` 可选，仅为兼容旧客户端/旧链接；服务端会静默归一为内置智能体；
 * - 缺省保持旧行为：同一用户幂等复用（老客户端/旧链接不受影响）；
 * - `fresh: true` = 新建一段新会话（Claude Code 式「多段对话」）；
 * - `title` 可选，创建时即可带标题（界面后续也会在首条消息后 PATCH）；
 * - `workspace` 可选：建在本机哪个文件夹工作区下（缺省 = 未分组）。
 */
export const AgentConversationBodySchema = z.object({
  agentId: z.string().min(1).optional(),
  fresh: z.boolean().optional(),
  title: z.string().max(80).optional(),
  workspace: z.string().max(1024).optional(),
});

/** 改会话标题（PATCH /api/conversations/:id）：空串 = 清除标题。 */
export const UpdateConversationBodySchema = z.object({
  title: z.string().max(80),
});

/** 把会话挪到另一个工作区（PATCH /api/conversations/:id/workspace）：null 或空串 = 未分组。 */
export const UpdateConversationWorkspaceBodySchema = z.object({
  workspace: z.string().max(1024).nullable(),
});

/** 新增工作区（POST /api/workspaces）：同一路径幂等复用，只刷新 updated_at。 */
export const AddWorkspaceBodySchema = z.object({
  path: z.string().min(1).max(1024),
});

export const SharedFileMetaSchema = z.object({
  id: z.string().min(1),
  owner: z.string().min(1),
  name: z.string().min(1),
  mime: z.string().min(1),
  size: z.number().int().nonnegative(),
  updatedAt: z.string(),
});
export type SharedFileMeta = z.infer<typeof SharedFileMetaSchema>;

export const CreateFileBodySchema = z.object({
  name: z.string().min(1).max(255),
  mime: z.string().min(1).max(128),
  contentBase64: z.string().max(20_000_000),
});
export type CreateFileBody = z.infer<typeof CreateFileBodySchema>;

// —— E2E Task 2：公钥分发与明文重加密契约（设计 §3.1/§7）——

/**
 * 每设备公钥包：IK 双键（ECDH 密钥协商 + ECDSA 签名链）+ 签名预键 SPK。
 * base64(SPKI) P-256 实长 124 字符内、ECDSA 签名 DER→base64 128 字符内，
 * 上限 512 放足余量；spk.createdAt 为生成时刻（epoch ms，防 SPK 陈旧用）。
 * 首版不做 OPK：不设 opks 字段（带 opks 的请求体按未知键剥掉，见测试锁定）。
 */
export const E2eDeviceKeysSchema = z.object({
  ikEcdh: z.string().min(1).max(512),
  ikSign: z.string().min(1).max(512),
  spk: z.object({
    pub: z.string().min(1).max(512),
    sig: z.string().min(1).max(512),
    createdAt: z.number().int().min(0),
  }),
});
export type E2eDeviceKeys = z.infer<typeof E2eDeviceKeysSchema>;

/** PUT /api/e2e/keys：仅登记本人（userId 取自登录态，body 不含 userId）。 */
export const PutE2eKeysBodySchema = E2eDeviceKeysSchema;
export type PutE2eKeysBody = E2eDeviceKeys;

/** GET /api/e2e/keys 响应：{[userId]: devices[]}（登录可读全部用户设备公钥）。 */
export const E2eKeysResponseSchema = z.record(z.string(), z.array(E2eDeviceKeysSchema));
export type E2eKeysResponse = z.infer<typeof E2eKeysResponseSchema>;

/**
 * PUT /api/messages/:id/reencrypt：把本人 plain 消息原子重封为 e2e 信封（设计 §7）。
 * body 即目标信封——enc 恒为 "e2e"（plain 重封无意义 → 400），cipher 必带非空。
 */
export const ReencryptBodySchema = z.object({
  enc: z.literal("e2e"),
  cipher: z.string().min(1).max(262144),
  chainKid: z.string().max(64).optional(),
  n: z.number().int().min(0).optional(),
});
export type ReencryptBody = z.infer<typeof ReencryptBodySchema>;

/**
 * 按 id 删消息（d.291，`/rewind` 的对话那一半）。
 *
 * 为什么按 id 而不是按「第几条」：客户端可能只加载了最近一段消息，用序号会让
 * 「删后面 N 条」在不同窗口下删错东西；id 是它真正看见的那几条，删不到就当作已经没了。
 * 上限 500：一次回退通常只有几十条，上限只用来挡住畸形的大数组。
 */
export const DeleteMessagesBodySchema = z.object({
  ids: z.array(z.string().min(1).max(64)).min(1).max(500),
});
export type DeleteMessagesBody = z.infer<typeof DeleteMessagesBodySchema>;

// —— d.54 团队系统（去 IM）：名册、在线状态与动向摘要 ——

/** 动向类型：任务 / AI 对话 / 幕僚 / 日程里程碑 / 成员加入。 */
export const TeamActivityKindSchema = z.enum(["task", "agent", "staff", "agenda", "join"]);
export type TeamActivityKind = z.infer<typeof TeamActivityKindSchema>;

/** ISO 时间字符串（允许带毫秒）；只做可解析性校验，不锁定时区写法。 */
const IsoTimeSchema = z
  .string()
  .min(1)
  .max(64)
  .refine((v) => Number.isFinite(Date.parse(v)), { message: "invalid timestamp" });

/**
 * 入库用的时间：校验 + 归一化成 toISOString()（毫秒 + Z）。
 *
 * 为什么必须归一化：动向/任务是按时间字符串做游标比较的（occurredAt >= before），
 * 客户端可能写 2026-11-01T08:00:00Z、+08:00、带毫秒三种写法，字符串比较会错位 →
 * 翻页时同一条重复出现或整条丢弃。存成一种写法后比较与展示才确定。
 */
const IsoTimeInputSchema = IsoTimeSchema.transform((v) => new Date(v).toISOString());

/**
 * 动向 occurredAt 的可接受区间：允许 5 分钟客户端时钟漂移，但拒绝「未来」。
 *
 * 之前只校验「可解析」，一条 `9999-12-31T…` 会永久置顶：动向流是 `occurredAt DESC` 游标分页，
 * 置顶条永远在第一条，后面所有内容都翻不出来——一个人就能把全站动向流钉死。
 * 过老的时间同样没意义（列表本身只展示最近 50 条）。
 */
const ACTIVITY_FUTURE_SKEW_MS = 5 * 60 * 1000;
const ACTIVITY_MAX_AGE_MS = 400 * 24 * 60 * 60 * 1000;

/**
 * 客户端上报的动向摘要。
 *
 * 白名单字段是刻意的：正文、提示词、工具参数、任务结果、日程证据都不在契约里，
 * 服务端无从接收，客户端也无处夹带。
 *
 * ★ `title` / `detail` / `status` 不是自由文本：对 task/agenda 两类，它们只能是
 * **标题与状态摘要**（服务端白名单见下方 `TASK_ACTIVITY_*` / `AGENDA_ACTIVITY_*`）。
 * 这样「不含正文」的隐私承诺不再只靠客户端自觉——客户端即使想夹带也过不了闸。
 *
 * 任务类的 `title` 尤其要钉死：本机任务标题是从**用户提问首行**裁出来的
 * （`web/src/lib/tasks/store.ts` 的 `taskTitle`），早期实现直接把它上报，
 * 等于把提示词交给全站同事。
 */
const TeamActivityBaseSchema = z.object({
  kind: TeamActivityKindSchema,
  // .trim() 之后再判长度：纯空白的 title 之前能过 min(1)，被当成「有标题」入库。
  title: z.string().trim().min(1).max(200),
  detail: z.string().trim().max(500).optional(),
  status: z.string().trim().max(40).optional(),
  /** 客户端确定性幂等键：同一 actor 下重复上报只入一条。 */
  sourceId: z.string().min(1).max(200),
  occurredAt: IsoTimeInputSchema,
});
export type TeamActivityInput = z.infer<typeof TeamActivityBaseSchema>;

/**
 * 任务摘要的合法 title：只有这个固定占位词。
 *
 * 与 `web/src/lib/team/share.ts` 的 `TASK_ACTIVITY_TITLE` 一字不差；
 * 精确集合而非正则，避免「任务：<正文>」这类夹带蒙混过关。
 */
const TASK_ACTIVITY_TITLES = new Set(["任务"]);
/** 任务摘要的合法 detail（与 `lib/team/share.ts` 的 `TASK_STATUS_LABEL` 一字不差）。 */
const TASK_ACTIVITY_DETAILS = new Set([
  "任务 · 进行中",
  "任务 · 已完成",
  "任务 · 失败",
  "任务 · 已中断",
]);
/** 任务摘要的合法 status。 */
const TASK_ACTIVITY_STATUSES = new Set(["running", "done", "failed", "cancelled"]);
/** 日程摘要的合法 detail（与 `lib/team/share.ts` 的 `BUCKET_LABEL` 一字不差）。 */
const AGENDA_ACTIVITY_DETAILS = new Set([
  "日程 · 已逾期",
  "日程 · 今天到期",
  "日程 · 24 小时内到期",
]);
/** 日程摘要的合法 status。 */
const AGENDA_ACTIVITY_STATUSES = new Set(["overdue", "today", "next24h"]);

/** 摘要被拒时的统一中文文案（400 直接透给用户，不暴露字段路径）。 */
const ACTIVITY_SUMMARY_ONLY = "只接受标题与状态摘要";

/**
 * 写侧动向输入：`kind` 为 task / agenda 时，`title` / `detail` / `status` 只能取状态摘要白名单
 * （用精确集合而不是正则——正则容易放过「任务 · 进行中（正文…）」这类夹带）。
 * 其他 kind（agent / staff / join）保持自由文本现状。
 */
export const TeamActivityInputSchema = TeamActivityBaseSchema.superRefine((v, ctx) => {
  if (v.kind === "task") {
    if (!TASK_ACTIVITY_TITLES.has(v.title)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["title"], message: ACTIVITY_SUMMARY_ONLY });
    }
    if (v.detail !== undefined && !TASK_ACTIVITY_DETAILS.has(v.detail)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["detail"], message: ACTIVITY_SUMMARY_ONLY });
    }
    if (v.status !== undefined && !TASK_ACTIVITY_STATUSES.has(v.status)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["status"], message: ACTIVITY_SUMMARY_ONLY });
    }
  } else if (v.kind === "agenda") {
    if (v.detail !== undefined && !AGENDA_ACTIVITY_DETAILS.has(v.detail)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["detail"], message: ACTIVITY_SUMMARY_ONLY });
    }
    if (v.status !== undefined && !AGENDA_ACTIVITY_STATUSES.has(v.status)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["status"], message: ACTIVITY_SUMMARY_ONLY });
    }
  }

  // occurredAt 必须在「过去 400 天 ~ 未来 5 分钟」之间：否则一条未来时间就能永久置顶。
  const occurredMs = Date.parse(v.occurredAt);
  if (occurredMs > Date.now() + ACTIVITY_FUTURE_SKEW_MS) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["occurredAt"], message: "发生时间不能在未来" });
  } else if (occurredMs < Date.now() - ACTIVITY_MAX_AGE_MS) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["occurredAt"], message: "发生时间太久远" });
  }
});

/**
 * 读侧动向（服务端输出）：**不套用上面那条写侧白名单**。
 *
 * 老库存里可能已经有收紧前写入的自由文本，读出来再校验只会让整条列表 500；
 * 展示层按 `status` 派生标签、不直出 `detail`（见 `lib/team/labels.ts`）。
 */
export const TeamActivitySchema = TeamActivityBaseSchema.extend({
  id: z.string().min(1),
  actorId: z.string().min(1),
  createdAt: IsoTimeSchema,
});
export type TeamActivity = z.infer<typeof TeamActivitySchema>;

export const CreateTeamActivitiesBodySchema = z.object({
  items: z.array(TeamActivityInputSchema).min(1).max(50),
});
export type CreateTeamActivitiesBody = z.infer<typeof CreateTeamActivitiesBodySchema>;

/** 名册成员：用户资料 + 最近活跃 + 当前是否在线（在线态只在服务端进程内，不落库）。 */
export const TeamMemberSchema = z.object({
  user: UserSchema,
  lastSeenAt: z.string().nullable(),
  online: z.boolean(),
});
export type TeamMember = z.infer<typeof TeamMemberSchema>;

export const TeamRosterSchema = z.object({
  members: z.array(TeamMemberSchema),
  onlineCount: z.number().int().min(0),
});
export type TeamRoster = z.infer<typeof TeamRosterSchema>;

export const TeamActivityListSchema = z.object({
  activities: z.array(TeamActivitySchema),
});
export type TeamActivityList = z.infer<typeof TeamActivityListSchema>;

export const TeamActivityWriteResultSchema = z.object({
  inserted: z.number().int().min(0),
  skipped: z.number().int().min(0),
});
export type TeamActivityWriteResult = z.infer<typeof TeamActivityWriteResultSchema>;

// —— ②-3 团队用量：白名单摘要的服务端聚合 ——
//
// 隐私红线与团队动向同口径：请求体里**只有**「自然日 / 模型名 / 连接名 / token 数 /
// 未上报轮数」五个维度——提示词、对话正文、工具参数、任务结果、文件都不在契约里，
// 客户端无从夹带，服务端也无处接收。响应里的全站排行只给聚合数与显示名，**不给明细**。

/**
 * 自然日键 `YYYY-MM-DD`：由客户端按**本地时区**算好，服务端不猜时区（跨时区口径不会劈叉）。
 * 形状之外还要过日历校验：`2026-13-01`、`2026-02-31` 这类滚月/滚日必须拒，
 * 否则服务端会静默把它当成另一天去聚合。
 */
const DayKeySchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "invalid day key")
  .refine((v) => {
    const [y, m, d] = v.split("-").map(Number);
    const ms = Date.UTC(y, m - 1, d);
    return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === v;
  }, "invalid day key");

export const TeamUsageInputSchema = z.object({
  /** 自然日（本地日）。 */
  date: DayKeySchema,
  /** 模型名（供应商返回的原样名字）。 */
  model: z.string().min(1).max(120),
  /**
   * 该 (date, model) 的**已上报** token 合计。
   * `null` = 该日该模型一次都没上报（d.32 口径：未上报 ≠ 0）。
   */
  tokens: z.number().int().min(0).max(1_000_000_000_000).nullable(),
  /** 未上报的轮数（与 tokens 同一维度）。 */
  unreported: z.number().int().min(0).max(1_000_000).default(0),
  /** 涉及的连接名（用户自命名，最多 5 个；超出由客户端先合并/截断）。 */
  connections: z.array(z.string().min(1).max(64)).max(5).default([]),
});
export type TeamUsageInput = z.infer<typeof TeamUsageInputSchema>;

/** 单次上报上限与团队动向一致（50 条）。 */
export const CreateTeamUsageBodySchema = z.object({
  items: z.array(TeamUsageInputSchema).min(1).max(50),
});
export type CreateTeamUsageBody = z.infer<typeof CreateTeamUsageBodySchema>;

export const TeamUsageWriteResultSchema = z.object({
  written: z.number().int().min(0),
  /** 服务端实际存的（去重后的）行数：同一 (actor,date,model) 重复上报不增加行。 */
  stored: z.number().int().min(0),
});
export type TeamUsageWriteResult = z.infer<typeof TeamUsageWriteResultSchema>;

/** `DELETE /api/team/usage/mine` 的响应：删除条数（0 也表示「现在确实没有你的行」）。 */
export const TeamUsageClearResultSchema = z.object({
  deleted: z.number().int().min(0),
});
export type TeamUsageClearResult = z.infer<typeof TeamUsageClearResultSchema>;

export const TeamUsageRangeSchema = z.enum(["7d", "30d"]);
export type TeamUsageRange = z.infer<typeof TeamUsageRangeSchema>;

/** 本人按模型的明细（含连接名快照；连接名是用户自命名的白名单字段）。 */
export const TeamUsageByModelSchema = z.object({
  model: z.string().min(1),
  tokens: z.number().int().min(0),
  unreported: z.number().int().min(0),
  connections: z.array(z.string()),
});
export type TeamUsageByModel = z.infer<typeof TeamUsageByModelSchema>;

export const TeamUsageByDaySchema = z.object({
  date: z.string().min(1),
  tokens: z.number().int().min(0),
  unreported: z.number().int().min(0),
});
export type TeamUsageByDay = z.infer<typeof TeamUsageByDaySchema>;

export const TeamUsageSelfSchema = z.object({
  total: z.number().int().min(0),
  unreported: z.number().int().min(0),
  byModel: z.array(TeamUsageByModelSchema),
  byDay: z.array(TeamUsageByDaySchema),
});
export type TeamUsageSelf = z.infer<typeof TeamUsageSelfSchema>;

/** 全站排行一行：**只有聚合数与显示名**（连模型名都不给，避免反推明细）。 */
export const TeamUsageRankRowSchema = z.object({
  userId: z.string().min(1),
  displayName: z.string().min(1),
  tokens: z.number().int().min(0),
  unreported: z.number().int().min(0),
  /** 有数据的天数（不是条数）。 */
  days: z.number().int().min(0),
});
export type TeamUsageRankRow = z.infer<typeof TeamUsageRankRowSchema>;

export const TeamUsageResponseSchema = z.object({
  range: TeamUsageRangeSchema,
  /** 区间（自然日闭区间，YYYY-MM-DD）。 */
  from: z.string().min(1),
  to: z.string().min(1),
  self: TeamUsageSelfSchema,
  ranking: z.array(TeamUsageRankRowSchema),
  /**
   * 排行里（截断前）有数据的成员总数。
   *
   * **可选**：老服务端不返回，客户端不要把「缺失」当成 0——缺失 = 未知。
   */
  rankingTotal: z.number().int().nonnegative().optional(),
  /** `ranking` 是否被服务端截断（当前上限 100 人）。可选，同上。 */
  rankingTruncated: z.boolean().optional(),
});
export type TeamUsageResponse = z.infer<typeof TeamUsageResponseSchema>;

// ══════════════════════════════════════════════════════════════════════
// 团队工作台（d.92）：用户自建团队 / 目标 / 方案 / 任务
// ══════════════════════════════════════════════════════════════════════
//
// 与「全站名册」是两层东西：
// - 现有 TeamRoster/TeamActivity 仍描述「全站一个团队」的名册与动向摘要；
// - 这里的 WorkspaceTeam 是用户自建的工作组：有名字、目标、方案与任务，
//   成员由 owner 按用户名拉进来（不做公开邀请链接，不公开注册）。
//
// 智能体接口预留：所有写操作都走 REST（带用户 token），能力提供者 `team_*`
// 走同一套 API——权限判定只有服务端一处（是否成员 / 是否 owner）。

export const TeamItemStatusSchema = z.enum(["todo", "doing", "done", "blocked"]);

/** 任务优先级（d.268）：派活时能说清「先做哪件」；缺省按普通处理，老数据不用迁移。 */
export const TeamTaskPrioritySchema = z.enum(["low", "normal", "high"]);
export type TeamTaskPriority = z.infer<typeof TeamTaskPrioritySchema>;

/** 验收结果（d.272）：pending = 交了还没人看；approved = 验收通过；changes = 打回重做。 */
export const TeamTaskReviewStateSchema = z.enum(["pending", "approved", "changes"]);
export type TeamTaskReviewState = z.infer<typeof TeamTaskReviewStateSchema>;
export type TeamItemStatus = z.infer<typeof TeamItemStatusSchema>;

export const TeamMemberRoleSchema = z.enum(["owner", "manager", "member"]);
export type TeamMemberRole = z.infer<typeof TeamMemberRoleSchema>;

export const WorkspaceTeamSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1).max(40),
  /** 团队目标（自由文本；空串 = 还没写）。 */
  goal: z.string().max(500),
  ownerId: z.string().min(1),
  createdAt: IsoTimeSchema,
  updatedAt: IsoTimeSchema,
});
export type WorkspaceTeam = z.infer<typeof WorkspaceTeamSchema>;

export const TeamPlanItemSchema = z.object({
  id: z.string().min(1),
  teamId: z.string().min(1),
  title: z.string().min(1).max(120),
  detail: z.string().max(2000),
  status: TeamItemStatusSchema,
  /** 排序值（小的在前；同值按 createdAt）。 */
  orderIndex: z.number().int().min(0).max(9999),
  createdBy: z.string().min(1),
  createdAt: IsoTimeSchema,
  updatedAt: IsoTimeSchema,
});
export type TeamPlanItem = z.infer<typeof TeamPlanItemSchema>;

/** 任务文件袋里的共享文件引用。只存元数据，不复制文件字节。 */
export const TeamTaskBagFileSchema = z.object({
  fileId: z.string().min(1),
  name: z.string().min(1).max(240),
  mime: z.string().max(160),
  size: z.number().int().nonnegative(),
  uploadedAt: z.number().int().nonnegative(),
});
export type TeamTaskBagFile = z.infer<typeof TeamTaskBagFileSchema>;

export const TeamTaskSchema = z.object({
  id: z.string().min(1),
  teamId: z.string().min(1),
  /** 归属方案项；null = 独立任务。 */
  planId: z.string().nullable(),
  title: z.string().min(1).max(120),
  detail: z.string().max(2000),
  /** 指给谁做（必须是团队成员）；null = 待认领。 */
  assigneeId: z.string().nullable(),
  status: TeamItemStatusSchema,
  /** 优先级（d.268）：low / normal / high；缺省 = 普通（老任务没有这个字段也照常读）。 */
  priority: TeamTaskPrioritySchema.optional(),
  createdBy: z.string().min(1),
  createdAt: IsoTimeSchema,
  updatedAt: IsoTimeSchema,
  /** 截止时间（ISO）；null = 没定。 */
  dueAt: z.string().nullable(),
  /** 任务交付物引用共享文件库里的文件 id；null = 还没有上传。 */
  attachmentFileId: z.string().nullable(),
  /** 来自同一张万能卡的待办归入同一文件袋；独立待办为空。 */
  todoGroupId: z.string().max(200).nullable().optional(),
  todoGroupTitle: z.string().max(200).optional(),
  /** 任务文件袋内的共享文件（最多 20 份）。 */
  bagFiles: z.array(TeamTaskBagFileSchema).max(20).optional(),
  /** 交付结论：做成什么样、怎么验证的；空串/缺省 = 还没写（d.252）。 */
  result: z.string().max(2000).optional(),
  /** 完成的时刻（ISO）；null/缺省 = 还没完成（d.252）。 */
  completedAt: IsoTimeSchema.nullable().optional(),
  /** 是谁标的完成（可能是组长代标）；null/缺省 = 不知道（d.252）。 */
  completedBy: z.string().nullable().optional(),
  /** 退回原因（d.261）：把任务装回「待认领」时写一句为什么做不了；空串/缺省 = 没退回过。 */
  returnNote: z.string().max(500).optional(),
  /** 退回的时刻（ISO）；null/缺省 = 没被退回过（d.261）。 */
  returnedAt: IsoTimeSchema.nullable().optional(),
  /** 退回的人；再次认领或改派后清空（d.261）。 */
  returnedBy: z.string().nullable().optional(),
  /** 最新进展（d.262）：做到哪、卡在哪，给自己下一轮和组长看；与 result（交付结论）分开。 */
  progress: z.string().max(500).optional(),
  progressAt: IsoTimeSchema.nullable().optional(),
  progressBy: z.string().nullable().optional(),
  /** 组长催办（d.265）：最近一次催办的时刻（ISO）；null/缺省 = 没被催过。不改状态、不改负责人。 */
  nudgedAt: IsoTimeSchema.nullable().optional(),
  /** 催办的人（通常是组长）。 */
  nudgedBy: z.string().nullable().optional(),
  /** 被催过几次（累加，不清零，方便看出「催了还不做」）。 */
  nudgeCount: z.number().int().nonnegative().optional(),
  /** 验收（d.272）：组长对「已完成」任务的复核结果；缺省 = pending（老任务照常读）。 */
  reviewState: TeamTaskReviewStateSchema.optional(),
  /** 打回重做时写的原因（给做的人看要改什么）；验收通过时可留一句认可。 */
  reviewNote: z.string().max(500).optional(),
  reviewedAt: IsoTimeSchema.nullable().optional(),
  reviewedBy: z.string().nullable().optional(),
  /**
   * 前置任务 id（d.255）：这条任务要等这些任务完成才能开始（同团队、最多 5 个）。
   * 缺省/空数组 = 没有依赖。只作为协作信号：不硬性禁止提前动手，
   * 但会被提示词、任务板与「派到我名下」的摘要如实说出来。
   */
  blockedBy: z.array(z.string().min(1)).max(5).optional(),
  /** 验收标准（文档02 P1）：派活时写清「做成什么样算过」，预审与自证依据。 */
  acceptanceCriteria: z.string().max(1000).optional(),
  /** 禁止触碰边界（文档02 P1）：智能体不得越界改公共模块。 */
  constraints: z.string().max(1000).optional(),
  /** 关联的团队知识文档 id（最多 3 篇）。 */
  knowledgeDocIds: z.array(z.string().min(1)).max(3).optional(),
  /** 交付自证摘要：跑过的命令 / 测试结果 / 改动文件计数。 */
  verificationSummary: z.string().max(1000).optional(),
  /** 被打回重做累计次数（每次 review:"changes" +1）。 */
  reworkCount: z.number().int().nonnegative().optional(),
});
export type TeamTask = z.infer<typeof TeamTaskSchema>;

/**
 * 任务讨论（d.271）：组员与组长（连同各自的智能体）在一条任务下留的那句话。
 *
 * 与 progress（最新进展，覆盖式）不同：讨论是**追加的时间线**，用来问「这里按哪种口径」、
 * 「补充一个约束」这类需要一问一答的事。谁的智能体都能看到，但谁都不能改动别人写过的话。
 */
export const TeamTaskCommentSchema = z.object({
  id: z.string().min(1),
  teamId: z.string().min(1),
  taskId: z.string().min(1),
  /** 留言的人（团队成员）。 */
  authorId: z.string().min(1),
  text: z.string().min(1).max(2000),
  createdAt: IsoTimeSchema,
});
export type TeamTaskComment = z.infer<typeof TeamTaskCommentSchema>;

export const CreateTeamTaskCommentBodySchema = z.object({
  text: z.string().trim().min(1, "写一句话再发").max(2000, "一条留言最多 2000 字"),
});
export type CreateTeamTaskCommentBody = z.infer<typeof CreateTeamTaskCommentBodySchema>;

/**
 * 团队动态（d.273）：谁在什么时候对哪件事做了什么。
 *
 * 与快照不同：快照只回答「现在是什么样」，动态回答「为什么会变成这样」——
 * 谁把任务改回去了、谁把一件活从别人名下拿走了、谁打的回。只追加，不改不删；
 * 只保留最近的一段（服务端按团队裁剪），够复盘与「为什么卡住」这类追问。
 */
export const TeamEventKindSchema = z.enum([
  "task_added",
  "task_updated",
  "task_removed",
  "task_comment",
  "plan_added",
  "plan_updated",
  "plan_removed",
  "member_added",
  "member_removed",
  "member_role_changed",
  "owner_transferred",
  "join_requested",
  "join_approved",
  "join_rejected",
  "knowledge_added",
  "knowledge_updated",
  "knowledge_removed",
]);
export type TeamEventKind = z.infer<typeof TeamEventKindSchema>;

export const TeamEventSchema = z.object({
  id: z.string().min(1),
  teamId: z.string().min(1),
  /** 跟任务相关的动态会带上任务；方案/成员变动时为 null。 */
  taskId: z.string().nullable(),
  /** 任务标题快照：任务被删、被改名以后，动态里仍能看懂说的是哪件。 */
  taskTitle: z.string(),
  actorId: z.string().min(1),
  kind: TeamEventKindSchema,
  summary: z.string().min(1).max(500),
  createdAt: IsoTimeSchema,
});
export type TeamEvent = z.infer<typeof TeamEventSchema>;

/**
 * 团队知识文档（用户显式发布到团队的摘要/文档，按 team_id 硬隔离）。
 *
 * 边界：只有人（成员）能发布/读写；智能体无服务端身份，不进这张表。
 * 正文是用户主动发布的内容，不与 shared_files（全站可见附件）混用，
 * 也不进 agent-pipeline 的本机 RAG。
 */
export const TeamKnowledgeDocSchema = z.object({
  id: z.string().min(1),
  teamId: z.string().min(1),
  /** 发布人（人类用户 id）。 */
  authorId: z.string().min(1),
  title: z.string().min(1),
  /** Markdown 正文（用户显式发布）。 */
  content: z.string(),
  /** 来源个人库 id（仅作标签，不自动同步）；null = 直接新建。 */
  sourceVault: z.string().nullable(),
  tags: z.array(z.string()),
  pinned: z.boolean(),
  /** 文档类型（文档02 P2）：doc = 普通文档；rule = 团队规范；skill = 团队技能模板。 */
  docType: z.enum(["doc", "rule", "skill"]).default("doc"),
  /** 版本号：每次更新 +1，成员端据此判断订阅副本是否需要刷新。 */
  version: z.number().int().min(1).default(1),
  createdAt: IsoTimeSchema,
  updatedAt: IsoTimeSchema,
});
export type TeamKnowledgeDoc = z.infer<typeof TeamKnowledgeDocSchema>;

export const CreateTeamKnowledgeBodySchema = z.object({
  title: z.string().trim().min(1, "请填写文档标题").max(120, "标题最多 120 字"),
  content: z.string().trim().max(20000, "正文最多 20000 字"),
  sourceVault: z.string().trim().min(1).nullable().optional(),
  tags: z.array(z.string().trim().min(1).max(30)).max(20, "最多 20 个标签").optional(),
  /** 只有人类显式发布时才能标为 rule / skill（P2 晋升）。 */
  docType: z.enum(["doc", "rule", "skill"]).optional(),
});
export type CreateTeamKnowledgeBody = z.infer<typeof CreateTeamKnowledgeBodySchema>;

export const UpdateTeamKnowledgeBodySchema = z
  .object({
    title: z.string().trim().min(1, "标题不能为空").max(120, "标题最多 120 字").optional(),
    content: z.string().trim().max(20000, "正文最多 20000 字").optional(),
    tags: z.array(z.string().trim().min(1).max(30)).max(20, "最多 20 个标签").optional(),
    docType: z.enum(["doc", "rule", "skill"]).optional(),
  })
  .refine(
    (v) => v.title !== undefined || v.content !== undefined || v.tags !== undefined || v.docType !== undefined,
    { message: "没有要修改的字段" },
  );
export type UpdateTeamKnowledgeBody = z.infer<typeof UpdateTeamKnowledgeBodySchema>;

export const WorkspaceTeamMemberSchema = z.object({
  user: UserSchema,
  role: TeamMemberRoleSchema,
  joinedAt: IsoTimeSchema,
  /** 进程内在线态；旧服务端不返回时前端按离线处理。 */
  online: z.boolean().optional(),
});
export type WorkspaceTeamMember = z.infer<typeof WorkspaceTeamMemberSchema>;

/** 一个团队的完整工作台快照（成员 + 方案 + 任务；任务/方案按时间正序，方案再按 orderIndex）。 */
export const TeamWorkspaceSnapshotSchema = z.object({
  team: WorkspaceTeamSchema,
  members: z.array(WorkspaceTeamMemberSchema),
  plans: z.array(TeamPlanItemSchema),
  tasks: z.array(TeamTaskSchema),
});
export type TeamWorkspaceSnapshot = z.infer<typeof TeamWorkspaceSnapshotSchema>;

export const WorkspaceTeamListSchema = z.object({
  teams: z.array(WorkspaceTeamSchema),
});
export type WorkspaceTeamList = z.infer<typeof WorkspaceTeamListSchema>;

/** 团队简报里的一个成员（只给智能体认人用：id + 名字 + 角色 + 手上还压着几件活）。 */
export const TeamBriefMemberSchema = z.object({
  id: z.string().min(1),
  displayName: z.string().min(1),
  role: TeamMemberRoleSchema,
  /** 名下未完成的任务数（d.256）：组长被问「谁手上有活」时不用逐个翻）。 */
  open: z.number().int().nonnegative(),
});
export type TeamBriefMember = z.infer<typeof TeamBriefMemberSchema>;

/**
 * 我所在团队的简报（d.253）：组长派活前得知道「队里都有谁、各自身份」，
 * 否则它只能让用户手输 id，或者凭印象猜一个不存在的负责人。
 */
/** 团队任务的概览（d.256）：组长的智能体一眼知道全队压了多少、多少件逾期/待认领/被前置卡住。 */
export const TeamBriefCountsSchema = z.object({
  open: z.number().int().nonnegative(),
  done: z.number().int().nonnegative(),
  overdue: z.number().int().nonnegative(),
  unassigned: z.number().int().nonnegative(),
  blocked: z.number().int().nonnegative(),
  /** 未被前置阻断、可以立刻开工的任务数（文档02 §5.2）。 */
  actionable: z.number().int().nonnegative(),
  /** 组长视角：已交付待验收的任务数。 */
  pendingReview: z.number().int().nonnegative(),
});
export type TeamBriefCounts = z.infer<typeof TeamBriefCountsSchema>;

export const TeamBriefSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  goal: z.string(),
  ownerId: z.string().min(1),
  /** 我在这个团队里的角色。 */
  role: TeamMemberRoleSchema,
  members: z.array(TeamBriefMemberSchema),
  /** 这个团队的任务概览（d.256）。 */
  counts: TeamBriefCountsSchema,
});
export type TeamBrief = z.infer<typeof TeamBriefSchema>;

export const TeamBriefListSchema = z.object({ teams: z.array(TeamBriefSchema) });
export type TeamBriefList = z.infer<typeof TeamBriefListSchema>;

export const CreateWorkspaceTeamBodySchema = z.object({
  name: z.string().trim().min(1, "请填写团队名称").max(40, "团队名称最多 40 字"),
  goal: z.string().trim().max(500, "目标最多 500 字").optional(),
});
export type CreateWorkspaceTeamBody = z.infer<typeof CreateWorkspaceTeamBodySchema>;

export const UpdateWorkspaceTeamBodySchema = z
  .object({
    name: z.string().trim().min(1, "团队名称不能为空").max(40, "团队名称最多 40 字").optional(),
    goal: z.string().trim().max(500, "目标最多 500 字").optional(),
  })
  .refine((v) => v.name !== undefined || v.goal !== undefined, { message: "没有要修改的字段" });
export type UpdateWorkspaceTeamBody = z.infer<typeof UpdateWorkspaceTeamBodySchema>;

export const AddTeamMemberBodySchema = z.object({
  username: z.string().trim().min(1, "请填写用户名").max(64, "用户名过长"),
});
export type AddTeamMemberBody = z.infer<typeof AddTeamMemberBodySchema>;

/** 团队所有者把普通成员提升为管理者，或把管理者降回成员；owner 只能通过转让变更。 */
export const UpdateTeamMemberRoleBodySchema = z.object({
  role: z.enum(["manager", "member"]),
});
export type UpdateTeamMemberRoleBody = z.infer<typeof UpdateTeamMemberRoleBodySchema>;

/**
 * 团队目录条目（发现用）：只暴露元数据，不含成员名单/方案/任务/动态/知识文档。
 * 非成员可搜到团队存在，但任何敏感数据仍按「同队成员」收口。
 */
export const TeamDirectoryEntrySchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  goal: z.string(),
  memberCount: z.number().int().min(0),
  createdAt: IsoTimeSchema,
});
export type TeamDirectoryEntry = z.infer<typeof TeamDirectoryEntrySchema>;
export const TeamDirectorySchema = z.object({ teams: z.array(TeamDirectoryEntrySchema) });
export type TeamDirectory = z.infer<typeof TeamDirectorySchema>;

/** 加入申请的状态：待审 / 已通过 / 已拒绝。 */
export const JoinRequestStatusSchema = z.enum(["pending", "approved", "rejected"]);
export type JoinRequestStatus = z.infer<typeof JoinRequestStatusSchema>;

/** 一条加入申请（对申请人可见自己的；对队长可见本团队的待审列表）。 */
export const TeamJoinRequestSchema = z.object({
  id: z.string().min(1),
  teamId: z.string().min(1),
  userId: z.string().min(1),
  /** 申请附言（可选，最多 200 字）。 */
  message: z.string(),
  status: JoinRequestStatusSchema,
  createdAt: IsoTimeSchema,
  reviewedAt: IsoTimeSchema.nullable(),
});
export type TeamJoinRequest = z.infer<typeof TeamJoinRequestSchema>;
export const TeamJoinRequestListSchema = z.object({ requests: z.array(TeamJoinRequestSchema) });
export type TeamJoinRequestList = z.infer<typeof TeamJoinRequestListSchema>;

/** 提交加入申请：附言可选。 */
export const CreateJoinRequestBodySchema = z.object({
  message: z.string().trim().max(200, "附言最多 200 字").optional(),
});
export type CreateJoinRequestBody = z.infer<typeof CreateJoinRequestBodySchema>;

/** 队长审批：approve 通过（写成员）/ reject 拒绝。 */
export const ReviewJoinRequestBodySchema = z.object({
  action: z.enum(["approve", "reject"]),
});
export type ReviewJoinRequestBody = z.infer<typeof ReviewJoinRequestBodySchema>;

/**
 * 转让队长：目标用户 id（必须是该团队的现有成员）。
 *
 * 为什么需要：owner 换号/离职后，团队没有任何人能做 owner-only 动作（改名、加成员、删团队），
 * 也没人能移除 owner——团队永久僵尸。指名目标而不是「按用户名」是有意的：
 * 客户端从成员列表里选人，避免把 id 打错成另一个人。
 */
export const TransferTeamOwnerBodySchema = z.object({
  userId: z.string().trim().min(1, "请选择要转让给的成员").max(64, "用户 id 过长"),
});
export type TransferTeamOwnerBody = z.infer<typeof TransferTeamOwnerBodySchema>;

export const CreateTeamPlanBodySchema = z.object({
  title: z.string().trim().min(1, "请填写方案标题").max(120, "标题最多 120 字"),
  detail: z.string().trim().max(2000, "说明最多 2000 字").optional(),
  orderIndex: z.number().int().min(0).max(9999).optional(),
});
export type CreateTeamPlanBody = z.infer<typeof CreateTeamPlanBodySchema>;

export const UpdateTeamPlanBodySchema = z
  .object({
    title: z.string().trim().min(1, "标题不能为空").max(120, "标题最多 120 字").optional(),
    detail: z.string().trim().max(2000, "说明最多 2000 字").optional(),
    status: TeamItemStatusSchema.optional(),
    orderIndex: z.number().int().min(0).max(9999).optional(),
  })
  .refine(
    (v) =>
      v.title !== undefined ||
      v.detail !== undefined ||
      v.status !== undefined ||
      v.orderIndex !== undefined,
    { message: "没有要修改的字段" },
  )
export type UpdateTeamPlanBody = z.infer<typeof UpdateTeamPlanBodySchema>;

export const CreateTeamTaskBodySchema = z.object({
  title: z.string().trim().min(1, "请填写任务标题").max(120, "标题最多 120 字"),
  detail: z.string().trim().max(2000, "说明最多 2000 字").optional(),
  planId: z.string().trim().min(1).nullable().optional(),
  assigneeId: z.string().trim().min(1).nullable().optional(),
  dueAt: IsoTimeInputSchema.nullable().optional(),
  /** 优先级（d.268）：不填 = 普通。 */
  priority: TeamTaskPrioritySchema.optional(),
  /** 交付物（共享文件库里的文件 id）；与 PATCH 的 `attachmentFileId` 同口径。 */
  attachmentFileId: z.string().trim().min(1).nullable().optional(),
  todoGroupId: z.string().trim().min(1).max(200).nullable().optional(),
  todoGroupTitle: z.string().trim().max(200).optional(),
  bagFiles: z.array(TeamTaskBagFileSchema).max(20).optional(),
  /** 前置任务 id（d.255）：必须是同团队的任务；最多 5 个，不能成环。 */
  blockedBy: z.array(z.string().trim().min(1)).max(5, "最多 5 个前置任务").optional(),
  /** 验收标准（P1）：写清「做成什么样算过」，供预审与自证使用。 */
  acceptanceCriteria: z.string().trim().max(1000, "验收标准最多 1000 字").optional(),
  /** 禁止触碰边界（P1）：防智能体越界改公共模块。 */
  constraints: z.string().trim().max(1000, "边界说明最多 1000 字").optional(),
  /** 关联团队知识文档 id（最多 3 篇）。 */
  knowledgeDocIds: z.array(z.string().trim().min(1)).max(3, "最多关联 3 篇团队文档").optional(),
});
export type CreateTeamTaskBody = z.infer<typeof CreateTeamTaskBodySchema>;

export const UpdateTeamTaskBodySchema = z
  .object({
    title: z.string().trim().min(1, "标题不能为空").max(120, "标题最多 120 字").optional(),
    detail: z.string().trim().max(2000, "说明最多 2000 字").optional(),
    planId: z.string().trim().min(1).nullable().optional(),
    assigneeId: z.string().trim().min(1).nullable().optional(),
    status: TeamItemStatusSchema.optional(),
    /** 优先级（d.268）：改派/调整轻重缓急时一起改。 */
    priority: TeamTaskPrioritySchema.optional(),
    dueAt: IsoTimeInputSchema.nullable().optional(),
    attachmentFileId: z.string().trim().min(1).nullable().optional(),
    todoGroupId: z.string().trim().min(1).max(200).nullable().optional(),
    todoGroupTitle: z.string().trim().max(200).optional(),
    bagFiles: z.array(TeamTaskBagFileSchema).max(20).optional(),
    /** 交付结论（d.252）：完成时写「做成什么样、怎么验证的」；不是说明字段的替代品。 */
    result: z.string().trim().max(2000, "结论最多 2000 字").optional(),
    /** 前置任务 id（d.255）：整体替换；传空数组 = 清空依赖。 */
    blockedBy: z.array(z.string().trim().min(1)).max(5, "最多 5 个前置任务").optional(),
    /** 退回原因（d.261）：assigneeId 传 null = 退回待认领，这里写一句为什么做不了。 */
    returnNote: z.string().trim().max(500, "退回原因最多 500 字").optional(),
  progress: z.string().trim().max(500, "进展最多 500 字").optional(),
  /** 催办（d.265）：true = 记一次催办；只能催别人名下、还没完成的任务。 */
  nudge: z.boolean().optional(),
  /** 验收（d.272）：approve = 通过；changes = 打回重做（必须带 reviewNote）。只有组长能验收已完成的任务。 */
  review: z.enum(["approve", "changes"]).optional(),
  reviewNote: z.string().trim().max(500, "验收意见最多 500 字").optional(),
  /** 交付自证摘要（P1）：命令 / 测试结果 / 改动文件计数。 */
  verificationSummary: z.string().trim().max(1000, "自证摘要最多 1000 字").optional(),
  acceptanceCriteria: z.string().trim().max(1000, "验收标准最多 1000 字").optional(),
  constraints: z.string().trim().max(1000, "边界说明最多 1000 字").optional(),
  knowledgeDocIds: z.array(z.string().trim().min(1)).max(3, "最多关联 3 篇团队文档").optional(),
  })
  .refine(
    (v) =>
      v.title !== undefined ||
      v.detail !== undefined ||
      v.planId !== undefined ||
      v.assigneeId !== undefined ||
      v.status !== undefined ||
      v.priority !== undefined ||
      v.dueAt !== undefined ||
      v.attachmentFileId !== undefined ||
      v.todoGroupId !== undefined ||
      v.todoGroupTitle !== undefined ||
      v.bagFiles !== undefined ||
      v.result !== undefined ||
      v.blockedBy !== undefined ||
      v.returnNote !== undefined ||
    v.progress !== undefined ||
      v.nudge !== undefined ||
      v.review !== undefined ||
      v.reviewNote !== undefined ||
      v.verificationSummary !== undefined ||
      v.acceptanceCriteria !== undefined ||
      v.constraints !== undefined ||
      v.knowledgeDocIds !== undefined,
    { message: "没有要修改的字段" },
  )
  .refine((v) => v.review !== "changes" || (v.reviewNote ?? "").trim() !== "", {
    message: "打回重做要写一句原因（reviewNote），让人知道要改什么",
    path: ["reviewNote"],
  });
export type UpdateTeamTaskBody = z.infer<typeof UpdateTeamTaskBodySchema>;

/**
 * 批量派活（文档02 §5.1）：一次请求建 1–8 条任务，`dependsOn` 可指向同批 `tempId`
 * 或团队里已存在的任务 id。服务端在事务内解析拓扑、检测环路，一条失败整批回滚。
 */
export const CreateTeamTaskBatchItemSchema = CreateTeamTaskBodySchema.extend({
  tempId: z.string().trim().min(1).max(64).optional(),
  dependsOn: z.array(z.string().trim().min(1)).max(8, "单条任务最多 8 个前置依赖").optional(),
});
export type CreateTeamTaskBatchItem = z.infer<typeof CreateTeamTaskBatchItemSchema>;

export const CreateTeamTaskBatchBodySchema = z
  .object({ items: z.array(CreateTeamTaskBatchItemSchema).min(1, "至少一条任务").max(8, "一次最多 8 条任务") })
  .superRefine((value, ctx) => {
    const seen = new Set<string>();
    value.items.forEach((item, index) => {
      const tempId = item.tempId?.trim();
      if (!tempId) return;
      if (seen.has(tempId)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["items", index, "tempId"], message: "同批 tempId 不能重复" });
        return;
      }
      seen.add(tempId);
    });
  });
export type CreateTeamTaskBatchBody = z.infer<typeof CreateTeamTaskBatchBodySchema>;
