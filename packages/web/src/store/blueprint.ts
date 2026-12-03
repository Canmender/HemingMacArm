/**
 * 共创桌的状态中枢（2.0）。
 *
 * 分工边界：
 * - `lib/v2Api.ts`   负责「跟谁说话」（远端 / 本机后备）
 * - `lib/blueprint/derive.ts` 负责「什么算合法」（引脚、成环、撞车、席位）
 * - 这里只负责「现在是什么状态、用户点了之后按什么顺序改」
 *
 * 所有写操作都先走 backend，再用返回值校正本地快照：服务端是唯一真源，
 * 本地不做「先改后对账」的乐观路径——画桌的数据量小到不值得为它引入一致性风险。
 */
import { create } from "zustand";
import { ApiError } from "../lib/api.js";
import {
  NUDGE_COOLDOWN_MS,
  PIN_SLOTS,
  clampSummary,
  type BlueprintNodeDTO,
  type BlueprintNodeKind,
  type BlueprintPinType,
  type BlueprintSnapshotDTO,
  type BlueprintWireDTO,
  type CreateNodeInput,
  type MarginaliaInput,
  type PatchNodeInput,
  type RadarConflictDTO,
  type ReviewDecision,
  type TeamBoardDTO,
  type WireEndpoints,
} from "../lib/v2Contract.js";
import {
  LOCAL_TEAM_ID,
  createLocalBlueprintBackend,
  createTeamBoard as apiCreateTeamBoard,
  deleteTeamBoard as apiDeleteTeamBoard,
  deriveMemberLoadsFromNodes,
  fetchTeamBoards,
  localBlueprintStorageKey,
  isBackendUnavailable,
  remoteBlueprintBackend,
  renameTeamBoard as apiRenameTeamBoard,
  resolveTeamContext,
  type BlueprintBackend,
  type LocalBlueprintBackend,
  type TeamMemberBrief,
} from "../lib/v2Api.js";
import {
  checkWire,
  conflictNodeIds,
  nodeById,
  repoCollisionWires,
  type BlueprintPoint,
  type WireRejection,
} from "../lib/blueprint/derive.js";
import { getWorktreeBridge, hasWorktreeBridge } from "../lib/worktree/bridge.js";
import { useAuthStore } from "./auth.js";
import { playHemingSound } from "../lib/audio/hemingSound.js";
import { serializeMedia, mediaKindFor, MEDIA_DEFAULT_ASPECT_RATIO, MEDIA_DEFAULT_WIDTH } from "../lib/blueprint/media.js";
import { serializeResourceFiles } from "../lib/blueprint/resources.js";
import type { CanvasFileDragPayload } from "../lib/blueprint/fileDrag.js";
import {
  clearFrameMeta,
  frameBoundsForNodes,
  frameMetaFor,
  frameNodeIds,
  framesFromNodes,
  type BlueprintFrame,
} from "../lib/blueprint/frames.js";
import {
  DAILY_PLAN_BOARD_ID,
  WEEKLY_PLAN_BOARD_ID,
  activePersonalBoard,
  createPersonalBoard as createPersonalBoardEntry,
  deletePersonalBoard as deletePersonalBoardEntry,
  isSystemBuiltInBoard,
  loadOrMigratePersonalBoards,
  personalBoardSnapshotStorageKey,
  renamePersonalBoard as renamePersonalBoardEntry,
  type PersonalBoardMeta,
  type StorageLike,
} from "../lib/blueprint/personalBoards.js";
import {
  computeFlowSchedule,
  decodeScheduleMeta,
  encodeScheduleMeta,
  formatSlotLabel,
  mergeLogsIntoPlanSnapshot,
  type CourseSlotInput,
  type EphemeralArrangedLogInput,
} from "../lib/blueprint/scheduleEngine.js";

/* ── 类型 ─────────────────────────────────────────────────────────────── */

/** 从灵动岛展开舱挂载的四个轻量浮窗。 */
export type V2Modal = "team" | "model" | "settings" | "openPlatform";
/** 从指挥舱挂载的两块大浮层：脉络（团队活记忆 + 工艺库）与插件。 */
export type V2Overlay = "knowledge" | "conversation";

export type WireEdgeSide = "top" | "right" | "bottom" | "left";

export interface PendingWire {
  fromNode: string;
  fromPin: string;
  fromSide: WireEdgeSide;
  type: BlueprintPinType;
  /** 线头当前所在的世界坐标（松手落点判断与线尾绘制都用它）。 */
  to: BlueprintPoint;
  /** 悬停中的目标卡（兼容卡），只影响高亮，不参与提交。 */
  hoverNodeId: string | null;
  /** 悬停吸附到的目标边。 */
  hoverSide: WireEdgeSide | null;
  /** 磁吸目标端口的世界坐标。 */
  snappedTo: BlueprintPoint | null;
}

export type NoticeTone = "quiet" | "conflict" | "unlock" | "seal";

export interface IslandNotice {
  id: string;
  text: string;
  tone: NoticeTone;
  at: number;
}

export interface MarginaliaNote {
  id: string;
  nodeId: string;
  author: string;
  body: string;
  kind: "note" | "change_request" | "approval";
  anchor: string;
  createdAt: number;
  resolved: boolean;
}

export type ConnectResult =
  | { ok: true; wire: BlueprintWireDTO }
  | { ok: false; code: WireRejection | "unknown"; message: string };

export type NudgeResult =
  | { ok: true; nudgeCount: number }
  | { ok: false; message: string };

export type ReviewResult =
  | { ok: true; status: string; unlockedNodeIds: string[] }
  | { ok: false; message: string };

export type SplitWorktreeResult = { ok: true; branch: string; path: string } | { ok: false; message: string };

export type BoardScope = "personal" | "team";
export type BoardTransferMode = "copy" | "move";
export interface BoardTransferTarget {
  scope: BoardScope;
  /** 个人看板传个人 boardId；团队看板传 teamId（子看板再传 boardId）。 */
  id: string;
  boardId?: string;
  name?: string;
}
export type BoardTransferResult =
  | { ok: true; node: BlueprintNodeDTO; target: BoardTransferTarget }
  | { ok: false; message: string };
export type BoardFrameTransferResult =
  | { ok: true; nodes: BlueprintNodeDTO[]; target: BoardTransferTarget }
  | { ok: false; message: string };
export type BoardFileTransferResult =
  | { ok: true; node: BlueprintNodeDTO; target: BoardTransferTarget }
  | { ok: false; message: string };

export interface CollaboratorCursor {
  userId: string;
  displayName: string;
  x: number;
  y: number;
  mode: "browse" | "drag" | "wire";
  boardId?: string;
  nodeId?: string;
  at: number;
}

export interface SealMoment {
  nodeId: string;
  unlockedNodeIds: string[];
  at: number;
}

interface BlueprintState {
  phase: "idle" | "loading" | "ready";
  /** 没有团队 / 服务端 2.0 端点未就绪时：本机草图，界面上要说清楚。 */
  localOnly: boolean;
  teamId: string;
  teamName: string;
  members: TeamMemberBrief[];
  nodes: BlueprintNodeDTO[];
  wires: BlueprintWireDTO[];
  conflicts: RadarConflictDTO[];
  memberLoads: BlueprintSnapshotDTO["memberLoads"];
  personalBoards: PersonalBoardMeta[];
  teamBoards: TeamBoardDTO[];
  activeBoardId: string;
  activeBoardScope: BoardScope;

  selectedNodeId: string | null;
  selectedNodeIds: string[];
  draggingNodeIds: string[];
  spotlightUserId: string | null;
  collaborators: Record<string, CollaboratorCursor>;
  followedUserId: string | null;
  sealMoment: SealMoment | null;
  dossierNodeId: string | null;
  pending: PendingWire | null;
  notices: IslandNotice[];
  marginalia: Record<string, MarginaliaNote[]>;
  /** 已催办时刻，做 30 分钟冷却的前端预判（服务端仍会兜底 429）。 */
  nudgedAt: Record<string, number>;

  /** 壳层「＋ 建卡」与胶囊快捷建卡共用的一次性请求。 */
  createCardRequest: number;
  /** 胶囊「定位」的一次性意图：画桌据此把节点移到视野中心。 */
  focusNodeRequest: { nodeId: string; token: number } | null;
  /** 顶部胶囊面板打开请求（如 /切板）。 */
  topMenuRequest: { mode: "team" | "boards" | "schedule" | "integrations"; token: number } | null;
  dialogueExpanded: boolean;
  boardExpanded: boolean;
  dialogueOffset: { x: number; y: number };
  boardOffset: { x: number; y: number };
  modal: V2Modal | null;
  overlay: V2Overlay | null;

  init: (options?: { force?: boolean }) => Promise<void>;
  switchTeam: (teamId: string, boardId?: string) => Promise<void>;
  refreshTeamBoards: () => Promise<void>;
  switchTeamBoard: (boardId: string) => Promise<void>;
  createTeamBoard: (name: string) => Promise<TeamBoardDTO | null>;
  renameTeamBoard: (boardId: string, name: string) => Promise<boolean>;
  deleteTeamBoard: (boardId: string) => Promise<boolean>;
  switchPersonalBoard: (boardId: string) => Promise<void>;
  createPersonalBoard: (name: string) => Promise<PersonalBoardMeta | null>;
  renamePersonalBoard: (boardId: string, name: string) => boolean;
  deletePersonalBoard: (boardId: string) => Promise<boolean>;
  applyEphemeralLogsToPlanBoards: (logs: readonly EphemeralArrangedLogInput[]) => Promise<void>;
  importTimetableCourses: (slots: readonly CourseSlotInput[]) => Promise<number>;
  runLocalFlowSchedule: () => Promise<{ ok: boolean; scheduledCount: number }>;
  transferNodeToBoard: (nodeId: string, target: BoardTransferTarget, mode?: BoardTransferMode) => Promise<BoardTransferResult>;
  transferFrameToBoard: (frameId: string, target: BoardTransferTarget, mode?: BoardTransferMode) => Promise<BoardFrameTransferResult>;
  createFileCardOnBoard: (payload: CanvasFileDragPayload, target: BoardTransferTarget) => Promise<BoardFileTransferResult>;
  groupSelectedNodes: (title?: string, nodeHeights?: ReadonlyMap<string, number>) => Promise<boolean>;
  renameFrame: (frameId: string, title: string) => Promise<boolean>;
  dissolveFrame: (frameId: string) => Promise<boolean>;
  moveFrameTo: (frameId: string, x: number, y: number) => void;
  commitFramePosition: (frameId: string) => Promise<void>;
  alignSelectedNodes: () => Promise<void>;
  deleteSelectedNodes: () => Promise<void>;
  undo: () => Promise<boolean>;
  recordNodeMoveUndo: (origins: Array<{ id: string; x: number; y: number }>) => void;
  refresh: () => Promise<void>;
  refreshMembers: () => Promise<void>;
  setDraggingNodes: (nodeIds: string[]) => void;
  select: (nodeId: string | null, options?: { additive?: boolean }) => void;
  selectMany: (nodeIds: string[]) => void;
  setFollowedUser: (userId: string | null) => void;
  setSpotlight: (userId: string | null) => void;
  openDossier: (nodeId: string) => void;
  closeDossier: () => void;

