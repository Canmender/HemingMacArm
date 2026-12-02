/**
 * B3 悬浮件的测试夹具：不依赖网络与真实时钟，后端用内存实现，数据直接写 store。
 * 只给 *.test.tsx 使用，不参与生产入口。
 */
import type {
  BlueprintNodeDTO,
  BlueprintNodeKind,
  BlueprintPinType,
  BlueprintSnapshotDTO,
  BlueprintWireDTO,
  WorkItemStatus,
} from "../../lib/v2Contract.js";
import {
  LOCAL_TEAM_ID,
  createLocalBlueprintBackend,
  deriveMemberLoadsFromNodes,
} from "../../lib/v2Api.js";
import type { TeamMemberBrief } from "../../lib/v2Api.js";
import { __setBlueprintBackendForTests, useBlueprintStore } from "../../store/blueprint.js";
import { DEFAULT_PERSONAL_BOARD_ID, DEFAULT_PERSONAL_BOARD_NAME } from "../../lib/blueprint/personalBoards.js";

/** 固定在 2026-11-26 09:00 UTC，周报窗口与 updatedAt 都能算得准。 */
export const FIXED_NOW = Date.UTC(2026, 10, 26, 9, 0, 0);
export const FIXED_NOW_ISO = new Date(FIXED_NOW).toISOString();

export const TEST_MEMBERS: TeamMemberBrief[] = [
  { userId: "member-you", displayName: "我", role: "owner", online: true },
  { userId: "member-lin", displayName: "林晚", role: "member", online: true },
  { userId: "member-zhou", displayName: "周叙", role: "member", online: false },
  { userId: "member-shen", displayName: "沈迟", role: "member", online: false },
];

export interface NodeSeed {
  id: string;
  code: string;
  title: string;
  kind: BlueprintNodeKind;
  ownerId?: string | null;
  ownerName?: string;
  status?: WorkItemStatus;
  x?: number;
  y?: number;
  updatedAt?: string;
}

export function makeNode(seed: NodeSeed): BlueprintNodeDTO {
  return {
    id: seed.id,
    teamId: LOCAL_TEAM_ID,
    kind: seed.kind,
    code: seed.code,
    title: seed.title,
    summary: "",
    ownerId: seed.ownerId ?? null,
    ownerName: seed.ownerName ?? "待认领",
    ...(seed.status ? { status: seed.status } : {}),
    x: seed.x ?? 120,
    y: seed.y ?? 120,
    updatedAt: seed.updatedAt ?? FIXED_NOW_ISO,
  };
}

export function makeWire(
  fromNode: string,
  fromPin: string,
  toNode: string,
  toPin: string,
  type: BlueprintPinType,
): BlueprintWireDTO {
  return { id: `wire-${fromNode}-${toNode}-${type}`, fromNode, fromPin, toNode, toPin, type };
}

/**
 * 一张有代表性的小桌：
 * - 林晚手上有一张进行中的工作卡（催办目标）；
 * - 周叙一张等验收；沈迟一张被卡住；一张无人认领的草稿；
 * - 我自己有一张待验收的编审卡；
 * - 一张被卡住的仓库卡，用来试分列/撞车。
 */
export function baseNodes(): BlueprintNodeDTO[] {
  return [
    makeNode({
      id: "w1",
      code: "#W-01",
      title: "会话续期",
      kind: "work",
      ownerId: "member-lin",
      ownerName: "林晚",
      status: "active",
      x: 100,
      y: 100,
    }),
    makeNode({
      id: "w2",
      code: "#W-02",
      title: "席位上限",
      kind: "work",
      ownerId: "member-zhou",
      ownerName: "周叙",
      status: "in_review",
      x: 320,
      y: 100,
    }),
    makeNode({
      id: "w3",
      code: "#W-03",
      title: "剪贴板回退",
      kind: "work",
      ownerId: "member-shen",
      ownerName: "沈迟",
      status: "blocked",
      x: 540,
      y: 100,
    }),
    makeNode({
      id: "w4",
      code: "#W-04",
      title: "离线草稿",
      kind: "work",
      status: "unclaimed",
      x: 100,
      y: 300,
    }),
    makeNode({
      id: "r1",
      code: "#R-01",
      title: "看板评审",
      kind: "review",
      ownerId: "member-you",
      ownerName: "我",
      status: "in_review",
      x: 320,
      y: 300,
    }),
    makeNode({
      id: "repo1",
      code: "REPO-01",
      title: "session 模块",
      kind: "repo",
      status: "blocked",
      x: 540,
      y: 300,
    }),
  ];
}

/** 两条 repo 线同时压一张仓库卡 → repoCollisionWires 命中，诊断/周报的撞车提醒有据可依。 */
export function baseWires(): BlueprintWireDTO[] {
  return [
    makeWire("w1", "repo_out", "repo1", "repo_in", "repo"),
    makeWire("w3", "repo_out", "repo1", "repo_in", "repo"),
  ];
}

export interface SeedBlueprintOptions {
  nodes?: BlueprintNodeDTO[];
  wires?: BlueprintWireDTO[];
  members?: TeamMemberBrief[];
  selectedNodeId?: string | null;
  boardExpanded?: boolean;
  dialogueExpanded?: boolean;
  nudgedAt?: Record<string, number>;
}

export function seedBlueprint(options: SeedBlueprintOptions = {}): void {
  const nodes = options.nodes ?? baseNodes();
  const wires = options.wires ?? baseWires();
  const members = options.members ?? TEST_MEMBERS;
  const snapshot: BlueprintSnapshotDTO = {
    nodes,
    wires,
    conflicts: [],
    memberLoads: deriveMemberLoadsFromNodes(nodes),
  };
  __setBlueprintBackendForTests(
    createLocalBlueprintBackend({ seed: snapshot, now: () => FIXED_NOW }),
  );
  useBlueprintStore.setState({
    phase: "ready",
    localOnly: true,
    teamId: LOCAL_TEAM_ID,
    teamName: "本机草图",
    members,
    nodes,
    wires,
    conflicts: [],
    memberLoads: snapshot.memberLoads,
    personalBoards: [{
      id: DEFAULT_PERSONAL_BOARD_ID,
      name: DEFAULT_PERSONAL_BOARD_NAME,
      isDefault: true,
      createdAt: FIXED_NOW,
      updatedAt: FIXED_NOW,
    }],
    activeBoardId: DEFAULT_PERSONAL_BOARD_ID,
    activeBoardScope: "personal",
    selectedNodeId: options.selectedNodeId ?? null,
    spotlightUserId: null,
    dossierNodeId: null,
    pending: null,
    notices: [],
    marginalia: {},
    nudgedAt: options.nudgedAt ?? {},
    boardExpanded: options.boardExpanded ?? true,
    dialogueExpanded: options.dialogueExpanded ?? true,
    boardOffset: { x: 0, y: 0 },
    dialogueOffset: { x: 0, y: 0 },
    modal: null,
    overlay: null,
  });
}

/** 测试里读当前 store 的便捷入口（不经过 hook，避免额外渲染）。 */
export function boardState(): ReturnType<typeof useBlueprintStore.getState> {
  return useBlueprintStore.getState();
}
