/**
 * 个人私密看板的本地清单与快照键。
 *
 * 这一层只处理「有哪些个人看板、当前数据在哪」，不渲染 UI，也不直接依赖 React。
 * 看板快照继续沿用 `BlueprintNodeDTO / BlueprintWireDTO`，因此历史 local-desk
 * 数据可以原样迁入默认看板，不需要改 SQLite 或远端 DTO。
 *
 * 系统内置两个不可删除、不可重命名、不可修改元信息的特殊面板：
 * - `personal-daily-plan`（日计划）
 * - `personal-weekly-plan`（周计划）
 */

export type SystemPersonalBoardKind = "daily_plan" | "weekly_plan";

export interface PersonalBoardMeta {
  id: string;
  name: string;
  isDefault?: boolean;
  isSystemBuiltIn?: boolean;
  systemKind?: SystemPersonalBoardKind;
  createdAt: number;
  updatedAt: number;
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem?(key: string): void;
}

export const DEFAULT_PERSONAL_BOARD_ID = "personal-default";
export const DEFAULT_PERSONAL_BOARD_NAME = "个人看板（默认）";

export const DAILY_PLAN_BOARD_ID = "personal-daily-plan";
export const DAILY_PLAN_BOARD_NAME = "日计划";

export const WEEKLY_PLAN_BOARD_ID = "personal-weekly-plan";
export const WEEKLY_PLAN_BOARD_NAME = "周计划";

const SYSTEM_PLAN_BOARDS: readonly { id: string; name: string; kind: SystemPersonalBoardKind }[] = [];

const RETIRED_PLAN_BOARD_IDS = new Set([DAILY_PLAN_BOARD_ID, WEEKLY_PLAN_BOARD_ID]);
const SYSTEM_BOARD_IDS = new Set<string>();

const LEGACY_LOCAL_DESK_ID = "local-desk";
const BOARD_PREFIX = "personal-";

export function isSystemBuiltInBoard(boardId: string): boolean {
  return SYSTEM_BOARD_IDS.has(boardId);
}

export function canRenamePersonalBoard(boardId: string): boolean {
  return !isSystemBuiltInBoard(boardId);
}

export function canDeletePersonalBoard(boardId: string): boolean {
  return boardId !== DEFAULT_PERSONAL_BOARD_ID && !isSystemBuiltInBoard(boardId);
}

export function personalBoardsStorageKey(userId: string | null | undefined): string {
  return `heming.personal.boards.v1:${userId ?? "anonymous"}`;
}

export function personalBoardSnapshotStorageKey(
  userId: string | null | undefined,
  boardId: string,
): string {
  return `heming.personal.board.snapshot.v1:${userId ?? "anonymous"}:${boardId}`;
}

export function legacyPersonalBoardSnapshotKey(userId: string | null | undefined): string {
  return `heming.blueprint.v2:${LEGACY_LOCAL_DESK_ID}:${userId ?? "anonymous"}`;
}

function defaultBoard(now: number): PersonalBoardMeta {
  return {
    id: DEFAULT_PERSONAL_BOARD_ID,
    name: DEFAULT_PERSONAL_BOARD_NAME,
    isDefault: true,
    createdAt: now,
    updatedAt: now,
  };
}

function systemPlanBoard(spec: { id: string; name: string; kind: SystemPersonalBoardKind }, now: number): PersonalBoardMeta {
  return {
    id: spec.id,
    name: spec.name,
    isSystemBuiltIn: true,
    systemKind: spec.kind,
    createdAt: now,
    updatedAt: now,
  };
}

function ensureSystemSnapshots(storage: StorageLike, userId: string | null | undefined): void {
  for (const spec of SYSTEM_PLAN_BOARDS) {
    const key = personalBoardSnapshotStorageKey(userId, spec.id);
    if (!storage.getItem(key)) {
      storage.setItem(key, JSON.stringify({ nodes: [], wires: [] }));
    }
  }
}

