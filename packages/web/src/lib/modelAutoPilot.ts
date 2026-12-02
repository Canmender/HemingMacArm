/**
 * 零配置自动调度器（G1 / SPEC §3.1.2）。
 *
 * 为什么需要它：`llmRoute.ts` 的候选链只在**用户显式建了路由组**时才有多个候选。
 * 绝大多数用户只有一条连接、一个模型，于是：
 * - 发图片给不支持视觉的模型 → 供应商 400，用户只看到「生成出错」；
 * - 80% 静默摘要、Guardian 预检这类后台轻任务也占用主模型（贵且慢）；
 * - 单连接撞 429/额度耗尽 → 整轮当场失败，只能等冷却。
 *
 * 这个模块把「按用途挑脑」和「同池兜底换号」收成一处**确定性**逻辑：
 * 只读本机已有的连接目录（`useLlmStore`）与能力表（`modelCaps`），不联网、
 * 不探测、不发任何额外请求。所有决策都能在单测里用固定输入复现。
 *
 * 与 `llmRoute.ts` 的分工：路由组管「用户排好的候选链怎么选」；
 * 这里管「没有候选链时该问谁」，以及**单候选路径**上的视觉/额度兜底。
 * 两者共用 `SELF_MANAGED_RETRY` 标记，编排层不会在外面再套一层重试（G1 的 18→6）。
 */

import type { LlmProfile, LlmProvider, RouteStrategy } from "../store/llm.js";
import { useLlmStore } from "../store/llm.js";
import { classifyFailure } from "./llmFailure.js";
import { llmSpeed } from "./llmSpeed.js";
import { createDefaultStorage, readJson, writeJson } from "./memory/storage.js";
import type { StorageLike } from "./memory/types.js";
import type { ChatMessage } from "./llmClient.js";
import { resolveCapability, type ModelCapability } from "./modelCaps.js";
import { SELF_MANAGED_RETRY } from "./agentRuntime/upstreamRetry.js";

/** 调度档位：用户只想说「省钱 / 均衡 / 别断」。 */
export type AutoPilotPreset = "balanced" | "frugal" | "resilient";

/** 调用用途：主对话 / 要视觉 / 后台轻任务。 */
export type AutoPilotPurpose = "primary" | "vision" | "background";

/**
 * 档位 → 路由策略。
 *
 * - `balanced` → `smart`：本月用量、参考价、近期失败归一后加权（magpie 默认档）；
 * - `frugal` → `usage`：按用量升序，尽量花没花完的那个；
 * - `resilient` → `order`：声明顺序，第一个能答的一直答（最可预测、最少换号）。
 */
export const AUTO_PILOT_STRATEGY_MAP: Record<AutoPilotPreset, RouteStrategy> = {
  balanced: "smart",
  frugal: "usage",
  resilient: "order",
};

/** 档位偏好存储键（普通 localStorage，与候选链同策略）。 */
export const AUTO_PILOT_PRESET_KEY = "heming.autoPilot.v1";

/** 缺省档位：均衡。 */
export const DEFAULT_AUTO_PILOT_PRESET: AutoPilotPreset = "balanced";

const PRESETS: readonly AutoPilotPreset[] = ["balanced", "frugal", "resilient"];

/** 是不是合法档位（存档读回时用，坏值回落缺省）。 */
export function isAutoPilotPreset(value: unknown): value is AutoPilotPreset {
  return typeof value === "string" && (PRESETS as readonly string[]).includes(value);
}

/** 读用户档位偏好；坏值/缺省回落 `balanced`。 */
export function readAutoPilotPreset(storage?: StorageLike): AutoPilotPreset {
  const store = storage ?? createDefaultStorage();
  const raw = readJson<unknown>(store, AUTO_PILOT_PRESET_KEY, null);
  return isAutoPilotPreset(raw) ? raw : DEFAULT_AUTO_PILOT_PRESET;
}

/** 写用户档位偏好。写失败返回 false（存储满/隐私模式），不抛。 */
export function writeAutoPilotPreset(preset: AutoPilotPreset, storage?: StorageLike): boolean {
  const store = storage ?? createDefaultStorage();
  return writeJson(store, AUTO_PILOT_PRESET_KEY, preset);
}

/** 自动换号/选脑的原因（界面提示用）。 */
export type AutoPilotFailoverReason = "vision_required" | "background_light" | "quota_switch";

