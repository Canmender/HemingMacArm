import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderHook } from "@testing-library/react";
import { useAppPresence } from "./appPresence.js";
import { connectWs } from "./ws.js";
import { useAuthStore } from "../store/auth.js";
import { useIslandStore } from "../store/island.js";
import { useBlueprintStore } from "../store/blueprint.js";

vi.mock("./ws.js", () => ({ connectWs: vi.fn() }));

/**
 * 应用级在场连接：登录后保活一条 WS（只用于服务端 presence），登出/卸载关闭。
 * 团队审计 P1-3 的根因就是「只有开某个会话才建连」，人被团队算成离线。
 */
describe("lib/appPresence", () => {
  const close = vi.fn();

  beforeEach(() => {
    vi.mocked(connectWs).mockReset();
    vi.mocked(connectWs).mockReturnValue({ send: vi.fn(), close } as never);
    close.mockReset();
    useAuthStore.setState({ status: "authed", token: "t1", user: null, error: null });
  });

  it("已登录：建立一条只保活的连接（事件忽略）", () => {
    renderHook(() => useAppPresence());
    expect(connectWs).toHaveBeenCalledTimes(1);
    const handlers = vi.mocked(connectWs).mock.calls[0][0];
    expect(() => handlers.onEvent({ type: "agent_chunk" } as never)).not.toThrow();
  });

  it("团队 P0 信号：推通知并把 team 活动投到灵动岛", () => {
    const upsertActivity = vi.fn();
    useIslandStore.setState({ upsertActivity } as never);
    renderHook(() => useAppPresence());
    const handlers = vi.mocked(connectWs).mock.calls[0][0];
    handlers.onEvent({
      type: "team_signal",
      signal: {
        dedupeKey: "team:task_rejected:t1:k1:now",
        tier: "p0_interrupt",
        kind: "task_rejected",
        teamId: "t1",
        teamName: "产品组",
        taskId: "k1",
        title: "任务被打回",
        summary: "请补充验收结论",
        occurredAt: new Date().toISOString(),
      },
    } as never);
    expect(upsertActivity).toHaveBeenCalledTimes(1);
    expect(upsertActivity.mock.calls[0][0]).toMatchObject({ kind: "team", eventType: "rejected" });
  });

  it("2.0 协同事件：画桌当场校准，撞车与交付在岛上留一句", () => {
    const upsertActivity = vi.fn();
    const applyRealtime = vi.fn();
    useIslandStore.setState({ upsertActivity } as never);
    useBlueprintStore.setState({ applyRealtime } as never);
    renderHook(() => useAppPresence());
    const handlers = vi.mocked(connectWs).mock.calls[0][0];

    handlers.onEvent({
      type: "radar_conflict",
      teamId: "t1",
      conflicts: [{ filePath: "src/a.ts", actors: [{ displayName: "林晚" }] }],
    } as never);
    expect(applyRealtime).toHaveBeenCalledTimes(1);
    expect(upsertActivity).toHaveBeenCalledTimes(1);
    expect(upsertActivity.mock.calls[0][0]).toMatchObject({ eventType: "overdue_urgent" });

    // 静默刷新类不上岛，只校准画桌
    handlers.onEvent({ type: "blueprint_updated", teamId: "t1", kind: "node", entityId: "n1" } as never);
    expect(applyRealtime).toHaveBeenCalledTimes(2);
    expect(upsertActivity).toHaveBeenCalledTimes(1);

    // 实时协作者光标与自由移动同步进入画桌，不上岛打扰
    handlers.onEvent({
      type: "presence_cursor",
      teamId: "t1",
      userId: "u2",
      displayName: "周叙",
      x: 240,
      y: 180,
      mode: "drag",
      nodeId: "n1",
      nodeX: 300,
      nodeY: 220,
    } as never);
    expect(applyRealtime).toHaveBeenCalledTimes(3);
    expect(upsertActivity).toHaveBeenCalledTimes(1);
  });

  it("未登录：不建连；登出后关闭", () => {
    useAuthStore.setState({ status: "idle", token: null, user: null, error: null });
    const first = renderHook(() => useAppPresence());
    expect(connectWs).not.toHaveBeenCalled();
    first.unmount();

    useAuthStore.setState({ status: "authed", token: "t1", user: null, error: null });
    const { unmount } = renderHook(() => useAppPresence());
    expect(connectWs).toHaveBeenCalledTimes(1);
    unmount();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("enabled=false 时不建连（测试/特殊场景可关）", () => {
    renderHook(() => useAppPresence(false));
    expect(connectWs).not.toHaveBeenCalled();
  });
});
