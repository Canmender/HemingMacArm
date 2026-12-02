/**
 * 回合事件日志（rollout）的类型。
 *
 * 为什么要有它：任务区现在只存「目标/结果/步骤」的汇总（`localStorage`），
 * 崩溃、刷新、换设备之后，长任务的**过程**就没了——事后想复盘「它当时为什么这么干」，
 * 只剩一段摘要。这里把一回合里的关键事实逐条记下来，作为可重放的唯一事实来源。
 *
 * 与 Codex 的 rollout 对齐的只有**形状**（每行一个 item、按时间追加），
 * 不搬它的恢复/分叉实现：那是编辑器级需求，我们先把「记得住」做到。
 *
 * ★ v2（d.56）：每条 item 多一个 `seq`。没有序号时，同一毫秒内的两条记录顺序不确定，
 * 「把调用和结果配起来」「从第 k 条之后分叉」都只能靠数组下标猜——而日志会截断旧条目，
 * 下标会跟着变。`seq` 是**分叉的前提**，也是配对校验的定位依据。
 */

/**
 * 日志格式版本：形状变了就 +1，读取端据此决定要不要迁移。
 *
 * v3（P0/T1）：`turn_end.usage` 记每回合 token（含前缀缓存读写），`tool_result.ms` 记工具耗时。
 * v4（P3/T16）：`turn_end.failure` 记失败归因（六类枚举，见 `RolloutTurnFailure`）。
 * v5（P3/T15）：`assistant_final.evidence` 记完成证据（改过的文件、跑过的动作、输出摘要）。
 * v6（提示缓存命中率面板）：`turn_end.cacheBreak` 记本回合提示缓存断裂检测结果
 *   （system/tools/cacheControl 变化、变化工具下标、当前指纹），用于解释命中率下降。
 * v7（doc01 方向六）：`turn_end.telemetry` 补齐缓存命中率、沙箱执行强度、异步压缩
 *   节省 token、ExecPolicy 判定、子代理树深度——用于本地脱敏导出与 tune 闭环。
 * 这些字段都可选：旧日志照常读（缺字段就是缺数据，不补默认业务值）。
 */
export const ROLLOUT_VERSION = 7;

/** v7 诊断字段；全部可选、全部是标量，便于脱敏打包。 */
export interface RolloutTurnTelemetry {
  cacheHitRatio?: number;
  sandboxEnforcement?: "full" | "partial" | "unavailable";
  compactionSavedTokens?: number;
  execPolicyVerdict?: "allow" | "ask" | "deny";
  subagentTreeDepth?: number;
}

/** 所有 item 的公共字段：一回合内按 `seq` 严格递增。 */
export interface RolloutItemBase {
  /**
   * 单调递增序号（v2 起）。
   *
   * 由记录器统一分配（追加时取上一条 +1），调用方不必传：
   * 同毫秒内的顺序、配对定位、「从此处分叉」的落点都靠它。
   * v1 日志没有这个字段，读取时用数组下标补齐（只读够用，分叉要求真序号）。
   */
  seq: number;
  /** ISO 时间戳（由记录器统一打，调用方不必自己造）。 */
  at: string;
}

/** 一回合的开始：谁在哪个会话里、被什么话触发。 */
export interface RolloutTurnStart extends RolloutItemBase {
  type: "turn_start";
  conversationId: string;
  streamId: string;
  agentId: string;
  /** 触发文本（会按上限截断，日志不是消息存储）。 */
  userText: string;
  /**
   * 分叉来源（v2）：本回合是从哪个回合的第 `seq` 条 item 之后接着执行的。
   *
   * 只记「从哪来」，不记「为什么」——分叉新任务的汇总独立统计，
   * 原任务的日志/汇总/状态一律不动（§12.1 拍板）。
   */
  forkedFrom?: { streamId: string; seq: number };
}

/** 模型发起一次工具调用（**决策已经做出**，尚未执行）。 */
export interface RolloutToolCall extends RolloutItemBase {
  type: "tool_call";
  streamId: string;
  /** 模型给的 tool_call id，与结果一一对应。 */
  id: string;
  name: string;
  /** 原始参数 JSON（截断后）。 */
  args: string;
}