/** 一次自动切换的留痕。 */
export interface AutoPilotFailover {
  reason: AutoPilotFailoverReason;
  fromProfileId: string;
  toProfileId: string;
  /** 一句话给灵动岛/日志，不拼技术细节。 */
  message: string;
}

/** 调度上下文：缺省全部从本机现状取，测试可整体注入。 */
export interface AutoPilotContext {
  /** 可选连接目录（缺省 `useLlmStore.getState().profiles`）。 */
  profiles?: readonly LlmProfile[];
  /** 档位（缺省读用户偏好，再缺省 `balanced`）。 */
  preset?: AutoPilotPreset;
  /** 当前绑定/首选档案 id：视觉/后台被替换时用来报「从谁换到谁」。 */
  preferredProfileId?: string;
  /** 能力覆盖层存储（缺省 localStorage）。 */
  storage?: StorageLike;
}

/** 一次调度的结论：问谁、备选是谁、为什么。 */
export interface AutoPilotDecision {
  purpose: AutoPilotPurpose;
  preset: AutoPilotPreset;
  strategy: RouteStrategy;
  /** 首选档案（实际发起请求的那条）。 */
  profile: LlmProfile;
  /** 同池备选（按优先级，不含首选）；额度兜底时依次尝试。 */
  backups: LlmProfile[];
  /** 决策理由（确定性文案，可直接进日志）。 */
  reason: string;
  /** 发生过自动替换时非空（视觉补位/轻模型换脑）。 */
  failover?: AutoPilotFailover;
}

/** 视觉不可用、候选池为空这类「明确失败」：带错误码，调用方可以原样展示。 */
export class AutoPilotError extends Error {
  readonly code: "vision_unavailable" | "no_profile";

  constructor(code: AutoPilotError["code"], message: string) {
    super(message);
    this.name = "AutoPilotError";
    this.code = code;
  }
}

/** 消息里有没有图片（`contentParts` 的 `type === "image"`；纯字符串内容一律 false）。 */
export function hasVisionContent(messages: readonly ChatMessage[]): boolean {
  for (const message of messages) {
    const parts = (message as { contentParts?: unknown }).contentParts;
    if (!Array.isArray(parts)) continue;
    if (parts.some((part) => part && typeof part === "object" && (part as { type?: unknown }).type === "image")) {
      return true;
    }
  }
  return false;
}

/**
 * 这个错误算不算「额度/限流」类。
 *
 * 只用状态码与错误正文判，不看调用栈：429 限流、402 余额不足，
 * 以及网关用 200/500 包着的 quota 文案（`classifyFailure` 认得那些词）。
 */
export function isQuotaFailure(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const shape = error as { status?: unknown; message?: unknown };
  const status = typeof shape.status === "number" ? shape.status : 0;
  const body = String(shape.message ?? "");
  if (status === 429 || status === 402) return true;
  if (!status && !body) return false;
  const verdict = classifyFailure({ status, body });
  return verdict.kind === "rate" || verdict.kind === "quota" || verdict.kind === "credit";
}

/** 归一化端点（判「同池」用）：去尾部斜杠、小写；缺省按空串。 */
function endpointOf(profile: Pick<LlmProfile, "baseUrl">): string {
  return (profile.baseUrl ?? "").replace(/\/+$/, "").toLowerCase();
}

/** 同协议 + 同端点的其它连接 = 可无感续接的「同池账号」。 */
export function samePoolProfiles(
  profile: LlmProfile,
  profiles: readonly LlmProfile[],
): LlmProfile[] {
  const provider: LlmProvider = profile.provider;
  const endpoint = endpointOf(profile);
  return profiles.filter(
    (candidate) =>
      candidate.id !== profile.id &&
      candidate.model !== "" &&
      candidate.provider === provider &&
      endpointOf(candidate) === endpoint,
  );
}

/** 候选池：注入优先，否则读本机连接目录；滤掉没有模型/Key 的残档。 */
function poolOf(ctx: AutoPilotContext): LlmProfile[] {
  const source = ctx.profiles ?? useLlmStore.getState().profiles;
  return source.filter((profile) => profile.model.trim() !== "" && profile.apiKey !== "");
}

/** 能力表（能力表查不到时给保守缺省，与 `resolveCapability` 同口径）。 */
function capsOf(profile: LlmProfile, storage?: StorageLike): ModelCapability {
  return resolveCapability(profile, storage);
}

/** 测速比较键：没测过的排后面（与 `fast` 档一致）。 */
function speedOf(profile: LlmProfile): number {
  return llmSpeed.rankOf(profile.id, profile.model) ?? Number.POSITIVE_INFINITY;
}

