/**
 * 自我修改护栏（self-modification guards）。
 *
 * 智能体被授权改动自己的记忆、技能与 MCP 配置后，**能写错东西**就成了主要风险：
 * 把密钥写进记忆、把自己撑爆、或者改了不该改的地方。这层专门管「写之前先验一下」，
 * 而不是去限制能力——用户已经明确授权放开，护栏只解决「写坏」而非「不许写」。
 *
 * 抽成独立模块是为了让**两条自我修改通道共用同一套判据**：
 * - 后台自审：`lib/memory/review.ts`（复盘分身，任务结束触发）
 * - 会话内工具：`lib/selfTools.ts`（模型按需调用，即时生效）
 * 两处若各写一份敏感正则，迟早会漂移成「一条通道能拦、另一条拦不住」。
 */

import type { StorageLike } from "../memory/types.js";
import { SENSITIVE_PATTERNS, containsSensitive } from "@heming/agent-core";

/** 重导出：本模块对外的 API 都要用到它，调用方不必再去 memory/types 单独 import。 */
export type { StorageLike };

/**
 * 敏感形状的**真源在 `@heming/agent-core`**（G7 / SPEC §3.4.1）：
 * HITL 分类（`hitl/classify.ts`）与自我修改护栏必须同一套判据，
 * 下沉后两边都从 core 取，不再各自维护一份会漂移的正则。
 */
export { SENSITIVE_PATTERNS, containsSensitive };

/** 按码点截断（带省略号），避免按 UTF-16 码元切在 emoji 代理对中间。 */
function clipCodePoints(text: string, max: number): string {
  const chars = [...text];
  return chars.length <= max ? text : `${chars.slice(0, max).join("")}…`;
}

/**
 * 字段名本身像敏感信息时，光看取值形状会漏。
 *
 * 必须与 `lib/hitl/classify.ts` 的 `isSensitive()` 保持同一口径：HITL 会把
 * `X-API-Key` / `Authorization` 这样的参数值掩码成 `***`，自我修改护栏却放行，
 * 用户就会以为密钥被保护着，实际上它已被明文写进 MCP 配置并随每次请求外发。
 *
 * `key` 单独出现不算（记忆的主题键就叫 key），但 `api_key` / `accessKey` 算。
 */
const SENSITIVE_KEY_TOKENS = new Set([
  "token",
  "secret",
  "password",
  "passwd",
  "pwd",
  "passcode",
  "passphrase",
  "credential",
  "credentials",
  "cookie",
  "authorization",
  "auth",
  "apikey",
]);
const KEY_CONTEXT_TOKENS = new Set(["api", "access", "private", "secret"]);

function sensitiveFieldName(name: string): boolean {
  const tokens = name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((t) => t.toLowerCase());
  if (tokens.some((t) => SENSITIVE_KEY_TOKENS.has(t))) return true;
  return tokens.includes("key") && tokens.some((t) => KEY_CONTEXT_TOKENS.has(t));
}

/**
 * 多字段一次性检查（技能有 name+instructions，MCP 服务有 name+url+headers）。
 *
 * ★ 不能把整个对象 `JSON.stringify` 后跑正则：JSON 里 `X-API-Key":"abc...`
 *   的引号让 `key\s*[:=]` 永远匹配不上，裸字母数字值又没有 sk-/ghp_ 前缀，
 *   于是「不要把密钥写在 headers 里」的承诺形同虚设。改为逐层走到叶子，
 *   同时检查叶子字段名与取值。返回带路径的字段名，方便提示指明改哪里。
 */
export function anySensitive(fields: Record<string, unknown>, path = ""): string | null {
  for (const [key, value] of Object.entries(fields)) {
    if (value == null) continue;
    const here = path ? `${path}.${key}` : key;
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i += 1) {
        const item = value[i];
        if (item == null) continue;
        if (typeof item === "object") {
          const nested = anySensitive(item as Record<string, unknown>, `${here}[${i}]`);
          if (nested) return nested;
        } else if (containsSensitive(item)) {
          return `${here}[${i}]`;
        }
      }
      continue;
    }
    if (typeof value === "object") {
      const nested = anySensitive(value as Record<string, unknown>, here);
      if (nested) return nested;
      continue;
    }
    const text = String(value);
    if (containsSensitive(text) || (sensitiveFieldName(key) && text.trim() !== "")) {
      return here;
    }
  }
  return null;
}

