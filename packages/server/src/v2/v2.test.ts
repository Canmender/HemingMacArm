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

    // 同意后双方待处理列表中都应自动消失
    const afterOwner = await request(app).get("/api/friends/requests").set(auth(owner.token));
    const afterMember = await request(app).get("/api/friends/requests").set(auth(member.token));
    expect(afterOwner.body.outgoing).toHaveLength(0);
    expect(afterMember.body.incoming).toHaveLength(0);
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

  it("团队内支持多看板创建、隔离节点、重命名与删除", async () => {
    const { app, teamId, owner } = await setup();
    const initial = await request(app).get(`/api/teams/${teamId}/boards`).set(auth(owner.token));
    expect(initial.status).toBe(200);
    expect(initial.body.boards).toHaveLength(1);
    expect(initial.body.boards[0].isDefault).toBe(true);

    const created = await request(app).post(`/api/teams/${teamId}/boards`).set(auth(owner.token))
      .send({ name: "需求池 Backlog" });
    expect(created.status).toBe(201);
    const subId = created.body.board.id as string;

    const mainRes = await request(app).post(`/api/teams/${teamId}/blueprint/nodes`)
      .set(auth(owner.token)).send({ kind: "work", title: "主画布卡", x: 10, y: 10 });
    expect(mainRes.status).toBe(201);
    const mainNode = mainRes.body.node as { id: string };
    const subRes = await request(app).post(`/api/teams/${teamId}/blueprint/nodes?boardId=${encodeURIComponent(subId)}`)
      .set(auth(owner.token)).send({ kind: "work", title: "需求池卡", x: 50, y: 50 });
    expect(subRes.status).toBe(201);

    const mainBp = await request(app).get(`/api/teams/${teamId}/blueprint`).set(auth(owner.token));
    const subBp = await request(app).get(`/api/teams/${teamId}/blueprint?boardId=${encodeURIComponent(subId)}`).set(auth(owner.token));
    expect(mainBp.body.nodes.some((n: { id: string }) => n.id === mainNode.id)).toBe(true);
    expect(mainBp.body.nodes.some((n: { id: string }) => n.id === subRes.body.node.id)).toBe(false);
    expect(subBp.body.nodes.some((n: { id: string }) => n.id === subRes.body.node.id)).toBe(true);
    expect(subBp.body.nodes.some((n: { id: string }) => n.id === mainNode.id)).toBe(false);

    const renamed = await request(app).patch(`/api/teams/${teamId}/boards/${subId}`).set(auth(owner.token))
      .send({ name: "迭代 Sprint 1" });
    expect(renamed.status).toBe(200);
    expect(renamed.body.board.name).toBe("迭代 Sprint 1");

    const delDefault = await request(app).delete(`/api/teams/${teamId}/boards/${teamId}`).set(auth(owner.token));
    expect(delDefault.status).toBe(400);

    const delSub = await request(app).delete(`/api/teams/${teamId}/boards/${subId}`).set(auth(owner.token));
    expect(delSub.status).toBe(200);
  });

  it("团队时间协调：多位成员并发上传脱敏忙碌时段并实时计算全员空闲时间", async () => {
    const { app, teamId, owner, member } = await setup();
    const tzOffsetMin = -480; // UTC+8
    const dateKey = "2026-12-03";
    // 2026-12-03 08:00..22:00 UTC+8
    const t = (h: number, m = 0) => Date.UTC(2026, 11, 3, h, m, 0, 0) + tzOffsetMin * 60_000;

    // 两位成员同时并发上传各自忙碌时段（不含任何日程标题/正文）
    const [rOwner, rMember] = await Promise.all([
      request(app)
        .put("/api/schedule/busy")
        .set(auth(owner.token))
        .send({
          revision: 2,
          tzOffsetMin,
          intervals: [
            { startMs: t(9, 0), endMs: t(10, 30) },
            { startMs: t(10, 0), endMs: t(11, 0) }, // 重叠段应自动合并为 09:00-11:00
            { startMs: t(14, 0), endMs: t(15, 0) },
          ],
        }),
      request(app)
        .put("/api/schedule/busy")
        .set(auth(member.token))
        .send({
          revision: 1,
          tzOffsetMin,
          intervals: [
            { startMs: t(10, 30), endMs: t(12, 0) },
            { startMs: t(16, 0), endMs: t(17, 30) },
          ],
        }),
    ]);

    expect(rOwner.status).toBe(200);
    expect(rOwner.body.accepted).toBe(true);
    expect(rMember.status).toBe(200);
    expect(rMember.body.accepted).toBe(true);

    // 乱序旧 revision 请求应被拦截，不覆盖较新状态
    const stale = await request(app)
      .put("/api/schedule/busy")
      .set(auth(owner.token))
      .send({ revision: 1, tzOffsetMin, intervals: [] });
    expect(stale.status).toBe(200);
    expect(stale.body.accepted).toBe(false);

    // 查询全员空闲时段：
    // 忙碌并集：09:00-12:00, 14:00-15:00, 16:00-17:30
    // 全员空闲（>= 30m）：08:00-09:00 (60m), 12:00-14:00 (120m), 15:00-16:00 (60m), 17:30-22:00 (270m)
    const avail = await request(app)
      .get(`/api/teams/${teamId}/availability?date=${dateKey}&days=1&tzOffsetMin=${tzOffsetMin}`)
      .set(auth(owner.token));
    expect(avail.status).toBe(200);
    expect(avail.body.memberCount).toBe(2);
    expect(avail.body.syncedMemberCount).toBe(2);
    expect(avail.body.members).toHaveLength(2);
    const day = avail.body.days[0];
    expect(day.dateKey).toBe(dateKey);
    expect(day.dayFreeMemberIds).toHaveLength(2);
    // 验证分段明细精确区分 09:00-10:30（member 空闲）与 11:00-12:00（owner 空闲）
    const seg0900 = day.segments.find((s: { startMs: number; endMs: number }) => s.startMs === t(9, 0) && s.endMs === t(10, 30));
    const seg1030 = day.segments.find((s: { startMs: number; endMs: number }) => s.startMs === t(10, 30) && s.endMs === t(11, 0));
    const seg1100 = day.segments.find((s: { startMs: number; endMs: number }) => s.startMs === t(11, 0) && s.endMs === t(12, 0));
    expect(seg0900?.freeCount).toBe(1);
    expect(seg0900?.freeMemberIds).toHaveLength(1);
    expect(seg1030?.freeCount).toBe(0);
    expect(seg1030?.freeMemberIds).toEqual([]);
    expect(seg1100?.freeCount).toBe(1);
    expect(seg1100?.freeMemberIds).toHaveLength(1);
    expect(seg1100?.freeMemberIds?.[0]).not.toBe(seg0900?.freeMemberIds?.[0]);
    expect(day.allFreeSlots).toEqual([
      { startMs: t(8, 0), endMs: t(9, 0), durationMin: 60 },
      { startMs: t(12, 0), endMs: t(14, 0), durationMin: 120 },
      { startMs: t(15, 0), endMs: t(16, 0), durationMin: 60 },
      { startMs: t(17, 30), endMs: t(22, 0), durationMin: 270 },
    ]);

    // 同一成员如果还属于另一个独立团队（仅 owner 自己），第二个团队有自己独立的空闲时间表
    const teamBRes = await request(app).post("/api/teams").set(auth(owner.token)).send({ name: "独立二队" });
    expect(teamBRes.status).toBe(201);
    const teamBId = teamBRes.body.team.id as string;
    const availB = await request(app)
      .get(`/api/teams/${teamBId}/availability?date=${dateKey}&days=1&tzOffsetMin=${tzOffsetMin}`)
      .set(auth(owner.token));
    expect(availB.status).toBe(200);
    expect(availB.body.memberCount).toBe(1);
    expect(availB.body.days[0].allFreeSlots).toEqual([
      { startMs: t(8, 0), endMs: t(9, 0), durationMin: 60 },
      { startMs: t(11, 0), endMs: t(14, 0), durationMin: 180 },
      { startMs: t(15, 0), endMs: t(22, 0), durationMin: 420 },
    ]);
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