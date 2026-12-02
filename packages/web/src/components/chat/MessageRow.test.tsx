import { describe, it, expect, vi, beforeEach } from "vitest";
import { useState } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import type { Message } from "@heming/shared";

// REQ-010(c)：用 MarkdownMessage 的渲染次数当作 MessageRow 是否真的重渲染的探针。
let markdownRenders = 0;
vi.mock("../MarkdownMessage.js", () => ({
  MarkdownMessage: () => {
    markdownRenders += 1;
    return null;
  },
}));

import { MessageRow } from "./MessageRow.js";

const message: Message = {
  id: "m1",
  conversationId: "c1",
  senderType: "agent",
  senderId: "system-assistant",
  payload: { text: "hello world" },
  createdAt: "2026-10-14T01:01:00.000Z",
  enc: "plain",
};

const noop = () => {};
const NoAttachment = () => null;

describe("MessageRow (REQ-010)", () => {
  beforeEach(() => {
    markdownRenders = 0;
  });

  it("草稿输入每敲一个字都不触发消息行重渲染", () => {
    function Harness() {
      const [draft, setDraft] = useState("");
      return (
        <>
          <input aria-label="draft" value={draft} onChange={(e) => setDraft(e.target.value)} />
          <MessageRow
            message={message}
            mine={false}
            showSeparator={false}
            regenPlan={null}
            highlighted={false}
            regenBusy={false}
            canRegenerate={true}
            copied={false}
            regenConfirmPlan={null}
            undecryptable={false}
            onAskRegenerate={noop}
            onCopyMessage={noop}
            onRegenerateFrom={noop}
            onCancelRegenerate={noop}
            AttachmentPreview={NoAttachment}
            AudioBubble={NoAttachment}
          />
        </>
      );
    }

    const { getByLabelText } = render(<Harness />);
    expect(markdownRenders).toBe(1);
    const input = getByLabelText("draft");
    for (const ch of ["你", "好", "世", "界", "!"]) {
      fireEvent.change(input, { target: { value: input.getAttribute("value") + ch } });
    }
    expect((input as HTMLInputElement).value).toBe("你好世界!");
    expect(markdownRenders).toBe(1);
  });

  it("消息文本变化时消息行重渲染（memo 没有错误地屏蔽真实更新）", () => {
    const { rerender } = render(
      <MessageRow
        message={message}
        mine={false}
        showSeparator={false}
        regenPlan={null}
        highlighted={false}
        regenBusy={false}
        canRegenerate={true}
        copied={false}
        regenConfirmPlan={null}
        undecryptable={false}
        onAskRegenerate={noop}
        onCopyMessage={noop}
        onRegenerateFrom={noop}
        onCancelRegenerate={noop}
        AttachmentPreview={NoAttachment}
        AudioBubble={NoAttachment}
      />,
    );
    expect(markdownRenders).toBe(1);
    rerender(
      <MessageRow
        message={{ ...message, payload: { text: "changed" } }}
        mine={false}
        showSeparator={false}
        regenPlan={null}
        highlighted={false}
        regenBusy={false}
        canRegenerate={true}
        copied={false}
        regenConfirmPlan={null}
        undecryptable={false}
        onAskRegenerate={noop}
        onCopyMessage={noop}
        onRegenerateFrom={noop}
        onCancelRegenerate={noop}
        AttachmentPreview={NoAttachment}
        AudioBubble={NoAttachment}
      />,
    );
    expect(markdownRenders).toBe(2);
  });
});

describe("MessageRow P1-4：降噪", () => {
  const base = {
    showSeparator: false,
    regenPlan: null,
    highlighted: false,
    regenBusy: false,
    canRegenerate: true,
    copied: false,
    regenConfirmPlan: null,
    undecryptable: false,
    onAskRegenerate: () => {},
    onCopyMessage: () => {},
    onRegenerateFrom: () => {},
    onCancelRegenerate: () => {},
    AttachmentPreview: NoAttachment,
    AudioBubble: NoAttachment,
  };

  it("用户气泡不再占一整行独立时间，时间退到 title 里供悬停查看", () => {
    const { container } = render(<MessageRow {...base} message={message} mine={true} />);
    expect(container.querySelector("time")).toBeNull();
    const bubble = container.querySelector("[data-message-bubble] > div");
    expect(bubble).toHaveAttribute("title");
    expect(bubble?.className).toContain("rounded-2xl border border-line-soft bg-subtle-3");
  });

  it("助手重答/复制收成消息底部水平 ui-reveal 微操作条（不再是右侧竖列）", () => {
    const { container } = render(<MessageRow {...base} message={message} mine={false} />);
    const copy = screen.getByLabelText("复制消息");
    const bar = copy.parentElement;
    expect(bar?.className).toContain("ui-reveal");
    expect(bar?.className).toContain("flex items-center gap-1");
    expect(bar?.className).not.toContain("flex-col");
    expect(container.querySelector("[data-message-bubble] [aria-label='复制消息']")).not.toBeNull();
  });
});
