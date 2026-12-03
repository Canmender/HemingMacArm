/**
 * 和鸣 2.0 前端数据接入层（严格按 CONTRACT.md 的 URL / body / 错误码）。
 *
 * 为什么这里同时有 `remoteBlueprintBackend` 与 `createLocalBlueprintBackend`：
 * 双端并行施工期间服务端 2.0 端点可能尚未落地，桌面单机模式与浏览器预览也没有团队。
 * 画桌必须能开工，不能因为一个 404 就把整页变成错误提示——所以：
 *   1. 先试远端；`404 / 网络错误` 视为「后端未就绪」，降级到本机后备后端；
 *   2. 后备后端只在内存里维护同一套契约对象，校验规则与服务端一致（v2Contract.checkWire）；
 *   3. 降级状态由 store 记成 `localOnly`，界面上以一句低调的「本机草图」标注，不假装已同步。
 * 不做的事：不伪造已连通的假象、不把本地数据说成团队数据。
 */
import { ApiError, api, fetchWorkspaceTeam, fetchWorkspaceTeams } from "./api.js";
import { checkWire } from "./blueprint/derive.js";
import {
  NUDGE_COOLDOWN_MS,
  clampSummary,
  nextNodeCode,
  type BlueprintNodeDTO,
  type BlueprintNodeKind,
  type BlueprintPinType,
  type BlueprintSnapshotDTO,
  type BlueprintWireDTO,
  type CreateNodeInput,
  type ExternalTokenCreatedDTO,
  type ExternalTokenDTO,
  type ExternalTokenScope,
  type FriendDTO,
  type FriendRequestDTO,
  type MarginaliaInput,
  type MemberLoadDTO,
  type OverloadWarningDTO,
  type PatchNodeInput,
  type RadarConflictDTO,
  type TeamBoardDTO,
  type TeamAvailabilitySnapshotDTO,
  type TeamConventionDTO,
  type TeamMemberDTO,
  type WireEndpoints,
  type WorkItemStatus,
} from "./v2Contract.js";

/* ────────────────────────────── 团队上下文 ────────────────────────────── */

export interface TeamMemberBrief {
  userId: string;
  displayName: string;
  role: "owner" | "manager" | "member";
  online: boolean;
}

export interface TeamContext {
  teamId: string;
  teamName: string;
  members: TeamMemberBrief[];
  /** true = 没有可用团队（本机单机），所有 2.0 数据走本机后备后端。 */
  local: boolean;
}

/** 本机单机模式的合成团队号：不与任何服务端 ID 冲突。 */
export const LOCAL_TEAM_ID = "local-desk";

/**
 * 取当前账号的第一个团队作为共创桌的协同域。
 *
 * 没有团队 / 拉取失败都返回 null（调用方据此进本机模式），不抛：共创桌本身
 * 是「一个人也能画」的桌面，团队协同只是它的上行能力。
 */
export async function resolveTeamContext(teamId?: string): Promise<TeamContext | null> {
  try {
    const list = await fetchWorkspaceTeams();
    const team = teamId ? list.teams.find((item) => item.id === teamId) : list.teams[0];
    if (!team) return null;
    const snapshot = await fetchWorkspaceTeam(team.id);
    return {
      teamId: team.id,
      teamName: team.name,
      local: false,
      members: snapshot.members.map((member) => ({
        userId: member.user.id,
        displayName: member.user.displayName,
        role: member.role,
        online: member.online ?? false,
      })),
    };
  } catch {
    return null;
  }
}

export interface BoardSnapshotDTO {
  id: string;
  teamId: string;
  label: string;
  createdBy: string;
  createdAt: string;
  nodes: BlueprintNodeDTO[];
  wires: BlueprintWireDTO[];
}

export async function fetchBoardSnapshots(teamId: string): Promise<BoardSnapshotDTO[]> {
  const payload = await api<{ snapshots: BoardSnapshotDTO[] }>(`/api/teams/${encodeURIComponent(teamId)}/blueprint/snapshots`);
  return payload.snapshots;
}

