/**
 * 「团队与好友」浮窗：建团队、搜人加好友、处理好友申请、把好友拉进团队。
 *
 * 三件事放在一张纸卡里，按 A / B / C 三段从上往下读：
 * A 我的团队（列队、内联建队）、B 好友（搜人、加好友、好友列表）、C 待处理（进出申请）。
 *
 * 没有私聊——契约里好友只承担「找人 / 拉进团队」两件事，这里也不做消息入口。
 * 所有请求都走 `useEffect` + 取消标志或序号守卫；失败只落一行内联提示，不抛白屏。
 */
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import type { TeamMemberRole, TeamWorkspaceSnapshot, WorkspaceTeam } from "@heming/shared";

import {
  createWorkspaceTeam,
  fetchWorkspaceTeam,
  fetchWorkspaceTeams,
  updateWorkspaceMemberRole,
} from "../../../lib/api.js";
import { friendsApi } from "../../../lib/v2Api.js";
import type { FriendDTO, FriendRequestDTO, UserBriefDTO } from "../../../lib/v2Contract.js";
import { useBlueprintStore } from "../../../store/blueprint.js";
import { useAuthStore } from "../../../store/auth.js";
import { useSocialStore } from "../../../store/social.js";
import { teamRoleText } from "../../../lib/team/roles.js";
import { ModalFrame } from "./ModalFrame.js";
import { shortError } from "./errors.js";

export interface TeamAndFriendsModalProps {
  onClose: () => void;
  /** 当前团队；缺省读 `useBlueprintStore` 里的 teamId。 */
  teamId?: string;
  /** 新建团队成功后的回调：外壳可以据此切到新团队。 */
  onSelectTeam?: (team: WorkspaceTeam) => void;
}

type LoadState = "idle" | "loading" | "ready" | "error";
type Notice = { tone: "ok" | "error"; text: string } | null;

