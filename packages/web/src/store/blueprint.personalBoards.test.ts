import { beforeEach, describe, expect, it } from "vitest";
import { sampleBlueprint } from "../lib/blueprint/seed.test-fixtures.js";
import {
  createPersonalBoard,
  DEFAULT_PERSONAL_BOARD_ID,
  DEFAULT_PERSONAL_BOARD_NAME,
  loadOrMigratePersonalBoards,
  personalBoardSnapshotStorageKey,
} from "../lib/blueprint/personalBoards.js";
import { createLocalBlueprintBackend } from "../lib/v2Api.js";
import { useAuthStore } from "./auth.js";
import { __setBlueprintBackendForTests, useBlueprintStore } from "./blueprint.js";

const USER_ID = "user-personal-board-test";

function resetStore() {
  localStorage.clear();
  useAuthStore.setState({
    user: { id: USER_ID, username: "tester", displayName: "测试者", avatar: null } as never,
    token: "token",
    status: "authed",
    error: null,
    restoreError: null,
  });
  const seed = sampleBlueprint();
  const backend = createLocalBlueprintBackend({
    seed: { nodes: seed.nodes, wires: seed.wires, conflicts: [], memberLoads: [] },
  });
  __setBlueprintBackendForTests(backend, seed.nodes);
  useBlueprintStore.setState({
    phase: "ready",
    localOnly: true,
    teamId: DEFAULT_PERSONAL_BOARD_ID,
    teamName: DEFAULT_PERSONAL_BOARD_NAME,
    members: [],
    nodes: seed.nodes,
    wires: seed.wires,
    conflicts: [],
    memberLoads: [],
    personalBoards: loadOrMigratePersonalBoards(localStorage, USER_ID),
    activeBoardId: DEFAULT_PERSONAL_BOARD_ID,
    activeBoardScope: "personal",
    selectedNodeId: null,
    selectedNodeIds: [],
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
    dialogueExpanded: false,
    boardExpanded: false,
    dialogueOffset: { x: 0, y: 0 },
    boardOffset: { x: 0, y: 0 },
    modal: null,
    overlay: null,
  });
  return seed;
}

describe("blueprint personal boards", () => {
  beforeEach(() => {
    resetStore();
  });

  it("复制卡片到另一个个人看板时保留源卡", async () => {
    const seed = resetStore();
    const source = seed.nodes[0]!;
    useBlueprintStore.setState({
      nodes: useBlueprintStore.getState().nodes.map((node) => node.id === source.id
        ? { ...node, meta: { ...node.meta, frameId: "should-not-travel" } }
        : node),
    });
    const target = createPersonalBoard(localStorage, USER_ID, "产品灵感", 1_000);
    useBlueprintStore.setState({ personalBoards: loadOrMigratePersonalBoards(localStorage, USER_ID, 1_000) });

    const result = await useBlueprintStore.getState().transferNodeToBoard(source.id, {
      scope: "personal",
      id: target.id,
      name: target.name,
    });

    expect(result.ok).toBe(true);
    expect(useBlueprintStore.getState().nodes.some((node) => node.id === source.id)).toBe(true);
    const targetBackend = createLocalBlueprintBackend({
      persistKey: personalBoardSnapshotStorageKey(USER_ID, target.id),
    });
    const snapshot = await targetBackend.load(target.id);
    expect(snapshot.nodes).toHaveLength(1);
    expect(snapshot.nodes[0]).toMatchObject({ title: source.title, summary: source.summary });
    expect(snapshot.nodes[0]?.meta?.frameId).toBeUndefined();
    expect(snapshot.nodes[0]?.id).not.toBe(source.id);
  });

  it("移动卡片到另一个个人看板时先写入目标再删源卡", async () => {
    const seed = resetStore();
    const source = seed.nodes[0]!;
    const target = createPersonalBoard(localStorage, USER_ID, "本周计划", 2_000);
    useBlueprintStore.setState({ personalBoards: loadOrMigratePersonalBoards(localStorage, USER_ID, 2_000) });

    const result = await useBlueprintStore.getState().transferNodeToBoard(source.id, {
      scope: "personal",
      id: target.id,
      name: target.name,
    }, "move");

    expect(result.ok).toBe(true);
    expect(useBlueprintStore.getState().nodes.some((node) => node.id === source.id)).toBe(false);
    const targetBackend = createLocalBlueprintBackend({
      persistKey: personalBoardSnapshotStorageKey(USER_ID, target.id),
    });
    const snapshot = await targetBackend.load(target.id);
    expect(snapshot.nodes.map((node) => node.title)).toContain(source.title);
  });
});