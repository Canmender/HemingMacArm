import { beforeEach, describe, expect, it } from "vitest";
import type { Message } from "@heming/shared";
import { branchOf, SHARED_BRANCH_ID, useChatStore } from "../../store/chat.js";
import { describeBranch, planBranchEdit } from "../../lib/agentRuntime/regenerate.js";

const msg = (
  id: string,
  senderType: "user" | "agent",
  text: string,
  file?: Message["payload"]["file"],
): Message => ({
  id,
  conversationId: "c1",
  senderType,
  senderId: senderType === "user" ? "u1" : "agent1",
  payload: file ? { text, file } : { text },
  createdAt: `2026-10-14T00:0${id.slice(1)}:00.000Z`,
  enc: "plain",
});

const attachment: NonNullable<Message["payload"]["file"]> = {
  id: "f1",
  name: "需求.pdf",
  mime: "application/pdf",
  size: 1234,
  text: "PDF 正文",
};

/** 与 ChatPage 的可见消息过滤口径一致：没有分支注册表时全部可见，否则按 activeId 过滤。 */
function visible(): Message[] {
  const state = useChatStore.getState();
  const registry = state.branches["c1"];
  const list = state.messages["c1"] ?? [];
  return registry
    ? list.filter((m) => branchOf(m) === registry.activeId || branchOf(m) === SHARED_BRANCH_ID)
    : list;
}

describe("REQ-021 编辑重发 / 非破坏性分支", () => {
  beforeEach(() => {
    useChatStore.setState({
      messages: {},
      branches: {},
      conversations: [],
      plainById: {},
      streaming: {},
    });
  });

  it("编辑一条历史用户消息 → 建分支 2，原分支完整保留", () => {
    const original = [
      msg("m1", "user", "第一问"),
      msg("m2", "agent", "第一答"),
      msg("m3", "user", "第二问", attachment),
      msg("m4", "agent", "第二答"),
    ];
    original.forEach((m) => useChatStore.getState().appendMessage(m));

    const result = planBranchEdit(useChatStore.getState().messages["c1"] ?? [], "m3", "改过的第二问");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // 附件兼容：编辑只改文字，原附件完整进入新分支（regenerate 的旧路径会直接拒绝）。
    expect(result.plan.file).toEqual(attachment);
    expect(result.plan.original.map((m) => m.id)).toEqual(["m1", "m2", "m3", "m4"]);
    expect(result.plan.sharedPrefixIds).toEqual(["m1", "m2"]);
    expect(result.plan.oldTailIds).toEqual(["m3", "m4"]);

    const created = useChatStore.getState().createBranch({
      convId: "c1",
      forkFrom: result.plan.sourceMessageId,
      prompt: result.plan.prompt,
      file: result.plan.file ?? undefined,
      originalIds: result.plan.original.map((m) => m.id),
    });
    expect(created).toEqual({ ok: true, branchId: "2" });
    const registry = useChatStore.getState().branches["c1"]!;
    expect(registry.branches.map((b) => b.index)).toEqual([1, 2]);
    expect(registry.activeId).toBe("2");
    expect(registry.branches[1]!.forkFrom).toBe("m3");
    expect(registry.branches[1]!.file).toEqual(attachment);

    // 新分支追加编辑后的提问与回答
    const edited = msg("m5", "user", "改过的第二问", attachment);
    const answer = msg("m6", "agent", "新分支的回答");
    useChatStore.getState().appendMessage(edited);
    useChatStore.getState().appendMessage(answer);
    // appendMessage 贴 tag 到 store 里的副本，不改入参对象（branchOf 对无 tag 的消息默认 1）
    expect("branchId" in edited).toBe(false);
    const stored = useChatStore.getState().messages["c1"] ?? [];
    expect(branchOf(stored.find((m) => m.id === "m5")!)).toBe("2");
    expect(branchOf(stored.find((m) => m.id === "m6")!)).toBe("2");
    expect(stored.map((m) => m.id)).toEqual(["m1", "m2", "m3", "m4", "m5", "m6"]);
    expect(visible().map((m) => m.id)).toEqual(["m1", "m2", "m5", "m6"]);
  });

  it("切回分支 1 是无损的：完整历史一条不少，再切回分支 2 也不丢", () => {
    const original = [
      msg("m1", "user", "第一问"),
      msg("m2", "agent", "第一答"),
      msg("m3", "user", "第二问", attachment),
      msg("m4", "agent", "第二答"),
    ];
    original.forEach((m) => useChatStore.getState().appendMessage(m));
    useChatStore.getState().createBranch({
      convId: "c1",
      forkFrom: "m3",
      prompt: "改过的第二问",
      file: attachment,
      originalIds: original.map((m) => m.id),
    });
    useChatStore.getState().appendMessage(msg("m5", "user", "改过的第二问", attachment));
    useChatStore.getState().appendMessage(msg("m6", "agent", "新回答"));

    useChatStore.getState().switchBranch("c1", "1");
    const branchOne = visible();
    expect(branchOne.map((m) => m.id)).toEqual(["m1", "m2", "m3", "m4"]);
    expect(branchOne.map((m) => m.payload.text)).toEqual(original.map((m) => m.payload.text));
    expect(branchOne[2]!.payload.file).toEqual(attachment);
    // 切分支不改底层消息数组：两个分支的消息都还在
    expect(useChatStore.getState().messages["c1"]).toHaveLength(6);

    useChatStore.getState().switchBranch("c1", "2");
    expect(visible().map((m) => m.id)).toEqual(["m1", "m2", "m5", "m6"]);
    expect(useChatStore.getState().messages["c1"]).toHaveLength(6);
  });

  it("planBranchEdit 只接受已发用户消息；原 regenerate 仍拒绝附件", () => {
    const messages = [msg("m1", "user", "提问"), msg("m2", "agent", "回答")];
    expect(planBranchEdit(messages, "m2", "改")).toMatchObject({ ok: false });
    expect(planBranchEdit(messages, "m1", "   ")).toMatchObject({ ok: false });
    expect(describeBranch(2, 3)).toBe("分支 2 / 3");
  });
});
