import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";
import { RoundLimitHint } from "./RoundLimitHint.js";
import { DEFAULT_MAX_ROUNDS } from "../lib/agentStream.js";

describe("RoundLimitHint（d.167.4.103，REQ-008 文案更新）", () => {
  it("说明这一轮的轮次上限 / 软暂停，而不是只说「到上限了」", () => {
    render(<RoundLimitHint onContinue={() => {}} />);
    const hint = screen.getByRole("status");
    expect(hint).toHaveTextContent(`${DEFAULT_MAX_ROUNDS} 轮工具`);
    expect(hint).toHaveTextContent("连续失败");
    expect(hint).toHaveTextContent("任务可能还没做完");
  });

  it("点「继续再跑 20 轮」调一次 onContinue（续跑是有界窗口，不是重发原提问）", () => {
    const onContinue = vi.fn();
    render(<RoundLimitHint onContinue={onContinue} />);
    fireEvent.click(screen.getByRole("button", { name: "继续再跑 20 轮" }));
    expect(onContinue).toHaveBeenCalledTimes(1);
  });

  it("给了 onDismiss 才有「收起」；收起不触发继续", () => {
    const onContinue = vi.fn();
    const onDismiss = vi.fn();
    render(<RoundLimitHint onContinue={onContinue} onDismiss={onDismiss} />);
    fireEvent.click(screen.getByRole("button", { name: "收起" }));
    expect(onDismiss).toHaveBeenCalledTimes(1);
    expect(onContinue).not.toHaveBeenCalled();
  });

  it("没有 onDismiss 时不渲染「收起」（任务区/嵌入式场景不留死按钮）", () => {
    render(<RoundLimitHint onContinue={() => {}} />);
    expect(screen.queryByRole("button", { name: "收起" })).toBeNull();
  });

  it("是 status 而不是 alert：播报一次、不打断读屏", () => {
    render(<RoundLimitHint onContinue={() => {}} />);
    expect(screen.getByRole("status")).toHaveAttribute("aria-live", "polite");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("预算收口时说「内容太多」而不是「轮次用完」（d.176.4.105）", () => {
    render(<RoundLimitHint reason="budget" onContinue={vi.fn()} />);
    const bar = screen.getByRole("status");
    expect(bar.textContent).toContain("工具返回的内容太多");
    expect(bar.textContent).toContain("预算");
    expect(bar.textContent).not.toContain(`${DEFAULT_MAX_ROUNDS} 轮工具`);
    // 入口不变：仍然是一次点击的有界续跑。
    expect(screen.getByRole("button", { name: "继续再跑 20 轮" })).toBeInTheDocument();
  });
});
