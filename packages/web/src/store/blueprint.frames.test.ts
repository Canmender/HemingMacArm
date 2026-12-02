import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { framesFromNodes } from "../lib/blueprint/frames.js";
import { createLocalBlueprintBackend } from "../lib/v2Api.js";
import { personalBoardSnapshotStorageKey } from "../lib/blueprint/personalBoards.js";
import { useAuthStore } from "./auth.js";
import {
  makeWire,
  resetBlueprintStore,
  seedDesk,
  twoWorkNodes,
} from "../components/blueprint/fixtures.test-fixtures.js";
import { useBlueprintStore } from "./blueprint.js";

beforeEach(() => {
  resetBlueprintStore();
});

afterEach(() => {
  resetBlueprintStore();
});

describe("blueprint frame actions", () => {
  it("Ctrl+G 对应的 groupSelectedNodes 会写 meta，但保留卡片和连线", async () => {
    const nodes = twoWorkNodes();
    seedDesk(nodes, [makeWire("w1", "work-a", "flow_out", "work-b", "flow_in", "flow")]);
    useBlueprintStore.getState().selectMany(["work-a", "work-b"]);

    await expect(useBlueprintStore.getState().groupSelectedNodes("本周核心")).resolves.toBe(true);

    const state = useBlueprintStore.getState();
    expect(state.nodes).toHaveLength(2);
    expect(state.wires).toHaveLength(1);
    const frames = framesFromNodes(state.nodes);
    expect(frames).toHaveLength(1);
    expect(frames[0]).toMatchObject({ title: "本周核心", nodeIds: ["work-a", "work-b"] });
  });

  it("拖动分组框会同步移动成员，解散后只删框不删卡", async () => {
    const nodes = twoWorkNodes();
    seedDesk(nodes, [makeWire("w1", "work-a", "flow_out", "work-b", "flow_in", "flow")]);
    useBlueprintStore.getState().selectMany(["work-a", "work-b"]);
    await useBlueprintStore.getState().groupSelectedNodes("整体移动");
    const frame = framesFromNodes(useBlueprintStore.getState().nodes)[0]!;

    useBlueprintStore.getState().moveFrameTo(frame.id, frame.x + 40, frame.y + 20);
    expect(useBlueprintStore.getState().nodes.find((node) => node.id === "work-a")).toMatchObject({ x: 40, y: 20 });
    await useBlueprintStore.getState().commitFramePosition(frame.id);

    await expect(useBlueprintStore.getState().dissolveFrame(frame.id)).resolves.toBe(true);
    const state = useBlueprintStore.getState();
    expect(framesFromNodes(state.nodes)).toHaveLength(0);
    expect(state.nodes).toHaveLength(2);
    expect(state.wires).toHaveLength(1);
  });

  it("Ctrl+Z 可整批撤销建组，而不是逐张卡撤回", async () => {
    seedDesk(twoWorkNodes());
    useBlueprintStore.getState().selectMany(["work-a", "work-b"]);
    await useBlueprintStore.getState().groupSelectedNodes("可撤回分组");
    expect(framesFromNodes(useBlueprintStore.getState().nodes)).toHaveLength(1);

    await expect(useBlueprintStore.getState().undo()).resolves.toBe(true);
    expect(framesFromNodes(useBlueprintStore.getState().nodes)).toHaveLength(0);
    expect(useBlueprintStore.getState().nodes).toHaveLength(2);
  });

  it("分组整体复制到其他个人面板时保留成员、相对位置和分组", async () => {
    useAuthStore.setState({ user: { id: "u1", username: "me", displayName: "我" }, token: "t", status: "authed" });
    const nodes = twoWorkNodes();
    seedDesk(nodes, [makeWire("w1", "work-a", "flow_out", "work-b", "flow_in", "flow")]);
    useBlueprintStore.getState().selectMany(["work-a", "work-b"]);
    await useBlueprintStore.getState().groupSelectedNodes("跨面板分组");
    const sourceFrame = framesFromNodes(useBlueprintStore.getState().nodes)[0]!;

    const result = await useBlueprintStore.getState().transferFrameToBoard(
      sourceFrame.id,
      { scope: "personal", id: "board-b", name: "第二面板" },
      "copy",
    );

    expect(result.ok).toBe(true);
    expect(useBlueprintStore.getState().nodes).toHaveLength(2);
    const target = await createLocalBlueprintBackend({
      persistKey: personalBoardSnapshotStorageKey("u1", "board-b"),
    }).load("board-b");
    expect(target.nodes).toHaveLength(2);
    expect(target.wires).toHaveLength(1);
    const targetFrame = framesFromNodes(target.nodes)[0]!;
    expect(targetFrame).toMatchObject({ title: "跨面板分组", nodeIds: target.nodes.map((node) => node.id) });
    expect(target.nodes[1]!.x - target.nodes[0]!.x).toBe(360);
  });

  it("文件可复制到其他个人看板；未上云的本地文件禁止拖入团队看板", async () => {
    useAuthStore.setState({ user: { id: "u1", username: "me", displayName: "我" }, token: "t", status: "authed" });
    seedDesk([]);
    useBlueprintStore.setState({ activeBoardScope: "personal", activeBoardId: "board-a" });
    const file = {
      fileId: "file-a",
      name: "方案.pdf",
      mime: "application/pdf",
      size: 12,
      uploadedAt: 1,
      kind: "resource" as const,
      originScope: "personal" as const,
      originBoardId: "board-a",
      cloudSynced: true,
    };
    await expect(useBlueprintStore.getState().createFileCardOnBoard(file, {
      scope: "personal",
      id: "board-b",
      name: "第二面板",
    })).resolves.toMatchObject({ ok: true });

    const blocked = await useBlueprintStore.getState().createFileCardOnBoard(
      { ...file, cloudSynced: false },
      { scope: "team", id: "team-1", name: "研发组" },
    );
    expect(blocked.ok).toBe(false);
    expect(useBlueprintStore.getState().notices.at(-1)?.text).toContain("请先保存到云端");
  });

  it("分组框可重命名，改名与取消分组都可撤回", async () => {
    seedDesk(twoWorkNodes());
    useBlueprintStore.getState().selectMany(["work-a", "work-b"]);
    await useBlueprintStore.getState().groupSelectedNodes("旧名字");
    const frame = framesFromNodes(useBlueprintStore.getState().nodes)[0]!;

    await expect(useBlueprintStore.getState().renameFrame(frame.id, "新名字")).resolves.toBe(true);
    expect(framesFromNodes(useBlueprintStore.getState().nodes)[0]?.title).toBe("新名字");

    await expect(useBlueprintStore.getState().undo()).resolves.toBe(true);
    expect(framesFromNodes(useBlueprintStore.getState().nodes)[0]?.title).toBe("旧名字");

    await expect(useBlueprintStore.getState().dissolveFrame(frame.id)).resolves.toBe(true);
    expect(framesFromNodes(useBlueprintStore.getState().nodes)).toHaveLength(0);
    await expect(useBlueprintStore.getState().undo()).resolves.toBe(true);
    expect(framesFromNodes(useBlueprintStore.getState().nodes)[0]?.title).toBe("旧名字");
  });
});