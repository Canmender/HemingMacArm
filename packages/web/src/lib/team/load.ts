/**
 * 成员的待办负载（d.264，文档02 §3.4 升级为加权视图）。
 *
 * 为什么需要：d.256 已经把「每个成员有几项未完成」放进了团队简报（给组长的智能体每轮看），
 * 但那只覆盖「整体进度」这一问；真正在派活的那一刻，模型手里只有 `team_get` 的快照，
 * 里面成员只有名字、用户名和角色——**看不到这个人手上已经压了多少活**。
 * 于是常见的结果是「逮着同一个人一直派」，另一个人闲着；等被派的人回一句「我手上还有四件」，已经晚了。
 *
 * 文档02 的三条升级口径（保持纯函数、不读时钟，`now` 由调用方传入）：
 * - `actionable`：被未完成前置任务挡住或显式 `blocked` 的活不算「压在手头可做」；
 * - `weightScore`：高优 3 / 普通 1 / 低优 0.5，逾期额外 +2（只累加重活，不把挂起的活算成压力）；
 * - `pendingReviewCount`：已完成但还没验收的活是组长自己的瓶颈，单独统计。
 *
 * 兼容性：新增字段是可选的，`open` / `overdue` 与旧文案保持不变，既有调用方无需改动。
 */

export interface MemberLoad {
  /** 名下未完成的任务数。 */
  open: number;
  /** 其中已经过了截止时间的条数。 */
  overdue: number;
  /** 真正可做（未被前置阻塞）的条数；缺省时等同 open。 */
  actionable?: number;
  /** 被前置任务挡住或显式 blocked 的条数。 */
  blocked?: number;
  /** 高优先级且可做的条数。 */
  highPriority?: number;
  /** 加权压力分：高 3 / 普通 1 / 低 0.5，逾期 +2。 */
  weightScore?: number;
  /** 已完成但未验收的条数（组长瓶颈）。 */
  pendingReviewCount?: number;
}

const EMPTY_LOAD: MemberLoad = { open: 0, overdue: 0 };

/** 只依赖任务的最小形状：id/负责人/状态/截止时间/优先级/前置/验收态。 */
export interface LoadTask {
  id?: string;
  assigneeId: string | null;
  status: string;
  dueAt?: string | null;
  priority?: string | null;
  blockedBy?: readonly string[] | null;
  /** 某些快照直接给出「卡在哪条任务」，与 blockedBy 等价。 */
  blockingTask?: string | null;
  /** 验收态；缺省视为 pending（老数据兼容）。 */
  reviewState?: string | null;
}

function isOverdue(task: LoadTask, now: number): boolean {
  if (typeof task.dueAt !== "string" || task.dueAt === "") return false;
  const at = Date.parse(task.dueAt);
  return Number.isFinite(at) && at < now;
}

/** 按负责人汇总负载；没有任务（也没有待验收积压）的人不出现在结果里。 */
export function memberLoads(
  tasks: readonly LoadTask[],
  now: number = Date.now(),
): Map<string, MemberLoad> {
  const doneIds = new Set(tasks.filter((t) => t.status === "done" && t.id).map((t) => t.id as string));
  const out = new Map<string, MemberLoad>();
  const slotFor = (userId: string): MemberLoad => {
    let load = out.get(userId);
    if (!load) {
      load = {
        open: 0,
        overdue: 0,
        actionable: 0,
        blocked: 0,
        highPriority: 0,
        weightScore: 0,
        pendingReviewCount: 0,
      };
      out.set(userId, load);
    }
    return load;
  };

  for (const task of tasks) {
    if (task.status === "done") {
      // 组长自己交上来的活没验收，也是压在手上的一类负荷。
      // 仅显式 pending 才建条目：老任务没有验收字段，不能把它们都算成组长积压。
      if (task.assigneeId && task.reviewState === "pending") {
        slotFor(task.assigneeId).pendingReviewCount = (slotFor(task.assigneeId).pendingReviewCount ?? 0) + 1;
      }
      continue;
    }
    if (task.assigneeId === null || task.assigneeId === undefined) continue;
    const load = slotFor(task.assigneeId);
    const overdue = isOverdue(task, now);
    load.open += 1;
    if (overdue) load.overdue += 1;

    const waitingOn = task.blockedBy?.filter((id) => id && !doneIds.has(id)) ?? [];
    const blocked =
      task.status === "blocked" || (task.blockingTask != null && task.blockingTask !== "") || waitingOn.length > 0;
    if (blocked) {
      load.blocked = (load.blocked ?? 0) + 1;
      continue;
    }

    load.actionable = (load.actionable ?? 0) + 1;
    const weight = task.priority === "high" ? 3 : task.priority === "low" ? 0.5 : 1;
    if (task.priority === "high") load.highPriority = (load.highPriority ?? 0) + 1;
    load.weightScore = (load.weightScore ?? 0) + weight + (overdue ? 2 : 0);
  }
  return out;
}

/** 取某人的负载（没有记录 = 0）。 */
export function loadOf(loads: Map<string, MemberLoad>, userId: string | null): MemberLoad {
  if (userId === null) return EMPTY_LOAD;
  return loads.get(userId) ?? EMPTY_LOAD;
}

/**
 * 一句话描述负载：`3 项可做（1 高优，1 项被前置挡住）` / `没有未完成的任务`。
 * 没有新增字段的老调用方仍得到原来的 `3 项未完成（1 项已逾期）`。
 */
export function describeLoad(load: MemberLoad): string {
  if (load.open <= 0) {
    const pending = load.pendingReviewCount ?? 0;
    return pending > 0 ? `${pending} 项待验收` : "没有未完成的任务";
  }
  const actionable = load.actionable ?? load.open;
  const blocked = load.blocked ?? 0;
  const high = load.highPriority ?? 0;
  let base = `${load.open} 项未完成`;
  if (actionable !== load.open || blocked > 0) {
    base += `（${actionable} 项可做${blocked > 0 ? `，${blocked} 项被前置挡住` : ""}）`;
  }
  if (high > 0) base += `（${high} 项高优）`;
  if (load.overdue > 0) base += `（${load.overdue} 项已逾期）`;
  const pending = load.pendingReviewCount ?? 0;
  if (pending > 0) base += `（${pending} 项待验收）`;
  return base;
}

/**
 * 派活之后给模型的一句附注：这个人手上现在有多少活。
 *
 * 为什么要说：派活是个不可逆的分配动作，模型往往只看「谁合适」不看「谁还有空」；
 * 把事实摆在结果里（而不是塞进另一轮提示词），它下一次派活时才知道要分散。
 * 超过 {@link BUSY_OPEN} 项时额外提醒一次——这时候不是「顺带一提」，而是该考虑换人。
 */
export const BUSY_OPEN = 5;

export function describeAssigneeLoad(name: string, load: MemberLoad): string {
  const text = describeLoad(load);
  if ((load.actionable ?? load.open) > BUSY_OPEN) {
    return `${name}手上${text}，已经比较满了：可以先把手上最急的那件收尾，或者考虑换一个人做。`;
  }
  return `${name}手上${text}。`;
}
