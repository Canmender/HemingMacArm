import type { TurnItem, WsClientEvent } from "@heming/shared";
import { createTurnItemRecorder, type TurnItemRecorder } from "./agentRuntime/turnItems.js";
import type { LlmProfile } from "../store/llm.js";
import {
  streamChat,
  type ChatMessage,
  type ContentPart,
  type RouteAttempt,
  type ToolCall,
} from "./llmClient.js";
import type { DenyCause, GateOutcome, RiskLevel } from "./hitl/types.js";
import { toHitlCall } from "./hitl/classify.js";
import { deniedText, notExecutedText, ruleDeniedText } from "./hitl/text.js";
import { hookDeniedText, postHookNoteText } from "./hitl/hooks.js";
import { supportsKind } from "./capabilityNotice.js";
import { IMAGE_TOKEN_COST, estimateRowsTokens, estimateTokens } from "./agentContext/tokens.js";
import { foldToolResults } from "./agentContext/toolResults.js";
import { appendContextUpdate } from "./agentRuntime/cacheSafeContext.js";
import { spillLongToolResult } from "./spill/toolResultSpill.js";
import { DEFAULT_TURN_CAPS, planTurnBudget } from "./agentContext/turnBudget.js";
import { discoverTools, searchTools } from "./mcp/discovery.js";
import type { ToolImage } from "./mcp/bridge.js";
import { resolveCapability } from "./modelCaps.js";
import { coreToolNames } from "./agentRuntime/coreTools.js";
import {
  describeUpstreamError,
  isRetryableUpstreamError,
  isSelfManagedStreamChat,
  MAX_UPSTREAM_RETRIES,
  retryDelayMs,
} from "./agentRuntime/upstreamRetry.js";
import { buildTurnEvidence } from "./rollout/evidence.js";
import { fingerprintOf, observeFingerprint, type CacheBreakInfo } from "./promptCache/breakDetection.js";
import type { RolloutCacheBreak, RolloutEvidence, RolloutInput, RolloutTurnFailure, RolloutUsage } from "./rollout/types.js";
import type { ToolFailure } from "./toolError.js";
import { createTurnDiffTracker, parseStreamingPatch, type StreamingPatchPreview } from "./fileEdit/streamingPatch.js";
import { SUMMARY_HEADER, SUMMARY_NOTICE } from "./agentContext/summary.js";
import { buildTurnAttribution, type TurnAttributionSource } from "./memory/attribution.js";
import type { InjectedItem } from "./memory/format.js";

/**
 * 历史上工具调用最多允许的连续轮次（d.350 起**不再执行**）。
 *
 * 保留这个常量只为兼容既有引用与测试里的旧口径；编排层已取消轮次上限——
 * 长任务跑多少轮由模型自己决定，不再在中途输出「达到上限」并收口。
 */
export const MAX_TOOL_ROUNDS = 12;

/**
 * REQ-008：工具轮的默认安全上限。
 *
 * d.350 把轮次上限整个拿掉后，模型一旦陷入「调用工具 → 失败 → 再调用」的循环就没有任何
 * 编排层的兜底，界面上的 `<RoundLimitHint>` 也因为 `maxRoundsHit` 永远为 false 成了死代码。
 * 这里恢复一个有界的窗口：**默认 40 轮**，调用方可通过 `TriggerDeps.maxRounds` 覆盖
 * （例如用户点「继续再跑 20 轮」时传 20——每次续跑是一个新的有界窗口，不是无界循环）。
 *
 * 注意：这不是 d.350 之前的 12 轮「业务上限」。40 只拦真正跑不停的循环，正常长任务
 * （读十几份文件再改再验证）不会碰到它。
 */
export const DEFAULT_MAX_ROUNDS = 40;

/**
 * REQ-008：软暂停保险丝的阈值——连续 K 轮「工具全部报错」或同一失败调用重复 K 次即收口。
 *
 * 与 {@link DEFAULT_MAX_ROUNDS} 的区别：轮次上限是「跑了很久」，保险丝是「在原地转」。
 * 两者触发后都置 `maxRoundsHit = true`，交给界面给一次「继续」入口。
 */
export const CONSECUTIVE_ERROR_FUSE = 5;

/**
 * 历史上单次运行回灌工具结果的 token 上限（d.350 起**不再执行**）。
 *
 * 保留导出只为兼容旧引用；预算账本仍在别处用于历史裁剪，但不会在这次运行中途
 * 因为「工具结果太多」而停止。
 */
export const MAX_TURN_TOOL_TOKENS = DEFAULT_TURN_CAPS.turnTool;

/** 历史裁剪等其它路径仍在用的预算账本（与本轮工具轮次无关）。 */
const turnCaps = DEFAULT_TURN_CAPS;

/**
 * 工具目录超过多少个就切到「按需发现」。
 *
 * 20 是经验值：十个以内的工具全部展示最省事（模型不需要多花一轮检索），
 * 超过二十个之后提示词里光 schema 就上千 token，检索的收益开始覆盖多一轮的成本。
 */
export const TOOL_SEARCH_THRESHOLD = 20;

/** 发现模式下默认展示多少个工具（其余靠检索）。 */
/**
 * 按需发现模式下首批可见的工具数（REQ-022：与 runtimePrompt.MAX_LISTED_TOOLS 对齐到 24）。
 * 16 个内置核心工具常驻后仍有余量给本轮相关度命中的第三方工具。
 */
export const MAX_VISIBLE_TOOLS = 24;

/** 检索工具的名字（内部工具，不来自 MCP）。 */
export const TOOL_SEARCH_NAME = "tool_search";

/** 一次检索最多返回几个工具：太多等于把目录又塞回去了。 */
export const TOOL_SEARCH_LIMIT = 8;

/**
 * 检索工具自身对模型的声明。
 *
 * 描述里必须说清「只返回名字与一句话」——否则模型会以为检索结果就是工具输出，
 * 拿一句说明当答案回给用户。
 */
const TOOL_SEARCH_SPEC = {
  type: "function",
  function: {
    name: TOOL_SEARCH_NAME,
    description:
      "按关键词检索本机可用的工具。工具数量较多时只展示了一部分，其余需要通过本工具检索；" +
      "返回的是工具名与一句话说明（不是工具执行结果），命中后即可在同一轮后续调用里直接使用。",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "关键词，如服务名、动作名（天气、搜索、写入）" },
      },
      required: ["query"],
    },
  },
};

/** 触发编排的依赖注入面：stores/WS/流式适配器由 ChatPage 组装，本模块保持纯逻辑可测。 */
/** 一次流（单个 mention）的终态：成功 / 中断 / 失败，每次流恰好一次。 */
export interface RunSettled {
  status: "ok" | "aborted" | "error";
  /** 成功或中断时的最终文本（中断时为已产生的部分文本）。 */
  finalText?: string;
  /** 失败原因（status="error" 时有值）。 */
  error?: string;
  /**
   * 完成证据（P3/T15）：本回合成功执行过的写/命令动作。
   * 只有成功且有可证据的动作时才带；任务区据此落盘，让「完成」可复核。
   */
  evidence?: RolloutEvidence;
  /**
   * 轮次打满（d.167.4.103）：本回合是「回答出来了，但任务被上限截断」。
   *
   * 为什么不让界面去猜：到顶那一刻模型被要求先给结论，气泡看起来是答完了的，
   * 只有正文末尾一行小字提到「继续」。让用户自己打「继续」正是长任务最烦的环节，
   * 而「撞过上限」这个事实只有编排层知道，所以由这里显式带出去，界面据此给一次点击。
   */
  maxRounds?: boolean;
  /**
   * 预算收口（d.176.4.105）：本回合是「工具返回的内容太多、预算先到顶」而被截断。
   *
   * 与 `maxRounds` 是两种不同的「话没说完」：轮次是可数次数，预算是 token 量。
   * 但用户看到的都是「答案忽然停在半路、末尾一行小字让人回「继续」」——所以界面
   * 要给同一个入口（继续），只是说明不同：这不是模型笨，是这一轮的上下文太满。
   */
  budgetStop?: boolean;
  /**
   * 本回合真正落盘的文件（d.176）：绝对路径、正斜杠。
   *
   * 界面拿它做「撤回本轮改动」的入口；为空/缺省 = 这一轮没改东西。
   */
  writes?: string[];
  /** d.182：这个回合起了哪些后台作业（界面据此在收口后继续盯是否跑完）。 */
  jobs?: string[];
}

/** 工具结果里附带的一条来源（如知识库页面、本机归档消息）。 */
export interface ToolSource {
  /** 稳定标识（wiki 页面路径、归档消息 id）。 */
  id: string;
  /** 展示标题。 */
  title: string;
  /** 可选的补充定位信息（类别、片段）。 */
  detail?: string;
  /**
   * 来源类型：脚注标题按它区分「本机知识库」与「本机归档」。
   * 缺省按 wiki 处理，保持旧来源的行为不变。
   */
  kind?: "wiki" | "archive";
}

/**
 * 等工具/等审批期间的心跳间隔（毫秒）。
 *
 * 界面按 60 秒无刷新判断「卡死」（`packages/web/src/store/chat.ts` 的 `STREAM_STALE_MS`）。
 * 一次工具调用可以合法地跑几分钟（MCP 单次超时上限 600 秒），所以要在中途定期刷新，
 * 否则工具还在跑、界面已经写「长时间无响应，生成可能已中断」。取 15 秒 —— 留足四次余量。
 */
export const HEARTBEAT_MS = 15_000;

/**
 * 给一段「可能很久没有新内容」的等待挂上心跳。
 *
 * 只包工具执行与人工审批：模型流本身如果长时间不出字，那是上游卡住，应当让看门狗报警，
 * 不能用心跳掩盖。回调抛错、没有接心跳钩子都不影响被包装的 Promise。
 */
function withHeartbeat<T>(deps: TriggerDeps, streamId: string, job: Promise<T>): Promise<T> {
  const beat = deps.onHeartbeat;
  if (!beat) return job;
  const timer = setInterval(() => {
    try {
      beat(streamId);
    } catch {
      /* 心跳失败不影响生成 */
    }
  }, HEARTBEAT_MS);
  return job.finally(() => clearInterval(timer));
}
/** 答案末尾来源脚注最多列几条（再多用户也不会看）。 */
export const MAX_SOURCES = 8;

/**
 * 只读工具（含检索）的最大并行度（P4/T19）。
 *
 * 为什么要有上限而不是「全并行」：一轮里模型常常一次发 5–10 个读调用。无上限时
 * 它们同时打本机文件系统/MCP/搜索服务，既把下载带宽与句柄抢光，也让工具端超时率上升；
 * 串行又会让「读三个文件」白等三份延迟。3 路是折中：常见 2–3 个读调用完全并行，
 * 更多时分批。
 *
 * 写工具不受这个限制——它们由调用处的写队列（`writeChain`）串行，顺序不可乱。
 */
export const MAX_PARALLEL_READS = 3;

/**
 * 单次工具调用的兜底超时（d.186；d.206 起超时会**真的请求取消**）。
 *
 * 为什么要有：工具是外部世界（MCP 服务、浏览器桥、命令、网络），**没有哪一处保证一定返回**。
 * 一个不返回的调用会让整轮对话一直挂着——用户看到「正在调用 X」转圈，只能手点停止；
 * 而模型此时拿不到任何信息，也不知道该换路。
 *
 * 为什么是 180 秒：`run_command` 自己的硬上限是 120 秒（见 `shell/limits.ts`），后台作业是
 * 立刻返回 jobId；能超过 180 秒还没返回的，基本可以判定为挂死，而不是「正常但慢」。
 *
 * d.206 之前只「不再等」：底层那次调用（stdio 子进程、HTTP 请求）还在跑，可能继续占资源、
 * 甚至在你以为停住之后继续改文件。现在超时会给这次调用一个**自己的**中断信号：
 * - 支持取消的（`run_command` → 主进程杀进程树、MCP → 发送取消通知）真的停下；
 * - 不支持的（纯计算、同步 IO）只是不再等它，文案如实说明。
 * 措辞按「是否真的取消了」分两条，不把「不再等」说成「已杀掉」。
 */
export const TOOL_CALL_TIMEOUT_MS = 180_000;

/**
 * 给一次工具调用加兜底超时。
 *
 * `run` 拿到的信号是「本轮停止」与「这次调用超时」的合成：任一发生都会 abort。
 * 超时后立刻 abort 这次调用（让支持取消的工具收手），并回一条模型能照做的失败文案（不抛异常）。
 */
function withToolTimeout<T extends { text: string; ok: boolean }>(
  run: (signal: AbortSignal) => Promise<T>,
  toolName: string,
  parentSignal: AbortSignal,
  timeoutMs: number,
): Promise<T | { text: string; ok: false }> {
  const callController = new AbortController();
  const onParentAbort = () => callController.abort();
  if (parentSignal.aborted) callController.abort();
  else parentSignal.addEventListener("abort", onParentAbort, { once: true });

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<{ text: string; ok: false }>((resolve) => {
    timer = setTimeout(() => {
      const cancelled = !callController.signal.aborted;
      callController.abort();
      const seconds = Math.round(timeoutMs / 1000);
      resolve({
        text: cancelled
          ? `工具 ${toolName} 超过 ${seconds} 秒没有返回，已经请求取消这次调用：` +
            "能停的（本机命令、MCP 调用）会真的停下，其余只是不再等它。" +
            "这不算任务失败：可以换一种做法（例如换成后台作业、缩小范围、或先确认外部服务的状态）再继续。"
          : `工具 ${toolName} 超过 ${seconds} 秒没有返回，已经中止这次等待（本轮同时被停止）。` +
            "这不算任务失败：可以换一种做法再继续。",
        ok: false,
      });
    }, timeoutMs);
  });
  return Promise.race([run(callController.signal), timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
    parentSignal.removeEventListener("abort", onParentAbort);
  });
}

/** 限流器：最多 `limit` 个任务同时跑，排队者按提交顺序启动。 */
function createLimiter(limit: number): <T>(job: () => Promise<T>) => Promise<T> {
  let active = 0;
  const waiting: (() => void)[] = [];
  const release = () => {
    active -= 1;
    const resume = waiting.shift();
    if (resume) resume();
  };
  return function run<T>(job: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const start = () => {
        active += 1;
        job().then(
          (value) => {
            release();
            resolve(value);
          },
          (error) => {
            release();
            reject(error);
          },
        );
      };
      if (active < limit) start();
      else waiting.push(start);
    });
  };
}

/*
 * d.350：原来这里有一个 `sourceFooter()`，把工具带回的来源拼成确定性脚注
 * （「来源（来自本机知识库）：…」）追加在答案末尾。用户明确要求去掉这段：
 * 回复应当像 DSH 一样只给结论与必要的引用，不再由编排层统一贴脚注。
 * 工具来源仍然随工具结果交给模型，模型需要时可以在正文里说明出处。
 */

/** 工具来源分类：展示与归属用，**不参与** HITL 风险判定。 */
export type ToolOrigin = "mcp" | "builtin" | "self" | "plugin";

