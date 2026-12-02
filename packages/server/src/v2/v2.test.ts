import { describe, expect, it } from "vitest";
import request from "supertest";
import {
  CreateNodeBodySchema, PIN_SLOTS, RadarHeartbeatBodySchema,
} from "@heming/shared";
import { createApp } from "../app.js";
import { createSqliteStore } from "../sqliteStore.js";
import { createV2Store } from "./store.js";
import { resetBroadcasts, subscribeBroadcasts } from "../events.js";
import {
  detectRadarConflicts, findNewlyUnblocked, memberLoads, nudgeAllowed,
  nextConventionStatus, overloadWarning, pinCompatible, wouldCreateCycle,
} from "./coordination.js";

const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

async function setup() {
  const app = createApp(createSqliteStore(":memory:"), { allowRegister: true });
  const make = async (username: string) => {
    const res = await request(app).post("/api/auth/register").send({
      username, password: "secret123", displayName: username.toUpperCase(),
    });
    expect(res.status).toBe(201);
    return { token: res.body.token as string, userId: res.body.user.id as string };
  };
  const owner = await make("owner");
  const member = await make("member");
  const teamRes = await request(app).post("/api/teams").set(auth(owner.token)).send({ name: "核心研发组" });
  expect(teamRes.status).toBe(201);
  const teamId = teamRes.body.id as string ?? (teamRes.body.team?.id as string);
  const add = await request(app).post(`/api/teams/${teamId}/members`).set(auth(owner.token)).send({ username: "member" });
  expect(add.status).toBe(200);
  return { app, teamId, owner, member };
}

async function node(app: ReturnType<typeof createApp>, teamId: string, token: string, title: string, ownerId?: string) {
  const res = await request(app).post(`/api/teams/${teamId}/blueprint/nodes`).set(auth(token))
    .send({ kind: "work", title, summary: "验证契约", x: 10, y: 20, ownerId });
  expect(res.status).toBe(201);
  return res.body.node as { id: string; code: string; status?: string };
}

describe("2.0 共享协议", () => {
  it("strict schema 拒绝脑补字段", () => {
    expect(CreateNodeBodySchema.safeParse({ kind: "work", title: "x", x: 0, y: 0, bogus: 1 }).success).toBe(false);
    expect(CreateNodeBodySchema.safeParse({ kind: "work", title: "x", x: 0, y: 0 }).success).toBe(true);
  });

  it("雷达拒绝绝对路径与越界", () => {
    const base = { repoFingerprint: "sha256:a", branch: "main", clientKind: "desktop", intentSummary: "改文件", touchedFiles: [{ path: "src/a.ts", mode: "editing" }] };
    expect(RadarHeartbeatBodySchema.safeParse(base).success).toBe(true);
    expect(RadarHeartbeatBodySchema.safeParse({ ...base, touchedFiles: [{ path: "../secret", mode: "editing" }] }).success).toBe(false);
    expect(RadarHeartbeatBodySchema.safeParse({ ...base, touchedFiles: [{ path: "C:/secret", mode: "editing" }] }).success).toBe(false);
  });
});

