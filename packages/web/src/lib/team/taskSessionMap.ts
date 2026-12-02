/**
 * 任务 ↔ 会话的本机绑定（文档02 §3.2 P1，键 `heming.teamTaskSessions.v1`）。
 *
 * 背景：从「我的任务」点「让和鸣接着做」时，如果每次都新开会话，做一半换设备/换窗口
 * 就丢了上下文；但如果强制复用旧会话，用户又可能想干净地重开一次。这里只解决
 * **本机记账**：哪个任务当前挂在哪个会话上。聊天正文一条都不写、不上传。
 *
 * 口径（取舍写在这里，测试据此锁定）：
 * - **一个 taskId 至多一个 conversationId**：再绑定一次就替换旧值（任务只有一个当前会话）；
 * - **一个 conversationId 可以对应多个 taskId**：同一会话里可以先后做几条任务，反向查询
 *   返回数组；不强行一对一，免得开新会话做第二条任务时把前一条的绑定挤掉；
 * - 只存 id + 可选 teamId + 时间，**不存索引副本**：反向查表扫描 values，避免两份状态打架；
 * - 损坏 JSON / 老数据（直接用字符串当值、或 `[{taskId, conversationId}]` 数组）逐条兼容，
 *   坏条目丢弃但不牵连好条目；
 * - 所有 localStorage 访问都 try/catch；SSR / 隐私模式下降级为本次进程的内存表，绝不抛错。
 */

export const TASK_SESSION_KEY = "heming.teamTaskSessions.v1";

/** 只记 id 与时间戳，最多 200 条；超了按最近绑定淘汰，别把 5MB 配额当草稿纸。 */
export const MAX_TASK_SESSIONS = 200;

export interface TaskSessionBinding {
  taskId: string;
  conversationId: string;
  /** 可选：团队 id 只是给人看/排障，不参与绑定唯一性（taskId 本身全局唯一）。 */
  teamId?: string;
  /** 毫秒时间戳；老数据缺这个字段时为 0。 */
  boundAt: number;
}

export interface TaskSessionStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/** 纯内存实现：SSR / 隐私模式下 localStorage 不可用时的兜底，只在本次进程有效。 */
export function createMemoryTaskSessionStorage(): TaskSessionStorageLike {
  const map = new Map<string, string>();
  return {
    getItem: (key) => (map.has(key) ? (map.get(key) as string) : null),
    setItem: (key, value) => {
      map.set(key, value);
    },
    removeItem: (key) => {
      map.delete(key);
    },
  };
}

/** 测试注入点：传 null 恢复默认（优先 localStorage，拿不到再用内存兜底）。 */
export function setTaskSessionStorage(next: TaskSessionStorageLike | null): void {
  injected = next;
}

let injected: TaskSessionStorageLike | null = null;
let memory: TaskSessionStorageLike | null = null;

function storage(): TaskSessionStorageLike | null {
  if (injected) return injected;
  try {
    if (typeof globalThis.localStorage !== "undefined" && globalThis.localStorage) {
      return globalThis.localStorage;
    }
  } catch {
    /* 隐私模式下访问属性本身就可能抛 SecurityError */
  }
  return (memory ??= createMemoryTaskSessionStorage());
}