/* ------------------------------------------------------------------ 变更留痕 */

export const AUDIT_KEY = "heming.selfAudit.v1";

/** 一次自我修改的留痕条目。 */
export interface AuditEntry {
  at: string;
  agentId: string;
  /**
   * 受影响的面：记忆 / 技能 / MCP / 工具调用确认 / 提示词…
   *
   * `tool` 是 HITL 闸门加的：工具调用的批准与拒绝同样要留痕——
   * 安全功能不留痕等于没做（用户事后无从查证「刚才那次到底批没批」）。
   */
  scope: "memory" | "skill" | "mcp" | "tool" | "other";
  /** 动作：write / update / remove / enable / disable / create */
  action: string;
  /** 被改对象的可读标识（记忆 key、技能名、工具键）。 */
  target: string;
  /** 模型自己给的理由（写入，便于日后回看「它为什么这么改」）。 */
  reason?: string;
  /** 被拒绝的原因；非空说明这次没落地。 */
  rejected?: string;
}

function pickAudit(raw: unknown): AuditEntry[] {
  if (!Array.isArray(raw)) return [];
  const out: AuditEntry[] = [];
  for (const item of raw) {
    if (typeof item !== "object" || item === null) continue;
    const r = item as Record<string, unknown>;
    if (typeof r.at !== "string" || typeof r.agentId !== "string") continue;
    if (typeof r.scope !== "string" || typeof r.action !== "string") continue;
    out.push({
      at: r.at,
      agentId: r.agentId,
      scope: r.scope as AuditEntry["scope"],
      action: r.action,
      target: clipCodePoints(String(r.target ?? ""), 120),
      ...(typeof r.reason === "string" ? { reason: clipCodePoints(r.reason, 200) } : {}),
      ...(typeof r.rejected === "string" ? { rejected: clipCodePoints(r.rejected, 200) } : {}),
    });
  }
  return out;
}

/** 留痕保留条数上限：够回看近期行为，又不会无限增长。 */
export const AUDIT_MAX = 300;

/**
 * 追加一条留痕（最新在前，超额丢最旧）。
 * 被拒绝的变更**也要留痕**——「它试图写什么但被拦下」比「什么都没发生」更值得知道。
 */
export function appendAudit(
  storage: StorageLike,
  entry: AuditEntry,
): AuditEntry[] {
  let previous: AuditEntry[] = [];
  try {
    previous = pickAudit(JSON.parse(storage.getItem(AUDIT_KEY) ?? "[]"));
  } catch {
    previous = [];
  }
  const next = [entry, ...previous].slice(0, AUDIT_MAX);
  try {
    storage.setItem(AUDIT_KEY, JSON.stringify(next));
  } catch {
    /* 存不下不留痕，不影响变更本身 */
  }
  return next;
}

/** 读留痕，可按智能体过滤。 */
export function readAudit(storage: StorageLike, agentId?: string): AuditEntry[] {
  try {
    const all = pickAudit(JSON.parse(storage.getItem(AUDIT_KEY) ?? "[]"));
    return agentId ? all.filter((e) => e.agentId === agentId) : all;
  } catch {
    return [];
  }
}

/* ------------------------------------------------------------------ 单轮上限 */

/**
 * 单轮自我修改次数上限。
 *
 * 为什么要卡：模型可能陷入「改一下 → 发现不对 → 再改一下」的死循环，
 * 几轮下来把技能池和记忆写满。不卡上限的话，一次异常就能毁掉配置。
 * 触顶后**不是静默失败**，而是明确回一句「已达上限」。
 */
export const SELF_EDIT_MAX_PER_TURN = 8;

/** 单轮变更计数（按会话 + 智能体）。 */
export class SelfEditBudget {
  private readonly counts = new Map<string, number>();

  /** 还能改几次；<= 0 表示已触顶。 */
  remaining(agentId: string, conversationId: string): number {
    return SELF_EDIT_MAX_PER_TURN - (this.counts.get(keyOf(agentId, conversationId)) ?? 0);
  }