/** 工具执行结束：成功/失败/被拒都在这里，`denied` 区分「没执行」。 */
export interface RolloutToolResult extends RolloutItemBase {
  type: "tool_result";
  streamId: string;
  id: string;
  name: string;
  ok: boolean;
  /** 被 HITL 拒绝（没有真正执行），与「执行失败」不是一回事。 */
  denied?: boolean;
  /** 回灌给模型的文本（截断后）。 */
  text: string;
  /**
   * 这次工具调用从发出到拿到结果的墙钟耗时（毫秒，v3 起）。
   *
   * 记的是编排层看到的整段等待：HITL 等用户点「允许」的时间也算在内——
   * 复盘时「为什么这一轮慢」正是要把「用户确认慢」与「工具本身慢」区分开。
   * 被拒（`denied`）的调用不执行，通常没有这个字段。
   */
  ms?: number;
}

/** 最终答案（成功收口时的全文）。 */
export interface RolloutAssistantFinal extends RolloutItemBase {
  type: "assistant_final";
  streamId: string;
  text: string;
  /**
   * 完成证据（v5 / P3-T15）：本回合成功执行过的写/命令动作。没有可证据的动作时整块省略
   * （空数组与「没证据」是一回事，存空数组反而会让「无证据」看起来像「查过没副作用」）。
   */
  evidence?: RolloutEvidence;
}

/**
 * 一回合的 token 用量（v3 起，P0/T1）。
 *
 * 为什么记在 `turn_end` 而不是每条 item：用量是**回合级**事实（一次运行可能有多轮
 * `streamChat`，每轮各报一份），挂在条目上会让「一回合花了多少」需要跨条目求和。
 * 字段全部可选、缺省不写：没上报就是没上报，不按 0 计（与 `recordUsage` 的 null 同口径）。
 */
export interface RolloutUsage {
  /** 本回合所有模型轮次的输入 token 之和（仅当每轮都报齐了 input 才写）。 */
  input?: number;
  /** 本回合所有模型轮次的输出 token 之和（同上）。 */
  output?: number;
  /** 前缀缓存命中的输入 token 之和（网关报了才写）。 */
  cacheRead?: number;
  /** 前缀缓存写入的输入 token 之和（网关报了才写）。 */
  cacheWrite?: number;
  /** 本回合实际发生了几次模型轮次（工具循环里每轮 +1）。 */
  rounds: number;
}

/**
 * 失败归因分类（v4 / P3-T16）。
 *
 * 为什么要有枚举而不是只留一段 `error` 文本：错误文本是给用户看的实现细节，
 * 复盘要回答的是「这一轮到底卡在哪一类」——上下文塞不下、工具报错、模型拒答、
 * HITL 拒绝、轮次打满。同一类的修法完全不同（调预算 / 改工具契约 / 换提示词 /
 * 调闸门 / 改任务拆分），只有分类后才可能做趋势与占比。
 *
 * `provider_error` 不在计划 §14.2 的五个抽屉里：那五类都是**可归因**的失败，
 * 而上游偶发 5xx/超时/密钥失效归不进任何一类。硬塞进五类会把统计弄脏，
 * 所以单列一个兜底抽屉，并在报表里排在最后。
 */
export type RolloutTurnFailure =
  | "context_overflow"
  | "tool_error"
  | "model_refusal"
  | "hitl_denied"
  | "max_rounds"
  | "provider_error";

/** 归因码全集（解析存储数据时用来判真假，与联合类型同源维护）。 */
export const ROLLOUT_TURN_FAILURES = [
  "context_overflow",
  "tool_error",
  "model_refusal",
  "hitl_denied",
  "max_rounds",
  "provider_error",
] as const;

/**
 * 「完成即证据」（v5 / P3-T15）：本回合实际发生过的动作事实。
 *
 * 模型说「已完成」是自述；工具调用与落盘结果是机器上的事实。两者都记下来，
 * 「完成」才有据可查，而「只自称完成」在复盘/评测里能被判负。
 */
export interface RolloutEvidence {
  /** 本回合真正写入/删除过的文件（根内相对或绝对路径，按首次出现去重）。 */
  files: string[];
  /** 本回合执行成功、会产生外部副作用的动作（工具名 + 关键参数摘要）。 */
  commands: string[];
  /** 成功结果的输出摘要（每条首行拼接后截断）。 */
  outputDigest?: string;
}