describe("2.0 协调内核", () => {
  const nodes = [
    { id: "a", kind: "work" as const, ownerId: "u1", status: "accepted" as const },
    { id: "b", kind: "work" as const, ownerId: "u2", status: "blocked" as const },
  ] as never;
  it("环检测与落印解锁", () => {
    const wires = [
      { id: "w1", fromNode: "a", toNode: "b", fromPin: "flow_out", toPin: "flow_in", type: "flow" as const },
      { id: "w2", fromNode: "b", toNode: "a", fromPin: "flow_out", toPin: "flow_in", type: "flow" as const },
    ];
    expect(wouldCreateCycle(wires, "a", "b")).toBe(true);
    expect(wouldCreateCycle([wires[0]], "a", "b")).toBe(false);
    expect(findNewlyUnblocked(nodes, [wires[0]], "a")).toEqual(["b"]);
  });

  it("引脚强类型", () => {
    expect(pinCompatible(nodes, "a", "flow_out", "b", "flow_in", PIN_SLOTS)).toBe(true);
    expect(pinCompatible(nodes, "a", "flow_out", "b", "repo_in", PIN_SLOTS)).toBe(false);
  });

  it("过载告警与催办冷却", () => {
    const loads = memberLoads(nodes, [{ userId: "u1", displayName: "甲", role: "owner" }, { userId: "u2", displayName: "乙", role: "member" }]);
    expect(loads[0].activeCount).toBe(0);
    expect(overloadWarning(loads)).toBeUndefined();
    expect(nudgeAllowed(null, 1000)).toBe(true);
    expect(nudgeAllowed(1000, 1000 + 29 * 60_000)).toBe(false);
    expect(nudgeAllowed(1000, 1000 + 30 * 60_000)).toBe(true);
  });

  it("同仓同路径撞车与约定四态", () => {
    const base = { teamId: "t", repoFingerprint: "sha256:x", branch: "main", displayName: "甲", intentSummary: "改", files: [{ path: "src/a.ts", mode: "editing" as const }], createdAt: new Date().toISOString() };
    const leases = [
      { ...base, leaseId: "l1", userId: "u1", clientKind: "desktop" as const, expiresAt: new Date(Date.now() + 60000).toISOString() },
      { ...base, leaseId: "l2", userId: "u2", clientKind: "cli" as const, expiresAt: new Date(Date.now() + 60000).toISOString() },
    ];
    const conflicts = detectRadarConflicts(leases);
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0].actors.map((a) => a.userId)).toEqual(["u1", "u2"]);
    expect(nextConventionStatus("proposed", "vouch", [], "u1", false)).toBe("proposed");
    expect(nextConventionStatus("proposed", "vouch", ["u1"], "u2", false)).toBe("vouched");
    expect(nextConventionStatus("vouched", "activate", ["u1", "u2"], "u2", false)).toBe("active");
  });
});

