import { describe, expect, it } from "vitest";
import type { BlueprintNodeDTO } from "../v2Contract.js";
import {
  clearFrameMeta,
  frameBoundsForNodes,
  frameMetaFor,
  framesFromNodes,
} from "./frames.js";

function node(id: string, x: number, y: number, meta?: BlueprintNodeDTO["meta"]): BlueprintNodeDTO {
  return {
    id,
    teamId: "t1",
    kind: "work",
    code: id,
    title: id,
    summary: "",
    ownerId: null,
    ownerName: "待认领",
    x,
    y,
    updatedAt: "2026-11-26T00:00:00.000Z",
    ...(meta ? { meta } : {}),
  };
}

describe("blueprint frames", () => {
  it("按卡片包围盒生成带 28px 留白的框", () => {
    const bounds = frameBoundsForNodes([node("a", 100, 100), node("b", 500, 300)]);
    expect(bounds).toMatchObject({ x: 72, y: 38, w: 724, h: 554 });
  });

  it("从成员卡 meta 恢复同一个分组框并过滤已迁出的成员", () => {
    const frame = frameMetaFor({ id: "f1", title: "本周核心", x: 72, y: 38, w: 696, h: 334 }, ["a", "b"]);
    const nodes = [
      node("a", 100, 100, { ...frame }),
      node("b", 500, 300, { ...frame }),
      node("c", 900, 900, { ...frame, frameId: "f2", frameMembers: JSON.stringify(["c"]) }),
    ];
    const frames = framesFromNodes(nodes);
    expect(frames).toHaveLength(2);
    expect(frames.find((item) => item.id === "f1")).toMatchObject({ title: "本周核心", nodeIds: ["a", "b"] });
    expect(frames.find((item) => item.id === "f2")?.nodeIds).toEqual(["c"]);
  });

  it("解散只清除 frame 元数据，保留其它卡片 meta", () => {
    const meta = { ...frameMetaFor({ id: "f1", title: "组", x: 0, y: 0, w: 100, h: 100 }, ["a"]), sample: true };
    expect(clearFrameMeta(meta)).toEqual({ sample: true });
  });
});