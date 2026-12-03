/**
 * 团队与好友全局联动状态（Social Store）：
 *
 * 把「我的团队 + 团队成员在线态 + 好友列表 + 待处理好友申请」收口成单一真源，
 * 让灵动岛（左岛团队/好友态）、团队与好友浮窗、共创桌成员列表保持实时一致。
 */
import { create } from "zustand";
import type { TeamWorkspaceSnapshot, WorkspaceTeam } from "@heming/shared";
import { fetchWorkspaceTeam, fetchWorkspaceTeams } from "../lib/api.js";
import { friendsApi } from "../lib/v2Api.js";
import type { FriendDTO, FriendRequestDTO } from "../lib/v2Contract.js";
import { useAuthStore } from "./auth.js";

export interface SocialState {
  teams: WorkspaceTeam[];
  teamSnapshots: Record<string, TeamWorkspaceSnapshot>;
  friends: FriendDTO[];
  incoming: FriendRequestDTO[];
  outgoing: FriendRequestDTO[];
  loading: boolean;
  lastSyncedAt: number;

  refreshAll: () => Promise<void>;
  refreshFriendsAndRequests: () => Promise<void>;
  markUserOnline: (userId: string, online: boolean) => void;
  setLocalSnapshot: (snapshot: TeamWorkspaceSnapshot) => void;
  reset: () => void;
}

let inflightAll: Promise<void> | null = null;

function onlyPending(items: FriendRequestDTO[]): FriendRequestDTO[] {
  return items.filter((item) => item.status === "pending");
}

export const useSocialStore = create<SocialState>()((set, get) => ({
  teams: [],
  teamSnapshots: {},
  friends: [],
  incoming: [],
  outgoing: [],
  loading: false,
  lastSyncedAt: 0,

  async refreshAll() {
    const token = useAuthStore.getState().token;
    if (!token) return;
    if (inflightAll) return inflightAll;

    inflightAll = (async () => {
      set({ loading: true });
      try {
        const [teamsRes, friendsRes, reqRes] = await Promise.allSettled([
          fetchWorkspaceTeams(),
          friendsApi.list(),
          friendsApi.requests(),
        ]);

        const nextTeams = teamsRes.status === "fulfilled" ? teamsRes.value.teams : get().teams;
        const nextFriends = friendsRes.status === "fulfilled" ? friendsRes.value.friends : get().friends;
        const nextIncoming = reqRes.status === "fulfilled" ? onlyPending(reqRes.value.incoming) : get().incoming;
        const nextOutgoing = reqRes.status === "fulfilled" ? onlyPending(reqRes.value.outgoing) : get().outgoing;

        const snapshots: Record<string, TeamWorkspaceSnapshot> = { ...get().teamSnapshots };
        if (teamsRes.status === "fulfilled") {
          const settled = await Promise.allSettled(
            nextTeams.map(async (team) => [team.id, await fetchWorkspaceTeam(team.id)] as const),
          );
          const validIds = new Set(nextTeams.map((t) => t.id));
          for (const key of Object.keys(snapshots)) {
            if (!validIds.has(key)) delete snapshots[key];
          }
          for (const item of settled) {
            if (item.status === "fulfilled") {
              const [id, snap] = item.value;
              snapshots[id] = snap;
            }
          }
        }

        set({
          teams: nextTeams,
          teamSnapshots: snapshots,
          friends: nextFriends,
          incoming: nextIncoming,
          outgoing: nextOutgoing,
          lastSyncedAt: Date.now(),
        });
      } finally {
        set({ loading: false });
        inflightAll = null;
      }
    })();

    return inflightAll;
  },

  async refreshFriendsAndRequests() {
    const token = useAuthStore.getState().token;
    if (!token) return;
    const [friendsRes, reqRes] = await Promise.allSettled([
      friendsApi.list(),
      friendsApi.requests(),
    ]);
    set((state) => ({
      friends: friendsRes.status === "fulfilled" ? friendsRes.value.friends : state.friends,
      incoming: reqRes.status === "fulfilled" ? onlyPending(reqRes.value.incoming) : state.incoming,
      outgoing: reqRes.status === "fulfilled" ? onlyPending(reqRes.value.outgoing) : state.outgoing,
      lastSyncedAt: Date.now(),
    }));
  },

  markUserOnline(userId, online) {
    set((state) => {
      const hasFriend = state.friends.some((f) => f.userId === userId && f.online !== online);
      const hasSnapshotHit = Object.values(state.teamSnapshots).some((snap) =>
        snap.members.some((m) => m.user.id === userId && Boolean(m.online) !== online),
      );
      if (!hasFriend && !hasSnapshotHit) return state;

      const nextSnapshots: Record<string, TeamWorkspaceSnapshot> = {};
      for (const [id, snap] of Object.entries(state.teamSnapshots)) {
        nextSnapshots[id] = {
          ...snap,
          members: snap.members.map((m) =>
            m.user.id === userId ? { ...m, online } : m,
          ),
        };
      }
      return {
        friends: state.friends.map((f) => (f.userId === userId ? { ...f, online } : f)),
        teamSnapshots: nextSnapshots,
      };
    });
  },

  setLocalSnapshot(snapshot) {
    set((state) => ({
      teamSnapshots: {
        ...state.teamSnapshots,
        [snapshot.team.id]: snapshot,
      },
    }));
  },

  reset() {
    inflightAll = null;
    set({
      teams: [],
      teamSnapshots: {},
      friends: [],
      incoming: [],
      outgoing: [],
      loading: false,
      lastSyncedAt: 0,
    });
  },
}));
