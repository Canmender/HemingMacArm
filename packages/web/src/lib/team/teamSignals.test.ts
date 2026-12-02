import { describe, expect, it, vi } from "vitest";
import type { PushInput } from "../../store/notifications.js";
import { toIslandActivity } from "./teamIslandAdapter.js";
import {
  handleTeamSignal,
  normalizeTeamSignal,
  subscribeTeamSignals,
  toTeamIslandSignal,
  type TeamIslandSignal,
} from "./teamSignals.js";

const baseSignal = {
  dedupeKey: "team:task_rejected:t1:t1",
  tier: "p0_interrupt",
  kind: "task_rejected",
  teamId: "tm1",
  teamName: "核心组",
  taskId: "t1",
  actorName: "组长",
  title: "任务被打回：补齐单测证据",
  summary: "补充单测证据",
  occurredAt: "2026-11-24T12:00:00.000Z",
} as const;

const event = (signal: unknown = baseSignal) => ({ type: "team_signal", signal });

describe("teamSignals 客户端路由（文档02 §5.1）", () => {
  it("只接受合法的 team_signal WS 载荷", () => {
    expect(normalizeTeamSignal(event())).toEqual(baseSignal);
    expect(normalizeTeamSignal({ type: "message_new" })).toBeNull();
    expect(normalizeTeamSignal({ type: "team_signal", signal: { ...baseSignal, title: "" } })).toBeNull();
  });

  it("p0/p1 进通知中心，岛内动作按 kind 本地生成", () => {
    const pushed: PushInput[] = [];
    const islands: ReturnType<typeof toIslandActivity>[] = [];
    const got = handleTeamSignal(event(), {
      push: (input) => {
        pushed.push(input);
        return "ntf-1";
      },
      publishIsland: (activity) => islands.push(activity),
    });
    expect(got?.primaryAction).toEqual({ type: "open_task", label: "看打回原因" });
    expect(pushed).toEqual([
      expect.objectContaining({
        kind: "team",
        key: baseSignal.dedupeKey,
        title: baseSignal.title,
        body: baseSignal.summary,
        teamId: "tm1",
        taskId: "t1",
      }),
    ]);
    expect(islands).toHaveLength(1);
    expect(islands[0]).toMatchObject({
      id: baseSignal.dedupeKey,
      kind: "team",
      priority: 1,
      ttlMs: 6000,
      eventType: "rejected",
      taskId: "t1",
    });
  });

  it("重复信号被 store.push 的去重挡住时不再弹岛", () => {
    const islands: unknown[] = [];
    handleTeamSignal(event(), { push: () => null, publishIsland: (a) => islands.push(a) });
    expect(islands).toHaveLength(0);
  });

  it("p2_silent 不进通知中心、不触达岛，但仍触发页面静默刷新", () => {
    const push = vi.fn(() => "ntf-x");
    const publishIsland = vi.fn();
    const listener = vi.fn();
    const stop = subscribeTeamSignals(listener);
    const signal = { ...baseSignal, tier: "p2_silent", kind: "task_commented" } as const;
    const got = handleTeamSignal(event(signal), { push, publishIsland });
    expect(got?.tier).toBe("p2_silent");
    expect(push).not.toHaveBeenCalled();
    expect(publishIsland).not.toHaveBeenCalled();
    expect(listener).toHaveBeenCalledWith(signal);
    stop();
    handleTeamSignal(event(), { push });
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("岛契约按文档02映射 eventType，并保留脱敏文案", () => {
    const cases: [TeamIslandSignal["kind"], string][] = [
      ["task_assigned_urgent", "assigned"],
      ["task_nudged", "overdue_urgent"],
      ["review_pending_digest", "review_pending"],
      ["join_requested", "assigned"],
    ];
    for (const [kind, eventType] of cases) {
      const island = toIslandActivity(toTeamIslandSignal({ ...baseSignal, kind }));
      if (island.kind !== "team") throw new Error("团队信号必须映射为 team 岛活动");
      expect(island.eventType).toBe(eventType);
      expect(island.title).toBe(baseSignal.title);
      expect(island.summary).toBe(baseSignal.summary);
    }
  });
});
