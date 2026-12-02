/**
 * 有状态子代理协调（P1-A / 文档01 方向五）。
 *
 * 纯逻辑内存实现：全局 ActivationPool 控并发槽位，maxDepth 控整棵树的扇出深度，
 * 每个子代理持有持久身份与 Mailbox；休眠代理的消息只积压不强推。
 * wait/waitFor 走 Promise + 回调唤醒，状态变化时通知等待者，绝不轮询空转。
 * 无 DOM / Node API，也不依赖任何运行时包，浏览器与桌面宿主共用。
 */

/** 子代理生命周期状态：活 / 休眠 / 正常完成 / 被停止。 */
export type AgentStatus = "live" | "sleeping" | "done" | "stopped";

/** 全局并发槽位池：重复 acquire 同一 id 不额外占槽，满时立即失败不阻塞。 */
export interface ActivationPool {
  acquire(agentId: string): boolean;
  release(agentId: string): void;
  active(): number;
  clear(): void;
}

export interface ActivationPoolOptions {
  slots?: number;
}

export function createActivationPool(options: ActivationPoolOptions = {}): ActivationPool {
  const slots = Math.max(0, Math.floor(options.slots ?? 6));
  const holders = new Set<string>();

  return {
    acquire(agentId) {
      if (holders.has(agentId)) return true; // 幂等：同一代理重入不重复计数
      if (holders.size >= slots) return false;
      holders.add(agentId);
      return true;
    },
    release(agentId) {
      holders.delete(agentId); // 未知/重复 release 都是无害的空操作
    },
    active() {
      return holders.size;
    },
    clear() {
      holders.clear();
    },
  };
}

/** 子代理句柄记录；writable/forkFromParent 只做声明式记录，不截上下文。 */
export interface AgentRecord {
  id: string;
  parentId: string | null;
  depth: number;
  status: AgentStatus;
  agent: string;
  createdAt: string;
  writable?: boolean;
  forkFromParent?: boolean;
}

export interface SpawnOptions {
  id?: string;
  parentId?: string | null;
  agent: string;
  writable?: boolean;
  forkFromParent?: boolean;
}

export interface SpawnError {
  error: string;
}

export type SpawnResult = AgentRecord | SpawnError;

/** wait 的默认语义：等待集合内全部代理进入 done 或 stopped 任一终态。 */
export type WaitEvent = "terminal" | "done" | "stopped";

export interface CoordinationSnapshot {
  maxDepth: number;
  active: number;
  agents: AgentRecord[];
  mailboxes: Readonly<Record<string, readonly string[]>>;
}

export interface AgentCoordination {
  spawn(options: SpawnOptions): SpawnResult;
  send(to: string, text: string): boolean;
  mailboxOf(id: string): readonly string[];
  /** 取出并清空积压邮件；未消费时消息一直留在邮箱里。 */
  drainMailbox(id: string): string[];
  wait(ids: readonly string[], event?: WaitEvent): Promise<void>;
  waitFor(ids: readonly string[], statuses: readonly AgentStatus[]): Promise<void>;
  sleep(id: string): boolean;
  wake(id: string): boolean;
  stop(id: string): boolean;
  complete(id: string): boolean;
  snapshot(): CoordinationSnapshot;
}

export interface AgentCoordinationOptions {
  maxDepth?: number;
  pool?: ActivationPool;
  now?: () => string;
}

/** spawn 失败判别的类型守卫，便于调用方收窄 SpawnResult。 */
export function isSpawnError(result: SpawnResult): result is SpawnError {
  return typeof (result as SpawnError).error === "string";
}

