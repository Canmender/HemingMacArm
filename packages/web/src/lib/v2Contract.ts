/**
 * 和鸣 2.0 前端契约（本地类型镜像）。
 *
 * 冻结真源是 `docs/DATA-AND-API.md` 与智能体 A 的
 * `packages/shared` 实现。双端合流前，web 侧**不 import @heming/shared 的 2.0 类型**：
 * 那会让本分支在 A 合并前无法编译，也会把「契约不匹配」的发现推迟到合流当天。
 * 合流时把这里的类型整体换成 `@heming/shared/v2` 的 re-export 即可，字段名逐字一致。
 *
 * 本文件只放类型、冻结常量与无依赖的纯格式化函数；请求与校验分别在 `v2Api.ts`
 * 与 `blueprint/derive.ts`。
 */

/* ── 枚举 ─────────────────────────────────────────────────────────────── */

export type BlueprintNodeKind = "work" | "review" | "repo" | "rule" | "handoff";

export type BlueprintPinType = "flow" | "handoff" | "rule" | "repo";

export type BlueprintPinDir = "in" | "out";

export type WorkItemStatus =
  | "unclaimed"
  | "active"
  | "handoff_ready"
  | "in_review"
  | "changes_needed"
  | "accepted"
  | "blocked";

export type TeamRole = "owner" | "manager" | "member";

export type ClientKind = "desktop" | "cli" | "mcp_claude_code" | "mcp_cursor" | "mcp_other";

export type ExternalTokenScope =
  | "work_items:read"
  | "work_items:write"
  | "conventions:read"
  | "conventions:write"
  | "radar:write";

/* ── 引脚槽（契约 §1：前后端必须逐字一致） ─────────────────────────────── */

export interface BlueprintPinSpec {
  /** 冻结槽位 ID，形如 `flow_in`。报给服务端的就是它。 */
  id: string;
  dir: BlueprintPinDir;
  type: BlueprintPinType;
  /** 悬停提示的人话，不出现「引脚/节点」这类实现词。 */
  label: string;
}

/** 这张表是唯一真源：画桌渲染槽、拖线判兼容、校验判错都读它。 */
export const PIN_SLOTS: Readonly<Record<BlueprintNodeKind, readonly BlueprintPinSpec[]>> = {
  work: [
    { id: "flow_in", dir: "in", type: "flow", label: "接执行流" },
    { id: "rule_in", dir: "in", type: "rule", label: "受约定约束" },
    { id: "handoff_in", dir: "in", type: "handoff", label: "接交接" },
    { id: "flow_out", dir: "out", type: "flow", label: "往下交执行流" },
    { id: "repo_out", dir: "out", type: "repo", label: "改这个仓库路径" },
    { id: "handoff_out", dir: "out", type: "handoff", label: "留下交接" },
  ],
  review: [
    { id: "flow_in", dir: "in", type: "flow", label: "待验收的执行流" },
    { id: "flow_out", dir: "out", type: "flow", label: "验收后放行" },
  ],
  repo: [
    { id: "repo_in", dir: "in", type: "repo", label: "收代码路径" },
    { id: "rule_in", dir: "in", type: "rule", label: "受约定约束" },
    { id: "repo_wt", dir: "out", type: "repo", label: "分列 Worktree" },
  ],
  rule: [{ id: "rule_out", dir: "out", type: "rule", label: "约束这些工作" }],
  handoff: [
    { id: "handoff_in", dir: "in", type: "handoff", label: "收交接" },
    { id: "handoff_out", dir: "out", type: "handoff", label: "继续往下交" },
  ],
};

export const PIN_TYPE_LABEL: Record<BlueprintPinType, string> = {
  flow: "执行流",
  handoff: "交接",
  rule: "工程约定",
  repo: "代码路径",
};

/* ── 蓝图 ─────────────────────────────────────────────────────────────── */

export interface BlueprintNodeDTO {
  id: string;
  teamId: string;
  kind: BlueprintNodeKind;
  /** 人读编号，例如 `#W-12` / `REPO-03`。服务端生成，前端只展示。 */
  code: string;
  title: string;
  /** ≤120 字：一句话说清「改成什么样」，不写过程。 */
  summary: string;
  ownerId: string | null;
  ownerName: string;
  status?: WorkItemStatus;
  dueLabel?: string;
  nudgeCount?: number;
  x: number;
  y: number;
  meta?: Record<string, string | number | boolean>;
  updatedAt: string;
}

export interface BlueprintWireDTO {
  id: string;
  fromNode: string;
  fromPin: string;
  toNode: string;
  toPin: string;
  type: BlueprintPinType;
  /** 兼容扩展：`wireLabel` 等。旧数据无此字段。 */
  meta?: Record<string, string | number | boolean>;
}