describe("2.0 HTTP 契约", () => {
  it("好友：申请 → 幂等 → 审批 → 列表", async () => {
    const { app, owner, member } = await setup();
    const sent = await request(app).post("/api/friends/requests").set(auth(owner.token))
      .send({ toUserId: member.userId, note: "一起做重构" });
    expect(sent.status).toBe(201);
    expect(sent.body.request.fromDisplayName).toBe("OWNER");
    const again = await request(app).post("/api/friends/requests").set(auth(owner.token)).send({ toUserId: member.userId });
    expect(again.status).toBe(200);
    const incoming = await request(app).get("/api/friends/requests").set(auth(member.token));
    expect(incoming.body.incoming).toHaveLength(1);
    const reviewed = await request(app).post(`/api/friends/requests/${sent.body.request.id}/review`)
      .set(auth(member.token)).send({ decision: "accept" });
    expect(reviewed.status).toBe(200);
    const list = await request(app).get("/api/friends").set(auth(owner.token));
    expect(list.body.friends).toHaveLength(1);
    expect(list.body.friends[0].userId).toBe(member.userId);
  });

  it("好友搜索排除自己并返回关系态", async () => {
    const { app, owner, member } = await setup();
    const self = await request(app).get(`/api/friends/search?q=owner`).set(auth(owner.token));
    expect(self.status).toBe(200);
    expect(self.body.users.some((user: { id: string }) => user.id === owner.userId)).toBe(false);

    const none = await request(app).get(`/api/friends/search?q=member`).set(auth(owner.token));
    expect(none.body.users[0]).toMatchObject({ id: member.userId, relation: "none", online: false });

    await request(app).post("/api/friends/requests").set(auth(owner.token)).send({ toUserId: member.userId });
    const pending = await request(app).get(`/api/friends/search?q=member`).set(auth(owner.token));
    expect(pending.body.users[0].relation).toBe("outgoing_pending");
  });

  it("好友申请与通过都会定向广播 friend_signal", async () => {
    const { app, owner, member } = await setup();
    const broadcasts: Array<{ userIds: string[]; event: { type?: string; kind?: string; fromDisplayName?: string } }> = [];
    const unsubscribe = subscribeBroadcasts((broadcast) => {
      if ("userIds" in broadcast) broadcasts.push(broadcast as never);
    });
    try {
      const sent = await request(app).post("/api/friends/requests").set(auth(owner.token))
        .send({ toUserId: member.userId });
      expect(sent.status).toBe(201);
      expect(broadcasts).toEqual(expect.arrayContaining([
        expect.objectContaining({
          userIds: [member.userId],
          event: expect.objectContaining({ type: "friend_signal", kind: "request", fromDisplayName: "OWNER" }),
        }),
      ]));

      const reviewed = await request(app).post(`/api/friends/requests/${sent.body.request.id}/review`)
        .set(auth(member.token)).send({ decision: "accept" });
      expect(reviewed.status).toBe(200);
      expect(broadcasts).toEqual(expect.arrayContaining([
        expect.objectContaining({
          userIds: [owner.userId],
          event: expect.objectContaining({ type: "friend_signal", kind: "accepted", fromDisplayName: "MEMBER" }),
        }),
      ]));
    } finally {
      unsubscribe();
      resetBroadcasts();
    }
  });

  it("邀请好友入队会真正落库并广播", async () => {
    const { app, teamId, owner } = await setup();
    const registered = await request(app).post("/api/auth/register").send({
      username: "friend", password: "secret123", displayName: "好友",
    });
    expect(registered.status).toBe(201);
    const friend = { token: registered.body.token as string, userId: registered.body.user.id as string };
    await request(app).post("/api/friends/requests").set(auth(owner.token)).send({ toUserId: friend.userId });
    const requests = await request(app).get("/api/friends/requests").set(auth(friend.token));
    const requestId = requests.body.incoming[0].id as string;
    await request(app).post(`/api/friends/requests/${requestId}/review`).set(auth(friend.token)).send({ decision: "accept" });

    const invited = await request(app).post(`/api/teams/${teamId}/members/invite-friend`)
      .set(auth(owner.token)).send({ friendUserId: friend.userId });
    expect(invited.status).toBe(200);
    expect(invited.body.member.userId).toBe(friend.userId);

    const snapshot = await request(app).get(`/api/teams/${teamId}`).set(auth(owner.token));
    expect(snapshot.status).toBe(200);
    expect(snapshot.body.members.some((member: { user: { id: string } }) => member.user.id === friend.userId)).toBe(true);

    const again = await request(app).post(`/api/teams/${teamId}/members/invite-friend`)
      .set(auth(owner.token)).send({ friendUserId: friend.userId });
    expect(again.status).toBe(409);
    expect(again.body.error).toBe("already_member");
  });
  it("蓝图：节点 / 强类型连线 / 环拒绝 / 落印解锁", async () => {
    const { app, teamId, owner, member } = await setup();
    const a = await node(app, teamId, owner.token, "支付幂等", owner.userId);
    const b = await node(app, teamId, member.token, "落印验收", member.userId);
    expect(a.code).toBe("#W-01");
    expect(b.code).toBe("#W-02");
    const bad = await request(app).post(`/api/teams/${teamId}/blueprint/wires`).set(auth(owner.token))
      .send({ fromNode: a.id, fromPin: "flow_out", toNode: b.id, toPin: "repo_in", type: "repo" });
    expect(bad.status).toBe(422);
    expect(bad.body.error).toBe("pin_type_mismatch");
    const wire = await request(app).post(`/api/teams/${teamId}/blueprint/wires`).set(auth(owner.token))
      .send({ fromNode: a.id, fromPin: "flow_out", toNode: b.id, toPin: "flow_in", type: "flow" });
    expect(wire.status).toBe(201);
    const patched = await request(app).patch(`/api/teams/${teamId}/blueprint/wires/${wire.body.wire.id}`)
      .set(auth(owner.token)).send({ meta: { wireLabel: "验收前置" } });
    expect(patched.status).toBe(200);
    expect(patched.body.wire.meta.wireLabel).toBe("验收前置");
    const blueprint = await request(app).get(`/api/teams/${teamId}/blueprint`).set(auth(owner.token));
    expect(blueprint.body.wires.find((item: { id: string }) => item.id === wire.body.wire.id).meta.wireLabel).toBe("验收前置");
    const cycle = await request(app).post(`/api/teams/${teamId}/blueprint/wires`).set(auth(member.token))
      .send({ fromNode: b.id, fromPin: "flow_out", toNode: a.id, toPin: "flow_in", type: "flow" });
    expect(cycle.status).toBe(409);
    expect(cycle.body.error).toBe("dependency_cycle");
    const blocked = await request(app).patch(`/api/teams/${teamId}/blueprint/nodes/${b.id}`).set(auth(owner.token)).send({ status: "blocked" });
    expect(blocked.status).toBe(200);
    const review = await request(app).post(`/api/teams/${teamId}/work-items/${a.id}/review`)
      .set(auth(owner.token)).send({ decision: "accept" });
    expect(review.status).toBe(200);
    expect(review.body.unlockedNodeIds).toEqual([b.id]);
  });

  it("团队画板待办卡只有组长或管理者能创建", async () => {
    const { app, teamId, owner, member } = await setup();
    const body = {
      kind: "work",
      title: "团队待办",
      summary: "只能由管理者创建",
      x: 10,
      y: 20,
      meta: { cardType: "todo" },
    };
    const denied = await request(app)
      .post(`/api/teams/${teamId}/blueprint/nodes`)
      .set(auth(member.token))
      .send(body);
    expect(denied.status).toBe(403);
    expect(denied.body.error).toContain("管理者");

    const promoted = await request(app)
      .patch(`/api/teams/${teamId}/members/${member.userId}/role`)
      .set(auth(owner.token))
      .send({ role: "manager" });
    expect(promoted.status).toBe(200);

    const allowed = await request(app)
      .post(`/api/teams/${teamId}/blueprint/nodes`)
      .set(auth(member.token))
      .send(body);
    expect(allowed.status).toBe(201);
    expect(allowed.body.node.meta.cardType).toBe("todo");
  });

  it("催办 30 分钟冷却", async () => {
    const { app, teamId, owner } = await setup();
    const a = await node(app, teamId, owner.token, "催办测试", owner.userId);
    const first = await request(app).post(`/api/teams/${teamId}/work-items/${a.id}/nudge`).set(auth(owner.token));
    expect(first.status).toBe(200);
    expect(first.body.nudgeCount).toBe(1);
    const second = await request(app).post(`/api/teams/${teamId}/work-items/${a.id}/nudge`).set(auth(owner.token));
    expect(second.status).toBe(429);
    expect(second.body.error).toBe("nudge_cooldown");
  });

  it("雷达心跳给出 L1 冲突", async () => {
    const { app, teamId, owner, member } = await setup();
    const body = { repoFingerprint: "sha256:repo", branch: "main", clientKind: "desktop", intentSummary: "改支付", touchedFiles: [{ path: "src/pay.ts", mode: "editing" }] };
    await request(app).post(`/api/teams/${teamId}/radar/heartbeat`).set(auth(owner.token)).send(body);
    const second = await request(app).post(`/api/teams/${teamId}/radar/heartbeat`).set(auth(member.token)).send(body);
    expect(second.status).toBe(200);
    expect(second.body.conflicts).toHaveLength(1);
    expect(second.body.conflicts[0].filePath).toBe("src/pay.ts");
  });

  it("外部 PAT：领取 → 统一交付 → 幂等 → 约定提案", async () => {
    const { app, teamId, owner } = await setup();
    const a = await node(app, teamId, owner.token, "外部交付", owner.userId);
    const issued = await request(app).post(`/api/teams/${teamId}/external-tokens`).set(auth(owner.token))
      .send({ label: "Cursor", scopes: ["work_items:read", "work_items:write", "conventions:read", "conventions:write", "radar:write"] });
    expect(issued.status).toBe(201);
    const pat = auth(issued.body.rawToken as string);
    const me = await request(app).get("/api/v2/external/me").set(pat);
    expect(me.status).toBe(200);
    const list = await request(app).get("/api/v2/external/work-items").set(pat);
    expect(list.body.workItems.some((w: { id: string }) => w.id === a.id)).toBe(true);
    const submitBody = {
      sourcePlatform: "cursor", repoFingerprint: "sha256:repo", branch: "main",
      summary: "补齐实现", intentGroups: [{ title: "改动", rationale: "验证", files: [{ path: "src/pay.ts", additions: 3, deletions: 1 }] }],
      verificationReceipts: [{ command: "pnpm test", exitCode: 0, durationMs: 12, tailOutput: "ok" }],
    };
    const submit = await request(app).post(`/api/v2/external/work-items/${a.id}/submit`)
      .set(pat).set("Idempotency-Key", "sub-1").send(submitBody);
    expect(submit.status).toBe(200);
    expect(submit.body.workItemStatus).toBe("in_review");
    const repeat = await request(app).post(`/api/v2/external/work-items/${a.id}/submit`)
      .set(pat).set("Idempotency-Key", "sub-1").send(submitBody);
    expect(repeat.body.proofId).toBe(submit.body.proofId);
    const propose = await request(app).post("/api/v2/external/conventions/propose").set(pat)
      .send({ category: "pitfall", title: "别改支付幂等", bodyCiphertext: "cipher", anchorPaths: ["src/pay.ts"] });
    expect(propose.status).toBe(201);
    const conventions = await request(app).get("/api/v2/external/conventions?paths=src/pay.ts").set(pat);
    expect(conventions.status).toBe(200);
    expect(conventions.body.items).toHaveLength(0);
  });
});