/** 工具桥：把「给模型的工具声明」与「执行一次调用」交给编排层（本模块不认识 MCP）。 */
export interface ToolBridge {
  /** OpenAI 格式的 tools 数组；空数组 = 本轮没有可用工具。 */
  tools: unknown[];
  /**
   * 执行一个工具调用（永不抛：失败也在结果里带 ok=false 与原因）。
   *
   * `opts.signal` 是本次运行的 AbortSignal：用户点中断时，在途的工具调用应当尽快收手。
   * 桥实现可以不支持取消（stdio 的 IPC 就没有取消语义），但**必须**在返回文案里说清
   * 「可能仍在运行」，不能让用户以为已经停了。
   */
  execute: (
    call: { name: string; arguments: string },
    opts?: { signal?: AbortSignal },
  ) => Promise<{
    text: string;
    ok: boolean;
    sources?: ToolSource[];
    images?: ToolImage[];
    /**
     * 本回合真正落盘的文件（d.176）：绝对路径、正斜杠。
     *
     * 为什么由工具桥显式返回而不是让界面从结果文案里反推：文案会为了可读性调整，
     * 反推出错就是「撤回撤错文件」——这是把用户的文件改坏，比没这个功能更糟。
     */
    writes?: string[];
    /** d.182：本回合起的后台作业 id。 */
    jobs?: string[];
    /**
     * 失败契约（P2-T9）：`ok=false` 时带稳定错误码与重试建议（见 lib/toolError.ts）。
     *
     * 文本里同样有这些信息；结构字段供上层统计/归因用。可选——老的桥不返回也不影响。
     */
    error?: ToolFailure;
  }>;
  /**
   * 工具的风险元数据（可选）：闸门用它判断该调用该不该问用户。
   *
   * 缺省按 `risk=write` 处理——**这是安全默认**：认不出来的工具宁可多问一次，
   * 也不要把一个没见过的工具当成只读放过去。
   */
  meta?: (name: string) => {
    risk?: RiskLevel;
    displayName?: string;
    /**
     * 是不是「长任务全程都要用」的本地核心工具（d.207）。
     *
     * 为什么要由提供者在注册处声明、而不是在 `agentRuntime/coreTools.ts` 里维护一份名字清单：
     * 清单会**静默过期**——d.204 加了 `workflow_run` 却没进清单，工具目录一过阈值
     * （装了 MCP 服务）它就可能被「按需发现」挤到看不见，模型只能先猜着调 `tool_search`。
     * 声明写在工具定义旁边，新加核心工具时改动点只有一处，也更容易在 review 时看见。
     *
     * 只该由我们自己的内置桥声明：第三方（MCP / 插件）声明自己「核心」没有意义——
     * 常驻名额有限，钉住谁由我们决定。
     */
    core?: boolean;
    /** 来源与提供者 id 由能力注册表统一补齐（见 lib/capability）。 */
    origin?: ToolOrigin;
    providerId?: string;
  } | undefined;
}

/**
 * 可中断的等待（d.203.4.108 上游重试用）。
 *
 * 直接 `await new Promise(r => setTimeout(r, ms))` 会吃掉停止按钮：退避期间用户
 * 按了停止，得等它睡完才轮到中断检查——最长 10 秒，观感上就是「点了没反应」。
 * 这里把 abort 接进定时器，中断时立即以 AbortError 收口（走既有中断路径）。
 */
function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) {
      const error = new Error("已中断");
      error.name = "AbortError";
      reject(error);
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      const error = new Error("已中断");
      error.name = "AbortError";
      reject(error);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, Math.max(0, ms));
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * 主对话的「现在在干什么」（d.214）——只报事实，不猜进度。
 *
 * 长任务里模型一跑十几轮，而界面上只有一句静态的「生成中：X」。用户判断不了
 * 「还在干活」还是「卡死了」，于是点停止把十分钟的活掐掉。子代理（d.200）与
 * 后台作业（d.203）各有面板，主对话这一条偏偏没有——所以要单独上报。
 */
export interface TurnProgressEvent {
  /** 本轮的「第几轮工具循环」，从 1 开始（界面按这个数显示，不从 0 起）。 */
  round: number;
  /** `"round"` = 刚开始新一轮、模型在想；`"tool"` = 正在执行某个工具。 */
  phase: "round" | "tool";
  /** `phase === "tool"` 时的工具名；别的阶段不带。 */
  tool?: string;
}

export interface TriggerDeps {
  getProfile: (agentId: string) => LlmProfile | undefined;
  getPrompt: (agentId: string) => string;
  /**
   * REQ-008：本次运行的工具轮上限（用户可配置 / 续跑窗口）。缺省 {@link DEFAULT_MAX_ROUNDS}。
   *
   * 调用方要「继续再跑 20 轮」时传 20：这是一个**新的有界窗口**，不是把上一轮的循环放开。
   * 必须是 >= 1 的整数，非法值忽略并回落默认值。
   */
  maxRounds?: number;
  /**
   * REQ-008：连续失败保险丝阈值。缺省 {@link CONSECUTIVE_ERROR_FUSE}。
   * 连续 N 轮「所有工具调用都失败」触发软暂停（同样置 maxRoundsHit，由界面给「继续」）。
   */
  consecutiveErrorFuse?: number;
  /**
   * 历史（按调用方给的 profile 组装）：视觉模型才会把图片片附进历史，
   * 因此这里把 profile 透传下去，而不是先取一份与模型无关的历史。
   */
  fetchHistory: (profile: LlmProfile) => Promise<ChatMessage[]>;
  /**
   * 本轮 user 行的组装（可选）：图片/文档与正文同发时，触发端在这一行里带上文档文本
   * 与图片内容片——刚上传的附件还没进历史（回声未到），不这样就得等下一轮。
   * profile 决定图片能不能附（视觉能力按本智能体绑定的模型判定）。
   * 缺省或抛错 → 纯文本 user 行，与没有本钩子时逐字等价。
   */
  buildUserTurn?: (text: string, profile: LlmProfile) => Promise<ChatMessage>;
  send: (e: WsClientEvent) => void;
  streamChat: typeof streamChat;
  onLocalDelta: (streamId: string, chunk: string) => void;
  /**
   * 本机流登记（streamId 生成后、无绑定分支前也回调）：触发端据此标 streamOwner、
   * 建 streaming 打字机项并记录触发文本（重试用）。缺省不影响编排本身。
   */
  onStart?: (streamId: string, mention: { agentId: string; name: string }) => void;
  /**
   * E2E 流式片封条（Task 4，设计 §5.3）：把一片 delta 封成信封（cipher/chainKid/n）。
   * 返回 null/undefined 视为「当前无法加密」→ 该片**跳过不发**（绝不降级明文片）；
   * 抛错同跳过。未注入 = 明文 legacy 路径（测试/旧端）。
   */
  sealChunk?: (
    streamId: string,
    index: number,
    text: string,
  ) => Promise<{ cipher: string; chainKid?: string; n?: number } | null | undefined>;
  /**
   * E2E finish 封条：全文进信封（text 置空上行，服务端按信封入库）。
   * 加密失败（抛错/null）→ 不发明文 finish，改报 agent_error(bad_event) 收口。
   */
  sealFinish?: (
    text: string,
  ) => Promise<{ cipher: string; chainKid?: string; n?: number } | null | undefined>;
  /**
   * E2E 错误封条（fix I2）：agent_error 的正文可回显供应商请求片段 → 同款信封
   * （message 置空、全文进 cipher，AAD 由接线层按 errorAad(convId, streamId) 绑定）。
   * 加密失败（抛错/null）→ 回退通用明文文案（不含原文），绝不发明文错误正文。
   */
  sealError?: (
    streamId: string,
    message: string,
  ) => Promise<{ cipher: string; chainKid?: string; n?: number } | null | undefined>;
  /**
   * 异步系统提示词构建（设计 §6）：存在时优先于 `getPrompt`（每次 mention 在流启动前 await），
   * 抛错则回落 `getPrompt`。触发端在此拼装「原提示词 + 记忆 + 技能」。
   */
  buildSystemPrompt?: (agentId: string, userText: string) => Promise<string>;
  /**
   * Cache-Safe 上下文分层（P0-A）：优先于 `buildSystemPrompt`。触发端把每轮都会变的
   * 运行环境/记忆/技能返回在 `dynamicUpdate` 里，由编排层附到本轮 user 行尾部；
   * `systemPrompt` 只留跨轮稳定的前缀，供供应商复用 KV Cache 前缀。
   *
   * 抛错时回落 `buildSystemPrompt` / `getPrompt`，绝不阻断生成。
   */
  buildContextProjection?: (agentId: string, userText: string) => Promise<{
    systemPrompt: string;
    dynamicUpdate: string;
    /**
     * G6：本轮真正注入进提示词（截断后原文）的记忆条目。
     *
     * 溯源聚合要拿它跑 `matchUsage`，判断「回答疑似引用了哪几条」。
     * 缺省 → 记忆侧不参与溯源（工具来源照常输出），与没有本字段时行为一致。
     */
    recallInjected?: readonly InjectedItem[];
  }>;
  /**
   * P0-A Spill/Pruner：开启后，超过阈值的工具结果原文存入本机溢出存储，
   * 回灌给模型的文本只留头尾 + `spill-N` handle（可用 `tool_output_read` 分段读回）。
   * 缺省 false，保持 d.350 的「原样回灌」契约与既有测试不变。
   */
  enableToolResultSpill?: boolean;
  /**
   * P1-A 强类型事件协议（可选）：把本轮 user / 工具调用 / 最终回答映射成 TurnItem。
   * 只走本地（SessionLog / 灵动岛 / CLI），不进云端 WS；未接入时零行为变化。
   */
  onTurnItem?: (item: TurnItem) => void;
  /**
   * P1 流式补丁预览（可选）：file_patch / file_write 的参数逐块到达时，
   * 每 400ms 最多上报一次快照；工具执行完毕强制上报最终快照。
   * 仅用于进度 UI，不参与落盘；缺省/抛错一律静默忽略。
   */
  onTurnDiff?: (snapshot: TurnDiffSnapshotEvent) => void;
  /**
   * 工具桥（MCP 等）：返回 null 表示本轮不启用工具，行为与未接入时完全一致。
   * 有工具时每轮会**缓冲**文本，只有真正产出答案的最后一轮才上行，避免
   * 「我准备调用工具…」这类中间话术刷屏。
   */
  getTools?: (agentId: string) => ToolBridge | null;
  /**
   * 思考过程增量（reasoning/thinking）：`text` 是**累积全文**，UI 直接替换即可。
   * 只做本机展示，不上行（不参与 E2E 信封，也不进最终消息文本）。
   */
  onReasoning?: (streamId: string, text: string) => void;
  /**
   * 工具调用轨迹事件：start（即将调用）→ end（拿到结果）。同样是本机展示用。
   *
   * `denied` 只在「用户拒绝了这次调用」时为真：轨迹里必须让用户看得见
   * 「我真的拒绝了」——否则用户会以为工具真的执行过了。
   */
  onToolTrace?: (
    streamId: string,
    event: {
      phase: "start" | "end";
      id: string;
      name: string;
      args: string;
      ok?: boolean;
      result?: string;
      denied?: boolean;
      /** 本调用成功返回的来源（仅 ok=true 时带；任务区汇总来源用）。 */
      sources?: ToolSource[];
      /** 被拒原因（denied=true 时带：用户当场拒绝 / 命中记住的规则 / 闸门异常 / 工作区 hooks）。 */
      denyCause?: DenyCause;
      /**
       * 工具失败契约里的错误码（d.221，仅 ok=false 且工具回了契约时带）。
       *
       * 为什么不从 `result` 文本里正则抠：一部分工具（如 file_read 的 io/not-found 分支）
       * 走 `appendFailure`，文本里没有 `（code）` 那段，只有结构化字段有——界面要按
       * 错误码归因，就必须拿这个字段，而不是从中文文案猜。
       */
      errorCode?: string;
    },
  ) => void;
  /**
   * 一次流（单个 mention）的**终态**回调：成功 / 中断 / 失败，每次流恰好一次。
   *
   * 与 `onTurnComplete` 的区别：后者只关心「有没有可记忆的文本」，
   * 完全无文本的失败不回调；任务区需要**每个流都有终态**——
   * 否则失败的流会永远停在「进行中」。
   * 回调异常一律吞掉，绝不影响三事件上行。
   */
  onRunSettled?: (streamId: string, result: RunSettled) => void;
  /**
   * 心跳：等工具执行、等用户审批这类**长时间没有新内容**的阶段定期回调一次。
   *
   * 界面侧会按「多久没刷新」判断流是不是卡死（`sweepStaleStreams`，60 秒）。
   * 一次合法的工具调用可能比这更久（MCP 单次超时可配到 600 秒、审批更久），
   * 不发心跳就会在工具还在跑的时候显示「长时间无响应，生成可能已中断」。
   * 回调异常一律吞掉（心跳失败不能影响生成）。
   */
  onHeartbeat?: (streamId: string) => void;
  /**
   * 运行中插话（d.199）：每开一个工具轮就问一次「用户又说了什么」。
   *
   * 返回值会作为 `role:"user"` 追加在本轮上下文**末尾**（工具结果之后），
   * 模型下一步就能看到新指示，不必等这一轮整个结束。
   * 缺省 → 不插话，行为与加这个钩子之前逐字一致。
   *
   * 只在这里取走、不在这里兜底：如果这一轮在取走前就收尾了（答案轮/被停/报错），
   * 队列里剩下的由触发端在收口后另起一轮处理——本模块不替用户发消息。
   */
  drainSteer?: () => string[];
  /**
   * 上游瞬时错误自动重试（d.203.4.108）：每退避一次回调一次，**只在界面提示用**。
   *
   * 什么算瞬时错误、重试几次、等多久，判据全在 `agentRuntime/upstreamRetry.ts`，
   * 这里只负责把「正在重试」这件事说给用户听——不说的话用户看到的是界面卡住不动，
   * 会以为死机后点停止，把本来能自己缓过来的一轮掐掉。
   * 缺省 → 不提示（重试照做，只是不可见）。
   */
  onUpstreamRetry?: (info: {
    attempt: number;
    max: number;
    delayMs: number;
    reason: string;
  }) => void;
  /**
   * 上下文估算校准的采样点（d.215）：供应商报了 `input_tokens` 时，把
   * 「这次实际花了多少提示 token」与「同一批消息我们估了多少」一起交出去。
   *
   * 为什么放这里而不是直接写存储：本模块保持纯逻辑可测（与 `recordUsage` 同口径），
   * 存哪、怎么平滑、夹多少，都由 `agentContext/calibration.ts` 决定。
   * 缺省 → 不采样（估算照旧，只是不被真实值修正）。
   */
  onContextSample?: (sample: { model: string; estimated: number; actual: number }) => void;
  /**
   * 单次工具调用的兜底超时（d.206，缺省 `TOOL_CALL_TIMEOUT_MS`）。
   *
   * 只给测试用（把 180 秒压到几十毫秒才能验「超时真的会请求取消」），
   * 产品里不要传：超时值是「挂死」与「正常但慢」的分界线，不该由调用点各说各话。
   */
  toolTimeoutMs?: number;
  /**
   * 主对话进度（d.214）：每开一轮报一次 `round`，每个工具开始执行报一次 `tool`。
   *
   * 为什么只报这两件：轮次与工具名都是模型真实做过的事；「还剩几轮」「完成多少」没人知道，
   * 编出来只会误导用户。缺省 → 不上报（行为与加这个钩子之前逐字一致）。
   */
  onProgress?: (event: TurnProgressEvent) => void;
  /**
   * 逐候选留痕（d.48 路由组）：候选链每问一个候选回调一次，**只在本机展示**，绝不上行。
   * 单连接（链长 1）时路由层直接透传，从不回调——与没有本钩子时逐字等价。
   */
  onAttempt?: (streamId: string, attempt: RouteAttempt) => void;
  /**
   * G1：自动兜底换号留痕（单连接同池切换 / 视觉补位 / 后台轻模型）。
   *
   * 只在路由层**已经决定换**时回一次，本机灵动岛据此说一句「已换备用连接」；
   * 缺省 → 不提示（换号照做，只是不可见）。
   */
  onAutoFailover?: (info: {
    reason: "vision_required" | "background_light" | "quota_switch";
    fromProfileId: string;
    toProfileId: string;
    message: string;
  }) => void;
  /**
   * G6：本轮结构化溯源（SPEC §3.4）——记忆里疑似被引用的条目 + 工具带回的来源。
   *
   * 只在流**正常收口**时同步派发一次；中断/失败不派发（那半轮没有结论可归属）。
   * **严禁**用它往正文末尾拼纯文本脚注（d.350）：正文归模型，角标归界面。
   * 回调异常一律吞掉（溯源是旁路，绝不影响三事件上行）。
   */
  onAttribution?: (streamId: string, sources: TurnAttributionSource[]) => void;
  /**
   * 工具执行前的**人工确认闸门**（HITL）：返回的数组**长度与顺序必须与 calls 一致**。
   *
   * 抛错 / 条数对不上 → 一律按**拒绝**处理（补 deny，不是放行）；
   * 缺省 → 全放行（行为与未接入时逐字等价）。
   *
   * 「闸门故障不得阻断生成」= 模型总能收到一条 `tool` 消息，
   * 不等于「工具总能执行」。兜底往执行倒，UI 一坏就是危险操作静默放行。
   *
   * 判定为「拒绝」的项**不会被执行**——编排层改回一段明确声明「未修改」的文案，
   * 让模型知道这次调用没有落地（否则它会以为写了一半）。
   */
  confirmToolCalls?: (
    calls: ToolCall[],
    ctx: { agentId: string; agentName: string; streamId: string; conversationId: string },
  ) => Promise<GateOutcome[]>;
  /**
   * 工具执行前的**确定性 hooks**（工作区 `.heming/hooks.json`）。
   *
   * 调用时机在 HITL 闸门放行之后、`bridge.execute` 之前：先让用户决定「做不做」，
   * 再让仓库的本机检查决定「这样做行不行」。拒绝时不执行工具，回一段
   * 「hooks 拒绝了本次调用」的文案（与用户拒绝区分开），轨迹的 `denyCause` 记为 `"hook"`。
   *
   * 抛错一律按**拒绝**处理（fail-closed）：hooks 的职责就是兜住「模型不自觉」，
   * 它自己坏掉更不能变成静默放行。缺省 → 不启用，行为与接入之前逐字等价。
   */
  preToolUse?: (
    call: { name: string; arguments: string },
    ctx: { agentId: string; streamId: string },
  ) => Promise<{ decision: "allow" | "deny"; reason?: string }>;
  /**
   * 工具执行**之后**的确定性 hooks（d.345，`hooks.json` 里 `on: "post"` 的规则）。
   *
   * 调用时机：`bridge.execute` 已经返回、且这次调用真的执行过（被闸门/hooks 拒掉的不跑——
   * 「没发生的事」没有执行后可言）。返回的说明会附在工具结果文本后面回给模型，供它判断
   * 「还要不要补一步」（例如格式化脚本说"已重新排版"、测试脚本说"3 个用例失败"）。
   *
   * 与 `preToolUse` 的语义差别必须写清：**这里没有拒绝**。工具已经跑完了，谎称没跑、
   * 把成功改成失败都会让模型做出错误判断。抛错也一律吞掉，只当没有说明。
   */
  postToolUse?: (
    call: { name: string; arguments: string },
    result: { ok: boolean; text: string },
    ctx: { agentId: string; streamId: string },
  ) => Promise<{ command: string; ruleIndex: number; text: string }[]>;
  /**
   * 轮次收尾回调（设计 §3/§6）：成功 finish 记 `"ok"`；中断/失败但已有部分文本记 `"partial"`
   * （触发端据此只写工作记忆，不沉淀长期记忆）；完全无文本不回调。
   * 回调异常一律吞掉，绝不影响三事件上行。
   */
  onTurnComplete?: (
    agentId: string,
    userText: string,
    assistantText: string,
    status: "ok" | "partial",
  ) => void;
  /**
   * 历史准备（设计 §4）：`fetchHistory` 之后、组装 messages 之前调用——触发端在此做
   * token 预算切分与早期对话压缩，返回值即本次要发送的历史。缺省或抛错 → 用原 history
   * （行为与加预算之前完全一致）。溢出重试（设计 §3.4）会带 `aggressive` 重新调用以收紧预算。
   */
  prepareHistory?: (
    rows: ChatMessage[],
    agentId: string,
    opts?: { aggressive?: 1 | 2 },
  ) => Promise<ChatMessage[]>;
  /**
   * 本轮运行的 token 用量记账（d.32）：成功收口前调用**恰好一次**。
   * - `tokens` = 本次运行各轮累加的用量（优先 totalTokens，没有则 input+output）；
   * - `null` = 供应商一次都没上报（**不是 0**——「未上报」与「真的用了 0」必须能区分）；
   * - 失败/中止的运行**不调用**：没跑完的用量口径不清，记了反而误导。
   * 走注入而不是直接 import store：本模块保持纯逻辑可测。
   *
   * `served`（d.48 路由组）：**真正答话的那个连接**。走候选链时 profile 是
   * `route.<gid>` 合成档，按它记账会把「哪个 Key 花的钱」彻底糊掉（价目与额度都按 Key 走）；
   * 单连接没有留痕时为 undefined，调用方按 profile.id 记即可。
   *
   * `streamId` / `conversationId`（P0/T2）：这笔账属于哪个回合、哪个会话。
   * 没有它，用量面板只能按模型聚合，回答不了「这次长任务花了多少」。
   */
  recordUsage?: (
    model: string,
    tokens: number | null,
    served?: {
      profileId: string;
      profileLabel?: string;
      input?: number;
      output?: number;
      streamId?: string;
      conversationId?: string;
    },
  ) => void;
  /**
   * 回合事件日志（G6）：每回合开始/每次工具调用与结果/最终答案/终态各回调一次。
   *
   * 与 `onToolTrace` 的区别：轨迹是**给本机界面看的瞬时展示**（含 args 原文、随组件卸载消失），
   * 日志是**可回放的记录**（带时间戳、有上限、能读回来）。两者不合并：
   * 展示层的字段说改就改，日志格式则要长期稳定。
   *
   * 回调异常一律吞掉——记录失败绝不能影响一次已经生成好的回答。
   */
  onRollout?: (item: RolloutInput) => void;
  /**
   * 分叉来源（d.56）：本回合从哪个回合的第 `seq` 条 item 之后接着执行。
   *
   * 只写进日志的 `turn_start`，不影响请求组装——服务端不知道「这是分叉」，
   * 也不需要知道（§7：分叉是任务区的能力，不往消息流里塞系统提示）。
   */
  forkedFrom?: { streamId: string; seq: number };
  /**
   * 分叉前缀（d.56）：由 `buildForkPrefix` 从本机日志重建的 extra
   * （`assistant.tool_calls` + `tool` 结果，等长同序）。
   *
   * 接在**真实会话历史之后**再走 `prepareHistory`：置后是刻意的——
   * 早期对话压缩只动前面的历史，重建出来的前缀必须原样留给模型，
   * 否则「分叉」会退化成「重跑」。
   */
  forkPrefix?: ChatMessage[];
}

