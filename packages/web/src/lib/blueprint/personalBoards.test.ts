import { describe, expect, it } from "vitest";
import {
  DAILY_PLAN_BOARD_ID,
  DAILY_PLAN_BOARD_NAME,
  DEFAULT_PERSONAL_BOARD_ID,
  DEFAULT_PERSONAL_BOARD_NAME,
  WEEKLY_PLAN_BOARD_ID,
  WEEKLY_PLAN_BOARD_NAME,
  canDeletePersonalBoard,
  canRenamePersonalBoard,
  createPersonalBoard,
  deletePersonalBoard,
  isSystemBuiltInBoard,
  legacyPersonalBoardSnapshotKey,
  loadOrMigratePersonalBoards,
  personalBoardSnapshotStorageKey,
  renamePersonalBoard,
  type StorageLike,
} from "./personalBoards.js";

function memoryStorage(seed: Record<string, string> = {}): StorageLike & { values: Map<string, string> } {
  const values = new Map(Object.entries(seed));
  return {
    values,
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => { values.set(key, value); },
    removeItem: (key) => { values.delete(key); },
  };
}

describe("personalBoards", () => {
  it("首次启动只创建默认看板，并把旧 local-desk 快照无损复制到新键", () => {
    const legacy = JSON.stringify({ nodes: [{ id: "n1" }], wires: [] });
    const storage = memoryStorage({ [legacyPersonalBoardSnapshotKey("u1")]: legacy });

    const boards = loadOrMigratePersonalBoards(storage, "u1", 1000);

    expect(boards).toEqual([
      expect.objectContaining({ id: DEFAULT_PERSONAL_BOARD_ID, name: DEFAULT_PERSONAL_BOARD_NAME, isDefault: true }),
    ]);
    expect(storage.getItem(personalBoardSnapshotStorageKey("u1", DEFAULT_PERSONAL_BOARD_ID))).toBe(legacy);
    expect(storage.getItem(legacyPersonalBoardSnapshotKey("u1"))).toBe(legacy);
  });

  it("清单损坏时回退默认看板，不覆盖已有快照", () => {
    const storage = memoryStorage({
      "heming.personal.boards.v1:u1": "{broken",
      [personalBoardSnapshotStorageKey("u1", DEFAULT_PERSONAL_BOARD_ID)]: "legacy-new",
    });
    const boards = loadOrMigratePersonalBoards(storage, "u1", 2000);
    expect(boards[0]?.id).toBe(DEFAULT_PERSONAL_BOARD_ID);
    expect(storage.getItem(personalBoardSnapshotStorageKey("u1", DEFAULT_PERSONAL_BOARD_ID))).toBe("legacy-new");
  });

  it("可创建、重命名、删除非默认看板，默认看板不可删", () => {
    const storage = memoryStorage();
    const board = createPersonalBoard(storage, "u1", "产品灵感", 3000);
    expect(board.id).toMatch(/^personal-/);
    expect(storage.getItem(personalBoardSnapshotStorageKey("u1", board.id))).toBe(JSON.stringify({ nodes: [], wires: [] }));

    const renamed = renamePersonalBoard(storage, "u1", board.id, "产品线索", 4000);
    expect(renamed).toMatchObject({ id: board.id, name: "产品线索" });
    expect(deletePersonalBoard(storage, "u1", DEFAULT_PERSONAL_BOARD_ID)).toBe(false);
    expect(deletePersonalBoard(storage, "u1", board.id)).toBe(true);
    expect(storage.getItem(personalBoardSnapshotStorageKey("u1", board.id))).toBeNull();
  });

  it("已废弃的日计划/周计划在加载迁移时会被自动过滤，不再生成系统内置看板", () => {
    const storage = memoryStorage({
      "heming.personal.boards.v1:u1": JSON.stringify([
        { id: DEFAULT_PERSONAL_BOARD_ID, name: DEFAULT_PERSONAL_BOARD_NAME, isDefault: true, createdAt: 1, updatedAt: 1 },
        { id: DAILY_PLAN_BOARD_ID, name: DAILY_PLAN_BOARD_NAME, isSystemBuiltIn: true, systemKind: "daily_plan", createdAt: 1, updatedAt: 1 },
        { id: WEEKLY_PLAN_BOARD_ID, name: WEEKLY_PLAN_BOARD_NAME, isSystemBuiltIn: true, systemKind: "weekly_plan", createdAt: 1, updatedAt: 1 },
        { id: "personal-custom", name: "自定义看板", createdAt: 2, updatedAt: 2 },
      ]),
    });
    const boards = loadOrMigratePersonalBoards(storage, "u1", 1000);
    expect(boards.map((b) => b.id)).toEqual([DEFAULT_PERSONAL_BOARD_ID, "personal-custom"]);
    expect(isSystemBuiltInBoard(DAILY_PLAN_BOARD_ID)).toBe(false);
    expect(isSystemBuiltInBoard(WEEKLY_PLAN_BOARD_ID)).toBe(false);
    expect(canDeletePersonalBoard(DEFAULT_PERSONAL_BOARD_ID)).toBe(false);
    expect(canRenamePersonalBoard(DEFAULT_PERSONAL_BOARD_ID)).toBe(true);
  });

  it("不同用户的看板清单与快照键互不串联", () => {
    const storage = memoryStorage();
    createPersonalBoard(storage, "u1", "甲", 5000);
    createPersonalBoard(storage, "u2", "乙", 5000);
    expect(loadOrMigratePersonalBoards(storage, "u1").map((board) => board.name)).toEqual([
      DEFAULT_PERSONAL_BOARD_NAME,
      "甲",
    ]);
    expect(loadOrMigratePersonalBoards(storage, "u2").map((board) => board.name)).toEqual([
      DEFAULT_PERSONAL_BOARD_NAME,
      "乙",
    ]);
  });
});