describe("2.0 看板快照时光轴", () => {
  it("手动快照可列出，并可从误删后恢复拓扑", async () => {
    const { app, teamId, owner } = await setup();
    const a = await node(app, teamId, owner.token, "快照里的卡", owner.userId);
    const made = await request(app)
      .post(`/api/teams/${teamId}/blueprint/snapshots`)
      .set(auth(owner.token))
      .send({ label: "评审前" });
    expect(made.status).toBe(201);
    const snapshotId = made.body.snapshot.id as string;

    const removed = await request(app)
      .delete(`/api/teams/${teamId}/blueprint/nodes/${a.id}`)
      .set(auth(owner.token));
    expect(removed.status).toBe(200);

    const listed = await request(app)
      .get(`/api/teams/${teamId}/blueprint/snapshots`)
      .set(auth(owner.token));
    expect(listed.status).toBe(200);
    expect(listed.body.snapshots.some((item: { id: string }) => item.id === snapshotId)).toBe(true);

    const restored = await request(app)
      .post(`/api/teams/${teamId}/blueprint/snapshots/${snapshotId}/restore`)
      .set(auth(owner.token));
    expect(restored.status).toBe(200);

    const blueprint = await request(app)
      .get(`/api/teams/${teamId}/blueprint`)
      .set(auth(owner.token));
    expect(blueprint.body.nodes.some((item: { id: string }) => item.id === a.id)).toBe(true);
  });
});

