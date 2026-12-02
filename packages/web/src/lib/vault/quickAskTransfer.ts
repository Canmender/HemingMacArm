/**
 * d.02 §4.2：Quick Ask 浮窗 → 主画布的一问一答续聊闭环。
 *
 * 旧实现只在浮窗里存一条 `localStorage` 交接槽，主窗口没有任何消费者，用户还要
 * 自己复制问题。这里把「事件 + 兜底存储」真正接到对话页：读一次即清，切到主画布，
 * 有活跃会话就直接写草稿，没有就先建一段会话再写草稿，最后聚焦输入框。
 *
 * 只做交接，不自动发送：用户可能还要补一句，自动发会替他做决定。
 */

import { useEffect } from "react";
import { setDraft } from "../drafts.js";
import { startNewConversationIn } from "../newConversation.js";
import { useChatStore } from "../../store/chat.js";
import { useUiStore } from "../../store/ui.js";
import { QUICK_ASK_PENDING_KEY, QUICK_ASK_TRANSFER_EVENT } from "./quickAskBridge.js";
import type { HybridHit } from "./searchVector.js";

/** 会话页已挂载时也接受外部写草稿（避免只在 mount 时读一次而漏掉 transfers）。 */
export const QUICK_ASK_DRAFT_EVENT = "heming:quickask-draft";

/** 引用片段最多带 3 条：再多就是新的阅读任务，不是一问一答的上下文。 */
export const QUICK_ASK_MAX_HITS = 3;

function hitLocation(hit: HybridHit): string {
  if (hit.line !== undefined) return `L${hit.line}`;
  if (hit.page !== undefined) return `P${hit.page}`;
  return "";
}

/** 把检索命中压成 `[rel#L12] 摘要` 的短行，和为难的引用格式保持一个口径。 */
export function formatQuickAskDraft(question: string, hits: readonly HybridHit[]): string {
  const asked = question.trim();
  if (!asked) return "";
  const lines = hits.slice(0, QUICK_ASK_MAX_HITS).map((hit) => {
    const loc = hitLocation(hit);
    const label = `[${hit.rel}${loc ? `#${loc}` : ""}]`;
    const excerpt = hit.heading?.trim() || hit.snippet.trim();
    return excerpt ? `- ${label} ${excerpt}` : `- ${label}`;
  });
  return lines.length ? `${asked}\n\n参考：\n${lines.join("\n")}` : asked;
}

interface TransferPayload {
  question?: unknown;
  hits?: unknown;
}

function readPayload(raw: unknown): { question: string; hits: readonly HybridHit[] } | null {
  if (!raw || typeof raw !== "object") return null;
  const payload = raw as TransferPayload;
  if (typeof payload.question !== "string") return null;
  const hits = Array.isArray(payload.hits) ? (payload.hits as HybridHit[]) : [];
  const question = formatQuickAskDraft(payload.question, hits);
  return question ? { question, hits } : null;
}

/**
 * 挂一次即可：订阅运行期事件，并在挂载时读走上次没被消费的交接槽。
 *
 * 失败一律静默——Quick Ask 是锦上添花的入口，检索桥/存储/建会话任何一环出问题
 * 都不该把主画布带崩；用户仍然可以自己在输入框里提问。
 */
export function useQuickAskTransfer(): void {
  useEffect(() => {
    let alive = true;

    const consume = (raw: unknown): void => {
      const parsed = readPayload(raw);
      if (!parsed) return;
      void (async () => {
        try {
          const ui = useUiStore.getState();
          let conversationId = ui.activeConversationId;
          if (!conversationId) {
            const chat = useChatStore.getState();
            const workspace = chat.workspaces[0]?.path ?? null;
            await startNewConversationIn(workspace);
            conversationId = useUiStore.getState().activeConversationId;
          } else if (ui.page !== "chat") {
            ui.setPage("chat");
          }
          if (!alive || !conversationId) return;
          setDraft(conversationId, parsed.question);
          // 已挂载的会话页不会因 setDraft 重渲染输入框；显式投递一次唤醒事件。
          window.dispatchEvent(
            new CustomEvent(QUICK_ASK_DRAFT_EVENT, {
              detail: { conversationId, text: parsed.question },
            }),
          );
          // 页面还在懒加载时上面的事件没有监听者；mount 时 ChatPage 自己会读草稿。
          window.setTimeout(() => {
            const composer = document.querySelector<HTMLTextAreaElement>(
              'textarea[aria-label="消息输入框"]',
            );
            composer?.focus();
            composer?.setSelectionRange(parsed.question.length, parsed.question.length);
          }, 0);
        } catch {
          /* 交接失败不打扰主流程：用户仍可手动提问 */
        }
      })();
    };

    const onTransfer = (event: Event): void => {
      consume((event as CustomEvent).detail);
    };
    window.addEventListener(QUICK_ASK_TRANSFER_EVENT, onTransfer);

    try {
      const raw = localStorage.getItem(QUICK_ASK_PENDING_KEY);
      if (raw) {
        localStorage.removeItem(QUICK_ASK_PENDING_KEY);
        consume(JSON.parse(raw) as unknown);
      }
    } catch {
      /* 隐私模式下存储不可读：实时事件仍可用 */
    }

    return () => {
      alive = false;
      window.removeEventListener(QUICK_ASK_TRANSFER_EVENT, onTransfer);
    };
  }, []);
}
