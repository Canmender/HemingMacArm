/**
 * 精装双页卷宗：左页工程记录（时间选择器 + 无路径代码）、右页便签墙。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useBlueprintStore } from "../../store/blueprint.js";
import { DiveInDossier } from "./DiveInDossier.js";
import { makeNode, makeWire, resetBlueprintStore, seedDesk } from "./fixtures.test-fixtures.js";

function reviewNode(): ReturnType<typeof makeNode> {
  return makeNode({
    id: "review-1",
    kind: "review",
    code: "#R-01",
    title: "验收续期链路",
    summary: "端到端跑一遍弱网续期。",
    ownerId: "member-you",
    ownerName: "我",
    status: "in_review",
    dueLabel: "2026-11-28 18:00",
    nudgeCount: 2,
    x: 0,
    y: 0,
  });
}

function upstream(): ReturnType<typeof makeNode> {
  return makeNode({ id: "work-a", kind: "work", title: "会话续期弱网", x: 360, y: 0 });
}

afterEach(() => {
  cleanup();
  resetBlueprintStore();
});

describe("卷宗 · 左页工程记录", () => {
  it("通用卡卷宗保留编号、标题与连线，但不再显示负责人、状态和截止时间", () => {
    const node = reviewNode();
    const wires = [makeWire("w1", "work-a", "flow_out", "review-1", "flow_in", "flow")];
    seedDesk([node, upstream()], wires, {
      dossierNodeId: node.id,
      members: [
        { userId: "member-you", displayName: "我", role: "owner", online: true },
        { userId: "member-lin", displayName: "林晚", role: "member", online: true },
      ],
    });
    render(<DiveInDossier node={node} />);

    const dossier = screen.getByTestId("dossier");
    expect(dossier.getAttribute("role")).toBe("dialog");
    expect(dossier.getAttribute("aria-modal")).toBe("true");
    expect(within(dossier).getByDisplayValue("验收续期链路")).toBeTruthy();
    expect(within(dossier).getByText("#R-01 · 编审")).toBeTruthy();
    expect(within(dossier).queryByRole("combobox", { name: "状态" })).toBeNull();
    expect(within(dossier).queryByLabelText("截止时间")).toBeNull();
    expect(within(dossier).queryByText("路径 / 代码位置")).toBeNull();
    expect(within(dossier).getByText(/已催 2 次/)).toBeTruthy();
    expect(within(dossier).getByText("来自 会话续期弱网 · 执行流")).toBeTruthy();

    expect(within(dossier).queryByText("负责人（可多选）")).toBeNull();
    fireEvent.click(within(dossier).getByRole("button", { name: "保存" }));
    return waitFor(() => {
      const updated = useBlueprintStore.getState().nodes.find((n) => n.id === "review-1");
      expect(updated?.ownerName).toBe("我");
    });
  });

  it("待办卡卷宗可设置截止时间与颜色，不显示状态选择", async () => {
    const node = makeNode({
      id: "todo-1",
      kind: "work",
      title: "发布包验收",
      dueLabel: "2026-11-28 20:30",
      meta: { cardType: "todo" },
      x: 0,
      y: 0,
    });
    seedDesk([node], [], { dossierNodeId: node.id });
    render(<DiveInDossier node={node} />);

    expect(screen.queryByRole("combobox", { name: "状态" })).toBeNull();
    expect((screen.getByLabelText("截止时间") as HTMLInputElement).value).toBe("2026-11-28T20:30");
  });

  it("资料卡卷宗不显示通用卡配色，保存标题时保留资料引用", async () => {
    const resourcesJson = JSON.stringify([
      { fileId: "file-a", name: "方案.pdf", mime: "application/pdf", size: 2_048, uploadedAt: 1 },
    ]);
    const node = makeNode({
      id: "resource-1",
      kind: "work",
      title: "项目资料",
      meta: { cardType: "resource", resourcesJson },
      x: 0,
      y: 0,
    });
    seedDesk([node], [], { dossierNodeId: node.id });
    render(<DiveInDossier node={node} />);

    expect(screen.queryByRole("radiogroup", { name: "卡片颜色" })).toBeNull();
    fireEvent.change(screen.getByDisplayValue("项目资料"), { target: { value: "交付资料" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => {
      const updated = useBlueprintStore.getState().nodes.find((item) => item.id === "resource-1");
      expect(updated?.title).toBe("交付资料");
      expect(updated?.meta?.resourcesJson).toBe(resourcesJson);
    });
  });
  it("没有连线时给中文空态", () => {
    const node = makeNode({ id: "work-a", kind: "work", title: "会话续期弱网", x: 0, y: 0 });
    seedDesk([node], [], { dossierNodeId: node.id });
    render(<DiveInDossier node={node} />);
    expect(screen.getByText("暂无")).toBeTruthy();
  });
});

describe("卷宗 · 右页便签墙", () => {
  it("空便签墙显示引导，贴上便签后持久化到 node.meta.stickyNotesJson 并支持撕掉", async () => {
    const node = reviewNode();
    seedDesk([node], [], { dossierNodeId: node.id });
    render(<DiveInDossier node={node} />);

    expect(screen.getByText("还没有便签")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("radio", { name: "薄荷绿" }));
    fireEvent.change(screen.getByLabelText("写一张便签"), { target: { value: "先补一个弱网重试单测" } });
    fireEvent.click(screen.getByRole("button", { name: "贴上便签" }));

    expect(await screen.findByDisplayValue("先补一个弱网重试单测")).toBeInTheDocument();
    await waitFor(() => {
      const updated = useBlueprintStore.getState().nodes.find((n) => n.id === node.id);
      const parsed = JSON.parse(String(updated?.meta?.stickyNotesJson ?? "[]"));
      expect(parsed).toHaveLength(1);
      expect(parsed[0]).toMatchObject({ text: "先补一个弱网重试单测", color: "mint" });
    });

    fireEvent.click(screen.getByRole("button", { name: "撕掉这张便签" }));
    await waitFor(() => {
      const updated = useBlueprintStore.getState().nodes.find((n) => n.id === node.id);
      const parsed = JSON.parse(String(updated?.meta?.stickyNotesJson ?? "[]"));
      expect(parsed).toHaveLength(0);
    });
  });
});

describe("卷宗 · 卡片颜色", () => {
  it("通用卡可选颜色并持久化，底部不再出现验收/打回", async () => {
    const node = reviewNode();
    seedDesk([node], [], { dossierNodeId: node.id });
    render(<DiveInDossier node={node} />);

    expect(screen.queryByTestId("dossier-seal")).toBeNull();
    expect(screen.queryByTestId("dossier-reject")).toBeNull();
    expect(screen.queryByText("落印验收")).toBeNull();
    expect(screen.queryByText("打回修订")).toBeNull();

    fireEvent.click(screen.getByRole("radio", { name: "竹青" }));
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => {
      expect(useBlueprintStore.getState().nodes.find((item) => item.id === node.id)?.meta?.cardColor).toBe("sage");
    });
  });
});

describe("卷宗 · 关闭", () => {
  it("Esc 收起卷宗，焦点留在桌上", async () => {
    const node = reviewNode();
    seedDesk([node], [], { dossierNodeId: node.id });
    render(<DiveInDossier node={node} />);
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(useBlueprintStore.getState().dossierNodeId).toBeNull());
  });

  it("点「收起」也回桌", () => {
    const node = reviewNode();
    seedDesk([node], [], { dossierNodeId: node.id });
    render(<DiveInDossier node={node} />);
    fireEvent.click(screen.getByRole("button", { name: "收起卷宗回到画桌" }));
    expect(useBlueprintStore.getState().dossierNodeId).toBeNull();
  });
});
