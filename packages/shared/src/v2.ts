/**
 * 和鸣 2.0 冻结协议（docs/DATA-AND-API.md 与 agent-b/CONTRACT.md 的可执行真源）。
 *
 * 这里只定义 DTO / 报文形状与校验，不依赖任何运行时（web / server / cli 共用）。
 * 所有对象 schema 都是 strict()：多一个字段即拒绝，避免「前后端各自脑补字段」。
 */
import { z } from "zod";

/* ── 蓝图 ── */

export const BlueprintNodeKindSchema = z.enum(["work", "review", "repo", "rule", "handoff"]);
export type BlueprintNodeKind = z.infer<typeof BlueprintNodeKindSchema>;

export const BlueprintPinTypeSchema = z.enum(["flow", "handoff", "rule", "repo"]);
export type BlueprintPinType = z.infer<typeof BlueprintPinTypeSchema>;

export const BlueprintPinDirSchema = z.enum(["in", "out"]);
export type BlueprintPinDir = z.infer<typeof BlueprintPinDirSchema>;

export const WorkItemStatusSchema = z.enum([
  "unclaimed", "active", "handoff_ready", "in_review", "changes_needed", "accepted", "blocked",
]);
export type WorkItemStatus = z.infer<typeof WorkItemStatusSchema>;

export interface BlueprintPinSpec {
  id: string;
  dir: BlueprintPinDir;
  type: BlueprintPinType;
  label: string;
}

/** 冻结槽位表：web 的 v2Contract.PIN_SLOTS 与本表逐字一致。 */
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

export const BlueprintMetaValueSchema = z.union([z.string(), z.number(), z.boolean()]);

export const BlueprintNodeSchema = z.object({
  id: z.string().min(1),
  teamId: z.string().min(1),
  kind: BlueprintNodeKindSchema,
  code: z.string().min(1),
  title: z.string().min(1).max(200),
  summary: z.string().max(120),
  ownerId: z.string().nullable(),
  ownerName: z.string(),
  status: WorkItemStatusSchema.optional(),
  dueLabel: z.string().max(40).optional(),
  nudgeCount: z.number().int().min(0).optional(),
  x: z.number().finite(),
  y: z.number().finite(),
  meta: z.record(z.string(), BlueprintMetaValueSchema).optional(),
  updatedAt: z.string(),
}).strict();
export type BlueprintNodeDTO = z.infer<typeof BlueprintNodeSchema>;

export const BlueprintWireSchema = z.object({
  id: z.string().min(1),
  fromNode: z.string().min(1),
  fromPin: z.string().min(1),
  toNode: z.string().min(1),
  toPin: z.string().min(1),
  type: BlueprintPinTypeSchema,
  /** 备注/关系词等兼容扩展；旧客户端可完全忽略。 */
  meta: z.record(z.string(), BlueprintMetaValueSchema).optional(),
}).strict();
export type BlueprintWireDTO = z.infer<typeof BlueprintWireSchema>;

export const PatchWireBodySchema = z.object({
  meta: z.record(z.string(), BlueprintMetaValueSchema),
}).strict();
export type PatchWireInput = z.infer<typeof PatchWireBodySchema>;

export const CreateNodeBodySchema = z.object({
  kind: BlueprintNodeKindSchema,
  title: z.string().min(1).max(200),
  summary: z.string().max(120).optional(),
  ownerId: z.string().min(1).nullable().optional(),
  dueLabel: z.string().max(40).optional(),
  x: z.number().finite(),
  y: z.number().finite(),
  ownerName: z.string().optional(),
  meta: z.record(z.string(), BlueprintMetaValueSchema).optional(),
}).strict();
export type CreateNodeInput = z.infer<typeof CreateNodeBodySchema>;

export const PatchNodeBodySchema = z.object({
  title: z.string().min(1).max(200).optional(),
  summary: z.string().max(120).optional(),
  ownerId: z.string().min(1).nullable().optional(),
  status: WorkItemStatusSchema.optional(),
  dueLabel: z.string().max(40).optional(),
  x: z.number().finite().optional(),
  y: z.number().finite().optional(),
  nudgeCount: z.number().int().min(0).optional(),
  meta: z.record(z.string(), BlueprintMetaValueSchema).optional(),
}).strict();
export type PatchNodeInput = z.infer<typeof PatchNodeBodySchema>;

