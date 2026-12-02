import { beforeEach, describe, expect, it } from "vitest";
import type { ThreadId } from "@heming/shared";
import { createDurableInboxForThread, createLocalStorageInboxStorage } from "./durableInboxBridge.js";

const threadId = "thread-inbox" as ThreadId;

describe("Durable Inbox 浏览器适配", () => {
  beforeEach(() => window.localStorage.clear());

  it("同一会话重启后仍能取到排队的意图，且双车道互不串味", async () => {
    const inbox = createDurableInboxForThread(threadId);
    await inbox.push("steer", "先别删那个文件");
    await inbox.push("followup", "下一轮跑测试");
    expect((await inbox.pending("steer")).map((i) => i.text)).toEqual(["先别删那个文件"]);
    expect((await inbox.pending("followup")).map((i) => i.text)).toEqual(["下一轮跑测试"]);

    const reopened = createDurableInboxForThread(threadId);
    expect((await reopened.take("steer"))?.text).toBe("先别删那个文件");
    expect((await reopened.pending("followup"))).toHaveLength(1);
  });

  it("坏数据按空队列起，不注入模型", async () => {
    window.localStorage.setItem("heming.inbox.v1:bad", "{not json");
    const inbox = createDurableInboxForThread("bad" as ThreadId);
    expect(await inbox.pending()).toEqual([]);
    await inbox.push("steer", "好数据");
    expect((await inbox.pending()).map((i) => i.text)).toEqual(["好数据"]);
  });

  it("无 window 时用内存兜底，绝不抛错", async () => {
    const storage = createLocalStorageInboxStorage("mem-only");
    await storage.write("[]");
    expect(await storage.read()).toBe("[]");
  });
});