export async function createBoardSnapshot(teamId: string, label = "手动打点"): Promise<BoardSnapshotDTO> {
  const payload = await api<{ snapshot: BoardSnapshotDTO }>(`/api/teams/${encodeURIComponent(teamId)}/blueprint/snapshots`, {
    method: "POST",
    body: JSON.stringify({ label }),
  });
  return payload.snapshot;
}

export async function restoreBoardSnapshot(teamId: string, snapshotId: string): Promise<void> {
  await api<{ ok: true }>(`/api/teams/${encodeURIComponent(teamId)}/blueprint/snapshots/${encodeURIComponent(snapshotId)}/restore`, {
    method: "POST",
  });
}
export async function fetchTeamBoards(teamId: string): Promise<TeamBoardDTO[]> {
  const payload = await api<{ boards: TeamBoardDTO[] }>(`/api/teams/${encodeURIComponent(teamId)}/boards`);
  return payload.boards;
}

export async function createTeamBoard(teamId: string, name: string): Promise<TeamBoardDTO> {
  const payload = await api<{ board: TeamBoardDTO }>(`/api/teams/${encodeURIComponent(teamId)}/boards`, {
    method: "POST",
    body: JSON.stringify({ name }),
  });
  return payload.board;
}

export async function renameTeamBoard(teamId: string, boardId: string, name: string): Promise<TeamBoardDTO> {
  const payload = await api<{ board: TeamBoardDTO }>(
    `/api/teams/${encodeURIComponent(teamId)}/boards/${encodeURIComponent(boardId)}`,
    { method: "PATCH", body: JSON.stringify({ name }) },
  );
  return payload.board;
}

export async function deleteTeamBoard(teamId: string, boardId: string): Promise<void> {
  await api<{ ok: true }>(`/api/teams/${encodeURIComponent(teamId)}/boards/${encodeURIComponent(boardId)}`, {
    method: "DELETE",
  });
}

/** 实时队友光标：80ms 节流由调用方控制，服务端只做团队广播、不落库。 */
export async function sendTeamPresence(
  teamId: string,
  input: { x: number; y: number; mode: "browse" | "drag" | "wire"; boardId?: string; nodeId?: string; nodeX?: number; nodeY?: number },
): Promise<void> {
  await api<void>(`/api/teams/${encodeURIComponent(teamId)}/presence`, {
    method: "POST",
    body: JSON.stringify(input),
  });
}

/** 隐私脱敏上传本人忙碌时间段（不含任何日程标题/正文），触发云端实时重算。 */
export async function syncMyBusySchedule(input: {
  revision: number;
  tzOffsetMin: number;
  intervals: Array<{ startMs: number; endMs: number }>;
}): Promise<{ ok: boolean; accepted: boolean; revision: number; updatedAt: string; affectedTeamIds: string[] }> {
  return api(`/api/schedule/busy`, {
    method: "PUT",
    body: JSON.stringify(input),
  });
}

/** 获取指定团队的全员空闲与忙碌热力时段快照。 */
export async function fetchTeamAvailability(
  teamId: string,
  opts?: { date?: string; days?: number; tzOffsetMin?: number; minFreeMin?: number },
): Promise<TeamAvailabilitySnapshotDTO> {
  const params = new URLSearchParams();
  if (opts?.date) params.set("date", opts.date);
  if (opts?.days !== undefined) params.set("days", String(opts.days));
  if (opts?.tzOffsetMin !== undefined) params.set("tzOffsetMin", String(opts.tzOffsetMin));
  if (opts?.minFreeMin !== undefined) params.set("minFreeMin", String(opts.minFreeMin));
  const qs = params.toString();
  return api<TeamAvailabilitySnapshotDTO>(
    `/api/teams/${encodeURIComponent(teamId)}/availability${qs ? `?${qs}` : ""}`,
  );
}
/* ────────────────────────────── 蓝图后端抽象 ────────────────────────────── */