export function TeamAndFriendsModal({ onClose, teamId, onSelectTeam }: TeamAndFriendsModalProps) {
  const storeTeamId = useBlueprintStore((state) => state.teamId);
  const currentUserId = useAuthStore((state) => state.user?.id ?? null);
  const activeTeamId = teamId ?? storeTeamId;

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const [notice, setNotice] = useState<Notice>(null);

  /* ── A. 我的团队 ───────────────────────────────────────────────── */

  const [teams, setTeams] = useState<WorkspaceTeam[]>([]);
  const [teamSnapshots, setTeamSnapshots] = useState<Record<string, TeamWorkspaceSnapshot>>({});
  const [memberCounts, setMemberCounts] = useState<Record<string, number | null>>({});
  const [teamsState, setTeamsState] = useState<LoadState>("loading");
  const [teamsError, setTeamsError] = useState("");
  const [teamsReloadKey, setTeamsReloadKey] = useState(0);

  const [teamName, setTeamName] = useState("");
  const [teamGoal, setTeamGoal] = useState("");
  const [creatingTeam, setCreatingTeam] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setTeamsState("loading");
    setTeamsError("");
    void (async () => {
      try {
        const list = await fetchWorkspaceTeams();
        if (cancelled) return;
        setTeams(list.teams);
        setTeamsState("ready");
        const loaded = await Promise.all(
          list.teams.map(async (team) => {
            try {
              return [team.id, await fetchWorkspaceTeam(team.id)] as const;
            } catch {
              return [team.id, null] as const;
            }
          }),
        );
        if (cancelled) return;
        const snapshots: Record<string, TeamWorkspaceSnapshot> = {};
        const counts: Record<string, number | null> = {};
        for (const [id, snapshot] of loaded) {
          if (snapshot) snapshots[id] = snapshot;
          counts[id] = snapshot?.members.length ?? null;
        }
        setTeamSnapshots(snapshots);
        setMemberCounts(counts);
      } catch (error) {
        if (cancelled) return;
        setTeamsState("error");
        setTeamsError(shortError(error, "团队列表没读到，稍后再试。"));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [teamsReloadKey]);

  /** 建队成功后「回调选中」：外壳传了回调就交出去，这里只负责刷新列表。 */
  const submitTeam = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const name = teamName.trim();
    if (!name) {
      setNotice({ tone: "error", text: "先给团队起个名字。" });
      return;
    }
    setCreatingTeam(true);
    try {
      const snapshot = await createWorkspaceTeam({ name, goal: teamGoal.trim() || undefined });
      if (!mountedRef.current) return;
      setTeamName("");
      setTeamGoal("");
      setTeamsReloadKey((key) => key + 1);
      useSocialStore.getState().setLocalSnapshot(snapshot);
      void useSocialStore.getState().refreshAll();
      setNotice({ tone: "ok", text: `团队「${snapshot.team.name}」建好了，可以回桌面开始画了。` });
      onSelectTeam?.(snapshot.team);
    } catch (error) {
      if (!mountedRef.current) return;
      setNotice({ tone: "error", text: shortError(error, "团队没建成，稍后再试。") });
    } finally {
      if (mountedRef.current) setCreatingTeam(false);
    }
  };

  /* ── B / C. 好友与申请 ─────────────────────────────────────────── */

  const [friends, setFriends] = useState<FriendDTO[]>([]);
  const [friendsState, setFriendsState] = useState<LoadState>("loading");
  const [friendsError, setFriendsError] = useState("");

  const [incoming, setIncoming] = useState<FriendRequestDTO[]>([]);
  const [outgoing, setOutgoing] = useState<FriendRequestDTO[]>([]);
  const [requestsState, setRequestsState] = useState<LoadState>("loading");
  const [requestsError, setRequestsError] = useState("");

  const refreshFriends = useCallback(async () => {
    try {
      const result = await friendsApi.list();
      if (!mountedRef.current) return;
      setFriends(result.friends);
      setFriendsError("");
      setFriendsState("ready");
    } catch (error) {
      if (!mountedRef.current) return;
      setFriendsState("error");
      setFriendsError(shortError(error, "好友列表没读到，稍后再试。"));
    }
  }, []);

  const refreshRequests = useCallback(async () => {
    try {
      const result = await friendsApi.requests();
      if (!mountedRef.current) return;
      setIncoming(result.incoming.filter((item) => item.status === "pending"));
      setOutgoing(result.outgoing.filter((item) => item.status === "pending"));
      setRequestsError("");
      setRequestsState("ready");
    } catch (error) {
      if (!mountedRef.current) return;
      setRequestsState("error");
      setRequestsError(shortError(error, "好友申请没读到，稍后再试。"));
    }
  }, []);

  useEffect(() => {
    void refreshFriends();
    void refreshRequests();
  }, [refreshFriends, refreshRequests]);

  useEffect(() => {
    const onSocialUpdated = () => {
      void refreshFriends();
      void refreshRequests();
      setTeamsReloadKey((key) => key + 1);
    };
    window.addEventListener("heming:social-updated", onSocialUpdated);
    return () => window.removeEventListener("heming:social-updated", onSocialUpdated);
  }, [refreshFriends, refreshRequests]);

  /* 搜索：回车立刻搜，停手 250ms 再搜；旧请求的回包按序号丢弃。 */
  const [query, setQuery] = useState("");
  const [searchResults, setSearchResults] = useState<UserBriefDTO[]>([]);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState("");
  const searchSeq = useRef(0);
  const debounceRef = useRef<number | null>(null);

  const runSearch = useCallback(async (keyword: string) => {
    const text = keyword.trim();
    const seq = searchSeq.current + 1;
    searchSeq.current = seq;
    if (!text) {
      setSearchResults([]);
      setSearchError("");
      setSearching(false);
      return;
    }
    setSearching(true);
    setSearchError("");
    try {
      const result = await friendsApi.search(text);
      if (seq !== searchSeq.current || !mountedRef.current) return;
      setSearchResults(result.users);
    } catch (error) {
      if (seq !== searchSeq.current || !mountedRef.current) return;
      setSearchResults([]);
      setSearchError(shortError(error, "搜索没成功，稍后再试。"));
    } finally {
      if (seq === searchSeq.current && mountedRef.current) setSearching(false);
    }
  }, []);

  useEffect(() => {
    if (debounceRef.current !== null) {
      window.clearTimeout(debounceRef.current);
      debounceRef.current = null;
    }
    if (!query.trim()) {
      searchSeq.current += 1;
      setSearchResults([]);
      setSearching(false);
      setSearchError("");
      return;
    }
    debounceRef.current = window.setTimeout(() => {
      debounceRef.current = null;
      void runSearch(query);
    }, 250);
    return () => {
      if (debounceRef.current !== null) {
        window.clearTimeout(debounceRef.current);
        debounceRef.current = null;
      }
    };
  }, [query, runSearch]);

  const [note, setNote] = useState("");
  const [addingId, setAddingId] = useState<string | null>(null);
  const [requestedIds, setRequestedIds] = useState<Set<string>>(() => new Set());

  const addFriend = async (user: UserBriefDTO) => {
    setAddingId(user.id);
    try {
      await friendsApi.request(user.id, note.trim() || undefined);
      if (!mountedRef.current) return;
      setRequestedIds((prev) => new Set(prev).add(user.id));
      setNote("");
      setNotice({ tone: "ok", text: `已向 ${user.displayName} 递出好友申请，等对方回应。` });
      await Promise.all([refreshRequests(), refreshFriends()]);
    } catch (error) {
      if (!mountedRef.current) return;
      setNotice({ tone: "error", text: shortError(error, "好友申请没发出去，稍后再试。") });
    } finally {
      if (mountedRef.current) setAddingId(null);
    }
  };

  /* 邀请入队：明确声明目标团队；若拥有多个团队则可切换目标团队，已是成员则标明「已在队中」。 */
  const currentTeam = teams.find((team) => team.id === activeTeamId) ?? null;
  const ownedTeams = teams.filter((team) => Boolean(currentUserId && team.ownerId === currentUserId));
  const [selectedInviteTeamId, setSelectedInviteTeamId] = useState<string>("");
  useEffect(() => {
    if (selectedInviteTeamId && ownedTeams.some((team) => team.id === selectedInviteTeamId)) return;
    const preferred = (currentTeam && currentTeam.ownerId === currentUserId ? currentTeam : ownedTeams[0]) ?? currentTeam ?? teams[0];
    if (preferred) setSelectedInviteTeamId(preferred.id);
  }, [currentTeam, currentUserId, ownedTeams, selectedInviteTeamId, teams]);

  const inviteTarget = teams.find((team) => team.id === selectedInviteTeamId) ?? currentTeam ?? teams[0] ?? null;
  const currentSnapshot = currentTeam ? teamSnapshots[currentTeam.id] : undefined;
  const currentMembership = currentSnapshot?.members.find((member) => member.user.id === currentUserId);
  const canManageMembers = Boolean(currentTeam && currentUserId && currentTeam.ownerId === currentUserId);
  const inviteTargetSnapshot = inviteTarget ? teamSnapshots[inviteTarget.id] : undefined;
  const canManageInviteTarget = Boolean(
    inviteTarget && currentUserId && (inviteTargetSnapshot?.team.ownerId ?? inviteTarget.ownerId) === currentUserId,
  );
  const [invitingId, setInvitingId] = useState<string | null>(null);
  const [roleUpdatingId, setRoleUpdatingId] = useState<string | null>(null);

  const changeMemberRole = async (userId: string, role: Exclude<TeamMemberRole, "owner">) => {
    if (!currentTeam) return;
    setRoleUpdatingId(userId);
    try {
      const snapshot = await updateWorkspaceMemberRole(currentTeam.id, userId, role);
      if (!mountedRef.current) return;
      setTeamSnapshots((prev) => ({ ...prev, [currentTeam.id]: snapshot }));
      setMemberCounts((prev) => ({ ...prev, [currentTeam.id]: snapshot.members.length }));
      useSocialStore.getState().setLocalSnapshot(snapshot);
      const member = snapshot.members.find((item) => item.user.id === userId);
      setNotice({
        tone: "ok",
        text: `${member?.user.displayName ?? "该成员"}已设为${role === "manager" ? "管理者" : "成员"}。`,
      });
    } catch (error) {
      if (!mountedRef.current) return;
      setNotice({ tone: "error", text: shortError(error, "成员角色没改成功，稍后再试。") });
    } finally {
      if (mountedRef.current) setRoleUpdatingId(null);
    }
  };

  const inviteFriend = async (friend: FriendDTO) => {
    if (!inviteTarget) return;
    setInvitingId(friend.userId);
    try {
      await friendsApi.inviteToTeam(inviteTarget.id, friend.userId);
      if (!mountedRef.current) return;
      setNotice({ tone: "ok", text: `已邀请 ${friend.displayName} 加入 ${inviteTarget.name}。` });
      setTeamsReloadKey((key) => key + 1);
      await refreshFriends();
      void useSocialStore.getState().refreshAll();
      if (inviteTarget.id === useBlueprintStore.getState().teamId) {
        void useBlueprintStore.getState().refreshMembers?.();
      }
    } catch (error) {
      if (!mountedRef.current) return;
      setNotice({ tone: "error", text: shortError(error, `没能邀请 ${friend.displayName}，稍后再试。`) });
    } finally {
      if (mountedRef.current) setInvitingId(null);
    }
  };

  /* 删好友：第一下只是亮出确认，第二下才真的删。 */
  const [confirmRemoveId, setConfirmRemoveId] = useState<string | null>(null);
  const [removingId, setRemovingId] = useState<string | null>(null);

  const removeFriend = async (friend: FriendDTO) => {
    setRemovingId(friend.userId);
    try {
      await friendsApi.remove(friend.userId);
      if (!mountedRef.current) return;
      setConfirmRemoveId(null);
      setNotice({ tone: "ok", text: `已把 ${friend.displayName} 从好友里去掉。` });
      await Promise.all([refreshFriends(), refreshRequests()]);
      void useSocialStore.getState().refreshFriendsAndRequests();
    } catch (error) {
      if (!mountedRef.current) return;
      setNotice({ tone: "error", text: shortError(error, "没删掉，稍后再试。") });
    } finally {
      if (mountedRef.current) setRemovingId(null);
    }
  };

  const [reviewingId, setReviewingId] = useState<string | null>(null);

  const reviewRequest = async (request: FriendRequestDTO, decision: "accept" | "reject") => {
    setReviewingId(request.id);
    try {
      await friendsApi.review(request.id, decision);
      if (!mountedRef.current) return;
      // 立即从待处理列表移除，避免刷新空档残留旧申请
      setIncoming((prev) => prev.filter((item) => item.id !== request.id));
      if (decision === "accept") {
        setOutgoing((prev) => prev.filter((item) => item.toUserId !== request.fromUserId));
      }
      setNotice({
        tone: "ok",
        text: decision === "accept" ? `已同意 ${request.fromDisplayName} 的好友申请。` : `已拒绝 ${request.fromDisplayName} 的申请。`,
      });
      await Promise.all(decision === "accept" ? [refreshRequests(), refreshFriends()] : [refreshRequests()]);
      void useSocialStore.getState().refreshFriendsAndRequests();
    } catch (error) {
      if (!mountedRef.current) return;
      setNotice({ tone: "error", text: shortError(error, "这项申请没处理成功，稍后再试。") });
    } finally {
      if (mountedRef.current) setReviewingId(null);
    }
  };

  const canInvite = inviteTarget !== null && canManageInviteTarget;
  const onlineFriendCount = friends.filter((friend) => friend.online).length;
  const sortedFriends = [...friends].sort((a, b) =>
    Number(Boolean(b.online)) - Number(Boolean(a.online)) ||
    (a.displayName || a.username).localeCompare(b.displayName || b.username, "zh-Hans-CN"),
  );

  return (
    <ModalFrame
      eyebrow="团队"
      title="团队与好友"
      size="wide"
      onClose={onClose}
    >
      {notice ? (
        <p className={`vm-notice vm-notice--${notice.tone}`} role="status">
          {notice.text}
        </p>
      ) : null}

      {/* A. 我的团队 */}
      <section className="vm-section" aria-labelledby="vm-team-heading">
        <div className="vm-section__head">
          <h3 id="vm-team-heading" className="vm-section__title">
            我的团队
          </h3>
        </div>

        {teamsState === "loading" ? <p className="vm-empty">正在读团队列表…</p> : null}
        {teamsState === "error" ? (
          <p className="vm-notice vm-notice--error" role="status">
            {teamsError}
          </p>
        ) : null}
        {teamsState === "ready" && teams.length === 0 ? (
          <p className="vm-empty">还没有团队</p>
        ) : null}

        <ul className="vm-list" aria-label="团队列表">
          {teams.map((team) => {
            const isCurrent = team.id === activeTeamId;
            const count = memberCounts[team.id];
            const role = teamSnapshots[team.id]?.members.find(
              (member) => member.user.id === currentUserId,
            )?.role;
            return (
              <li key={team.id}>
                <button
                  type="button"
                  className="vm-team-row"
                  aria-current={isCurrent ? "true" : undefined}
                  aria-label={`切换到团队 ${team.name}`}
                  onClick={() => {
                    if (isCurrent) return;
                    if (onSelectTeam) onSelectTeam(team);
                    else void useBlueprintStore.getState().switchTeam(team.id);
                  }}
                >
                  <span className="vm-row__main">
                    <span className="vm-name">
                      {team.name}
                      {isCurrent ? (
                        <span className="vm-badge" aria-label="当前团队">
                          当前
                        </span>
                      ) : null}
                      <span className={`vm-badge${role === "member" || !role ? " vm-badge--quiet" : ""}`}>
                        {teamRoleText(team, currentUserId, role)}
                      </span>
                    </span>
                    <span className="vm-meta">{team.goal?.trim() || "还没有写目标"}</span>
                  </span>
                  <span className="vm-meta">
                    {typeof count === "number" ? `${count} 位成员` : "成员数未知"}
                  </span>
                </button>
              </li>
            );
          })}
        </ul>

        {currentTeam ? (
          <div className="vm-card vm-card--flat vm-team-members" aria-label={`${currentTeam.name} 团队成员`}>
            <div className="vm-section__head">
              <h4 className="vm-section__title">团队成员与管理者</h4>
              <span className="vm-section__hint">
                {currentMembership
                  ? `我的身份：${teamRoleText(currentTeam, currentUserId, currentMembership.role)}`
                  : "正在确认身份"}
              </span>
            </div>
            <p className="vm-meta">
              {canManageMembers
                ? "所有者可把成员设为管理者；管理者可以创建和管理任务、在团队画板创建待办。"
                : "只有团队所有者可以调整成员角色。"}
            </p>
            {currentSnapshot ? (
              <ul className="vm-list" aria-label="团队成员与角色">
                {currentSnapshot.members.map((member) => {
                  const roleText = teamRoleText(currentTeam, member.user.id, member.role);
                  return (
                    <li key={member.user.id} className="vm-row">
                      <span className="vm-row__main">
                        <span className="vm-name">
                          <span
                            className={`vm-dot${member.online ? " vm-dot--online" : ""}`}
                            aria-label={member.online ? "在线" : "离线"}
                            role="img"
                          />
                          {member.user.displayName}
                          <span className={`vm-badge${member.role === "member" ? " vm-badge--quiet" : ""}`}>
                            {roleText}
                          </span>
                        </span>
                        <span className="vm-meta">@{member.user.username} · {member.online ? "在线" : "离线"}</span>
                      </span>
                      {canManageMembers && member.role !== "owner" ? (
                        <label className="vm-role-field">
                          <span className="vm-visually-hidden">设置 {member.user.displayName} 的角色</span>
                          <select
                            className="vm-input vm-role-select"
                            aria-label={`设置 ${member.user.displayName} 的角色`}
                            value={member.role}
                            disabled={roleUpdatingId === member.user.id}
                            onChange={(event) => void changeMemberRole(
                              member.user.id,
                              event.target.value as "manager" | "member",
                            )}
                          >
                            <option value="member">成员</option>
                            <option value="manager">管理者</option>
                          </select>
                        </label>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            ) : (
              <p className="vm-empty">成员名单暂时没读到。</p>
            )}
          </div>
        ) : null}

        <form className="vm-card vm-card--flat" onSubmit={submitTeam} aria-label="新建团队">
          <div className="vm-form-grid">
            <label className="vm-field">
              <span>队名</span>
              <input
                className="vm-input"
                value={teamName}
                onChange={(event) => setTeamName(event.target.value)}
                placeholder="输入团队名称"
                maxLength={40}
              />
            </label>
            <label className="vm-field">
              <span>一句话目标（可选）</span>
              <input
                className="vm-input"
                value={teamGoal}
                onChange={(event) => setTeamGoal(event.target.value)}
                placeholder="目标（可选）"
                maxLength={500}
              />
            </label>
          </div>
          <div className="vm-foot">
            <button type="submit" className="vm-btn vm-btn--primary" disabled={creatingTeam}>
              {creatingTeam ? "正在建…" : "建团队"}
            </button>
          </div>
        </form>
      </section>

      {/* B. 好友 */}
      <section className="vm-section" aria-labelledby="vm-friends-heading">
        <div className="vm-section__head">
          <h3 id="vm-friends-heading" className="vm-section__title">
            好友
          </h3>
          <span className="vm-section__hint">{friends.length} 位好友 · {onlineFriendCount} 位在线</span>
        </div>

        <div className="vm-inline">
          <label className="vm-field vm-field--grow">
            <span className="vm-visually-hidden">按名字或账号搜索</span>
            <input
              className="vm-input"
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key !== "Enter") return;
                event.preventDefault();
                if (debounceRef.current !== null) {
                  window.clearTimeout(debounceRef.current);
                  debounceRef.current = null;
                }
                void runSearch(query);
              }}
              placeholder="输入名字或账号，回车搜索"
              aria-label="按名字或账号搜索好友"
            />
          </label>
          <label className="vm-field vm-field--grow">
            <span className="vm-visually-hidden">好友申请备注</span>
            <input
              className="vm-input"
              value={note}
              onChange={(event) => setNote(event.target.value)}
              placeholder="附一句备注（可选）"
              aria-label="好友申请备注"
              maxLength={120}
            />
          </label>
        </div>

        {searching ? <p className="vm-empty" role="status">正在搜…</p> : null}
        {searchError ? (
          <p className="vm-notice vm-notice--error" role="status">
            {searchError}
          </p>
        ) : null}
        {!searching && !searchError && query.trim() && searchResults.length === 0 ? (
          <p className="vm-empty">没搜到这个人，换个名字或少打几个字试试。</p>
        ) : null}

        {searchResults.length > 0 ? (
          <ul className="vm-list" aria-label="搜索结果">
            {searchResults.map((user) => {
              const alreadyRequested = requestedIds.has(user.id);
              const relation = user.relation ?? (alreadyRequested ? "outgoing_pending" : "none");
              const relationLabel = relation === "friend"
                ? "已是好友"
                : relation === "outgoing_pending"
                  ? "已递出申请"
                  : relation === "incoming_pending"
                    ? "待你同意"
                    : addingId === user.id
                      ? "正在递…"
                      : "加好友";
              return (
                <li key={user.id} className="vm-row">
                  <span className="vm-row__main">
                    <span className="vm-name">
                      {user.online ? <span className="vm-dot vm-dot--online" role="img" aria-label="在线" /> : null}
                      {user.displayName || user.username}
                    </span>
                    <span className="vm-meta">
                      @{user.username}
                      {relation !== "none" ? ` · ${relationLabel}` : ""}
                    </span>
                  </span>
                  <button
                    type="button"
                    className="vm-btn vm-btn--small"
                    onClick={() => void addFriend(user)}
                    disabled={relation !== "none" || addingId === user.id}
                    aria-label={relation === "none" ? `加 ${user.displayName || user.username} 为好友` : relationLabel}
                  >
                    {relationLabel}
                  </button>
                </li>
              );
            })}
          </ul>
        ) : null}

        <div className="vm-section__head">
          <h4 className="vm-section__title">好友列表</h4>
          {inviteTarget ? (
            ownedTeams.length > 1 ? (
              <label className="vm-inline" style={{ marginLeft: "auto", gap: 6, alignItems: "center" }}>
                <span className="vm-meta">邀请入队目标：</span>
                <select
                  className="vm-input vm-role-select"
                  aria-label="选择邀请加入的目标团队"
                  value={inviteTarget.id}
                  onChange={(event) => setSelectedInviteTeamId(event.target.value)}
                >
                  {ownedTeams.map((team) => (
                    <option key={team.id} value={team.id}>
                      {team.name}
                    </option>
                  ))}
                </select>
              </label>
            ) : (
              <span className="vm-section__hint" style={{ marginLeft: "auto" }}>
                {canInvite ? `邀请目标：「${inviteTarget.name}」` : `当前团队「${inviteTarget.name}」· 仅所有者可邀请`}
              </span>
            )
          ) : null}
        </div>

        {friendsState === "loading" ? <p className="vm-empty">正在读好友列表…</p> : null}
        {friendsError ? (
          <p className="vm-notice vm-notice--error" role="status" style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
            <span>{friendsError}</span>
            <button
              type="button"
              className="vm-btn vm-btn--small"
              onClick={() => {
                setFriendsState("loading");
                setFriendsError("");
                void refreshFriends();
                void refreshRequests();
              }}
            >
              重试
            </button>
          </p>
        ) : null}
        {friendsState === "ready" && friends.length === 0 ? (
          <p className="vm-empty">还没有好友。上面搜一个人，递出第一份好友申请。</p>
        ) : null}

        <ul className="vm-list" aria-label="好友列表">
          {sortedFriends.map((friend) => {
            const alreadyInTarget = Boolean(
              inviteTargetSnapshot?.members.some((member) => member.user.id === friend.userId),
            );
            const targetName = inviteTarget?.name ?? "团队";
            const inviteButtonLabel = invitingId === friend.userId
              ? "正在邀请…"
              : alreadyInTarget
                ? `已在「${targetName}」`
                : inviteTarget
                  ? `邀入「${targetName}」`
                  : "邀请入队";
            return (
              <li key={friend.userId} className="vm-row">
                <span className="vm-row__main">
                  <span className="vm-name">
                    <span
                      className={`vm-dot${friend.online ? " vm-dot--online" : ""}`}
                      aria-label={friend.online ? "在线" : "离线"}
                      role="img"
                    />
                    {friend.displayName || friend.username}
                  </span>
                  <span className="vm-meta">
                    @{friend.username}
                    {friend.sharedTeamCount > 0 ? ` · 同队 ${friend.sharedTeamCount} 个` : ""}
                    {friend.online ? " · 在线" : " · 离线"}
                  </span>
                </span>
                {confirmRemoveId === friend.userId ? (
                  <span className="vm-inline">
                    <button
                      type="button"
                      className="vm-btn vm-btn--small vm-btn--danger"
                      onClick={() => void removeFriend(friend)}
                      disabled={removingId === friend.userId}
                      aria-label={`确认删除好友 ${friend.displayName || friend.username}`}
                    >
                      {removingId === friend.userId ? "正在删…" : "确认删除"}
                    </button>
                    <button
                      type="button"
                      className="vm-btn vm-btn--small vm-btn--ghost"
                      onClick={() => setConfirmRemoveId(null)}
                    >
                      取消
                    </button>
                  </span>
                ) : (
                  <span className="vm-inline">
                    <button
                      type="button"
                      className="vm-btn vm-btn--small"
                      onClick={() => void inviteFriend(friend)}
                      disabled={!canInvite || alreadyInTarget || invitingId === friend.userId}
                      aria-label={
                        alreadyInTarget
                          ? `${friend.displayName || friend.username} 已在 ${targetName}`
                          : `邀请 ${friend.displayName || friend.username} 加入 ${targetName}`
                      }
                      title={
                        alreadyInTarget
                          ? `该好友已经是「${targetName}」成员`
                          : canInvite
                            ? `将 ${friend.displayName || friend.username} 邀请加入「${targetName}」`
                            : "只有团队所有者可以把好友邀请进团队"
                      }
                    >
                      {inviteButtonLabel}
                    </button>
                    <button
                      type="button"
                      className="vm-btn vm-btn--small vm-btn--ghost"
                      onClick={() => setConfirmRemoveId(friend.userId)}
                      aria-label={`删除好友 ${friend.displayName || friend.username}`}
                    >
                      删除
                    </button>
                  </span>
                )}
              </li>
            );
          })}
        </ul>
      </section>

      {/* C. 待处理 */}
      <section className="vm-section" aria-labelledby="vm-requests-heading">
        <div className="vm-section__head">
          <h3 id="vm-requests-heading" className="vm-section__title">
            待处理
          </h3>
          {incoming.length + outgoing.length > 0 ? (
            <span className="vm-section__hint">
              {incoming.length > 0 ? `收到 ${incoming.length} 条待确认` : ""}
              {incoming.length > 0 && outgoing.length > 0 ? " · " : ""}
              {outgoing.length > 0 ? `已递出 ${outgoing.length} 条等对方回应` : ""}
            </span>
          ) : null}
        </div>

        {requestsState === "loading" ? <p className="vm-empty">正在读好友申请…</p> : null}
        {requestsError ? (
          <p className="vm-notice vm-notice--error" role="status">
            {requestsError}
          </p>
        ) : null}
        {requestsState === "ready" && incoming.length === 0 && outgoing.length === 0 ? (
          <p className="vm-empty">还没有人向你递来好友申请</p>
        ) : null}

        <ul className="vm-list" aria-label="待处理的好友申请">
          {incoming.map((request) => (
            <li key={`in-${request.id}`} className="vm-row">
              <span className="vm-row__main">
                <span className="vm-name">
                  <span className="vm-badge vm-badge--quiet">收到</span>
                  {request.fromDisplayName}
                </span>
                <span className="vm-meta">
                  {request.note?.trim() ? `备注：${request.note}` : "没写备注"}
                  {` · ${formatDay(request.createdAt)}`}
                </span>
              </span>
              <span className="vm-inline">
                <button
                  type="button"
                  className="vm-btn vm-btn--small vm-btn--primary"
                  onClick={() => void reviewRequest(request, "accept")}
                  disabled={reviewingId === request.id}
                  aria-label={`同意 ${request.fromDisplayName} 的好友申请`}
                >
                  同意
                </button>
                <button
                  type="button"
                  className="vm-btn vm-btn--small"
                  onClick={() => void reviewRequest(request, "reject")}
                  disabled={reviewingId === request.id}
                  aria-label={`拒绝 ${request.fromDisplayName} 的好友申请`}
                >
                  拒绝
                </button>
              </span>
            </li>
          ))}
          {outgoing.map((request) => (
            <li key={`out-${request.id}`} className="vm-row">
              <span className="vm-row__main">
                <span className="vm-name">
                  <span className="vm-badge vm-badge--quiet">已递出</span>
                  {request.toDisplayName}
                </span>
                <span className="vm-meta">
                  {request.note?.trim() ? `备注：${request.note}` : "没写备注"}
                  {` · ${formatDay(request.createdAt)}`}
                </span>
              </span>
              <span className="vm-meta">等待对方回应</span>
            </li>
          ))}
        </ul>
      </section>

      <div className="vm-foot">
        <button type="button" className="vm-btn" onClick={onClose}>
          关闭
        </button>
      </div>
    </ModalFrame>
  );
}

function formatDay(iso: string): string {
  const time = Date.parse(iso);
  if (Number.isNaN(time)) return "";
  return new Date(time).toLocaleDateString("zh-CN", { month: "numeric", day: "numeric" });
}