/** 一条待提交的连线（服务端 body 的四个端点 + 类型）。 */
export interface WireEndpoints {
  fromNode: string;
  fromPin: string;
  toNode: string;
  toPin: string;
  type: BlueprintPinType;
  meta?: Record<string, string | number | boolean>;
}

export interface RadarConflictActor {
  userId: string;
  displayName: string;
  branch: string;
  clientKind: string;
  workItemId?: string;
}

export interface RadarConflictDTO {
  repoFingerprint: string;
  filePath: string;
  actors: RadarConflictActor[];
}

/**
 * 席位负荷。契约只规定了「未完成 ≥5 项或负荷分 ≥7 报过载」（机制 B），
 * 字段名在这里定死：远端按这套返回，本机后备后端按同一套推导。
 */
export interface MemberLoadDTO {
  userId: string;
  displayName: string;
  /** 名下仍在动的工作项数（active + changes_needed + in_review）。 */
  activeCount: number;
  /** 有效负荷分：high×2 + normal×1 + low×0.5。 */
  loadScore: number;
  overloaded?: boolean;
  /** 未完成总数（含 blocked / unclaimed），看板上的红点计数用它。 */
  openCount?: number;
}

export interface OverloadWarningDTO {
  userId: string;
  displayName: string;
  activeCount: number;
  loadScore: number;
}

export interface BlueprintSnapshotDTO {
  nodes: BlueprintNodeDTO[];
  wires: BlueprintWireDTO[];
  conflicts: RadarConflictDTO[];
  memberLoads: MemberLoadDTO[];
}

export interface CreateNodeInput {
  kind: BlueprintNodeKind;
  title: string;
  summary?: string;
  ownerId?: string | null;
  /** 只在请求里省略，本机后备后端需要它落 `ownerName`。 */
  ownerName?: string;
  dueLabel?: string;
  x: number;
  y: number;
  meta?: Record<string, string | number | boolean>;
}

export type PatchNodeInput = Partial<CreateNodeInput> & {
  status?: WorkItemStatus;
  nudgeCount?: number;
};

export interface MarginaliaInput {
  targetType: "proof_group" | "proof_file_line" | "handoff_item" | "contract";
  targetAnchor: string;
  kind: "note" | "change_request" | "approval";
  /** 明文只在传输层；服务端落库前加密。 */
  body: string;
}

/** 落印/退回：契约 §2.2 固定为 accept / reject。 */
export type ReviewDecision = "accept" | "reject";

export interface ReviewInput {
  decision: ReviewDecision;
  marginalia?: MarginaliaInput[];
}

/* ── 好友 / 团队 ──────────────────────────────────────────────────────── */

export interface UserBriefDTO {
  id: string;
  username: string;
  displayName: string;
  /** 搜索结果由服务端注入；其它旧接口可省略。 */
  online?: boolean;
  relation?: "friend" | "outgoing_pending" | "incoming_pending" | "none";
}

export interface FriendRequestDTO {
  id: string;
  fromUserId: string;
  fromDisplayName: string;
  toUserId: string;
  toDisplayName: string;
  note?: string;
  status: "pending" | "accepted" | "rejected";
  createdAt: string;
}

export interface FriendRequestsDTO {
  incoming: FriendRequestDTO[];
  outgoing: FriendRequestDTO[];
}

export interface FriendSummaryDTO {
  userId: string;
  username: string;
  displayName: string;
  online: boolean;
  sharedTeamCount: number;
}

export type FriendDTO = FriendSummaryDTO;

export interface TeamMemberDTO {
  userId: string;
  displayName: string;
  role: TeamRole;
  joinedAt?: string;
}

/* ── 外部令牌 / 开放平台 ──────────────────────────────────────────────── */

export interface ExternalTokenDTO {
  id: string;
  label: string;
  prefix: string;
  scopes: ExternalTokenScope[];
  createdAt: string;
  lastUsedAt?: string;
  revokedAt?: string;
}

export interface ExternalTokenCreatedDTO {
  tokenId: string;
  /** `hmk_live_...`：只在签发这一次返回，界面必须当场提示「只显示一次」。 */
  rawToken: string;
  prefix: string;
  scopes: ExternalTokenScope[];
}

export interface CreateExternalTokenInput {
  label: string;
  scopes: ExternalTokenScope[];
  expiresInDays?: number;
}

/* ── 工程约定 ─────────────────────────────────────────────────────────── */

export interface TeamConventionDTO {
  id: string;
  teamId: string;
  category: "pitfall" | "architecture" | "convention" | "domain";
  title: string;
  body?: string;
  anchorPaths: string[];
  status: "proposed" | "vouched" | "active" | "stale" | "archived";
  vouchCount: number;
  updatedAt: string;
}

/* ── 实时事件（契约 §3） ──────────────────────────────────────────────── */

