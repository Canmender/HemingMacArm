import { afterEach, beforeEach, describe, expect, it } from "vitest";
import request from "supertest";
import { createSqliteStore } from "./sqliteStore.js";
import { createApp } from "./app.js";
import { presence } from "./presence.js";
import { resetBroadcasts, subscribeBroadcasts, type ServerBroadcast } from "./events.js";
import { buildTeamSignal, emitTeamSignal } from "./teamSignals.js";
import type { WsServerEvent } from "@heming/shared";

type App = ReturnType<typeof createApp>;
type BroadcastEvent = Extract<WsServerEvent, { type: "team_signal" }>;

function auth(token: string) {
  return { Authorization: `Bearer ${token}` };
}

async function register(app: App, username: string) {
  const res = await request(app)
    .post("/api/auth/register")
    .send({ username, password: "secret123", displayName: username });
  expect(res.status).toBe(201);
  return res.body as { token: string; user: { id: string } };
}

describe("团队信号构造（文档02 §5.2）", () => {
  it("按 kind 分级；长文案按码点截到 60 字，dedupeKey 稳定", () => {
    const long = "很".repeat(100);
    const urgent = buildTeamSignal({
      kind: "task_nudged",
      teamId: "t1",
      teamName: long,
      task: { id: "k1", title: long, createdBy: "u1" },
      detail: long,
      occurredAt: "2026-11-24T00:00:00.000Z",
    });
    expect(urgent.tier).toBe("p0_interrupt");
    expect([...urgent.title]).toHaveLength(60);
    expect([...urgent.summary]).toHaveLength(60);
    expect([...urgent.teamName]).toHaveLength(60);
    expect(urgent.dedupeKey).toBe("team:task_nudged:t1:k1:2026-11-24T00:00:00.000Z");

    const quiet = buildTeamSignal({ kind: "task_commented", teamId: "t1", teamName: "小队" });
    expect(quiet.tier).toBe("p1_aggregate");
    expect(quiet.kind).toBe("task_commented");
  });

  it("只发给指定在线用户，去重并排除发起人；没有收件人时零广播", () => {
    const seen: ServerBroadcast[] = [];
    const unsubscribe = subscribeBroadcasts((broadcast) => seen.push(broadcast));
    const signal = buildTeamSignal({ kind: "blocker_cleared", teamId: "t1", teamName: "小队" });
    const store = createSqliteStore(":memory:");
    try {
      emitTeamSignal(store, "t1", signal, ["u1", "u2", "u1"], "u1");
      expect(seen).toHaveLength(1);
      expect("userIds" in seen[0]! && seen[0].userIds).toEqual(["u2"]);
      emitTeamSignal(store, "t1", signal, ["u1"], "u1");
      expect(seen).toHaveLength(1);
    } finally {
      unsubscribe();
      resetBroadcasts();
      store.close();
    }
  });
});

describe("批量拆解与定向推送（文档02 §5.1 / §5.2）", () => {
  let app: App;
  let broadcasts: ServerBroadcast[];
  let unsubscribe: () => void;

  beforeEach(() => {
    presence.reset();
    resetBroadcasts();
    broadcasts = [];
    unsubscribe = subscribeBroadcasts((broadcast) => broadcasts.push(broadcast));
    app = createApp(createSqliteStore(":memory:"), { allowRegister: true });
  });

  afterEach(() => {
    unsubscribe();
    resetBroadcasts();
    presence.reset();
  });

  async function seat(prefix: string) {
    const owner = await register(app, `${prefix}owner`);
    const mate = await register(app, `${prefix}mate`);
    const created = await request(app)
      .post("/api/teams")
      .set(auth(owner.token))
      .send({ name: `${prefix}团队` });
    expect(created.status).toBe(201);
    const teamId = created.body.team.id as string;
    const added = await request(app)
      .post(`/api/teams/${teamId}/members`)
      .set(auth(owner.token))
      .send({ username: `${prefix}mate` });
    expect(added.status).toBe(200);
    return { owner, mate, teamId };
  }

  const signals = () =>
    broadcasts
      .filter((b): b is { userIds: string[]; event: BroadcastEvent } =>
        "userIds" in b && b.event.type === "team_signal",
      )
      .map((b) => b.event.signal);

  it("一次请求建出带依赖的任务；tempId 在事务内化解，派活信号直达负责人", async () => {
    const { owner, mate, teamId } = await seat("batchok");
    const res = await request(app)
      .post(`/api/teams/${teamId}/tasks/batch`)
      .set(auth(owner.token))
      .send({
        items: [
          { tempId: "first", title: "定接口契约", assigneeId: mate.user.id },
          { tempId: "second", title: "联调", dependsOn: ["first"] },
        ],
      });
    expect(res.status).toBe(201);
    expect(res.body.tasks).toHaveLength(2);
    expect(res.body.tasks[1].blockedBy).toEqual([res.body.tasks[0].id]);
    expect(signals().map((s) => s.kind)).toEqual(["task_assigned"]);
    expect(signals()[0]!.taskId).toBe(res.body.tasks[0].id);
    const delivered = broadcasts.find((b) => "userIds" in b);
    expect(delivered && "userIds" in delivered && delivered.userIds).toEqual([mate.user.id]);
  });

  it("重复 tempId、未知依赖、成环依赖都是 400，且不写入任何任务", async () => {
    const { owner, teamId } = await seat("batchbad");
    const post = (items: unknown[]) =>
      request(app).post(`/api/teams/${teamId}/tasks/batch`).set(auth(owner.token)).send({ items });

    const dup = await post([
      { tempId: "x", title: "A" },
      { tempId: "x", title: "B" },
    ]);
    expect(dup.status).toBe(400);
    expect(String(dup.body.error)).toContain("tempId");

    const unknown = await post([{ tempId: "x", title: "A", dependsOn: ["nope"] }]);
    expect(unknown.status).toBe(400);
    expect(String(unknown.body.error)).toContain("dependsOn");

    const cycle = await post([
      { tempId: "a", title: "A", dependsOn: ["b"] },
      { tempId: "b", title: "B", dependsOn: ["a"] },
    ]);
    expect(cycle.status).toBe(400);
    expect(String(cycle.body.error)).toContain("成环");

    const list = await request(app).get(`/api/teams/${teamId}`).set(auth(owner.token));
    expect(list.body.tasks).toHaveLength(0);
    expect(signals()).toHaveLength(0);
  });

  it("标完成必须写交付结论，服务端与工具侧口径一致", async () => {
    const { owner, mate, teamId } = await seat("gate");
    const created = await request(app)
      .post(`/api/teams/${teamId}/tasks`)
      .set(auth(owner.token))
      .send({ title: "写完文档", assigneeId: mate.user.id });
    expect(created.status).toBe(201);
    const denied = await request(app)
      .patch(`/api/teams/${teamId}/tasks/${created.body.id}`)
      .set(auth(mate.token))
      .send({ status: "done" });
    expect(denied.status).toBe(400);
    expect(String(denied.body.error)).toContain("交付结论");

    const done = await request(app)
      .patch(`/api/teams/${teamId}/tasks/${created.body.id}`)
      .set(auth(mate.token))
      .send({ status: "done", result: "文档已发布" });
    expect(done.status).toBe(200);
    expect(done.body.result).toBe("文档已发布");
    expect(signals().map((s) => s.kind)).toContain("review_pending_digest");
  });
});
