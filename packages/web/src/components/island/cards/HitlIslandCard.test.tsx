/**
 * 岛内 HITL 裁决卡的安全行为测试（文档 §4.4 场景二红线）。
 */
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { HitlIslandCard } from "./HitlIslandCard.js";
import type { HitlCall } from "../../../lib/hitl/types.js";
import type { IslandHitlActivity } from "../../../lib/island/types.js";

function call(id: string, name: string, risk: HitlCall["risk"] = "write"): HitlCall {
  return {
    id,
    name,
    argsJson: "{}",
    displayName: name,
    risk,
    summary: null,
    source: "tool",
  } as unknown as HitlCall;
}

function activity(calls: HitlCall[]): IslandHitlActivity {
  return {
    kind: "hitl",
    id: `hitl:r1`,
    priority: 0,
    ttlMs: null,
    createdAt: Date.now(),
    requestId: "r1",
    agentName: "小鸣",
    conversationId: "c1",
    conversationLabel: "改一版首页",
    calls,
    previews: {},
  };
}

describe("HitlIslandCard", () => {
  it("单条调用：给出「允许执行」与「全部拒绝」，默认焦点落在拒绝键", () => {
    render(<HitlIslandCard activity={activity([call("a", "file_write")])} onDecide={() => {}} />);
    expect(screen.getByRole("button", { name: "允许执行" })).toBeInTheDocument();
    const deny = screen.getByRole("button", { name: "全部拒绝" });
    expect(document.activeElement).toBe(deny);
  });

  it("单条调用点「允许执行」只放行这一项", () => {
    const onDecide = vi.fn();
    render(<HitlIslandCard activity={activity([call("a", "file_write")])} onDecide={onDecide} />);
    fireEvent.click(screen.getByRole("button", { name: "允许执行" }));
    expect(onDecide).toHaveBeenCalledWith([{ callId: "a", decision: "allow" }]);
  });

  it("单条调用点「全部拒绝」：deny 且写明来自岛上", () => {
    const onDecide = vi.fn();
    render(<HitlIslandCard activity={activity([call("a", "file_write")])} onDecide={onDecide} />);
    fireEvent.click(screen.getByRole("button", { name: "全部拒绝" }));
    const verdicts = onDecide.mock.calls[0]![0] as Array<{ callId: string; decision: string; reason?: string }>;
    expect(verdicts).toHaveLength(1);
    expect(verdicts[0]).toMatchObject({ callId: "a", decision: "deny" });
    expect(verdicts[0]!.reason).toContain("灵动岛");
  });

  it("多条调用：默认一个都不勾、主按钮禁用，勾选后才放行选中项", () => {
    const onDecide = vi.fn();
    render(<HitlIslandCard activity={activity([call("a", "file_write"), call("b", "file_grep", "read")])} onDecide={onDecide} />);
    const disabled = screen.getByRole("button", { name: "勾选要允许的项" });
    expect(disabled).toBeDisabled();

    fireEvent.click(screen.getByRole("checkbox", { name: "允许「file_write」" }));
    fireEvent.click(screen.getByRole("button", { name: "允许所选（1）" }));
    const verdicts = onDecide.mock.calls[0]![0] as Array<{ callId: string; decision: string }>;
    expect(verdicts).toEqual([
      { callId: "a", decision: "allow" },
      { callId: "b", decision: "deny", reason: expect.stringContaining("灵动岛") },
    ]);
  });

  it("多条调用点「全部拒绝」：一个都不放行", () => {
    const onDecide = vi.fn();
    render(<HitlIslandCard activity={activity([call("a", "file_write"), call("b", "file_patch")])} onDecide={onDecide} />);
    fireEvent.click(screen.getByRole("button", { name: "全部拒绝" }));
    const verdicts = onDecide.mock.calls[0]![0] as Array<{ decision: string }>;
    expect(verdicts.every((verdict) => verdict.decision === "deny")).toBe(true);
  });

  it("主窗审批弹窗已打开时：不提供第二个裁决入口", () => {
    render(
      <HitlIslandCard
        activity={activity([call("a", "file_write")])}
        mainModalBlocking
        onDecide={() => {}}
      />,
    );
    expect(screen.queryByRole("button", { name: "允许执行" })).toBeNull();
    expect(screen.queryByRole("button", { name: "全部拒绝" })).toBeNull();
    expect(screen.getByText(/已在下方的审批弹窗中处理/)).toBeInTheDocument();
  });
});
