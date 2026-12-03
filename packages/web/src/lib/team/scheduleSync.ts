/**
 * 本人日程脱敏实时同步引擎：
 *
 * - 隐私铁律：绝不上传日程标题、地点、来源、摘要或待办正文，只提取合并后的 `[startMs, endMs]` 忙碌时间戳；
 * - 实时响应：监听 `useScheduleStore` 的任何增删改/完成/课表导入，250ms 防抖 + 单飞串行队列（trailing resync），
 *   配合递增 `revision` 确保多人/多端并发下既零冗余请求、又绝不丢失最新修改。
 */
import { resolveScheduleCategory } from "../blueprint/scheduleEngine.js";
import { syncMyBusySchedule } from "../v2Api.js";
import { useAuthStore } from "../../store/auth.js";
import { useScheduleStore, type TimelineEvent } from "../../store/schedule.js";
import { useTeamAvailabilityStore } from "../../store/teamAvailability.js";

export interface BusyInterval {
  startMs: number;
  endMs: number;
}

/**
 * 从本地日程列表中提取未来协调窗口（默认今天起 30 天）内的纯忙碌时间段，
 * 并在本地合并重叠/相邻区间，最大限度减少体积与保护隐私。
 */
export function extractDesensitizedBusyIntervals(
  events: readonly TimelineEvent[],
  nowMs = Date.now(),
  windowDays = 30,
): BusyInterval[] {
  const startDate = new Date(nowMs);
  startDate.setHours(0, 0, 0, 0);
  const windowStartMs = startDate.getTime();
  const windowEndMs = windowStartMs + Math.max(1, windowDays) * 86_400_000;

  const raw: BusyInterval[] = [];
  for (const ev of events) {
    if (ev.scope !== "personal" && ev.scope !== "team") continue;
    if (ev.status !== "confirmed" || ev.done) continue;
    if (ev.allDay) continue;
    if (resolveScheduleCategory(ev) !== "schedule" && ev.kind === "deadline") continue;
    if (!Number.isFinite(ev.startAtMs) || !Number.isFinite(ev.endAtMs) || ev.endAtMs <= ev.startAtMs) continue;
    if (ev.endAtMs <= windowStartMs || ev.startAtMs >= windowEndMs) continue;

    raw.push({
      startMs: Math.max(windowStartMs, Math.floor(ev.startAtMs)),
      endMs: Math.min(windowEndMs, Math.floor(ev.endAtMs)),
    });
  }

  if (raw.length === 0) return [];
  raw.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
  const merged: BusyInterval[] = [raw[0]!];
  for (let i = 1; i < raw.length; i += 1) {
    const cur = raw[i]!;
    const last = merged[merged.length - 1]!;
    if (cur.startMs <= last.endMs) {
      if (cur.endMs > last.endMs) last.endMs = cur.endMs;
    } else {
      merged.push(cur);
    }
  }
  return merged.slice(0, 2000);
}

export function startScheduleBusyAutoSync(): () => void {
  if (typeof window === "undefined") return () => {};
  let timer: number | null = null;
  let inFlight = false;
  let pendingResync = false;
  let lastFingerprint = "";
  let revision = Math.max(1, Math.floor(Date.now() / 1000));

  const flush = async () => {
    const token = useAuthStore.getState().token;
    if (!token) return;
    if (inFlight) {
      pendingResync = true;
      return;
    }
    const intervals = extractDesensitizedBusyIntervals(useScheduleStore.getState().events);
    const fingerprint = JSON.stringify(intervals);
    if (fingerprint === lastFingerprint && !pendingResync) return;

    inFlight = true;
    pendingResync = false;
    lastFingerprint = fingerprint;
    revision += 1;
    const tzOffsetMin = new Date().getTimezoneOffset();
    const availStore = useTeamAvailabilityStore.getState();
    availStore.setSyncState({ syncStatus: "syncing", lastIntervalCount: intervals.length });

    try {
      const res = await syncMyBusySchedule({ revision, tzOffsetMin, intervals });
      availStore.setSyncState({
        syncStatus: "synced",
        lastSyncedAt: Date.now(),
        lastIntervalCount: intervals.length,
      });
      // 若同步成功后 WS 尚未推回，预热刷新当前所属团队的空闲视图
      for (const tid of res.affectedTeamIds) {
        if (availStore.snapshotsByTeam[tid]) {
          void availStore.loadTeamAvailability(tid);
        }
      }
    } catch {
      // 同步失败时允许下次变化或联网恢复重传
      lastFingerprint = "";
      availStore.setSyncState({ syncStatus: "error" });
    } finally {
      inFlight = false;
      if (pendingResync) {
        pendingResync = false;
        void flush();
      }
    }
  };

  const scheduleSync = () => {
    if (!useAuthStore.getState().token) return;
    const intervals = extractDesensitizedBusyIntervals(useScheduleStore.getState().events);
    const fingerprint = JSON.stringify(intervals);
    if (fingerprint === lastFingerprint) return;
    if (timer !== null) window.clearTimeout(timer);
    timer = window.setTimeout(() => {
      timer = null;
      void flush();
    }, 250);
  };

  const unsubSchedule = useScheduleStore.subscribe(scheduleSync);
  const unsubAuth = useAuthStore.subscribe((state, prev) => {
    if (state.token && state.token !== prev.token) {
      lastFingerprint = "";
      scheduleSync();
    }
  });
  window.addEventListener("online", scheduleSync);
  scheduleSync();

  return () => {
    unsubSchedule();
    unsubAuth();
    window.removeEventListener("online", scheduleSync);
    if (timer !== null) window.clearTimeout(timer);
  };
}
