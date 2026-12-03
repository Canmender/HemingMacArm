/**
 * 和鸣 2.0 HTTP 路由：好友、蓝图、雷达、工程约定、外部交付。
 *
 * 全部按 docs/DATA-AND-API.md 与 agent-b/CONTRACT.md 的 URL / 字段名 / 错误码实现；
 * 校验统一用共享的 strict schema，鉴权复用 v1 会话或 scoped PAT。
 */
import { createHash, createHmac } from "node:crypto";
import { Router, type NextFunction, type Request, type Response } from "express";
import { z } from "zod";
import { publishBroadcast } from "../events.js";
import { presence } from "../presence.js";
import { bearerToken, createAuthOnly } from "../httpHelpers.js";
import type { Store } from "../sqliteStore.js";
import {
  ConventionCreateBodySchema, ConventionReviewBodySchema,
  CreateNodeBodySchema, ExternalSubmitBodySchema, FriendRequestCreateBodySchema,
  FriendReviewBodySchema, HandoffBodySchema, InviteFriendBodySchema,
  MarginaliaInputSchema, PatchNodeBodySchema, PatchWireBodySchema, PIN_SLOTS,
  PutScheduleBusyBodySchema, RadarHeartbeatBodySchema,
  WireEndpointsSchema, WorkItemStatusSchema,
  type ConventionStatus, type ExternalTokenScope, type TeamAvailabilitySnapshotDTO, type WsServerEvent,
} from "@heming/shared";
import {
  computeTeamAvailability, detectRadarConflicts, findNewlyUnblocked, memberLoads, mergeBusyIntervals, nudgeAllowed,
  nudgeRetryAfterSec, nextConventionStatus, overloadWarning, pinCompatible, wouldCreateCycle,
  RADAR_LEASE_TTL_MS,
} from "./coordination.js";
import type { MemberBrief, V2Store } from "./store.js";

export interface V2RouteOptions {
  store: Store;
  v2: V2Store;
  nowMs?: () => number;
}

const ps = (req: Request, key: string): string => String(req.params[key] ?? "");

const invalid = (res: Response, error: unknown): void => {
  res.status(422).json({ error: "invalid_body", detail: String(error).slice(0, 500) });
};

type Handler = (req: Request, res: Response) => void | Promise<void>;
const wrap = (fn: Handler) => (req: Request, res: Response, next: NextFunction) => {
  Promise.resolve(fn(req, res)).catch(next);
};