export function createAgentCoordination(options: AgentCoordinationOptions = {}): AgentCoordination {
  const maxDepth = Math.max(0, Math.floor(options.maxDepth ?? 2));
  const pool = options.pool ?? createActivationPool();
  const now = options.now ?? (() => new Date().toISOString());
  const agents = new Map<string, AgentRecord>();
  const mailboxes = new Map<string, string[]>();
  /** 每个代理一张唤醒回调表：一次等待可挂多个等待者，命中后只通知对应代理。 */
  const waiters = new Map<string, Set<() => void>>();
  let seq = 0;

  const nextId = (): string => {
    let id: string;
    do {
      id = `agent-${++seq}`;
    } while (agents.has(id));
    return id;
  };

  const wakeWaiters = (id: string): void => {
    const callbacks = waiters.get(id);
    if (!callbacks) return;
    for (const callback of [...callbacks]) callback(); // 回调会自行退订，先复制再遍历
  };

  /** 状态迁移与槽位回收的唯一入口；非终态之间的切换不释放槽位。 */
  const settle = (id: string, status: AgentStatus): boolean => {
    const record = agents.get(id);
    if (!record) return false;
    if (record.status === status) return false;
    if (record.status === "done" || record.status === "stopped") return false;
    record.status = status;
    if (status === "done" || status === "stopped") pool.release(id);
    wakeWaiters(id);
    return true;
  };

  const waitFor = (ids: readonly string[], statuses: readonly AgentStatus[]): Promise<void> => {
    for (const id of ids) {
      if (!agents.has(id)) return Promise.reject(new Error(`未知子代理：${id}`));
    }
    const targets = new Set<AgentStatus>(statuses);
    const unique = [...new Set(ids)];
    const satisfied = (): boolean => unique.every((id) => targets.has(agents.get(id)!.status));
    if (!unique.length || satisfied()) return Promise.resolve();

    return new Promise<void>((resolve) => {
      const wake = (): void => {
        if (!satisfied()) return;
        for (const id of unique) {
          const callbacks = waiters.get(id);
          if (!callbacks) continue;
          callbacks.delete(wake);
          if (!callbacks.size) waiters.delete(id);
        }
        resolve();
      };
      for (const id of unique) {
        let callbacks = waiters.get(id);
        if (!callbacks) {
          callbacks = new Set();
          waiters.set(id, callbacks);
        }
        callbacks.add(wake);
      }
    });
  };

  return {
    spawn(input) {
      const id = input.id ?? nextId();
      if (agents.has(id)) return { error: `子代理 id 已存在：${id}` };

      let depth = 0;
      let parentId: string | null = null;
      if (input.parentId != null) {
        const parent = agents.get(input.parentId);
        if (!parent) return { error: `未知父代理：${input.parentId}` };
        if (parent.status === "done" || parent.status === "stopped") {
          return { error: `父代理已结束：${input.parentId}` };
        }
        depth = parent.depth + 1;
        parentId = parent.id;
      }
      // writable 子代理不豁免深度门禁；forkFromParent 仅记录布尔，不真的截上下文
      if (depth > maxDepth) return { error: `树深度超限：depth=${depth} > maxDepth=${maxDepth}` };
      if (!pool.acquire(id)) return { error: `槽位已满：active=${pool.active()}` };

      // 所有校验通过后才是唯一一次有副作用的写入：失败永不留记录、永不占槽
      const record: AgentRecord = {
        id,
        parentId,
        depth,
        status: "live",
        agent: input.agent,
        createdAt: now(),
        writable: input.writable === true,
        forkFromParent: input.forkFromParent === true,
      };
      agents.set(id, record);
      mailboxes.set(id, []);
      return { ...record };
    },

    send(to, text) {
      const record = agents.get(to);
      // 未知、已停止、已完成的代理都不再接收；休眠代理只积压，不自动唤醒
      if (!record || record.status === "stopped" || record.status === "done") return false;
      const box = mailboxes.get(to) ?? [];
      box.push(text);
      mailboxes.set(to, box);
      return true;
    },

    mailboxOf(id) {
      return [...(mailboxes.get(id) ?? [])];
    },

    drainMailbox(id) {
      const box = mailboxes.get(id) ?? [];
      mailboxes.set(id, []);
      return [...box];
    },

    wait(ids, event = "terminal") {
      const statuses: readonly AgentStatus[] =
        event === "terminal" ? ["done", "stopped"] : [event];
      return waitFor(ids, statuses);
    },

    waitFor,

    sleep(id) {
      return settle(id, "sleeping");
    },

    wake(id) {
      return settle(id, "live");
    },

    stop(id) {
      return settle(id, "stopped");
    },

    complete(id) {
      return settle(id, "done");
    },

    snapshot() {
      const mailboxesSnapshot: Record<string, readonly string[]> = {};
      for (const [id, box] of mailboxes) mailboxesSnapshot[id] = [...box];
      return {
        maxDepth,
        active: pool.active(),
        agents: [...agents.values()].map((record) => ({ ...record })),
        mailboxes: mailboxesSnapshot,
      };
    },
  };
}