describe("2.0 v2 store 迁移", () => {
  it("旧 v2_blueprint_wires 表启动时自动补 meta 列并保留连线", () => {
    const { DatabaseSync } = require("node:sqlite") as typeof import("node:sqlite");
    const { mkdtempSync, rmSync } = require("node:fs") as typeof import("node:fs");
    const { tmpdir } = require("node:os") as typeof import("node:os");
    const { join } = require("node:path") as typeof import("node:path");
    const dir = mkdtempSync(join(tmpdir(), "heming-v2-migrate-"));
    const file = join(dir, "heming-v2.db");
    try {
      const legacy = new DatabaseSync(file);
      legacy.exec(`CREATE TABLE v2_blueprint_wires (
        id TEXT PRIMARY KEY, team_id TEXT NOT NULL, from_node TEXT NOT NULL, from_pin TEXT NOT NULL,
        to_node TEXT NOT NULL, to_pin TEXT NOT NULL, type TEXT NOT NULL
      )`);
      legacy.close();

      const store = createV2Store(file);
      const wire = store.insertWire("t1", {
        fromNode: "a", fromPin: "flow_out", toNode: "b", toPin: "flow_in", type: "flow",
      });
      expect(store.patchWireMeta("t1", wire.id, { wireLabel: "迁移后备注" })?.meta?.wireLabel).toBe("迁移后备注");
      store.close();

      const reopened = createV2Store(file);
      expect(reopened.listWires("t1")[0]?.meta?.wireLabel).toBe("迁移后备注");
      reopened.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});