export function createV2Router(opts: V2RouteOptions): Router {
  const { store, v2 } = opts;
  const router = Router();
  const nowMs = opts.nowMs ?? (() => Date.now());
  const webhooks = new Map<string, { url: string; secret: string; events: string[] }>();
  // 团队时间协调：版本号 + 结果缓存 + 多人并发合并广播（100ms 窗口）
  const availabilityVersion = new Map<string, number>();
  const availabilityCache = new Map<string, { expiresAt: number; snapshot: TeamAvailabilitySnapshotDTO }>();
  const availabilityTimers = new Map<string, NodeJS.Timeout>();

  function formatDateKeyInOffset(ms: number, tzOffsetMin: number): string {
    const shifted = new Date(ms - tzOffsetMin * 60_000);
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${shifted.getUTCFullYear()}-${pad(shifted.getUTCMonth() + 1)}-${pad(shifted.getUTCDate())}`;
  }

  function invalidateTeamAvailability(teamId: string): number {
    const nextVer = (availabilityVersion.get(teamId) ?? 0) + 1;
    availabilityVersion.set(teamId, nextVer);
    const prefix = `${teamId}:`;
    for (const key of availabilityCache.keys()) {
      if (key.startsWith(prefix)) availabilityCache.delete(key);
    }
    return nextVer;
  }

  function computeCachedAvailability(
    teamId: string,
    membersRoster: readonly MemberBrief[],
    startDateKey: string,
    days: number,
    tzOffsetMin: number,
    minFreeMin: number,
  ): TeamAvailabilitySnapshotDTO {
    const memberIds = membersRoster.map((m) => m.userId);
    const ver = availabilityVersion.get(teamId) ?? 0;
    const rosterKey = [...memberIds].sort().join(",");
    const cacheKey = `${teamId}:${startDateKey}:${days}:${tzOffsetMin}:${minFreeMin}:${ver}:${rosterKey}`;
    const now = nowMs();
    const cached = availabilityCache.get(cacheKey);
    if (cached && cached.expiresAt > now) return cached.snapshot;

    const rawBusy = v2.getUsersBusySlots(memberIds);
    const busyByUser = new Map<string, ReturnType<typeof mergeBusyIntervals>>();
    for (const [uid, entry] of rawBusy) busyByUser.set(uid, entry.intervals);

    const snapshot = computeTeamAvailability({
      teamId,
      memberIds,
      members: membersRoster.map((m) => ({ userId: m.userId, displayName: m.displayName })),
      busyByUser,
      startDateKey,
      days,
      tzOffsetMin,
      minFreeMin,
      version: ver,
      computedAt: new Date(now).toISOString(),
    });
    if (availabilityCache.size > 400) availabilityCache.clear();
    availabilityCache.set(cacheKey, { expiresAt: now + 30_000, snapshot });
    return snapshot;
  }

  function scheduleTeamAvailabilityBroadcast(teamId: string, actorUid: string, tzOffsetMin: number): void {
    const ver = invalidateTeamAvailability(teamId);
    const prevTimer = availabilityTimers.get(teamId);
    if (prevTimer) clearTimeout(prevTimer);
    const timer = setTimeout(() => {
      availabilityTimers.delete(teamId);
      const roster = store.getTeamMemberRoster(teamId, actorUid);
      if (!roster || roster.length === 0) return;
      const memberIds = roster.map((m) => m.userId);
      const startDateKey = formatDateKeyInOffset(nowMs(), tzOffsetMin);
      const snapshot = computeCachedAvailability(teamId, roster, startDateKey, 7, tzOffsetMin, 30);
      publishBroadcast({
        userIds: memberIds,
        event: {
          type: "team_availability_updated",
          teamId,
          version: ver,
          computedAt: snapshot.computedAt,
          snapshot,
        } as unknown as WsServerEvent,
      });
    }, 100);
    if (typeof timer.unref === "function") timer.unref();
    availabilityTimers.set(teamId, timer);
  }

  const authOnly = createAuthOnly(store);

  interface Ctx { teamId: string; uid: string; members: MemberBrief[]; isOwner: boolean; isManager: boolean }
  function ctx(req: Request, res: Response): Ctx | null {
    const uid = (req as Request & { userId?: string }).userId;
    if (!uid) { res.status(401).json({ error: "unauthorized" }); return null; }
    const teamId = ps(req, "id");
    const members = store.getTeamMemberRoster(teamId, uid);
    if (!members) { res.status(404).json({ error: "not_found" }); return null; }
    const me = members.find((m) => m.userId === uid);
    if (!me) { res.status(403).json({ error: "forbidden" }); return null; }
    return { teamId, uid, members, isOwner: me.role === "owner", isManager: me.role === "owner" || me.role === "manager" };
  }

  function emit(c: Ctx, event: object, excludeUid?: string): void {
    publishBroadcast({
      userIds: c.members.filter((m) => m.userId !== excludeUid).map((m) => m.userId),
      event: event as unknown as WsServerEvent,
    });
  }

  const reqBoardId = (req: Request): string | undefined => {
    const q = req.query.boardId;
    return typeof q === "string" && q.trim() ? q.trim() : undefined;
  };

  function capture(c: Ctx, label: string, boardId?: string): void {
    try {
      v2.saveBlueprintSnapshot(c.teamId, c.uid, label, v2.listNodes(c.teamId, boardId), v2.listWires(c.teamId, boardId), boardId);
    } catch {
      /* 快照失败不能阻断真实改动 */
    }
  }

  function dispatch(c: Ctx, eventName: string, payload: object): void {
    const hook = webhooks.get(c.teamId);
    if (!hook || !hook.events.includes(eventName)) return;
    const body = JSON.stringify({ event: eventName, teamId: c.teamId, ...payload });
    const signature = createHmac("sha256", hook.secret).update(body).digest("hex");
    void fetch(hook.url, {
      method: "POST",
      headers: { "content-type": "application/json", "x-heming-signature": `sha256=${signature}` },
      body,
    }).catch(() => { /* 出站通知失败不能影响交付本身 */ });
  }

  function patAuth(req: Request, res: Response, next: NextFunction): void {
    const found = v2.tokenBySecret(bearerToken(req));
    if (!found) { res.status(401).json({ error: "unauthorized" }); return; }
    (req as Request & { pat: { teamId: string; userId: string; scopes: ExternalTokenScope[] } }).pat = found;
    next();
  }
  const needScope = (scope: ExternalTokenScope) => (req: Request, res: Response, next: NextFunction): void => {
    const pat = (req as Request & { pat?: { scopes: ExternalTokenScope[] } }).pat;
    if (!pat || !pat.scopes.includes(scope)) { res.status(403).json({ error: "forbidden" }); return; }
    next();
  };
  const patCtx = (req: Request): { teamId: string; userId: string; scopes: ExternalTokenScope[] } =>
    (req as Request & { pat: { teamId: string; userId: string; scopes: ExternalTokenScope[] } }).pat;

  /* ─────────────── 好友（无 IM） ─────────────── */

  router.get("/api/friends/search", authOnly, wrap((req, res) => {
    const uid = (req as Request & { userId: string }).userId;
    const q = String(req.query.q ?? "").trim();
    const kw = q.toLowerCase();
    const requests = v2.listFriendRequests(uid);
    const outgoing = new Set(requests.outgoing.filter((item) => item.status === "pending").map((item) => item.toUserId));
    const incoming = new Set(requests.incoming.filter((item) => item.status === "pending").map((item) => item.fromUserId));
    const users = store.listTeamMembers().map((m) => m.user)
      .filter((u) => u.id !== uid)
      .filter((u) => !kw || u.username.toLowerCase().includes(kw) || u.displayName.toLowerCase().includes(kw))
      .slice(0, 20)
      .map((u) => ({
        id: u.id,
        username: u.username,
        displayName: u.displayName,
        online: presence.isOnline(u.id),
        relation: v2.friendPair(uid, u.id)
          ? "friend" as const
          : outgoing.has(u.id)
            ? "outgoing_pending" as const
            : incoming.has(u.id)
              ? "incoming_pending" as const
              : "none" as const,
      }));
    res.json({ users });
  }));

  router.post("/api/friends/requests", authOnly, wrap((req, res) => {
    const parsed = FriendRequestCreateBodySchema.safeParse(req.body);
    if (!parsed.success) return invalid(res, parsed.error);
    const uid = (req as Request & { userId: string }).userId;
    const to = store.findUserById(parsed.data.toUserId);
    if (!to) { res.status(404).json({ error: "not_found" }); return; }
    const from = store.findUserById(uid);
    const result = v2.createFriendRequest(uid, parsed.data.toUserId, parsed.data.note ?? "");
    if (result === "self") { res.status(422).json({ error: "cannot_friend_self" }); return; }
    if (result === "exists") {
      const existing = v2.listFriendRequests(uid).outgoing.find((r) => r.fromUserId === uid && r.toUserId === parsed.data.toUserId);
      res.json({ request: existing ? { ...existing, note: existing.note ?? "" } : null });
      return;
    }
    const request = {
      ...result,
      fromDisplayName: from?.displayName ?? uid,
      toDisplayName: to.displayName,
      note: result.note ?? "",
    };
    publishBroadcast({
      userIds: [to.id],
      event: {
        type: "friend_signal",
        kind: "request",
        fromDisplayName: from?.displayName ?? uid,
        request,
      } as unknown as WsServerEvent,
    });
    res.status(201).json({ request });
  }));

  router.get("/api/friends/requests", authOnly, wrap((req, res) => {
    const uid = (req as Request & { userId: string }).userId;
    const decorate = (r: ReturnType<typeof v2.listFriendRequests>["incoming"][number]) => ({
      ...r,
      fromDisplayName: store.findUserById(r.fromUserId)?.displayName ?? r.fromUserId,
      toDisplayName: store.findUserById(r.toUserId)?.displayName ?? r.toUserId,
      note: r.note,
    });
    const list = v2.listFriendRequests(uid);
    res.json({ incoming: list.incoming.map(decorate), outgoing: list.outgoing.map(decorate) });
  }));

  router.post("/api/friends/requests/:id/review", authOnly, wrap((req, res) => {
    const parsed = FriendReviewBodySchema.safeParse(req.body);
    if (!parsed.success) return invalid(res, parsed.error);
    const uid = (req as Request & { userId: string }).userId;
    const updated = v2.reviewFriendRequest(ps(req, "id"), uid, parsed.data.decision);
    if (!updated) { res.status(404).json({ error: "not_found" }); return; }
    const request = { ...updated, fromDisplayName: store.findUserById(updated.fromUserId)?.displayName ?? updated.fromUserId };
    if (parsed.data.decision === "accept") {
      publishBroadcast({
        userIds: [updated.fromUserId],
        event: {
          type: "friend_signal",
          kind: "accepted",
          fromDisplayName: store.findUserById(uid)?.displayName ?? uid,
          request,
        } as unknown as WsServerEvent,
      });
    }
    let friendship: import("@heming/shared").FriendDTO | undefined;
    if (parsed.data.decision === "accept") {
      const peer = store.findUserById(updated.fromUserId);
      if (peer) {
        const myTeams = new Set(store.listWorkspaceTeams(uid).map((t) => t.id));
        const sharedTeams = store.listWorkspaceTeams(peer.id).filter((t) => myTeams.has(t.id)).length;
        friendship = {
          userId: peer.id,
          username: peer.username,
          displayName: peer.displayName,
          online: presence.isOnline(peer.id),
          sharedTeamCount: sharedTeams,
        };
      }
    }
    res.json({ ok: true as const, request, ...(friendship ? { friendship } : {}) });
  }));

  router.get("/api/friends", authOnly, wrap((req, res) => {
    const uid = (req as Request & { userId: string }).userId;
    const mine = new Set(store.listWorkspaceTeams(uid).map((t) => t.id));
    const shared = (other: string) => store.listWorkspaceTeams(other).filter((t) => mine.has(t.id)).length;
    res.json({ friends: v2.listFriends(uid, shared, (id) => presence.isOnline(id), (id) => {
      const u = store.findUserById(id);
      return u ? { username: u.username, displayName: u.displayName } : undefined;
    }) });
  }));

  router.delete("/api/friends/:userId", authOnly, wrap((req, res) => {
    const uid = (req as Request & { userId: string }).userId;
    res.json({ ok: v2.removeFriend(uid, ps(req, "userId")) });
  }));

  router.post("/api/teams/:id/members/invite-friend", authOnly, wrap((req, res) => {
    const parsed = InviteFriendBodySchema.safeParse(req.body);
    if (!parsed.success) return invalid(res, parsed.error);
    const c = ctx(req, res); if (!c) return;
    if (!c.isOwner) { res.status(403).json({ error: "forbidden" }); return; }
    if (!v2.friendPair(c.uid, parsed.data.friendUserId)) { res.status(422).json({ error: "not_a_friend" }); return; }
    const user = store.findUserById(parsed.data.friendUserId);
    if (!user) { res.status(404).json({ error: "not_found" }); return; }
    const snapshot = store.addWorkspaceMember(c.teamId, c.uid, user.username);
    if (snapshot === null) { res.status(404).json({ error: "not_found" }); return; }
    if (snapshot === "forbidden") { res.status(403).json({ error: "forbidden" }); return; }
    if (snapshot === "user_not_found") { res.status(404).json({ error: "not_found" }); return; }
    if (snapshot === "already_member") { res.status(409).json({ error: "already_member" }); return; }
    const joined = snapshot.members.find((member) => member.user.id === user.id);
    const member = joined
      ? { userId: joined.user.id, displayName: joined.user.displayName, role: joined.role, joinedAt: joined.joinedAt }
      : { userId: user.id, displayName: user.displayName, role: "member" as const };
    const teamName = snapshot.team.name;
    publishBroadcast({
      userIds: [user.id, ...c.members.map((item) => item.userId)],
      event: {
        type: "team_signal",
        signal: {
          dedupeKey: `team:member_joined:${c.teamId}:${user.id}:${Date.now()}`,
          tier: "p1_aggregate",
          kind: "team_member_joined",
          teamId: c.teamId,
          teamName,
          title: "已加入团队",
          summary: `${store.findUserById(c.uid)?.displayName ?? "队长"} 邀请你加入 ${teamName}`.slice(0, 60),
          occurredAt: new Date(nowMs()).toISOString(),
          actorName: store.findUserById(c.uid)?.displayName ?? c.uid,
        },
      } as unknown as WsServerEvent,
    });
    res.json({ ok: true, member });
  }));

  /* ─────────────── 蓝图 / 工作项 ─────────────── */

  router.post("/api/teams/:id/presence", authOnly, wrap((req, res) => {
    const parsed = z.object({
      x: z.number().finite(),
      y: z.number().finite(),
      mode: z.enum(["browse", "drag", "wire"]),
      boardId: z.string().max(80).optional(),
      nodeId: z.string().max(80).optional(),
      nodeX: z.number().finite().optional(),
      nodeY: z.number().finite().optional(),
    }).strict().safeParse(req.body);
    if (!parsed.success) return invalid(res, parsed.error);
    const c = ctx(req, res); if (!c) return;
    const displayName = c.members.find((member) => member.userId === c.uid)?.displayName
      ?? store.findUserById(c.uid)?.displayName
      ?? c.uid;
    emit(c, {
      type: "presence_cursor",
      teamId: c.teamId,
      ...(parsed.data.boardId ? { boardId: parsed.data.boardId } : {}),
      userId: c.uid,
      displayName,
      x: parsed.data.x,
      y: parsed.data.y,
      mode: parsed.data.mode,
      ...(parsed.data.nodeId ? { nodeId: parsed.data.nodeId } : {}),
      ...(typeof parsed.data.nodeX === "number" && typeof parsed.data.nodeY === "number"
        ? { nodeX: parsed.data.nodeX, nodeY: parsed.data.nodeY }
        : {}),
      at: nowMs(),
    }, c.uid);
    res.json({ ok: true });
  }));

  router.get("/api/teams/:id/boards", authOnly, wrap((req, res) => {
    const c = ctx(req, res); if (!c) return;
    res.json({ boards: v2.listTeamBoards(c.teamId) });
  }));

  router.post("/api/teams/:id/boards", authOnly, wrap((req, res) => {
    const parsed = z.object({ name: z.string().trim().min(1).max(40) }).strict().safeParse(req.body);
    if (!parsed.success) return invalid(res, parsed.error);
    const c = ctx(req, res); if (!c) return;
    const board = v2.createTeamBoard(c.teamId, parsed.data.name);
    res.status(201).json({ board });
    emit(c, { type: "blueprint_updated", teamId: c.teamId, boardId: board.id, actorId: c.uid, kind: "board", entityId: board.id }, c.uid);
  }));

  router.patch("/api/teams/:id/boards/:boardId", authOnly, wrap((req, res) => {
    const parsed = z.object({ name: z.string().trim().min(1).max(40) }).strict().safeParse(req.body);
    if (!parsed.success) return invalid(res, parsed.error);
    const c = ctx(req, res); if (!c) return;
    const board = v2.renameTeamBoard(c.teamId, ps(req, "boardId"), parsed.data.name);
    if (!board) { res.status(404).json({ error: "not_found" }); return; }
    res.json({ board });
    emit(c, { type: "blueprint_updated", teamId: c.teamId, boardId: board.id, actorId: c.uid, kind: "board", entityId: board.id }, c.uid);
  }));

  router.delete("/api/teams/:id/boards/:boardId", authOnly, wrap((req, res) => {
    const c = ctx(req, res); if (!c) return;
    const ok = v2.deleteTeamBoard(c.teamId, ps(req, "boardId"));
    if (!ok) { res.status(400).json({ error: "cannot_delete_board" }); return; }
    res.json({ ok: true });
    emit(c, { type: "blueprint_updated", teamId: c.teamId, boardId: ps(req, "boardId"), actorId: c.uid, kind: "board", entityId: ps(req, "boardId") }, c.uid);
  }));

  router.get("/api/teams/:id/blueprint", authOnly, wrap((req, res) => {
    const c = ctx(req, res); if (!c) return;
    const boardId = reqBoardId(req);
    const nodes = v2.listNodes(c.teamId, boardId);
    const conflicts = detectRadarConflicts(v2.listLeases(c.teamId));
    res.json({ nodes, wires: v2.listWires(c.teamId, boardId), conflicts, memberLoads: memberLoads(nodes, c.members) });
  }));

  router.get("/api/teams/:id/blueprint/snapshots", authOnly, wrap((req, res) => {
    const c = ctx(req, res); if (!c) return;
    res.json({ snapshots: v2.listBlueprintSnapshots(c.teamId, 30, reqBoardId(req)) });
  }));

  router.post("/api/teams/:id/blueprint/snapshots", authOnly, wrap((req, res) => {
    const parsed = z.object({ label: z.string().max(80).default("手动打点") }).strict().safeParse(req.body ?? {});
    if (!parsed.success) return invalid(res, parsed.error);
    const c = ctx(req, res); if (!c) return;
    const boardId = reqBoardId(req);
    const snapshot = v2.saveBlueprintSnapshot(c.teamId, c.uid, parsed.data.label, v2.listNodes(c.teamId, boardId), v2.listWires(c.teamId, boardId), boardId);
    res.status(201).json({ snapshot });
  }));

  router.post("/api/teams/:id/blueprint/snapshots/:snapshotId/restore", authOnly, wrap((req, res) => {
    const c = ctx(req, res); if (!c) return;
    const boardId = reqBoardId(req);
    capture(c, "恢复前", boardId);
    const restored = v2.restoreBlueprintSnapshot(c.teamId, ps(req, "snapshotId"), boardId);
    if (!restored) { res.status(404).json({ error: "not_found" }); return; }
    res.json({ ok: true, snapshot: restored });
    emit(c, { type: "blueprint_updated", teamId: c.teamId, ...(boardId ? { boardId } : {}), actorId: c.uid, kind: "snapshot", entityId: restored.id }, c.uid);
  }));

  router.post("/api/teams/:id/blueprint/nodes", authOnly, wrap((req, res) => {
    const parsed = CreateNodeBodySchema.safeParse(req.body);
    if (!parsed.success) return invalid(res, parsed.error);
    const c = ctx(req, res); if (!c) return;
    if (parsed.data.meta?.cardType === "todo" && !c.isManager) {
      res.status(403).json({ error: "只有团队管理者可以在团队画板创建待办卡" });
      return;
    }
    const boardId = reqBoardId(req);
    capture(c, "建卡前", boardId);
    const owner = parsed.data.ownerId ? c.members.find((m) => m.userId === parsed.data.ownerId) : undefined;
    const ownerName = parsed.data.ownerName ?? owner?.displayName ?? store.findUserById(c.uid)?.displayName ?? c.uid;
    const node = v2.insertNode(c.teamId, parsed.data, ownerName, boardId);
    const warning = overloadWarning(memberLoads(v2.listNodes(c.teamId, boardId), c.members));
    res.status(201).json({ node, ...(warning ? { overloadWarning: warning } : {}) });
    emit(c, { type: "blueprint_updated", teamId: c.teamId, ...(boardId ? { boardId } : {}), actorId: c.uid, kind: "node", entityId: node.id });
  }));

  router.patch("/api/teams/:id/blueprint/nodes/:nodeId", authOnly, wrap((req, res) => {
    const parsed = PatchNodeBodySchema.safeParse(req.body);
    if (!parsed.success) return invalid(res, parsed.error);
    const c = ctx(req, res); if (!c) return;
    if (parsed.data.meta?.cardType === "todo" && !c.isManager) {
      res.status(403).json({ error: "只有团队管理者可以在团队画板创建待办卡" });
      return;
    }
    const boardId = reqBoardId(req);
    const keys = Object.keys(parsed.data);
    const posOnly = keys.length > 0 && keys.every((k) => k === "x" || k === "y");
    if (!posOnly) capture(c, "改卡前", boardId);
    const node = v2.patchNode(c.teamId, ps(req, "nodeId"), parsed.data);
    if (!node) { res.status(404).json({ error: "not_found" }); return; }
    res.json({ node });
    emit(c, { type: "blueprint_updated", teamId: c.teamId, ...(boardId ? { boardId } : {}), actorId: c.uid, kind: "node", entityId: node.id }, c.uid);
  }));

  router.delete("/api/teams/:id/blueprint/nodes/:nodeId", authOnly, wrap((req, res) => {
    const c = ctx(req, res); if (!c) return;
    const boardId = reqBoardId(req);
    capture(c, "删卡前", boardId);
    const result = v2.deleteNode(c.teamId, ps(req, "nodeId"));
    if (!result) { res.status(404).json({ error: "not_found" }); return; }
    res.json(result);
    emit(c, { type: "blueprint_updated", teamId: c.teamId, ...(boardId ? { boardId } : {}), actorId: c.uid, kind: "node", entityId: ps(req, "nodeId") }, c.uid);
  }));

  router.post("/api/teams/:id/blueprint/wires", authOnly, wrap((req, res) => {
    const parsed = WireEndpointsSchema.safeParse(req.body);
    if (!parsed.success) return invalid(res, parsed.error);
    const c = ctx(req, res); if (!c) return;
    const boardId = reqBoardId(req);
    const nodes = v2.listNodes(c.teamId, boardId);
    const wires = v2.listWires(c.teamId, boardId);
    if (!nodes.some((n) => n.id === parsed.data.fromNode) || !nodes.some((n) => n.id === parsed.data.toNode)) {
      res.status(404).json({ error: "not_found" }); return;
    }
    if (!pinCompatible(nodes, parsed.data.fromNode, parsed.data.fromPin, parsed.data.toNode, parsed.data.toPin, PIN_SLOTS)) {
      res.status(422).json({ error: "pin_type_mismatch" }); return;
    }
    if (wouldCreateCycle(wires, parsed.data.fromNode, parsed.data.toNode)) {
      res.status(409).json({ error: "dependency_cycle" }); return;
    }
    capture(c, "连线前", boardId);
    const wire = v2.insertWire(c.teamId, parsed.data, boardId);
    const conflicts = detectRadarConflicts(v2.listLeases(c.teamId));
    res.status(201).json({ wire, conflicts });
    emit(c, { type: "blueprint_updated", teamId: c.teamId, ...(boardId ? { boardId } : {}), actorId: c.uid, kind: "wire", entityId: wire.id }, c.uid);
  }));

  router.patch("/api/teams/:id/blueprint/wires/:wireId", authOnly, wrap((req, res) => {
    const parsed = PatchWireBodySchema.safeParse(req.body);
    if (!parsed.success) return invalid(res, parsed.error);
    const c = ctx(req, res); if (!c) return;
    const boardId = reqBoardId(req);
    capture(c, "改线注前", boardId);
    const wire = v2.patchWireMeta(c.teamId, ps(req, "wireId"), parsed.data.meta);
    if (!wire) { res.status(404).json({ error: "not_found" }); return; }
    res.json({ wire });
    emit(c, { type: "blueprint_updated", teamId: c.teamId, ...(boardId ? { boardId } : {}), actorId: c.uid, kind: "wire", entityId: wire.id }, c.uid);
  }));
  router.delete("/api/teams/:id/blueprint/wires/:wireId", authOnly, wrap((req, res) => {
    const c = ctx(req, res); if (!c) return;
    const boardId = reqBoardId(req);
    capture(c, "断线前", boardId);
    const ok = v2.deleteWire(c.teamId, ps(req, "wireId"));
    if (!ok) { res.status(404).json({ error: "not_found" }); return; }
    const conflicts = detectRadarConflicts(v2.listLeases(c.teamId));
    res.json({ ok: true, conflicts });
    emit(c, { type: "blueprint_updated", teamId: c.teamId, ...(boardId ? { boardId } : {}), actorId: c.uid, kind: "wire", entityId: ps(req, "wireId") }, c.uid);
  }));

  router.post("/api/teams/:id/work-items/:nodeId/nudge", authOnly, wrap((req, res) => {
    const c = ctx(req, res); if (!c) return;
    const last = v2.lastNudgeAt(c.teamId, ps(req, "nodeId"), c.uid);
    if (!nudgeAllowed(last, nowMs())) {
      res.status(429).json({ error: "nudge_cooldown", retryAfterSec: nudgeRetryAfterSec(last, nowMs()) });
      return;
    }
    const nudgeCount = v2.bumpNudge(c.teamId, ps(req, "nodeId"), c.uid);
    res.json({ ok: true, nudgeCount });
  }));

  router.post("/api/teams/:id/work-items/:nodeId/review", authOnly, wrap((req, res) => {
    const parsed = z.object({
      decision: z.enum(["accept", "reject"]),
      marginalia: z.array(MarginaliaInputSchema).optional(),
    }).strict().safeParse(req.body);
    if (!parsed.success) return invalid(res, parsed.error);
    const c = ctx(req, res); if (!c) return;
    const node = v2.listNodes(c.teamId).find((n) => n.id === ps(req, "nodeId"));
    if (!node || node.kind !== "work" || !node.status) { res.status(404).json({ error: "not_found" }); return; }
    const owner = c.members.find((m) => m.userId === c.uid);
    if (!c.isManager && node.ownerId !== c.uid) { res.status(403).json({ error: "forbidden" }); return; }
    if (parsed.data.decision === "accept" && !c.isManager) {
      res.status(403).json({ error: "forbidden" }); return;
    }
    const status = parsed.data.decision === "accept" ? "accepted" : "changes_needed";
    if (!WorkItemStatusSchema.safeParse(status).success) { res.status(422).json({ error: "invalid_body" }); return; }
    v2.setNodeStatus(c.teamId, node.id, status);
    const unlocked = parsed.data.decision === "accept" ? findNewlyUnblocked(v2.listNodes(c.teamId), v2.listWires(c.teamId), node.id) : [];
    for (const id of unlocked) v2.setNodeStatus(c.teamId, id, "active");
    if (parsed.data.marginalia?.length) v2.saveHandoff(c.teamId, node.id, c.uid, JSON.stringify(parsed.data.marginalia));
    res.json({ ok: true, status, unlockedNodeIds: unlocked });
    emit(c, { type: "blueprint_updated", teamId: c.teamId, actorId: c.uid, kind: "node", entityId: node.id }, c.uid);
    if (unlocked.length) emit(c, { type: "work_unlocked", teamId: c.teamId, unlockedNodeIds: unlocked, byNodeId: node.id });
    dispatch(c, parsed.data.decision === "accept" ? "work.accepted" : "work.rejected", { nodeId: node.id });
  }));

  /* ─────────────── 防撞车雷达 ─────────────── */

  router.get("/api/teams/:id/proofs/:proofId", authOnly, wrap((req, res) => {
    const c = ctx(req, res); if (!c) return;
    const proof = v2.getProof(c.teamId, ps(req, "proofId"));
    if (!proof) { res.status(404).json({ error: "not_found" }); return; }
    res.json({ proof });
  }));

  router.get("/api/teams/:id/work-items/:nodeId/proofs", authOnly, wrap((req, res) => {
    const c = ctx(req, res); if (!c) return;
    res.json({ proofs: v2.listProofsByNode(c.teamId, ps(req, "nodeId")) });
  }));

  router.post("/api/teams/:id/radar/heartbeat", authOnly, wrap((req, res) => {
    const parsed = RadarHeartbeatBodySchema.safeParse(req.body);
    if (!parsed.success) return invalid(res, parsed.error);
    const c = ctx(req, res); if (!c) return;
    const lease = v2.putLease({
      ...{ ...parsed.data, files: parsed.data.touchedFiles }, teamId: c.teamId, userId: c.uid,
      displayName: store.findUserById(c.uid)?.displayName ?? c.uid,
    }, RADAR_LEASE_TTL_MS);
    const conflicts = detectRadarConflicts(v2.listLeases(c.teamId));
    res.json({ leaseId: lease.leaseId, expiresAt: lease.expiresAt, conflicts });
    if (conflicts.length) emit(c, { type: "radar_conflict", teamId: c.teamId, conflicts });
  }));

  router.get("/api/teams/:id/radar/leases", authOnly, wrap((req, res) => {
    const c = ctx(req, res); if (!c) return;
    res.json({ leases: v2.listLeases(c.teamId), conflicts: detectRadarConflicts(v2.listLeases(c.teamId)) });
  }));

  /* ─────────────── 团队工程约定 ─────────────── */

  router.get("/api/teams/:id/conventions", authOnly, wrap((req, res) => {
    const c = ctx(req, res); if (!c) return;
    const raw = req.query.status;
    const status = typeof raw === "string" && ["proposed", "vouched", "active", "stale", "archived"].includes(raw)
      ? raw as ConventionStatus : undefined;
    res.json({ items: v2.listConventions(c.teamId, status).map(withVouchCount) });
  }));

  router.post("/api/teams/:id/conventions", authOnly, wrap((req, res) => {
    const parsed = ConventionCreateBodySchema.safeParse(req.body);
    if (!parsed.success) return invalid(res, parsed.error);
    const c = ctx(req, res); if (!c) return;
    const item = v2.insertConvention(c.teamId, c.uid, parsed.data);
    res.status(201).json({ item: withVouchCount(item) });
    emit(c, { type: "blueprint_updated", teamId: c.teamId, actorId: c.uid, kind: "node", entityId: item.id }, c.uid);
  }));

  router.post("/api/teams/:id/conventions/:cid/review", authOnly, wrap((req, res) => {
    const parsed = ConventionReviewBodySchema.safeParse(req.body);
    if (!parsed.success) return invalid(res, parsed.error);
    const c = ctx(req, res); if (!c) return;
    const current = v2.listConventions(c.teamId).find((x) => x.id === ps(req, "cid"));
    if (!current) { res.status(404).json({ error: "not_found" }); return; }
    const next = nextConventionStatus(current.status, parsed.data.decision, current.vouches, c.uid, c.isOwner);
    if (!next) { res.status(409).json({ error: "invalid_transition" }); return; }
    const item = v2.updateConvention(c.teamId, current.id, {
      status: next, ...(parsed.data.decision === "vouch" ? { vouchBy: c.uid } : {}),
    });
    res.json({ item: item ? withVouchCount(item) : null });
    if (next === "active") dispatch(c, "convention.activated", { conventionId: current.id });
  }));

  /* ─────────────── 外部令牌（登录态） ─────────────── */

  router.get("/api/teams/:id/external-tokens", authOnly, wrap((req, res) => {
    const c = ctx(req, res); if (!c) return;
    res.json({ tokens: v2.listTokens(c.teamId) });
  }));

  router.post("/api/teams/:id/external-tokens", authOnly, wrap((req, res) => {
    const parsed = z.object({ label: z.string().min(1).max(80), scopes: z.array(z.enum([
      "work_items:read", "work_items:write", "conventions:read", "conventions:write", "radar:write",
    ])).min(1), expiresInDays: z.number().int().min(1).max(365).optional() }).strict().safeParse(req.body);
    if (!parsed.success) return invalid(res, parsed.error);
    const c = ctx(req, res); if (!c) return;
    if (!c.isOwner) { res.status(403).json({ error: "forbidden" }); return; }
    const { token, dto } = v2.createToken(c.teamId, parsed.data.label, parsed.data.scopes, c.uid, parsed.data.expiresInDays);
    res.status(201).json({ tokenId: dto.id, rawToken: token, prefix: dto.prefix, scopes: dto.scopes, item: dto });
  }));

  router.delete("/api/teams/:id/external-tokens/:tokenId", authOnly, wrap((req, res) => {
    const c = ctx(req, res); if (!c) return;
    if (!c.isOwner) { res.status(403).json({ error: "forbidden" }); return; }
    res.json({ ok: v2.revokeToken(c.teamId, ps(req, "tokenId")) });
  }));

  router.post("/api/teams/:id/webhooks", authOnly, wrap((req, res) => {
    const parsed = z.object({ url: z.url(), secret: z.string().min(16), events: z.array(z.string()).min(1) }).strict().safeParse(req.body);
    if (!parsed.success) return invalid(res, parsed.error);
    const c = ctx(req, res); if (!c) return;
    if (!c.isOwner) { res.status(403).json({ error: "forbidden" }); return; }
    webhooks.set(c.teamId, parsed.data);
    res.json({ ok: true });
  }));

  /* ─────────────── 外部平台统一交付 ─────────────── */

  router.get("/api/v2/external/me", patAuth, wrap((req, res) => {
    const pat = patCtx(req);
    const user = store.findUserById(pat.userId);
    res.json({ ok: true, teamId: pat.teamId, userId: pat.userId, displayName: user?.displayName ?? pat.userId, scopes: pat.scopes });
  }));

  router.get("/api/v2/external/work-items", patAuth, needScope("work_items:read"), wrap((req, res) => {
    const pat = patCtx(req);
    const statusRaw = typeof req.query.status === "string" ? req.query.status.split(",") : [];
    const mine = req.query.mine === "1";
    const items = v2.listNodes(pat.teamId).filter((n) => n.kind === "work")
      .filter((n) => (statusRaw.length === 0 || (n.status && statusRaw.includes(n.status))))
      .filter((n) => (!mine || n.ownerId === pat.userId));
    res.json({ workItems: items });
  }));

  router.get("/api/v2/external/work-items/:id", patAuth, needScope("work_items:read"), wrap((req, res) => {
    const pat = patCtx(req);
    const node = v2.listNodes(pat.teamId).find((n) => n.id === ps(req, "id"));
    if (!node) { res.status(404).json({ error: "not_found" }); return; }
    res.json({
      workItem: node,
      contract: { goal: node.title, requiredChecks: [], forbiddenPaths: [], crossReview: false },
      handoff: v2.getHandoff(pat.teamId, node.id),
    });
  }));

  router.post("/api/v2/external/work-items/:id/claim", patAuth, needScope("work_items:write"), wrap((req, res) => {
    const pat = patCtx(req);
    const node = v2.listNodes(pat.teamId).find((n) => n.id === ps(req, "id"));
    if (!node || node.kind !== "work") { res.status(404).json({ error: "not_found" }); return; }
    if (node.ownerId && node.ownerId !== pat.userId) { res.status(409).json({ error: "already_claimed" }); return; }
    const key = req.header("idempotency-key");
    if (key) {
      const cached = v2.getIdempotency(`claim:${key}`, pat.teamId);
      if (cached) { res.json(cached); return; }
    }
    const updated = v2.patchNode(pat.teamId, node.id, { ownerId: pat.userId, status: "active" });
    const response = { ok: true, workItem: updated };
    if (key) v2.setIdempotency(`claim:${key}`, pat.teamId, response);
    res.json(response);
  }));

  router.post("/api/v2/external/radar/heartbeat", patAuth, needScope("radar:write"), wrap((req, res) => {
    const parsed = RadarHeartbeatBodySchema.safeParse(req.body);
    if (!parsed.success) return invalid(res, parsed.error);
    const pat = patCtx(req);
    const lease = v2.putLease({
      ...{ ...parsed.data, files: parsed.data.touchedFiles }, teamId: pat.teamId, userId: pat.userId,
      displayName: store.findUserById(pat.userId)?.displayName ?? pat.userId,
    }, RADAR_LEASE_TTL_MS);
    const conflicts = detectRadarConflicts(v2.listLeases(pat.teamId));
    res.json({ leaseId: lease.leaseId, expiresAt: lease.expiresAt, conflicts });
  }));

  router.get("/api/v2/external/radar/leases", patAuth, needScope("radar:write"), wrap((req, res) => {
    const pat = patCtx(req);
    const leases = v2.listLeases(pat.teamId);
    res.json({ leases, conflicts: detectRadarConflicts(leases) });
  }));

  router.post("/api/v2/external/work-items/:id/handoff", patAuth, needScope("work_items:write"), wrap((req, res) => {
    const parsed = HandoffBodySchema.safeParse(req.body);
    if (!parsed.success) return invalid(res, parsed.error);
    const pat = patCtx(req);
    const node = v2.listNodes(pat.teamId).find((n) => n.id === ps(req, "id"));
    if (!node) { res.status(404).json({ error: "not_found" }); return; }
    const id = v2.saveHandoff(pat.teamId, node.id, pat.userId, JSON.stringify(parsed.data));
    v2.patchNode(pat.teamId, node.id, { status: "handoff_ready" });
    res.json({ ok: true, handoffId: id });
  }));

  router.post("/api/v2/external/work-items/:id/submit", patAuth, needScope("work_items:write"), wrap((req, res) => {
    const parsed = ExternalSubmitBodySchema.safeParse(req.body);
    if (!parsed.success) return invalid(res, parsed.error);
    const pat = patCtx(req);
    const node = v2.listNodes(pat.teamId).find((n) => n.id === ps(req, "id") && n.kind === "work");
    if (!node) { res.status(404).json({ error: "not_found" }); return; }
    const rawKey = req.header("idempotency-key") ?? createHash("sha256").update(JSON.stringify(parsed.data)).digest("hex");
    const key = `submit:${rawKey}`;
    const cached = v2.getIdempotency(key, pat.teamId);
    if (cached) { res.json(cached); return; }

    const allChecksPassed = parsed.data.verificationReceipts.length > 0
      && parsed.data.verificationReceipts.every((r) => r.exitCode === 0);
    const redlines = String(node.meta?.forbiddenPaths ?? "").split(/[,;]/).map((s) => s.trim()).filter(Boolean);
    const touched = parsed.data.intentGroups.flatMap((g) => g.files.map((f) => f.path))
      .filter((p) => redlines.some((prefix) => p === prefix || p.startsWith(prefix.endsWith("/") ? prefix : `${prefix}/`)));
    if (touched.length) { res.status(422).json({ error: "contract_violation", forbiddenPathsTouched: touched }); return; }

    const proof = v2.saveProof(pat.teamId, node.id, pat.userId, parsed.data);
    v2.setNodeStatus(pat.teamId, node.id, "in_review");
    const response = {
      ok: true, proofId: proof.id, workItemStatus: "in_review",
      contractCheck: { allRequiredChecksPassed: allChecksPassed, forbiddenPathsTouched: [] },
      notifiedReviewers: [] as string[], blueprintNodeId: node.id,
    };
    v2.setIdempotency(key, pat.teamId, response);
    res.json(response);
    const members = store.getWorkspaceTeam(pat.teamId, pat.userId)?.members.map((m) => m.user.id) ?? [];
    publishBroadcast({
      userIds: members,
      event: {
        type: "work_submitted", teamId: pat.teamId, nodeId: node.id, proofId: proof.id,
        sourcePlatform: parsed.data.sourcePlatform, actorName: store.findUserById(pat.userId)?.displayName ?? pat.userId,
      } as unknown as WsServerEvent,
    });
  }));

  router.get("/api/v2/external/conventions", patAuth, needScope("conventions:read"), wrap((req, res) => {
    const pat = patCtx(req);
    const items = v2.listConventions(pat.teamId, "active");
    const paths = typeof req.query.paths === "string" ? req.query.paths.split(",").filter(Boolean) : [];
    res.json({
      items: items.filter((c) => paths.length === 0 || c.anchorPaths.some((p) => paths.some((q) => p === q || p.startsWith(q))))
        .map(withVouchCount),
    });
  }));

  router.post("/api/v2/external/conventions/propose", patAuth, needScope("conventions:write"), wrap((req, res) => {
    const parsed = ConventionCreateBodySchema.safeParse(req.body);
    if (!parsed.success) return invalid(res, parsed.error);
    const pat = patCtx(req);
    const item = v2.insertConvention(pat.teamId, pat.userId, parsed.data);
    res.status(201).json({ item: withVouchCount(item) });
  }));

  /* ─────────────── 团队时间协调（脱敏忙碌时段 → 云端全员空闲计算） ─────────────── */

  router.put("/api/schedule/busy", authOnly, wrap((req, res) => {
    const parsed = PutScheduleBusyBodySchema.safeParse(req.body);
    if (!parsed.success) return invalid(res, parsed.error);
    const uid = (req as Request & { userId: string }).userId;
    const merged = mergeBusyIntervals(parsed.data.intervals);
    const saved = v2.upsertUserBusySlots(uid, {
      revision: parsed.data.revision,
      tzOffsetMin: parsed.data.tzOffsetMin,
      intervals: merged,
    });
    const teams = store.listWorkspaceTeams(uid);
    if (saved.accepted) {
      for (const team of teams) {
        scheduleTeamAvailabilityBroadcast(team.id, uid, parsed.data.tzOffsetMin);
      }
    }
    res.json({
      ok: true,
      accepted: saved.accepted,
      revision: saved.revision,
      updatedAt: saved.updatedAt,
      affectedTeamIds: teams.map((t) => t.id),
    });
  }));

  router.get("/api/teams/:id/availability", authOnly, wrap((req, res) => {
    const c = ctx(req, res);
    if (!c) return;
    const tzRaw = Number(req.query.tzOffsetMin);
    const tzOffsetMin = Number.isFinite(tzRaw) ? Math.max(-840, Math.min(840, Math.floor(tzRaw))) : -480;
    const daysRaw = Number(req.query.days);
    const days = Number.isFinite(daysRaw) ? Math.max(1, Math.min(14, Math.floor(daysRaw))) : 7;
    const minFreeRaw = Number(req.query.minFreeMin);
    const minFreeMin = Number.isFinite(minFreeRaw) ? Math.max(15, Math.min(240, Math.floor(minFreeRaw))) : 30;
    const dateParam = typeof req.query.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(req.query.date)
      ? req.query.date
      : formatDateKeyInOffset(nowMs(), tzOffsetMin);

    const snapshot = computeCachedAvailability(
      c.teamId,
      c.members,
      dateParam,
      days,
      tzOffsetMin,
      minFreeMin,
    );
    res.json(snapshot);
  }));

  router.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    res.status(500).json({ error: "internal", detail: error instanceof Error ? error.message.slice(0, 300) : undefined });
  });

  return router;
}

function withVouchCount(item: import("@heming/shared").TeamConventionDTO) {
  return { ...item, vouchCount: item.vouches.length };
}
