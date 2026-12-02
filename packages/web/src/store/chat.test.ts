import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type { Agent, Message, WsServerEvent } from "@heming/shared";
import { useChatStore } from "./chat.js";
import { fetchMessages, reencryptMessage, clearApiGetCacheForTests } from "../lib/api.js";
import { listAgents } from "../lib/agentsApi.js";

// 会话/消息接口走模块级 mock（其余导出保持真实）
vi.mock("../lib/api.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/api.js")>();
  return { ...actual, fetchMessages: vi.fn(), reencryptMessage: vi.fn() };
});
// loadAgentsRoster 走 listAgents：同款模块级 mock
vi.mock("../lib/agentsApi.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/agentsApi.js")>();
  return { ...actual, listAgents: vi.fn() };
});

const rosterA1: Agent = { id: "a1", owner_id: null, name: "和小鸣", avatar: null, description: "官方" };
const rosterA2: Agent = { id: "a2", owner_id: "u1", name: "架构师", avatar: null, description: "d" };

const msg = (id: string, text: string): Message => ({
  id,
  conversationId: "c1",
  senderType: "user",
  senderId: "u1",
  payload: { text },
  createdAt: "2026-10-13T00:00:00.000Z",
  enc: "plain",
});

const msgAt = (id: string, text: string, createdAt: string): Message => ({
  ...msg(id, text),
  createdAt,
});

// P2-2：GET 短缓存按用例隔离（store 的 fetchConversations/fetchWorkspaces 走真实 api 层）
beforeEach(() => clearApiGetCacheForTests());

