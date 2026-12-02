import { render, screen } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ContextMeter, resetContextWarnAnnouncementsForTest } from "./ContextMeter.js";
import { useIslandStore } from "../store/island.js";
import { useUiStore } from "../store/ui.js";

describe("上下文用量指示（d.187）", () => {
  beforeEach(() => {
    useIslandStore.getState().resetForTests();
    resetContextWarnAnnouncementsForTest();
    useUiStore.setState({ activeConversationId: "c1" });
  });

  afterEach(() => {
    useIslandStore.getState().resetForTests();
  });

  it("安静档整个不渲染（短对话里加一行数字是噪音）", () => {
    const { container } = render(<ContextMeter used={300} budget={25_000} />);
    expect(container).toBeEmptyDOMElement();
    expect(useIslandStore.getState().activities).toHaveLength(0);
  });

  it("正常档显示用量与百分比，且是 status 而不是 alert", () => {
    render(<ContextMeter used={12_400} budget={25_900} />);
    const meter = screen.getByRole("status", { name: "上下文用量" });
    expect(meter).toHaveTextContent("上下文 ≈ 12.4K / 25.9K（48%）");
    expect(meter).not.toHaveAttribute("role", "alert");
  });

  it("接近上限时说明后台会自动整理，配色切到警告色", () => {
    render(<ContextMeter used={20_500} budget={25_000} />);
    const meter = screen.getByRole("status", { name: "上下文用量" });
    // d.02 §3.3：压缩已后台静默进行，不再让用户手动发 /compact。
    expect(meter).toHaveTextContent("将在后台自动整理早期记忆");
    expect(meter.className).toContain("text-warn");
  });

  it("超过预算时说明下一轮会压缩，配色切到危险色", () => {
    render(<ContextMeter used={26_000} budget={25_000} />);
    const meter = screen.getByRole("status", { name: "上下文用量" });
    expect(meter).toHaveTextContent("下一轮会压缩早期内容");
    expect(meter.className).toContain("text-danger");
  });
  it("校准过就在 title 里说清楚（d.215）：别让用户把修正过的数字当朴素估算", () => {
    render(<ContextMeter used={12_400} budget={25_900} calibrated />);
    const meter = screen.getByRole("status", { name: "上下文用量" });
    expect(meter.getAttribute("title")).toContain("真实提示 token 校准");
    expect(meter).toHaveTextContent("上下文 ≈ 12.4K / 25.9K（48%）");
  });

  it("跨过 80% 时向灵动岛递一次上下文提醒（8 秒自散）", () => {
    render(<ContextMeter used={20_500} budget={25_000} />);
    const activities = useIslandStore.getState().activities;
    expect(activities).toHaveLength(1);
    expect(activities[0]).toMatchObject({
      kind: "context-warn",
      conversationId: "c1",
      level: "warn",
      ttlMs: 8000,
      priority: 3,
    });
  });

  it("同一档位刷新不重复提醒，跨到下一档才再抬手一次", () => {
    const { rerender } = render(<ContextMeter used={20_500} budget={25_000} />);
    const firstCreatedAt = useIslandStore.getState().activities[0]?.createdAt;
    rerender(<ContextMeter used={21_000} budget={25_000} />);
    expect(useIslandStore.getState().activities).toHaveLength(1);
    expect(useIslandStore.getState().activities[0]?.createdAt).toBe(firstCreatedAt);
    rerender(<ContextMeter used={26_000} budget={25_000} />);
    expect(useIslandStore.getState().activities[0]).toMatchObject({ kind: "context-warn", level: "full" });
  });
});