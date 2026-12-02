import { describe, expect, it } from "vitest";
import type { AgentServerRequest, ThreadId, TurnItem, TurnId, ItemId } from "@heming/shared";
import { mergeResumeSnapshot, takeNewEvents } from "./atomicResume.js";

const threadId = "thread-1" as ThreadId;
const turnId = "turn-1" as TurnId;

const item = (seq: number, text: string): TurnItem => ({
  type: "userMessage",
  itemId: `user:${seq}` as ItemId,
  threadId,
  turnId,
  seq,
  text,
});

const approval = (requestId: string, seq: number): AgentServerRequest => ({
  type: "approval/request",
  threadId,
  turnId,
  seq,
  requestId,
  name: "file_write",
  arguments: "{}",
});

describe("原子重连合并器", () => {
  it("丢掉水位线之前的增量、按 seq 排序并发现空洞", () => {
    const state = mergeResumeSnapshot({
      snapshotItems: [item(4, "d"), item(2, "b"), item(3, "c")],
      pendingApprovals: [],
      lastSeq: 1,
    });
    expect(state.items.map((i) => i.seq)).toEqual([2, 3, 4]);
    expect(state.gaps).toEqual([]);
    const withGap = mergeResumeSnapshot({ snapshotItems: [item(5, "e"), item(2, "b")], pendingApprovals: [], lastSeq: 1 });
    expect(withGap.gaps).toEqual([3, 4]);
  });

  it("挂起审批按 requestId 去重且绝不重复弹卡", () => {
    const state = mergeResumeSnapshot({
      snapshotItems: [],
      pendingApprovals: [approval("r1", 2), approval("r1", 2), approval("r2", 3)],
      lastSeq: 1,
    });
    expect(state.approvals.map((a) => a.requestId)).toEqual(["r1", "r2"]);
  });

  it("增量只收水位线之后，且合并后水位线单调", () => {
    const initial = mergeResumeSnapshot({ snapshotItems: [item(2, "b")], pendingApprovals: [], lastSeq: 1 });
    const next = takeNewEvents(initial, [item(2, "重复"), item(3, "c")]);
    expect(next.fresh.map((i) => i.seq)).toEqual([3]);
    expect(next.state.items.map((i) => i.seq)).toEqual([2, 3]);
    expect(next.state.lastSeq).toBe(3);
    expect(takeNewEvents(next.state, [item(2, "旧")]).fresh).toEqual([]);
  });
});