describe("chat store", () => {
  beforeEach(() => {
    vi.clearAllMocks(); // 模块 mock（fetchMessages/listAgents）的调用历史逐例归零  beforeEach(() => {
    vi.clearAllMocks(); // 模块 mock（fetchMessages/listAgents）的调用历史逐例归零
    useChatStore.setState({
      conversations: [],
      messages: {},
      agentsRoster: [],
      messagesLoading: {},
      messagesError: {},
      streaming: {},
      streamOwner: {},
      openHandler: null,
      plainById: {},
      pendingE2e: {},
      workspaceReady: false,
      workspaceError: null,
    });
  });

  afterEach(() => {
    vi.useRealTimers(); // agent_error 自清用例即便断言失败也不把假时钟泄漏到后续
  });

  it("appendMessage 追加消息", () => {
    useChatStore.getState().appendMessage(msg("m1", "一"));
    useChatStore.getState().appendMessage(msg("m2", "二"));
    const list = useChatStore.getState().messages["c1"];
    expect(list?.map((m) => m.id)).toEqual(["m1", "m2"]);
  });

  it("appendMessage 对相同 id 去重（重连重放）", () => {
    useChatStore.getState().appendMessage(msg("m1", "一"));
    useChatStore.getState().appendMessage(msg("m1", "一改"));
    expect(useChatStore.getState().messages["c1"]).toHaveLength(1);
  });

  it("setMessages 合并历史：fetch 期间已入列的新消息不被覆盖", () => {
    // 交错：历史响应落定前，message_new 已经 appendMessage 入列
    useChatStore.getState().appendMessage(msgAt("mNew", "新", "2026-10-13T00:00:05.000Z"));
    useChatStore.getState().setMessages("c1", [
      msgAt("m1", "历史1", "2026-10-13T00:00:01.000Z"),
      msgAt("m2", "历史2", "2026-10-13T00:00:02.000Z"),
    ]);
    const ids = useChatStore.getState().messages["c1"].map((m) => m.id);
    expect(ids).toEqual(["m1", "m2", "mNew"]);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("setMessages 与本地同 id 去重（历史快照与广播交错）", () => {
    useChatStore.getState().appendMessage(msgAt("m1", "本地", "2026-10-13T00:00:01.000Z"));
    useChatStore.getState().setMessages("c1", [
      msgAt("m1", "历史", "2026-10-13T00:00:01.000Z"),
      msgAt("m2", "历史2", "2026-10-13T00:00:02.000Z"),
    ]);
    const ids = useChatStore.getState().messages["c1"].map((m) => m.id);
    expect(ids).toEqual(["m1", "m2"]);
  });

  it("setMessages 本地独有消息按 createdAt 插入历史中间", () => {
    useChatStore.getState().setMessages("c1", [
      msgAt("m1", "历史1", "2026-10-13T00:00:01.000Z"),
      msgAt("m3", "历史3", "2026-10-13T00:00:03.000Z"),
    ]);
    useChatStore.getState().appendMessage(msgAt("m2", "迟到", "2026-10-13T00:00:02.000Z"));
    useChatStore.getState().setMessages("c1", [
      msgAt("m1", "历史1", "2026-10-13T00:00:01.000Z"),
      msgAt("m3", "历史3", "2026-10-13T00:00:03.000Z"),
    ]);
    const ids = useChatStore.getState().messages["c1"].map((m) => m.id);
    expect(ids).toEqual(["m1", "m2", "m3"]);
  });

  it("loadWorkspace 首帧失败：写 workspaceError 并把 rejection 交回调用方", async () => {
    // 走真实 fetch 层：api 模块的 mock 只替换 `api` 导出，
    // fetchConversations 内部用的还是模块内绑定的真 api，所以拦 fetch 才管用
    const spy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("网络中断"));
    await expect(useChatStore.getState().loadWorkspace()).rejects.toThrow("网络中断");
    spy.mockRestore();
    const s = useChatStore.getState();
    expect(s.workspaceReady).toBe(false);
    expect(s.workspaceError).toBe("网络中断");
  });

  it("loadWorkspace 成功后置 ready 并清空错误；后台刷新再失败不推翻已就绪", async () => {
    const json = (body: unknown, status = 200) =>
      Promise.resolve(
        new Response(JSON.stringify(body), {
          status,
          headers: { "Content-Type": "application/json" },
        }),
      );
    let fail = false;
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
      if (fail) return Promise.reject(new Error("网关超时"));
      const url = String(input);
      if (url.startsWith("/api/conversations")) return json([]);
      if (url === "/api/friends") return json([]);
      if (url === "/api/friends/requests") return json([]);
      return json({ error: "not found" }, 404);
    });
    await useChatStore.getState().loadWorkspace();
    expect(useChatStore.getState().workspaceReady).toBe(true);
    expect(useChatStore.getState().workspaceError).toBeNull();

    fail = true;
    await expect(useChatStore.getState().loadWorkspace()).rejects.toThrow("网关超时");
    spy.mockRestore();
    // 已经拿到过数据就不该把整页打回重试态：旧列表继续可用，错误也不上报
    const s = useChatStore.getState();
    expect(s.workspaceReady).toBe(true);
    expect(s.workspaceError).toBeNull();
  });

  it("loadWorkspace 并发调用合并为一次请求（P2-2）", async () => {
    const spy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify([]), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    await Promise.all([
      useChatStore.getState().loadWorkspace(),
      useChatStore.getState().loadWorkspace(),
    ]);
    expect(spy).toHaveBeenCalledTimes(1);
    spy.mockRestore();
  });

  it("loadAgentsRoster：GET /api/agents 全量入册", async () => {
    vi.mocked(listAgents).mockResolvedValue([rosterA1, rosterA2]);
    await useChatStore.getState().loadAgentsRoster();
    expect(listAgents).toHaveBeenCalledTimes(1);
    expect(useChatStore.getState().agentsRoster.map((a) => a.id)).toEqual(["a1", "a2"]);
    expect(useChatStore.getState().agentsRoster[0].description).toBe("官方");
  });

  it("loadMessages 失败：自己吞异常、落 messagesError、loading 归 false（不再 unhandled）", async () => {
    vi.mocked(fetchMessages).mockRejectedValue(new Error("网络中断"));
    // 不 reject：调用方（ChatPage 挂载 effect / fetchHistory）不再产生 unhandled rejection
    await expect(useChatStore.getState().loadMessages("c1")).resolves.toEqual([]);
    const s = useChatStore.getState();
    expect(s.messagesError.c1).toBe("网络中断");
    expect(s.messagesLoading.c1).toBe(false);
  });

  it("loadMessages 成功：清空上次错误并结束 loading", async () => {
    useChatStore.setState({ messagesError: { c1: "旧错误" } });
    vi.mocked(fetchMessages).mockResolvedValue([msg("m1", "一")]);
    await useChatStore.getState().loadMessages("c1");
    const s = useChatStore.getState();
    expect(s.messagesError.c1).toBeNull();
    expect(s.messagesLoading.c1).toBe(false);
    expect(s.messages.c1?.map((m) => m.id)).toEqual(["m1"]);
  });

  it("转录落盘带 steps：历史回放读回交错时间线，且写第二条不抹掉第一条的 steps", async () => {
    const steps = [
      { kind: "think" as const, text: "先想" },
      { kind: "tool" as const, toolId: "t1" },
      { kind: "think" as const, text: "再做" },
    ];
    const tools = [
      { id: "t1", name: "read", args: "{}", status: "ok" as const, startedAt: 1, result: "done" },
    ];
    useChatStore.getState().recordTranscript("c1", "m1", { thinking: "思考", tools, steps });

    // 读盘读回的条目必须含 steps（之前漏传，交错时间线塌成「思考在上、工具在下」）
    vi.mocked(fetchMessages).mockResolvedValue([msg("m1", "一")]);
    const list = await useChatStore.getState().loadMessages("c1");
    expect((list[0] as { steps?: typeof steps }).steps).toEqual(steps);

    // 写第二条时 read→write 合并，不能把第一条的 steps 抹掉
    useChatStore.getState().recordTranscript("c1", "m2", { thinking: "第二条" });
    const raw = JSON.parse(localStorage.getItem("heming.transcript.c1") ?? "[]");
    expect(raw.find((x: { id: string }) => x.id === "m1").steps).toEqual(steps);
  });

  // —— d.300：断线重连后的对齐（resyncMessages）——

  describe("resyncMessages：断线回来对一次齐（d.300）", () => {
    const ids = (convId = "c1") => useChatStore.getState().messages[convId]?.map((m) => m.id) ?? [];

    it("服务端已经删掉的几条会被摘掉，并给出摘掉的数量", async () => {
      useChatStore.setState({
        messages: {
          c1: [
            msgAt("m1", "一", "2026-10-13T00:00:01.000Z"),
            msgAt("m2", "二", "2026-10-13T00:00:02.000Z"),
            msgAt("m3", "三", "2026-10-13T00:00:03.000Z"),
          ],
        },
      });
      vi.mocked(fetchMessages).mockResolvedValue([
        msgAt("m1", "一", "2026-10-13T00:00:01.000Z"),
        msgAt("m3", "三", "2026-10-13T00:00:03.000Z"),
      ]);

      const res = await useChatStore.getState().resyncMessages("c1");

      expect(res).toEqual({ ok: true, removed: 1, kept: 0 });
      expect(ids()).toEqual(["m1", "m3"]);
    });

    it("拉取期间刚到的消息留下，不算「服务端没有」", async () => {
      useChatStore.setState({
        messages: { c1: [msgAt("m1", "一", "2026-10-13T00:00:01.000Z")] },
      });
      let release: (() => void) | undefined;
      vi.mocked(fetchMessages).mockImplementation(
        () =>
          new Promise((resolve) => {
            release = () => resolve([msgAt("m1", "一", "2026-10-13T00:00:01.000Z")]);
          }),
      );

      const pending = useChatStore.getState().resyncMessages("c1");
      // fetch 还没回来时来了一条新回复（WS 帧）
      useChatStore.getState().appendMessage(msgAt("m9", "刚答完", "2026-10-13T00:00:09.000Z"));
      release?.();
      const res = await pending;

      expect(res).toEqual({ ok: true, removed: 0, kept: 1 });
      expect(ids()).toEqual(["m1", "m9"]);
    });

    it("本来就一致：removed/kept 都是 0，且不重写列表（引用不变）", async () => {
      useChatStore.setState({
        messages: { c1: [msgAt("m1", "一", "2026-10-13T00:00:01.000Z")] },
      });
      const before = useChatStore.getState().messages;
      vi.mocked(fetchMessages).mockResolvedValue([msgAt("m1", "一", "2026-10-13T00:00:01.000Z")]);

      const res = await useChatStore.getState().resyncMessages("c1");

      expect(res).toEqual({ ok: true, removed: 0, kept: 0 });
      expect(useChatStore.getState().messages).toBe(before);
    });

    it("拉取失败：ok=false、本地一条不动、也不写 messagesError（重连失败不该显示「加载失败」）", async () => {
      useChatStore.setState({
        messages: {
          c1: [
            msgAt("m1", "一", "2026-10-13T00:00:01.000Z"),
            msgAt("m2", "二", "2026-10-13T00:00:02.000Z"),
          ],
        },
      });
      vi.mocked(fetchMessages).mockRejectedValue(new Error("断线"));

      const res = await useChatStore.getState().resyncMessages("c1");

      expect(res).toEqual({ ok: false, removed: 0, kept: 0 });
      expect(ids()).toEqual(["m1", "m2"]);
      expect(useChatStore.getState().messagesError["c1"]).toBeUndefined();
    });

    it("alive 为假（已切会话/卸载）：不写 store，返回 ok=false", async () => {
      useChatStore.setState({
        messages: {
          c1: [
            msgAt("m1", "一", "2026-10-13T00:00:01.000Z"),
            msgAt("m2", "二", "2026-10-13T00:00:02.000Z"),
          ],
        },
      });
      vi.mocked(fetchMessages).mockResolvedValue([msgAt("m1", "一", "2026-10-13T00:00:01.000Z")]);

      const res = await useChatStore.getState().resyncMessages("c1", () => false);

      expect(res).toEqual({ ok: false, removed: 0, kept: 0 });
      expect(ids()).toEqual(["m1", "m2"]);
    });
  });

  // —— M3 Task 8：流式管道收口（streaming/streamOwner/onWsEvent）——

  const chunk = (streamId: string, text: string): WsServerEvent => ({
    type: "agent_chunk",
    conversationId: "c1",
    agentId: "a1",
    streamId,
    text,
  });

  it("upsertStream 首帧建项（默认值补齐）、后续 patch 合并；removeStream 移除", () => {
    useChatStore
      .getState()
      .upsertStream("s1", { agentId: "a1", conversationId: "c1", text: "你", status: "streaming" });
    expect(useChatStore.getState().streaming["s1"]).toEqual({
      agentId: "a1",
      conversationId: "c1",
      text: "你",
      status: "streaming",
      lastAt: expect.any(Number), // Task 7 watchdog：写入即打时间戳
    });
    // 合并：不带 text 的 patch 保留已累积文本
    useChatStore
      .getState()
      .upsertStream("s1", { agentId: "a1", conversationId: "c1", status: "error", errorMessage: "HTTP 401" });
    expect(useChatStore.getState().streaming["s1"]).toMatchObject({
      text: "你",
      status: "error",
      errorMessage: "HTTP 401",
    });
    useChatStore.getState().removeStream("s1");
    expect(useChatStore.getState().streaming["s1"]).toBeUndefined();
  });

  it("onWsEvent agent_chunk：本机流（已标 owner）跳过不重复累积，他机流按 text 累加", () => {
    useChatStore.getState().markStreamOwner("mine");
    useChatStore.getState().onWsEvent(chunk("mine", "你"));
    expect(useChatStore.getState().streaming["mine"]).toBeUndefined(); // 触发端已本地累积

    useChatStore.getState().onWsEvent(chunk("other", "你"));
    useChatStore.getState().onWsEvent(chunk("other", "好"));
    expect(useChatStore.getState().streaming["other"]).toEqual({
      agentId: "a1",
      conversationId: "c1",
      text: "你好",
      status: "streaming",
      lastAt: expect.any(Number), // chunk 累积时刷新
    });
  });

  it("onWsEvent message_new：带 streamId 移除 streaming 项，不带则不动", () => {
    useChatStore
      .getState()
      .upsertStream("s1", { agentId: "a1", conversationId: "c1", text: "你", status: "streaming" });
    const m = { ...msg("m1", "你好"), senderType: "agent" as const, senderId: "a1" };
    useChatStore.getState().onWsEvent({ type: "message_new", message: m });
    expect(useChatStore.getState().streaming["s1"]).toBeDefined(); // 普通消息不误删
    useChatStore.getState().onWsEvent({ type: "message_new", message: m, streamId: "s1" });
    expect(useChatStore.getState().streaming["s1"]).toBeUndefined();
  });

  it("onWsEvent messages_deleted：按 id 摘掉本地镜像，只动那条会话（d.298）", () => {
    useChatStore.getState().setMessages("c1", [
      msgAt("m1", "第一句", "2026-10-13T00:00:01.000Z"),
      msgAt("m2", "答一句", "2026-10-13T00:00:02.000Z"),
      msgAt("m3", "第二句", "2026-10-13T00:00:03.000Z"),
    ]);
    useChatStore.getState().setMessages("c2", [msgAt("x1", "别的会话", "2026-10-13T00:00:01.000Z")]);

    useChatStore.getState().onWsEvent({ type: "messages_deleted", conversationId: "c1", ids: ["m2", "m3"] });

    expect(useChatStore.getState().messages["c1"].map((m) => m.id)).toEqual(["m1"]);
    expect(useChatStore.getState().messages["c2"].map((m) => m.id)).toEqual(["x1"]);
    // 幂等：同一条广播重放一次不该出错，也不该把剩下的删掉
    useChatStore.getState().onWsEvent({ type: "messages_deleted", conversationId: "c1", ids: ["m2"] });
    expect(useChatStore.getState().messages["c1"].map((m) => m.id)).toEqual(["m1"]);
  });

  it("onWsEvent agent_error：本机流置 error 保留供重试，他机流短暂显示后自清", () => {
    vi.useFakeTimers();
    useChatStore.getState().markStreamOwner("mine");
    useChatStore
      .getState()
      .upsertStream("mine", { agentId: "a1", conversationId: "c1", text: "半", status: "streaming" });
    useChatStore
      .getState()
      .upsertStream("his", { agentId: "a2", conversationId: "c1", text: "半", status: "streaming" });

    const err = (streamId: string, agentId: string): WsServerEvent => ({
      type: "agent_error",
      conversationId: "c1",
      agentId,
      streamId,
      code: "provider_error",
      message: "HTTP 401",
    });
    useChatStore.getState().onWsEvent(err("mine", "a1"));
    useChatStore.getState().onWsEvent(err("his", "a2"));

    expect(useChatStore.getState().streaming["mine"]).toMatchObject({
      status: "error",
      errorMessage: "HTTP 401",
      text: "半",
    });
    expect(useChatStore.getState().streaming["his"]).toMatchObject({ status: "error" });

    vi.advanceTimersByTime(6000);
    expect(useChatStore.getState().streaming["his"]).toBeUndefined(); // 他机流自清
    expect(useChatStore.getState().streaming["mine"]).toBeDefined(); // 本机流保留（重试入口）
  });

  it("I1 clearStreamsForConversation：只清本 convId 的 streaming 项与其 streamOwner 键", () => {
    useChatStore.getState().markStreamOwner("mine-c1");
    useChatStore.getState().markStreamOwner("his-c2");
    useChatStore
      .getState()
      .upsertStream("mine-c1", { agentId: "a1", conversationId: "c1", text: "半", status: "streaming" });
    useChatStore
      .getState()
      .upsertStream("his-c2", { agentId: "a2", conversationId: "c2", text: "别处", status: "streaming" });

    useChatStore.getState().clearStreamsForConversation("c1");

    const st = useChatStore.getState();
    expect(Object.keys(st.streaming)).toEqual(["his-c2"]); // 本会话孤儿清空
    expect(st.streamOwner).toEqual({ "his-c2": true }); // 归属键同步清；他会话不受影响
    // 幂等：再清一次无副作用
    useChatStore.getState().clearStreamsForConversation("c1");
    expect(Object.keys(useChatStore.getState().streaming)).toEqual(["his-c2"]);
  });

  // —— 二期 IM Task 7：他机流 watchdog（长时间无收尾 → error 行供手动重试）——

  it("sweepStaleStreams：超时流置 error，新鲜流与已完成流不动", () => {
    const now = 1_000_000;
    useChatStore.setState({
      streaming: {
        stale: { conversationId: "c1", agentId: "a1", text: "x", status: "streaming", lastAt: now - 61_000 },
        fresh: { conversationId: "c1", agentId: "a1", text: "y", status: "streaming", lastAt: now - 5_000 },
        done: { conversationId: "c1", agentId: "a1", text: "z", status: "done", lastAt: now - 99_000 },
      } as never,
      streamOwner: {},
    });
    useChatStore.getState().sweepStaleStreams(now);
    const st = useChatStore.getState().streaming;
    expect(st.stale.status).toBe("error");
    expect(st.stale.errorMessage).toBe("长时间无响应，生成可能已中断");
    expect(st.fresh.status).toBe("streaming"); // 阈值内不动
    expect(st.done.status).toBe("done"); // 非 streaming 状态一律不动
  });

  // —— 心跳：工具长时间执行/等审批期间刷新 lastAt，别把「在跑」写成「可能已中断」——

  it("touchStream：心跳刷新后看门狗不再把这条流判成卡死", () => {
    const now = 1_000_000;
    useChatStore.setState({
      streaming: {
        live: { conversationId: "c1", agentId: "a1", text: "x", status: "streaming", lastAt: now - 61_000 },
      } as never,
      streamOwner: {},
    });
    // 没心跳：61 秒没动静，看门狗判卡死。
    useChatStore.getState().sweepStaleStreams(now);
    expect(useChatStore.getState().streaming.live.status).toBe("error");

    // 有心跳：工具还在跑，lastAt 被推到当下，看门狗不动它。
    useChatStore.setState({
      streaming: {
        live: { conversationId: "c1", agentId: "a1", text: "x", status: "streaming", lastAt: now - 61_000 },
      } as never,
    });
    useChatStore.getState().touchStream("live", now);
    expect(useChatStore.getState().streaming.live.lastAt).toBe(now);
    useChatStore.getState().sweepStaleStreams(now);
    expect(useChatStore.getState().streaming.live.status).toBe("streaming");
  });

  it("touchStream：未知 id、已收口的流、时间不往前都不写（不复活已结束的气泡）", () => {
    const now = 1_000_000;
    useChatStore.setState({
      streaming: {
        done: { conversationId: "c1", agentId: "a1", text: "z", status: "done", lastAt: now - 9_000 },
      } as never,
    });
    const before = useChatStore.getState().streaming;
    useChatStore.getState().touchStream("missing", now); // 不炸
    useChatStore.getState().touchStream("done", now); // 已收口：不复活
    expect(useChatStore.getState().streaming).toBe(before);

    useChatStore.setState({
      streaming: {
        live: { conversationId: "c1", agentId: "a1", text: "x", status: "streaming", lastAt: now },
      } as never,
    });
    const fresh = useChatStore.getState().streaming;
    useChatStore.getState().touchStream("live", now - 1_000); // 时间不往前：不写
    expect(useChatStore.getState().streaming).toBe(fresh);
  });
  it("sweepStaleStreams：无过期流时不动引用（不触发多余的重渲染）", () => {
    useChatStore.setState({
      streaming: {
        fresh: { conversationId: "c1", agentId: "a1", text: "y", status: "streaming", lastAt: 999_000 },
      } as never,
      streamOwner: {},
    });
    const before = useChatStore.getState().streaming;
    useChatStore.getState().sweepStaleStreams(1_000_000);
    expect(useChatStore.getState().streaming).toBe(before); // 未变更则保持同引用
  });

  it("onWsEvent agent_chunk：他机流每次累积都刷新 lastAt（watchdog 依据）", () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    useChatStore.getState().onWsEvent(chunk("s1", "你"));
    expect(useChatStore.getState().streaming["s1"].lastAt).toBe(10_000);
    vi.setSystemTime(25_000);
    useChatStore.getState().onWsEvent(chunk("s1", "好"));
    expect(useChatStore.getState().streaming["s1"].lastAt).toBe(25_000); // 合并时刷新
  });

  // —— Task 7 评审修复：他机流自清 + 恢复流清 errorMessage ——

  it("sweepStaleStreams：他机流（非本机触发）过期项置 error 后短暂显示即自清", () => {
    vi.useFakeTimers();
    const now = 1_000_000;
    useChatStore.setState({
      streaming: {
        remote: { conversationId: "c1", agentId: "a1", text: "x", status: "streaming", lastAt: now - 61_000 },
      } as never,
      streamOwner: {},
    });
    useChatStore.getState().sweepStaleStreams(now);
    expect(useChatStore.getState().streaming.remote.status).toBe("error");
    vi.advanceTimersByTime(6000); // REMOTE_ERROR_TTL_MS
    expect(useChatStore.getState().streaming.remote).toBeUndefined(); // 与 agent_error 同款自清
  });

  it("sweepStaleStreams：本机流（owner）过期项置 error 后保留，不自清", () => {
    vi.useFakeTimers();
    const now = 1_000_000;
    useChatStore.setState({
      streaming: {
        mine: { conversationId: "c1", agentId: "a1", text: "x", status: "streaming", lastAt: now - 61_000 },
      } as never,
      streamOwner: { mine: true },
    });
    useChatStore.getState().sweepStaleStreams(now);
    expect(useChatStore.getState().streaming.mine.status).toBe("error");
    vi.advanceTimersByTime(60_000);
    expect(useChatStore.getState().streaming.mine).toBeDefined(); // 保留供手动重试
  });

  it("onWsEvent agent_chunk：恢复流回到 streaming 并清掉残留 errorMessage（watchdog 误报自愈）", () => {
    useChatStore.setState({
      streaming: {
        s1: {
          conversationId: "c1",
          agentId: "a1",
          text: "半",
          status: "error",
          errorMessage: "长时间无响应，生成可能已中断",
          lastAt: 0,
        },
      } as never,
      streamOwner: {},
    });
    useChatStore.getState().onWsEvent(chunk("s1", "续"));
    const s = useChatStore.getState().streaming["s1"];
    expect(s.status).toBe("streaming");
    expect(s.errorMessage).toBeUndefined(); // 显式清（否则合并会留旧值）
    expect(s.text).toBe("半续");
  });

  // —— E2E Task 4：收信解密注入（setOpenHandler）· agent chunk 密文 · 存量自迁移 ——

  /** e2e 信封消息固件：enc=e2e + 信封四件套（内容在 cipher，payload 恒空——服务端形态）。 */
  const e2eMsg = (id: string, over: Partial<Message> = {}): Message => ({
    ...msg(id, ""),
    enc: "e2e",
    cipher: "Q2lwaGVy",
    chainKid: "kid-1",
    n: 1,
    ...over,
  });

  /** 冲刷 appendMessage → handler 的异步链（void promise + .then 应用）。 */
  const flush = () => new Promise((r) => setTimeout(r, 0));

  it("setOpenHandler：e2e message_new 经 handler 解密后以明文形态入列", async () => {
    const handler = vi.fn(async (_env: { id: string }) => ({
      status: "ok" as const,
      plain: { kind: "text" as const, text: "解密后的正文" },
    }));
    useChatStore.getState().setOpenHandler(handler);

    useChatStore.getState().appendMessage(e2eMsg("m1"));
    await flush();

    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler.mock.calls[0][0]).toMatchObject({
      conversationId: "c1",
      id: "m1",
      cipher: "Q2lwaGVy",
      chainKid: "kid-1",
      n: 1,
      senderId: "u1",
    });
    const list = useChatStore.getState().messages.c1!;
    expect(list).toHaveLength(1);
    expect(list[0].payload.text).toBe("解密后的正文");
    expect(list[0].enc).toBe("e2e"); // 形态仍标信封（plain 自迁移扫描依赖 enc 判别）
    expect(useChatStore.getState().plainById.c1!.m1.kind).toBe("text");
    expect(useChatStore.getState().pendingE2e.c1 ?? []).toHaveLength(0);
  });

  it("defer 挂起出占位与 pending；chaindist 解开后自动重试补齐内容", async () => {
    let opened = false;
    const handler = vi.fn(async (env: { id: string }) => {
      if (env.id === "m-chain") {
        opened = true;
        return {
          status: "ok" as const,
          plain: { kind: "chaindist" as const, dist: { kid: "k1", ck: "c-k", n: 0, createdAt: 1 } },
        };
      }
      if (opened) return { status: "ok" as const, plain: { kind: "text" as const, text: "补发内容" } };
      return { status: "defer" as const };
    });
    useChatStore.getState().setOpenHandler(handler);

    useChatStore.getState().appendMessage(e2eMsg("m1"));
    await flush();
    // 挂起：占位入列（渲染层按「enc=e2e 且无明文」显示无法解密）+ pending 登记
    expect(useChatStore.getState().messages.c1!).toHaveLength(1);
    expect(useChatStore.getState().messages.c1![0].payload.text).toBe("");
    expect(useChatStore.getState().pendingE2e.c1).toEqual(["m1"]);

    // chaindist 到达 → handler 解开（接线层在此 await sweepDeferred）→ 自动重试 pending
    useChatStore.getState().appendMessage(e2eMsg("m-chain", { n: 0 }));
    await flush();

    const list = useChatStore.getState().messages.c1!;
    expect(list).toHaveLength(1); // chaindist 不入列（控制消息）
    expect(list[0].id).toBe("m1");
    expect(list[0].payload.text).toBe("补发内容"); // 占位被明文替换
    expect(useChatStore.getState().plainById.c1!.m1.kind).toBe("text");
    expect(useChatStore.getState().pendingE2e.c1 ?? []).toHaveLength(0);
    expect(handler.mock.calls.map((c) => c[0].id)).toEqual(["m1", "m-chain", "m1"]);
  });

  it("解不开（failed）→ 占位入列且不进 pending；skip → 完全不入列", async () => {
    const handler = vi.fn(async (env: { id: string }) => {
      if (env.id === "m-bad") return { status: "failed" as const };
      return { status: "skip" as const };
    });
    useChatStore.getState().setOpenHandler(handler);

    useChatStore.getState().appendMessage(e2eMsg("m-bad"));
    useChatStore.getState().appendMessage(e2eMsg("m-skip"));
    await flush();

    const ids = useChatStore.getState().messages.c1!.map((m) => m.id);
    expect(ids).toEqual(["m-bad"]); // failed → 占位；skip → 丢弃
    expect(useChatStore.getState().plainById.c1?.["m-bad"]).toBeUndefined(); // 无明文 → 渲染层「无法解密」
    expect(useChatStore.getState().pendingE2e.c1 ?? []).toHaveLength(0); // 永久失败不挂 pending
    expect(ids).not.toContain("m-skip");
  });

  it("agent_chunk 密文：解密成功累积进打字机；失败/无 handler 跳过该片不崩", async () => {
    let mode: "ok" | "fail" = "ok";
    const handler = vi.fn(
      async (_env: { id: string }, _ctx?: { streamId: string; kind?: string; index?: number }) =>
        mode === "ok"
          ? ({ status: "ok" as const, plain: { kind: "chunk" as const, text: "你" } })
          : ({ status: "failed" as const }),
    );
    useChatStore.getState().setOpenHandler(handler);

    useChatStore.getState().onWsEvent({
      type: "agent_chunk",
      conversationId: "c1",
      agentId: "a1",
      streamId: "s9",
      text: "",
      cipher: "Q2lwaGVy",
      chainKid: "kid-1",
      n: 1,
      index: 0,
    });
    await flush();
    expect(useChatStore.getState().streaming["s9"]?.text).toBe("你");
    expect(handler.mock.calls[0][1]).toEqual({ kind: "chunk", streamId: "s9", index: 0 }); // AAD 上下文注入
    expect(handler.mock.calls[0][0]).toMatchObject({ chainKid: "kid-1", n: 1, cipher: "Q2lwaGVy" });

    // 解不开 → 跳过该片（流式容错：不崩、不追加乱码）
    mode = "fail";
    useChatStore.getState().onWsEvent({
      type: "agent_chunk",
      conversationId: "c1",
      agentId: "a1",
      streamId: "s9",
      text: "",
      cipher: "Q2lwaGVy2",
      chainKid: "kid-1",
      n: 2,
      index: 1,
    });
    await flush();
    expect(useChatStore.getState().streaming["s9"]?.text).toBe("你");
    expect(useChatStore.getState().streaming["s9"]?.status).toBe("streaming"); // 不置错、不抛

    // 无 handler（未注入）→ 同样静默跳过
    useChatStore.getState().setOpenHandler(null);
    useChatStore.getState().onWsEvent({
      type: "agent_chunk",
      conversationId: "c1",
      agentId: "a1",
      streamId: "s9",
      text: "",
      cipher: "Q2lwaGVy3",
      chainKid: "kid-1",
      n: 3,
      index: 2,
    });
    await flush();
    expect(useChatStore.getState().streaming["s9"]?.text).toBe("你");
  });

  it("loadMessages：信封经 handler 合并明文，chaindist/skip 过滤出列表，defer 留占位挂 pending", async () => {
    vi.mocked(fetchMessages).mockResolvedValue([
      msg("p1", "明文旧消息"),
      e2eMsg("e1"),
      e2eMsg("e2"),
      e2eMsg("e-chain"),
      e2eMsg("e-skip"),
    ]);
    const handler = vi.fn(async (env: { id: string }) => {
      if (env.id === "e1") return { status: "ok" as const, plain: { kind: "text" as const, text: "已解密" } };
      if (env.id === "e-chain")
        return {
          status: "ok" as const,
          plain: { kind: "chaindist" as const, dist: { kid: "k1", ck: "c-k", n: 0, createdAt: 1 } },
        };
      if (env.id === "e-skip") return { status: "skip" as const };
      return { status: "defer" as const };
    });
    useChatStore.getState().setOpenHandler(handler);

    const list = await useChatStore.getState().loadMessages("c1");
    expect(list.map((m) => m.id)).toEqual(["p1", "e1", "e2"]); // chaindist 与 skip 不进列表
    expect(list[1].payload.text).toBe("已解密");
    expect(list[2].payload.text).toBe(""); // defer 占位
    expect(useChatStore.getState().pendingE2e.c1).toEqual(["e2"]);
    expect(useChatStore.getState().plainById.c1!.e1.kind).toBe("text");
    // 与 store 状态一致（渲染面从 store 读）
    expect(useChatStore.getState().messages.c1!.map((m) => m.id)).toEqual(["p1", "e1", "e2"]);
  });

  it("migrateOwnPlain：本人 plain 消息封信封 PUT reencrypt（20/s 节流），他人/已 e2e 不动", async () => {
    useChatStore.setState({
      messages: {
        c1: [
          msg("mig-a", "旧明文一"), // senderId u1（本人）
          msg("mig-b", "旧明文二"),
          { ...msg("mig-o", "别人的明文"), senderId: "u2" },
          e2eMsg("mig-e"),
        ],
      },
    });
    const deps = {
      fetchPeerKeys: vi.fn(async () => null),
      sendRaw: vi.fn(),
      now: () => Date.now(),
    };
    const attempted = new Set<string>();

    // 节流断言取「相邻 PUT 的真实时间间隔 ≥45ms」：seal 是真 crypto（线程池回调），
    // 假时钟 advanceTimersByTimeAsync 驱不动它——用实测间隔锁 20/s 语义更稳。
    const putAt: number[] = [];
    vi.mocked(reencryptMessage).mockImplementation(async (id, body) => {
      putAt.push(Date.now());
      return { ...e2eMsg(id, { cipher: body.cipher, chainKid: body.chainKid, n: body.n }), payload: { text: "" } };
    });

    await useChatStore.getState().migrateOwnPlain("c1", ["u1", "u2"], deps, attempted, "u1");

    expect(reencryptMessage).toHaveBeenCalledTimes(2);
    expect(putAt.length).toBe(2);
    expect(putAt[1] - putAt[0]).toBeGreaterThanOrEqual(45); // 20/s 节流（50ms 间隔，容 5ms 抖动）

    const calls = vi.mocked(reencryptMessage).mock.calls;
    expect(calls.map((c) => c[0])).toEqual(["mig-a", "mig-b"]); // 他人 plain 与已 e2e 不重封
    const body = calls[0][1];
    expect(body.enc).toBe("e2e");
    expect(typeof body.cipher).toBe("string");
    expect(body.cipher.length).toBeGreaterThan(0); // 真 seal（非桩）产出的密文
    expect(typeof body.chainKid).toBe("string");
    expect(typeof body.n).toBe("number");
    // 成功后本地替换为 e2e 形态（服务端返回值）——明文已知，payload 就地回填不落占位
    const after = useChatStore.getState().messages.c1!.find((m) => m.id === "mig-a");
    expect(after!.enc).toBe("e2e");
    expect(after!.payload.text).toBe("旧明文一");
    expect(useChatStore.getState().plainById.c1!["mig-a"]).toMatchObject({ text: "旧明文一" });
    // attempted 去重：再跑一遍不重复 PUT
    await useChatStore.getState().migrateOwnPlain("c1", ["u1"], deps, attempted, "u1");
    expect(reencryptMessage).toHaveBeenCalledTimes(2);
  });

  it("agent_error 密文（fix I2）：解密得 message；解不开/无 handler 降级通用文案（code 保留）", async () => {
    let mode: "ok" | "fail" = "ok";
    const handler = vi.fn(
      async (_env: { id: string }, _ctx?: { streamId: string; kind?: string; index?: number }) =>
        mode === "ok"
          ? ({ status: "ok" as const, plain: { kind: "error" as const, text: "供应商 401 bad key" } })
          : ({ status: "failed" as const }),
    );
    useChatStore.getState().setOpenHandler(handler);

    useChatStore.getState().onWsEvent({
      type: "agent_error",
      conversationId: "c1",
      agentId: "a1",
      streamId: "sE1",
      code: "provider_error",
      message: "",
      cipher: "Qw==",
      chainKid: "kid-1",
      n: 1,
    });
    await flush();
    expect(useChatStore.getState().streaming["sE1"]).toMatchObject({
      status: "error",
      errorMessage: "供应商 401 bad key", // 密文解开的错误正文
    });
    expect(handler.mock.calls[0][1]).toEqual({ kind: "error", streamId: "sE1" }); // AAD 上下文

    // 解不开 → 通用降级文案（不显示密文乱码、不崩），code 语义保留
    mode = "fail";
    useChatStore.getState().onWsEvent({
      type: "agent_error",
      conversationId: "c1",
      agentId: "a1",
      streamId: "sE2",
      code: "provider_error",
      message: "",
      cipher: "Qw==2",
      chainKid: "kid-1",
      n: 2,
    });
    await flush();
    expect(useChatStore.getState().streaming["sE2"]).toMatchObject({
      status: "error",
      errorMessage: "生成出错（内容无法解密）",
    });

    // 无 handler → 同样降级（绝不把密文当正文显示）
    useChatStore.getState().setOpenHandler(null);
    useChatStore.getState().onWsEvent({
      type: "agent_error",
      conversationId: "c1",
      agentId: "a1",
      streamId: "sE3",
      code: "aborted",
      message: "",
      cipher: "Qw==3",
      chainKid: "kid-1",
      n: 3,
    });
    await flush();
    expect(useChatStore.getState().streaming["sE3"]).toMatchObject({
      status: "error",
      errorMessage: "生成出错（内容无法解密）",
    });

    // 明文 legacy 路径不变（服务端自产 forbidden / 旧端）
    useChatStore.getState().onWsEvent({
      type: "agent_error",
      conversationId: "c1",
      agentId: "a1",
      streamId: "sE4",
      code: "forbidden",
      message: "not a member",
    });
    await flush();
    expect(useChatStore.getState().streaming["sE4"]?.errorMessage).toBe("not a member");
  });
});