export interface BlueprintBackend {
  readonly kind: "remote" | "local";
  load(teamId: string, boardId?: string): Promise<BlueprintSnapshotDTO>;
  createNode(teamId: string, input: CreateNodeInput, boardId?: string): Promise<{ node: BlueprintNodeDTO; overloadWarning?: OverloadWarningDTO }>;
  patchNode(teamId: string, nodeId: string, patch: PatchNodeInput, boardId?: string): Promise<{ node: BlueprintNodeDTO }>;
  deleteNode(teamId: string, nodeId: string, boardId?: string): Promise<{ ok: true; removedWireIds: string[] }>;
  createWire(teamId: string, endpoints: WireEndpoints, boardId?: string): Promise<{ wire: BlueprintWireDTO; conflicts: RadarConflictDTO[] }>;
  patchWire(teamId: string, wireId: string, meta: NonNullable<BlueprintWireDTO["meta"]>, boardId?: string): Promise<{ wire: BlueprintWireDTO }>;
  deleteWire(teamId: string, wireId: string, boardId?: string): Promise<{ ok: true; conflicts: RadarConflictDTO[] }>;
  nudge(teamId: string, nodeId: string): Promise<{ ok: true; nudgeCount: number }>;
  review(
    teamId: string,
    nodeId: string,
    decision: "accept" | "reject",
    marginalia?: MarginaliaInput[],
  ): Promise<{ ok: true; status: WorkItemStatus; unlockedNodeIds: string[] }>;
}

const teamPath = (teamId: string, suffix: string, boardId?: string) => {
  const base = `/api/teams/${encodeURIComponent(teamId)}${suffix}`;
  return boardId && boardId !== teamId ? `${base}?boardId=${encodeURIComponent(boardId)}` : base;
};

/** 真·远端后端：一个字段不加、一个字段不漏地照契约发请求。 */
export const remoteBlueprintBackend: BlueprintBackend = {
  kind: "remote",
  load: (teamId, boardId) => api<BlueprintSnapshotDTO>(teamPath(teamId, "/blueprint", boardId)),
  createNode: (teamId, input, boardId) =>
    api<{ node: BlueprintNodeDTO; overloadWarning?: OverloadWarningDTO }>(
      teamPath(teamId, "/blueprint/nodes", boardId),
      {
        method: "POST",
        // 只发契约里有的字段：`ownerName` 是本机后备后端自己的便利字段，不发出去。
        body: JSON.stringify({
          kind: input.kind,
          title: input.title,
          ...(input.summary !== undefined ? { summary: input.summary } : {}),
          ...(input.ownerId !== undefined ? { ownerId: input.ownerId } : {}),
          ...(input.dueLabel !== undefined ? { dueLabel: input.dueLabel } : {}),
          x: input.x,
          y: input.y,
          ...(input.meta !== undefined ? { meta: input.meta } : {}),
        }),
      },
    ),
  patchNode: (teamId, nodeId, patch, boardId) => {
    // ownerName 只服务本机便利字段，远端契约只收 ownerId。
    const { ownerName: _ownerName, ...wirePatch } = patch;
    return api<{ node: BlueprintNodeDTO }>(teamPath(teamId, `/blueprint/nodes/${encodeURIComponent(nodeId)}`, boardId), {
      method: "PATCH",
      body: JSON.stringify(wirePatch),
    });
  },
  deleteNode: (teamId, nodeId, boardId) =>
    api<{ ok: true; removedWireIds: string[] }>(
      teamPath(teamId, `/blueprint/nodes/${encodeURIComponent(nodeId)}`, boardId),
      { method: "DELETE" },
    ),
  createWire: (teamId, endpoints, boardId) =>
    api<{ wire: BlueprintWireDTO; conflicts: RadarConflictDTO[] }>(
      teamPath(teamId, "/blueprint/wires", boardId),
      { method: "POST", body: JSON.stringify(endpoints) },
    ),
  patchWire: (teamId, wireId, meta, boardId) =>
    api<{ wire: BlueprintWireDTO }>(
      teamPath(teamId, `/blueprint/wires/${encodeURIComponent(wireId)}`, boardId),
      { method: "PATCH", body: JSON.stringify({ meta }) },
    ),
  deleteWire: (teamId, wireId, boardId) =>
    api<{ ok: true; conflicts: RadarConflictDTO[] }>(
      teamPath(teamId, `/blueprint/wires/${encodeURIComponent(wireId)}`, boardId),
      { method: "DELETE" },
    ),
  nudge: (teamId, nodeId) =>
    api<{ ok: true; nudgeCount: number }>(
      teamPath(teamId, `/work-items/${encodeURIComponent(nodeId)}/nudge`),
      { method: "POST" },
    ),
  review: (teamId, nodeId, decision, marginalia) =>
    api<{ ok: true; status: WorkItemStatus; unlockedNodeIds: string[] }>(
      teamPath(teamId, `/work-items/${encodeURIComponent(nodeId)}/review`),
      {
        method: "POST",
        body: JSON.stringify(marginalia && marginalia.length > 0 ? { decision, marginalia } : { decision }),
      },
    ),
};

