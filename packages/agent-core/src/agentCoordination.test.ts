import { describe, it, expect } from "vitest";
import {
  createActivationPool,
  createAgentCoordination,
  isSpawnError,
  type AgentRecord,
  type SpawnResult,
} from "./agentCoordination.js";

const ok = (result: SpawnResult): AgentRecord => {
  if (isSpawnError(result)) throw new Error(result.error);
  return result;
};

const statusOf = (id: string, agents: readonly AgentRecord[]): AgentRecord["status"] | undefined =>
  agents.find((a) => a.id === id)?.status;

describe("方向五 有状态子代理协调", () => {
  it("ActivationPool：满槽拒绝、重复 acquire 不占槽、release/clear 回收", () => {
    const pool = createActivationPool({ slots: 2 });
    expect(pool.active()).toBe(0);
    expect(pool.acquire("a")).toBe(true);
    expect(pool.acquire("a")).toBe(true); // 同一 id 重入不额外占槽
    expect(pool.active()).toBe(1);
    expect(pool.acquire("b")).toBe(true);
    expect(pool.acquire("c")).toBe(false); // 非阻塞，立即失败
    expect(pool.active()).toBe(2);
    pool.release("b");
    pool.release("b"); // 重复/未知 release 幂等
    expect(pool.active()).toBe(1);
    expect(pool.acquire("c")).toBe(true);
    pool.clear();
    expect(pool.active()).toBe(0);
  });

  it("深度门禁：默认 maxDepth=2，曾孙拒绝且不留记录/不占槽", () => {
    const coord = createAgentCoordination({ now: () => "2026-01-01T00:00:00.000Z" });
    const root = ok(coord.spawn({ agent: "root" }));
    const child = ok(coord.spawn({ parentId: root.id, agent: "child" }));
    const grand = ok(coord.spawn({ parentId: child.id, agent: "grand", forkFromParent: true }));
    expect([root.depth, child.depth, grand.depth]).toEqual([0, 1, 2]);
    expect(grand.parentId).toBe(child.id);
    expect(grand.forkFromParent).toBe(true); // 只记录布尔，不真的截上下文
    const deep = coord.spawn({ parentId: grand.id, agent: "great" });
    expect(isSpawnError(deep)).toBe(true);
    if (isSpawnError(deep)) expect(deep.error).toContain("树深度超限");
    expect(coord.snapshot().agents).toHaveLength(3);
    expect(coord.snapshot().active).toBe(3); // 失败不产生记录、不占槽
  });

  it("writable 不豁免深度；未知/已结束父代理与重复 id 均拒绝", () => {
    const coord = createAgentCoordination({ maxDepth: 0 });
    const root = ok(coord.spawn({ agent: "root" }));
    const writableChild = coord.spawn({ parentId: root.id, agent: "writer", writable: true });
    expect(isSpawnError(writableChild)).toBe(true);
    expect(coord.spawn({ parentId: "ghost", agent: "child" })).toMatchObject({
      error: expect.stringContaining("未知父代理"),
    });
    expect(coord.complete(root.id)).toBe(true);
    expect(coord.spawn({ parentId: root.id, agent: "child" })).toMatchObject({
      error: expect.stringContaining("父代理已结束"),
    });
    expect(coord.spawn({ id: root.id, agent: "dup" })).toMatchObject({
      error: expect.stringContaining("已存在"),
    });
    expect(coord.snapshot().agents).toHaveLength(1);
    expect(coord.snapshot().active).toBe(0); // complete 归还了槽位
  });

  it("槽位上限与释放：满槽拒绝，stop/complete 归还后继续 spawn", () => {
    const pool = createActivationPool({ slots: 2 });
    const coord = createAgentCoordination({ pool });
    const root = ok(coord.spawn({ agent: "root" }));
    const child = ok(coord.spawn({ parentId: root.id, agent: "child" }));
    expect(coord.spawn({ parentId: root.id, agent: "overflow" })).toMatchObject({
      error: expect.stringContaining("槽位已满"),
    });
    expect(coord.snapshot().agents).toHaveLength(2);
    expect(coord.stop(child.id)).toBe(true);
    expect(coord.stop(child.id)).toBe(false); // 终态迁移幂等
    expect(pool.active()).toBe(1);
    const replacement = ok(coord.spawn({ parentId: root.id, agent: "replacement" }));
    expect(replacement.depth).toBe(1);
    expect(coord.complete(root.id)).toBe(true);
    expect(pool.active()).toBe(1);
    expect(coord.snapshot().agents).toHaveLength(3);
  });

  it("Mailbox：休眠投递保持积压，可 drain；未知/停止 id 拒收", () => {
    const coord = createAgentCoordination({ maxDepth: 3 });
    const root = ok(coord.spawn({ agent: "root" }));
    const child = ok(coord.spawn({ parentId: root.id, agent: "child" }));
    expect(coord.send(child.id, "第一问")).toBe(true);
    expect(coord.sleep(child.id)).toBe(true);
    expect(coord.sleep(child.id)).toBe(false);
    expect(statusOf(child.id, coord.snapshot().agents)).toBe("sleeping");
    expect(coord.snapshot().active).toBe(2); // 休眠不释放槽位
    expect(coord.send(child.id, "第二问")).toBe(true);
    expect(coord.send(child.id, "第三问")).toBe(true);
    expect(coord.mailboxOf(child.id)).toEqual(["第一问", "第二问", "第三问"]);
    expect(coord.drainMailbox(child.id)).toEqual(["第一问", "第二问", "第三问"]);
    expect(coord.mailboxOf(child.id)).toEqual([]);
    expect(coord.wake(child.id)).toBe(true);
    expect(statusOf(child.id, coord.snapshot().agents)).toBe("live");
    expect(coord.stop(child.id)).toBe(true);
    expect(coord.send(child.id, "不该收")).toBe(false);
    expect(coord.send("ghost", "不该收")).toBe(false);
    expect(coord.mailboxOf("ghost")).toEqual([]);
  });

  it("waitFor 被 complete 唤醒，无轮询", async () => {
    const coord = createAgentCoordination();
    const root = ok(coord.spawn({ agent: "root" }));
    const child = ok(coord.spawn({ parentId: root.id, agent: "child" }));
    let woke = false;
    const waiting = coord.waitFor([child.id], ["done"]).then(() => {
      woke = true;
    });
    await Promise.resolve();
    expect(woke).toBe(false);
    expect(coord.complete(child.id)).toBe(true);
    await waiting;
    expect(woke).toBe(true);
    expect(statusOf(child.id, coord.snapshot().agents)).toBe("done");
  });

  it("wait 默认终态被 stop 唤醒；同一代理的多个等待者一起醒", async () => {
    const coord = createAgentCoordination();
    const root = ok(coord.spawn({ agent: "root" }));
    const a = ok(coord.spawn({ parentId: root.id, agent: "a" }));
    const b = ok(coord.spawn({ parentId: root.id, agent: "b" }));
    let woke = 0;
    const w1 = coord.wait([a.id]).then(() => {
      woke += 1;
    });
    const w2 = coord.waitFor([a.id], ["done"]).then(() => {
      woke += 1;
    });
    await Promise.resolve();
    expect(woke).toBe(0);
    coord.complete(a.id);
    await Promise.all([w1, w2]); // 同一代理的两个等待者都被唤醒
    expect(woke).toBe(2);
    expect(coord.stop(b.id)).toBe(true);
    await expect(coord.wait([b.id])).resolves.toBeUndefined(); // 默认终态包含 stopped
    await expect(coord.wait([])).resolves.toBeUndefined(); // 空集合立即满足
  });

  it("集合等待必须全部终态才 resolve", async () => {
    const coord = createAgentCoordination();
    const root = ok(coord.spawn({ agent: "root" }));
    const a = ok(coord.spawn({ parentId: root.id, agent: "a" }));
    const b = ok(coord.spawn({ parentId: root.id, agent: "b" }));
    let woke = false;
    const waiting = coord.wait([a.id, b.id]).then(() => {
      woke = true;
    });
    await Promise.resolve();
    coord.complete(a.id);
    await Promise.resolve();
    expect(woke).toBe(false); // 只完成一个不算
    coord.stop(b.id);
    await waiting;
    expect(woke).toBe(true);
  });

  it("未知 id 全链路拒绝：wait 抛错、状态操作 false", async () => {
    const coord = createAgentCoordination();
    await expect(coord.waitFor(["ghost"], ["done"])).rejects.toThrow("未知子代理：ghost");
    await expect(coord.wait(["ghost"])).rejects.toThrow("未知子代理：ghost");
    expect(coord.stop("ghost")).toBe(false);
    expect(coord.complete("ghost")).toBe(false);
    expect(coord.sleep("ghost")).toBe(false);
    expect(coord.wake("ghost")).toBe(false);
    expect(coord.drainMailbox("ghost")).toEqual([]);
    expect(coord.snapshot().agents).toEqual([]);
  });

  it("快照返回副本，外部改动不影响内部状态", () => {
    const coord = createAgentCoordination({ now: () => "2026-02-02T00:00:00.000Z" });
    const root = ok(coord.spawn({ agent: "root" }));
    expect(root.createdAt).toBe("2026-02-02T00:00:00.000Z");
    const snap = coord.snapshot();
    snap.agents[0].status = "done";
    (snap.mailboxes[root.id] as string[]).push("篡改");
    expect(statusOf(root.id, coord.snapshot().agents)).toBe("live");
    expect(coord.mailboxOf(root.id)).toEqual([]);
  });
});
