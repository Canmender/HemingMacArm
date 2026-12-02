import { describe, expect, it } from "vitest";
import { v2IslandPulse } from "./v2Pulse.js";
import type { IslandActivity, IslandTeamActivity } from "./types.js";

const NOW = 1_800_000_000_000;

/**
 * 2.0 的脉搏都复用「团队高优」这一种岛活动（kind: "team"）——先收窄类型再读字段，
 * 免得断言在联合类型上撞 TS2339。
 */
function asTeam(activity: IslandActivity | null): IslandTeamActivity {
  expect(activity?.kind).toBe("team");
  if (!activity || activity.kind !== "team") throw new Error("期望一条团队活动，实际不是");
  return activity;
}

describe("v2Pulse · 2.0 协同事件到灵动岛", () => {
  it("撞车：把文件路径与两边的人写成一句人话", () => {
    const activity = v2IslandPulse(
      {
        type: "radar_conflict",
        teamId: "team-1",
        conflicts: [
          {
            repoFingerprint: "fp",
            filePath: "src/lib/session/store.ts",
            actors: [{ displayName: "林晚" }, { displayName: "周叙" }],
          },
        ],
      },
      NOW,
    );
    expect(activity).not.toBeNull();
    const team = asTeam(activity);
    expect(team.eventType).toBe("overdue_urgent");
    expect(team.v2Kind).toBe("team-conflict");
    expect(team.conflict?.filePath).toBe("src/lib/session/store.ts");
    expect(team.conflict?.actors.map((actor) => actor.displayName)).toEqual(["林晚", "周叙"]);
    expect(team.title).toContain("同一份文件");
    expect(team.summary).toContain("林晚");
    expect(team.summary).toContain("src/lib/session/store.ts");
    expect(team.createdAt).toBe(NOW);
  });

  it("交付：说清是谁交的、哪张卡、等你落印", () => {
    const activity = v2IslandPulse(
      {
        type: "work_submitted",
        teamId: "team-1",
        nodeId: "node-9",
        nodeCode: "#W-03",
        proofId: "proof-1",
        sourcePlatform: "cursor",
        actorName: "沈迟",
      },
      NOW,
    );
    const delivered = asTeam(activity);
    expect(delivered.eventType).toBe("review_pending");
    expect(delivered.v2Kind).toBe("work-submitted");
    expect(delivered.delivery).toMatchObject({ actorName: "沈迟", nodeCode: "#W-03", sourcePlatform: "cursor" });
    expect(delivered.title).toBe("沈迟 交了新的交付");
    expect(delivered.summary).toContain("#W-03");
    expect(delivered.summary).toContain("cursor");
    expect(delivered.summary).toContain("落印");
  });

  it("解锁：报张数，没有解锁项就不打扰", () => {
    const unlocked = v2IslandPulse(
      { type: "work_unlocked", teamId: "team-1", unlockedNodeIds: ["a", "b"], byNodeId: "a" },
      NOW,
    );
    expect(asTeam(unlocked).v2Kind).toBe("work-unlocked");
    expect(asTeam(unlocked).title).toContain("2 张卡解锁");
    expect(v2IslandPulse({ type: "work_unlocked", teamId: "team-1", unlockedNodeIds: [] }, NOW)).toBeNull();
  });

  it("好友：申请与通过分开说，没有名字就丢弃", () => {
    const request = v2IslandPulse(
      { type: "friend_signal", kind: "request", fromDisplayName: "陈默" },
      NOW,
    );
    const friendRequest = asTeam(request);
    expect(friendRequest.title).toContain("陈默");
    expect(friendRequest.eventType).toBe("review_pending");
    expect(friendRequest.v2Kind).toBe("friend-signal");
    expect(friendRequest.friend).toEqual({ kind: "request", fromDisplayName: "陈默" });
    const accepted = v2IslandPulse(
      { type: "friend_signal", kind: "accepted", fromDisplayName: "陈默" },
      NOW,
    );
    expect(asTeam(accepted).title).toContain("已经是好友");
    expect(v2IslandPulse({ type: "friend_signal", kind: "request" }, NOW)).toBeNull();
  });

  it("画桌静默刷新与畸形载荷都不上岛", () => {
    expect(v2IslandPulse({ type: "blueprint_updated", teamId: "t" }, NOW)).toBeNull();
    expect(v2IslandPulse(null, NOW)).toBeNull();
    expect(v2IslandPulse("nope", NOW)).toBeNull();
    expect(v2IslandPulse({ type: "unknown_event" }, NOW)).toBeNull();
  });

  it("同一撞车重复到达时 id 稳定（岛内原地合并，不会刷屏）", () => {
    const frame = {
      type: "radar_conflict",
      teamId: "team-1",
      conflicts: [{ filePath: "src/a.ts", actors: [{ displayName: "林晚" }] }],
    };
    expect(asTeam(v2IslandPulse(frame, NOW)).id).toBe(asTeam(v2IslandPulse(frame, NOW + 5000)).id);
  });
});