function isId(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

/** 老数据可能把团队前缀写进 key（`t1:k1`），取最后一段当 taskId。 */
function taskIdFromKey(key: string): string {
  const at = key.lastIndexOf(":");
  const id = at >= 0 ? key.slice(at + 1) : key;
  return id.trim();
}

function normalizeBinding(value: unknown, key: string): TaskSessionBinding | null {
  // 老数据 1：`{ "k1": "c1" }`（值直接是会话 id）
  if (isId(value)) {
    const taskId = taskIdFromKey(key);
    return taskId ? { taskId, conversationId: value.trim(), boundAt: 0 } : null;
  }
  if (!value || typeof value !== "object") return null;
  const obj = value as Record<string, unknown>;
  // 老数据 2：`sessionId` 是 conversationId 的旧字段名
  const conversationId = isId(obj.conversationId)
    ? obj.conversationId.trim()
    : isId(obj.sessionId)
      ? obj.sessionId.trim()
      : "";
  if (!conversationId) return null;
  const taskId = isId(obj.taskId) ? obj.taskId.trim() : taskIdFromKey(key);
  if (!taskId) return null;
  const boundAt =
    typeof obj.boundAt === "number" && Number.isFinite(obj.boundAt) && obj.boundAt > 0
      ? obj.boundAt
      : 0;
  const teamId = isId(obj.teamId) ? obj.teamId.trim() : undefined;
  return { taskId, conversationId, boundAt, ...(teamId ? { teamId } : {}) };
}

/**
 * 纯函数：把落盘文本解析成绑定列表（不读存储、不抛）。
 * 同一 taskId 出现多条时以最后一条为准；坏条目单独丢弃。
 */
export function parseTaskSessionMap(raw: string | null | undefined): TaskSessionBinding[] {
  if (!raw) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  const entries: [string, unknown][] = [];
  if (Array.isArray(parsed)) {
    // 老数据 3：数组形式，key 用下标占位，taskId 从条目里读
    parsed.forEach((value, index) => entries.push([String(index), value]));
  } else if (parsed && typeof parsed === "object") {
    entries.push(...Object.entries(parsed as Record<string, unknown>));
  } else {
    return [];
  }
  const byTask = new Map<string, TaskSessionBinding>();
  for (const [key, value] of entries) {
    const binding = normalizeBinding(value, key);
    if (binding) byTask.set(binding.taskId, binding);
  }
  return [...byTask.values()];
}

/**
 * 纯函数：序列化。落盘形状是 `Record<taskId, { conversationId, teamId?, boundAt }>`，
 * 没有第二份反向索引——反向查询扫 values 即可，不会出现两份账不一致。
 */
export function serializeTaskSessionMap(bindings: readonly TaskSessionBinding[]): string {
  const out: Record<string, Record<string, unknown>> = {};
  for (const binding of bindings) {
    if (!binding || !isId(binding.taskId) || !isId(binding.conversationId)) continue;
    out[binding.taskId] = {
      conversationId: binding.conversationId,
      ...(isId(binding.teamId) ? { teamId: binding.teamId.trim() } : {}),
      boundAt:
        typeof binding.boundAt === "number" && Number.isFinite(binding.boundAt)
          ? binding.boundAt
          : 0,
    };
  }
  return JSON.stringify(out);
}

function readBindings(): TaskSessionBinding[] {
  const bag = storage();
  if (!bag) return [];
  try {
    return parseTaskSessionMap(bag.getItem(TASK_SESSION_KEY));
  } catch {
    return [];
  }
}

function writeBindings(bindings: readonly TaskSessionBinding[]): void {
  const bag = storage();
  if (!bag) return;
  try {
    // 按绑定时刻倒序保留最近若干条；boundAt 相同的保持原顺序（Array.sort 稳定）。
    const kept = [...bindings]
      .filter((b) => isId(b.taskId) && isId(b.conversationId))
      .sort((a, b) => b.boundAt - a.boundAt)
      .slice(0, MAX_TASK_SESSIONS);
    bag.setItem(TASK_SESSION_KEY, serializeTaskSessionMap(kept));
  } catch {
    /* 配额满 / 隐私模式写不进去：本次调用静默失败，主流程不受影响 */
  }
}

/**
 * 绑定（或改绑）一条任务。同一个 taskId 只会保留最后一次绑定；
 * 同一个 conversationId 可以挂多条任务，不做一对一限制。
 */
export function bindTaskSession(
  taskId: string,
  conversationId: string,
  options?: { teamId?: string; now?: number },
): void {
  if (!isId(taskId) || !isId(conversationId)) return;
  const next = readBindings().filter((b) => b.taskId !== taskId.trim());
  const now = options?.now;
  next.push({
    taskId: taskId.trim(),
    conversationId: conversationId.trim(),
    ...(isId(options?.teamId) ? { teamId: options!.teamId!.trim() } : {}),
    boundAt: typeof now === "number" && Number.isFinite(now) ? now : Date.now(),
  });
  writeBindings(next);
}

/** 完整绑定记录；没有就是 null（返回拷贝，调用方改不脏内部）。 */
export function getTaskSessionBinding(taskId: string): TaskSessionBinding | null {
  if (!isId(taskId)) return null;
  const binding = readBindings().find((b) => b.taskId === taskId.trim());
  return binding ? { ...binding } : null;
}

/** 任务当前绑定的会话 id；没有就是 null。 */
export function getTaskSession(taskId: string): string | null {
  return getTaskSessionBinding(taskId)?.conversationId ?? null;
}

/** 反向查询：这个会话目前接着哪几条任务（按最近绑定倒序）。 */
export function getTasksForSession(conversationId: string): TaskSessionBinding[] {
  if (!isId(conversationId)) return [];
  return readBindings()
    .filter((b) => b.conversationId === conversationId.trim())
    .sort((a, b) => b.boundAt - a.boundAt)
    .map((b) => ({ ...b }));
}

/** 列出全部绑定（按最近绑定倒序，拷贝）。 */
export function listTaskSessions(): TaskSessionBinding[] {
  return readBindings()
    .sort((a, b) => b.boundAt - a.boundAt)
    .map((b) => ({ ...b }));
}

/** 解绑一条任务；不存在的 taskId 是无操作（不写盘）。 */
export function unbindTaskSession(taskId: string): void {
  if (!isId(taskId)) return;
  const current = readBindings();
  const next = current.filter((b) => b.taskId !== taskId.trim());
  if (next.length === current.length) return;
  writeBindings(next);
}

/** 会话被删除/作废时，解绑它名下的全部任务。 */
export function unbindSessionsForConversation(conversationId: string): void {
  if (!isId(conversationId)) return;
  const current = readBindings();
  const next = current.filter((b) => b.conversationId !== conversationId.trim());
  if (next.length === current.length) return;
  writeBindings(next);
}

/** 清空全部绑定（换账号/清理本机数据时调用）。 */
export function clearTaskSessionMap(): void {
  const bag = storage();
  try {
    bag?.removeItem(TASK_SESSION_KEY);
  } catch {
    /* 删不掉也不影响主流程：读侧对损坏/残留数据本来就容错 */
  }
}

/** 测试与切账号用：清掉内存兜底并删本机键，下次读取重新装载。 */
export function resetTaskSessionMap(): void {
  memory = createMemoryTaskSessionStorage();
  clearTaskSessionMap();
}
