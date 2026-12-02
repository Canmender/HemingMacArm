import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderHook, waitFor } from "@testing-library/react";

import { getDraft } from "../drafts.js";
import { useUiStore } from "../../store/ui.js";
import type { HybridHit } from "./searchVector.js";
import {
  QUICK_ASK_DRAFT_EVENT,
  QUICK_ASK_MAX_HITS,
  formatQuickAskDraft,
  useQuickAskTransfer,
} from "./quickAskTransfer.js";
import { QUICK_ASK_PENDING_KEY, QUICK_ASK_TRANSFER_EVENT } from "./quickAskBridge.js";

const startNewConversationIn = vi.hoisted(() => vi.fn(async () => undefined));

vi.mock("../newConversation.js", () => ({ startNewConversationIn }));

function hit(rel: string, extra: Partial<HybridHit> = {}): HybridHit {
  return {
    id: rel,
    rel,
    snippet: "命中片段",
    score: 1,
    lexicalScore: 1,
    vectorScore: 0,
    lexicalRank: 1,
    vectorRank: 0,
    matched: [],
    ...extra,
  };
}

beforeEach(() => {
  localStorage.clear();
  startNewConversationIn.mockReset();
  startNewConversationIn.mockImplementation(async () => {
    useUiStore.setState({ page: "chat", activeConversationId: "new-conv" });
  });
  useUiStore.setState({ page: "settings", activeConversationId: null });
});

describe("Quick Ask 交接（d.02 §4.2）", () => {
  it("问题 + 最多 3 条引用压成一问一答草稿", () => {
    const text = formatQuickAskDraft(
      "  这段在讲什么？  ",
      [
        hit("a.md", { line: 12, heading: "标题一" }),
        hit("b.pdf", { page: 3 }),
        hit("c.md", { snippet: "第三段" }),
        hit("d.md"),
      ],
    );
    expect(text).toContain("这段在讲什么？");
    expect(text).toContain("[a.md#L12] 标题一");
    expect(text).toContain("[b.pdf#P3] 命中片段");
    expect(text).toContain("[c.md] 第三段");
    // 第 4 条不进草稿：引用不是越多越好
    expect(text).not.toContain("d.md");
    expect(QUICK_ASK_MAX_HITS).toBe(3);
  });

  it("没有命中时只写原问题；空问题不产生草稿", () => {
    expect(formatQuickAskDraft("继续", [])).toBe("继续");
    expect(formatQuickAskDraft("  ", [hit("a.md")])).toBe("");
  });

  it("事件到达：切回对话、新建会话、写草稿并广播唤醒", async () => {
    const drafted: string[] = [];
    const onDraft = (event: Event) => {
      drafted.push((event as CustomEvent<{ text: string }>).detail.text);
    };
    window.addEventListener(QUICK_ASK_DRAFT_EVENT, onDraft);
    try {
      const { unmount } = renderHook(() => useQuickAskTransfer());
      window.dispatchEvent(
        new CustomEvent(QUICK_ASK_TRANSFER_EVENT, {
          detail: { question: "这段在讲什么？", hits: [hit("a.md", { line: 7 })] },
        }),
      );
      await waitFor(() => expect(startNewConversationIn).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(getDraft("new-conv")).toContain("[a.md#L7]"));
      expect(drafted.at(-1)).toContain("这段在讲什么？");
      unmount();
    } finally {
      window.removeEventListener(QUICK_ASK_DRAFT_EVENT, onDraft);
    }
  });

  it("挂载时读走上次未消费的交接槽，读后立即清除", async () => {
    localStorage.setItem(
      QUICK_ASK_PENDING_KEY,
      JSON.stringify({ question: "接着上次的笔记", hits: [] }),
    );
    renderHook(() => useQuickAskTransfer());
    expect(localStorage.getItem(QUICK_ASK_PENDING_KEY)).toBeNull();
    await waitFor(() => expect(getDraft("new-conv")).toBe("接着上次的笔记"));
  });

  it("有活跃会话时直接写它的草稿，不另建会话", async () => {
    useUiStore.setState({ page: "settings", activeConversationId: "existing" });
    renderHook(() => useQuickAskTransfer());
    window.dispatchEvent(
      new CustomEvent(QUICK_ASK_TRANSFER_EVENT, {
        detail: { question: "继续这条", hits: [] },
      }),
    );
    await waitFor(() => expect(getDraft("existing")).toBe("继续这条"));
    expect(startNewConversationIn).not.toHaveBeenCalled();
    expect(useUiStore.getState().page).toBe("chat");
  });
});
