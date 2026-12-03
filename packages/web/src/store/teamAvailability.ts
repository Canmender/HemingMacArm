/**
 * 团队时间协调实时状态库：
 * - 保存各团队的脱敏全员空闲时段快照（支持 WS 实时推送 + 按需拉取）；
 * - 记录本人日程脱敏同步状态（syncing / synced / error），供灵动岛展示实时脉搏。
 */
import { create } from "zustand";
import { fetchTeamAvailability } from "../lib/v2Api.js";
import type { TeamAvailabilitySnapshotDTO } from "../lib/v2Contract.js";

export type ScheduleSyncStatus = "idle" | "syncing" | "synced" | "error";

export interface TeamAvailabilityState {
  snapshotsByTeam: Record<string, TeamAvailabilitySnapshotDTO>;
  loadingByTeam: Record<string, boolean>;
  errorByTeam: Record<string, string>;
  syncStatus: ScheduleSyncStatus;
  lastSyncedAt: number | null;
  lastIntervalCount: number;
  setSyncState: (patch: Partial<Pick<TeamAvailabilityState, "syncStatus" | "lastSyncedAt" | "lastIntervalCount">>) => void;
  loadTeamAvailability: (
    teamId: string,
    opts?: { date?: string; days?: number; minFreeMin?: number },
  ) => Promise<TeamAvailabilitySnapshotDTO | null>;
  loadAllTeamsAvailability: (
    teamIds: readonly string[],
    opts?: { date?: string; days?: number; minFreeMin?: number },
  ) => Promise<void>;
  applyRealtimeSnapshot: (teamId: string, snapshot?: TeamAvailabilitySnapshotDTO) => void;
  reset: () => void;
}

export const useTeamAvailabilityStore = create<TeamAvailabilityState>((set, get) => ({
  snapshotsByTeam: {},
  loadingByTeam: {},
  errorByTeam: {},
  syncStatus: "idle",
  lastSyncedAt: null,
  lastIntervalCount: 0,

  setSyncState(patch) {
    set(patch);
  },

  async loadTeamAvailability(teamId, opts) {
    if (!teamId) return null;
    set((s) => ({
      loadingByTeam: { ...s.loadingByTeam, [teamId]: true },
      errorByTeam: { ...s.errorByTeam, [teamId]: "" },
    }));
    try {
      const tzOffsetMin = new Date().getTimezoneOffset();
      const snapshot = await fetchTeamAvailability(teamId, {
        days: opts?.days ?? 7,
        minFreeMin: opts?.minFreeMin ?? 30,
        tzOffsetMin,
        ...(opts?.date ? { date: opts.date } : {}),
      });
      set((s) => ({
        snapshotsByTeam: { ...s.snapshotsByTeam, [teamId]: snapshot },
        loadingByTeam: { ...s.loadingByTeam, [teamId]: false },
      }));
      return snapshot;
    } catch (err) {
      set((s) => ({
        loadingByTeam: { ...s.loadingByTeam, [teamId]: false },
        errorByTeam: {
          ...s.errorByTeam,
          [teamId]: err instanceof Error ? err.message : "暂时无法获取团队空闲时间",
        },
      }));
      return null;
    }
  },

  async loadAllTeamsAvailability(teamIds, opts) {
    const unique = [...new Set(teamIds.filter(Boolean))];
    if (unique.length === 0) return;
    await Promise.allSettled(unique.map((id) => get().loadTeamAvailability(id, opts)));
  },

  applyRealtimeSnapshot(teamId, snapshot) {
    if (!teamId) return;
    if (snapshot) {
      const existing = get().snapshotsByTeam[teamId];
      // 若收到的版本号更旧且日期起点一致，忽略防回退
      if (existing && snapshot.version < existing.version && existing.days[0]?.dateKey === snapshot.days[0]?.dateKey) {
        return;
      }
      set((s) => ({
        snapshotsByTeam: { ...s.snapshotsByTeam, [teamId]: snapshot },
        errorByTeam: { ...s.errorByTeam, [teamId]: "" },
      }));
      return;
    }
    void get().loadTeamAvailability(teamId);
  },

  reset() {
    set({
      snapshotsByTeam: {},
      loadingByTeam: {},
      errorByTeam: {},
      syncStatus: "idle",
      lastSyncedAt: null,
      lastIntervalCount: 0,
    });
  },
}));