  startWire: (nodeId: string, pinId: string, at: BlueprintPoint, fromSide?: WireEdgeSide) => void;
  moveWire: (at: BlueprintPoint, hoverNodeId?: string | null, hoverSide?: WireEdgeSide | null, snappedTo?: BlueprintPoint | null) => void;
  cancelWire: () => void;

  connect: (endpoints: WireEndpoints) => Promise<ConnectResult>;
  setWireLabel: (wireId: string, label: string) => Promise<boolean>;
  toggleWireBold: (wireId: string) => Promise<boolean>;
  setWireStyle: (wireId: string, patch: { color?: string | null; width?: number | null }) => Promise<boolean>;
  disconnect: (wireId: string) => Promise<void>;
  disconnectMany: (wireIds: string[]) => Promise<void>;
  disconnectAll: (nodeId: string) => Promise<void>;

  createNode: (input: CreateNodeInput) => Promise<BlueprintNodeDTO | null>;
  updateNode: (nodeId: string, patch: PatchNodeInput) => Promise<boolean>;
  deleteNode: (nodeId: string) => Promise<void>;
  /** 拖拽过程只改本地坐标（不请求），松手才落库。 */
  moveNodeTo: (nodeId: string, x: number, y: number) => void;
  /** 批量更新多张卡片坐标（单次 set，避免多选拖拽时每帧 N 次重绘）。 */
  moveNodesBatch: (updates: ReadonlyArray<{ id: string; x: number; y: number }>) => void;
  commitNodePosition: (nodeId: string) => Promise<void>;

  nudge: (nodeId: string) => Promise<NudgeResult>;
  reviewNode: (nodeId: string, decision: ReviewDecision, marginalia?: MarginaliaInput[]) => Promise<ReviewResult>;
  splitWorktree: (nodeId: string) => Promise<SplitWorktreeResult>;

  addMarginalia: (nodeId: string, body: string, kind?: MarginaliaNote["kind"], anchor?: string) => void;
  resolveMarginalia: (nodeId: string, noteId: string) => void;

  pushNotice: (text: string, tone?: NoticeTone) => void;
  dismissNotice: (id: string) => void;

  requestCreateCard: () => void;
  requestFocusNode: (nodeId: string) => void;
  requestTopMenu: (mode: "team" | "boards" | "schedule" | "integrations") => void;
  setDialogueExpanded: (expanded: boolean) => void;
  setBoardExpanded: (expanded: boolean) => void;
  moveFloat: (which: "dialogue" | "board", x: number, y: number) => void;
  openModal: (modal: V2Modal) => void;
  closeModal: () => void;
  openOverlay: (overlay: V2Overlay) => void;
  closeOverlay: () => void;

  /** WS 帧入口：契约 §3 的五类事件。 */
  applyRealtime: (event: unknown) => void;
}

/* ── 模块级：后端选择（不进 store，避免把可序列化状态和连接混在一起） ── */

let backend: BlueprintBackend | null = null;
let initPromise: Promise<void> | null = null;
let idleNodes: BlueprintNodeDTO[] = [];

type UndoAction = () => Promise<void>;
const undoStack: UndoAction[] = [];
let undoBatchDepth = 0;
let undoBatch: UndoAction[] = [];
let undoApplying = false;
let undoCapturePaused = 0;

function resetUndoHistory(): void {
  undoStack.length = 0;
  undoBatch = [];
  undoBatchDepth = 0;
  undoCapturePaused = 0;
}

function registerUndo(action: UndoAction): void {
  if (undoApplying || undoCapturePaused > 0) return;
  if (undoBatchDepth > 0) {
    undoBatch.push(action);
    return;
  }
  undoStack.push(action);
  if (undoStack.length > 80) undoStack.shift();
}

async function withUndoBatch<T>(run: () => Promise<T>): Promise<T> {
  if (undoBatchDepth > 0) return run();
  undoBatchDepth = 1;
  undoBatch = [];
  try {
    return await run();
  } finally {
    const actions = undoBatch;
    undoBatch = [];
    undoBatchDepth = 0;
    if (actions.length > 0) {
      registerUndo(async () => {
        for (let i = actions.length - 1; i >= 0; i -= 1) await actions[i]!();
      });
    }
  }
}

function inverseNodePatch(node: BlueprintNodeDTO, patch: PatchNodeInput): PatchNodeInput {
  const inverse: Record<string, unknown> = {};
  for (const key of Object.keys(patch)) {
    if (key === "meta") inverse.meta = { ...(node.meta ?? {}) };
    else if (key === "ownerId") {
      inverse.ownerId = node.ownerId;
      inverse.ownerName = node.ownerName;
    } else if (key === "ownerName") inverse.ownerName = node.ownerName;
    else if (key === "dueLabel") inverse.dueLabel = node.dueLabel ?? "";
    else if (key === "status") inverse.status = node.status;
    else if (key === "title") inverse.title = node.title;
    else if (key === "summary") inverse.summary = node.summary;
    else if (key === "x") inverse.x = node.x;
    else if (key === "y") inverse.y = node.y;
  }
  return inverse as PatchNodeInput;
}

function toCreateNodeInput(node: BlueprintNodeDTO): CreateNodeInput {
  return {
    kind: node.kind,
    title: node.title,
    summary: node.summary,
    ownerId: node.ownerId,
    ownerName: node.ownerName,
    dueLabel: node.dueLabel,
    x: node.x,
    y: node.y,
    ...(node.meta ? { meta: { ...node.meta } } : {}),
  };
}

async function restoreDeletedSnapshot(nodes: BlueprintNodeDTO[], wires: BlueprintWireDTO[]): Promise<void> {
  if (!backend) return;
  const state = useBlueprintStore.getState();
  const idMap = new Map<string, string>();
  for (const node of nodes) {
    const result = await backend.createNode(state.teamId, toCreateNodeInput(node));
    idMap.set(node.id, result.node.id);
    if (node.status) {
      await backend.patchNode(state.teamId, result.node.id, { status: node.status });
    }
  }
  for (const [oldId, newId] of idMap) {
    const original = nodes.find((node) => node.id === oldId);
    if (!original?.meta?.frameMembersJson || typeof original.meta.frameMembersJson !== "string") continue;
    try {
      const members = JSON.parse(original.meta.frameMembersJson) as unknown;
      if (!Array.isArray(members)) continue;
      const remapped = members.map((id) => (typeof id === "string" ? idMap.get(id) ?? id : id));
      await backend.patchNode(state.teamId, newId, {
        meta: { ...(original.meta ?? {}), frameMembersJson: JSON.stringify(remapped) },
      });
    } catch {
      // 坏的分组元数据不阻断整次撤回。
    }
  }
  for (const wire of wires) {
    const fromNode = idMap.get(wire.fromNode) ?? wire.fromNode;
    const toNode = idMap.get(wire.toNode) ?? wire.toNode;
    try {
      await backend.createWire(state.teamId, {
        fromNode,
        fromPin: wire.fromPin,
        toNode,
        toPin: wire.toPin,
        type: wire.type,
        ...(wire.meta ? { meta: { ...wire.meta } } : {}),
      });
    } catch {
      // 端点已经被另一条撤回操作恢复时，最终 refresh 会校正。
    }
  }
  await useBlueprintStore.getState().refresh();
}

/** 单测钩子：注入确定性的后备后端/种子，不让用例依赖网络与时钟。 */
export function __setBlueprintBackendForTests(next: BlueprintBackend | null, seedNodes: BlueprintNodeDTO[] = []): void {
  backend = next;
  idleNodes = [...seedNodes];
  initPromise = null;
  resetUndoHistory();
}

const collaboratorPruneTimers = new Map<string, ReturnType<typeof setTimeout>>();

