/**
 * Cache-Safe 上下文分层（docs/ARCHITECTURE.md §P0-A）。
 *
 * 问题：`buildAgentContext` 把「人设 + 项目约定 + 运行环境（now / todos /
 * contextUsage / activeSubagents / teamTasks / 记忆召回 / 命中技能）」全部拼进
 * `system`。这些东西每轮都在变，于是每轮请求的 system 前缀逐字节不同，
 * 供应商的 KV Cache 前缀命中率恒为 0。
 *
 * 做法：system 只留**跨轮稳定**的部分（人设 + 项目约定），把每一轮都会变的
 * 段落整体搬到请求末尾的 `<heming-context-update>` 里（作为最新 user 行的尾部）。
 * 历史消息与 system 逐字不变，缓存前缀才能一直命中。
 *
 * 红线：
 * - 只搬位置，不改任何段落内容；
 * - 不删除 tool / assistant 消息，不破坏 tool_call ↔ tool_result 配对；
 * - 本机拼装、不出设备；没有任何网络、服务端明文参与。
 *
 * 下沉说明（D.415）：入参只要满足 `CacheSafeSectionInput`，出参对消息类型做泛型保留，
 * 因此 web 的 `BuiltContext` / `ChatMessage` 直接传即可，无需断言。
 */

export const CONTEXT_UPDATE_TAG = "heming-context-update";
export const CONTEXT_UPDATE_START = `<${CONTEXT_UPDATE_TAG}>`;
export const CONTEXT_UPDATE_END = `</${CONTEXT_UPDATE_TAG}>`;

/** 分层结果：`systemPrompt` 是稳定前缀，`dynamicUpdate` 要附到本轮 user 行尾部。 */
export interface CacheSafeContext {
  /** 跨轮逐字节稳定的 system 提示词（人设 + 项目约定）。 */
  systemPrompt: string;
  /** 本轮变化的信息；空串表示这一轮无需更新。 */
  dynamicUpdate: string;
}

/** 分层入参：只要求这几段文本（web 的 `BuiltContext` 是超集）。 */
export interface CacheSafeSectionInput {
  baseSection?: string | null;
  rulesSection?: string | null;
  runtimeSection?: string | null;
  filesSection?: string | null;
  memorySection?: string | null;
  skillsSection?: string | null;
}

/** 可追加更新的消息最小契约：正文 + 可选内容片。 */
export interface CacheSafeMessage {
  content?: unknown;
  contentParts?: ReadonlyArray<{ type: string; text?: string | null }> | null;
}

/**
 * 把 `buildAgentContext` 的产物拆成「稳定 system + 本轮更新」。
 *
 * 静态：原系统提示词（人设）、项目约定（AGENTS.md 一族）。
 * 动态：运行环境（含 now / todos / contextUsage / 并发子代理 / 团队任务）、
 *       本轮引用文件、记忆召回、命中技能。
 */
export function buildCacheSafeContext(built: CacheSafeSectionInput): CacheSafeContext {
  const systemPrompt = [built.baseSection, built.rulesSection].filter(Boolean).join("\n\n");
  const sections = [
    built.runtimeSection,
    built.filesSection,
    built.memorySection,
    built.skillsSection,
  ].filter(Boolean);
  const dynamicUpdate = sections.length
    ? [CONTEXT_UPDATE_START, ...sections, CONTEXT_UPDATE_END].join("\n\n")
    : "";
  return { systemPrompt, dynamicUpdate };
}

/**
 * 把本轮更新附到 user 行尾部，保留正文与多模态内容片。
 *
 * 为什么附在尾部而不是插一条新 user 消息：连续两条 user 行在部分供应商那里
 * 会被合并或拒绝；直接改最新一行的文本则永远合法，且工具轮反复组装请求时
 * 历史与 system 都不变——这正是缓存前缀需要的形状。
 *
 * 泛型 `<M extends CacheSafeMessage>` 保证返回值仍是宿主自己的消息类型（web 侧不必断言）。
 */
export function appendContextUpdate<M extends CacheSafeMessage>(message: M, update: string): M {
  if (!update) return message;
  const text = String(message.content ?? "");
  const merged = text ? `${text}\n\n${update}` : update;
  const parts = message.contentParts?.map((part, index) =>
    index === 0 && part.type === "text"
      ? { ...part, text: part.text ? `${part.text}\n\n${update}` : update }
      : part,
  );
  return {
    ...message,
    content: merged,
    ...(parts ? { contentParts: parts } : {}),
  } as M;
}