function normalizeBoards(value: unknown, now: number): PersonalBoardMeta[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const boards: PersonalBoardMeta[] = [];
  for (const raw of value) {
    if (!raw || typeof raw !== "object") continue;
    const item = raw as Partial<PersonalBoardMeta>;
    if (typeof item.id !== "string" || !item.id.trim() || seen.has(item.id)) continue;
    if (RETIRED_PLAN_BOARD_IDS.has(item.id)) continue;
    seen.add(item.id);
    const sysSpec = SYSTEM_PLAN_BOARDS.find((s) => s.id === item.id);
    if (sysSpec) {
      boards.push({
        id: sysSpec.id,
        name: sysSpec.name,
        isSystemBuiltIn: true,
        systemKind: sysSpec.kind,
        createdAt: Number.isFinite(item.createdAt) ? Number(item.createdAt) : now,
        updatedAt: Number.isFinite(item.updatedAt) ? Number(item.updatedAt) : now,
      });
      continue;
    }
    boards.push({
      id: item.id,
      name: typeof item.name === "string" && item.name.trim() ? item.name.trim().slice(0, 40) : "未命名看板",
      ...(item.id === DEFAULT_PERSONAL_BOARD_ID || item.isDefault ? { isDefault: true } : {}),
      createdAt: Number.isFinite(item.createdAt) ? Number(item.createdAt) : now,
      updatedAt: Number.isFinite(item.updatedAt) ? Number(item.updatedAt) : now,
    });
  }
  if (!seen.has(DEFAULT_PERSONAL_BOARD_ID)) boards.unshift(defaultBoard(now));
  for (const spec of SYSTEM_PLAN_BOARDS) {
    if (!seen.has(spec.id)) {
      const insertAt = boards.findIndex((b) => !b.isDefault && !b.isSystemBuiltIn);
      const entry = systemPlanBoard(spec, now);
      if (insertAt === -1) boards.push(entry);
      else boards.splice(insertAt, 0, entry);
    }
  }
  return boards;
}

function writeBoards(storage: StorageLike, userId: string | null | undefined, boards: PersonalBoardMeta[]): void {
  storage.setItem(personalBoardsStorageKey(userId), JSON.stringify(boards));
}

/** 读取清单；损坏/为空时重建默认看板与内置双计划板，但不删除任何旧快照。 */
export function loadOrMigratePersonalBoards(
  storage: StorageLike,
  userId: string | null | undefined,
  now = Date.now(),
): PersonalBoardMeta[] {
  const raw = storage.getItem(personalBoardsStorageKey(userId));
  if (raw) {
    try {
      const boards = normalizeBoards(JSON.parse(raw), now);
      if (boards.length > 0) {
        writeBoards(storage, userId, boards);
        ensureSystemSnapshots(storage, userId);
        return boards;
      }
    } catch {
      /* 损坏清单按首次启动重建，旧快照仍保留。 */
    }
  }

  const boards = [
    defaultBoard(now),
    ...SYSTEM_PLAN_BOARDS.map((spec) => systemPlanBoard(spec, now)),
  ];
  writeBoards(storage, userId, boards);

  const targetKey = personalBoardSnapshotStorageKey(userId, DEFAULT_PERSONAL_BOARD_ID);
  const legacyKey = legacyPersonalBoardSnapshotKey(userId);
  const legacy = storage.getItem(legacyKey);
  if (legacy && !storage.getItem(targetKey)) storage.setItem(targetKey, legacy);
  ensureSystemSnapshots(storage, userId);
  return boards;
}

export function createPersonalBoard(
  storage: StorageLike,
  userId: string | null | undefined,
  name: string,
  now = Date.now(),
): PersonalBoardMeta {
  const boards = loadOrMigratePersonalBoards(storage, userId, now);
  const board: PersonalBoardMeta = {
    id: `${BOARD_PREFIX}${now.toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
    name: name.trim().slice(0, 40) || "未命名看板",
    createdAt: now,
    updatedAt: now,
  };
  writeBoards(storage, userId, [...boards, board]);
  const key = personalBoardSnapshotStorageKey(userId, board.id);
  if (!storage.getItem(key)) storage.setItem(key, JSON.stringify({ nodes: [], wires: [] }));
  return board;
}

export function renamePersonalBoard(
  storage: StorageLike,
  userId: string | null | undefined,
  boardId: string,
  name: string,
  now = Date.now(),
): PersonalBoardMeta | null {
  if (!canRenamePersonalBoard(boardId)) return null;
  const boards = loadOrMigratePersonalBoards(storage, userId, now);
  const nextName = name.trim().slice(0, 40);
  if (!nextName) return null;
  let updated: PersonalBoardMeta | null = null;
  const next = boards.map((board) => {
    if (board.id !== boardId) return board;
    updated = { ...board, name: nextName, updatedAt: now };
    return updated;
  });
  if (!updated) return null;
  writeBoards(storage, userId, next);
  return updated;
}

/** 默认看板与系统内置「日计划」「周计划」不可删除；删除其它看板只移除清单和快照键。 */
export function deletePersonalBoard(
  storage: StorageLike,
  userId: string | null | undefined,
  boardId: string,
  now = Date.now(),
): boolean {
  if (!canDeletePersonalBoard(boardId)) return false;
  const boards = loadOrMigratePersonalBoards(storage, userId, now);
  if (!boards.some((board) => board.id === boardId)) return false;
  writeBoards(storage, userId, boards.filter((board) => board.id !== boardId));
  storage.removeItem?.(personalBoardSnapshotStorageKey(userId, boardId));
  return true;
}

export function activePersonalBoard(boards: readonly PersonalBoardMeta[]): PersonalBoardMeta {
  return boards.find((board) => board.isDefault) ?? boards[0] ?? defaultBoard(Date.now());
}
