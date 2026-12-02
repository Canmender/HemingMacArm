import { beforeEach, describe, expect, it } from "vitest";
import { createLocalBlueprintBackend, localBlueprintStorageKey } from "./v2Api.js";

describe("createLocalBlueprintBackend 持久化", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it("没有 seed 时从干净空桌开始", async () => {
    const backend = createLocalBlueprintBackend({ persistKey: "test-empty" });
    const snapshot = await backend.load("team-1");
    expect(snapshot.nodes).toEqual([]);
    expect(snapshot.wires).toEqual([]);
  });

  it("建卡、改卡、连线后刷新仍能从 localStorage 恢复", async () => {
    const persistKey = localBlueprintStorageKey("team-1", "user-1");
    const first = createLocalBlueprintBackend({ persistKey, now: () => 1_700_000_000_000 });
    const a = await first.createNode("team-1", { kind: "work", title: "检查会话续期", x: 10, y: 20 });
    const b = await first.createNode("team-1", { kind: "review", title: "验收", x: 300, y: 20 });
    await first.patchNode("team-1", a.node.id, { summary: "补一条弱网用例" });
    await first.createWire("team-1", {
      fromNode: a.node.id,
      fromPin: "flow_out",
      toNode: b.node.id,
      toPin: "flow_in",
      type: "flow",
    });

    const second = createLocalBlueprintBackend({ persistKey });
    const restored = await second.load("team-1");
    expect(restored.nodes).toHaveLength(2);
    expect(restored.nodes.find((node) => node.id === a.node.id)?.summary).toBe("补一条弱网用例");
    expect(restored.wires).toHaveLength(1);
  });

  it("不同用户或团队使用不同 key，互不串桌", () => {
    expect(localBlueprintStorageKey("t1", "u1")).not.toBe(localBlueprintStorageKey("t1", "u2"));
    expect(localBlueprintStorageKey("t1", "u1")).not.toBe(localBlueprintStorageKey("t2", "u1"));
  });
});