/** 本机后备后端：与客户端同一套校验；可显式接入 localStorage 持久化。 */
export interface LocalBlueprintBackendOptions {
  now?: () => number;
  idFactory?: (prefix: string) => string;
  seed?: BlueprintSnapshotDTO;
  /** 生产路径传入稳定 key；测试不传时保持纯内存，不污染 jsdom 的 localStorage。 */
  persistKey?: string;
}

export interface LocalBlueprintBackend extends BlueprintBackend {
  snapshot(): BlueprintSnapshotDTO;
}

/** 单机蓝图按「团队 + 真实用户」隔离，避免换账号后读到上一个人的画桌。 */
export function localBlueprintStorageKey(teamId: string, userId: string | null | undefined): string {
  return `heming.blueprint.v2:${teamId}:${userId ?? "anonymous"}`;
}

interface StoredLocalBlueprint {
  nodes: BlueprintNodeDTO[];
  wires: BlueprintWireDTO[];
}

function readStoredBlueprint(key: string | undefined): StoredLocalBlueprint | null {
  if (!key || typeof localStorage === "undefined") return null;
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredLocalBlueprint>;
    if (!Array.isArray(parsed.nodes) || !Array.isArray(parsed.wires)) return null;
    return {
      nodes: parsed.nodes.filter((node): node is BlueprintNodeDTO => Boolean(node) && typeof node === "object"),
      wires: parsed.wires.filter((wire): wire is BlueprintWireDTO => Boolean(wire) && typeof wire === "object"),
    };
  } catch {
    return null;
  }
}

function writeStoredBlueprint(key: string | undefined, nodes: BlueprintNodeDTO[], wires: BlueprintWireDTO[]): void {
  if (!key || typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(key, JSON.stringify({ nodes, wires }));
  } catch {
    // 配额满/隐私模式：本次会话仍可用，下次启动再按可写入情况恢复。
  }
}