export const WireEndpointsSchema = z.object({
  fromNode: z.string().min(1),
  fromPin: z.string().min(1),
  toNode: z.string().min(1),
  toPin: z.string().min(1),
  type: BlueprintPinTypeSchema,
  meta: z.record(z.string(), BlueprintMetaValueSchema).optional(),
}).strict();
export type WireEndpoints = z.infer<typeof WireEndpointsSchema>;

export const MemberLoadSchema = z.object({
  userId: z.string(),
  displayName: z.string(),
  activeCount: z.number().int().min(0),
  /** Agent-B 口径：有效负荷分。 */
  loadScore: z.number().min(0),
  workload: z.number().min(0).optional(),
  overloaded: z.boolean().optional(),
  openCount: z.number().int().min(0).optional(),
}).strict();
export type MemberLoadDTO = z.infer<typeof MemberLoadSchema>;

export const OverloadWarningSchema = z.object({
  userId: z.string(),
  displayName: z.string(),
  activeCount: z.number().int().min(0),
  loadScore: z.number(),
  workload: z.number().optional(),
  suggestedUserIds: z.array(z.string()),
  message: z.string(),
}).strict();
export type OverloadWarningDTO = z.infer<typeof OverloadWarningSchema>;

/* ── 好友（无 IM） ── */

export const FriendRequestSchema = z.object({
  id: z.string(),
  fromUserId: z.string(),
  toUserId: z.string(),
  fromDisplayName: z.string().optional(),
  toDisplayName: z.string().optional(),
  note: z.string().max(80).optional(),
  status: z.enum(["pending", "accepted", "rejected"]),
  createdAt: z.string(),
  reviewedAt: z.string().nullable().optional(),
}).strict();
export type FriendRequestDTO = z.infer<typeof FriendRequestSchema>;

export const FriendSchema = z.object({
  userId: z.string(),
  username: z.string(),
  displayName: z.string(),
  online: z.boolean(),
  sharedTeamCount: z.number().int().min(0),
}).strict();
export type FriendDTO = z.infer<typeof FriendSchema>;

export const FriendRequestCreateBodySchema = z.object({
  toUserId: z.string().min(1),
  note: z.string().max(80).optional(),
}).strict();
export const FriendReviewBodySchema = z.object({
  decision: z.enum(["accept", "reject"]),
}).strict();
export const InviteFriendBodySchema = z.object({
  friendUserId: z.string().min(1),
}).strict();

/* ── 防撞车雷达（L1 仅元数据） ── */

export const TouchedFileSchema = z.object({
  path: z.string().min(1).max(500).refine(
    (p) => !p.startsWith("/") && !p.startsWith("\\") && !p.includes("..") && !/^[A-Za-z]:/.test(p),
    { message: "path must be a repo-relative path" },
  ),
  mode: z.enum(["reading", "editing"]),
}).strict();

export const ClientKindSchema = z.enum(["desktop", "cli", "mcp_claude_code", "mcp_cursor", "mcp_other"]);
export type ClientKind = z.infer<typeof ClientKindSchema>;

export const RadarHeartbeatBodySchema = z.object({
  repoFingerprint: z.string().min(1).max(200),
  branch: z.string().min(1).max(200),
  clientKind: ClientKindSchema,
  workItemId: z.string().min(1).optional(),
  intentSummary: z.string().max(80),
  touchedFiles: z.array(TouchedFileSchema).max(200),
}).strict();

export const WorkingSetLeaseSchema = z.object({
  leaseId: z.string(),
  teamId: z.string(),
  userId: z.string(),
  displayName: z.string(),
  repoFingerprint: z.string(),
  branch: z.string(),
  clientKind: ClientKindSchema,
  workItemId: z.string().optional(),
  intentSummary: z.string(),
  files: z.array(TouchedFileSchema),
  createdAt: z.string(),
  expiresAt: z.string(),
}).strict();
export type WorkingSetLeaseDTO = z.infer<typeof WorkingSetLeaseSchema>;