function nextNoticeId(): string {
  return `notice-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

function messageForRejection(code: WireRejection | "unknown"): string {
  switch (code) {
    case "pin_type_mismatch":
      return "这两种线接不上：执行流只接执行流，交接只接交接。";
    case "dependency_cycle":
      return "这样接会绕成一个环——换个方向，或者中间加一道交接。";
    case "duplicate":
      return "这条线已经画过了。";
    default:
      return "没连上，稍后再试一次。";
  }
}

function errorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.message === "nudge_cooldown") return "刚催过：同一个人同一件事，半小时内只提醒一次。";
    if (error.message === "pin_type_mismatch") return messageForRejection("pin_type_mismatch");
    if (error.message === "dependency_cycle") return messageForRejection("dependency_cycle");
    if (error.status === 403) return "这件事不归你管：需要团队管理员权限。";
    if (error.status === 404) return "这张卡已经不在桌上了，刷新一下。";
    return error.message || "操作没成功。";
  }
  if (error instanceof TypeError) return "连不上协同服务，改动先留在本机。";
  return "操作没成功。";
}

/* ── store ────────────────────────────────────────────────────────────── */

const initialExpanded = () => ({ dialogue: false, board: false });

/** 当前真实用户 → 本机席位。没有登录用户时宁可留空，也不补虚构成员。 */
function currentUserMember(): TeamMemberBrief | null {
  const user = useAuthStore.getState().user;
  if (!user) return null;
  return {
    userId: user.id,
    displayName: user.displayName,
    role: "owner",
    online: true,
  };
}

const fallbackPersonalStorage = (() => {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
    removeItem: (key: string) => { values.delete(key); },
  } satisfies StorageLike;
})();

function personalStorage(): StorageLike {
  return typeof localStorage === "undefined" ? fallbackPersonalStorage : localStorage;
}

function currentUserId(): string | null {
  return useAuthStore.getState().user?.id ?? null;
}

function activeTeamBoardId(state: { activeBoardScope: BoardScope; activeBoardId: string }): string | undefined {
  return state.activeBoardScope === "team" ? state.activeBoardId : undefined;
}

function personalBoardsForCurrentUser(now = Date.now()): PersonalBoardMeta[] {
  return loadOrMigratePersonalBoards(personalStorage(), currentUserId(), now);
}

function transferInput(node: BlueprintNodeDTO): CreateNodeInput {
  return {
    kind: node.kind,
    title: node.title,
    summary: node.summary,
    ownerId: node.ownerId ?? null,
    ownerName: node.ownerName,
    ...(node.dueLabel ? { dueLabel: node.dueLabel } : {}),
    x: node.x + 24,
    y: node.y + 24,
    ...(node.meta ? { meta: clearFrameMeta(node.meta) } : {}),
  };
}


export const useBlueprintStore = create<BlueprintState>()((set, get) => ({
  phase: "idle",
  localOnly: true,
  teamId: LOCAL_TEAM_ID,
  teamName: "个人桌面",
  members: [],
  nodes: [],
  wires: [],
  conflicts: [],
  memberLoads: [],
  personalBoards: [],
  teamBoards: [],
  activeBoardId: LOCAL_TEAM_ID,
  activeBoardScope: "personal",

  selectedNodeId: null,
  selectedNodeIds: [],
  draggingNodeIds: [],
  spotlightUserId: null,
  collaborators: {},
  followedUserId: null,
  sealMoment: null,
  dossierNodeId: null,
  pending: null,
  notices: [],
  marginalia: {},
  nudgedAt: {},

  createCardRequest: 0,
  focusNodeRequest: null,
  topMenuRequest: null,
  dialogueExpanded: initialExpanded().dialogue,
  boardExpanded: initialExpanded().board,
  dialogueOffset: { x: 0, y: 0 },
  boardOffset: { x: 0, y: 0 },
  modal: null,
  overlay: null,

  async init(options) {
    if (get().phase === "ready" && !options?.force) return;
    if (initPromise && !options?.force) return initPromise;

    const run = async () => {
      resetUndoHistory();
      set({ phase: "loading" });
      const boards = personalBoardsForCurrentUser();
      const context = await resolveTeamContext();
      if (!context) {
        // 没有团队：落到「个人看板（默认）」；旧 local-desk 快照已在读取清单时无损复制。
        const board = activePersonalBoard(boards);
        const local = createLocalBlueprintBackend({
          persistKey: personalBoardSnapshotStorageKey(currentUserId(), board.id),
        });
        backend = local;
        const snapshot = await local.load(board.id);
        const self = currentUserMember();
        set({
          phase: "ready",
          localOnly: true,
          teamId: board.id,
          teamName: board.name,
          members: self ? [self] : [],
          nodes: snapshot.nodes,
          wires: snapshot.wires,
          conflicts: [],
          memberLoads: snapshot.memberLoads,
          personalBoards: boards,
          activeBoardId: board.id,
          activeBoardScope: "personal",
          selectedNodeId: null,
          selectedNodeIds: [],
        });
        return;
      }

      const remoteAttempt = remoteBlueprintBackend;
      try {
        const [snapshot, tBoards] = await Promise.all([
          remoteAttempt.load(context.teamId),
          fetchTeamBoards(context.teamId).catch(() => []),
        ]);
        backend = remoteAttempt;
        const defaultBoard = tBoards.find((b) => b.isDefault) ?? tBoards[0];
        set({
          phase: "ready",
          localOnly: false,
          teamId: context.teamId,
          teamName: context.teamName,
          members: context.members,
          nodes: snapshot.nodes,
          wires: snapshot.wires,
          conflicts: snapshot.conflicts,
          memberLoads: snapshot.memberLoads.length > 0 ? snapshot.memberLoads : deriveMemberLoadsFromNodes(snapshot.nodes),
          personalBoards: boards,
          teamBoards: tBoards.length > 0 ? tBoards : [{ id: context.teamId, teamId: context.teamId, name: "主画布（默认）", isDefault: true, cardCount: snapshot.nodes.length, createdAt: new Date().toISOString() }],
          activeBoardId: defaultBoard?.id ?? context.teamId,
          activeBoardScope: "team",
          selectedNodeId: null,
          selectedNodeIds: [],
        });
      } catch (error) {
        if (!isBackendUnavailable(error)) {
          set({ phase: "idle" });
          throw error;
        }
        // 团队在、2.0 端点还没上：本机开工，但如实标成「未同步」。
        const local = createLocalBlueprintBackend({
          persistKey: localBlueprintStorageKey(context.teamId, useAuthStore.getState().user?.id),
        });
        backend = local;
        const snapshot = await local.load(context.teamId);
        const self = currentUserMember();
        set({
          phase: "ready",
          localOnly: true,
          teamId: context.teamId,
          teamName: `${context.teamName} · 本机`,
          members: context.members.length > 0 ? context.members : self ? [self] : [],
          nodes: snapshot.nodes,
          wires: snapshot.wires,
          conflicts: [],
          memberLoads: snapshot.memberLoads,
          personalBoards: boards,
          activeBoardId: context.teamId,
          activeBoardScope: "team",
          selectedNodeId: null,
          selectedNodeIds: [],
        });
      }
    };

    initPromise = run();
    try {
      await initPromise;
    } finally {
      initPromise = null;
    }
  },

  async switchTeam(teamId, boardId) {
    if (!teamId) return;
    if (teamId === get().teamId && get().activeBoardScope === "team" && (!boardId || boardId === get().activeBoardId)) return;
    resetUndoHistory();
    set({ phase: "loading", modal: null, overlay: null });
    const context = await resolveTeamContext(teamId);
    if (!context) {
      set({ phase: "ready" });
      get().pushNotice("没有找到这个团队，仍在当前画桌。", "quiet");
      return;
    }
    try {
      const targetBoardId = boardId ?? context.teamId;
      const [snapshot, tBoards] = await Promise.all([
        remoteBlueprintBackend.load(context.teamId, targetBoardId),
        fetchTeamBoards(context.teamId).catch(() => []),
      ]);
      backend = remoteBlueprintBackend;
      set({
        phase: "ready",
        localOnly: false,
        teamId: context.teamId,
        teamName: context.teamName,
        members: context.members,
        nodes: snapshot.nodes,
        wires: snapshot.wires,
        conflicts: snapshot.conflicts,
        memberLoads: snapshot.memberLoads.length > 0 ? snapshot.memberLoads : deriveMemberLoadsFromNodes(snapshot.nodes),
        teamBoards: tBoards.length > 0 ? tBoards : [{ id: context.teamId, teamId: context.teamId, name: "主画布（默认）", isDefault: true, cardCount: snapshot.nodes.length, createdAt: new Date().toISOString() }],
        activeBoardId: targetBoardId,
        activeBoardScope: "team",
        selectedNodeId: null,
        selectedNodeIds: [],
        collaborators: {},
        followedUserId: null,
        sealMoment: null,
        dossierNodeId: null,
        pending: null,
        spotlightUserId: null,
      });
    } catch (error) {
      if (!isBackendUnavailable(error)) {
        set({ phase: "ready" });
        throw error;
      }
      const local = createLocalBlueprintBackend({
        persistKey: localBlueprintStorageKey(context.teamId, useAuthStore.getState().user?.id),
      });
      backend = local;
      const snapshot = await local.load(context.teamId);
      const self = currentUserMember();
      set({
        phase: "ready",
        localOnly: true,
        teamId: context.teamId,
        teamName: `${context.teamName} · 本机`,
        members: context.members.length > 0 ? context.members : self ? [self] : [],
        nodes: snapshot.nodes,
        wires: snapshot.wires,
        conflicts: [],
        memberLoads: snapshot.memberLoads,
        teamBoards: [{ id: context.teamId, teamId: context.teamId, name: "主画布（默认）", isDefault: true, cardCount: snapshot.nodes.length, createdAt: new Date().toISOString() }],
        activeBoardId: context.teamId,
        activeBoardScope: "team",
        selectedNodeId: null,
        selectedNodeIds: [],
        collaborators: {},
        followedUserId: null,
        sealMoment: null,
        dossierNodeId: null,
        pending: null,
        spotlightUserId: null,
      });
    }
  },

  async refreshTeamBoards() {
    const state = get();
    if (state.localOnly || state.activeBoardScope !== "team" || !state.teamId) return;
    try {
      const boards = await fetchTeamBoards(state.teamId);
      if (get().teamId === state.teamId) set({ teamBoards: boards });
    } catch {
      /* 静默失败 */
    }
  },

  async switchTeamBoard(boardId) {
    const state = get();
    if (!boardId) return;
    if (state.activeBoardScope === "team" && state.activeBoardId === boardId) return;
    if (state.localOnly || state.activeBoardScope !== "team") {
      await get().switchTeam(state.teamId, boardId);
      return;
    }
    resetUndoHistory();
    set({ phase: "loading", modal: null, overlay: null });
    try {
      const snapshot = await remoteBlueprintBackend.load(state.teamId, boardId);
      backend = remoteBlueprintBackend;
      set((current) => ({
        phase: "ready",
        nodes: snapshot.nodes,
        wires: snapshot.wires,
        conflicts: snapshot.conflicts,
        memberLoads: snapshot.memberLoads.length > 0 ? snapshot.memberLoads : deriveMemberLoadsFromNodes(snapshot.nodes),
        activeBoardId: boardId,
        selectedNodeId: null,
        selectedNodeIds: [],
        sealMoment: null,
        dossierNodeId: null,
        pending: null,
        teamBoards: current.teamBoards.map((b) =>
          b.id === boardId ? { ...b, cardCount: snapshot.nodes.length } : b,
        ),
      }));
    } catch (error) {
      set({ phase: "ready" });
      get().pushNotice(errorMessage(error), "quiet");
    }
  },

  async createTeamBoard(name) {
    const state = get();
    const trimmed = name.trim();
    if (!trimmed || state.localOnly || state.activeBoardScope !== "team") return null;
    try {
      const board = await apiCreateTeamBoard(state.teamId, trimmed);
      set((current) => ({ teamBoards: [...current.teamBoards, board] }));
      await get().switchTeamBoard(board.id);
      get().pushNotice(`已新建团队看板「${board.name}」`, "quiet");
      return board;
    } catch (error) {
      get().pushNotice(errorMessage(error), "quiet");
      return null;
    }
  },

  async renameTeamBoard(boardId, name) {
    const state = get();
    const trimmed = name.trim();
    if (!trimmed || state.localOnly || state.activeBoardScope !== "team") return false;
    try {
      const updated = await apiRenameTeamBoard(state.teamId, boardId, trimmed);
      set((current) => ({
        teamBoards: current.teamBoards.map((b) => (b.id === boardId ? updated : b)),
      }));
      return true;
    } catch (error) {
      get().pushNotice(errorMessage(error), "quiet");
      return false;
    }
  },

  async deleteTeamBoard(boardId) {
    const state = get();
    if (state.localOnly || state.activeBoardScope !== "team" || boardId === state.teamId) return false;
    try {
      await apiDeleteTeamBoard(state.teamId, boardId);
      const remaining = get().teamBoards.filter((b) => b.id !== boardId);
      set({ teamBoards: remaining });
      if (get().activeBoardId === boardId) {
        const fallback = remaining.find((b) => b.isDefault) ?? remaining[0];
        if (fallback) await get().switchTeamBoard(fallback.id);
      }
      return true;
    } catch (error) {
      get().pushNotice(errorMessage(error), "quiet");
      return false;
    }
  },

  async switchPersonalBoard(boardId) {
    const state = get();
    if (state.activeBoardScope === "personal" && state.activeBoardId === boardId) return;
    const boards = personalBoardsForCurrentUser();
    const board = boards.find((item) => item.id === boardId);
    if (!board) {
      set({ phase: "ready", personalBoards: boards });
      get().pushNotice("没找到这个个人看板。", "quiet");
      return;
    }
    resetUndoHistory();
    set({ phase: "loading", modal: null, overlay: null });
    const local = createLocalBlueprintBackend({
      persistKey: personalBoardSnapshotStorageKey(currentUserId(), board.id),
    });
    backend = local;
    const snapshot = await local.load(board.id);
    const self = currentUserMember();
    set({
      phase: "ready",
      localOnly: true,
      teamId: board.id,
      teamName: board.name,
      members: self ? [self] : [],
      nodes: snapshot.nodes,
      wires: snapshot.wires,
      conflicts: [],
      memberLoads: snapshot.memberLoads,
      personalBoards: boards,
      teamBoards: [],
      activeBoardId: board.id,
      activeBoardScope: "personal",
      selectedNodeId: null,
      selectedNodeIds: [],
      collaborators: {},
      followedUserId: null,
      sealMoment: null,
      dossierNodeId: null,
      pending: null,
      spotlightUserId: null,
    });
  },

  async createPersonalBoard(name) {
    const board = createPersonalBoardEntry(personalStorage(), currentUserId(), name);
    set({ personalBoards: personalBoardsForCurrentUser() });
    await get().switchPersonalBoard(board.id);
    return board;
  },

  renamePersonalBoard(boardId, name) {
    const updated = renamePersonalBoardEntry(personalStorage(), currentUserId(), boardId, name);
    if (!updated) return false;
    const boards = personalBoardsForCurrentUser();
    set((state) => ({
      personalBoards: boards,
      ...(state.activeBoardScope === "personal" && state.activeBoardId === boardId ? { teamName: updated.name } : {}),
    }));
    return true;
  },

  async deletePersonalBoard(boardId) {
    const state = get();
    if (!deletePersonalBoardEntry(personalStorage(), currentUserId(), boardId)) return false;
    const boards = personalBoardsForCurrentUser();
    set({ personalBoards: boards });
    if (state.activeBoardScope === "personal" && state.activeBoardId === boardId) {
      await get().switchPersonalBoard(activePersonalBoard(boards).id);
    }
    return true;
  },

  async applyEphemeralLogsToPlanBoards(logs) {
    const storage = personalStorage();
    const uid = currentUserId();
    const now = Date.now();
    loadOrMigratePersonalBoards(storage, uid, now);

    for (const boardId of [DAILY_PLAN_BOARD_ID, WEEKLY_PLAN_BOARD_ID]) {
      const key = personalBoardSnapshotStorageKey(uid, boardId);
      let snap: { nodes: BlueprintNodeDTO[]; wires: BlueprintWireDTO[] } = { nodes: [], wires: [] };
      const raw = storage.getItem(key);
      if (raw) {
        try {
          const parsed = JSON.parse(raw) as { nodes?: BlueprintNodeDTO[]; wires?: BlueprintWireDTO[] };
          snap = {
            nodes: Array.isArray(parsed.nodes) ? parsed.nodes : [],
            wires: Array.isArray(parsed.wires) ? parsed.wires : [],
          };
        } catch {
          snap = { nodes: [], wires: [] };
        }
      }
      const next = mergeLogsIntoPlanSnapshot(snap, logs, boardId, now);
      storage.setItem(key, JSON.stringify(next));
      const state = get();
      if (state.activeBoardScope === "personal" && state.activeBoardId === boardId) {
        set({ nodes: next.nodes, wires: next.wires });
      }
    }
    get().pushNotice(`已将 ${logs.length} 条编排日志更新至日计划与周计划（原始聊天已清除）`, "quiet");
  },

  async importTimetableCourses(slots) {
    const storage = personalStorage();
    const uid = currentUserId();
    const now = Date.now();
    loadOrMigratePersonalBoards(storage, uid, now);
    let addedCount = 0;

    for (const boardId of [DAILY_PLAN_BOARD_ID, WEEKLY_PLAN_BOARD_ID]) {
      const key = personalBoardSnapshotStorageKey(uid, boardId);
      let snap: { nodes: BlueprintNodeDTO[]; wires: BlueprintWireDTO[] } = { nodes: [], wires: [] };
      const raw = storage.getItem(key);
      if (raw) {
        try {
          const parsed = JSON.parse(raw) as { nodes?: BlueprintNodeDTO[]; wires?: BlueprintWireDTO[] };
          snap = {
            nodes: Array.isArray(parsed.nodes) ? parsed.nodes : [],
            wires: Array.isArray(parsed.wires) ? parsed.wires : [],
          };
        } catch {
          snap = { nodes: [], wires: [] };
        }
      }
      const existingIds = new Set(snap.nodes.map((n) => n.id));
      const nextNodes = [...snap.nodes];
      slots.forEach((slot, idx) => {
        const nodeId = `course:${slot.courseName}:${slot.startAtMs}`;
        if (existingIds.has(nodeId)) return;
        const durationMin = Math.max(30, Math.round((slot.endAtMs - slot.startAtMs) / 60_000));
        nextNodes.push({
          id: nodeId,
          teamId: boardId,
          kind: "rule",
          code: `CRS-${idx + 1}`,
          title: slot.courseName,
          summary: [slot.classroom, slot.teacher].filter(Boolean).join(" · ") || "课程硬时间锚点",
          ownerId: null,
          ownerName: "大学课表",
          status: "active",
          dueLabel: formatSlotLabel(slot.startAtMs, slot.endAtMs),
          x: 80 + (idx % 4) * 260,
          y: 80 + Math.floor(idx / 4) * 140,
          meta: encodeScheduleMeta(undefined, {
            source: "timetable",
            kind: "course_anchor",
            startAtMs: slot.startAtMs,
            endAtMs: slot.endAtMs,
            durationMin,
            priority: 5,
            splittable: false,
            locked: true,
            courseCode: slot.courseCode,
            originLabel: "大学课表",
            logSummary: [slot.classroom, slot.teacher].filter(Boolean).join(" · "),
          }),
          updatedAt: new Date(now).toISOString(),
        });
        existingIds.add(nodeId);
        if (boardId === DAILY_PLAN_BOARD_ID) addedCount += 1;
      });
      storage.setItem(key, JSON.stringify({ nodes: nextNodes, wires: snap.wires }));
      const state = get();
      if (state.activeBoardScope === "personal" && state.activeBoardId === boardId) {
        set({ nodes: nextNodes });
      }
    }
    get().pushNotice(`已导入 ${addedCount} 节课程锚点至日计划与周计划`, "quiet");
    return addedCount;
  },

  async runLocalFlowSchedule() {
    const state = get();
    const today = new Date();
    today.setHours(8, 0, 0, 0);
    const workWindows = [{ startMs: today.getTime(), endMs: today.getTime() + 14 * 3600_000 }];
    const schedNodes = state.nodes.map((n) => {
      const decoded = decodeScheduleMeta(n.meta);
      return {
        id: n.id,
        title: n.title,
        durationMin: decoded?.durationMin ?? 60,
        priority: decoded?.priority ?? (3 as const),
        locked: decoded?.locked ?? false,
        splittable: decoded?.splittable ?? false,
        fixedStartMs: decoded?.startAtMs,
        fixedEndMs: decoded?.endAtMs,
        deadlineMs: decoded?.deadlineAtMs,
      };
    });
    const flowEdges = state.wires
      .filter((w) => w.type === "flow")
      .map((w) => ({ fromNode: w.fromNode, toNode: w.toNode }));

    const result = computeFlowSchedule(schedNodes, flowEdges, workWindows);
    if (result.cycleNodeIds.length > 0) {
      get().pushNotice("流程图存在前置依赖环，请先解开环路再排程", "conflict");
      return { ok: false, scheduledCount: 0 };
    }

    const slotById = new Map(result.slots.map((s) => [s.nodeId, s]));
    let updatedCount = 0;
    for (const node of state.nodes) {
      const slot = slotById.get(node.id);
      if (!slot || slot.locked) continue;
      const decoded = decodeScheduleMeta(node.meta);
      const nextMeta = encodeScheduleMeta(node.meta, {
        source: decoded?.source ?? "manual",
        kind: decoded?.kind ?? "flexible_task",
        startAtMs: slot.startMs,
        endAtMs: slot.endMs,
        durationMin: decoded?.durationMin ?? 60,
        priority: decoded?.priority ?? 3,
        splittable: decoded?.splittable ?? false,
        locked: false,
        originLabel: decoded?.originLabel,
        logSummary: decoded?.logSummary,
        userEdited: decoded?.userEdited,
      });
      await get().updateNode(node.id, {
        dueLabel: formatSlotLabel(slot.startMs, slot.endMs),
        meta: nextMeta,
      });
      updatedCount += 1;
    }
    get().pushNotice(`已完成流程图联动排程，更新 ${updatedCount} 张卡片`, "quiet");
    return { ok: result.ok, scheduledCount: updatedCount };
  },

  async transferNodeToBoard(nodeId, target, mode = "copy") {
    const state = get();
    const node = nodeById(state.nodes, nodeId);
    if (!node) return { ok: false, message: "这张卡已经不在当前看板上。" };
    const destBoardId = target.scope === "team" ? (target.boardId ?? target.id) : target.id;
    if (state.activeBoardScope === target.scope && state.activeBoardId === destBoardId) {
      return { ok: false, message: "源看板与目标看板相同。" };
    }
    const targetName = target.name
      ?? (target.scope === "personal"
        ? state.personalBoards.find((board) => board.id === target.id)?.name
        : state.teamBoards.find((board) => board.id === destBoardId)?.name)
      ?? (target.scope === "personal" ? "个人看板" : "团队看板");
    try {
      const input = transferInput(node);
      const result = target.scope === "personal"
        ? await createLocalBlueprintBackend({
            persistKey: personalBoardSnapshotStorageKey(currentUserId(), target.id),
          }).createNode(target.id, input)
        : await remoteBlueprintBackend.createNode(target.id, input, target.boardId);
      if (mode === "move") {
        await get().deleteNode(nodeId);
        if (get().nodes.some((item) => item.id === nodeId)) {
          get().pushNotice(`已复制到「${targetName}」，但源卡删除失败。`, "quiet");
          return { ok: false, message: "目标已写入，源卡未删除。" };
        }
      }
      get().pushNotice(`已${mode === "move" ? "移动" : "复制"}到「${targetName}」`, "quiet");
      return { ok: true, node: result.node, target };
    } catch (error) {
      const message = errorMessage(error);
      get().pushNotice(message, "quiet");
      return { ok: false, message };
    }
  },

  async transferFrameToBoard(frameId, target, mode = "copy") {
    const state = get();
    const frame = framesFromNodes(state.nodes).find((item) => item.id === frameId);
    const members = frame
      ? state.nodes.filter((node) => frame.nodeIds.includes(node.id))
      : [];
    if (!frame || members.length === 0) {
      return { ok: false, message: "这个分组已经不在当前看板上。" };
    }
    const destBoardId = target.scope === "team" ? (target.boardId ?? target.id) : target.id;
    if (state.activeBoardScope === target.scope && state.activeBoardId === destBoardId) {
      return { ok: false, message: "源看板与目标看板相同。" };
    }
    const targetName = target.name
      ?? (target.scope === "personal"
        ? state.personalBoards.find((board) => board.id === target.id)?.name
        : state.teamBoards.find((board) => board.id === destBoardId)?.name)
      ?? (target.scope === "personal" ? "个人看板" : "团队看板");
    const backend = target.scope === "personal"
      ? createLocalBlueprintBackend({ persistKey: personalBoardSnapshotStorageKey(currentUserId(), target.id) })
      : remoteBlueprintBackend;
    const memberIds = new Set(members.map((node) => node.id));
    const internalWires = state.wires.filter((wire) => memberIds.has(wire.fromNode) && memberIds.has(wire.toNode));
    const idMap = new Map<string, string>();
    const created: BlueprintNodeDTO[] = [];
    try {
      for (const node of members) {
        const result = await backend.createNode(target.id, {
          ...transferInput(node),
          meta: clearFrameMeta(node.meta),
        }, target.boardId);
        idMap.set(node.id, result.node.id);
        created.push(result.node);
      }

      const nextFrameId = `frame-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
      const nextFrame: BlueprintFrame = {
        ...frame,
        id: nextFrameId,
        x: frame.x + 24,
        y: frame.y + 24,
        nodeIds: created.map((node) => node.id),
      };
      const nextFrameMeta = frameMetaFor(nextFrame, nextFrame.nodeIds);
      for (let index = 0; index < created.length; index += 1) {
        const createdNode = created[index]!;
        const sourceNode = members[index]!;
        const updated = await backend.patchNode(target.id, createdNode.id, {
          meta: { ...clearFrameMeta(sourceNode.meta), ...nextFrameMeta },
        }, target.boardId);
        created[index] = updated.node;
      }

      for (const wire of internalWires) {
        const fromNode = idMap.get(wire.fromNode);
        const toNode = idMap.get(wire.toNode);
        if (!fromNode || !toNode) continue;
        await backend.createWire(target.id, {
          fromNode,
          fromPin: wire.fromPin,
          toNode,
          toPin: wire.toPin,
          type: wire.type,
          ...(wire.meta ? { meta: wire.meta } : {}),
        }, target.boardId).catch(() => undefined);
      }

      if (mode === "move") {
        for (const node of members) await get().deleteNode(node.id);
        const remaining = new Set(get().nodes.map((node) => node.id));
        if (members.some((node) => remaining.has(node.id))) {
          get().pushNotice(`分组已复制到「${targetName}」，但源分组未能完全删除。`, "quiet");
          return { ok: false, message: "目标已写入，源分组未完全删除。" };
        }
      }

      get().pushNotice(`分组已${mode === "move" ? "移动" : "复制"}到「${targetName}」`, "quiet");
      return { ok: true, nodes: created, target };
    } catch (error) {
      for (const node of created) {
        await backend.deleteNode(target.id, node.id).catch(() => undefined);
      }
      const message = errorMessage(error);
      get().pushNotice(message, "quiet");
      return { ok: false, message };
    }
  },

  async createFileCardOnBoard(payload, target) {
    const state = get();
    const destBoardId = target.scope === "team" ? (target.boardId ?? target.id) : target.id;
    if (state.activeBoardScope === target.scope && state.activeBoardId === destBoardId) {
      return { ok: false, message: "文件已经在当前看板中。" };
    }
    if (payload.originScope === "personal" && target.scope === "team" && payload.cloudSynced === false) {
      const message = "这个文件还只在个人看板本地，请先保存到云端再拖入团队看板。";
      get().pushNotice(message, "conflict");
      return { ok: false, message };
    }
    const backend = target.scope === "personal"
      ? createLocalBlueprintBackend({ persistKey: personalBoardSnapshotStorageKey(currentUserId(), target.id) })
      : remoteBlueprintBackend;
    const mediaKind = payload.kind === "media" ? mediaKindFor(payload.name, payload.mime) : null;
    const meta: Record<string, string | number | boolean> = mediaKind
      ? {
          cardType: "media",
          mediaJson: serializeMedia({
            fileId: payload.fileId,
            name: payload.name,
            mime: payload.mime,
            size: payload.size,
            kind: mediaKind,
            width: MEDIA_DEFAULT_WIDTH,
            aspectRatio: MEDIA_DEFAULT_ASPECT_RATIO,
            tilt: 0,
            uploadedAt: payload.uploadedAt,
          }),
        }
      : {
          cardType: "resource",
          resourcesJson: serializeResourceFiles([{
            fileId: payload.fileId,
            name: payload.name,
            mime: payload.mime,
            size: payload.size,
            uploadedAt: payload.uploadedAt,
          }]),
        };
    try {
      const result = await backend.createNode(target.id, {
        kind: "work",
        title: payload.name.replace(/\.[^.]+$/, "") || payload.name,
        summary: "",
        x: 160 + Math.round(Math.random() * 120),
        y: 160 + Math.round(Math.random() * 90),
        meta,
      }, target.boardId);
      const targetName = target.name ?? (target.scope === "personal" ? "个人看板" : "团队看板");
      get().pushNotice(`已把「${payload.name}」放到「${targetName}」`, "quiet");
      return { ok: true, node: result.node, target };
    } catch (error) {
      const message = errorMessage(error);
      get().pushNotice(message, "quiet");
      return { ok: false, message };
    }
  },

  async groupSelectedNodes(title, nodeHeights) {
    return withUndoBatch(async () => {
      const state = get();
      const nodeIds = [...new Set(state.selectedNodeIds)];
      const nodes = state.nodes.filter((node) => nodeIds.includes(node.id));
      if (nodes.length === 0) return false;
      const bounds = frameBoundsForNodes(nodes, nodeHeights);
      if (!bounds) return false;
      const frame: BlueprintFrame = {
        id: `frame-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
        title: title?.trim() || `分组 ${framesFromNodes(state.nodes).length + 1}`,
        ...bounds,
        nodeIds,
        accent: "cinnabar",
      };
      const meta = frameMetaFor(frame, nodeIds);
      let ok = true;
      for (const node of nodes) {
        const updated = await get().updateNode(node.id, { meta: { ...node.meta, ...meta } });
        if (!updated) ok = false;
      }
      if (ok) get().selectMany(nodeIds);
      return ok;
    });
  },

  async renameFrame(frameId, title) {
    return withUndoBatch(async () => {
      const nextTitle = title.trim().slice(0, 40);
      if (!nextTitle) return false;
      const state = get();
      const ids = frameNodeIds(state.nodes, frameId);
      if (ids.length === 0) return false;
      let ok = true;
      for (const node of state.nodes.filter((item) => ids.includes(item.id))) {
        const updated = await get().updateNode(node.id, {
          meta: { ...node.meta, frameTitle: nextTitle },
        });
        if (!updated) ok = false;
      }
      return ok;
    });
  },

  async dissolveFrame(frameId) {
    return withUndoBatch(async () => {
      const state = get();
      const nodes = state.nodes.filter((node) => node.meta?.frameId === frameId);
      if (nodes.length === 0) return false;
      let ok = true;
      for (const node of nodes) {
        const updated = await get().updateNode(node.id, { meta: clearFrameMeta(node.meta) });
        if (!updated) ok = false;
      }
      return ok;
    });
  },

  moveFrameTo(frameId, x, y) {
    const state = get();
    const frame = framesFromNodes(state.nodes).find((item) => item.id === frameId);
    if (!frame) return;
    const dx = x - frame.x;
    const dy = y - frame.y;
    const meta = frameMetaFor({ ...frame, x, y }, frame.nodeIds);
    set((current) => ({
      nodes: current.nodes.map((node) => {
        if (!frame.nodeIds.includes(node.id)) return node;
        return {
          ...node,
          x: node.x + dx,
          y: node.y + dy,
          meta: { ...node.meta, ...meta },
        };
      }),
    }));
  },

  async commitFramePosition(frameId) {
    const state = get();
    const frame = framesFromNodes(state.nodes).find((item) => item.id === frameId);
    if (!frame) return;
    const members = state.nodes.filter((node) => frame.nodeIds.includes(node.id));
    undoCapturePaused += 1;
    try {
      for (const node of members) {
        await get().updateNode(node.id, {
          x: Math.round(node.x),
          y: Math.round(node.y),
          meta: { ...node.meta, ...frameMetaFor(frame, frame.nodeIds) },
        });
      }
    } finally {
      undoCapturePaused = Math.max(0, undoCapturePaused - 1);
    }
  },

  async alignSelectedNodes() {
    const state = get();
    const nodes = state.nodes.filter((node) => state.selectedNodeIds.includes(node.id));
    if (nodes.length < 2) return;
    const origins = nodes.map((node) => ({ id: node.id, x: node.x, y: node.y }));
    const targetY = Math.round(nodes.reduce((sum, node) => sum + node.y, 0) / nodes.length);
    for (const node of nodes) {
      get().moveNodeTo(node.id, node.x, targetY);
      await get().commitNodePosition(node.id);
    }
    get().recordNodeMoveUndo(origins);
  },

  async deleteSelectedNodes() {
    const state = get();
    const ids = [...state.selectedNodeIds];
    if (ids.length === 0) return;
    const nodes = state.nodes.filter((node) => ids.includes(node.id));
    const wires = state.wires.filter((wire) => ids.includes(wire.fromNode) || ids.includes(wire.toNode));
    undoCapturePaused += 1;
    try {
      for (const id of ids) await get().deleteNode(id);
    } finally {
      undoCapturePaused = Math.max(0, undoCapturePaused - 1);
    }
    if (nodes.length > 0) {
      registerUndo(() => restoreDeletedSnapshot(nodes, wires));
    }
  },

  async undo() {
    if (undoApplying) return false;
    const action = undoStack.pop();
    if (!action) return false;
    undoApplying = true;
    try {
      await action();
      return true;
    } catch (error) {
      undoStack.push(action);
      get().pushNotice(errorMessage(error), "quiet");
      return false;
    } finally {
      undoApplying = false;
    }
  },

  recordNodeMoveUndo(origins) {
    if (origins.length === 0) return;
    registerUndo(async () => {
      for (const origin of origins) {
        await get().updateNode(origin.id, { x: origin.x, y: origin.y });
      }
    });
  },

  setDraggingNodes(nodeIds) {
    set({ draggingNodeIds: nodeIds });
  },

  async refreshMembers() {
    const state = get();
    if (state.localOnly || state.activeBoardScope !== "team" || !state.teamId) return;
    try {
      const context = await resolveTeamContext(state.teamId);
      if (!context || get().teamId !== state.teamId) return;
      set({ members: context.members, teamName: context.teamName });
    } catch {
      /* 静默刷新成员状态不打断桌面 */
    }
  },

  async refresh() {
    const state = get();
    if (!backend) return;
    const boardId = activeTeamBoardId(state);
    try {
      const snapshot = await backend.load(state.teamId, boardId);
      const latest = get();
      const draggingSet = new Set(latest.draggingNodeIds ?? []);
      const mergedNodes = draggingSet.size === 0
        ? snapshot.nodes
        : snapshot.nodes.map((remoteNode) => {
            if (!draggingSet.has(remoteNode.id)) return remoteNode;
            const localNode = latest.nodes.find((n) => n.id === remoteNode.id);
            return localNode ? { ...remoteNode, x: localNode.x, y: localNode.y } : remoteNode;
          });
      set({
        nodes: mergedNodes,
        wires: snapshot.wires,
        conflicts: snapshot.conflicts,
        memberLoads: snapshot.memberLoads,
      });
    } catch (error) {
      get().pushNotice(errorMessage(error), "quiet");
    }
  },

  select(nodeId, options) {
    if (nodeId === null) {
      set({ selectedNodeId: null, selectedNodeIds: [] });
      return;
    }
    if (options?.additive) {
      const current = get().selectedNodeIds;
      const next = current.includes(nodeId) ? current.filter((id) => id !== nodeId) : [...current, nodeId];
      set({ selectedNodeIds: next, selectedNodeId: next[next.length - 1] ?? null });
      return;
    }
    set({ selectedNodeId: nodeId, selectedNodeIds: [nodeId] });
  },

  selectMany(nodeIds) {
    const unique = [...new Set(nodeIds)];
    set({ selectedNodeIds: unique, selectedNodeId: unique[unique.length - 1] ?? null });
  },

  setFollowedUser(userId) {
    set({ followedUserId: userId });
  },

  setSpotlight(userId) {
    set({ spotlightUserId: userId });
  },

  openDossier(nodeId) {
    set({ dossierNodeId: nodeId, selectedNodeId: nodeId, selectedNodeIds: [nodeId] });
  },

  closeDossier() {
    set({ dossierNodeId: null });
  },

  startWire(nodeId, pinId, at, fromSide = "right") {
    const node = nodeById(get().nodes, nodeId);
    if (!node) return;
    const pinType = pinTypeOf(node.kind, pinId);
    if (!pinType) return;
    set({
      pending: {
        fromNode: nodeId,
        fromPin: pinId,
        fromSide,
        type: pinType,
        to: at,
        hoverNodeId: null,
        hoverSide: null,
        snappedTo: null,
      },
    });
  },

  moveWire(at, hoverNodeId = null, hoverSide = null, snappedTo = null) {
    const pending = get().pending;
    if (!pending) return;
    set({ pending: { ...pending, to: at, hoverNodeId, hoverSide, snappedTo } });
  },

  cancelWire() {
    if (get().pending) set({ pending: null });
  },

  async connect(endpoints) {
    const state = get();
    const verdict = checkWire(state.nodes, state.wires, endpoints);
    if (!verdict.ok) {
      // 本地能判出来的错不打扰服务端；界面据此退暗/提示，不弹错误模态。
      return { ok: false, code: verdict.code, message: messageForRejection(verdict.code) };
    }
    if (!backend) return { ok: false, code: "unknown", message: messageForRejection("unknown") };
    try {
      const result = await backend.createWire(state.teamId, endpoints, activeTeamBoardId(state));
      set((current) => ({
        wires: [...current.wires, result.wire],
        conflicts: result.conflicts.length > 0 ? result.conflicts : current.conflicts,
        pending: null,
      }));
      playHemingSound("connect");
      for (const conflict of result.conflicts) {
        get().pushNotice(`两条手同时改 ${conflict.filePath}`, "conflict");
      }
      registerUndo(async () => {
        await get().disconnect(result.wire.id);
      });
      return { ok: true, wire: result.wire };
    } catch (error) {
      const code = error instanceof ApiError && error.message === "dependency_cycle"
        ? "dependency_cycle"
        : error instanceof ApiError && error.message === "pin_type_mismatch"
          ? "pin_type_mismatch"
          : "unknown";
      const message = errorMessage(error);
      set({ pending: null });
      get().pushNotice(message, "quiet");
      return { ok: false, code, message };
    }
  },

  async setWireLabel(wireId, label) {
    const state = get();
    if (!backend) return false;
    const wire = state.wires.find((item) => item.id === wireId);
    if (!wire) return false;
    const previousMeta = { ...(wire.meta ?? {}) };
    const meta = { ...(wire.meta ?? {}) };
    const nextLabel = label.trim().slice(0, 40);
    if (nextLabel) meta.wireLabel = nextLabel;
    else delete meta.wireLabel;
    try {
      const result = await backend.patchWire(state.teamId, wireId, meta, activeTeamBoardId(state));
      set((current) => ({ wires: current.wires.map((item) => item.id === wireId ? result.wire : item) }));
      registerUndo(async () => {
        await backend!.patchWire(state.teamId, wireId, previousMeta, activeTeamBoardId(get()));
        await get().refresh();
      });
      return true;
    } catch (error) {
      get().pushNotice(errorMessage(error), "quiet");
      return false;
    }
  },

  async toggleWireBold(wireId) {
    const state = get();
    if (!backend) return false;
    const wire = state.wires.find((item) => item.id === wireId);
    if (!wire) return false;
    const previousMeta = { ...(wire.meta ?? {}) };
    const nextMeta: Record<string, string | number | boolean> = { ...(wire.meta ?? {}) };
    if (nextMeta.bold) delete nextMeta.bold;
    else nextMeta.bold = true;
    try {
      const result = await backend.patchWire(state.teamId, wireId, nextMeta, activeTeamBoardId(state));
      set((current) => ({ wires: current.wires.map((item) => item.id === wireId ? result.wire : item) }));
      registerUndo(async () => {
        await backend!.patchWire(state.teamId, wireId, previousMeta, activeTeamBoardId(get()));
        await get().refresh();
      });
      return true;
    } catch (error) {
      get().pushNotice(errorMessage(error), "quiet");
      return false;
    }
  },

  async setWireStyle(wireId, patch) {
    const state = get();
    if (!backend) return false;
    const wire = state.wires.find((item) => item.id === wireId);
    if (!wire) return false;
    const previousMeta = { ...(wire.meta ?? {}) };
    const nextMeta: Record<string, string | number | boolean> = { ...(wire.meta ?? {}) };
    if (patch.color !== undefined) {
      if (patch.color) nextMeta.wireColor = patch.color;
      else delete nextMeta.wireColor;
    }
    if (patch.width !== undefined) {
      if (patch.width && patch.width > 0) nextMeta.wireWidth = Math.max(1, Math.min(8, patch.width));
      else delete nextMeta.wireWidth;
    }
    try {
      const result = await backend.patchWire(state.teamId, wireId, nextMeta, activeTeamBoardId(state));
      set((current) => ({ wires: current.wires.map((item) => item.id === wireId ? result.wire : item) }));
      registerUndo(async () => {
        await backend!.patchWire(state.teamId, wireId, previousMeta, activeTeamBoardId(get()));
        await get().refresh();
      });
      return true;
    } catch (error) {
      get().pushNotice(errorMessage(error), "quiet");
      return false;
    }
  },

  async disconnect(wireId) {
    const state = get();
    if (!backend) return;
    const wire = state.wires.find((item) => item.id === wireId);
    const snapshotBefore = state.wires;
    set({ wires: state.wires.filter((item) => item.id !== wireId) });
    try {
      const result = await backend.deleteWire(state.teamId, wireId, activeTeamBoardId(state));
      set((current) => ({ conflicts: result.conflicts.length > 0 ? result.conflicts : current.conflicts }));
      if (wire) {
        registerUndo(async () => {
          await get().connect({
            fromNode: wire.fromNode,
            fromPin: wire.fromPin,
            toNode: wire.toNode,
            toPin: wire.toPin,
            type: wire.type,
            ...(wire.meta ? { meta: { ...wire.meta } } : {}),
          });
        });
      }
    } catch (error) {
      set({ wires: snapshotBefore });
      get().pushNotice(errorMessage(error), "quiet");
    }
  },

  async disconnectMany(wireIds) {
    const ids = [...new Set(wireIds)].filter(Boolean);
    if (ids.length === 0) return;
    await withUndoBatch(async () => {
      for (const wireId of ids) await get().disconnect(wireId);
    });
  },

  async disconnectAll(nodeId) {
    const state = get();
    if (!backend) return;
    const wires = state.wires.filter((wire) => wire.fromNode === nodeId || wire.toNode === nodeId);
    for (const wire of wires) {
      await get().disconnect(wire.id);
    }
  },

  async createNode(input) {
    if (!backend) return null;
    try {
      const state = get();
      const result = await backend.createNode(state.teamId, {
        ...input,
        summary: input.summary ? clampSummary(input.summary) : input.summary,
        ownerName: input.ownerId ? state.members.find((member) => member.userId === input.ownerId)?.displayName ?? "队友" : "",
      }, activeTeamBoardId(state));
      set((current) => ({
        nodes: [...current.nodes, result.node],
        selectedNodeId: result.node.id,
        selectedNodeIds: [result.node.id],
        memberLoads: deriveMemberLoadsFromNodes([...current.nodes, result.node]),
      }));
      registerUndo(async () => {
        await get().deleteNode(result.node.id);
      });
      if (result.overloadWarning) {
        get().pushNotice(`${result.overloadWarning.displayName} 手上已经 ${result.overloadWarning.activeCount} 件在动，这张卡要压给别人吗？`, "quiet");
      }
      return result.node;
    } catch (error) {
      get().pushNotice(errorMessage(error), "quiet");
      return null;
    }
  },

  async updateNode(nodeId, patch) {
    if (!backend) return false;
    const state = get();
    const previousNode = nodeById(state.nodes, nodeId);
    const isBuiltInPlan = state.activeBoardScope === "personal" && isSystemBuiltInBoard(state.activeBoardId);
    const effectivePatch =
      isBuiltInPlan && previousNode && patch.meta?.schedUserEdited === undefined
        ? { ...patch, meta: { ...(previousNode.meta ?? {}), ...(patch.meta ?? {}), schedUserEdited: true } }
        : patch;
    try {
      const result = await backend.patchNode(state.teamId, nodeId, effectivePatch, activeTeamBoardId(state));
      set((current) => ({
        nodes: current.nodes.map((node) => (node.id === nodeId ? result.node : node)),
      }));
      if (previousNode) {
        const inverse = inverseNodePatch(previousNode, patch);
        if (Object.keys(inverse).length > 0) {
          registerUndo(async () => {
            await get().updateNode(nodeId, inverse);
          });
        }
      }
      return true;
    } catch (error) {
      get().pushNotice(errorMessage(error), "quiet");
      return false;
    }
  },

  async deleteNode(nodeId) {
    if (!backend) return;
    const state = get();
    const node = nodeById(state.nodes, nodeId);
    const wires = state.wires.filter((wire) => wire.fromNode === nodeId || wire.toNode === nodeId);
    try {
      const result = await backend.deleteNode(state.teamId, nodeId, activeTeamBoardId(state));
      const removed = new Set(result.removedWireIds);
      set((current) => ({
        nodes: current.nodes.filter((node) => node.id !== nodeId),
        wires: current.wires.filter((wire) => !removed.has(wire.id)),
        selectedNodeId: current.selectedNodeId === nodeId ? null : current.selectedNodeId,
        selectedNodeIds: current.selectedNodeIds.filter((id) => id !== nodeId),
        dossierNodeId: current.dossierNodeId === nodeId ? null : current.dossierNodeId,
        pending: current.pending && current.pending.fromNode === nodeId ? null : current.pending,
      }));
      if (node) registerUndo(() => restoreDeletedSnapshot([node], wires));
    } catch (error) {
      get().pushNotice(errorMessage(error), "quiet");
    }
  },

  moveNodeTo(nodeId, x, y) {
    set((current) => {
      let changed = false;
      const nodes = current.nodes.map((node) => {
        if (node.id !== nodeId) return node;
        if (node.x === x && node.y === y) return node;
        changed = true;
        return { ...node, x, y };
      });
      return changed ? { nodes } : current;
    });
  },

  moveNodesBatch(updates) {
    if (updates.length === 0) return;
    if (updates.length === 1) {
      const only = updates[0];
      get().moveNodeTo(only.id, only.x, only.y);
      return;
    }
    const map = new Map<string, { x: number; y: number }>();
    for (const u of updates) map.set(u.id, { x: u.x, y: u.y });
    set((current) => {
      let changed = false;
      const nodes = current.nodes.map((node) => {
        const next = map.get(node.id);
        if (!next || (node.x === next.x && node.y === next.y)) return node;
        changed = true;
        return { ...node, x: next.x, y: next.y };
      });
      return changed ? { nodes } : current;
    });
  },

  async commitNodePosition(nodeId) {
    const state = get();
    const node = nodeById(state.nodes, nodeId);
    if (!node || !backend) return;
    try {
      const result = await backend.patchNode(
        state.teamId,
        nodeId,
        { x: Math.round(node.x), y: Math.round(node.y) },
        activeTeamBoardId(state),
      );
      set((current) => ({ nodes: current.nodes.map((item) => (item.id === nodeId ? result.node : item)) }));
    } catch {
      // 位置没落库不打断人：下次刷新会回到服务端的坐标，但拖动本身不报错。
    }
  },

  async nudge(nodeId) {
    const state = get();
    const last = state.nudgedAt[nodeId] ?? 0;
    if (Date.now() - last < NUDGE_COOLDOWN_MS) {
      return { ok: false, message: "刚催过：同一个人同一件事，半小时内只提醒一次。" };
    }
    if (!backend) return { ok: false, message: messageForRejection("unknown") };
    try {
      const result = await backend.nudge(state.teamId, nodeId);
      set((current) => ({
        nudgedAt: { ...current.nudgedAt, [nodeId]: Date.now() },
        nodes: current.nodes.map((node) => (node.id === nodeId ? { ...node, nudgeCount: result.nudgeCount } : node)),
      }));
      const target = nodeById(state.nodes, nodeId);
      get().pushNotice(`已提醒 ${target?.ownerName ?? "对方"}：${target?.title ?? "这件事"}`, "quiet");
      return { ok: true, nudgeCount: result.nudgeCount };
    } catch (error) {
      return { ok: false, message: errorMessage(error) };
    }
  },

  async reviewNode(nodeId, decision, marginalia) {
    if (!backend) return { ok: false, message: messageForRejection("unknown") };
    try {
      const result = await backend.review(get().teamId, nodeId, decision, marginalia);
      set((current) => ({
        nodes: current.nodes.map((node) => {
          if (node.id === nodeId) return { ...node, status: result.status as BlueprintNodeDTO["status"] };
          if (result.unlockedNodeIds.includes(node.id) && node.status === "blocked") return { ...node, status: "active" };
          return node;
        }),
        sealMoment: decision === "accept" ? { nodeId, unlockedNodeIds: result.unlockedNodeIds, at: Date.now() } : current.sealMoment,
      }));
      if (decision === "accept") {
        playHemingSound("seal");
        window.setTimeout(() => {
          if (get().sealMoment?.nodeId === nodeId) set({ sealMoment: null });
        }, 1200);
        get().pushNotice(
          result.unlockedNodeIds.length > 0 ? `已落印，连带解锁 ${result.unlockedNodeIds.length} 张下游卡` : "已落印",
          "seal",
        );
      } else {
        get().pushNotice("已退回，页边批注随卡带走", "quiet");
      }
      void get().refresh();
      return { ok: true, status: result.status, unlockedNodeIds: result.unlockedNodeIds };
    } catch (error) {
      return { ok: false, message: errorMessage(error) };
    }
  },

  async splitWorktree(nodeId) {
    const node = nodeById(get().nodes, nodeId);
    if (!node || node.kind !== "repo") return { ok: false, message: "只有仓库模块能分列。" };
    if (!hasWorktreeBridge()) {
      return { ok: false, message: "当前环境没有工作树能力：在桌面端打开才能分列，网页里只能提醒。" };
    }
    const bridge = getWorktreeBridge();
    if (!bridge) return { ok: false, message: "当前环境没有工作树能力。" };
    // 可写根的读取来自 @heming/agent-core 的宿主注入层：它的 barrel 里有 Node 专用桥，
    // 浏览器端静态求值会整页崩。这条路径本来只在桌面端点得到，所以按需加载。
    const { currentFileRoots } = await import("../lib/fileEdit/roots.js");
    const roots = currentFileRoots();
    if (roots.length === 0) {
      return { ok: false, message: "还没配置可写目录：到设置里加上仓库根目录，再回来分列。" };
    }
    const writeRoot = roots.find((root) => root.mode === "write") ?? roots[0];
    const relative = typeof node.meta?.path === "string" ? node.meta.path : "";
    const absolute = /^[a-zA-Z]:[\\/]/.test(relative) || relative.startsWith("/")
      ? relative
      : `${writeRoot.path.replace(/[\\/]+$/, "")}/${relative.replace(/^[\\/]+/, "")}`.replace(/\/$/, "");

    try {
      const result = await bridge.create({ roots, path: absolute });
      if (!result.ok) return { ok: false, message: result.error || "工作树没建起来。" };
      const meta = {
        ...(node.meta ?? {}),
        worktreeId: result.id,
        worktreeBranch: result.branch,
        worktreePath: result.path,
      };
      set((current) => ({
        nodes: current.nodes.map((item) => (item.id === nodeId ? { ...item, meta } : item)),
      }));
      void get().updateNode(nodeId, { meta });
      get().pushNotice(`已分列到 ${result.branch}`, "quiet");
      return { ok: true, branch: result.branch, path: result.path };
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : "工作树没建起来。" };
    }
  },

  addMarginalia(nodeId, body, kind = "note", anchor = "") {
    const trimmed = body.trim();
    if (!trimmed) return;
    const note: MarginaliaNote = {
      id: `note-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      nodeId,
      author: "我",
      body: clampSummary(trimmed),
      kind,
      anchor,
      createdAt: Date.now(),
      resolved: false,
    };
    set((current) => ({
      marginalia: { ...current.marginalia, [nodeId]: [...(current.marginalia[nodeId] ?? []), note] },
    }));
  },

  resolveMarginalia(nodeId, noteId) {
    set((current) => ({
      marginalia: {
        ...current.marginalia,
        [nodeId]: (current.marginalia[nodeId] ?? []).map((note) =>
          note.id === noteId ? { ...note, resolved: true } : note,
        ),
      },
    }));
  },

  pushNotice(text, tone = "quiet") {
    const notice: IslandNotice = { id: nextNoticeId(), text, tone, at: Date.now() };
    set((current) => ({ notices: [...current.notices, notice].slice(-3) }));
  },

  dismissNotice(id) {
    set((current) => ({ notices: current.notices.filter((notice) => notice.id !== id) }));
  },

  requestCreateCard() {
    set((current) => ({ createCardRequest: current.createCardRequest + 1 }));
  },

  requestFocusNode(nodeId) {
    set({ focusNodeRequest: { nodeId, token: Date.now() + Math.random() } });
  },

  requestTopMenu(mode) {
    set({ topMenuRequest: { mode, token: Date.now() + Math.random() } });
  },

  setDialogueExpanded(expanded) {
    set({ dialogueExpanded: expanded });
  },

  setBoardExpanded(expanded) {
    set({ boardExpanded: expanded });
  },

  moveFloat(which, x, y) {
    set(which === "dialogue" ? { dialogueOffset: { x, y } } : { boardOffset: { x, y } });
  },

  openModal(modal) {
    // 模态浮窗与大浮层互斥：一次只让一块盖在画桌上，关掉的路径也统一。
    set({ modal, overlay: null });
  },

  closeModal() {
    set({ modal: null });
  },

  openOverlay(overlay) {
    // 大浮层与四浮窗、指挥舱互斥，同一时刻只留一层。
    set({ overlay, modal: null });
  },

  closeOverlay() {
    set({ overlay: null });
  },

  applyRealtime(event) {
    const state = get();
    if (!event || typeof event !== "object") return;
    const frame = event as { type?: string; teamId?: string; boardId?: string; conflicts?: RadarConflictDTO[]; unlockedNodeIds?: string[]; actorName?: string; fromDisplayName?: string; kind?: string; userId?: string; displayName?: string; x?: number; y?: number; mode?: "browse" | "drag" | "wire"; nodeId?: string; nodeX?: number; nodeY?: number; at?: number };
    if (frame.type === undefined) return;
    // 只处理当前桌的帧：别的团队的推送不该打断这里。
    if (frame.teamId && state.teamId !== LOCAL_TEAM_ID && frame.teamId !== state.teamId) return;
    switch (frame.type) {
      case "blueprint_updated":
        if (state.activeBoardScope === "team") {
          void state.refreshTeamBoards?.();
          if (!frame.boardId || frame.boardId === state.activeBoardId) {
            void state.refresh();
          }
        } else {
          void state.refresh();
        }
        break;
      case "presence_cursor":
        if (frame.userId && frame.displayName && typeof frame.x === "number" && typeof frame.y === "number" && frame.mode) {
          const eventBoardId = frame.boardId ?? state.teamId;
          const cursor: CollaboratorCursor = {
            userId: frame.userId,
            displayName: frame.displayName,
            x: frame.x,
            y: frame.y,
            mode: frame.mode,
            boardId: eventBoardId,
            ...(frame.nodeId ? { nodeId: frame.nodeId } : {}),
            at: frame.at ?? Date.now(),
          };
          const dragNodeId = frame.mode === "drag" ? frame.nodeId : undefined;
          const dragNodeX = frame.nodeX;
          const dragNodeY = frame.nodeY;
          set((current) => {
            const draggingSet = new Set(current.draggingNodeIds ?? []);
            const sameBoard = current.activeBoardScope === "team" && eventBoardId === current.activeBoardId;
            const shouldMoveNode = Boolean(
              sameBoard &&
              dragNodeId &&
              typeof dragNodeX === "number" &&
              typeof dragNodeY === "number" &&
              !draggingSet.has(dragNodeId),
            );
            const membersNeedOnline = current.members.some((m) => m.userId === cursor.userId && !m.online);
            return {
              collaborators: { ...current.collaborators, [cursor.userId]: cursor },
              ...(membersNeedOnline
                ? {
                    members: current.members.map((m) =>
                      m.userId === cursor.userId ? { ...m, online: true } : m,
                    ),
                  }
                : {}),
              ...(shouldMoveNode
                ? {
                    nodes: current.nodes.map((node) =>
                      node.id === dragNodeId ? { ...node, x: dragNodeX!, y: dragNodeY! } : node,
                    ),
                  }
                : {}),
            };
          });
          const existing = collaboratorPruneTimers.get(cursor.userId);
          if (existing) clearTimeout(existing);
          collaboratorPruneTimers.set(cursor.userId, setTimeout(() => {
            collaboratorPruneTimers.delete(cursor.userId);
            set((current) => {
              const next = { ...current.collaborators };
              delete next[cursor.userId];
              return {
                collaborators: next,
                followedUserId: current.followedUserId === cursor.userId ? null : current.followedUserId,
              };
            });
          }, 8000));
        }
        break;      case "radar_conflict":
        if (Array.isArray(frame.conflicts)) {
          set({ conflicts: frame.conflicts });
          const hit = conflictNodeIds(state.nodes, frame.conflicts);
          if (frame.conflicts.length > 0) {
            const first = frame.conflicts[0];
            get().pushNotice(
              hit.size > 0 ? `两条手同时改 ${first.filePath}` : `有人在改 ${first.filePath}`,
              "conflict",
            );
          }
        }
        break;
      case "work_unlocked":
        if (Array.isArray(frame.unlockedNodeIds)) {
          const unlocked = new Set(frame.unlockedNodeIds);
          set({
            nodes: state.nodes.map((node) =>
              unlocked.has(node.id) && node.status === "blocked" ? { ...node, status: "active" } : node,
            ),
          });
          get().pushNotice(`解锁了 ${frame.unlockedNodeIds.length} 张下游卡`, "unlock");
        }
        break;
      case "work_submitted":
        get().pushNotice(`${frame.actorName ?? "外部平台"} 交了新的交付，等你落印`, "seal");
        void state.refresh();
        break;
      case "friend_signal":
        get().pushNotice(frame.kind === "request" ? `${frame.fromDisplayName ?? "有人"} 想加你为常用协作者` : `${frame.fromDisplayName ?? "对方"} 通过了你的申请`, "quiet");
        break;
      default:
        break;
    }
  },
}));

/** 读某个槽位的线类型：画线头与校验都走它，不各自解释一遍 PIN_SLOTS。 */
export function pinTypeOf(kind: BlueprintNodeKind, pinId: string): BlueprintPinType | null {
  return PIN_SLOTS[kind].find((slot) => slot.id === pinId)?.type ?? null;
}

/* ── 选择器（组件读状态只走这里，方便单测固定形状） ────────────────────── */

export function useBlueprintNodes(): BlueprintNodeDTO[] {
  return useBlueprintStore((state) => state.nodes);
}

export function useSelectedNode(): BlueprintNodeDTO | null {
  const nodes = useBlueprintStore((state) => state.nodes);
  const selectedNodeId = useBlueprintStore((state) => state.selectedNodeId);
  return selectedNodeId ? nodeById(nodes, selectedNodeId) : null;
}

export function useRepoSplits(): Map<string, BlueprintWireDTO[]> {
  const nodes = useBlueprintStore((state) => state.nodes);
  const wires = useBlueprintStore((state) => state.wires);
  return repoCollisionWires(nodes, wires);
}
