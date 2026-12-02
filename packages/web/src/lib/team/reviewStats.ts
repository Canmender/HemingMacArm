import type { TeamTask, TeamWorkspaceSnapshot } from "@heming/shared";

/** 只认「未完成的前置」；与 digest.ts 的 blockingTask 同口径，这里复制是为了避免循环依赖。 */
function firstBlocker(task: TeamTask, byId: Map<string, TeamTask>): TeamTask | null {
  for (const id of task.blockedBy ?? []) {
    const blocker = byId.get(id);
    if (blocker && blocker.status !== "done") return blocker;
  }
  return null;
}

/**
 * 复盘统计（文档02 §3.5）：方案达成率、返工率、阻塞根因链。
 *
 * 口径刻意和周报/摘要一致：只数真实存在的 plan/task，不臆造进度；
 * 阻塞链只顺着「未完成的前置」往下走，遇到环立即停（脏数据不该让周报崩）。
 */

export interface PlanProgress {
  planId: string;
  title: string;
  total: number;
  done: number;
  /** 0–100 的整数百分比。 */
  rate: number;
}

/** 方案达成率：分母是挂在该方案下的任务数，没有任务的方案不出现。 */
export function planProgress(snapshot: TeamWorkspaceSnapshot): PlanProgress[] {
  const counts = new Map<string, { total: number; done: number }>();
  for (const task of snapshot.tasks) {
    if (!task.planId) continue;
    const entry = counts.get(task.planId) ?? { total: 0, done: 0 };
    entry.total += 1;
    if (task.status === "done") entry.done += 1;
    counts.set(task.planId, entry);
  }
  return snapshot.plans
    .filter((plan) => counts.has(plan.id))
    .map((plan) => {
      const { total, done } = counts.get(plan.id)!;
      return { planId: plan.id, title: plan.title, total, done, rate: Math.round((done / total) * 100) };
    });
}

export interface ReworkStats {
  /** 被打回过的任务数 / 全部任务数；0–1。 */
  rate: number;
  reworkedCount: number;
  taskCount: number;
  /** 累计要求修改次数。 */
  totalReworks: number;
  top: Array<{ taskId: string; title: string; reworkCount: number }>;
}

/** 返工率 + 返工次数 Top：reworkCount 由服务端在「要求修改」时自增。 */
export function reworkStats(tasks: readonly TeamTask[]): ReworkStats {
  const reworked = tasks.filter((task) => (task.reworkCount ?? 0) > 0);
  const top = [...reworked]
    .sort((a, b) => (b.reworkCount ?? 0) - (a.reworkCount ?? 0) || a.title.localeCompare(b.title))
    .slice(0, 3)
    .map((task) => ({ taskId: task.id, title: task.title, reworkCount: task.reworkCount ?? 0 }));
  return {
    rate: tasks.length === 0 ? 0 : reworked.length / tasks.length,
    reworkedCount: reworked.length,
    taskCount: tasks.length,
    totalReworks: tasks.reduce((sum, task) => sum + (task.reworkCount ?? 0), 0),
    top,
  };
}

export interface BlockingChain {
  /** 链尾（最深处、真正卡住上游的那条任务）。 */
  rootId: string;
  rootTitle: string;
  /** 指向同一根因的未完成任务数。 */
  affectedCount: number;
  /** 一条示例链：受影响任务 → … → 根因。 */
  chainTitles: string[];
}

/**
 * 阻塞根因 Top 链：把每条被挡任务顺着前置走到根，按根因聚合后取最多的几条。
 */
export function blockingChains(tasks: readonly TeamTask[], max = 3): BlockingChain[] {
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const groups = new Map<string, { root: TeamTask; affected: number; sample: TeamTask[] }>();
  for (const task of tasks) {
    if (task.status === "done") continue;
    const chain: TeamTask[] = [task];
    const seen = new Set([task.id]);
    while (true) {
      const blocker = firstBlocker(chain[chain.length - 1]!, byId);
      if (!blocker || seen.has(blocker.id)) break;
      chain.push(blocker);
      seen.add(blocker.id);
    }
    if (chain.length < 2) continue;
    const root = chain[chain.length - 1]!;
    const group = groups.get(root.id) ?? { root, affected: 0, sample: chain };
    group.affected += 1;
    groups.set(root.id, group);
  }
  return [...groups.values()]
    .sort((a, b) => b.affected - a.affected || a.root.title.localeCompare(b.root.title))
    .slice(0, max)
    .map((group) => ({
      rootId: group.root.id,
      rootTitle: group.root.title,
      affectedCount: group.affected,
      chainTitles: group.sample.map((task) => task.title),
    }));
}