export function createLocalBlueprintBackend(options: LocalBlueprintBackendOptions = {}): LocalBlueprintBackend {
  const now = options.now ?? (() => Date.now());
  let counter = 0;
  const idFactory = options.idFactory ?? ((prefix: string) => `${prefix}-${(counter += 1).toString(36)}-${now().toString(36)}`);
  const stored = options.seed ? null : readStoredBlueprint(options.persistKey);

  let nodes: BlueprintNodeDTO[] = options.seed ? [...options.seed.nodes] : stored ? [...stored.nodes] : [];
  let wires: BlueprintWireDTO[] = options.seed ? [...options.seed.wires] : stored ? [...stored.wires] : [];
  const nudgedAt = new Map<string, number>();
  const persist = () => writeStoredBlueprint(options.persistKey, nodes, wires);

  const findNode = (id: string): BlueprintNodeDTO | undefined => nodes.find((node) => node.id === id);
  const touch = (node: BlueprintNodeDTO, patch: Partial<BlueprintNodeDTO>): BlueprintNodeDTO => {
    const next = { ...node, ...patch, updatedAt: new Date(now()).toISOString() };
    nodes = nodes.map((item) => (item.id === node.id ? next : item));
    return next;
  };

  return {
    kind: "local",
    snapshot: () => ({ nodes: [...nodes], wires: [...wires], conflicts: [], memberLoads: deriveMemberLoadsFromNodes(nodes) }),
    async load() {
      return { nodes: [...nodes], wires: [...wires], conflicts: [], memberLoads: deriveMemberLoadsFromNodes(nodes) };
    },
    async createNode(teamId, input) {
      const node: BlueprintNodeDTO = {
        id: idFactory("node"),
        teamId,
        kind: input.kind,
        code: nextNodeCode(input.kind, nodes),
        title: input.title.trim(),
        summary: clampSummary(input.summary ?? ""),
        ownerId: input.ownerId ?? null,
        ownerName: input.ownerName ?? "",
        ...(input.dueLabel ? { dueLabel: input.dueLabel } : {}),
        ...(input.meta ? { meta: input.meta } : {}),
        x: input.x,
        y: input.y,
        nudgeCount: 0,
        updatedAt: new Date(now()).toISOString(),
      };
      const withStatus: BlueprintNodeDTO =
        input.kind === "work" || input.kind === "review"
          ? { ...node, status: input.kind === "review" ? "in_review" : "unclaimed" }
          : node;
      nodes = [...nodes, withStatus];
      persist();
      return { node: withStatus };
    },
    async patchNode(_teamId, nodeId, patch) {
      const node = findNode(nodeId);
      if (!node) throw new ApiError(404, "not_found");
      const { title, summary, ownerId, ownerName, status, x, y, dueLabel, meta } = patch;
      const next = touch(node, {
        ...(title !== undefined ? { title: title.trim() } : {}),
        ...(summary !== undefined ? { summary: clampSummary(summary) } : {}),
        ...(ownerId !== undefined ? { ownerId, ownerName: ownerName ?? node.ownerName } : {}),
        ...(status !== undefined ? { status } : {}),
        ...(x !== undefined ? { x } : {}),
        ...(y !== undefined ? { y } : {}),
        ...(dueLabel !== undefined ? { dueLabel } : {}),
        ...(meta !== undefined ? { meta } : {}),
      });
      persist();
      return { node: next };
    },
    async deleteNode(_teamId, nodeId) {
      const removedWireIds = wires.filter((wire) => wire.fromNode === nodeId || wire.toNode === nodeId).map((wire) => wire.id);
      nodes = nodes.filter((node) => node.id !== nodeId);
      wires = wires.filter((wire) => !removedWireIds.includes(wire.id));
      nudgedAt.delete(nodeId);
      persist();
      return { ok: true, removedWireIds };
    },
    async createWire(_teamId, endpoints) {
      const check = checkWire(nodes, wires, endpoints);
      if (!check.ok) {
        // 与契约的错误码一致：成环 409、类型不匹配 422，其余按 400 处理。
        const status = check.code === "dependency_cycle" ? 409 : check.code === "pin_type_mismatch" ? 422 : 400;
        throw new ApiError(status, check.code);
      }
      const wire: BlueprintWireDTO = {
        id: idFactory("wire"),
        fromNode: endpoints.fromNode,
        fromPin: endpoints.fromPin,
        toNode: endpoints.toNode,
        toPin: endpoints.toPin,
        type: check.type,
        ...(endpoints.meta ? { meta: { ...endpoints.meta } } : {}),
      };
      wires = [...wires, wire];
      persist();
      return { wire, conflicts: [] };
    },
    async patchWire(_teamId, wireId, meta) {
      const current = wires.find((wire) => wire.id === wireId);
      if (!current) throw new ApiError(404, "not_found");
      const wire = { ...current, meta: { ...meta } };
      wires = wires.map((item) => item.id === wireId ? wire : item);
      persist();
      return { wire };
    },
    async deleteWire(_teamId, wireId) {
      wires = wires.filter((wire) => wire.id !== wireId);
      persist();
      return { ok: true, conflicts: [] };
    },
    async nudge(_teamId, nodeId) {
      const node = findNode(nodeId);
      if (!node) throw new ApiError(404, "not_found");
      const last = nudgedAt.get(nodeId);
      if (last !== undefined && now() - last < NUDGE_COOLDOWN_MS) throw new ApiError(429, "nudge_cooldown");
      nudgedAt.set(nodeId, now());
      const next = touch(node, { nudgeCount: (node.nudgeCount ?? 0) + 1 });
      persist();
      return { ok: true, nudgeCount: next.nudgeCount ?? 1 };
    },
    async review(_teamId, nodeId, decision) {
      const node = findNode(nodeId);
      if (!node) throw new ApiError(404, "not_found");
      const status: WorkItemStatus = decision === "accept" ? "accepted" : "changes_needed";
      touch(node, { status });
      // 机制 A 的本机近似：直接下游若所有前置都已落印，就从 blocked 解锁。
      const unlockedNodeIds = decision === "accept" ? unlockReadyDownstream(nodes, wires, nodeId) : [];
      for (const id of unlockedNodeIds) {
        const target = findNode(id);
        if (target && target.status === "blocked") touch(target, { status: "active" });
      }
      persist();
      return { ok: true, status, unlockedNodeIds };
    },
  };
}