/**
 * 上下文超限的供应商 400 特征（设计 §3.4）：OpenAI 的 `maximum context length`、
 * Anthropic 的 `prompt is too long`、网关转写的 `context_length_exceeded` 等。
 */
const CONTEXT_OVERFLOW_RE = /context length|context_length|maximum context|too long|reduce the length/i;

/**
 * 严格 400 里另一类「重发就有救」的：工具调用配对破了。
 *
 * 本地组装的请求有个已知风险——预算/摘要切点落在 `assistant(tool_calls)` 与其
 * `role:"tool"` 结果之间，会切出孤儿工具消息，供应商直接 400
 * （`messages with role 'tool' must be a response to a preceding message with 'tool_calls'`）。
 * 这类错误用更紧的历史重试一次是能救回来的（切点更靠后，配对自然完整），
 * 所以和超限一样纳入重试判定；只是「历史没变短的重试」照样没意义（见 prepareHistory 的强制收缩）。
 */
const TOOL_PAIRING_400_RE = /tool_call|tool_calls|tool message|role '?tool'?|corresponding/i;
/** 收紧重试次数上限：首次之外再试 2 次（aggressive 1 → 2），不无限重试。 */
const MAX_CONTEXT_RETRIES = 2;

/**
 * 是否为「上下文超限」的失败：既要求带 400（限流/鉴权的 400 不在此列），
 * 也要求命中超限特征词；中断（AbortError / 已按中断）一律不算——abort 语义优先，不得重试。
 */
function isContextOverflow(err: Error | null | undefined, aborted: boolean): boolean {
  if (aborted || err?.name === "AbortError") return false;
  const message = String(err?.message ?? "");
  const candidate = (err as unknown as { status?: unknown } | null | undefined)?.status;
  const status = typeof candidate === "number" ? candidate : 0;
  /**
   * 413 是「请求体太大」，语义上就是塞不下了，但错误文本里没有 `400`。
   * 只看 `400` 会把这类超限当成普通失败直接抛给用户——而它恰恰是收紧历史能救的。
   */
  if (status === 413) return true;
  if (!message.includes("400") && status !== 400) return false;
  return CONTEXT_OVERFLOW_RE.test(message) || TOOL_PAIRING_400_RE.test(message);
}

/**
 * 模型拒答的特征词（P3/T16 归因用）。
 *
 * 只收「供应商明确说这是安全/政策拒绝」的说法：把这些归成 `model_refusal` 之后，
 * 复盘才能看出「是提示词/内容合规问题」而不是「工具没调通」。
 */
const REFUSAL_RE = /content[_ ]?filter|content[_ ]?policy|moderation|refus|安全策略|内容政策|违规内容/i;

/** 失败归因所需的事实（全部来自本回合已发生的动作，不猜）。 */
export interface TurnFailureSignals {
  /** 收口时的异常；成功收口传 undefined。 */
  error?: Error | string | null;
  /** 用户主动中断（含 AbortError）：中断不是失败，归因返回 undefined。 */
  aborted?: boolean;
  /** 本回合工具执行失败次数（被 HITL 拒绝的不算，那有单独一类）。 */
  toolFailures?: number;
  /** 本回合被 HITL 拒绝的调用次数。 */
  denials?: number;
  /** 是否撞上了工具轮次上限（`MAX_TOOL_ROUNDS`）。 */
  maxRounds?: boolean;
  /** 是否因工具结果累计超预算而收口（与 maxRounds 并列，见 RunSettled.budgetStop）。 */
  budgetStop?: boolean;
}

/**
 * 把一回合的失败落成**一类**（P3/T16）。
 *
 * 判序不是随意的，它决定了「同一现象归给谁」：
 * 1. 中断优先——用户自己按了停，不能算系统失败；
 * 2. 超限（400/413 + 特征词）优先于拒答：超限错误里也可能出现 policy 字样；
 * 3. 拒答；
 * 4. HITL 全拒（有拒绝、且没有任何工具真的报错）：这是人/闸门挡住的，不是工具坏；
 * 5. 工具报错；
 * 6. 剩下的上游异常进兜底抽屉 `provider_error`——硬塞进五类会把统计弄脏。
 *
 * 成功收口（无 error）只可能带 `max_rounds`：轮次打满时回答出来了，但任务被截断。
 */
export function classifyTurnFailure(signals: TurnFailureSignals): RolloutTurnFailure | undefined {
  const aborted = signals.aborted === true;
  const err = signals.error;
  if (aborted || (err instanceof Error && err.name === "AbortError")) return undefined;
  const denials = signals.denials ?? 0;
  const toolFailures = signals.toolFailures ?? 0;
  if (!err) return signals.maxRounds ? "max_rounds" : undefined;
  if (isContextOverflow(err instanceof Error ? err : new Error(String(err)), aborted)) {
    return "context_overflow";
  }
  const message = err instanceof Error ? err.message : String(err);
  if (REFUSAL_RE.test(message)) return "model_refusal";
  if (denials > 0 && toolFailures === 0) return "hitl_denied";
  if (toolFailures > 0) return "tool_error";
  return "provider_error";
}

/**
 * 最后一次「问成功」的候选 = 真正答话的那个（d.48 记账归属）。
 *
 * 工具循环会留多条成功留痕，但都指向同一候选；换过候选时**最后一条**才是
 * 发出正文的那个——记在链首候选上等于把账记在别人头上。
 * 没有留痕（单连接透传）返回 undefined，调用方回落到 profile 自身。
 */
function servingAttempt(attempts: RouteAttempt[]): RouteAttempt | undefined {
  for (let i = attempts.length - 1; i >= 0; i--) if (attempts[i].ok) return attempts[i];
  return undefined;
}

/** 错误信封加密失败时的通用回退文案（不含错误原文；chat store 降级口径同其 E2E_ERROR_FALLBACK）。 */
export const GENERIC_SEAL_FALLBACK = "生成出错（内容无法解密）";

/** 一次触发的句柄：中断按钮调用后，进行中的各流 abort → catch 走 finish-partial + agent_error(aborted)。 */
export interface AgentRunHandle {
  abortAll(): void;
}

/**
 * 触发返回值 = 句柄挂在 promise 上（同一对象）：
 * - 同步 `run.abortAll()` 即可中断（不必等句柄 await 出来）；
 * - `await runAgentMentions(...)` 则等全部流跑完再解析出句柄（可断言 finish/error 已上行）。
 */
export type AgentRun = Promise<AgentRunHandle> & AgentRunHandle;