/**
 * 提示缓存断裂检测结果（v6）：一次回合里 system/tools/cacheControl 是否变化。
 *
 * 只记结论与短指纹（前 12 位），不记完整 system/tools 文本——日志不是请求存储，
 * 指纹只用于跨回合比对"是不是同一份输入"，便于解释命中率下降。
 */
export interface RolloutCacheBreak {
  detected: boolean;
  /** 变化类别（system/tools/cacheControl），最多 3 项。 */
  reasons: Array<"system" | "tools" | "cacheControl">;
  /** 变化的工具在 tools 数组中的下标（最多 10 项）。 */
  changedToolIndices?: number[];
  systemHash?: string;
  toolsHash?: string;
}

/** 回合终态：每次 run 恰好一条。 */
export interface RolloutTurnEnd extends RolloutItemBase {
  type: "turn_end";
  streamId: string;
  status: "ok" | "aborted" | "error";
  error?: string;
  /** 本回合用量（v3）：一次都没拿到 usage 时整块省略。 */
  usage?: RolloutUsage;
  /**
   * 失败归因（v4 / P3-T16）：`status: "ok"` 也可能带它——轮次打满（max_rounds）
   * 时回答是出来了，但任务被截断，属于「没按用户要的方式完成」。
   * 用户主动中断（aborted）**不写**：那是人的决定，不是失败。
   */
  failure?: RolloutTurnFailure;
  /** 提示缓存断裂检测（v6）：没有检测数据（旧日志/未接入）时整块省略。 */
  cacheBreak?: RolloutCacheBreak;
  /** 本地遥测（v7）：只记标量，不含路径/正文/密钥，见脱敏导出器。 */
  telemetry?: RolloutTurnTelemetry;
}

/** 分配式 Omit：直接对联合类型做 `Omit` 会把各分支的字段抹平，只剩公共键。 */
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

/**
 * 追加时只给内容：`at` 与 `seq` 都由记录器统一分配。
 *
 * 为什么 seq 也不让调用方给：调用点分布在编排层的五处，各自编号必然打架；
 * 编号是**记录器的职责**（它是唯一知道上一条是多少的角色）。
 */
export type RolloutInput = DistributiveOmit<RolloutItem, "at" | "seq">;

export type RolloutItem =
  | RolloutTurnStart
  | RolloutToolCall
  | RolloutToolResult
  | RolloutAssistantFinal
  | RolloutTurnEnd;

/** 五种 item 的类型名（解析存储数据时用来判真假，与联合类型同源维护）。 */
export const ROLLOUT_ITEM_TYPES = [
  "turn_start",
  "tool_call",
  "tool_result",
  "assistant_final",
  "turn_end",
] as const;

export type RolloutItemType = (typeof ROLLOUT_ITEM_TYPES)[number];

/**
 * 一个回合的读取视图（`RolloutLog.readStream`）。
 *
 * 为什么把版本一起带出来：v1 日志能回放但**不能分叉**（没有真序号），
 * 未来版本的日志连结构都不该猜（§8）。界面据此决定按钮启用与文案，而不是自己去读存储。
 */
export interface RolloutStreamView {
  streamId: string;
  /** 存储里记的版本（可能是未来版本，原样带出）。 */
  version: number;
  /** 归一化后的 item；版本不认识时为空数组（只报数，不猜结构）。 */
  items: RolloutItem[];
  /** 存储里的条目数：版本不认识时也能如实报数。 */
  count: number;
  /** 最后一条记录的时间（ISO）；空日志为 null。 */
  lastAt: string | null;
}

/** `list()` 的摘要：界面列出「有哪些回合日志」时不必读全文。 */
export interface RolloutSummary {
  streamId: string;
  /** 日志格式版本（v1 = 不可分叉）。 */
  version: number;
  items: number;
  /** 最后一条记录的时间（ISO）；空日志为 null。 */
  lastAt: string | null;
  /** 终态（有 turn_end 才有值）。 */
  status?: "ok" | "aborted" | "error";
}