/** 本机解锁：nodeId 落印后，直接下游里「全部前置已 accepted」的节点。 */
function unlockReadyDownstream(
  nodes: BlueprintNodeDTO[],
  wires: BlueprintWireDTO[],
  acceptedNodeId: string,
): string[] {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const downstream = wires.filter((wire) => wire.fromNode === acceptedNodeId && wire.type === "flow").map((wire) => wire.toNode);
  const unlocked: string[] = [];
  for (const id of new Set(downstream)) {
    const preds = wires.filter((wire) => wire.toNode === id && wire.type === "flow").map((wire) => byId.get(wire.fromNode));
    if (preds.length === 0) continue;
    const allAccepted = preds.every((pred) => pred !== undefined && pred.status === "accepted");
    if (allAccepted) unlocked.push(id);
  }
  return unlocked;
}

/** 从卡片自身推成员负荷：远端给了 memberLoads 就用远端的，否则按名下卡片算。 */
export function deriveMemberLoadsFromNodes(nodes: ReadonlyArray<BlueprintNodeDTO>): MemberLoadDTO[] {
  const map = new Map<string, MemberLoadDTO>();
  for (const node of nodes) {
    if (node.ownerId === null) continue;
    if (node.kind !== "work" && node.kind !== "review") continue;
    if (node.status !== "active" && node.status !== "changes_needed" && node.status !== "in_review") continue;
    const current = map.get(node.ownerId) ?? {
      userId: node.ownerId,
      displayName: node.ownerName,
      activeCount: 0,
      loadScore: 0,
    };
    current.activeCount += 1;
    current.loadScore += 1;
    current.overloaded = current.activeCount >= 5 || current.loadScore >= 7;
    map.set(node.ownerId, current);
  }
  return [...map.values()].sort((a, b) => b.loadScore - a.loadScore);
}

/** 远端是否「2.0 端点还没上」：404 与网络层失败都算；401/403/5xx 不算（那是真错误）。 */
export function isBackendUnavailable(error: unknown): boolean {
  if (error instanceof ApiError) return error.status === 404 || error.status === 405 || error.status === 501;
  return error instanceof TypeError;
}

/* ───────────────────────────────── 好友 ───────────────────────────────── */