export interface TeamBoardDTO {
  id: string;
  teamId: string;
  name: string;
  isDefault: boolean;
  cardCount: number;
  createdAt: string;
}

export interface BlueprintUpdatedEvent {
  type: "blueprint_updated";
  teamId: string;
  boardId?: string;
  actorId: string;
  kind: "node" | "wire" | "board" | "snapshot";
  entityId: string;
}

export interface RadarConflictEvent {
  type: "radar_conflict";
  teamId: string;
  conflicts: RadarConflictDTO[];
}

export interface WorkUnlockedEvent {
  type: "work_unlocked";
  teamId: string;
  unlockedNodeIds: string[];
  byNodeId: string;
}

export interface WorkSubmittedEvent {
  type: "work_submitted";
  teamId: string;
  nodeId: string;
  proofId: string;
  sourcePlatform: string;
  actorName: string;
}

export interface FriendSignalEvent {
  type: "friend_signal";
  kind: "request" | "accepted";
  fromDisplayName: string;
}

export interface PresenceCursorEvent {
  type: "presence_cursor";
  teamId: string;
  boardId?: string;
  userId: string;
  displayName: string;
  x: number;
  y: number;
  mode: "browse" | "drag" | "wire";
  nodeId?: string;
  nodeX?: number;
  nodeY?: number;
  at?: number;
}

export interface TeamAvailabilitySlotDTO {
  startMs: number;
  endMs: number;
  durationMin: number;
}

export interface TeamAvailabilitySegmentDTO {
  startMs: number;
  endMs: number;
  busyCount: number;
  freeCount: number;
  freeMemberIds?: string[];
}

export interface TeamAvailabilityMemberDTO {
  userId: string;
  displayName: string;
}

export interface TeamAvailabilityDayDTO {
  dateKey: string;
  dayStartMs: number;
  dayEndMs: number;
  allFreeSlots: TeamAvailabilitySlotDTO[];
  segments: TeamAvailabilitySegmentDTO[];
  dayFreeMemberIds?: string[];
}

export interface TeamAvailabilitySnapshotDTO {
  teamId: string;
  memberCount: number;
  syncedMemberCount: number;
  computedAt: string;
  version: number;
  members?: TeamAvailabilityMemberDTO[];
  days: TeamAvailabilityDayDTO[];
}

export interface TeamAvailabilityUpdatedEvent {
  type: "team_availability_updated";
  teamId: string;
  version: number;
  computedAt: string;
  snapshot?: TeamAvailabilitySnapshotDTO;
}

export type V2RealtimeEvent =
  | BlueprintUpdatedEvent
  | RadarConflictEvent
  | WorkUnlockedEvent
  | WorkSubmittedEvent
  | FriendSignalEvent
  | PresenceCursorEvent
  | TeamAvailabilityUpdatedEvent;

export const V2_EVENT_TYPES: ReadonlySet<string> = new Set<string>([
  "blueprint_updated",
  "radar_conflict",
  "work_unlocked",
  "work_submitted",
  "friend_signal",
  "presence_cursor",
  "team_availability_updated",
]);

/* ── 冻结常量与纯格式函数 ─────────────────────────────────────────────── */

/** 机制 E：同一工作项 30 分钟内最多催办一次（服务端 429 兜底，前端先算一遍）。 */
export const NUDGE_COOLDOWN_MS = 30 * 60 * 1000;

/** 摘要上限：契约写的是 120 字，超了在这里截，不让服务端 400。 */
export const SUMMARY_MAX_CHARS = 120;

/** 卡头编号列：每类卡一个前缀；服务端生成时也用这套。 */
export const KIND_CODE_PREFIX: Record<BlueprintNodeKind, string> = {
  work: "#W",
  review: "#R",
  repo: "REPO",
  rule: "RULE",
  handoff: "#H",
};

export function clampSummary(text: string): string {
  const trimmed = text.replace(/\s+/g, " ").trim();
  if (trimmed.length <= SUMMARY_MAX_CHARS) return trimmed;
  return `${trimmed.slice(0, SUMMARY_MAX_CHARS - 1)}…`;
}

/**
 * 新建卡的编号：按同类型已有最大序号 +1。
 * 删卡不回收编号——回收会让「#W-07 昨天还在，今天指另一件事」这种混乱落到人头上。
 */
export function nextNodeCode(kind: BlueprintNodeKind, nodes: ReadonlyArray<Pick<BlueprintNodeDTO, "kind" | "code">>): string {
  const prefix = KIND_CODE_PREFIX[kind];
  let max = 0;
  for (const node of nodes) {
    if (node.kind !== kind) continue;
    const match = /(\d+)\s*$/.exec(node.code);
    if (match) max = Math.max(max, Number(match[1]));
  }
  return `${prefix}-${String(max + 1).padStart(2, "0")}`;
}