export const RadarConflictSchema = z.object({
  repoFingerprint: z.string(),
  filePath: z.string(),
  actors: z.array(z.object({
    userId: z.string(),
    displayName: z.string(),
    branch: z.string(),
    clientKind: ClientKindSchema,
    workItemId: z.string().optional(),
  }).strict()),
}).strict();
export type RadarConflictDTO = z.infer<typeof RadarConflictSchema>;

/* ── 团队工程约定 ── */

export const ConventionStatusSchema = z.enum(["proposed", "vouched", "active", "stale", "archived"]);
export type ConventionStatus = z.infer<typeof ConventionStatusSchema>;

export const TeamConventionSchema = z.object({
  id: z.string(),
  teamId: z.string(),
  category: z.string().min(1),
  title: z.string().min(1).max(200),
  bodyCiphertext: z.string().optional(),
  body: z.string().optional(),
  anchorPaths: z.array(z.string()),
  repoFingerprint: z.string().optional(),
  status: ConventionStatusSchema,
  authorId: z.string(),
  vouches: z.array(z.string()),
  vouchCount: z.number().int().min(0).optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
}).strict();
export type TeamConventionDTO = z.infer<typeof TeamConventionSchema>;

export const ConventionCreateBodySchema = z.object({
  category: z.string().min(1).max(60),
  title: z.string().min(1).max(200),
  bodyCiphertext: z.string().min(1),
  anchorPaths: z.array(z.string().min(1)).max(100),
  repoFingerprint: z.string().max(200).optional(),
}).strict();
export const ConventionReviewBodySchema = z.object({ decision: z.enum(["vouch", "activate", "stale", "archive"]) }).strict();

/* ── 交接 / 证据 / 外部交付 ── */

export const MarginaliaInputSchema = z.object({
  targetType: z.enum(["proof_group", "proof_file_line", "handoff_item", "contract"]),
  targetAnchor: z.string().min(1),
  kind: z.enum(["note", "change_request", "approval"]),
  body: z.string().min(1),
  anchorPath: z.string().optional(),
  line: z.number().int().min(1).optional(),
  bodyCiphertext: z.string().optional(),
}).strict();
export type MarginaliaInput = z.infer<typeof MarginaliaInputSchema>;

export const HandoffBodySchema = z.object({
  summary: z.string().min(1).max(4000),
  deadEnds: z.array(z.string()).max(100).optional(),
  fileAnchors: z.array(z.string()).max(200).optional(),
  bodyCiphertext: z.string().min(1),
}).strict();

export const VerificationReceiptSchema = z.object({
  command: z.string().min(1).max(500),
  exitCode: z.number().int(),
  durationMs: z.number().int().min(0),
  tailOutput: z.string().max(8000),
}).strict();

export const IntentGroupSchema = z.object({
  title: z.string().min(1).max(200),
  rationale: z.string().max(2000),
  files: z.array(z.object({
    path: z.string().min(1),
    additions: z.number().int().min(0),
    deletions: z.number().int().min(0),
  }).strict()).max(500),
}).strict();

export const ExternalSubmitBodySchema = z.object({
  sourcePlatform: z.string().min(1).max(60),
  repoFingerprint: z.string().min(1).max(200),
  branch: z.string().min(1).max(200),
  commitSha: z.string().max(100).optional(),
  summary: z.string().min(1).max(4000),
  intentGroups: z.array(IntentGroupSchema).max(100),
  verificationReceipts: z.array(VerificationReceiptSchema).max(50),
  resolvedMarginaliaIds: z.array(z.string()).max(200).optional(),
}).strict();
export type ExternalSubmitInput = z.infer<typeof ExternalSubmitBodySchema>;

export const ProofBundleSchema = z.object({
  id: z.string(),
  teamId: z.string(),
  nodeId: z.string(),
  authorId: z.string(),
  sourcePlatform: z.string(),
  summary: z.string(),
  intentGroups: z.array(IntentGroupSchema),
  verificationReceipts: z.array(VerificationReceiptSchema),
  status: z.enum(["in_review", "accepted", "changes_needed"]),
  createdAt: z.string(),
}).strict();
export type ProofBundleDTO = z.infer<typeof ProofBundleSchema>;