/** 在给定候选里挑最快的一条（没测速的按原顺序）。 */
function fastest(candidates: readonly LlmProfile[]): LlmProfile {
  let best = candidates[0];
  let bestSpeed = speedOf(best);
  for (const candidate of candidates.slice(1)) {
    const speed = speedOf(candidate);
    if (speed < bestSpeed) {
      best = candidate;
      bestSpeed = speed;
    }
  }
  return best;
}

/** 首选档案：优先上下文里绑定的那个，其次池首；池空明确报错。 */
function preferredOf(pool: readonly LlmProfile[], ctx: AutoPilotContext): LlmProfile {
  const bound = ctx.preferredProfileId
    ? pool.find((profile) => profile.id === ctx.preferredProfileId)
    : undefined;
  if (bound) return bound;
  if (pool.length > 0) return pool[0];
  throw new AutoPilotError("no_profile", "还没有可用的模型连接：请先在「模型」里添加一条连接");
}

/** 视觉候选：能力表说支持图片的连接（按测速从快到慢）。 */
export function visionProfiles(
  profiles: readonly LlmProfile[],
  storage?: StorageLike,
): LlmProfile[] {
  return profiles
    .filter((profile) => capsOf(profile, storage).supportsVision)
    .sort((a, b) => speedOf(a) - speedOf(b));
}

/**
 * 后台轻任务候选：支持工具、非重推理、按测速从快到慢。
 *
 * 为什么要求 `supportsTools`：后台任务是摘要/预检，要读工具返回的上下文；
 * 不支持工具的连接接进来只能拿到一段裸文本，反而更容易幻觉。
 * 一条都不满足时退回主模型（`fallback`），绝不因为「想省」而让后台任务失败。
 */
export function backgroundProfiles(
  profiles: readonly LlmProfile[],
  storage?: StorageLike,
): LlmProfile[] {
  return profiles
    .filter((profile) => {
      const caps = capsOf(profile, storage);
      return caps.supportsTools && !caps.supportsReasoning;
    })
    .sort((a, b) => speedOf(a) - speedOf(b));
}

/**
 * 解析一次调度的目标档案（SPEC §3.1.2 的统一入口）。
 *
 * 三种用途的确定性规则：
 * - `primary`：绑定档案 → 池首；
 * - `vision`：含图消息（调用方自己判）必须走 `supportsVision` 的连接；
 *   首选不支持而同池有支持 → 自动补位并给出 `vision_required` 留痕；
 *   一条都不支持 → 抛 `AutoPilotError("vision_unavailable")`，绝不盲发 400；
 * - `background`：优先轻模型，没有就安全退回主模型。
 */
export function resolveAutoPilotProfile(
  purpose: AutoPilotPurpose,
  ctx: AutoPilotContext = {},
): AutoPilotDecision {
  const preset = ctx.preset ?? readAutoPilotPreset(ctx.storage);
  const strategy = AUTO_PILOT_STRATEGY_MAP[preset] ?? AUTO_PILOT_STRATEGY_MAP.balanced;
  const pool = poolOf(ctx);
  const preferred = preferredOf(pool, ctx);
  const backups = samePoolProfiles(preferred, pool);

  if (purpose === "vision") {
    const usable = visionProfiles(pool, ctx.storage);
    if (usable.length === 0) {
      throw new AutoPilotError(
        "vision_unavailable",
        "这次要发图片，但本机没有支持视觉的模型：请在「模型」里添加一条支持图片输入的连接",
      );
    }
    const chosen = usable[0];
    const failover =
      chosen.id === preferred.id
        ? undefined
        : {
            reason: "vision_required" as const,
            fromProfileId: preferred.id,
            toProfileId: chosen.id,
            message: `这条消息含图片，已自动改用支持视觉的 ${chosen.label || chosen.model}`,
          };
    return {
      purpose,
      preset,
      strategy,
      profile: chosen,
      backups: usable.slice(1),
      reason: failover ? "视觉补位" : "首选已支持视觉",
      ...(failover ? { failover } : {}),
    };
  }

  if (purpose === "background") {
    const light = backgroundProfiles(pool, ctx.storage).find((profile) => profile.id !== preferred.id);
    if (!light) {
      return {
        purpose,
        preset,
        strategy,
        profile: preferred,
        backups,
        reason: "没有更轻的候选，安全退回主模型",
      };
    }
    return {
      purpose,
      preset,
      strategy,
      profile: light,
      backups: [preferred, ...backups.filter((profile) => profile.id !== light.id)],
      reason: "后台轻任务自动选脑",
      failover: {
        reason: "background_light",
        fromProfileId: preferred.id,
        toProfileId: light.id,
        message: `后台轻任务改用 ${light.label || light.model}，主模型留给对话`,
      },
    };
  }

  return {
    purpose,
    preset,
    strategy,
    profile: preferred,
    backups,
    reason: preferred.id === pool[0]?.id ? "主模型" : "使用绑定模型",
  };
}