  /** 记一次变更；返回 false 表示已触顶（不计数）。 */
  consume(agentId: string, conversationId: string): boolean {
    const key = keyOf(agentId, conversationId);
    const used = this.counts.get(key) ?? 0;
    if (used >= SELF_EDIT_MAX_PER_TURN) return false;
    this.counts.set(key, used + 1);
    return true;
  }

  /** 轮次结束清零（新的一次生成算新轮）。 */
  reset(agentId: string, conversationId: string): void {
    this.counts.delete(keyOf(agentId, conversationId));
  }

  /** 全清（会话切换、清空记忆等）。 */
  clear(): void {
    this.counts.clear();
  }
}

function keyOf(agentId: string, conversationId: string): string {
  return `${agentId}\u0000${conversationId}`;
}

/* ------------------------------------------------------------------ 开关 */

/**
 * 自我修改开关（`heming.selfEdit.v1`）。**默认开启**（用户明确要求）。
 *
 * d.148.4.95 起产品只有唯一内置智能体，界面不再暴露这个开关；默认开启，
 * 旧版本里显式关掉过的仍按存储生效（`enabled: false` 不会被自动恢复）。
 */
export const SELF_EDIT_KEY = "heming.selfEdit.v1";

export interface SelfEditPolicy {
  /** 是否允许该智能体调用 self.* 工具。缺省 true（默认开启）。 */
  enabled: boolean;
}

function defaultStorage(): StorageLike {
  return {
    getItem: (k) => {
      try {
        return window.localStorage.getItem(k);
      } catch {
        return null;
      }
    },
    setItem: (k, v) => {
      try {
        window.localStorage.setItem(k, v);
      } catch {
        /* 隐私模式：只在本次会话生效 */
      }
    },
    removeItem: (k) => {
      try {
        window.localStorage.removeItem(k);
      } catch {
        /* 同上 */
      }
    },
  };
}

/**
 * 自我修改策略存储。
 *
 * 两个口径：
 * - `allowed()`：是否允许该智能体调用 self.*，缺省 true；d.148.4.95 起也是
 *   **工具是否注入**的唯一判据（默认注入，旧的显式关闭仍生效）；
 * - `configured()`：是否显式配置过（仅为旧数据兼容/排查保留，不再决定注入）。
 *
 * 历史原因：多智能体时代 self.* 有 13 个工具、描述不短，全塞进每次请求会推高 token，
 * 所以当时要求「用户至少打开过一次」才注入；单智能体后页面不再提供开关，改为默认注入。
 */
export class SelfEditStore {
  private readonly storage: StorageLike;
  /** 缺省开启，因此空/损坏数据都按开启处理。 */
  private readonly fallback: SelfEditPolicy = { enabled: true };

  constructor(storage?: StorageLike) {
    this.storage = storage ?? defaultStorage();
  }

  policy(agentId: string): SelfEditPolicy {
    try {
      const raw = JSON.parse(this.storage.getItem(SELF_EDIT_KEY) ?? "{}") as Record<
        string,
        unknown
      >;
      const row = raw?.[agentId];
      if (!row || typeof row !== "object") return { ...this.fallback };
      const r = row as Record<string, unknown>;
      return { enabled: r.enabled !== false };
    } catch {
      return { ...this.fallback };
    }
  }

  setPolicy(agentId: string, policy: SelfEditPolicy): void {
    try {
      const raw = JSON.parse(this.storage.getItem(SELF_EDIT_KEY) ?? "{}") as Record<
        string,
        unknown
      >;
      raw[agentId] = { enabled: policy.enabled };
      this.storage.setItem(SELF_EDIT_KEY, JSON.stringify(raw));
    } catch {
      /* 存不下只在本次会话生效 */
    }
  }

  /** 该智能体是否允许自我修改（界面展示口径，缺省 true）。 */
  allowed(agentId: string): boolean {
    return this.policy(agentId).enabled;
  }

  /** 用户是否显式配置过该智能体（决定要不要注入 self.* 工具）。 */
  configured(agentId: string): boolean {
    try {
      const raw = JSON.parse(this.storage.getItem(SELF_EDIT_KEY) ?? "{}") as Record<
        string,
        unknown
      >;
      return typeof raw?.[agentId] === "object" && raw[agentId] !== null;
    } catch {
      return false;
    }
  }
}