export function newStreamId(): string {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * 轮次收尾回调：成功 ok / 中断与失败但有部分文本 partial。
 * 回调里的记忆写入等副作用不得反噬流式收尾（否则 catch 分支会被再次抛出：
 * partial 路径的异常会 reject 整轮 mention），故整段吞掉。
 */
function notifyTurnComplete(
  deps: TriggerDeps,
  agentId: string,
  userText: string,
  assistantText: string,
  status: "ok" | "partial",
): void {
  try {
    deps.onTurnComplete?.(agentId, userText, assistantText, status);
  } catch {
    /* 记忆/技能回调失败不影响三事件上行 */
  }
}

/** 终态回调：任务区/日志等副作用失败不得反噬流的收口。 */
function notifyRunSettled(deps: TriggerDeps, streamId: string, result: RunSettled): void {
  try {
    deps.onRunSettled?.(streamId, result);
  } catch {
    /* 终态记录失败不影响三事件上行 */
  }
}

/** 流式补丁预览的 UI 快照（P1）：只描述「正在编辑什么」，不作为落盘依据。 */
export interface TurnDiffSnapshotEvent {
  turnId: string;
  edits: Array<{ path: string; added: number; removed: number }>;
  text: string;
}

/** 单个工具调用的参数增量；支持它的 streamChat 适配层可在参数未闭合时喂给预览。 */
export interface StreamingToolArgDelta {
  index?: number;
  name?: string;
  arguments: string;
}

const TURN_DIFF_EMIT_MS = 400;
/** MCP 工具名可能带 `srv__` 前缀，只按后缀识别内建写工具。 */
const FILE_EDIT_TOOL_RE = /(?:^|__)file_(?:patch|write)$/;
const FILE_WRITE_TOOL_RE = /(?:^|__)file_write$/;

function isFileEditTool(name: string): boolean {
  return FILE_EDIT_TOOL_RE.test(name);
}

/** 与 llmClient 的 joinArgs 完全同规则：兼容「重复发送累积前缀」的网关。 */
function joinStreamingArgs(base: string, piece: string): string {
  if (!piece) return base;
  if (!base) return piece;
  if (piece.startsWith(base)) return piece;
  return base + piece;
}

/** 从可能未闭合的 JSON 片段读一个字符串字段（file_write 用的是 content 而非 patch）。 */
function readPartialStringField(fragment: string, key: string): string | null {
  try {
    const match = new RegExp(`"${key}"\\s*:\\s*"`).exec(fragment);
    if (!match) return null;
    let i = match.index + match[0].length;
    let out = "";
    while (i < fragment.length) {
      const ch = fragment[i];
      if (ch === '"') return out;
      if (ch === "\\") {
        const next = fragment[i + 1];
        if (next === undefined) return out;
        out += next === "n" ? "\n" : next === "r" ? "\r" : next === "t" ? "\t" : next;
        i += 2;
        continue;
      }
      out += ch;
      i += 1;
    }
    return out;
  } catch {
    return null;
  }
}

/** 统一拿到 file_patch / file_write 的预览（后者按整份新增折算，仍走 parseStreamingPatch）。 */
function patchPreviewOf(name: string, args: string): StreamingPatchPreview {
  const preview = parseStreamingPatch(args);
  if (!FILE_WRITE_TOOL_RE.test(name) || preview.started) return preview;
  const content = readPartialStringField(args, "content");
  if (content === null || !content) return preview;
  const lines = content.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  const patch = `*** Begin Patch\n${lines.map((line) => `+${line}`).join("\n")}\n*** End Patch`;
  return parseStreamingPatch(
    `{"path":${JSON.stringify(preview.path ?? readPartialStringField(args, "path") ?? "")},"patch":${JSON.stringify(patch)}}`,
  );
}

/** `正在编辑 src/foo.ts (+12/-3)`；多文件时累计行数并标出个数。 */
export function turnDiffTextOf(
  edits: Array<{ path: string; added: number; removed: number }>,
): string {
  const first = edits[0];
  if (!first) return "";
  let added = 0;
  let removed = 0;
  for (const edit of edits) {
    added += edit.added;
    removed += edit.removed;
  }
  const label = edits.length === 1 ? first.path : `${first.path} 等 ${edits.length} 个文件`;
  return `正在编辑 ${label} (+${added}/-${removed})`;
}

/**
 * 异步预生成摘要落地：把上一轮备好的摘要替换进历史，保留最近消息原样。
 *
 * 唯一一次替换点是这里；主 system 前缀由 `messagesFor` 之后原样 unshift，
 * 所以 Cache-Safe 前缀（P0-A）一字节不动。没有摘要时返回原数组引用。
 */
export function withAsyncSummaryToHistory(
  prepared: ChatMessage[],
  summary: string | null | undefined,
): ChatMessage[] {
  if (!summary?.trim()) return prepared;
  const trimmed = summary.trim();
  const body = trimmed.startsWith(SUMMARY_HEADER)
    ? trimmed.slice(SUMMARY_HEADER.length).trim()
    : trimmed;
  if (!body) return prepared;
  const withoutOldSummary = prepared.filter(
    (row, i) =>
      !(
        i === 0 &&
        row.role === "system" &&
        typeof row.content === "string" &&
        row.content.startsWith(SUMMARY_HEADER)
      ),
  );
  return [
    { role: "system", content: [SUMMARY_HEADER, body, `> ${SUMMARY_NOTICE}`].join("\n") },
    ...withoutOldSummary,
  ];
}

/**
 * 闸门调用：把一批 tool_calls 交给接线层裁决，返回与 calls **等长同序**的放行/拒绝结果。
 *
 * 两条降级口径（都是「宁可拒绝也不误放行」）：
 * - 钩子抛错 → 全部拒绝；
 * - 返回条数与 calls 不一致 → 全部拒绝（下游按下标对齐，对不上就不能信）。
 *
 * 未注入钩子时**不产生任何额外对象**，直接沿用原来的执行路径——
 * 这是向后兼容铁律：没接闸门时行为与接入之前逐字等价。
 */
async function confirmToolCalls(
  deps: TriggerDeps,
  calls: ToolCall[],
  ctx: { agentId: string; agentName: string; streamId: string; conversationId: string },
): Promise<GateOutcome[] | null> {
  if (!deps.confirmToolCalls) return null;
  try {
    const outcomes = await deps.confirmToolCalls(calls, ctx);
    if (Array.isArray(outcomes) && outcomes.length === calls.length) return outcomes;
    console.warn("HITL 闸门返回条数与工具调用数不一致，本轮按拒绝处理");
  } catch (e) {
    console.warn("HITL 闸门异常，本轮按拒绝处理", e);
  }
  return calls.map((call) => ({
    kind: "deny" as const,
    call: toHitlCall(call),
    reason: "确认流程异常，本次调用未执行",
    cause: "gate" as const,
  }));
}

/**
 * @ 触发编排：并行对各 mention 走「历史 →（系统提示词）→ 流式 → 三事件上行」。
 * - 无绑定：直接 agent_error(provider_error)，不触达供应商；
 * - 历史准备：`deps.prepareHistory` 存在时在 fetchHistory 之后调用（缺省/抛错回落原历史）；
 *   供应商 400 命中上下文超限特征时按其 `aggressive` 收紧重试（最多 2 次，重试期间不重复上行 chunk）；
 * - 失败/中断：已有部分文本先 agent_finish(partial)（服务端入库保内容），再 agent_error
 *   （AbortError → code=aborted，其余 → provider_error），message 统一截 300 字符；
 * - abortAll 任意时刻可调：在流启动前打标（aborted），启动后逐 controller abort。
 */
export function runAgentMentions(
  conversationId: string,
  mentions: { agentId: string; name: string }[],
  userText: string,
  deps: TriggerDeps,
): AgentRun {
  const controllers = new Set<AbortController>();
  let aborted = false;
  const abortAll = () => {
    aborted = true;
    for (const c of controllers) c.abort();
  };
  const done = (async (): Promise<AgentRunHandle> => {
    await Promise.all(
      mentions.map(async (m) => {
        const streamId = newStreamId();
        deps.onStart?.(streamId, m);
        // P1-A：本地强类型事件流（未接 onTurnItem 时零行为变化）。
        const turnItems = createTurnItemRecorder({ threadId: conversationId, turnId: streamId });
        const emitTurnItem = (item: TurnItem) => {
          try {
            deps.onTurnItem?.(item);
          } catch {
            /* 日志/投影失败不能拦住生成 */
          }
        };
        // P1 流式补丁预览：每个回合一份独立基线；未接 onTurnDiff 时完全零开销。
        const diffTracker = deps.onTurnDiff ? createTurnDiffTracker() : null;
        diffTracker?.beginTurn(streamId);
        let lastDiffEmitAt = 0;
        /** 节流上报；`force` 只在工具执行完毕时使用，保证 UI 最终收敛到完整快照。 */
        const emitTurnDiff = (force = false) => {
          if (!diffTracker || !deps.onTurnDiff) return;
          const now = Date.now();
          if (!force && now - lastDiffEmitAt < TURN_DIFF_EMIT_MS) return;
          const edits = diffTracker.snapshot(streamId);
          if (!edits.length) return;
          // 只有真的发出去才占节流窗口：没有补丁时空转一次不该拖慢下一次预览。
          lastDiffEmitAt = now;
          try {
            deps.onTurnDiff({ turnId: streamId, edits, text: turnDiffTextOf(edits) });
          } catch {
            /* 预览是旁路展示，回调失败不能拦住生成 */
          }
        };
        let userItemEmitted = false;
        /** 终态恰好一次：成功/中断/失败与「无绑定」「读历史失败」等早退路径共用此闸。 */
        let settled = false;
        const settle = (result: RunSettled) => {
          if (settled) return;
          settled = true;
          diffTracker?.endTurn(streamId);
          if (result.finalText?.trim()) {
            emitTurnItem(
              turnItems.agentMessage(result.finalText, result.status === "ok" ? "final" : "commentary"),
            );
          }
          notifyRunSettled(deps, streamId, result);
        };
        /**
         * 回合日志：与 `settle` 同层的一次性副作用收集点。
         * 单独包一层是因为**任何一条记录失败都不能影响对话**——包括 JSON 序列化爆栈这种。
         */
        const record = (item: RolloutInput) => {
          try {
            deps.onRollout?.(item);
          } catch {
            /* 日志失败静默：它只服务复盘，不服务本次生成 */
          }
        };
        record({
          type: "turn_start",
          conversationId,
          streamId,
          agentId: m.agentId,
          userText,
          ...(deps.forkedFrom ? { forkedFrom: deps.forkedFrom } : {}),
        });
        // E2E 串行闸与错误上行（fix I2）——先于 profile 判定定义：无绑定分支也要发信封错误
        let idx = 0;
        // 片/错误上行串行闸：seal 读写会话链文件跨 await 交错会撞 n（同 n 密文被收端去重
        // 误杀），乱序上行还会让收端 index 与发送序错位——依次过闸再 send。
        let sealTail: Promise<void> = Promise.resolve();
        const enqueue = (job: () => Promise<void>) => {
          sealTail = sealTail.then(job, job);
        };
        /*
         * REQ-012(b)：封条上行按 75ms 时间窗 / 64 字符合并。
         * 本地打字机（onLocalDelta）仍逐帧触发，只有「加密 + 上行」被合批；
         * 索引在 flush 时按缓冲顺序分配，enqueue 保持先进先出，跨窗口绝不乱序。
         */
        const SEAL_BATCH_MS = 75;
        const SEAL_BATCH_CHARS = 64;
        let sealBuffer = "";
        let sealTimer: ReturnType<typeof setTimeout> | null = null;
        const flushSealBuffer = () => {
          if (sealTimer !== null) {
            clearTimeout(sealTimer);
            sealTimer = null;
          }
          if (!sealBuffer) return;
          const text = sealBuffer;
          sealBuffer = "";
          const index = idx++;
          enqueue(async () => {
            let sealed: Awaited<ReturnType<NonNullable<TriggerDeps["sealChunk"]>>> = null;
            try {
              sealed = await sealChunkHook!(streamId, index, text);
            } catch {
              return; // 封失败：跳过该片（finish 全文兜底，绝不发明文片）
            }
            if (!sealed) return;
            deps.send({
              type: "agent_chunk",
              conversationId,
              agentId: m.agentId,
              streamId,
              text: "",
              index,
              cipher: sealed.cipher,
              ...(sealed.chainKid !== undefined ? { chainKid: sealed.chainKid } : {}),
              ...(sealed.n !== undefined ? { n: sealed.n } : {}),
            });
          });
        };
        const armSealFlush = (delay: number) => {
          if (sealTimer !== null) return;
          sealTimer = setTimeout(() => {
            sealTimer = null;
            flushSealBuffer();
          }, delay);
        };
        /** 错误上行：注入 sealError → message 置空带信封；封失败只发通用文案（不发明文原文）。 */
        const sendError = async (code: string, message: string) => {
          flushSealBuffer(); // 错误上行前先把残留预览片送出，避免尾片丢失
          const base = {
            type: "agent_error" as const,
            conversationId,
            agentId: m.agentId,
            streamId,
            code,
          };
          if (!deps.sealError) {
            deps.send({ ...base, message }); // legacy 明文路径（测试/未注入）
            return;
          }
          await enqueue(async () => {
            let sealed: Awaited<ReturnType<NonNullable<TriggerDeps["sealError"]>>> = null;
            try {
              sealed = await deps.sealError!(streamId, message);
            } catch {
              sealed = null;
            }
            if (sealed) {
              deps.send({
                ...base,
                message: "",
                cipher: sealed.cipher,
                ...(sealed.chainKid !== undefined ? { chainKid: sealed.chainKid } : {}),
                ...(sealed.n !== undefined ? { n: sealed.n } : {}),
              });
            } else {
              deps.send({ ...base, message: GENERIC_SEAL_FALLBACK }); // 无敏感正文，code 保留
            }
          });
          await sealTail;
        };
        const profile = deps.getProfile(m.agentId);
        if (!profile) {
          record({
            type: "turn_end",
            streamId,
            status: "error",
            error: "未绑定 LLM 连接",
            failure: "provider_error",
          });
          settle({ status: "error", error: "未绑定 LLM 连接" });
          await sendError("provider_error", "未绑定 LLM 连接");
          return;
        }
        // 历史按本智能体的模型能力组装（视觉模型才带图片片）；取历史放在绑定判定之后，
        // 无绑定分支不再白读一次消息。
        // 读历史失败发生在主 try 之外（原有行为：整轮 reject，触发端提示启动失败），
        // 但任务区仍需要一个终态，否则该任务会一直停在「进行中」。
        let history: ChatMessage[];
        try {
          history = await deps.fetchHistory(profile);
        } catch (e) {
          record({
            type: "turn_end",
            streamId,
            status: "error",
            error: (e as Error)?.message?.slice(0, 300) || "读取历史失败",
            failure: "provider_error",
          });
          settle({ status: "error", error: (e as Error)?.message?.slice(0, 300) || "读取历史失败" });
          throw e;
        }
        /**
         * 分叉前缀（d.56）：重建出来的 extra 接在**真实历史之后**，
         * 之后所有组装（含 prepareHistory 的压缩与溢出重试）都看这一份——
         * 压缩只动前面，前缀原样保留；否则分叉会退化成重跑。
         */
        const historyWithFork: ChatMessage[] = deps.forkPrefix?.length
          ? [...history, ...deps.forkPrefix]
          : history;
        /**
         * 降级提示只讲一次：这几条回落都在「组装请求」里，工具轮每轮都会重进，
         * 逐轮重复会把气泡刷满；但也不能静默——附件被丢掉、历史压缩失败，
         * 用户看到的回答会莫名其妙（「我明明传了文件」/「上一轮说过的它怎么忘了」）。
         */
        let degradeNoticed = false;
        // 先存起来、等 emitDelta 可用再外发：这几处回落发生在组装请求阶段，
        // 早于 emitDelta 的声明（它会用到这里是后声明的 sealChunkHook）。
        let pendingNotice: string | null = null;
        const noticeDegrade = (text: string) => {
          if (degradeNoticed) return;
          degradeNoticed = true;
          pendingNotice = text;
        };
        // 系统提示词：deps.buildSystemPrompt 存在时优先（触发端在此拼装记忆/技能），
        // 抛错回落 getPrompt 的原提示词——上下文组装失败不影响生成
        let prompt: string;
        /** 本轮变化的信息（P0-A）：只进最新 user 行，不进 system 前缀。 */
        let dynamicUpdate = "";
        /** G6：本轮真正注入的记忆条目（溯源聚合用）；缺省空 = 记忆侧不参与。 */
        let recallInjected: readonly InjectedItem[] = [];
        if (deps.buildContextProjection) {
          try {
            const projection = await deps.buildContextProjection(m.agentId, userText);
            prompt = projection.systemPrompt;
            dynamicUpdate = projection.dynamicUpdate;
            recallInjected = projection.recallInjected ?? [];
          } catch (error) {
            prompt = deps.getPrompt(m.agentId);
            const reason = error instanceof Error ? error.message : String(error);
            noticeDegrade(`\n\n（本轮上下文组装失败：${reason}。这一轮只有基础提示词。）`);
          }
        } else if (deps.buildSystemPrompt) {
          try {
            prompt = await deps.buildSystemPrompt(m.agentId, userText);
          } catch (error) {
            prompt = deps.getPrompt(m.agentId);
            const reason = error instanceof Error ? error.message : String(error);
            noticeDegrade(`\n\n（本轮上下文组装失败：${reason}。这一轮只有基础提示词。）`);
          }
        } else {
          prompt = deps.getPrompt(m.agentId);
        }
        /**
         * P2-T11：系统提示词也进同一本预算账——它是请求里最先固定的那一块，
         * 不算进来，历史预算就会把「系统 + 历史」算超。
         */
        const promptTokens = estimateTokens(prompt);
        const controller = new AbortController();
        controllers.add(controller);
        if (aborted) controller.abort(); // fetchHistory 期间已按中断：启动即中止
        /** 已逐帧上行的累积：接收端按 streamId 累积的正是它（重试期间不再上行，避免重复文本）。 */
        let acc = "";
        /** 当前尝试的本地累积：成功即 finish 全文，故每次尝试归零。 */
        let local = "";
        /**
         * 工具轮里已收到但尚未上行的文本。
         *
         * 工具轮的文本要先攒着（可能是「我这就去查」这类中间话术），
         * 所以它们既不在 acc 也不在 local 里。两处要用它：
         * - 本轮确定没有工具调用 → 逐片上行（这是答案）；
         * - 中断/失败 → 作为 partial 兜底（这些字用户一个字都没看到）。
         *
         * **跨尝试保留**：溢出重试会重新调 once，若这里归零，
         * 首次尝试产出的文字就会被重试悄悄吞掉。
         */
        let buffered = "";
        /**
         * Token 用量累加（d.32）：一次运行可能有多轮工具调用（每轮一次 streamChat），
         * 每轮拿到多少就加多少。每次尝试开始时归零——溢出重试的失败尝试没跑完，
         * 不并入最终口径（失败/中止的运行整体不记账）。
         */
        let usageTotal = 0;
        let usageSeen = false;
        /**
         * 提示词/生成拆分累加（d.48 记账用）：口径与 usageTotal 一致。
         * d.93 起网关统一 OpenAI 形状，但**缓存口径仍可能上报**（Anthropic 形状或
         * `prompt_tokens_details.cached_tokens`）：记下来才能回答「前缀缓存到底有没有命中」，
         * 这是 P2/T12 的唯一判据。
         */
        let usageInput = 0;
        let usageOutput = 0;
        /** 报了 usage 的轮数 / 其中报了完整 input+output 的轮数（两者相等才敢给拆分）。 */
        let usageRounds = 0;
        let usageSplitRounds = 0;
        /** 前缀缓存读写累加 + 各自上报的轮数（0 轮 = 该网关不报缓存，字段整块省略）。 */
        let usageCacheRead = 0;
        let usageCacheWrite = 0;
        let usageCacheReadRounds = 0;
        let usageCacheWriteRounds = 0;
        /**
         * 提示缓存断裂检测（REQ）：本回合里每次模型请求前比对 system/tools 指纹，
         * 任一轮断链就记下来（取首次断链的原因，避免同一回合刷屏）。跟随 attempt 重置。
         */
        let cacheBreakInfo: CacheBreakInfo | undefined;
        /**
         * 失败归因计数（v4 / P3-T16）：本回合已发生的事实，收口时交给
         * `classifyTurnFailure()`。跟着 attempt 一起重置——溢出重试的失败尝试
         * 不该把它的工具错误算进最终这一轮。
         */
        let toolFailureCount = 0;
        let deniedCount = 0;
        let maxRoundsHit = false;
        /**
         * REQ-008：本次运行的工具轮上限与连续失败保险丝。
         * 调用方可通过 deps 覆盖（用户设置 / 续跑的「再跑 20 轮」窗口），非法值回落默认。
         */
        const effectiveMaxRounds =
          Number.isInteger(deps.maxRounds) && (deps.maxRounds as number) >= 1
            ? (deps.maxRounds as number)
            : DEFAULT_MAX_ROUNDS;
        const effectiveErrorFuse =
          Number.isInteger(deps.consecutiveErrorFuse) && (deps.consecutiveErrorFuse as number) >= 1
            ? (deps.consecutiveErrorFuse as number)
            : CONSECUTIVE_ERROR_FUSE;
        /** 连续「本轮所有工具调用都失败」的轮数（REQ-008 软暂停保险丝）。 */
        let consecutiveAllFailRounds = 0;
  /** 预算收口（d.176.4.105）：工具结果累计超过单轮预算而提前收口。 */
  let budgetHit = false;
  /** 本回合真正落盘的文件（d.176）：撤回落在这个集合上，收口时一并带出去。 */
  const turnWrites = new Set<string>();
  /** 本回合起的后台作业（d.182）：收口时带出去，界面接着盯它们跑完。 */
  const turnJobs = new Set<string>();
  /**
   * 本回合成功工具调用带回的来源（G6 结构化溯源用）。
   *
   * 与 `evidencePairs` 同一口径：溢出重试会重进 `once()`，故在每次尝试开头清空——
   * 废尝试里读到的来源不该出现在最终结论的角标上（那是另一次没成的回答）。
   */
  let sources: ToolSource[] = [];
        /**
         * 完成证据的原料（v5 / P3-T15）：本回合成功执行过的调用 + 结果。
         * 放在 attempt 作用域里重置：溢出重试的废尝试不该出现在「这次完成」的凭据里。
         */
        const evidencePairs: { call: { name: string; arguments: string }; text: string; ok: boolean }[] = [];
        /**
         * 候选链留痕（d.48）：绑路由组时每次问候选都留一条，用于①气泡里显示「换了谁」
         * ②失败收口时说清「都问过谁」（否则错误只说最后一个候选的状态码）。
         * 单连接不回调，数组恒空。
         */
        const attempts: RouteAttempt[] = [];
        /**
         * 历史准备结果按 aggressive 级别缓存（P2-6）：工具轮每轮都要重新组装 messages，
         * 但**一次 run 内历史不会变**——每轮都调 `prepareHistory` 会在 12 轮工具循环里
         * 反复压同一份历史、反复调用摘要模型（白花 token 与延迟）。溢出重试换了级别
         * 才是真的需要重新切分，所以 key 取 `aggressive ?? 0`。
         */
        /**
         * 本条 user 行：触发端可附文档文本与图片内容片；缺省/抛错回落纯文本行。
         *
         * ★ 按尝试缓存（P2-6 同源）：工具轮每轮都重新组装请求，而这一行在一次 run 内
         * 是常量。不缓存的话，一个几 MB 的附件（图片要读文件转 base64）会被读 12 次，
         * 白耗磁盘与内存，中途文件被改还会前后不一致。
         */
        let userTurnJob: Promise<ChatMessage> | null = null;
        const userTurnOnce = (): Promise<ChatMessage> => {
          if (userTurnJob) return userTurnJob;
          userTurnJob = (async () => {
            if (!deps.buildUserTurn) return { role: "user", content: userText } as ChatMessage;
            try {
              return await deps.buildUserTurn(userText, profile);
            } catch (error) {
              // 附件（文档正文/图片）没组装出来：这一轮只能是纯文本，必须让用户知道。
              const reason = error instanceof Error ? error.message : String(error);
              noticeDegrade(`\n\n（附件没能随这条消息发出：${reason}。这一轮只发了文字。）`);
              return { role: "user", content: userText } as ChatMessage;
            }
          })();
          return userTurnJob;
        };
        const historyCache = new Map<number, ChatMessage[]>();
        /**
         * 组装一次尝试的 messages（设计 §4）：系统提示词 → 准备好的历史 → 本条 user 轮。
         * 历史按 aggressive 级别缓存（见上）；缺省或抛错 → 原样 history
         * （与加预算之前完全一致，绝不阻断生成）。
         */
        const messagesFor = async (
          aggressive?: 1 | 2,
          extra: ChatMessage[] = [],
        ): Promise<ChatMessage[]> => {
          const cacheKey = aggressive ?? 0;
          let rows = historyCache.get(cacheKey);
          if (!rows) {
            rows = historyWithFork;
            if (deps.prepareHistory) {
              try {
                rows =
                  aggressive === undefined
                    ? await deps.prepareHistory(historyWithFork, m.agentId)
                    : await deps.prepareHistory(historyWithFork, m.agentId, { aggressive });
              } catch (error) {
                rows = historyWithFork; // 压缩失败不阻断生成：回落原样历史
                const reason = error instanceof Error ? error.message : String(error);
                noticeDegrade(
                  `\n\n（历史压缩失败：${reason}。这一轮按原始历史发送，可能更快撞到长度上限。）`,
                );
              }
            }
            historyCache.set(cacheKey, rows);
          }
          // 本轮 user 行：按尝试缓存（见 userTurnOnce），工具轮不重读附件。
          const userTurn = appendContextUpdate(await userTurnOnce(), dynamicUpdate);
          if (!userItemEmitted) {
            userItemEmitted = true;
            emitTurnItem(turnItems.user(typeof userTurn.content === "string" ? userTurn.content : userText));
          }
          /**
           * 工具结果回灌预算（G5）：组装请求**之前**折叠较早的工具结果。
           *
           * 为什么放在这一层而不是等供应商 400：工具轮每轮重发全部历史 + 全部工具结果，
           * 超限是**结构性必然**而不是意外。等报错再收紧，用户已经白等两个来回。
           * 折叠只动 `role=tool` 的正文，消息条数不变——删消息会让 tool_call 对不上，直接 400。
           *
           * P2-T11：折叠预算从统一账本取（`planTurnBudget`），不再直接用常量——
           * 这样「历史 6000 / 工具 3000 / 单轮 12000」是同一份账上的三个上限。
           */
          const folded = extra.length
            ? foldToolResults(extra, { budgetTokens: turnCaps.toolContext }).rows
            : extra;
          const prepared: ChatMessage[] = [...rows, userTurn, ...folded];
          if (prompt) prepared.unshift({ role: "system", content: prompt });
          /**
           * 多条 system 合成一条：历史压缩会把摘要以第二条 system 插在 recent 之前，
           * 而供应商对「多条 system」态度不一（有的只认第一条、有的直接 400）。
           * 合并只改形状不改内容，顺序保持「主提示词 → 摘要」——摘要本来就带
           * 「与最近对话冲突时以最近对话为准」的说明。
           */
          const systemRows = prepared.filter((row) => row.role === "system");
          const merged = systemRows.length > 1
            ? (() => {
                const text = systemRows
                  .map((row) => String(row.content ?? ""))
                  .filter((part) => part.trim())
                  .join("\n\n");
                return [
                  { role: "system" as const, content: text },
                  ...prepared.filter((row) => row.role !== "system"),
                ];
              })()
            : prepared;
          // 降级提示在已中止时不再补发；拼在正文前，用户能看见「这一轮为什么不一样」。
          if (pendingNotice && !aborted) {
            emitDelta(pendingNotice, aggressive);
            pendingNotice = null;
          }
          return merged;
        };
        const sealChunkHook = deps.sealChunk;
        /** finish 上行：注入 sealFinish → 信封（text 置空）；加密失败返回 false（调用方收口）。 */
        const sendFinish = async (text: string): Promise<boolean> => {
          if (!deps.sealFinish) {
            deps.send({ type: "agent_finish", conversationId, agentId: m.agentId, streamId, text });
            return true;
          }
          try {
            const sealed = await deps.sealFinish(text);
            if (!sealed) return false; // 无法加密 → 不发明文 finish（绝不降级）
            deps.send({
              type: "agent_finish",
              conversationId,
              agentId: m.agentId,
              streamId,
              text: "",
              cipher: sealed.cipher,
              ...(sealed.chainKid !== undefined ? { chainKid: sealed.chainKid } : {}),
              ...(sealed.n !== undefined ? { n: sealed.n } : {}),
            });
            return true;
          } catch {
            return false;
          }
        };
        /**
         * 一次尝试。只有第 1 次尝试上行 chunk / onLocalDelta——重试若重复上行，
         * 接收端按 streamId 累积会出现重复文本（最终文本以 finish 为准）。
         */
        /** 把一片文本按既有规则上行（本地累积 + 流式回调 + 可选的 E2E 封条）。 */
        const emitDelta = (d: string, aggressive?: 1 | 2) => {
          local += d;
          if (aggressive !== undefined) return; // 重试：只本地累积，不上行
          acc += d;
          deps.onLocalDelta(streamId, acc);
          if (!sealChunkHook) {
            deps.send({
              type: "agent_chunk",
              conversationId,
              agentId: m.agentId,
              streamId,
              text: d,
            });
            return;
          }
          // 合批：本地已逐帧回调过，这里只缓存待加密文本。
          sealBuffer += d;
          armSealFlush(sealBuffer.length >= SEAL_BATCH_CHARS ? 0 : SEAL_BATCH_MS);
        };

        /**
         * 已执行工具的结果缓存，跨「溢出重试」复用，键是 `call.id`。
         *
         * 为什么必须有：`MAX_CONTEXT_RETRIES` 的两次重试是从 round 0 重跑 `once()`，
         * 而模型会重复给出同一批 tool_calls（同样的 id）。没有这层缓存，一次超限
         * 就会把写操作（发消息、改文件、点按钮）再执行一遍，而且用户还得再点一次确认。
         * 这里缓存的是 Promise：同一轮里重复 id 也不会并发执行两次。
         */
        const executed = new Map<
          string,
          Promise<{ text: string; ok: boolean; sources?: ToolSource[] }>
        >();
        /** 「工具被能力闸摘掉」只提示一次（重试会再进 once()，不重复刷屏）。 */
        let gateNoticed = false;
        /**
         * 本轮尝试内「同名 + 同参数」出现次数（用于重复调用提醒）。
         *
         * 作用域是**整次尝试**而不是单轮：模型原地打转的典型形态是「规划轮 → 同一检索 →
         * 再同一检索」，跨轮才看得出来。溢出重试会重新进 `once()`，这里自然重开计数。
         */
        const repeatedCalls = new Map<string, number>();
        /**
         * REQ-008：失败的同一调用（同名同参）累计次数，用来识别「原地打转」。
         * 只数**失败**的调用：成功的重复读取是合法行为（d.350 的 15 轮读盘用例），
         * 不能被保险丝误伤。溢出重试会重新进 `once()`，这里随之清空。
         */
        const failingCallCounts = new Map<string, number>();

        /**
         * 一次尝试。只有第 1 次尝试上行 chunk / onLocalDelta——重试若重复上行，
         * 接收端按 streamId 累积会出现重复文本（最终文本以 finish 为准）。
         *
         * 工具轮：`getTools` 返回工具时，本轮文本先缓冲；拿到 tool_calls 就执行并把
         * 结果回灌，最多 MAX_TOOL_ROUNDS 轮；只有「不调用工具」的那轮文本才上行。
         */
        const once = async (aggressive?: 1 | 2) => {
          local = "";
          usageTotal = 0;
          usageSeen = false;
          usageInput = 0;
          usageOutput = 0;
          usageRounds = 0;
          usageSplitRounds = 0;
          usageCacheRead = 0;
          usageCacheWrite = 0;
          usageCacheReadRounds = 0;
          usageCacheWriteRounds = 0;
          cacheBreakInfo = undefined;
          /**
           * 溢出重试会重新进 `once()`：这几项是「本次尝试」的归因/证据/重复计数，
           * 必须在每次尝试开头归零。以前它们声明在 once() 外面，废尝试里的工具错误、
           * 执行过的命令与「同名同参第 N 次」会漏进最终成功的那次——模型被误告「你在重复」，
           * 收口证据里出现废尝试的 shell 命令，失败归因也算上了已被丢弃的尝试。
           * （turnWrites / turnJobs / budgetHit 是「本回合」状态：废尝试真的写过盘、起过作业，
           * 仍要留给「撤回本轮改动」与作业跟踪，故不在这里清。）
           */
          toolFailureCount = 0;
          deniedCount = 0;
          maxRoundsHit = false;
          consecutiveAllFailRounds = 0;
          evidencePairs.length = 0;
          repeatedCalls.clear();
          failingCallCounts.clear();
          /**
           * 工具目录构建失败不能带走整轮对话。
           *
           * `getTools` 走的是能力注册表：任一提供者的 `build()` 抛错（插件清单坏了、
           * MCP 目录读失败、合并冲突）都会把异常抛到这里。以前它一路冒到外层 catch，
           * 用户看到的是一条「生成出错」——明明是工具没装上，回答本身完全能完成。
           * 现在降级为「本轮没有工具」，并明确告诉用户原因。
           */
          let bridge: ReturnType<NonNullable<typeof deps.getTools>> = null;
          let toolsError: string | null = null;
          try {
            bridge = deps.getTools?.(m.agentId) ?? null;
          } catch (error) {
            toolsError = error instanceof Error ? error.message : String(error);
          }
          // 两个条件缺一不可：能力表认定该模型支持函数调用，且真的有工具可给。
          // 不支持时给了也没用，反而让模型胡言「我去查一下」——所以在这里就丢掉（判定与丢弃同源）。
          // 形状差异不必在这里管：d.93 起只有 OpenAI 兼容协议（协议翻译在 magpie 网关侧）。
          const useTools =
            !!bridge &&
            bridge.tools.length > 0 &&
            supportsKind(profile, "tools") &&
            !aborted;
          /**
           * 工具被静默摘掉是误导：用户看到模型说「我查一下」却什么都没发生，只会以为工具坏了。
           * 只在「确实有工具、但模型不支持」时说一句（每次 run 一次），其余缺失原因
           * （没配 MCP / 没有内置工具）由界面上的能力提示负责，不在这里重复。
           */
          if (!useTools && !gateNoticed && !aborted) {
            if (toolsError) {
              gateNoticed = true;
              emitDelta(
                `（本轮工具目录加载失败：${toolsError}。这次只能凭对话回答；可以检查 MCP/插件配置后重试。）`,
                aggressive,
              );
            } else if (bridge && bridge.tools.length > 0) {
              gateNoticed = true;
              emitDelta(
                `（当前模型（${profile.model}）不支持工具调用，本轮只能纯对话；换一个支持函数调用的模型再试。）`,
                aggressive,
              );
            }
          }
          /**
           * 工具目录超过阈值时改「按需发现」（对应 Codex 的 tool_search）。
           *
           * 为什么不是把全部工具塞进去：每个 function schema 都带完整 JSON Schema，
           * 五六个 MCP 服务叠加后，光工具定义就吃掉可观的输入 token；而且模型在几十个
           * 名字里挑，选错的概率明显上升。超过阈值后只暴露前 `MAX_VISIBLE_TOOLS` 个，
           * 其余靠一次检索加入——多花一轮，换回稳定的选择质量与更小的提示词。
           */
          const allSpecs = useTools ? discoverTools(bridge!.tools) : [];
          const useDiscovery = useTools && allSpecs.length > TOOL_SEARCH_THRESHOLD;
          /**
           * 发现模式下首批可见的工具：**先按本轮用户原话检索一次，再按目录顺序补齐**。
           *
           * 以前固定取目录前 `MAX_VISIBLE_TOOLS` 个——目录顺序就是提供者注册顺序（MCP 在前），
           * 所以本地知识库/白板这类工具常年排在第 21 位之后，模型必须先「猜到要检索」才摸得到：
           * 用户说「查一下我的笔记」，它第一轮只能看见一堆截图/点击工具。
           * 现在一半名额给相关度命中（同一句输入结果确定），其余按目录序补齐。
           */
          const relevantSpecs = useDiscovery
            ? searchTools(allSpecs, userText, { limit: Math.max(1, Math.floor(MAX_VISIBLE_TOOLS / 2)) })
            : [];
          const rankedNames: string[] = [];
          for (const tool of [...relevantSpecs, ...allSpecs]) {
            if (!rankedNames.includes(tool.name)) rankedNames.push(tool.name);
          }
          /**
           * 核心工具常驻（d.191 → d.206 声明式）：相关度排序对 MCP 友好，但会把本地能力挤下去。
           *
           * 用户这句话里没提「文件」「命令」时，`file_write` / `run_command` 可能在
           * 第一轮就不可见——长任务走到一半要写要跑时，模型只能先猜着调 `tool_search`，
           * 或者直接说做不到。所以先给常驻工具占名额，剩下的名额再按相关度与目录序补齐。
           *
           * 哪些算常驻：以桥的 `meta(name).core` 声明为准（d.206），旧名字清单只做兜底——
           * 清单会静默过期（`workflow_run` 就漏过一次），声明写在工具定义旁边不会。
           */
          const coreNames = coreToolNames(rankedNames, (name) => bridge?.meta?.(name));
          const coreSet = new Set(coreNames);
          const pinnedOrder = useDiscovery
            ? [...coreNames, ...rankedNames.filter((name) => !coreSet.has(name))]
            : rankedNames;
          /** 当前可调用（模型看得见）的工具名。检索命中会往里加，下一轮即生效。 */
          const pinnedNames = useDiscovery ? pinnedOrder.slice(0, MAX_VISIBLE_TOOLS) : rankedNames;
          const visible = new Set<string>(pinnedNames);
          /**
           * 检索「解锁」的工具，按揭晓顺序排队。
           *
           * 以前 `visible.add()` 无上限：每轮 tool_search 都能再塞 8 个进请求，
           * 12 轮下来请求里可能挂着 100+ 份 schema——正好毁掉「按需发现」本身想省的那点预算，
           * 还可能顶到供应商的 tools 数量上限。这里给总数封顶：
           * 初始可见的（按用户这句话排过序）尽量保留，超出的从**最早揭晓**的开始挤掉
           * （它们已经不在眼前，模型很难凭空再调；真要再用会重新检索到）。
           */
          const revealed: string[] = [];
          const revealTools = (names: string[]) => {
            for (const name of names) {
              if (visible.has(name)) continue;
              visible.add(name);
              revealed.push(name);
            }
            while (pinnedNames.length + revealed.length > MAX_VISIBLE_TOOLS + TOOL_SEARCH_LIMIT && revealed.length > 0) {
              // 常驻工具不会被「解锁名额」挤掉（d.191）：它们本来就在 `pinnedNames` 里，
              // 这里只是保护同名的重复揭示路径不再把它移出可见集合。
              const victimAt = revealed.findIndex((name) => !coreSet.has(name));
              if (victimAt < 0) break;
              const victim = revealed.splice(victimAt, 1)[0];
              if (victim) visible.delete(victim);
            }
          };
          const toolSearchId = useDiscovery ? TOOL_SEARCH_NAME : "";
          /**
           * 一次运行（= 一个回合）内 tools 数组冻结（docs/ARCHITECTURE.md §3.2 G4）。
           *
           * 以前 `toolsForRequest()` 每次请求都按当时的 `visible` 现算：`tool_search`
           * 一命中就往里塞 8 个 schema，下一轮又塞 8 个——toolsHash 逐轮变化，
           * `promptCache/breakDetection.ts` 每轮都报 tools 断裂，KV Cache 前缀命中率归零。
           * 现在首轮就把「tool_search + 当前可见工具」算一次并复用整条工具循环：
           * - `revealTools` 仍更新 `visible`，但只影响工具结果的**说明文案**与下一回合的排序；
           * - 按需发现的用法（工具名 + 说明 + 何时可用）写进工具返回正文，由模型读正文决定；
           * - system 段由 `cacheSafeContext` 冻结，tools 段由本处冻结 → 多轮零漂移。
           */
          const frozenToolsForTurn: unknown[] = !useTools
            ? []
            : useDiscovery
              ? [TOOL_SEARCH_SPEC, ...allSpecs.filter((t) => visible.has(t.name)).map((t) => t.spec)]
              : [...bridge!.tools];
          const toolsForRequest = (): unknown[] => frozenToolsForTurn;
          let extra: ChatMessage[] = [];
          let reasoning = "";
          /** 本次尝试里已回灌的工具结果总量（token，只用于观测，不再触发收口）。 */
          let toolTokens = 0;
          /** 本轮尝试里工具实际返回过的来源（被拒/失败的不算）。 */
          sources = [];
          /**
           * d.350：不再在答案末尾拼「来源（来自本机知识库）：」脚注。
           * 用户明确要求去掉这段；来源信息仍随工具结果交给模型，由模型自己决定
           * 要不要在正文里提（与 DSH 的回复形态一致）。
           */
          for (let round = 0; ; round++) {
            // 主对话进度（d.214）：先让界面知道「进到第几轮了」，工具执行时再补一条。
            // 放在预算收口之前——用户看到「第 N 轮」总比看到界面静止强。
            deps.onProgress?.({ round: round + 1, phase: "round" });
            // d.350：不再按「工具结果累计 token」中途收口。
            // 用户实测这种「预算上限」收口会让一轮对话停在半路，看起来像异常中断；
            // 工具能调多少轮、结果有多长，交给模型自己判断，编排层不再设闸门。
            // 工具轮的文本先攒着（可能是「我这就去查」这类中间话术，等工具结果回来再决定是否上行）。
            // 但要**按片攒**而不是拼成一个字符串——最终答案逐片发出才能保住打字机效果。
            // 拼成整段会让用户看到「文字突然整块蹦出来」，与无工具路径的表现不一致。
            const roundChunks: string[] = [];
            let roundText = "";
            /**
             * 运行中插话（d.199）：用户在它干活时补的话，这一步就要进上下文。
             *
             * 追加在 `extra` 末尾 = 排在上一轮工具结果之后，模型看到的是
             * 「工具结果 → 用户新指示」，而不是被插入到某一对 tool_call/tool 中间
             * （那样供应商会直接 400）。
             *
             * 只在工具轮注入：无工具的流第一轮就是答案，没有「下一步」可言；
             * 那一轮没被看到的话由触发端在收口后另起一轮处理。
             *
             * `round > 0` 才算工具轮：第一轮之前 `extra` 里还没有任何工具结果，
             * 此时插进去会排在「它自己下一句工具调用」前面——模型看到的是
             * 「用户又说了一句 → 我再调工具」，而不是「拿到结果 → 用户让我改」。
             */
            const steerTexts = round > 0 ? (deps.drainSteer?.() ?? []) : [];
            for (const text of steerTexts) {
              const trimmed = String(text ?? "").trim();
              if (trimmed) extra.push({ role: "user", content: trimmed });
            }
            let calls: ToolCall[] = [];
            /** 本轮是否被输出长度上限截断（finish_reason=length）：要明确告诉用户，别让它像「模型变傻了」。 */
            let truncated = false;
            /** 服务端内容策略拦下（finish_reason=content_filter / refusal）：通常正文是空的，必须说明。 */
            let refused = false;
            const requestMessages = await messagesFor(aggressive, extra);
            /** 提示缓存断裂检测：system/tools 指纹与上一段同会话请求比对（旁路，失败不影响生成）。 */
            try {
              const systemTexts = requestMessages
                .filter((msg) => msg.role === "system")
                .map((msg) => msg.content);
              const current = fingerprintOf(systemTexts, toolsForRequest());
              const info = observeFingerprint(conversationId, current);
              if (info.detected && !cacheBreakInfo) cacheBreakInfo = info;
            } catch {
              /* 指纹检测是旁路观测，绝不能反噬生成 */
            }
            /**
             * 工具参数增量（仅喂 UI 预览）：键是 tool_calls 数组下标。
             * 这里只累计自己的副本，**绝不写回 `calls`**——最终参数仍由上游给的完整 JSON 决定。
             */
            const streamedToolArgs = new Map<number, { name: string; args: string }>();
            /** 一次上游请求（重试时重复调用它，参数与消息逐字相同）。 */
            const askUpstream = () => {
              // `onToolCallDelta` 是可选扩展：当前 llmClient 不带这个钩子，
              // 支持它的适配层可直接把未闭合的参数片段喂进来；不影响原有任何回调。
              const streamOpts: Parameters<typeof streamChat>[2] & {
                onToolCallDelta?: (delta: StreamingToolArgDelta) => void;
              } = {
              signal: controller.signal,
              ...(useTools ? { tools: toolsForRequest() } : {}),
              onToolCallDelta: (delta) => {
                if (!diffTracker || typeof delta?.arguments !== "string") return;
                const key = delta.index ?? 0;
                const prev = streamedToolArgs.get(key) ?? { name: "", args: "" };
                const next = {
                  name: delta.name || prev.name,
                  // 与 llmClient 的 joinArgs 同规则，避免累积前缀被重复拼接。
                  args: joinStreamingArgs(prev.args, delta.arguments),
                };
                streamedToolArgs.set(key, next);
                if (!isFileEditTool(next.name)) return;
                diffTracker.record(streamId, patchPreviewOf(next.name, next.args));
                emitTurnDiff();
              },
              onToolCalls: (c) => {
                calls = c;
                if (!diffTracker) return;
                // 没实现增量钩子的适配层（含当前 llmClient）：拿到完整参数时补一次预览。
                for (const call of c) {
                  if (isFileEditTool(call.function.name)) {
                    diffTracker.record(streamId, patchPreviewOf(call.function.name, call.function.arguments));
                  }
                }
                emitTurnDiff();
              },
              onFinish: (reason) => {
                if (reason === "length") truncated = true;
                if (reason === "content_filter" || reason === "refusal") refused = true;
              },
              onAttempt: (a) => {
                attempts.push(a);
                deps.onAttempt?.(streamId, a);
              },
              onAutoFailover: (info) => {
                // G1 换号留痕：只上报，不参与编排决策（换不换由路由层定）。
                deps.onAutoFailover?.(info);
              },
              onReasoning: (t) => {
                reasoning += t;
                deps.onReasoning?.(streamId, reasoning);
              },
              onUsage: (u) => {
                // 优先总用量；没有就 input+output；两者都缺 = 这个包没上报（不按 0 计）。
                const t =
                  u.totalTokens ??
                  (u.inputTokens !== undefined || u.outputTokens !== undefined
                    ? (u.inputTokens ?? 0) + (u.outputTokens ?? 0)
                    : undefined);
                if (t === undefined) return;
                usageSeen = true;
                usageTotal += t;
                usageRounds++;
                // 只收「两侧都报了」的轮：缺一侧的轮次宁可不进拆分，
                // 也别让估算费用少算一整轮（少算比「按上界估」更骗人）。
                if (u.inputTokens !== undefined && u.outputTokens !== undefined) {
                  usageSplitRounds++;
                  usageInput += u.inputTokens;
                  usageOutput += u.outputTokens;
                }
                // 缓存口径按「报了的轮」累加：没报的轮不能按 0 算，否则命中率会假性偏低。
                if (u.cacheReadTokens !== undefined) {
                  usageCacheReadRounds++;
                  usageCacheRead += u.cacheReadTokens;
                }
                if (u.cacheWriteTokens !== undefined) {
                  usageCacheWriteRounds++;
                  usageCacheWrite += u.cacheWriteTokens;
                }
                // 上下文估算校准（d.215）：真实提示 token 与同一批消息的估算值比一比。
                // 只在供应商报了 inputTokens 时采样（缺一侧说明这个包压根没给提示用量），
                // 只走回调不写存储：平滑与夹逼都在 calibration.ts，异常一律吞掉——
                // 采样失败绝不能影响一次已经生成好的回答。
                if (u.inputTokens !== undefined) {
                  try {
                    deps.onContextSample?.({
                      model: profile.model,
                      estimated: estimateRowsTokens(requestMessages),
                      actual: u.inputTokens,
                    });
                  } catch {
                    /* 采样是旁路副作用，失败不影响收口 */
                  }
                }
              },
              onDelta: (d) => {
                if (!useTools) {
                  emitDelta(d, aggressive);
                  return;
                }
                /**
                 * 工具轮也边到边显示（d.362）。
                 *
                 * 原先这里只攒不发、轮末若有工具调用就整段丢掉：用户看到的是一段空屏，
                 * 只有工具行在动，像卡住了。DSH 的语义是正文块与工具块交错、都留在记录里
                 * （`AssistantMarkdown` 按 block 渲染，text 块不会被工具调用挤掉）。
                 *
                 * 现在照同样口径：立刻上行 + 写进本轮累积，于是「我先看一下 app.ts」这类
                 * 过渡话术既看得见、也留在最终回答里，不再是只存在于日志里的旁白。
                 * 失败/中断时 `acc` 里已经有它，兜底逻辑不必再从 `buffered` 里捞。
                 */
                roundChunks.push(d);
                roundText += d;
                buffered += d; // 兜底用：极端情况下（上行前抛错）这些字还能补进 partial
                emitDelta(d, aggressive);
              },
              };
              return deps.streamChat(profile, requestMessages, streamOpts);
            };

            /**
             * 上游瞬时错误自动重试（d.203.4.108）。
             *
             * 供应商那边偶发 429 / 5xx / 连接被掐断时，一次就把整轮判死太重：
             * 长任务里前面几十轮的活都停在这里，用户还得自己再点一次「继续」。
             * 这里按 `upstreamRetry` 的判据退避重试，**但只在「这一轮什么都没发生」时**——
             * 已经吐过字或已经拿到工具调用再重试，会造成重复文本、重复调用，
             * 那比一次失败更糟（用户看到的是一段话说了两遍）。
             */
            /**
             * G1：自托管重试的 `streamChat`（`streamChatRouted` / modelAutoPilot）内部
             * 已有候选链 + 瞬时退避状态机（硬顶 `MAX_ASKS = 6`）。这里必须只问一次，
             * 否则外层 3 次 × 内层 6 次会把一次 429 放大成 18 次请求。
             * 裸单连接 / 测试桩没有标记 → 保留原来的外层兜底重试。
             */
            const outerRetries = isSelfManagedStreamChat(deps.streamChat) ? 0 : MAX_UPSTREAM_RETRIES;
            let upstreamFailure: unknown = null;
            for (let attempt = 0; ; attempt += 1) {
              upstreamFailure = null;
              /**
               * 降级提示（工具目录坏、上下文组装失败、附件被丢）在 askUpstream 之前
               * 就通过 emitDelta 写进了 acc/local——那是给用户看的说明，不是模型输出。
               * 若拿绝对空串判「这轮没产出」，这类提示会把瞬时错误（429/503）的重试
               * 机会直接关掉，恰恰在最该恢复的降级场景里失效。改成以「本次请求前」
               * 的状态为基线：只有请求过程中真的多出正文/工具/思考才算 touched。
               */
              const preAsk = {
                acc,
                local,
                chunks: roundChunks.length,
                calls: calls.length,
                reasoning,
              };
              try {
                await askUpstream();
                break;
              } catch (error) {
                upstreamFailure = error;
                if (attempt >= outerRetries) break;
                if (aborted || controller.signal.aborted) break;
                if (!isRetryableUpstreamError(error)) break;
                /** 这一轮模型一个字都还没产出（降级提示不算）：可以安全重试。 */
                const untouched =
                  acc === preAsk.acc &&
                  local === preAsk.local &&
                  roundChunks.length === preAsk.chunks &&
                  calls.length === preAsk.calls &&
                  reasoning === preAsk.reasoning;
                if (!untouched) break;
                const delayMs = retryDelayMs(error, attempt);
                deps.onUpstreamRetry?.({
                  attempt: attempt + 1,
                  max: outerRetries,
                  delayMs,
                  reason: describeUpstreamError(error),
                });
                console.warn(
                  `上游瞬时错误：${describeUpstreamError(error)}，${delayMs}ms 后自动重试（第 ${attempt + 1}/${outerRetries} 次）`,
                  error instanceof Error ? error.message : String(error),
                );
                try {
                  await sleepAbortable(delayMs, controller.signal);
                } catch {
                  break;
                }
              }
            }
            if (upstreamFailure) throw upstreamFailure;

            // 内容策略拦下时（无工具路径没有下面那段「工具轮收口」的提示）：
            // 不说一句的话，用户只会看到一个空白气泡。
            if (refused && !useTools) {
              emitDelta(
                "\n\n（这一轮被服务端的内容策略拦下了，没有生成正文。可以换个说法，或把要求拆小一点再试。）",
                aggressive,
              );
            }
            if (!useTools) return;
            // 没有工具调用 = 这一轮就是答案，逐片补发文本后结束。
            // 逐片而非整段：保住打字机效果，与无工具路径表现一致。
            if (calls.length === 0) {
              // 被输出上限截断时，用户看到的是一句话说到一半就停了：必须说明原因，
              // 否则他会以为模型坏了（这跟「工具参数不完整被丢弃」是同一件事的两面）。
              if (truncated) {
                emitDelta("\n\n（回复被输出长度上限截断，回复「继续」可以接着写。）", aggressive);
              }
              // 内容策略拦下时正文通常是空的：不说一句的话，用户只会看到一个空白气泡。
              if (refused) {
                emitDelta(
                  "\n\n（这一轮被服务端的内容策略拦下了，没有生成正文。可以换个说法，或把要求拆小一点再试。）",
                  aggressive,
                );
              }
              // d.362：正文已经在 onDelta 里逐片上行过，这里不再补发（否则每片都会出现两遍）。
              return;
            }
            if (truncated) {
              // 还有工具调用但整轮被截断：参数完整的那些会照常执行，这里只提示「没说完」。
              emitDelta("\n\n（本轮输出触到长度上限，可能有工具调用没来得及说完，已丢弃。）", aggressive);
            }
            // 调用前先播一条 start（UI 立刻能看到「正在调用 X」）
            for (const call of calls) {
              // 同一件事也报给进度钩子（d.214）：界面上那句「第 N 轮 · 正在执行 X」就来自这里。
              // 与 onToolTrace 分开是因为两者用途不同——轨迹要全量留痕，进度只要一个「当前」。
              deps.onProgress?.({ round: round + 1, phase: "tool", tool: call.function.name });
              deps.onToolTrace?.(streamId, {
                phase: "start",
                id: call.id,
                name: call.function.name,
                args: call.function.arguments,
              });
              emitTurnItem(
                turnItems.toolCall({
                  id: call.id,
                  name: call.function.name,
                  arguments: call.function.arguments,
                }),
              );
              record({
                type: "tool_call",
                streamId,
                id: call.id,
                name: call.function.name,
                args: call.function.arguments,
              });
            }
            /**
             * 内部检索调用（`tool_search`）：不发 MCP、不问用户、不产生副作用。
             * 它只做一件事——把命中工具的说明写进工具结果正文（G4：本回合 tools 清单冻结，不再改数组）。
             */
            const searchIndexes = new Set<number>();
            if (useDiscovery) {
              calls.forEach((call, i) => {
                if (call.function.name === toolSearchId) searchIndexes.add(i);
              });
            }
            const runToolSearch = (call: ToolCall) => {
              let query = "";
              try {
                const parsed = JSON.parse(call.function.arguments || "{}") as { query?: unknown };
                if (typeof parsed.query === "string") query = parsed.query;
              } catch {
                /* 参数坏了按空查询处理：返回可解释的空结果，而不是让整轮失败 */
              }
              const matches = searchTools(allSpecs, query, {
                exclude: visible,
                limit: TOOL_SEARCH_LIMIT,
              });
              for (const match of matches) {
                // 走 revealTools：总可见数有上限，见上面的注释
                revealTools([match.name]);
              }
              const text = matches.length
                ? `已加入可调用工具（本回合 tools 清单已冻结以保证提示缓存命中；用法写在下面，按名称调用即可）：\n${matches
                    .map(
                      (t) => {
                        // 按码点截断（d.412 回归）：工具描述会随结果回给模型，不能在 emoji 中间劈出落单代理。
                        const desc = Array.from(t.description.replace(/\s+/g, " "));
                        const shown = desc.length > 80 ? desc.slice(0, 80).join("") : desc.join("");
                        return `- ${t.name}${t.description ? `：${shown}` : ""}`;
                      },
                    )
                    .join("\n")}`
                : `没有找到与「${query}」匹配的工具。换更通用的关键词（例如服务名）再试一次。`;
              return { text, ok: matches.length > 0 };
            };

            /**
             * HITL 闸门：**只问真正会执行的外部工具**。
             *
             * 检索是只读的内部动作，问「是否允许检索工具列表」只会制造确认疲劳——
             * 而确认疲劳正是安全边界失效的开始（用户开始无脑点允许）。
             * 裁决数组按**原始下标**回填，保证与 calls 等长同序。
             */
            let outcomes: (GateOutcome | undefined)[] | null = null;
            if (calls.length > searchIndexes.size) {
              const targets = calls
                .map((call, index) => ({ call, index }))
                // 重试时已执行过的调用不再打扰用户：结果直接复用（见 executed）。
                .filter(({ call, index }) => !searchIndexes.has(index) && !executed.has(call.id));
              // 等用户点「允许」可能远超 60 秒：期间定期心跳，避免界面先判「无响应」。
              const decided = await withHeartbeat(
                deps,
                streamId,
                confirmToolCalls(
                  deps,
                  targets.map((t) => t.call),
                  { agentId: m.agentId, agentName: m.name, streamId, conversationId },
                ),
              );
              if (decided) {
                const aligned: (GateOutcome | undefined)[] = new Array(calls.length);
                targets.forEach((target, k) => {
                  aligned[target.index] = decided[k];
                });
                outcomes = aligned;
              }
            }
            /**
             * 工具执行调度（G3）：只读并行，写/危险操作**串行且保序**。
             *
             * 曾经一律 `Promise.all`：同一轮里两个写同一个 key 的调用，最终值取决于谁先返回；
             * 审批小心翼翼、执行却随机，这条不一致比「快几百毫秒」严重得多。
             * 风险元数据直接复用 HITL 用的那份 `bridge.meta`，不另起一套判定——
             * 缺省按 `write` 处理，与闸门的默认口径同源（认不出来就当会改状态）。
             */
            const riskOf = (name: string) => bridge?.meta?.(name)?.risk ?? "write";
            const settled: (
              | {
                  text: string;
                  ok: boolean;
                  sources?: ToolSource[];
                  images?: ToolImage[];
                  writes?: string[];
                  jobs?: string[];
                  /** 失败契约（d.221 起透传给界面做归因，见 onToolTrace.errorCode）。 */
                  error?: ToolFailure;
                }
              | undefined
            )[] =
              new Array(calls.length);
            /**
             * 每次工具调用的耗时（v3 / P0-T1）：`callId → ms`。
             *
             * 为什么记在编排层而不是工具桥里：耗时的观察点在这里——
             * 用户点「允许」的等待、排队串行写盘的等待都算这一轮，
             * 只有这一层看得到全貌（桥里只能看到「执行」那一小段）。
             */
            const toolMs = new Map<string, number>();
            /**
             * 被工作区 hooks 拒绝的调用（下标 → 原因）。
             *
             * 单独记一份而不是塞回 `outcomes`：`outcomes` 描述的是**人的裁决**
             * （用户拒绝/规则/闸门异常），hooks 是仓库自带的确定性检查，两者来源不同，
             * 轨迹与统计要能分开说（`denyCause: "hook"`）。
             */
            const hookDenials = new Map<number, string | undefined>();
            const runOne = async (call: ToolCall, i: number) => {
              /** 计时起点：包含 HITL 等待（见 `toolMs` 的落地口径）。 */
              const startedAt = Date.now();
              /** 被闸门拒掉的调用**不执行**：不记耗时的字段（没有「执行」这回事）。 */
              const gated = outcomes?.[i];
              if (searchIndexes.has(i)) {
                const found = await runToolSearch(call);
                toolMs.set(call.id, Math.max(0, Date.now() - startedAt));
                return found;
              }
              // 溢出重试会从 round 0 重跑：同一个 call.id 只执行一次，结果原样复用。
              const cached = executed.get(call.id);
              if (cached) return cached;
              const job = (async (): Promise<{
                text: string;
                ok: boolean;
                sources?: ToolSource[];
                images?: ToolImage[];
                writes?: string[];
              }> => {
                const outcome = outcomes?.[i];
                if (outcome?.kind === "deny") {
                  // 被拒：回一段明确声明「未修改」的文案，让模型知道这次没落地。
                  // ok=false 也会让轨迹显示成失败态，UI 另行标「已拒绝」。
                  //
                  // 文案按原因分流：闸门异常 / 命中记住的规则 / 用户当场拒绝，
                  // 三者对模型的含义不同，尤其异常不能被说成「用户拒绝了」。
                  const text =
                    outcome.cause === "gate"
                      ? notExecutedText(outcome.call, outcome.reason)
                      : outcome.cause === "rule"
                        ? ruleDeniedText(outcome.call, outcome.reason)
                        : deniedText(outcome.call, outcome.reason);
                  return { text, ok: false };
                }
                /**
                 * 工作区 hooks（PreToolUse）：在人工闸门放行之后、真正执行之前。
                 *
                 * 为什么放在闸门之后：先问「做不做」（人），再问「这样做行不行」（仓库规矩）。
                 * 反过来会在用户根本还没同意时就跑用户的脚本，既浪费也可能有副作用。
                 *
                 * 钩子自己抛错按拒绝处理：hooks 的目的是兜住「模型不自觉」，
                 * 它坏掉时如果放行，等于所有硬规矩在最该生效的时刻消失。
                 */
                if (deps.preToolUse) {
                  let hook: { decision: "allow" | "deny"; reason?: string };
                  try {
                    hook = await deps.preToolUse(
                      { name: call.function.name, arguments: call.function.arguments },
                      { agentId: m.agentId, streamId },
                    );
                  } catch (err) {
                    hook = {
                      decision: "deny",
                      reason: `hooks 执行器异常：${(err as Error)?.message ?? String(err)}`,
                    };
                  }
                  if (hook.decision !== "allow") {
                    hookDenials.set(i, hook.reason);
                    return {
                      text: hookDeniedText({
                        toolName: call.function.name,
                        reason: hook.reason,
                      }),
                      ok: false,
                    };
                  }
                }
                return withToolTimeout(
                  (signal) =>
                    bridge!.execute(
                      { name: call.function.name, arguments: call.function.arguments },
                      // 中断信号透传：用户点中断后，在途的 HTTP 请求立刻收手；
                      // d.206 起信号也含「这次调用自己超时」——支持取消的工具（命令、MCP）
                      // 会真的停下，而不是留一个没人等的子进程继续跑。
                      { signal },
                    ),
                  call.function.name,
                  controller.signal,
                  deps.toolTimeoutMs ?? TOOL_CALL_TIMEOUT_MS,
                );
              })();
              const callKey = `${call.function.name}\u0000${call.function.arguments}`;
              const repeat = repeatedCalls.get(callKey) ?? 0;
              repeatedCalls.set(callKey, repeat + 1);
              const tracked = job.then(async (result) => {
                // 只在真正执行过时记耗时（被拒/复用缓存的调用没有「执行」这一段）。
                // hooks 拒绝同样没有执行，不能记成一次耗时调用。
                if (gated?.kind !== "deny" && !hookDenials.has(i)) {
                  toolMs.set(call.id, Math.max(0, Date.now() - startedAt));
                }
                /**
                 * 执行后检查（d.345）：工具已经真的跑完了才跑，输出只作为说明附加。
                 *
                 * 适用范围与执行前一致：被闸门/hooks 拒掉的调用不跑（没执行就没有"执行后"）。
                 * 检查自己抛错时按"没有说明"处理——绝不能因为一条格式化脚本配错，
                 * 就把一次成功的写入改成失败回报给模型。
                 */
                let finalResult = result;
                if (deps.postToolUse && gated?.kind !== "deny" && !hookDenials.has(i)) {
                  try {
                    const notes = await deps.postToolUse(
                      { name: call.function.name, arguments: call.function.arguments },
                      { ok: result.ok === true, text: result.text ?? "" },
                      { agentId: m.agentId, streamId },
                    );
                    if (notes.length > 0) {
                      finalResult = { ...result, text: `${result.text ?? ""}${postHookNoteText(notes)}` };
                    }
                  } catch {
                    // 执行后检查的失败不影响工具结果。
                  }
                }
                if (repeat === 0) return finalResult;
                return {
                  ...finalResult,
                  text: `（提醒：这次调用的参数与本轮第 ${repeat} 次完全相同。如果需要看到最新状态，请先说明你在等什么变化；如果只是重复确认，可以直接用上面的结果。）\n${finalResult.text}`,
                };
              });
              executed.set(call.id, tracked);
              return tracked;
            };
            /**
             * 同一轮里「同名 + 同参数」的重复调用（attempt 作用域，溢出重试重新计数）。
             *
             * 不是简单的去重：截图/读文件这类工具，同样的参数再调一次可能是**故意的**
             * （点完按钮再看一眼）。但模型也常常原地打转——同一个检索连发 5 次，直到
             * 轮数上限为止。这里只做提醒（结果仍真的执行），让模型自己判断要不要换路。
             */
            let writeChain: Promise<void> = Promise.resolve();
            // 只读/检索走有上限的并行（P4/T19），写工具仍按调用顺序串行。
            const runRead = createLimiter(MAX_PARALLEL_READS);
            // 工具执行可能很久（MCP/命令/浏览器），长等待期间发心跳，别让界面把「在跑」看成「卡死」。
            await withHeartbeat(
              deps,
              streamId,
              Promise.all(
                calls.map((call, i) => {
                  const job = async () => {
                    settled[i] = await runOne(call, i);
                  };
                  // 检索是纯内存操作，与只读工具一样并行，不占用写队列
                  if (searchIndexes.has(i) || riskOf(call.function.name) === "read") {
                    return runRead(job);
                  }
                  const chained = writeChain.then(job, job);
                  // 链上任何一环失败都不能断链：失败已落在 settled 里，后续照常排队。
                  writeChain = chained.then(
                    () => undefined,
                    () => undefined,
                  );
                  return chained;
                }),
              ),
            );
            /**
             * 兜底文案（MCP 审计 D8）：job 抛异常时 settled[i] 还是空的，
             * 以前会回给模型一条 `content: ""` 的空工具消息——模型不知道该重试还是换路，
             * 轨迹里也只显示一个没有原因的红叉。失败必须带原因。
             */
            const results = settled.map(
              (r) => r ?? { text: "工具调用失败：执行层未返回结果（内部异常，可换一种方式重试）", ok: false },
            );
            // 失败归因计数（P3/T16）：被拒（人/闸门挡住）与工具报错（工具坏了/参数错）
            // 分开数——两者修法完全不同，混在一起会让报表没法指导动作。
            // REQ-008：本轮是否「所有真实执行的调用都失败」（被闸门/hooks 拒绝的不算——
            // 那是用户主动挡的，不是工具在转圈）。只要有一个成功调用就打断连续失败。
            let roundHadExecutedCall = false;
            let roundAllFailed = true;
            calls.forEach((_call, i) => {
              // hooks 拒绝也是「被拒」，不是「工具失败」——修法完全不同。
              const denied = outcomes?.[i]?.kind === "deny" || hookDenials.has(i);
              if (denied) deniedCount += 1;
              else if (!results[i]?.ok) {
                toolFailureCount += 1;
                // REQ-008：只在「真正执行过」的失败调用上累计打转计数（被拒的不算）。
                roundHadExecutedCall = true;
                const callKey = `${calls[i].function.name}\u0000${calls[i].function.arguments}`;
                failingCallCounts.set(callKey, (failingCallCounts.get(callKey) ?? 0) + 1);
              } else {
                roundHadExecutedCall = true;
                roundAllFailed = false;
              }
              const result = results[i];
              if (result) {
                evidencePairs.push({
                  call: { name: calls[i].function.name, arguments: calls[i].function.arguments },
                  text: result.text,
                  ok: result.ok,
                });
              }
            });
            /**
             * REQ-008：连续失败保险丝。
             * - 连续 K 轮「所有执行过的调用都失败」→ 软暂停；
             * - 或同一个失败的调用（同名同参）累计到 K 次 → 判定为原地打转，软暂停。
             * 两者都置 maxRoundsHit，让界面给出「继续」入口——不是把循环放开，而是交回用户决策。
             * 只有「本轮确实执行过调用」才计连续失败轮：纯拒绝轮不该推进这个计数。
             */
            if (roundHadExecutedCall && roundAllFailed) consecutiveAllFailRounds += 1;
            else if (roundHadExecutedCall) consecutiveAllFailRounds = 0;
            const spinning = [...failingCallCounts.values()].some((n) => n >= effectiveErrorFuse);
            const fuseTripped =
              consecutiveAllFailRounds >= effectiveErrorFuse || spinning;
            // 按调用顺序收集来源（不按 Promise 完成顺序），脚注顺序才可复现。
            // 被拒/失败的结果不算「引用过」——它们根本没读到内容。
            for (const result of results) {
              if (result.ok && result.sources?.length) sources.push(...result.sources);
              // 落盘路径同样只认「成功」的结果：失败/被拒的条目没有真的写过文件。
              if (result.ok && result.writes?.length) {
                for (const path of result.writes) turnWrites.add(path);
              }
              // 后台作业：收口后仍在跑的要让界面知道（d.182）。
              if (result.ok && result.jobs?.length) {
                for (const jobId of result.jobs) turnJobs.add(jobId);
              }
            }
            // 拿到结果后补 end（成功/失败 + 文本）
            calls.forEach((call, i) => {
              // P1：工具执行完毕强制上报最终快照（绕过节流），UI 收敛到完整数字。
              if (isFileEditTool(call.function.name)) {
                diffTracker?.record(streamId, patchPreviewOf(call.function.name, call.function.arguments));
                emitTurnDiff(true);
              }
              const result = results[i] ?? { text: "", ok: false };
              const gate = outcomes?.[i];
              const hookDenied = hookDenials.has(i);
              const denied = gate?.kind === "deny" || hookDenied;
              emitTurnItem(
                turnItems.toolResult(
                  { id: call.id, name: call.function.name, arguments: call.function.arguments },
                  { ok: result.ok, text: result.text, denied },
                ),
              );
              deps.onToolTrace?.(streamId, {
                phase: "end",
                id: call.id,
                name: call.function.name,
                args: call.function.arguments,
                ok: result.ok,
                result: result.text,
                ...(denied ? { denied: true } : {}),
                // 失败归因用结构化错误码（d.221）：文本里不一定有 `（code）` 那段
                ...(result.error ? { errorCode: result.error.error_code } : {}),
                // 只有真正执行且成功的结果才算「引用过」——被拒/失败没读到内容。
                ...(result.ok && result.sources?.length ? { sources: result.sources } : {}),
                // hooks 拒绝的 cause 不在闸门结果里，单独补 "hook"：
                // 界面靠它把「被 hooks 拒绝」与「用户拒绝」分开显示。
                ...(gate?.kind === "deny" && gate.cause
                  ? { denyCause: gate.cause }
                  : hookDenied
                    ? { denyCause: "hook" as const }
                    : {}),
              });
              record({
                type: "tool_result",
                streamId,
                id: call.id,
                name: call.function.name,
                ok: result.ok,
                ...(denied ? { denied: true } : {}),
                text: result.text,
                ...(toolMs.has(call.id) ? { ms: toolMs.get(call.id)! } : {}),
              });
            });
            /**
             * 图片回灌（MCP 审计 D1）。
             *
             * 截图类工具返回的是 [text, Image(png)]。以前图片在客户端就被压成
             * `[图片 image/png]` 一行字，模型等于没看见画面，只能猜坐标——这正是
             * 「点了半天点错地方」的根源。
             *
             * OpenAI 的 `role=tool` 只能带文本，所以图片必须另起一条 user 消息；
             * 模型不看图时（无 vision 能力）就不发图片，改在文本里说明，
             * 免得把几 MB base64 白塞进预算。
             */
            const vision = resolveCapability(profile).supportsVision;
            const imageResults = results.filter((r) => (r.images?.length ?? 0) > 0);
            extra = [
              ...extra,
              { role: "assistant", content: roundText, tool_calls: calls },
              ...calls.map((call, i) => {
                const result = results[i];
                const hasImages = (result?.images?.length ?? 0) > 0;
                const note =
                  hasImages && !vision
                    ? `\n（本次返回了 ${result!.images!.length} 张图片，但当前模型不支持读图，已省略）`
                    : "";
                // d.350：默认原样回灌，不砍中段（用户明确不要「工具返回内容」上限）。
                // P0-A 可选 Spill：原文一字不丢地存进本机溢出存储，只在请求里换成
                // 头尾 + `spill-N` handle；模型要中段就用 tool_output_read 读回。
                const rawResult = String(result?.text ?? "");
                const capped = deps.enableToolResultSpill
                  ? spillLongToolResult(rawResult, call.function.name).content
                  : rawResult;
                return {
                  role: "tool" as const,
                  tool_call_id: call.id,
                  name: call.function.name,
                  content: capped + note,
                };
              }),
            ];
            if (vision && imageResults.length > 0) {
              const parts: ContentPart[] = [];
              const labels: string[] = [];
              for (const result of imageResults) {
                const call = calls[results.indexOf(result)];
                labels.push(call ? call.function.name : "工具");
              }
              parts.push({
                type: "text",
                text: `以下是工具（${[...new Set(labels)].join("、")}）返回的图片，请直接看图判断，不要凭占位文字猜内容。`,
              });
              for (const result of imageResults) {
                for (const image of result.images ?? []) {
                  parts.push({ type: "image", mime: image.mimeType, data: image.data });
                }
              }
              extra.push({ role: "user", content: "（工具返回的图片）", contentParts: parts });
            }
            // 累计回灌量（只做观测：d.350 起它不再触发任何收口）。
            toolTokens += calls.reduce(
              (sum, _call, i) =>
                sum +
                estimateTokens(String(results[i]?.text ?? "")) +
                // 与预算层同一个口径（图片不便宜，别按 800 凑合）
                (results[i]?.images?.length ?? 0) * IMAGE_TOKEN_COST,
              0,
            );
            /**
             * REQ-008：安全收口判定。放在轮末——本轮的调用已执行、结果已回灌，
             * 到顶那一轮不会像 d.161 之前那样被整批丢掉（d.161 修的教训）。
             *
             * 两种触发都置 `maxRoundsHit = true`：
             * - 轮次到上限：本轮是第 effectiveMaxRounds 轮工具调用（round 从 0 计）；
             * - 保险丝：连续 K 轮全失败，或同一失败调用重复 K 次（原地打转）。
             *
             * 收口时明确告诉用户「可以用继续接着做」，但编排层不再自动续跑——
             * 交回用户决策（点「继续」= 另起一个有界窗口），不是把循环放开。
             */
            const capReached = round + 1 >= effectiveMaxRounds;
            if (capReached || fuseTripped) {
              maxRoundsHit = true;
              // d.362：正文分片已在 onDelta 里逐片上行，这里绝不重发 roundChunks，
              // 否则用户会看到整段过程说明出现两遍。只补一条收口说明。
              const reason = fuseTripped
                ? spinning
                  ? "连续多次重复调用同一工具且失败，疑似原地打转"
                  : `连续 ${effectiveErrorFuse} 轮工具调用全部失败`
                : `本次已连续调用 ${effectiveMaxRounds} 轮工具`;
              emitDelta(`\n\n（${reason}，先给出当前结论。回复「继续」可以接着做。）`, aggressive);
              console.warn(
                `REQ-008 安全收口：${reason}（工具轮 ${round + 1}/${effectiveMaxRounds}）`,
              );
              return;
            }
          }
        };
        /**
         * 本回合用量快照（v3 / P0-T1）。
         *
         * 与 `recordUsage` 同口径但**独立成函数**：`recordUsage` 可能被触发端吞掉异常，
         * 而 `turn_end.usage` 是复盘时唯一能自证的事实——两者都成功才算这笔账记全了。
         * 中断/失败也给快照：已经发生的轮次是事实，能解释「这一轮为什么贵」。
         */
        const turnUsage = (): RolloutUsage | undefined => {
          if (!usageSeen) return undefined;
          const split =
            usageRounds > 0 && usageSplitRounds === usageRounds
              ? { input: usageInput, output: usageOutput }
              : {};
          return {
            rounds: usageRounds,
            ...split,
            ...(usageCacheReadRounds > 0 ? { cacheRead: usageCacheRead } : {}),
            ...(usageCacheWriteRounds > 0 ? { cacheWrite: usageCacheWrite } : {}),
          };
        };
        /** 提示缓存断裂快照（v6）：无断链/未检测时整块省略。 */
        const turnCacheBreak = (): RolloutCacheBreak | undefined => {
          if (!cacheBreakInfo?.detected) return undefined;
          return {
            detected: true,
            reasons: cacheBreakInfo.reasons,
            ...(cacheBreakInfo.changedToolIndices
              ? { changedToolIndices: cacheBreakInfo.changedToolIndices }
              : {}),
            ...(cacheBreakInfo.systemHash ? { systemHash: cacheBreakInfo.systemHash } : {}),
            ...(cacheBreakInfo.toolsHash ? { toolsHash: cacheBreakInfo.toolsHash } : {}),
          };
        };
        try {
          /** 溢出重试（设计 §3.4）：首次 → aggressive 1 → 2，两次仍失败即交给下面的既有失败收口。 */
          let failure: Error | null = null;
          for (let attempt = 0; attempt <= MAX_CONTEXT_RETRIES; attempt++) {
            try {
              await once(attempt === 0 ? undefined : (attempt as 1 | 2));
              failure = null;
              break;
            } catch (e) {
              failure = e as Error;
              const retriable =
                attempt < MAX_CONTEXT_RETRIES &&
                deps.prepareHistory !== undefined &&
                isContextOverflow(failure, aborted || controller.signal.aborted);
              if (!retriable) break;
              // 重试对用户不可见，只在触发端控制台留痕（设计 §3.4）
              console.warn(
                `上下文超限：按 aggressive=${attempt + 1} 收紧预算重试`,
                failure.message,
              );
            }
          }
          if (failure) throw failure;
          flushSealBuffer(); // 尾片不等 75ms 定时器，先入闸
          await sealTail; // 片全部落闸后再 finish（同一发送链推进有序）
          // 成功文本取本次尝试的全文（重试成功时不含首次尝试的失败文本）
          const text = local || acc;
          if (await sendFinish(text)) {
            const evidence = buildTurnEvidence(evidencePairs);
            record({
              type: "assistant_final",
              streamId,
              text,
              ...(evidence ? { evidence } : {}),
            });
            const turnTokens = turnUsage();
            const turnFailure = classifyTurnFailure({
              toolFailures: toolFailureCount,
              denials: deniedCount,
              maxRounds: maxRoundsHit,
            });
            const turnBreak = turnCacheBreak();
            record({
              type: "turn_end",
              streamId,
              status: "ok",
              ...(turnTokens ? { usage: turnTokens } : {}),
              ...(turnFailure ? { failure: turnFailure } : {}),
              ...(turnBreak ? { cacheBreak: turnBreak } : {}),
            });
            notifyTurnComplete(deps, m.agentId, userText, text, "ok");
            /**
             * G6：结构化溯源（SPEC §3.4）——记忆里疑似被引用的条目 + 本回合工具来源。
             *
             * 只把数据交给界面画角标，**绝不动正文**（d.350 明确要求去掉来源脚注：
             * 脚注会被用户连正文一起复制走，也会和模型自己写的出处重复）。
             * 旁路口径：抛错吞掉，不影响任何上行事件。
             */
            try {
              const attribution = buildTurnAttribution({
                assistantText: text,
                injected: recallInjected,
                toolSources: sources,
              });
              if (attribution.length) deps.onAttribution?.(streamId, attribution);
            } catch {
              /* 溯源失败不影响收口 */
            }
            // 用量记账：成功收口前恰好一次；一次都没拿到就记 null（未上报）。
            // 记账是旁路副作用，失败不得反噬收口（与 onRunSettled 同口径吞掉）。
            try {
              const served = servingAttempt(attempts);
              const split =
                usageRounds > 0 && usageSplitRounds === usageRounds
                  ? { input: usageInput, output: usageOutput }
                  : {};
              deps.recordUsage?.(
                served?.model ?? profile.model,
                usageSeen ? usageTotal : null,
                {
                  profileId: served?.profileId ?? profile.id,
                  profileLabel: served?.profileLabel ?? profile.label,
                  ...split,
                  // 归属（P0/T2）：回合与会话；缺了它用量面板只能按模型聚合。
                  streamId,
                  conversationId,
                },
              );
            } catch {
              /* 记账失败不影响三事件上行 */
            }
            settle({
              status: "ok",
              finalText: text,
              ...(evidence ? { evidence } : {}),
              // 撞过轮次上限（含自动续跑到 36 轮后收口）：界面据此给「继续」入口。
              ...(maxRoundsHit ? { maxRounds: true } : {}),
              // 预算收口（d.176.4.105）：同样给一次点击的「继续」，只是说明不同。
              ...(budgetHit ? { budgetStop: true } : {}),
              // 本轮改过哪些文件（d.176）：界面据此给「撤回本轮改动」，不让用户去记忆里翻路径。
              ...(turnWrites.size > 0 ? { writes: [...turnWrites] } : {}),
              // 本回合起的后台作业（d.182）：界面在收口后继续盯，跑完给「继续」。
              ...(turnJobs.size > 0 ? { jobs: [...turnJobs] } : {}),
            });
          } else {
            settle({ status: "error", error: "端到端加密失败，回复未发送" });
            await sendError("bad_event", "端到端加密失败，回复未发送");
          }
        } catch (e) {
          const err = e as Error;
          flushSealBuffer(); // 错误收口前强制冲刷残留缓冲
          await sealTail.catch(() => undefined);
          // finish-partial：服务端拒空文本（F2），partial 为空则只报 error；
          // 文本优先取「已上行」的累积（与接收端所见一致），重试一字未上行时回落本次尝试的本地累积；
          // 加密失败时 sendFinish 返回 false——仍走下方 error 收口（明文不外发）
          // acc = 已上行（用户看得到）；local = 本次尝试的本地累积（含未上行的重试轮）。
          //
          // 工具轮的中间话术（buffered，例如「我这就去查」）**不能**直接当最终答案落库：
          // 它不是这一轮的结论，落下去会让气泡看起来「答完了」，下一轮还把它当已完成的回答。
          // 只有在完全没有答案、且用户确实看到过这段过程说明时，才带着「过程说明」的标注兜底。
          const answer = acc || local;
          const partial =
            answer ||
            (buffered ? `${buffered}\n\n（本轮工具调用未完成，以上是中断前的过程说明，不是最终答案。）` : "");
          // 中断判定同时看错误名与两个标志：controller.abort() 在部分适配器里
          // 被包装成普通 Error，只看 name 会把用户主动中断记成失败。
          const abortedRun = err.name === "AbortError" || aborted || controller.signal.aborted;
          // 中断收口正文固定在用户语言里（A2）：AbortError 是内部实现细节，不该出现在气泡上。
          const errorText = abortedRun ? "已中断，可继续生成" : err.message.slice(0, 300);
          try {
            if (partial && (await sendFinish(partial))) {
              record({ type: "assistant_final", streamId, text: partial });
              // 中断/失败：只写工作记忆（partial），不沉淀长期记忆（设计 §3）
              notifyTurnComplete(deps, m.agentId, userText, partial, "partial");
            }
            await sendError(abortedRun ? "aborted" : "provider_error", errorText);
          } finally {
            // 终态先于异常传播落定：sendError 抛错（发送链异常）时任务区也要收口。
            const turnTokens = turnUsage();
            const turnFailure = classifyTurnFailure({
              error: err,
              aborted: abortedRun,
              toolFailures: toolFailureCount,
              denials: deniedCount,
              maxRounds: maxRoundsHit,
            });
            const turnBreak = turnCacheBreak();
            record({
              type: "turn_end",
              streamId,
              status: abortedRun ? "aborted" : "error",
              ...(abortedRun ? {} : { error: err.message.slice(0, 300) }),
              ...(turnTokens ? { usage: turnTokens } : {}),
              ...(turnFailure ? { failure: turnFailure } : {}),
              ...(turnBreak ? { cacheBreak: turnBreak } : {}),
            });
            settle({
              status: abortedRun ? "aborted" : "error",
              ...(partial ? { finalText: partial } : {}),
              ...(abortedRun ? {} : { error: err.message.slice(0, 300) }),
            });
          }
        } finally {
          controllers.delete(controller);
        }
      }),
    );
    return { abortAll };
  })();
  return Object.assign(done, { abortAll });
}