export const friendsApi = {
  search: (keyword: string) =>
    api<{
      users: Array<{
        id: string;
        username: string;
        displayName: string;
        online: boolean;
        relation: "friend" | "outgoing_pending" | "incoming_pending" | "none";
      }>;
    }>(`/api/friends/search?q=${encodeURIComponent(keyword)}`),
  request: (toUserId: string, note?: string) =>
    api<{ request: FriendRequestDTO }>("/api/friends/requests", {
      method: "POST",
      body: JSON.stringify(note ? { toUserId, note } : { toUserId }),
    }),
  requests: () => api<{ incoming: FriendRequestDTO[]; outgoing: FriendRequestDTO[] }>("/api/friends/requests"),
  review: (requestId: string, decision: "accept" | "reject") =>
    api<{ ok: true; friendship?: FriendDTO }>(`/api/friends/requests/${encodeURIComponent(requestId)}/review`, {
      method: "POST",
      body: JSON.stringify({ decision }),
    }),
  list: () => api<{ friends: FriendDTO[] }>("/api/friends"),
  remove: (userId: string) =>
    api<{ ok: true }>(`/api/friends/${encodeURIComponent(userId)}`, { method: "DELETE" }),
  inviteToTeam: (teamId: string, friendUserId: string) =>
    api<{ ok: true; member: TeamMemberDTO }>(
      teamPath(teamId, "/members/invite-friend"),
      { method: "POST", body: JSON.stringify({ friendUserId }) },
    ),
};

/* ─────────────────────────────── 开放接口令牌 ─────────────────────────────── */

export const externalTokenApi = {
  list: (teamId: string) => api<{ tokens: ExternalTokenDTO[] }>(teamPath(teamId, "/external-tokens")),
  create: (teamId: string, body: { label: string; scopes: ExternalTokenScope[]; expiresInDays?: number }) =>
    api<ExternalTokenCreatedDTO>(teamPath(teamId, "/external-tokens"), {
      method: "POST",
      body: JSON.stringify(body),
    }),
  revoke: (teamId: string, tokenId: string) =>
    api<{ ok: true }>(teamPath(teamId, `/external-tokens/${encodeURIComponent(tokenId)}`), { method: "DELETE" }),
};

/* ─────────────────────────────── 团队约定 / 雷达 ─────────────────────────────── */

export const conventionsApi = {
  active: (teamId: string) =>
    api<{ items: TeamConventionDTO[] }>(teamPath(teamId, "/conventions?status=active")),
  propose: (
    teamId: string,
    body: { category: TeamConventionDTO["category"]; title: string; bodyCiphertext: string; anchorPaths: string[]; repoFingerprint?: string },
  ) => api<{ item: TeamConventionDTO }>(teamPath(teamId, "/conventions"), { method: "POST", body: JSON.stringify(body) }),
};

export const radarApi = {
  heartbeat: (
    teamId: string,
    body: {
      repoFingerprint: string;
      branch: string;
      clientKind: string;
      workItemId?: string;
      intentSummary: string;
      touchedFiles: Array<{ path: string; mode: "reading" | "editing" }>;
    },
  ) =>
    api<{ leaseId: string; expiresAt: string; conflicts: RadarConflictDTO[] }>(
      teamPath(teamId, "/radar/heartbeat"),
      { method: "POST", body: JSON.stringify(body) },
    ),
  leases: (teamId: string) =>
    api<{ leases: unknown[]; conflicts: RadarConflictDTO[] }>(teamPath(teamId, "/radar/leases")),
};

/* ─────────────────────────────── 便捷导出 ─────────────────────────────── */

export const v2Api = {
  resolveTeamContext,
  remoteBlueprintBackend,
  createLocalBlueprintBackend,
  friends: friendsApi,
  externalTokens: externalTokenApi,
  conventions: conventionsApi,
  radar: radarApi,
};

/** 卡片类型 → 初始标题。建卡后立即进入可编辑卷宗，用户可当场改名。 */
export const DEFAULT_NODE_TITLE: Record<BlueprintNodeKind, string> = {
  work: "工作项",
  review: "编审",
  repo: "仓库模块",
  rule: "团队约定",
  handoff: "交接",
};

/** 引脚类型 → 默认连线颜色 class（供 SVG 与卡片共用一套语义）。 */
export const pinTypeClass = (type: BlueprintPinType): string => `bp-pin--${type}`;
