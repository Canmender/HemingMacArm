import { describe, it, expect } from "vitest";
import type { ThreadId } from "@heming/shared";
import { createDurableInbox, createMemoryInboxStorage } from "./durableInbox.js";

const THREAD = "t1" as ThreadId;

describe("P1-A Durable Inbox", () => {
  it("steer / followup 双车道，FIFO，重启后仍在", async () => {
    const storage = createMemoryInboxStorage();
    const inbox = createDurableInbox({ threadId: THREAD, storage });
    await inbox.push("steer", "先做这个");
    await inbox.push("followup", "下轮再说");
    await inbox.push("steer", "然后这个");

    const reopened = createDurableInbox({ threadId: THREAD, storage });
    expect((await reopened.pending()).map((i) => i.text)).toEqual([
      "先做这个",
      "下轮再说",
      "然后这个",
    ]);
    expect((await reopened.pending("steer")).map((i) => i.text)).toEqual(["先做这个", "然后这个"]);
    expect(await reopened.take("steer")).toMatchObject({ text: "先做这个" });
    expect(await reopened.take("steer")).toMatchObject({ text: "然后这个" });
    expect(await reopened.take("steer")).toBeNull();
    expect((await reopened.pending("followup"))[0].text).toBe("下轮再说");
  });

  it("坏文件按空队列起，不把垃圾注入模型", async () => {
    const inbox = createDurableInbox({ threadId: THREAD, storage: createMemoryInboxStorage("not json") });
    expect(await inbox.pending()).toEqual([]);
    await inbox.push("followup", "正常指令");
    expect((await inbox.pending())[0].text).toBe("正常指令");
  });

  it("remove / clear 落盘", async () => {
    const storage = createMemoryInboxStorage();
    const inbox = createDurableInbox({ threadId: THREAD, storage });
    const first = await inbox.push("steer", "a");
    expect(await inbox.remove(first.id)).toBe(true);
    expect(await inbox.remove(first.id)).toBe(false);
    await inbox.push("followup", "b");
    await inbox.clear();
    expect(await createDurableInbox({ threadId: THREAD, storage }).pending()).toEqual([]);
  });
});