/** 额度兜底时该依次尝试的同池连接（不含自己）。 */
export function quotaBackups(
  profile: LlmProfile,
  ctx: AutoPilotContext = {},
): LlmProfile[] {
  return samePoolProfiles(profile, poolOf(ctx));
}

/** `wrapWithAutoPilot` 的返回值里附带的能力（供测试/观测）。 */
export interface AutoPilotStreamChat {
  (profile: LlmProfile, messages: ChatMessage[], opts: AutoPilotStreamOpts): Promise<string>;
  readonly [SELF_MANAGED_RETRY]: true;
}

/** 包装后需要的 opts：原 `streamChat` 的 opts + 自动换号通知。 */
export interface AutoPilotStreamOpts {
  [key: string]: unknown;
  onAutoFailover?: (info: AutoPilotFailover) => void;
}

/**
 * 给任意 `streamChat` 套上「视觉补位 + 单池额度换号」。
 *
 * 语义与 `streamChatRouted` 一致：已经向界面吐过任何内容就绝不换（否则用户
 * 会看到两份回答）；单次调用最多问 `MAX_AUTO_PILOT_ASKS = 6` 次上游，
 * 与路由层 `MAX_ASKS` 同一硬顶，外层不得再放大。
 */
export const MAX_AUTO_PILOT_ASKS = 6;

export function wrapWithAutoPilot(
  inner: (profile: LlmProfile, messages: ChatMessage[], opts: never) => Promise<string>,
  ctx: AutoPilotContext = {},
): AutoPilotStreamChat {
  const wrapped = async function autoPilotStreamChat(
    profile: LlmProfile,
    messages: ChatMessage[],
    opts: AutoPilotStreamOpts,
  ): Promise<string> {
    const onAutoFailover = opts.onAutoFailover;
    let target = profile;

    // ① 含图但首选不支持视觉：先补位，绝不盲发。
    if (hasVisionContent(messages) && !capsOf(target, ctx.storage).supportsVision) {
      const decision = resolveAutoPilotProfile("vision", { ...ctx, preferredProfileId: target.id });
      if (decision.failover) onAutoFailover?.(decision.failover);
      target = decision.profile;
    }

    // ② 失败换号：只在「本次尝试没吐字 + 额度/限流类错误」时才换同池连接。
    const attempts: LlmProfile[] = [target, ...quotaBackups(target, ctx).slice(0, MAX_AUTO_PILOT_ASKS - 1)];
    let lastError: unknown = null;
    for (let index = 0; index < attempts.length; index += 1) {
      const candidate = attempts[index]!;
      /** 本次尝试是否已经向界面吐过内容（吐过就绝不再换，否则用户看到两份）。 */
      let surfaced = false;
      const guarded = {
        ...opts,
        onDelta: (text: string) => {
          surfaced = true;
          (opts.onDelta as ((t: string) => void) | undefined)?.(text);
        },
        onReasoning: (text: string) => {
          surfaced = true;
          (opts.onReasoning as ((t: string) => void) | undefined)?.(text);
        },
        onToolCalls: (calls: unknown) => {
          surfaced = true;
          (opts.onToolCalls as ((c: unknown) => void) | undefined)?.(calls);
        },
      };
      try {
        return await inner(candidate, messages, guarded as never);
      } catch (error) {
        lastError = error;
        if (surfaced) throw error;
        if (!isQuotaFailure(error)) throw error;
        const next = attempts[index + 1];
        if (!next) break;
        onAutoFailover?.({
          reason: "quota_switch",
          fromProfileId: candidate.id,
          toProfileId: next.id,
          message: `${candidate.label || candidate.model} 暂时不可用（限流/额度），已换同池备用连接`,
        });
      }
    }
    throw lastError ?? new Error("provider_error: 没有可用的同池连接");
  } as AutoPilotStreamChat;

  Object.defineProperty(wrapped, SELF_MANAGED_RETRY, { value: true });
  return wrapped;
}