export const ExternalTokenScopeSchema = z.enum([
  "work_items:read", "work_items:write", "conventions:read", "conventions:write", "radar:write",
]);
export type ExternalTokenScope = z.infer<typeof ExternalTokenScopeSchema>;

export const ExternalTokenCreatedSchema = z.object({
  tokenId: z.string(),
  rawToken: z.string(),
  prefix: z.string(),
  scopes: z.array(ExternalTokenScopeSchema),
}).strict();
export type ExternalTokenCreatedDTO = z.infer<typeof ExternalTokenCreatedSchema>;

export const ExternalTokenCreateBodySchema = z.object({
  label: z.string().min(1).max(80),
  scopes: z.array(ExternalTokenScopeSchema).min(1).max(10),
}).strict();

export const ExternalTokenSchema = z.object({
  id: z.string(),
  teamId: z.string(),
  label: z.string(),
  scopes: z.array(ExternalTokenScopeSchema),
  prefix: z.string(),
  createdBy: z.string().optional(),
  createdAt: z.string(),
  lastUsedAt: z.string().optional(),
  revokedAt: z.string().nullable().optional(),
}).strict();
export type ExternalTokenDTO = z.infer<typeof ExternalTokenSchema>;

/** 外部接口错误码：冻结字符串，web / cli 直接比对这些值。 */
export const V2_ERROR_CODES = [
  "unauthorized", "forbidden", "not_found", "invalid_body", "dependency_cycle",
  "pin_type_mismatch", "nudge_cooldown", "idempotency_conflict", "contract_violation",
] as const;

/* ── 团队时间协调（脱敏忙碌时段 → 云端全员空闲计算） ── */

export const BusyIntervalSchema = z.object({
  startMs: z.number().int().nonnegative(),
  endMs: z.number().int().nonnegative(),
}).strict().refine((v) => v.endMs > v.startMs, { message: "endMs must be greater than startMs" });
export type BusyIntervalDTO = z.infer<typeof BusyIntervalSchema>;

export const PutScheduleBusyBodySchema = z.object({
  revision: z.number().int().min(0),
  tzOffsetMin: z.number().int().min(-840).max(840).default(0),
  intervals: z.array(BusyIntervalSchema).max(2000),
}).strict();
export type PutScheduleBusyBody = z.infer<typeof PutScheduleBusyBodySchema>;

export const TeamAvailabilitySlotSchema = z.object({
  startMs: z.number().int(),
  endMs: z.number().int(),
  durationMin: z.number().int().min(1),
}).strict();
export type TeamAvailabilitySlotDTO = z.infer<typeof TeamAvailabilitySlotSchema>;

export const TeamAvailabilitySegmentSchema = z.object({
  startMs: z.number().int(),
  endMs: z.number().int(),
  busyCount: z.number().int().min(0),
  freeCount: z.number().int().min(0),
  freeMemberIds: z.array(z.string()).optional(),
}).strict();
export type TeamAvailabilitySegmentDTO = z.infer<typeof TeamAvailabilitySegmentSchema>;

export const TeamAvailabilityMemberSchema = z.object({
  userId: z.string(),
  displayName: z.string(),
}).strict();
export type TeamAvailabilityMemberDTO = z.infer<typeof TeamAvailabilityMemberSchema>;

export const TeamAvailabilityDaySchema = z.object({
  dateKey: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  dayStartMs: z.number().int(),
  dayEndMs: z.number().int(),
  allFreeSlots: z.array(TeamAvailabilitySlotSchema),
  segments: z.array(TeamAvailabilitySegmentSchema),
  dayFreeMemberIds: z.array(z.string()).optional(),
}).strict();
export type TeamAvailabilityDayDTO = z.infer<typeof TeamAvailabilityDaySchema>;

export const TeamAvailabilitySnapshotSchema = z.object({
  teamId: z.string(),
  memberCount: z.number().int().min(0),
  syncedMemberCount: z.number().int().min(0),
  computedAt: z.string(),
  version: z.number().int().min(0),
  members: z.array(TeamAvailabilityMemberSchema).optional(),
  days: z.array(TeamAvailabilityDaySchema),
}).strict();
export type TeamAvailabilitySnapshotDTO = z.infer<typeof TeamAvailabilitySnapshotSchema>;
