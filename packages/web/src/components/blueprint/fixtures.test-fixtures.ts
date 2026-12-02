/**
 * 画桌测试夹具：只播种状态、不起网络。
 *
 * 约定：
 * - `resetBlueprintStore()` 把 store 恢复到模块加载时的初始快照（含动作身份），
 *   避免上一个用例替换过的 `vi.fn()` 漏到下一个用例；
 * - `seedDesk()` 同时注入本机后备后端与 store 快照，让 connect / createNode /
 *   disconnect 这类动作走真实实现，测试断言的是行为而不是调用次数；
 * - 坐标口径：jsdom 里画桌 rect 恒为 0，视口缩放 1、pan 0，所以 clientX/Y 直接
 *   等于世界坐标，用例可以用 `pinWorldPoint()` 算出来的点当指针坐标。
 */
import type { TeamMemberBrief } from "../../lib/v2Api.js";
import { createLocalBlueprintBackend } from "../../lib/v2Api.js";
import type {
  BlueprintNodeDTO,
  BlueprintNodeKind,
  BlueprintPinType,
  BlueprintWireDTO,
  RadarConflictDTO,
} from "../../lib/v2Contract.js";
import type { MarginaliaNote } from "../../store/blueprint.js";
import { __setBlueprintBackendForTests, useBlueprintStore } from "../../store/blueprint.js";

export const TEAM_ID = "local-desk";
export const USER_ID = "member-you";

export const MEMBERS: TeamMemberBrief[] = [
  { userId: USER_ID, displayName: "我", role: "owner", online: true },
  { userId: "member-lin", displayName: "林晚", role: "member", online: true },
  { userId: "member-zhou", displayName: "周叙", role: "member", online: false },
];

const KIND_CODES: Record<BlueprintNodeKind, string> = {
  work: "#W",
  review: "#R",
  repo: "REPO",
  rule: "RULE",
  handoff: "#H",
};

let codeSeq = 0;
const initialSnapshot = useBlueprintStore.getState();

type StoreShape = ReturnType<typeof useBlueprintStore.getState>;

/** 恢复初始快照：状态字段与动作引用一起还回去。 */
export function resetBlueprintStore(): void {
  __setBlueprintBackendForTests(null);
  useBlueprintStore.setState({ ...initialSnapshot });
}

export interface MakeNodeInput {
  id: string;
  kind: BlueprintNodeKind;
  title?: string;
  summary?: string;
  x?: number;
  y?: number;
  ownerId?: string | null;
  ownerName?: string;
  status?: BlueprintNodeDTO["status"];
  dueLabel?: string;
  nudgeCount?: number;
  meta?: Record<string, string | number | boolean>;
  code?: string;
}

export function makeNode(input: MakeNodeInput): BlueprintNodeDTO {
  codeSeq += 1;
  const owner = MEMBERS.find((member) => member.userId === input.ownerId);
  return {
    id: input.id,
    teamId: TEAM_ID,
    kind: input.kind,
    code: input.code ?? `${KIND_CODES[input.kind]}-${String(codeSeq).padStart(2, "0")}`,
    title: input.title ?? "会话续期弱网",
    summary: input.summary ?? "把续期失败的会话重新排队，别让用户掉线。",
    ownerId: input.ownerId ?? "member-lin",
    ownerName: input.ownerName ?? owner?.displayName ?? "林晚",
    status: input.status,
    dueLabel: input.dueLabel,
    nudgeCount: input.nudgeCount,
    x: input.x ?? 0,
    y: input.y ?? 0,
    meta: input.meta,
    updatedAt: "2026-11-26T00:00:00.000Z",
  };
}

export function makeWire(
  id: string,
  fromNode: string,
  fromPin: string,
  toNode: string,
  toPin: string,
  type: BlueprintPinType,
): BlueprintWireDTO {
  return { id, fromNode, fromPin, toNode, toPin, type };
}

export function makeConflict(filePath: string, actors: Array<{ userId: string; displayName: string }>): RadarConflictDTO {
  return {
    repoFingerprint: "repo-fingerprint",
    filePath,
    actors: actors.map((actor) => ({
      userId: actor.userId,
      displayName: actor.displayName,
      branch: "v2/main",
      clientKind: "desktop",
    })),
  };
}

export function makeNote(overrides: Partial<MarginaliaNote> & Pick<MarginaliaNote, "id" | "nodeId" | "body">): MarginaliaNote {
  return {
    author: "周叙",
    kind: "note",
    anchor: "意图 Diff",
    createdAt: 1_760_000_000_000,
    resolved: false,
    ...overrides,
  };
}

export interface SeedOptions {
  conflicts?: RadarConflictDTO[];
  members?: TeamMemberBrief[];
  marginalia?: Record<string, MarginaliaNote[]>;
  nudgedAt?: Record<string, number>;
  dossierNodeId?: string | null;
  spotlightUserId?: string | null;
  selectedNodeId?: string | null;
}

/**
 * 播种画桌：注入本机后备后端（内存真源）并写入同一份快照。
 * 不调 `init()`——init 会用示例数据覆盖注入的后端。
 */
export function seedDesk(
  nodes: BlueprintNodeDTO[],
  wires: BlueprintWireDTO[] = [],
  options: SeedOptions = {},
): void {
  const conflicts = options.conflicts ?? [];
  const backend = createLocalBlueprintBackend({
    seed: { nodes, wires, conflicts, memberLoads: [] },
  });
  __setBlueprintBackendForTests(backend, nodes);
  const state: Partial<StoreShape> = {
    phase: "ready",
    localOnly: true,
    teamId: TEAM_ID,
    teamName: "本机草图",
    members: options.members ?? MEMBERS,
    nodes,
    wires,
    conflicts,
    memberLoads: [],
    selectedNodeId: options.selectedNodeId ?? null,
    spotlightUserId: options.spotlightUserId ?? null,
    dossierNodeId: options.dossierNodeId ?? null,
    pending: null,
    notices: [],
    marginalia: options.marginalia ?? {},
    nudgedAt: options.nudgedAt ?? {},
  };
  useBlueprintStore.setState(state);
}

/** 两张工作项卡上下错开摆放：A 在原点，B 在右侧，方便算引脚坐标。 */
export function twoWorkNodes(): BlueprintNodeDTO[] {
  return [
    makeNode({ id: "work-a", kind: "work", title: "会话续期弱网", x: 0, y: 0 }),
    makeNode({ id: "work-b", kind: "work", title: "验收续期链路", x: 360, y: 0, ownerId: "member-zhou" }),
  ];
}
