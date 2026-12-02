/**
 * 原子重连的本地合并器（doc01 方向一）。
 *
 * 断线时最怕的是「历史里有一条、实时流又推一条」或者「挂起审批在刷新后消失」。
 * 宿主在一次序列锁里返回 `{snapshotItems, pendingApprovals, lastSeq}`；这里把这些
 * 事实合并成一份 UI 可直接渲染的恢复状态，并且严格按 seq 去重：
 *   - seq <= lastSeq 的增量一律丢弃（快照已经包含它们）；
 *   - 快照本身按 seq 升序、同 seq 取后到的（修复覆盖）；
 *   - 挂起审批按 requestId 去重，绝不因为重连重复弹卡。
 *
 * 本模块不碰网络/存储，纯函数，便于把竞态关进单测里。
 */
import type { AgentServerRequest, TurnItem } from "@heming/shared";

export interface ResumeSnapshot {
  snapshotItems: TurnItem[];
  pendingApprovals: AgentServerRequest[];
  lastSeq: number;
}

export interface ResumeState {
  items: TurnItem[];
  approvals: AgentServerRequest[];
  lastSeq: number;
  /** 快照的水位线（合并增量时不能拿当前 lastSeq 当基线，否则会把自己刚收的事件丢掉）。 */
  baselineSeq: number;
  /** 快照里有、但序号不连续（丢了事件）——UI 可以提示「历史不完整」。 */
  gaps: number[];
}

function isTurnItem(value: unknown): value is TurnItem {
  return !!value && typeof value === "object" && typeof (value as TurnItem).seq === "number";
}

export function mergeResumeSnapshot(snapshot: ResumeSnapshot, liveEvents: readonly TurnItem[] = []): ResumeState {
  const bySeq = new Map<number, TurnItem>();
  for (const item of [...snapshot.snapshotItems, ...liveEvents]) {
    if (!isTurnItem(item) || item.seq <= snapshot.lastSeq) continue;
    // 同 seq 后到者覆盖先到者（修复重连窗口里的重复/补丁事件）。
    bySeq.set(item.seq, item);
  }
  const items = [...bySeq.values()].sort((a, b) => a.seq - b.seq);

  const approvals: AgentServerRequest[] = [];
  const seen = new Set<string>();
  for (const request of snapshot.pendingApprovals ?? []) {
    if (!request || typeof request.requestId !== "string") continue;
    if (seen.has(request.requestId)) continue;
    seen.add(request.requestId);
    approvals.push(request);
  }
  approvals.sort((a, b) => a.seq - b.seq);

  const gaps: number[] = [];
  for (let i = 1; i < items.length; i += 1) {
    if (items[i].seq > items[i - 1].seq + 1) {
      for (let missing = items[i - 1].seq + 1; missing < items[i].seq; missing += 1) gaps.push(missing);
    }
  }

  const maxSeq = items.reduce((max, item) => Math.max(max, item.seq), snapshot.lastSeq);
  return { items, approvals, lastSeq: maxSeq, baselineSeq: snapshot.lastSeq, gaps };
}

/** 增量到达时只放 seq 严格大于当前水位线的事件，避免重连窗口内重复推送。 */
export function takeNewEvents(state: ResumeState, events: readonly TurnItem[]): { state: ResumeState; fresh: TurnItem[] } {
  const fresh = events.filter((e) => isTurnItem(e) && e.seq > state.lastSeq);
  if (fresh.length === 0) return { state, fresh: [] };
  return {
    state: mergeResumeSnapshot(
      { snapshotItems: state.items, pendingApprovals: state.approvals, lastSeq: state.baselineSeq },
      fresh,
    ),
    fresh,
  };
}