describe("chat store · 会话标题（d.128）", () => {
  beforeEach(() => {
    useChatStore.setState({
      conversations: [
        {
          id: "c1",
          type: "agent",
          agent: { id: "a1", owner_id: null, name: "和小鸣", avatar: null, description: "" },
          unreadCount: 0,
          lastMessageAt: null,
        },
      ] as never,
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("renameConversation：PATCH 成功后只替换这一条的 title（不整表刷新）", async () => {
    const spy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({
          id: "c1",
          type: "agent",
          agent: { id: "a1", owner_id: null, name: "和小鸣", avatar: null, description: "" },
          unreadCount: 0,
          title: "周报整理",
          lastMessageAt: null,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    await useChatStore.getState().renameConversation("c1", "周报整理");
    expect(spy).toHaveBeenCalledWith("/api/conversations/c1", expect.objectContaining({ method: "PATCH" }));
    expect(useChatStore.getState().conversations[0].title).toBe("周报整理");
  });

  it("renameConversation：接口失败时抛错、本地标题不变", async () => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("网络中断"));
    await expect(useChatStore.getState().renameConversation("c1", "x")).rejects.toThrow();
    expect(useChatStore.getState().conversations[0].title).toBeUndefined();
  });

  it("renameConversation：空串清除标题，本地旧标题跟着抹掉（服务端响应无 title 字段）", async () => {
    // 先放一个带标题的本地会话
    useChatStore.setState({
      conversations: [
        {
          id: "c1",
          type: "agent",
          agent: { id: "a1", owner_id: null, name: "和小鸣", avatar: null, description: "" },
          unreadCount: 0,
          title: "旧标题",
          lastMessageAt: null,
        },
      ] as never,
    });
    // 服务端清除后响应里没有 title 字段（store.ts: else delete conv.title）
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({
          id: "c1",
          type: "agent",
          agent: { id: "a1", owner_id: null, name: "和小鸣", avatar: null, description: "" },
          unreadCount: 0,
          lastMessageAt: null,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    await useChatStore.getState().renameConversation("c1", "");
    expect(useChatStore.getState().conversations[0].title).toBeUndefined();
  });
});

describe("chat store · 删除会话（d.128）", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("deleteConversation：DELETE 成功后移除会话与缓存消息", async () => {
    useChatStore.setState({
      conversations: [
        {
          id: "c1",
          type: "agent",
          agent: { id: "a1", owner_id: null, name: "和小鸣", avatar: null, description: "" },
          unreadCount: 0,
          lastMessageAt: null,
        },
      ] as never,
      messages: { c1: [msg("m1", "你好")] } as never,
    });
    localStorage.setItem("heming.transcript.c1", JSON.stringify([{ id: "m1", thinking: "旧思考" }]));
    useChatStore.setState({
      streaming: {
        s1: {
          agentId: "a1",
          conversationId: "c1",
          text: "半截",
          reasoning: "",
          tools: [],
          status: "running",
          startedAt: Date.now(),
        },
      } as never,
      streamOwner: { s1: true } as never,
    });
    const spy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 204 }));
    await useChatStore.getState().deleteConversation("c1");
    expect(spy).toHaveBeenCalledWith("/api/conversations/c1", expect.objectContaining({ method: "DELETE" }));
    expect(useChatStore.getState().conversations).toEqual([]);
    expect(useChatStore.getState().messages.c1).toBeUndefined();
    // 本机会话级残留：转录缓存、该会话的打字机项与流归属
    expect(localStorage.getItem("heming.transcript.c1")).toBeNull();
    expect(useChatStore.getState().streaming).toEqual({});
    expect(useChatStore.getState().streamOwner).toEqual({});
  });

  it("deleteConversation：接口失败时抛错、本地不删（保证与服务端一致）", async () => {
    useChatStore.setState({
      conversations: [
        {
          id: "c2",
          type: "agent",
          agent: { id: "a1", owner_id: null, name: "和小鸣", avatar: null, description: "" },
          unreadCount: 0,
          lastMessageAt: null,
        },
      ] as never,
    });
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("网络中断"));
    await expect(useChatStore.getState().deleteConversation("c2")).rejects.toThrow();
    expect(useChatStore.getState().conversations).toHaveLength(1);
  });
});

describe("chat store · 会话分页（d.130）", () => {
  const conv = (id: string) => ({
    id,
    type: "agent",
    agent: { id: "a1", owner_id: null, name: "和小鸣", avatar: null, description: "" },
    unreadCount: 0,
    lastMessageAt: null,
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("loadMoreConversations：按 offset 续页、去重并维护 hasMore", async () => {
    useChatStore.setState({
      conversations: [conv("c1")] as never,
      conversationsHasMore: true,
      conversationsLoadingMore: false,
    });
    const spy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify([conv("c1"), conv("c2")]), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    await useChatStore.getState().loadMoreConversations();
    const url = String(spy.mock.calls[0][0]);
    expect(url).toContain("limit=30");
    expect(url).toContain("offset=1");
    expect(useChatStore.getState().conversations.map((c) => c.id)).toEqual(["c1", "c2"]);
    // 返回条数 < 页大小 → 没有更多
    expect(useChatStore.getState().conversationsHasMore).toBe(false);
  });

  it("没有更多/正在加载时 loadMoreConversations 是 no-op", async () => {
    const spy = vi.spyOn(globalThis, "fetch");
    useChatStore.setState({ conversations: [], conversationsHasMore: false });
    await useChatStore.getState().loadMoreConversations();
    expect(spy).not.toHaveBeenCalled();
  });
});

describe("中断收口不造空气泡（幽灵气泡 P0）", () => {
  it("finish 已入库后再收到 aborted 错误，不会新建一个空 text 的流项", () => {
    useChatStore.getState().markStreamOwner("s1");
    useChatStore
      .getState()
      .upsertStream("s1", { agentId: "a1", conversationId: "c1", text: "半句话", status: "streaming" });
    // 触发端先 finish(partial)：message_new 收走流项，正文入库
    useChatStore.getState().onWsEvent({
      type: "message_new",
      message: { ...msg("m2", "半句话"), senderType: "agent" as const, senderId: "a1" },
      streamId: "s1",
    });
    expect(useChatStore.getState().streaming["s1"]).toBeUndefined();
    // 随后补发的 aborted 不应该再造一个气泡
    useChatStore.getState().onWsEvent({
      type: "agent_error",
      conversationId: "c1",
      agentId: "a1",
      streamId: "s1",
      code: "aborted",
      message: "已中断，可继续生成",
    });
    expect(useChatStore.getState().streaming["s1"]).toBeUndefined();
  });

  it("没有 finish 过的本机流仍会显示错误行（provider_error 不受影响）", () => {
    useChatStore.getState().markStreamOwner("s2");
    useChatStore.getState().onWsEvent({
      type: "agent_error",
      conversationId: "c1",
      agentId: "a1",
      streamId: "s2",
      code: "provider_error",
      message: "HTTP 500",
    });
    expect(useChatStore.getState().streaming["s2"]).toMatchObject({
      status: "error",
      errorMessage: "HTTP 500",
    });
  });
});

describe("streamOwner 有回收窗口（不随会话长度单调上涨）", () => {
  afterEach(() => {
    vi.useRealTimers();
    useChatStore.setState({ streaming: {}, streamOwner: {} });
  });

  it("TTL 内保留（回声还能分类），超过 TTL 后键被清掉", () => {
    vi.useFakeTimers();
    useChatStore.getState().markStreamOwner("s9");
    useChatStore.getState().removeStream("s9");
    // 回声窗口内必须留着：finish 的 message_new 先到、agent_error 后到靠它判本机流
    vi.advanceTimersByTime(60_000);
    expect(useChatStore.getState().streamOwner["s9"]).toBe(true);
    vi.advanceTimersByTime(120_000);
    expect(useChatStore.getState().streamOwner["s9"]).toBeUndefined();
  });

  it("同一 id 又起流时不清（进行中的流不能被误删）", () => {
    vi.useFakeTimers();
    useChatStore.getState().markStreamOwner("s10");
    useChatStore.getState().removeStream("s10");
    useChatStore.getState().upsertStream("s10", {
      agentId: "a1",
      conversationId: "c1",
      text: "",
      status: "streaming",
      lastAt: Date.now(),
    });
    vi.advanceTimersByTime(120_000);
    expect(useChatStore.getState().streamOwner["s10"]).toBe(true);
  });
});

describe("chat store · 工作区（d.147.4.91.11）", () => {
  const wsList = [{ path: "D:/项目/和鸣", updatedAt: "2026-11-15T00:00:00.000Z" }];
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const convOf = (id: string, workspace?: string) => ({
    id,
    type: "agent",
    agent: { id: "a1", owner_id: null, name: "和鸣", avatar: null, description: "" },
    unreadCount: 0,
    lastMessageAt: null,
    ...(workspace ? { workspace } : {}),
  });

  beforeEach(() => {
    useChatStore.setState({ workspaces: [], conversations: [] });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("loadWorkspaces 成功时写入清单", async () => {
    const spy = vi.spyOn(globalThis, "fetch").mockResolvedValue(json(wsList));
    await useChatStore.getState().loadWorkspaces();
    expect(spy).toHaveBeenCalledWith("/api/workspaces", expect.anything());
    expect(useChatStore.getState().workspaces).toEqual(wsList);
  });

  it("loadWorkspaces 失败静默：不抛错，清单保持空", async () => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("网络中断"));
    await expect(useChatStore.getState().loadWorkspaces()).resolves.toBeUndefined();
    expect(useChatStore.getState().workspaces).toEqual([]);
  });

  it("moveConversation：PATCH 后就地更新这一条，不整表刷新", async () => {
    useChatStore.setState({ conversations: [convOf("c1"), convOf("c2", "D:/old")] as never });
    const spy = vi.spyOn(globalThis, "fetch").mockResolvedValue(json(convOf("c1", "D:/项目/和鸣")));
    await useChatStore.getState().moveConversation("c1", "D:/项目/和鸣");
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith(
      "/api/conversations/c1/workspace",
      expect.objectContaining({ method: "PATCH", body: JSON.stringify({ workspace: "D:/项目/和鸣" }) }),
    );
    const [first, second] = useChatStore.getState().conversations;
    expect(first.workspace).toBe("D:/项目/和鸣");
    expect(second.workspace).toBe("D:/old");
  });

  it("moveConversation 到未分组：workspace 清空", async () => {
    useChatStore.setState({ conversations: [convOf("c1", "D:/项目/和鸣")] as never });
    vi.spyOn(globalThis, "fetch").mockResolvedValue(json(convOf("c1")));
    await useChatStore.getState().moveConversation("c1", null);
    expect(useChatStore.getState().conversations[0].workspace).toBeUndefined();
  });

  it("addWorkspace 成功：POST 后刷新清单", async () => {
    let posted = false;
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
      if ((init as RequestInit | undefined)?.method === "POST") {
        posted = true;
        return json(wsList[0]);
      }
      return json(posted ? wsList : []);
    });
    await useChatStore.getState().addWorkspace("D:/项目/和鸣");
    expect(spy).toHaveBeenCalledWith("/api/workspaces", expect.objectContaining({ method: "POST" }));
    expect(useChatStore.getState().workspaces).toEqual(wsList);
  });

  it("addWorkspace 失败：抛出，但清单仍刷新一次", async () => {
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
      if ((init as RequestInit | undefined)?.method === "POST") return json({ error: "落库失败" }, 500);
      return json(wsList);
    });
    await expect(useChatStore.getState().addWorkspace("D:/项目/和鸣")).rejects.toThrow("落库失败");
    expect(spy).toHaveBeenCalledTimes(2);
    expect(useChatStore.getState().workspaces).toEqual(wsList);
  });

  it("removeWorkspace：DELETE 后刷新清单", async () => {
    useChatStore.setState({ workspaces: wsList });
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) =>
      (init as RequestInit | undefined)?.method === "DELETE" ? json(undefined) : json([]),
    );
    await useChatStore.getState().removeWorkspace("D:/项目/和鸣");
    expect(spy).toHaveBeenCalledWith(
      expect.stringContaining("/api/workspaces?path="),
      expect.objectContaining({ method: "DELETE" }),
    );
    expect(useChatStore.getState().workspaces).toEqual([]);
  });

  it("openAgent 把 workspace 透传给建会话接口", async () => {
    const conv = convOf("c9", "D:/项目/和鸣");
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
      const method = (init as RequestInit | undefined)?.method ?? "GET";
      return method === "POST" ? json(conv) : json([]);
    });
    const id = await useChatStore
      .getState()
      .openAgent("system-assistant", { fresh: true, workspace: "D:/项目/和鸣" });
    expect(id).toBe("c9");
    const post = spy.mock.calls.find(([, init]) => (init as RequestInit | undefined)?.method === "POST");
    expect(post).toBeDefined();
    expect(JSON.parse(String((post![1] as RequestInit).body))).toEqual({
      agentId: "system-assistant",
      fresh: true,
      workspace: "D:/项目/和鸣",
    });
  });
});
