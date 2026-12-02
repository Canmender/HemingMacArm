import { describe, it, expect, vi } from "vitest";
import { runAgentMentions, newStreamId, classifyTurnFailure, MAX_PARALLEL_READS, TOOL_CALL_TIMEOUT_MS } from "./agentStream.js";
import { LlmHttpError } from "./llmClient.js";
import type { ChatMessage, StreamChatOpts } from "./llmClient.js";
import { SELF_MANAGED_RETRY } from "./agentRuntime/upstreamRetry.js";
import type { LlmProfile } from "../store/llm.js";
import { toHitlCall } from "./hitl/classify.js";
import { resetTodoStore, setTodos } from "./todo/store.js";

const profile: LlmProfile = { id: "p1", label: "l", provider: "openai", apiKey: "k", model: "m" };

/** REQ-012(b)：合批窗口 75ms；E2E 断言两片时要让两帧跨窗，否则会被合法合并成一片。 */
function pacedStreamChat(
  _p: unknown,
  _msgs: unknown,
  o: { onDelta: (t: string) => void },
): Promise<string> {
  return (async () => {
    o.onDelta("你");
    await new Promise<void>((r) => setTimeout(r, 80));
    o.onDelta("好");
    return "你好";
  })();
}

function makeDeps(overrides: Partial<Parameters<typeof runAgentMentions>[3]> = {}) {
  const send = vi.fn();
  const onLocalDelta = vi.fn();
  return {
    send,
    onLocalDelta,
    deps: {
      getProfile: () => profile,
      getPrompt: () => "你是和小鸣",
      fetchHistory: async () => [{ role: "user" as const, content: "早前消息" }],
      streamChat: vi.fn(async (_p, msgs, o: { onDelta: (t: string) => void }) => {
        o.onDelta("你");
        o.onDelta("好");
        return "你好";
      }),
      send,
      onLocalDelta,
      ...overrides,
    },
  };
}

describe("runAgentMentions", () => {
  it("附件组装失败：降级为纯文本并明确告诉用户「文件没发出去」", async () => {
    const { send, deps } = makeDeps({
      buildUserTurn: async () => {
        throw new Error("读取附件失败：ENOENT");
      },
    });

    await runAgentMentions("c1", [{ agentId: "a1", name: "X" }], "看看这个文件", deps);

    const frames = send.mock.calls.map((c: unknown[]) => c[0] as { type: string; text?: string });
    const chunks = frames.filter((f) => f.type === "agent_chunk").map((f) => String(f.text ?? "")).join("");
    // 用户传了文件却只发了文字：不说清楚，用户会以为模型看过文件了。
    expect(chunks).toContain("附件没能随这条消息发出");
    expect(chunks).toContain("ENOENT");
    expect(frames.filter((f) => f.type === "agent_error")).toHaveLength(0);
    expect(frames.find((f) => f.type === "agent_finish")).toMatchObject({
      text: expect.stringContaining("你好"),
    });
  });

  it("历史压缩失败：回落原始历史，但把原因说出来（而不是让用户以为它记得）", async () => {
    const { send, deps } = makeDeps({
      prepareHistory: async () => {
        throw new Error("摘要模型不可用");
      },
    });

    await runAgentMentions("c1", [{ agentId: "a1", name: "X" }], "hi", deps);

    const frames = send.mock.calls.map((c: unknown[]) => c[0] as { type: string; text?: string });
    const chunks = frames.filter((f) => f.type === "agent_chunk").map((f) => String(f.text ?? "")).join("");
    expect(chunks).toContain("历史压缩失败");
    expect(chunks).toContain("摘要模型不可用");
    // 回落生效：原始历史（早前消息）仍然在请求里
    const sent = (deps.streamChat as ReturnType<typeof vi.fn>).mock.calls[0][1] as ChatMessage[];
    expect(sent.map((row) => row.content).join("|")).toContain("早前消息");
    expect(frames.find((f) => f.type === "agent_finish")).toMatchObject({
      text: expect.stringContaining("你好"),
    });
  });

  it("服务端内容策略拦下：说明原因，而不是给一个空白气泡", async () => {
    const { send, deps } = makeDeps({
      streamChat: vi.fn(async (_p: unknown, _msgs: unknown, o: { onFinish?: (reason: string) => void }) => {
        o.onFinish?.("refusal");
        return "";
      }),
    });

    await runAgentMentions("c1", [{ agentId: "a1", name: "X" }], "写一段不该写的", deps);

    const frames = send.mock.calls.map((c: unknown[]) => c[0] as { type: string; text?: string });
    const chunks = frames.filter((f) => f.type === "agent_chunk").map((f) => String(f.text ?? "")).join("");
    expect(chunks).toContain("内容策略拦下了");
    expect(frames.find((f) => f.type === "agent_finish")).toMatchObject({
      text: expect.stringContaining("内容策略拦下了"),
    });
    expect(frames.filter((f) => f.type === "agent_error")).toHaveLength(0);
  });

  it("多条 system 合并成一条（历史摘要不再作为第二个 system 发出去）", async () => {
    const { deps } = makeDeps({
      prepareHistory: async () => [
        { role: "system", content: "【早期对话摘要】\n意图：整理安装器说明" },
        { role: "user", content: "早前消息" },
      ],
    });

    await runAgentMentions("c1", [{ agentId: "a1", name: "X" }], "hi", deps);

    const sent = (deps.streamChat as ReturnType<typeof vi.fn>).mock.calls[0][1] as ChatMessage[];
    const systems = sent.filter((row) => row.role === "system");
    expect(systems).toHaveLength(1);
    // 顺序必须是「主提示词 → 摘要」：摘要的「冲突以最近对话为准」才有意义。
    expect(String(systems[0].content)).toContain("你是和小鸣");
    expect(String(systems[0].content)).toContain("早期对话摘要");
    expect(String(systems[0].content).indexOf("你是和小鸣")).toBeLessThan(
      String(systems[0].content).indexOf("早期对话摘要"),
    );
  });
  it("Cache-Safe 分层：dynamicUpdate 只进最新 user 行，system 前缀保持逐字节稳定", async () => {
    const { deps } = makeDeps({
      buildContextProjection: async () => ({
        systemPrompt: "你是和鸣",
        dynamicUpdate: "<heming-context-update>\n现在 9:00\n</heming-context-update>",
      }),
      buildUserTurn: async (text) => ({
        role: "user" as const,
        content: text,
        contentParts: [{ type: "text" as const, text }],
      }),
    });

    await runAgentMentions("c1", [{ agentId: "a1", name: "X" }], "帮我改文件", deps);

    const sent = (deps.streamChat as ReturnType<typeof vi.fn>).mock.calls[0][1] as ChatMessage[];
    const systems = sent.filter((row) => row.role === "system");
    expect(systems).toHaveLength(1);
    expect(systems[0].content).toBe("你是和鸣");
    const last = sent[sent.length - 1];
    expect(last.role).toBe("user");
    expect(last.content).toContain("帮我改文件");
    expect(last.content).toContain("<heming-context-update>");
    expect(last.contentParts?.[0]).toMatchObject({
      type: "text",
      text: expect.stringContaining("<heming-context-update>"),
    });
  });

  it("本条 user 行在工具轮里只组装一次（附件不会被反复读）", async () => {
    const buildUserTurn = vi.fn(async (text: string) => ({
      role: "user" as const,
      content: `${text}（含附件）`,
    }));
    let round = 0;
    const streamChat = vi.fn(async (_p: unknown, _m: unknown, o: {
      onDelta: (t: string) => void;
      onToolCalls?: (c: unknown[]) => void;
    }) => {
      round += 1;
      if (round <= 2) {
        o.onToolCalls?.([
          {
            id: `c${round}`,
            type: "function",
            function: { name: "srv__x", arguments: "{}" },
          },
        ]);
        return "";
      }
      o.onDelta("好了");
      return "好了";
    });
    const { deps } = makeDeps({
      buildUserTurn,
      streamChat: streamChat as never,
      getTools: () => ({
        tools: [{ type: "function", function: { name: "srv__x", description: "x" } }],
        meta: () => ({ risk: "read" as const }),
        execute: async () => ({ text: "结果", ok: true }),
      }),
    });

    await runAgentMentions("c1", [{ agentId: "a1", name: "X" }], "看看这个文件", deps);

    // 三轮请求都带同一条 user 行，但附件只组装一次（否则大图会被读三遍）。
    expect(buildUserTurn).toHaveBeenCalledTimes(1);
    const requests = (streamChat as ReturnType<typeof vi.fn>).mock.calls.map(
      (call: unknown[]) => call[1] as ChatMessage[],
    );
    expect(requests).toHaveLength(3);
    for (const rows of requests) {
      const userRows = rows.filter((row) => row.role === "user");
      expect(userRows.at(-1)).toMatchObject({ content: "看看这个文件（含附件）" });
    }
  });
  it("降级提示每轮只讲一次（工具轮会重复组装请求）", async () => {
    const calls: { id: string; name: string; args?: string }[] = [{ id: "c1", name: "srv__x" }];
    const { send, deps } = makeDeps({
      prepareHistory: async () => {
        throw new Error("摘要模型不可用");
      },
      getTools: () => ({
        tools: [{ type: "function", function: { name: "srv__x", description: "x" } }],
        meta: () => ({ risk: "read" }),
        execute: async () => ({ text: "结果", ok: true }),
      }),
    });
    // 第一轮要工具、第二轮收口：组装请求会跑两次。
    let round = 0;
    (deps.streamChat as ReturnType<typeof vi.fn>).mockImplementation(async (_p, _m, o: { onDelta: (t: string) => void; onToolCalls?: (c: unknown[]) => void }) => {
      round += 1;
      if (round === 1) {
        o.onToolCalls?.(calls.map((c) => ({ id: c.id, type: "function", function: { name: c.name, arguments: "{}" } })));
        return "";
      }
      o.onDelta("好了");
      return "好了";
    });

    await runAgentMentions("c1", [{ agentId: "a1", name: "X" }], "hi", deps);

    const text = send.mock.calls
      .map((c: unknown[]) => c[0] as { type: string; text?: string })
      .filter((f) => f.type === "agent_chunk")
      .map((f) => String(f.text ?? ""))
      .join("");
    expect(text.split("历史压缩失败").length - 1).toBe(1);
  });

  it("工具目录构建失败：降级为纯对话并说明原因，不让整轮「生成出错」", async () => {
    const { send, deps } = makeDeps({
      getTools: () => {
        throw new Error("MCP 目录读取失败：EACCES");
      },
    });

    await runAgentMentions("c1", [{ agentId: "a1", name: "X" }], "hi", deps);

    const frames = send.mock.calls.map((c: unknown[]) => c[0] as { type: string; text?: string });
    const chunks = frames
      .filter((f) => f.type === "agent_chunk")
      .map((f) => String(f.text ?? ""))
      .join("");
    expect(chunks).toContain("工具目录加载失败");
    expect(chunks).toContain("MCP 目录读取失败");
    // 这一轮仍正常回答，且没有把工具塞给模型
    expect(frames.filter((f) => f.type === "agent_error")).toHaveLength(0);
    // 说明会拼在正文前面一起收口（用户看得见），回答本身照常完成
    expect(frames.find((f) => f.type === "agent_finish")).toMatchObject({
      text: expect.stringContaining("你好"),
    });
    const opts = (deps.streamChat as ReturnType<typeof vi.fn>).mock.calls[0][2] as {
      tools?: unknown;
    };
    expect(opts.tools).toBeUndefined();
  });

  it("无绑定 → 发 agent_error(provider_error) 不调 streamChat", async () => {
    const { send, deps } = makeDeps({ getProfile: () => undefined });
    const streamChat = deps.streamChat as ReturnType<typeof vi.fn>;
    await runAgentMentions("c1", [{ agentId: "a1", name: "X" }], "hi", deps);
    expect(streamChat).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({ type: "agent_error", code: "provider_error" }),
    );
  });

  it("正常流：delta 累积回调 + chunk + finish 全文", async () => {
    const { send, onLocalDelta, deps } = makeDeps();
    await runAgentMentions("c1", [{ agentId: "a1", name: "X" }], "hi", deps);
    expect(onLocalDelta).toHaveBeenCalledTimes(2);
    expect(onLocalDelta).toHaveBeenLastCalledWith(expect.any(String), "你好");
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: "agent_chunk", text: "你" }));
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: "agent_finish", text: "你好" }));
    const prompts = (deps.streamChat as ReturnType<typeof vi.fn>).mock.calls[0][1];
    expect(prompts[0]).toEqual({ role: "system", content: "你是和小鸣" });
    expect(prompts.at(-1)).toEqual({ role: "user", content: "hi" });
  });

  it("buildUserTurn：当前 user 行由触发端组装（本轮附件带内容片进这一行）", async () => {
    const { deps } = makeDeps({
      buildUserTurn: async (text) => ({
        role: "user",
        content: text,
        contentParts: [
          { type: "text", text },
          { type: "image", mime: "image/png", data: "aW1n" },
        ],
      }),
    });
    await runAgentMentions("c1", [{ agentId: "a1", name: "X" }], "看下这张图", deps);
    const prompts = (deps.streamChat as ReturnType<typeof vi.fn>).mock.calls[0][1];
    expect(prompts.at(-1)).toEqual({
      role: "user",
      content: "看下这张图",
      contentParts: [
        { type: "text", text: "看下这张图" },
        { type: "image", mime: "image/png", data: "aW1n" },
      ],
    });
  });

  it("buildUserTurn 抛错 → 回落纯文本 user 行，不阻断生成", async () => {
    const { send, deps } = makeDeps({
      buildUserTurn: async () => {
        throw new Error("附件读不了");
      },
    });
    await runAgentMentions("c1", [{ agentId: "a1", name: "X" }], "hi", deps);
    const prompts = (deps.streamChat as ReturnType<typeof vi.fn>).mock.calls[0][1];
    expect(prompts.at(-1)).toEqual({ role: "user", content: "hi" });
    // 回落生效，但「附件没发出去」要在气泡里说清楚（否则用户以为模型看过文件了）
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({ type: "agent_finish", text: expect.stringContaining("附件没能随这条消息发出") }),
    );
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({ type: "agent_finish", text: expect.stringContaining("你好") }),
    );
  });

  it("生成失败但已有部分 → finish(partial) + error(aborted/provider_error)", async () => {
    const { send, deps } = makeDeps({
      streamChat: vi.fn(async (_p, _m, o: { onDelta: (t: string) => void }) => {
        o.onDelta("半");
        throw new Error("provider_error: HTTP 401 bad key");
      }),
    });
    await runAgentMentions("c1", [{ agentId: "a1", name: "X" }], "hi", deps);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: "agent_finish", text: "半" }));
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({ type: "agent_error", code: "provider_error" }),
    );
  });

  it("多 mention 并行且 streamId 互异", async () => {
    const { send, deps } = makeDeps();
    await runAgentMentions(
      "c1",
      [
        { agentId: "a1", name: "X" },
        { agentId: "a2", name: "Y" },
      ],
      "hi",
      deps,
    );
    const finishes = send.mock.calls.map((c) => c[0]).filter((e) => e.type === "agent_finish");
    expect(finishes).toHaveLength(2);
    expect(new Set(finishes.map((f) => f.streamId)).size).toBe(2);
  });

  it("onStart 在流启动时回调（本机流登记），无绑定分支也先回调", async () => {
    const onStart = vi.fn();
    const { deps } = makeDeps({ onStart });
    await runAgentMentions("c1", [{ agentId: "a1", name: "X" }], "hi", deps);
    expect(onStart).toHaveBeenCalledWith(expect.any(String), { agentId: "a1", name: "X" });

    const { deps: unbound } = makeDeps({ getProfile: () => undefined, onStart });
    await runAgentMentions("c1", [{ agentId: "a9", name: "Y" }], "hi", unbound);
    expect(onStart).toHaveBeenCalledTimes(2);
  });

  it("abortAll 中止进行中的流 → finish(partial) + error(aborted)", async () => {
    const { send, onLocalDelta, deps } = makeDeps({
      streamChat: vi.fn(
        (_p: unknown, _m: unknown, o: { signal: AbortSignal; onDelta: (t: string) => void }) =>
          new Promise<string>((_res, rej) => {
            const abort = () => rej(new DOMException("AbortError", "AbortError"));
            if (o.signal.aborted) return abort(); // 启动前已中断
            o.onDelta("半");
            o.signal.addEventListener("abort", abort);
          }),
      ),
    });
    // 不 await：句柄同步挂在返回的 promise 上，流跑着也能中断
    const run = runAgentMentions("c1", [{ agentId: "a1", name: "X" }], "hi", deps);
    await vi.waitFor(() => expect(onLocalDelta).toHaveBeenCalledWith(expect.any(String), "半"));
    run.abortAll();
    await vi.waitFor(() =>
      expect(send).toHaveBeenCalledWith(
        expect.objectContaining({ type: "agent_error", code: "aborted" }),
      ),
    );
    // A2：中断文案中文化——AbortError 这类内部实现细节不再出现在用户可见的错误行
    const errFrame = send.mock.calls
      .map((c) => c[0] as { type?: string; message?: string })
      .find((e) => e.type === "agent_error");
    expect(errFrame?.message).toBe("已中断，可继续生成");
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: "agent_finish", text: "半" }));
    await run; // 全部落定（promise 等全部流完成）
  });

  it("流启动前 abortAll：启动即中止，无 partial 只报 error(aborted)", async () => {
    const { send, deps } = makeDeps({
      streamChat: vi.fn(
        (_p: unknown, _m: unknown, o: { signal: AbortSignal; onDelta: (t: string) => void }) =>
          new Promise<string>((_res, rej) => {
            const abort = () => rej(new DOMException("AbortError", "AbortError"));
            if (o.signal.aborted) return abort();
            o.onDelta("半");
            o.signal.addEventListener("abort", abort);
          }),
      ),
    });
    const run = runAgentMentions("c1", [{ agentId: "a1", name: "X" }], "hi", deps);
    run.abortAll(); // fetchHistory 尚未落定：controller 创建时补 abort
    await vi.waitFor(() =>
      expect(send).toHaveBeenCalledWith(
        expect.objectContaining({ type: "agent_error", code: "aborted" }),
      ),
    );
    expect(send).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: "agent_finish" }),
    );
    await run;
  });

  // —— E2E Task 4：流式信封（sealChunk/sealFinish 注入，设计 §5.3）——

  it("E2E：注入 sealChunk/sealFinish → chunk 文本置空带 cipher+index，finish 带全文信封", async () => {
    const sealChunk = vi.fn(async (_s: string, index: number) => ({
      cipher: `c${index}`,
      chainKid: "k",
      n: index,
    }));
    const sealFinish = vi.fn(async (text: string) => ({ cipher: `f-${text}`, chainKid: "k", n: 9 }));
    const { send, onLocalDelta, deps } = makeDeps({ sealChunk, sealFinish, streamChat: pacedStreamChat });
    await runAgentMentions("c1", [{ agentId: "a1", name: "X" }], "hi", deps);

    const events = send.mock.calls.map((c) => c[0] as Record<string, unknown>);
    const chunks = events.filter((e) => e.type === "agent_chunk");
    expect(chunks).toHaveLength(2);
    expect(chunks[0]).toMatchObject({ text: "", index: 0, cipher: "c0", chainKid: "k", n: 0 });
    expect(chunks[1]).toMatchObject({ text: "", index: 1, cipher: "c1", chainKid: "k", n: 1 });
    expect(chunks.every((e) => e.text === "")).toBe(true); // 密文片不夹明文
    const finish = events.find((e) => e.type === "agent_finish");
    expect(finish).toMatchObject({ text: "", cipher: "f-你好", chainKid: "k", n: 9 });
    expect(sealChunk).toHaveBeenCalledTimes(2);
    expect(sealFinish).toHaveBeenCalledWith("你好");
    expect(onLocalDelta).toHaveBeenLastCalledWith(expect.any(String), "你好"); // 本机打字机不受加密影响
  });

  it("E2E：sealChunk 抛错该片跳过（绝不发明文片）；sealFinish 抛错改报 agent_error 不落明文 finish", async () => {
    let calls = 0;
    const { send, deps } = makeDeps({
      streamChat: pacedStreamChat,
      sealChunk: vi.fn(async () => {
        calls += 1;
        if (calls === 1) throw new Error("seal boom");
        return { cipher: "ok", chainKid: "k", n: 1 };
      }),
      sealFinish: vi.fn(async () => {
        throw new Error("seal boom");
      }),
    });
    await runAgentMentions("c1", [{ agentId: "a1", name: "X" }], "hi", deps);

    const events = send.mock.calls.map((c) => c[0] as Record<string, unknown>);
    const chunks = events.filter((e) => e.type === "agent_chunk");
    expect(chunks).toHaveLength(1); // 首片封失败跳过，次片照发
    expect(chunks[0]).toMatchObject({ text: "", index: 1, cipher: "ok" });
    expect(events.some((e) => e.type === "agent_chunk" && e.text === "你")).toBe(false); // 无明文回退
    expect(events.some((e) => e.type === "agent_finish")).toBe(false); // 加密失败不发明文 finish
    expect(events).toContainEqual(
      expect.objectContaining({ type: "agent_error", code: "bad_event" }),
    );
  });

  it("E2E：chunk 上行串行——首片 seal 未落定时次片不抢先（index 与发送序一致）", async () => {
    const { send, deps } = makeDeps({
      streamChat: pacedStreamChat,
      sealChunk: vi.fn(async (_s: string, index: number) => {
        if (index === 0) await new Promise((r) => setTimeout(r, 15));
        return { cipher: `c${index}`, chainKid: "k", n: index };
      }),
    });
    await runAgentMentions("c1", [{ agentId: "a1", name: "X" }], "hi", deps);
    const chunks = send.mock.calls
      .map((c) => c[0] as { type: string; index?: number; cipher?: string })
      .filter((e) => e.type === "agent_chunk");
    expect(chunks.map((c) => c.index)).toEqual([0, 1]);
    expect(chunks[0].cipher).toBe("c0"); // 未被 index=1 的密文抢先
  });

  // —— fix I2：agent_error 信封化 ——

  it("E2E：注入 sealError → agent_error 的 message 置空带 cipher；封失败回退通用明文文案", async () => {
    const sealError = vi.fn(async (_s: string, message: string) => ({
      cipher: `e-${message}`,
      chainKid: "k",
      n: 5,
    }));
    const { send, deps } = makeDeps({
      streamChat: vi.fn(async (_p, _m, o: { onDelta: (t: string) => void }) => {
        o.onDelta("半");
        throw new Error("供应商把请求片段吐出来了: POST /v1/chat body=...");
      }),
      sealError,
    });
    await runAgentMentions("c1", [{ agentId: "a1", name: "X" }], "hi", deps);

    const errs = send.mock.calls
      .map((c) => c[0] as Record<string, unknown>)
      .filter((e) => e.type === "agent_error");
    expect(errs).toHaveLength(1);
    expect(errs[0]).toMatchObject({
      code: "provider_error",
      message: "",
      cipher: "e-供应商把请求片段吐出来了: POST /v1/chat body=...",
      chainKid: "k",
      n: 5,
    }); // 错误正文只进密文
    expect(sealError).toHaveBeenCalledWith(expect.any(String), expect.stringContaining("供应商"));
  });

  it("E2E：sealError 抛错 → 通用明文文案收口（不发明文错误正文），code 保留", async () => {
    const { send, deps } = makeDeps({
      streamChat: vi.fn(async (_p, _m, o: { onDelta: (t: string) => void }) => {
        o.onDelta("半");
        throw new Error("供应商秘密片段");
      }),
      sealError: vi.fn(async () => {
        throw new Error("seal boom");
      }),
    });
    await runAgentMentions("c1", [{ agentId: "a1", name: "X" }], "hi", deps);

    const errs = send.mock.calls
      .map((c) => c[0] as Record<string, unknown>)
      .filter((e) => e.type === "agent_error");
    expect(errs).toHaveLength(1);
    expect(errs[0]).toMatchObject({ code: "provider_error", message: "生成出错（内容无法解密）" });
    expect(errs[0]).not.toHaveProperty("cipher");
    expect(JSON.stringify(errs[0])).not.toContain("供应商秘密片段"); // 原文不落帧
  });

  it("E2E：无绑定分支的 agent_error 同样走信封（message 置空）", async () => {
    const sealError = vi.fn(async (_s: string, message: string) => ({
      cipher: `e-${message}`,
      chainKid: "k",
      n: 0,
    }));
    const { send, deps } = makeDeps({ getProfile: () => undefined, sealError });
    await runAgentMentions("c1", [{ agentId: "a1", name: "X" }], "hi", deps);
    const err = send.mock.calls
      .map((c) => c[0] as Record<string, unknown>)
      .find((e) => e.type === "agent_error");
    expect(err).toMatchObject({ code: "provider_error", message: "", cipher: "e-未绑定 LLM 连接" });
  });
});

it("newStreamId 唯一性", () => {
  expect(newStreamId()).not.toBe(newStreamId());
});

/**
 * Task 4 增量接线（设计 §6）：异步系统提示词构建 + 轮次收尾回调。
 * 两个字段都是可选的，缺省时上面既有用例的行为必须逐字不变。
 */
describe("runAgentMentions 运行时接线", () => {
  /** 取 streamChat 首次调用收到的 messages（组装结果断言面）。 */
  function seenMessages(deps: { streamChat: unknown }): { role: string; content: string }[] {
    return (deps.streamChat as ReturnType<typeof vi.fn>).mock.calls[0][1];
  }

  it("buildSystemPrompt 存在时优先于 getPrompt，且传入 mention 的 agentId 与触发文本", async () => {
    const getPrompt = vi.fn(() => "原提示词");
    const buildSystemPrompt = vi.fn(async () => "拼装后的提示词");
    const { deps } = makeDeps({ getPrompt, buildSystemPrompt });

    await runAgentMentions("c1", [{ agentId: "a1", name: "X" }], "hi", deps);

    expect(buildSystemPrompt).toHaveBeenCalledWith("a1", "hi");
    expect(getPrompt).not.toHaveBeenCalled(); // 优先即不再取原提示词
    expect(seenMessages(deps)[0]).toEqual({ role: "system", content: "拼装后的提示词" });
  });

  it("buildSystemPrompt 抛错 → 回落 getPrompt，三事件照常收口", async () => {
    const buildSystemPrompt = vi.fn(async () => {
      throw new Error("记忆组装失败");
    });
    const { send, deps } = makeDeps({ buildSystemPrompt });

    await runAgentMentions("c1", [{ agentId: "a1", name: "X" }], "hi", deps);

    expect(seenMessages(deps)[0]).toEqual({ role: "system", content: "你是和小鸣" });
    // 回落生效，同时告诉用户「这一轮只有基础提示词」
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({ type: "agent_finish", text: expect.stringContaining("本轮上下文组装失败") }),
    );
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({ type: "agent_finish", text: expect.stringContaining("你好") }),
    );
    expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ type: "agent_error" }));
  });

  it("成功 finish → onTurnComplete(agentId, 触发文本, 全文, \"ok\")", async () => {
    const onTurnComplete = vi.fn();
    const { deps } = makeDeps({ onTurnComplete });

    await runAgentMentions("c1", [{ agentId: "a1", name: "X" }], "hi", deps);

    expect(onTurnComplete).toHaveBeenCalledTimes(1);
    expect(onTurnComplete).toHaveBeenCalledWith("a1", "hi", "你好", "ok");
  });

  it("失败但已有部分文本 → onTurnComplete(..., \"partial\")", async () => {
    const onTurnComplete = vi.fn();
    const { send, deps } = makeDeps({
      onTurnComplete,
      streamChat: vi.fn(async (_p, _m, o: { onDelta: (t: string) => void }) => {
        o.onDelta("半");
        throw new Error("provider_error: HTTP 401 bad key");
      }),
    });

    await runAgentMentions("c1", [{ agentId: "a1", name: "X" }], "hi", deps);

    expect(onTurnComplete).toHaveBeenCalledWith("a1", "hi", "半", "partial");
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: "agent_finish", text: "半" }));
  });

  it("中断（abort）已有部分文本 → 同样按 partial 回调（与失败同口径）", async () => {
    const onTurnComplete = vi.fn();
    const { onLocalDelta, deps } = makeDeps({
      onTurnComplete,
      streamChat: vi.fn(
        (_p: unknown, _m: unknown, o: { signal: AbortSignal; onDelta: (t: string) => void }) =>
          new Promise<string>((_res, rej) => {
            const abort = () => rej(new DOMException("AbortError", "AbortError"));
            if (o.signal.aborted) return abort();
            o.onDelta("半");
            o.signal.addEventListener("abort", abort);
          }),
      ),
    });

    const run = runAgentMentions("c1", [{ agentId: "a1", name: "X" }], "hi", deps);
    await vi.waitFor(() => expect(onLocalDelta).toHaveBeenCalledWith(expect.any(String), "半"));
    run.abortAll();
    await run;

    expect(onTurnComplete).toHaveBeenCalledWith("a1", "hi", "半", "partial");
  });

  it("失败且完全无文本 → 不回调（无内容可记）", async () => {
    const onTurnComplete = vi.fn();
    const { deps } = makeDeps({
      onTurnComplete,
      streamChat: vi.fn(async () => {
        throw new Error("provider_error: 启动即失败");
      }),
    });

    await runAgentMentions("c1", [{ agentId: "a1", name: "X" }], "hi", deps);

    expect(onTurnComplete).not.toHaveBeenCalled();
  });

  it("onTurnComplete 抛错不上行：finish 只发一次、不产生多余 agent_error", async () => {
    const onTurnComplete = vi.fn(() => {
      throw new Error("记忆爆炸");
    });
    const { send, deps } = makeDeps({ onTurnComplete });

    await runAgentMentions("c1", [{ agentId: "a1", name: "X" }], "hi", deps);

    const types = send.mock.calls.map((c) => c[0].type);
    expect(types.filter((t) => t === "agent_finish")).toHaveLength(1);
    expect(types).not.toContain("agent_error");
  });

  it("partial 回调抛错同样静默：run promise 不 reject", async () => {
    const onTurnComplete = vi.fn(() => {
      throw new Error("记忆爆炸");
    });
    const { deps } = makeDeps({
      onTurnComplete,
      streamChat: vi.fn(async (_p, _m, o: { onDelta: (t: string) => void }) => {
        o.onDelta("半");
        throw new Error("provider_error: HTTP 500");
      }),
    });

    await expect(
      runAgentMentions("c1", [{ agentId: "a1", name: "X" }], "hi", deps),
    ).resolves.toBeDefined();
    expect(onTurnComplete).toHaveBeenCalledWith("a1", "hi", "半", "partial");
  });

  it("无绑定分支：不构建提示词、不回调、不触达供应商", async () => {
    const buildSystemPrompt = vi.fn(async () => "拼装后的提示词");
    const onTurnComplete = vi.fn();
    const { deps } = makeDeps({ getProfile: () => undefined, buildSystemPrompt, onTurnComplete });

    await runAgentMentions("c1", [{ agentId: "a1", name: "X" }], "hi", deps);

    expect(buildSystemPrompt).not.toHaveBeenCalled();
    expect(onTurnComplete).not.toHaveBeenCalled();
  });
});

/**
 * Task B 增量接线（设计 §4 / §3.4）：上下文压缩注入（`prepareHistory`）+ 供应商 400
 * 上下文超限的收紧重试。字段缺省时，上面全部既有用例的行为必须逐字不变。
 */
describe("runAgentMentions 上下文预算接线", () => {
  /** 原始历史（触发前由 fetchHistory 给出）。 */
  const history = [{ role: "user" as const, content: "早前消息" }];
  /** 供应商 400 上下文超限（OpenAI 措辞）：命中「maximum context」且带 400。 */
  const overflow = () =>
    new Error(
      "provider_error: HTTP 400 {\"error\":{\"message\":\"This model's maximum context length is 8192 tokens. Please reduce the length of the messages.\"}}",
    );
  /** 第 n 次尝试收到的 messages。 */
  const attemptMessages = (deps: { streamChat: unknown }, n: number): ChatMessage[] =>
    (deps.streamChat as ReturnType<typeof vi.fn>).mock.calls[n][1] as ChatMessage[];
  /** 某类上行事件（断言「只发一次」「完全没有」）。 */
  const framesOf = (send: ReturnType<typeof vi.fn>, type: string) =>
    send.mock.calls.map((c) => c[0]).filter((e) => e.type === type);

  it("缺省 prepareHistory：不调用、messages 与今天逐字一致", async () => {
    const { send, deps } = makeDeps();

    await runAgentMentions("c1", [{ agentId: "a1", name: "X" }], "hi", deps);

    expect(attemptMessages(deps, 0)).toEqual([
      { role: "system", content: "你是和小鸣" },
      ...history,
      { role: "user", content: "hi" },
    ]);
    expect(framesOf(send, "agent_finish")).toHaveLength(1);
    expect(framesOf(send, "agent_error")).toHaveLength(0);
  });

  it("prepareHistory 抛错 → 回落原 history，生成照常收口（不上行错误）", async () => {
    const prepareHistory = vi.fn(async () => {
      throw new Error("压缩爆炸");
    });
    const { send, deps } = makeDeps({ prepareHistory });

    await runAgentMentions("c1", [{ agentId: "a1", name: "X" }], "hi", deps);

    expect(prepareHistory).toHaveBeenCalledTimes(1);
    expect(attemptMessages(deps, 0)).toEqual([
      { role: "system", content: "你是和小鸣" },
      ...history,
      { role: "user", content: "hi" },
    ]);
    expect(framesOf(send, "agent_finish")).toHaveLength(1);
    expect(framesOf(send, "agent_error")).toHaveLength(0);
  });

  it("正常路径：以 (history, agentId) 调用一次，压缩结果夹在系统提示词与本条 user 轮之间", async () => {
    const prepared: ChatMessage[] = [
      { role: "system", content: "【早期对话摘要】\n意图：早期" },
      { role: "user", content: "近两轮" },
    ];
    const prepareHistory = vi.fn(
      async (_rows: ChatMessage[], _agentId: string, _opts?: { aggressive?: 1 | 2 }) => prepared,
    );
    const { deps } = makeDeps({ prepareHistory });

    await runAgentMentions("c1", [{ agentId: "a1", name: "X" }], "hi", deps);

    expect(prepareHistory).toHaveBeenCalledTimes(1);
    expect(prepareHistory.mock.calls[0]).toHaveLength(2); // 正常路径不传 opts
    expect(prepareHistory.mock.calls[0][0]).toEqual(history);
    expect(prepareHistory.mock.calls[0][1]).toBe("a1");
    // 摘要那条 system 与主提示词合并为一条（供应商对多条 system 态度不一）。
    expect(attemptMessages(deps, 0)).toEqual([
      { role: "system", content: "你是和小鸣\n\n【早期对话摘要】\n意图：早期" },
      { role: "user", content: "近两轮" },
      { role: "user", content: "hi" },
    ]);
  });

  it("溢出重试：最多 2 次（aggressive 1→2）重新组装，重试不上行 chunk，成功只 finish 一次", async () => {
    const prepareHistory = vi.fn(
      async (rows: ChatMessage[], _agentId: string, opts?: { aggressive?: 1 | 2 }) => [
        ...(opts?.aggressive
          ? [{ role: "system" as const, content: `摘要${opts.aggressive}` }]
          : []),
        ...rows,
      ],
    );
    let n = 0;
    const streamChat = vi.fn(
      async (_p: unknown, _m: ChatMessage[], o: { onDelta: (t: string) => void }) => {
        n += 1;
        if (n === 1) {
          o.onDelta("半");
          throw overflow();
        }
        if (n === 2) {
          o.onDelta("再");
          throw overflow();
        }
        o.onDelta("好");
        return "好";
      },
    );
    const onTurnComplete = vi.fn();
    const { send, onLocalDelta, deps } = makeDeps({ prepareHistory, streamChat, onTurnComplete });

    await runAgentMentions("c1", [{ agentId: "a1", name: "X" }], "hi", deps);

    // 三次尝试：原始 → aggressive 1 → aggressive 2
    expect(streamChat).toHaveBeenCalledTimes(3);
    expect(prepareHistory.mock.calls.map((c) => c[2])).toEqual([
      undefined,
      { aggressive: 1 },
      { aggressive: 2 },
    ]);
    // 每次尝试都重新前置系统提示词、重挂本条 user 轮，并用该次 aggressive 的重装结果；
    // 该次摘要与主提示词合并进同一条 system（多条 system 供应商兼容性差）。
    for (let i = 0; i < 3; i++) {
      const messages = attemptMessages(deps, i);
      const systems = messages.filter((row) => row.role === "system");
      expect(systems).toHaveLength(1);
      expect(String(systems[0].content)).toContain("你是和小鸣");
      if (i > 0) expect(String(systems[0].content)).toContain(`摘要${i}`);
      expect(messages.at(-1)).toEqual({ role: "user", content: "hi" });
    }
    // 重试期间不重复上行 chunk：chunk 只有第 1 次尝试的那一帧
    const chunks = framesOf(send, "agent_chunk");
    expect(chunks).toHaveLength(1);
    expect(chunks[0]).toMatchObject({ text: "半" });
    expect(onLocalDelta).toHaveBeenCalledTimes(1);
    // 成功收口：finish 只发一次，且是重试成功的全文
    const finishes = framesOf(send, "agent_finish");
    expect(finishes).toHaveLength(1);
    expect(finishes[0]).toMatchObject({ text: "好" });
    expect(framesOf(send, "agent_error")).toHaveLength(0);
    expect(onTurnComplete).toHaveBeenCalledTimes(1);
    expect(onTurnComplete).toHaveBeenCalledWith("a1", "hi", "好", "ok");
  });

  it("工具配对 400 也重试：孤儿 tool 消息可用更紧的历史救回", async () => {
    const pairing = () =>
      new Error(
        `provider_error: HTTP 400 {"error":{"message":"messages with role 'tool' must be a response to a preceding message with 'tool_calls'"}}`,
      );
    const prepareHistory = vi.fn(
      async (rows: ChatMessage[], _agentId: string, opts?: { aggressive?: 1 | 2 }) => [
        ...(opts?.aggressive ? [{ role: "system" as const, content: `摘要${opts.aggressive}` }] : []),
        ...rows,
      ],
    );
    let n = 0;
    const streamChat = vi.fn(async (_p: unknown, _m: unknown, o: { onDelta: (t: string) => void }) => {
      n += 1;
      if (n === 1) throw pairing();
      o.onDelta("好");
      return "好";
    });
    const { send, deps } = makeDeps({ prepareHistory, streamChat });

    await runAgentMentions("c1", [{ agentId: "a1", name: "X" }], "hi", deps);

    expect(streamChat).toHaveBeenCalledTimes(2);
    expect(prepareHistory.mock.calls[1][2]).toEqual({ aggressive: 1 });
    expect(framesOf(send, "agent_finish")[0]).toMatchObject({ text: "好" });
    expect(framesOf(send, "agent_error")).toHaveLength(0);
  });

  it("413（请求体太大）也按上下文超限重试：文本里没有 400 字样", async () => {
    const prepareHistory = vi.fn(
      async (rows: ChatMessage[], _agentId: string, opts?: { aggressive?: 1 | 2 }) => [
        ...(opts?.aggressive ? [{ role: "system" as const, content: `摘要${opts.aggressive}` }] : []),
        ...rows,
      ],
    );
    let n = 0;
    const streamChat = vi.fn(async (_p: unknown, _m: unknown, o: { onDelta: (t: string) => void }) => {
      n += 1;
      if (n === 1) throw new LlmHttpError(413, "Payload Too Large");
      o.onDelta("好");
      return "好";
    });
    const { send, deps } = makeDeps({ prepareHistory, streamChat });

    await runAgentMentions("c1", [{ agentId: "a1", name: "X" }], "hi", deps);

    expect(streamChat).toHaveBeenCalledTimes(2);
    expect(prepareHistory.mock.calls[1][2]).toEqual({ aggressive: 1 });
    expect(framesOf(send, "agent_error")).toHaveLength(0);
    expect(framesOf(send, "agent_finish")[0]).toMatchObject({ text: "好" });
  });

  it("非超限错误不重试：401 与「不含超限特征的 400」都只调一次 streamChat", async () => {
    for (const message of [
      "provider_error: HTTP 401 bad key",
      "provider_error: HTTP 400 invalid model id",
    ]) {
      const prepareHistory = vi.fn(async (rows: ChatMessage[]) => rows);
      const streamChat = vi.fn(
        async (_p: unknown, _m: ChatMessage[], o: { onDelta: (t: string) => void }) => {
          o.onDelta("半");
          throw new Error(message);
        },
      );
      const { send, deps } = makeDeps({ prepareHistory, streamChat });

      await runAgentMentions("c1", [{ agentId: "a1", name: "X" }], "hi", deps);

      expect(streamChat).toHaveBeenCalledTimes(1);
      expect(prepareHistory).toHaveBeenCalledTimes(1);
      expect(framesOf(send, "agent_finish")).toHaveLength(1);
      expect(framesOf(send, "agent_error")).toHaveLength(1);
      expect(framesOf(send, "agent_error")[0]).toMatchObject({ code: "provider_error" });
      expect(send).not.toHaveBeenCalledWith(
        expect.objectContaining({ type: "agent_error", code: "aborted" }),
      );
    }
  });

  it("abort 不重试：中断后即便错误文本像超限也走既有 aborted 分支", async () => {
    const prepareHistory = vi.fn(async (rows: ChatMessage[]) => rows);
    const { send, onLocalDelta, deps } = makeDeps({
      prepareHistory,
      streamChat: vi.fn(
        (_p: unknown, _m: unknown, o: { signal: AbortSignal; onDelta: (t: string) => void }) =>
          new Promise<string>((_res, rej) => {
            const abort = () =>
              rej(
                new DOMException(
                  "provider_error: HTTP 400 maximum context length exceeded",
                  "AbortError",
                ),
              );
            if (o.signal.aborted) return abort();
            o.onDelta("半");
            o.signal.addEventListener("abort", abort);
          }),
      ),
    });

    const run = runAgentMentions("c1", [{ agentId: "a1", name: "X" }], "hi", deps);
    await vi.waitFor(() => expect(onLocalDelta).toHaveBeenCalledWith(expect.any(String), "半"));
    run.abortAll();
    await run;

    expect(deps.streamChat).toHaveBeenCalledTimes(1); // 未重试
    expect(prepareHistory).toHaveBeenCalledTimes(1);
    expect(framesOf(send, "agent_error")).toHaveLength(1);
    expect(framesOf(send, "agent_error")[0]).toMatchObject({ code: "aborted" });
    expect(framesOf(send, "agent_finish")[0]).toMatchObject({ text: "半" });
  });

  it("两次重试仍超限 → 不无限重试，走既有 finish-partial + agent_error", async () => {
    const prepareHistory = vi.fn(async (rows: ChatMessage[]) => rows);
    let n = 0;
    const streamChat = vi.fn(
      async (_p: unknown, _m: ChatMessage[], o: { onDelta: (t: string) => void }) => {
        n += 1;
        o.onDelta(`半${n}`);
        throw overflow();
      },
    );
    const onTurnComplete = vi.fn();
    const { send, deps } = makeDeps({ prepareHistory, streamChat, onTurnComplete });

    await runAgentMentions("c1", [{ agentId: "a1", name: "X" }], "hi", deps);

    expect(streamChat).toHaveBeenCalledTimes(3); // 首次 + 两次收紧
    // partial = 已上行文本（与接收端按 streamId 累积的 chunk 一致）
    const finishes = framesOf(send, "agent_finish");
    expect(finishes).toHaveLength(1);
    expect(finishes[0]).toMatchObject({ text: "半1" });
    expect(framesOf(send, "agent_chunk")).toHaveLength(1);
    expect(framesOf(send, "agent_error")).toHaveLength(1);
    expect(framesOf(send, "agent_error")[0]).toMatchObject({ code: "provider_error" });
    expect(onTurnComplete).toHaveBeenCalledWith("a1", "hi", "半1", "partial");
  });

  it("缺省 prepareHistory 时溢出错误不重试（无收紧手段）：只走既有失败收口", async () => {
    const streamChat = vi.fn(async () => {
      throw overflow();
    });
    const { send, deps } = makeDeps({ streamChat });

    await runAgentMentions("c1", [{ agentId: "a1", name: "X" }], "hi", deps);

    expect(streamChat).toHaveBeenCalledTimes(1);
    expect(framesOf(send, "agent_error")).toHaveLength(1);
  });
});

describe("runAgentMentions 工具调用（MCP 桥）", () => {
  it("先执行工具并把结果回灌，中间话术也边到边显示并留在答案里（d.362）", async () => {
    const executed: { name: string; arguments: string }[] = [];
    const rounds = [
      {
        text: "我先查一下",
        calls: [
          {
            id: "call_1",
            type: "function" as const,
            function: { name: "srv__echo", arguments: '{"q":"hi"}' },
          },
        ],
      },
      { text: "查到了：hi", calls: [] as never[] },
    ];
    let round = 0;
    const streamChat = vi.fn(async (_p: unknown, _m: ChatMessage[], o: {
      onDelta: (t: string) => void;
      onToolCalls?: (c: unknown[]) => void;
    }) => {
      const r = rounds[round++];
      if (r.calls.length) o.onToolCalls?.(r.calls);
      if (r.text) o.onDelta(r.text);
      return r.text;
    });
    const { send, deps } = makeDeps({
      streamChat: streamChat as never,
      getTools: () => ({
        tools: [{ type: "function", function: { name: "srv__echo" } }],
        execute: async (call) => {
          executed.push(call);
          return { text: "工具说：hi", ok: true };
        },
      }),
    });

    await runAgentMentions("c1", [{ agentId: "a1", name: "X" }], "hi", deps);

    // 工具被真正执行了一次
    expect(executed).toEqual([{ name: "srv__echo", arguments: '{"q":"hi"}' }]);
    // 第二轮请求里带上了 assistant(tool_calls) + tool 结果
    const second = streamChat.mock.calls[1][1];
    expect(second.some((m) => m.role === "assistant" && m.tool_calls?.length === 1)).toBe(true);
    expect(second.some((m) => m.role === "tool" && m.content === "工具说：hi")).toBe(true);

    // d.362 起工具轮的过渡话术也上行：它看得见，也留在最终回答里（与 DSH 的 text 块一致）
    const chunks = (send.mock.calls as unknown[][])
      .map(([e]) => e as { type: string; text?: string })
      .filter((e) => e.type === "agent_chunk")
      .map((e) => e.text ?? "")
      .join("");
    expect(chunks).toBe("我先查一下查到了：hi");
    const finish = (send.mock.calls as unknown[][])
      .map(([e]) => e as { type: string; text?: string })
      .find((e) => e.type === "agent_finish");
    expect(finish?.text).toBe("我先查一下查到了：hi");
  });

  it("没有工具时不注入 tools、不缓冲（行为与旧版一致）", async () => {
    const streamChat = vi.fn(async (_p: unknown, _m: ChatMessage[], o: { onDelta: (t: string) => void }) => {
      o.onDelta("好");
      return "好";
    });
    const { deps } = makeDeps({
      streamChat: streamChat as never,
      getTools: () => null,
    });
    await runAgentMentions("c1", [{ agentId: "a1", name: "X" }], "hi", deps);
    const opts = streamChat.mock.calls[0][2] as { tools?: unknown };
    expect(opts.tools).toBeUndefined();
  });
});

/**
 * 来源脚注已取消（d.350）：用户明确不要「来源（来自本机知识库）：」这种尾巴。
 *
 * 工具带回的 sources 仍会记进轨迹，但最终答复就是模型自己的话——编排层不再
 * 往上拼任何清单，免得每条答复都拖一段看起来像模板的「引用」。
 */
describe("runAgentMentions 不再拼来源脚注", () => {
  function twoRounds(calls: unknown[]) {
    const rounds = [
      { text: "我先查一下", calls },
      { text: "答案是 42", calls: [] as never[] },
    ];
    let round = 0;
    return vi.fn(async (_p: unknown, _m: ChatMessage[], o: {
      onDelta: (t: string) => void;
      onToolCalls?: (c: unknown[]) => void;
    }) => {
      const r = rounds[round++];
      if (r.calls.length) o.onToolCalls?.(r.calls);
      if (r.text) o.onDelta(r.text);
      return r.text;
    });
  }

  const call = (id: string, name: string) => ({
    id,
    type: "function" as const,
    function: { name, arguments: "{}" },
  });

  it("工具带回 sources 也不再追加脚注，chunk 与 finish 只有正文", async () => {
    const streamChat = twoRounds([call("c1", "wiki_search")]);
    const { send, deps } = makeDeps({
      streamChat: streamChat as never,
      getTools: () => ({
        tools: [{ type: "function", function: { name: "wiki_search" } }],
        execute: async () => ({
          text: "找到页面",
          ok: true,
          sources: [{ id: "wiki/entities/heming.md", title: "和鸣" }],
        }),
      }),
    });

    await runAgentMentions("c1", [{ agentId: "a1", name: "X" }], "hi", deps);

    const events = send.mock.calls.map((c) => c[0] as { type: string; text?: string });
    const chunks = events.filter((e) => e.type === "agent_chunk").map((e) => e.text ?? "").join("");
    const finish = events.find((e) => e.type === "agent_finish");
    expect(chunks).toBe("我先查一下答案是 42");
    expect(finish?.text).toBe("我先查一下答案是 42");
    expect(finish?.text).not.toContain("来源");
    expect(chunks).not.toContain("wiki/entities/heming.md");
  });

  it("被拒的调用与失败的结果都不会冒出「来源」", async () => {
    const { send, deps } = makeDeps({
      streamChat: twoRounds([call("c1", "wiki_search")]) as never,
      getTools: () => ({
        tools: [{ type: "function", function: { name: "wiki_search" } }],
        execute: async () => ({
          text: "读到",
          ok: true,
          sources: [{ id: "wiki/a.md", title: "A" }],
        }),
      }),
      confirmToolCalls: async (calls) =>
        calls.map((c) => ({
          kind: "deny" as const,
          call: toHitlCall(c),
          reason: "用户拒绝",
        })),
    });

    await runAgentMentions("c1", [{ agentId: "a1", name: "X" }], "hi", deps);

    const finish = (send.mock.calls as unknown[][])
      .map(([e]) => e as { type: string; text?: string })
      .find((e) => e.type === "agent_finish");
    expect(finish?.text).toBe("我先查一下答案是 42");
  });
});

/**
 * 结构化溯源（G6 / SPEC §3.4）：流正常收口时派发「记忆疑似引用 + 工具来源」的角标数据。
 *
 * 与 d.350 的口径必须同时成立：**有数据、没脚注**。数据交给界面画角标，
 * 正文仍然只有模型自己说的话——这两件事在该 describe 里逐条断言。
 */
describe("runAgentMentions 结构化溯源（G6）", () => {
  const call = (id: string, name: string) => ({
    id,
    type: "function" as const,
    function: { name, arguments: "{}" },
  });

  /** 第一轮要工具、第二轮给答案（与脚注用例同一节奏）。 */
  function twoRounds(finalText: string, calls: unknown[]) {
    const rounds = [{ text: "我先查一下", calls }, { text: finalText, calls: [] as never[] }];
    let round = 0;
    return vi.fn(async (_p: unknown, _m: ChatMessage[], o: {
      onDelta: (t: string) => void;
      onToolCalls?: (c: unknown[]) => void;
    }) => {
      const r = rounds[round++];
      if (r.calls.length) o.onToolCalls?.(r.calls);
      if (r.text) o.onDelta(r.text);
      return r.text;
    });
  }

  const injected = [
    { id: "s1", layer: "semantic" as const, content: "部署端口：默认 8787，发布前确认", truncated: false },
  ];

  it("记忆疑似引用 + 工具来源一并派发，正文仍不含任何脚注", async () => {
    const onAttribution = vi.fn();
    const { send, deps } = makeDeps({
      streamChat: twoRounds("部署端口默认 8787 就行", [call("c1", "wiki_search")]) as never,
      buildContextProjection: async () => ({
        systemPrompt: "你是和鸣",
        dynamicUpdate: "",
        recallInjected: injected,
      }),
      getTools: () => ({
        tools: [{ type: "function", function: { name: "wiki_search" } }],
        execute: async () => ({
          text: "找到页面",
          ok: true,
          sources: [{ id: "wiki/entities/heming.md", title: "和鸣" }],
        }),
      }),
      onAttribution,
    });

    await runAgentMentions("c1", [{ agentId: "a1", name: "X" }], "端口是多少", deps);

    expect(onAttribution).toHaveBeenCalledTimes(1);
    const [streamId, sources] = onAttribution.mock.calls[0] as [string, { kind: string; id: string }[]];
    expect(typeof streamId).toBe("string");
    expect(streamId.length).toBeGreaterThan(0);
    expect(sources.map((s) => `${s.kind}:${s.id}`)).toEqual([
      "memory:s1",
      "tool:wiki/entities/heming.md",
    ]);
    // 只派发数据：正文不含「来源」字样，也不含来源标题。
    const chunks = send.mock.calls
      .map((c) => c[0] as { type: string; text?: string })
      .filter((e) => e.type === "agent_chunk")
      .map((e) => String(e.text ?? ""))
      .join("");
    expect(chunks).toBe("我先查一下部署端口默认 8787 就行");
    expect(chunks).not.toContain("来源");
    expect(chunks).not.toContain("和鸣");
  });

  it("缺省 recallInjected 时只给工具来源（记忆侧不参与，不报错）", async () => {
    const onAttribution = vi.fn();
    const { deps } = makeDeps({
      streamChat: twoRounds("好了", [call("c1", "wiki_search")]) as never,
      getTools: () => ({
        tools: [{ type: "function", function: { name: "wiki_search" } }],
        execute: async () => ({
          text: "读到",
          ok: true,
          sources: [{ id: "wiki/a", title: "A", kind: "wiki" as const }],
        }),
      }),
      onAttribution,
    });

    await runAgentMentions("c1", [{ agentId: "a1", name: "X" }], "hi", deps);

    expect(onAttribution).toHaveBeenCalledTimes(1);
    const [, sources] = onAttribution.mock.calls[0] as [string, { kind: string; id: string }[]];
    expect(sources.map((s) => `${s.kind}:${s.id}`)).toEqual(["tool:wiki/a"]);
  });

  it("两路都空时不派发（不让界面画出空角标）", async () => {
    const onAttribution = vi.fn();
    const { deps } = makeDeps({ onAttribution });

    await runAgentMentions("c1", [{ agentId: "a1", name: "X" }], "hi", deps);

    expect(onAttribution).not.toHaveBeenCalled();
  });

  it("溯源回调抛错不影响收口（旁路口径）", async () => {
    const onAttribution = vi.fn(() => {
      throw new Error("界面角标渲染失败");
    });
    const { send, deps } = makeDeps({
      streamChat: twoRounds("好了", [call("c1", "wiki_search")]) as never,
      getTools: () => ({
        tools: [{ type: "function", function: { name: "wiki_search" } }],
        execute: async () => ({ text: "读到", ok: true, sources: [{ id: "wiki/a", title: "A" }] }),
      }),
      onAttribution,
    });

    await runAgentMentions("c1", [{ agentId: "a1", name: "X" }], "hi", deps);

    expect(onAttribution).toHaveBeenCalledTimes(1);
    const frames = send.mock.calls.map((c) => c[0] as { type: string });
    expect(frames.some((f) => f.type === "agent_finish")).toBe(true);
    expect(frames.filter((f) => f.type === "agent_error")).toHaveLength(0);
  });

  it("失败收口不派发溯源（那半轮没有结论可归属）", async () => {
    const onAttribution = vi.fn();
    const { deps } = makeDeps({
      streamChat: vi.fn(async () => {
        throw new Error("上游 400");
      }) as never,
      buildContextProjection: async () => ({
        systemPrompt: "你是和鸣",
        dynamicUpdate: "",
        recallInjected: injected,
      }),
      onAttribution,
    });

    await runAgentMentions("c1", [{ agentId: "a1", name: "X" }], "hi", deps);

    expect(onAttribution).not.toHaveBeenCalled();
  });
});

/** HITL 闸门（设计 §4.3）：工具执行**之前**问用户。
 *
 * 三条硬约束在这里逐条被钉死：
 * 1. 被拒的项**绝不**调用 bridge.execute；
 * 2. 回灌的 `tool` 消息条数恒等于 `tool_calls` 条数（少一条供应商就 400）；
 * 3. 不注入 confirmToolCalls 时行为与接入之前**逐字等价**。
 */
describe("runAgentMentions HITL 闸门", () => {
  /** 造一个会先要工具、再给答案的两轮流。 */
  function twoRounds(calls: unknown[]) {
    const rounds = [
      { text: "我先做一下", calls },
      { text: "做完了", calls: [] as never[] },
    ];
    let round = 0;
    return vi.fn(async (_p: unknown, _m: ChatMessage[], o: {
      onDelta: (t: string) => void;
      onToolCalls?: (c: unknown[]) => void;
    }) => {
      const r = rounds[round++];
      if (r.calls.length) o.onToolCalls?.(r.calls);
      if (r.text) o.onDelta(r.text);
      return r.text;
    });
  }

  const oneCall = [
    { id: "call_1", type: "function" as const, function: { name: "fs__write_file", arguments: '{"p":"a"}' } },
  ];

  /** 第二次请求里的 role=tool 消息。 */
  function toolMessages(streamChat: unknown): { content: string; tool_call_id?: string }[] {
    const second = (streamChat as ReturnType<typeof vi.fn>).mock.calls[1][1] as ChatMessage[];
    return second.filter((m) => m.role === "tool") as never;
  }

  it("不注入 confirmToolCalls：工具照常执行，行为与接入之前逐字等价", async () => {
    const executed: string[] = [];
    const streamChat = twoRounds(oneCall);
    const { deps } = makeDeps({
      streamChat: streamChat as never,
      getTools: () => ({
        tools: [{ type: "function", function: { name: "fs__write_file" } }],
        execute: async (call) => {
          executed.push(call.name);
          return { text: "写好了", ok: true };
        },
      }),
    });

    await runAgentMentions("c1", [{ agentId: "a1", name: "X" }], "hi", deps);

    expect(executed).toEqual(["fs__write_file"]);
    expect(toolMessages(streamChat)[0].content).toBe("写好了");
  });

  it("全部拒绝：bridge.execute 调用次数为 0（闸门形同虚设的防线）", async () => {
    const execute = vi.fn(async () => ({ text: "写好了", ok: true }));
    const streamChat = twoRounds(oneCall);
    const { deps } = makeDeps({
      streamChat: streamChat as never,
      getTools: () => ({
        tools: [{ type: "function", function: { name: "fs__write_file" } }],
        execute,
      }),
      confirmToolCalls: async (calls) =>
        calls.map((c) => ({
          kind: "deny" as const,
          call: {
            id: c.id,
            name: c.function.name,
            argsJson: c.function.arguments,
            displayName: "写文件",
            risk: "write" as const,
            summary: "a",
            source: "mcp" as const,
          },
          reason: "用户拒绝",
        })),
    });

    await runAgentMentions("c1", [{ agentId: "a1", name: "X" }], "hi", deps);

    expect(execute).not.toHaveBeenCalled();
  });

  it("全部拒绝：回灌的 tool 消息条数仍等于 tool_calls 条数（少一条供应商就 400）", async () => {
    const streamChat = twoRounds(oneCall);
    const { deps } = makeDeps({
      streamChat: streamChat as never,
      getTools: () => ({
        tools: [{ type: "function", function: { name: "fs__write_file" } }],
        execute: async () => ({ text: "写好了", ok: true }),
      }),
      confirmToolCalls: async (calls) =>
        calls.map((c) => ({
          kind: "deny" as const,
          call: {
            id: c.id,
            name: c.function.name,
            argsJson: c.function.arguments,
            displayName: "写文件",
            risk: "write" as const,
            summary: "a",
            source: "mcp" as const,
          },
        })),
    });

    await runAgentMentions("c1", [{ agentId: "a1", name: "X" }], "hi", deps);

    const messages = toolMessages(streamChat);
    expect(messages).toHaveLength(1);
    expect(messages[0].tool_call_id).toBe("call_1");
  });

  it("全部拒绝：回灌内容显式声明「文件与系统状态未被修改」（防模型幻觉）", async () => {
    const streamChat = twoRounds(oneCall);
    const { deps } = makeDeps({
      streamChat: streamChat as never,
      getTools: () => ({
        tools: [{ type: "function", function: { name: "fs__write_file" } }],
        execute: async () => ({ text: "写好了", ok: true }),
      }),
      confirmToolCalls: async (calls) =>
        calls.map((c) => ({
          kind: "deny" as const,
          call: {
            id: c.id,
            name: c.function.name,
            argsJson: c.function.arguments,
            displayName: "写文件",
            risk: "write" as const,
            summary: "a",
            source: "mcp" as const,
          },
        })),
    });

    await runAgentMentions("c1", [{ agentId: "a1", name: "X" }], "hi", deps);

    const content = toolMessages(streamChat)[0].content;
    expect(content).toContain("未被修改");
    expect(content).toContain("不存在部分写入或中间状态");
  });

  it("部分放行：只有被放行的项才执行，被拒的项回填拒绝文案", async () => {
    const executed: string[] = [];
    const calls = [
      { id: "call_1", type: "function" as const, function: { name: "fs__read_file", arguments: "{}" } },
      { id: "call_2", type: "function" as const, function: { name: "fs__write_file", arguments: "{}" } },
    ];
    const streamChat = twoRounds(calls);
    const { deps } = makeDeps({
      streamChat: streamChat as never,
      getTools: () => ({
        tools: [{ type: "function", function: { name: "fs__read_file" } }],
        execute: async (call) => {
          executed.push(call.name);
          return { text: "读到了", ok: true };
        },
      }),
      confirmToolCalls: async (batch) =>
        batch.map((c) => ({
          kind: c.function.name === "fs__read_file" ? ("allow" as const) : ("deny" as const),
          call: {
            id: c.id,
            name: c.function.name,
            argsJson: c.function.arguments,
            displayName: c.function.name,
            risk: "write" as const,
            summary: "",
            source: "mcp" as const,
          },
        })),
    });

    await runAgentMentions("c1", [{ agentId: "a1", name: "X" }], "hi", deps);

    expect(executed).toEqual(["fs__read_file"]);
    const messages = toolMessages(streamChat);
    expect(messages).toHaveLength(2);
    expect(messages[0].content).toBe("读到了");
    expect(messages[1].content).toContain("未被修改");
  });

  it("闸门抛错：按拒绝处理（工具不执行，但仍回灌 tool 消息）", async () => {
    const executed: string[] = [];
    const streamChat = twoRounds(oneCall);
    const { deps } = makeDeps({
      streamChat: streamChat as never,
      getTools: () => ({
        tools: [{ type: "function", function: { name: "fs__write_file" } }],
        execute: async (call) => {
          executed.push(call.name);
          return { text: "写好了", ok: true };
        },
      }),
      confirmToolCalls: async () => {
        throw new Error("闸门炸了");
      },
    });

    await runAgentMentions("c1", [{ agentId: "a1", name: "X" }], "hi", deps);

    // 兜底方向是 deny：闸门坏掉的时刻最不该让危险操作裸奔。
    expect(executed).toEqual([]);
    const messages = toolMessages(streamChat);
    expect(messages).toHaveLength(1);
    expect(messages[0].content).toContain("未被修改");
    // 异常 ≠ 用户拒绝：模型不能把系统故障归因成用户的选择。
    expect(messages[0].content).toContain("确认流程异常");
    expect(messages[0].content).not.toContain("用户拒绝");
  });

  it("闸门返回条数与调用数不一致：按拒绝处理（对不上就不能信）", async () => {
    const executed: string[] = [];
    const streamChat = twoRounds(oneCall);
    const { deps } = makeDeps({
      streamChat: streamChat as never,
      getTools: () => ({
        tools: [{ type: "function", function: { name: "fs__write_file" } }],
        execute: async (call) => {
          executed.push(call.name);
          return { text: "写好了", ok: true };
        },
      }),
      confirmToolCalls: async () => [],
    });

    await runAgentMentions("c1", [{ agentId: "a1", name: "X" }], "hi", deps);

    expect(executed).toEqual([]);
    const messages = toolMessages(streamChat);
    expect(messages).toHaveLength(1);
    expect(messages[0].content).toContain("未被修改");
  });

  it("被拒的项在工具轨迹里标为「已拒绝」（用户要能确认自己真的拒了）", async () => {
    const toolEvents: { phase: string; denied?: boolean; denyCause?: string }[] = [];
    const streamChat = twoRounds(oneCall);
    const { deps } = makeDeps({
      streamChat: streamChat as never,
      getTools: () => ({
        tools: [{ type: "function", function: { name: "fs__write_file" } }],
        execute: async () => ({ text: "写好了", ok: true }),
      }),
      confirmToolCalls: async (calls) =>
        calls.map((c) => ({
          kind: "deny" as const,
          call: {
            id: c.id,
            name: c.function.name,
            argsJson: c.function.arguments,
            displayName: "写文件",
            risk: "write" as const,
            summary: "",
            source: "mcp" as const,
          },
          cause: "rule" as const,
        })),
      onToolTrace: (_id, e) => toolEvents.push(e),
    });

    await runAgentMentions("c1", [{ agentId: "a1", name: "X" }], "hi", deps);

    const end = toolEvents.find((e) => e.phase === "end");
    expect(end?.denied).toBe(true);
    // 拒绝原因随轨迹带出：任务汇总要能区分「用户拒」与「规则拒/闸门异常」
    expect(end?.denyCause).toBe("rule");
  });

  it("工具轨迹 end 带成功来源与被拒原因（任务区汇总依赖这两个字段）", async () => {
    const toolEvents: {
      phase: string;
      denied?: boolean;
      sources?: { id: string; title: string }[];
      denyCause?: string;
    }[] = [];
    const streamChat = twoRounds(oneCall);
    const { deps } = makeDeps({
      streamChat: streamChat as never,
      getTools: () => ({
        tools: [{ type: "function", function: { name: "fs__write_file" } }],
        execute: async () => ({
          text: "读到了",
          ok: true,
          sources: [{ id: "wiki/a", title: "页面 A" }],
        }),
      }),
      onToolTrace: (_id, e) => toolEvents.push(e),
    });

    await runAgentMentions("c1", [{ agentId: "a1", name: "X" }], "hi", deps);

    const end = toolEvents.find((e) => e.phase === "end");
    expect(end?.sources).toEqual([{ id: "wiki/a", title: "页面 A" }]);
    expect(end?.denyCause).toBeUndefined();
  });

  it("★ 拒绝后模型若再要工具，会**再次**被问（不因为上轮被拒就一路放行）", async () => {
    // 这是闸门最容易被绕过的地方：模型被拒一次后换个名字再调，
    // 如果「本轮已拒过」的去重表没按轮清空、或闸门只对第一轮生效，
    // 第二次就会静默执行。
    //
    // 去重表按 streamId 清空，而同一轮里同一个指纹才去重——
    // 所以这里要验的是「**新一轮的同名调用仍会被问**」。
    const asked: number[] = [];
    const execute = vi.fn(async () => ({ text: "写好了", ok: true }));
    const streamChat = twoRounds(oneCall);
    const { deps } = makeDeps({
      streamChat: streamChat as never,
      getTools: () => ({
        tools: [{ type: "function", function: { name: "fs__write_file" } }],
        execute,
      }),
      confirmToolCalls: async (calls) => {
        asked.push(calls.length);
        return calls.map((c) => ({
          kind: "deny" as const,
          call: {
            id: c.id,
            name: c.function.name,
            argsJson: c.function.arguments,
            displayName: "写文件",
            risk: "write" as const,
            summary: "",
            source: "mcp" as const,
          },
        }));
      },
    });

    await runAgentMentions("c1", [{ agentId: "a1", name: "X" }], "hi", deps);

    // 闸门被调用过（至少一次）
    expect(asked.length).toBeGreaterThanOrEqual(1);
    // 且整个过程里 execute 一次都没被调
    expect(execute).not.toHaveBeenCalled();
  });

  it("★ 多轮工具调用：每一轮都独立询问，不是一次问完就放行后续", async () => {
    // 三轮都要工具。每一轮都必须过闸门——
    // 如果闸门只在第一轮生效（或只在第一轮弹窗），第 2、3 轮就静默执行了。
    const rounds = [
      { text: "一", calls: [{ id: "c1", type: "function" as const, function: { name: "fs__a", arguments: "{}" } }] },
      { text: "二", calls: [{ id: "c2", type: "function" as const, function: { name: "fs__b", arguments: "{}" } }] },
      { text: "三", calls: [] as never[] },
    ];
    let round = 0;
    const streamChat = vi.fn(async (_p: unknown, _m: ChatMessage[], o: {
      onDelta: (t: string) => void;
      onToolCalls?: (c: unknown[]) => void;
    }) => {
      const r = rounds[round++];
      if (r.calls.length) o.onToolCalls?.(r.calls);
      if (r.text) o.onDelta(r.text);
      return r.text;
    });

    const askedNames: string[] = [];
    const execute = vi.fn(async () => ({ text: "ok", ok: true }));
    const { deps } = makeDeps({
      streamChat: streamChat as never,
      getTools: () => ({
        tools: [
          { type: "function", function: { name: "fs__a" } },
          { type: "function", function: { name: "fs__b" } },
        ],
        execute,
      }),
      confirmToolCalls: async (calls) => {
        askedNames.push(...calls.map((c) => c.function.name));
        return calls.map((c) => ({
          kind: "deny" as const,
          call: {
            id: c.id,
            name: c.function.name,
            argsJson: c.function.arguments,
            displayName: c.function.name,
            risk: "write" as const,
            summary: "",
            source: "mcp" as const,
          },
        }));
      },
    });

    await runAgentMentions("c1", [{ agentId: "a1", name: "X" }], "hi", deps);

    // 两轮两个不同的工具名，**两次都被问了**
    expect(askedNames).toEqual(["fs__a", "fs__b"]);
    // 且一次都没执行
    expect(execute).not.toHaveBeenCalled();
  });
});

describe("runAgentMentions 可视化（思考过程 / 工具轨迹）", () => {
  it("思考过程累积后回传全文，工具 start/end 各一次且带结果", async () => {
    const reasoningEvents: string[] = [];
    const toolEvents: { phase: string; name: string; ok?: boolean; result?: string }[] = [];
    const rounds = [
      {
        text: "",
        calls: [
          { id: "c1", type: "function" as const, function: { name: "srv__echo", arguments: '{"q":1}' } },
        ],
      },
      { text: "答", calls: [] as never[] },
    ];
    let round = 0;
    const streamChat = vi.fn(async (_p: unknown, _m: ChatMessage[], o: {
      onDelta: (t: string) => void;
      onToolCalls?: (c: unknown[]) => void;
      onReasoning?: (t: string) => void;
    }) => {
      const r = rounds[round++];
      if (round === 1) {
        o.onReasoning?.("先想");
        o.onReasoning?.("一下");
      }
      if (r.calls.length) o.onToolCalls?.(r.calls);
      if (r.text) o.onDelta(r.text);
      return r.text;
    });
    const { deps } = makeDeps({
      streamChat: streamChat as never,
      getTools: () => ({
        tools: [{ type: "function", function: { name: "srv__echo" } }],
        execute: async () => ({ text: "工具结果", ok: true }),
      }),
      onReasoning: (_id, text) => reasoningEvents.push(text),
      onToolTrace: (_id, e) => toolEvents.push(e),
    });

    await runAgentMentions("c1", [{ agentId: "a1", name: "X" }], "hi", deps);

    // 思考过程是累积全文（UI 直接替换显示）
    expect(reasoningEvents).toEqual(["先想", "先想一下"]);
    // 工具轨迹：一次 start + 一次 end，end 带 ok 与结果
    expect(toolEvents.map((e) => e.phase)).toEqual(["start", "end"]);
    expect(toolEvents[0].name).toBe("srv__echo");
    expect(toolEvents[1].ok).toBe(true);
    expect(toolEvents[1].result).toBe("工具结果");
  });

  it("没有工具/思考能力时不产生任何可视化事件", async () => {
    const onReasoning = vi.fn();
    const onToolTrace = vi.fn();
    const streamChat = vi.fn(async (_p: unknown, _m: ChatMessage[], o: { onDelta: (t: string) => void }) => {
      o.onDelta("好");
      return "好";
    });
    const { deps } = makeDeps({ streamChat: streamChat as never, onReasoning, onToolTrace });
    await runAgentMentions("c1", [{ agentId: "a1", name: "X" }], "hi", deps);
    expect(onReasoning).not.toHaveBeenCalled();
    expect(onToolTrace).not.toHaveBeenCalled();
  });
});

/**
 * 任务区终态（onRunSettled）：每个流恰好一次。
 *
 * 与 onTurnComplete 的分工：后者只管「有没有可记忆的文本」，完全无文本的失败
 * 不回调；任务记录需要每条流都有终态，否则会永远停在「进行中」。
 */
describe("runAgentMentions onRunSettled", () => {
  it("成功 → ok + 全文，且只回调一次", async () => {
    const onRunSettled = vi.fn();
    const { deps } = makeDeps({ onRunSettled });
    await runAgentMentions("c1", [{ agentId: "a1", name: "X" }], "hi", deps);
    expect(onRunSettled).toHaveBeenCalledTimes(1);
    expect(onRunSettled).toHaveBeenCalledWith(expect.any(String), {
      status: "ok",
      finalText: "你好",
    });
  });

  it("无绑定 → error（不进供应商，但任务必须有终态）", async () => {
    const onRunSettled = vi.fn();
    const { deps } = makeDeps({ getProfile: () => undefined, onRunSettled });
    await runAgentMentions("c1", [{ agentId: "a1", name: "X" }], "hi", deps);
    expect(onRunSettled).toHaveBeenCalledTimes(1);
    expect(onRunSettled).toHaveBeenCalledWith(expect.any(String), {
      status: "error",
      error: "未绑定 LLM 连接",
    });
  });

  it("供应商失败 → error + 原因（有部分文本时一并带出）", async () => {
    const onRunSettled = vi.fn();
    const { deps } = makeDeps({
      onRunSettled,
      streamChat: vi.fn(async (_p, _m, o: { onDelta: (t: string) => void }) => {
        o.onDelta("半");
        throw new Error("HTTP 500");
      }),
    });
    await runAgentMentions("c1", [{ agentId: "a1", name: "X" }], "hi", deps);
    expect(onRunSettled).toHaveBeenCalledTimes(1);
    expect(onRunSettled).toHaveBeenCalledWith(expect.any(String), {
      status: "error",
      finalText: "半",
      error: "HTTP 500",
    });
  });

  it("中止 → aborted + 已产生的文本（不记成失败）", async () => {
    const onRunSettled = vi.fn();
    const onLocalDelta = vi.fn();
    const { deps } = makeDeps({
      onRunSettled,
      onLocalDelta,
      streamChat: vi.fn(
        (_p: unknown, _m: unknown, o: { signal: AbortSignal; onDelta: (t: string) => void }) =>
          new Promise<string>((_res, rej) => {
            o.onDelta("半");
            o.signal.addEventListener("abort", () =>
              rej(new DOMException("AbortError", "AbortError")),
            );
          }),
      ),
    });
    const run = runAgentMentions("c1", [{ agentId: "a1", name: "X" }], "hi", deps);
    await vi.waitFor(() => expect(onLocalDelta).toHaveBeenCalledWith(expect.any(String), "半"));
    run.abortAll();
    await run;
    expect(onRunSettled).toHaveBeenCalledTimes(1);
    expect(onRunSettled).toHaveBeenCalledWith(expect.any(String), {
      status: "aborted",
      finalText: "半",
    });
  });

  it("读历史失败 → 整轮仍 reject（原行为），但终态先落定为 error", async () => {
    const onRunSettled = vi.fn();
    const { deps } = makeDeps({
      onRunSettled,
      fetchHistory: async () => {
        throw new Error("历史读取失败");
      },
    });
    await expect(
      runAgentMentions("c1", [{ agentId: "a1", name: "X" }], "hi", deps),
    ).rejects.toThrow("历史读取失败");
    expect(onRunSettled).toHaveBeenCalledTimes(1);
    expect(onRunSettled).toHaveBeenCalledWith(expect.any(String), {
      status: "error",
      error: "历史读取失败",
    });
  });
});

/**
 * Token 用量记账（d.32）：一次运行可能多轮 streamChat，usage 累加后成功收口只记一次；
 * 一次都没拿到记 null（未上报）；失败/中止不记（没跑完的用量口径不清）。
 */
describe("runAgentMentions token 用量记账（d.32）", () => {
  type Usage = { inputTokens?: number; outputTokens?: number; totalTokens?: number };

  it("多轮工具调用 usage 累加，成功收口时只记一次", async () => {
    const rounds = [
      {
        text: "我先查一下",
        usage: { totalTokens: 100 } as Usage,
        calls: [
          {
            id: "call_1",
            type: "function" as const,
            function: { name: "srv__echo", arguments: "{}" },
          },
        ],
      },
      { text: "查到了", usage: { inputTokens: 40, outputTokens: 10 } as Usage, calls: [] as never[] },
    ];
    let round = 0;
    const streamChat = vi.fn(async (_p: unknown, _m: ChatMessage[], o: {
      onDelta: (t: string) => void;
      onToolCalls?: (c: unknown[]) => void;
      onUsage?: (u: Usage) => void;
    }) => {
      const r = rounds[round++];
      if (r.calls.length) o.onToolCalls?.(r.calls);
      o.onUsage?.(r.usage);
      if (r.text) o.onDelta(r.text);
      return r.text;
    });
    const recordUsage = vi.fn();
    const { deps } = makeDeps({
      streamChat: streamChat as never,
      recordUsage,
      getTools: () => ({
        tools: [{ type: "function", function: { name: "srv__echo" } }],
        execute: async () => ({ text: "工具说", ok: true }),
      }),
    });

    await runAgentMentions("c1", [{ agentId: "a1", name: "X" }], "hi", deps);

    expect(streamChat).toHaveBeenCalledTimes(2); // 工具轮 + 答案轮
    expect(recordUsage).toHaveBeenCalledTimes(1);
    // 100（totalTokens）+ 40+10（没有 total 时用 input+output）
    expect(recordUsage).toHaveBeenCalledWith(
      profile.model,
      150,
      expect.objectContaining({
        profileId: "p1",
        profileLabel: "l",
        conversationId: "c1",
        streamId: expect.any(String),
      }),
    );
  });

  it("一次都没拿到 usage → 记 null（未上报），不记 0", async () => {
    const recordUsage = vi.fn();
    const { deps } = makeDeps({ recordUsage });
    await runAgentMentions("c1", [{ agentId: "a1", name: "X" }], "hi", deps);
    expect(recordUsage).toHaveBeenCalledTimes(1);
    expect(recordUsage).toHaveBeenCalledWith(
      profile.model,
      null,
      expect.objectContaining({ profileId: "p1", profileLabel: "l", conversationId: "c1" }),
    );
  });

  it("失败/中止的运行不记账", async () => {
    const recordUsage = vi.fn();
    const { deps } = makeDeps({
      recordUsage,
      streamChat: vi.fn(async (_p, _m, o: { onDelta: (t: string) => void; onUsage?: (u: Usage) => void }) => {
        o.onUsage?.({ totalTokens: 99 }); // 即便半途拿到过 usage，没跑完也不记
        o.onDelta("半");
        throw new Error("provider_error: HTTP 500");
      }) as never,
    });
    await runAgentMentions("c1", [{ agentId: "a1", name: "X" }], "hi", deps);
    expect(recordUsage).not.toHaveBeenCalled();
  });

  it("各轮都报齐 input/output → 记账附上拆分（参考价估算用）", async () => {
    const recordUsage = vi.fn();
    const streamChat = vi.fn(
      async (_p: unknown, _m: ChatMessage[], o: { onDelta: (t: string) => void; onUsage?: (u: Usage) => void }) => {
        o.onUsage?.({ inputTokens: 30, outputTokens: 5 });
        o.onDelta("好");
        return "好";
      },
    );
    const { deps } = makeDeps({ streamChat: streamChat as never, recordUsage });
    await runAgentMentions("c1", [{ agentId: "a1", name: "X" }], "hi", deps);
    expect(recordUsage).toHaveBeenCalledWith(
      profile.model,
      35,
      expect.objectContaining({
        profileId: "p1",
        profileLabel: "l",
        input: 30,
        output: 5,
        conversationId: "c1",
      }),
    );
  });

  it("有一轮没报拆分 → 宁可不给拆分，也不给少算一期的数字", async () => {
    const recordUsage = vi.fn();
    const rounds = [
      { usage: { inputTokens: 30, outputTokens: 5 } as Usage, calls: [ { id: "c1", type: "function" as const, function: { name: "srv__echo", arguments: "{}" } } ] },
      { usage: { totalTokens: 100 } as Usage, calls: [] as never[] },
    ];
    let round = 0;
    const streamChat = vi.fn(
      async (
        _p: unknown,
        _m: ChatMessage[],
        o: {
          onDelta: (t: string) => void;
          onUsage?: (u: Usage) => void;
          onToolCalls?: (c: unknown[]) => void;
        },
      ) => {
        const r = rounds[round++];
        if (r.calls.length) o.onToolCalls?.(r.calls);
        o.onUsage?.(r.usage);
        o.onDelta("好");
        return "好";
      },
    );
    const { deps } = makeDeps({
      streamChat: streamChat as never,
      recordUsage,
      getTools: () => ({
        tools: [{ type: "function", function: { name: "srv__echo" } }],
        execute: async () => ({ text: "工具说", ok: true }),
      }),
    });
    await runAgentMentions("c1", [{ agentId: "a1", name: "X" }], "hi", deps);
    expect(streamChat).toHaveBeenCalledTimes(2);
    // 总量照记 135，但拆分缺一轮 → 不写（写了就是把费用算少）
    expect(recordUsage).toHaveBeenCalledWith(
      profile.model,
      135,
      expect.objectContaining({ profileId: "p1", profileLabel: "l", conversationId: "c1" }),
    );
  });

  it("候选链：按**答话的候选**记账，并把留痕逐条交给触发端（d.48）", async () => {
    const recordUsage = vi.fn();
    const onAttempt = vi.fn();
    const streamChat = vi.fn(
      async (
        _p: unknown,
        _m: ChatMessage[],
        o: {
          onDelta: (t: string) => void;
          onUsage?: (u: Usage) => void;
          onAttempt?: (a: { profileId: string; profileLabel: string; model: string; ok: boolean; hop: number; kind?: string; usage?: Usage }) => void;
        },
      ) => {
        o.onAttempt?.({ profileId: "p1", profileLabel: "废 Key", model: "m", ok: false, kind: "rate", hop: 0 });
        o.onAttempt?.({
          profileId: "p2",
          profileLabel: "备用 Key",
          model: "kimi-v1",
          ok: true,
          hop: 1,
          usage: { inputTokens: 8, outputTokens: 2 },
        });
        o.onUsage?.({ inputTokens: 8, outputTokens: 2 });
        o.onDelta("好");
        return "好";
      },
    );
    const { deps } = makeDeps({ streamChat: streamChat as never, recordUsage, onAttempt });
    await runAgentMentions("c1", [{ agentId: "a1", name: "X" }], "hi", deps);
    expect(recordUsage).toHaveBeenCalledWith(
      "kimi-v1",
      10,
      expect.objectContaining({
        profileId: "p2",
        profileLabel: "备用 Key",
        input: 8,
        output: 2,
        conversationId: "c1",
      }),
    );
    expect(onAttempt).toHaveBeenCalledTimes(2);
    expect(onAttempt.mock.calls[0][1].profileId).toBe("p1");
  });

  /* ------------------------------------------------ P0-T1：回合用量与工具耗时 */

  /* 本地两轮流（与 HITL 段同式，但作用域独立，别跨 describe 借 helper）。 */
  function twoRoundStream(calls: unknown[]) {
    const rounds = [
      { text: "我先做一下", calls },
      { text: "做完了", calls: [] as never[] },
    ];
    let round = 0;
    return vi.fn(
      async (
        _p: unknown,
        _m: ChatMessage[],
        o: { onDelta: (t: string) => void; onToolCalls?: (c: unknown[]) => void },
      ) => {
        const r = rounds[round++];
        if (r.calls.length) o.onToolCalls?.(r.calls);
        if (r.text) o.onDelta(r.text);
        return r.text;
      },
    );
  }

  const echoCall = [
    { id: "call_1", type: "function" as const, function: { name: "srv__echo", arguments: "{}" } },
  ];
  const writeCall = [
    { id: "call_1", type: "function" as const, function: { name: "fs__write_file", arguments: '{"p":"a"}' } },
  ];

  it("turn_end 带 usage：轮次、拆分、缓存都写进回合日志（面板据此回答「贵在哪」）", async () => {
    const items: { type: string; streamId?: string; usage?: unknown }[] = [];
    const rounds = [
      {
        usage: { inputTokens: 800, outputTokens: 20, cacheReadTokens: 600, cacheWriteTokens: 0 },
        calls: [{ id: "c1", type: "function" as const, function: { name: "srv__echo", arguments: "{}" } }],
      },
      { usage: { inputTokens: 300, outputTokens: 120, cacheReadTokens: 250 }, calls: [] as never[] },
    ];
    let round = 0;
    const streamChat = vi.fn(
      async (
        _p: unknown,
        _m: ChatMessage[],
        o: {
          onDelta: (t: string) => void;
          onUsage?: (u: Usage) => void;
          onToolCalls?: (c: unknown[]) => void;
        },
      ) => {
        const r = rounds[round++];
        if (r.calls.length) o.onToolCalls?.(r.calls);
        o.onUsage?.(r.usage as Usage);
        o.onDelta("好");
        return "好";
      },
    );
    const { deps } = makeDeps({
      streamChat: streamChat as never,
      onRollout: (item) => items.push(item as never),
      getTools: () => ({
        tools: [{ type: "function", function: { name: "srv__echo" } }],
        execute: async () => ({ text: "工具说", ok: true }),
      }),
    });

    await runAgentMentions("c1", [{ agentId: "a1", name: "X" }], "hi", deps);

    const start = items.find((it) => it.type === "turn_start");
    const end = items.find((it) => it.type === "turn_end");
    expect(start?.streamId).toBeTruthy();
    // 同一条回合：用量必须挂在真正属于它的 streamId 上（多 mention 时不能串）。
    expect(end?.streamId).toBe(start?.streamId);
    expect((end as { status?: string }).status).toBe("ok");
    expect(end?.usage).toEqual({
      input: 1100,
      output: 140,
      cacheRead: 850,
      cacheWrite: 0,
      rounds: 2,
    });
  });

  it("供应商没报缓存字段时，usage 里不写 0 冒充「零缓存」", async () => {
    const items: { type: string; usage?: unknown }[] = [];
    const streamChat = vi.fn(
      async (_p: unknown, _m: ChatMessage[], o: { onDelta: (t: string) => void; onUsage?: (u: Usage) => void }) => {
        o.onUsage?.({ inputTokens: 10, outputTokens: 2 });
        o.onDelta("好");
        return "好";
      },
    );
    const { deps } = makeDeps({
      streamChat: streamChat as never,
      onRollout: (item) => items.push(item as never),
    });
    await runAgentMentions("c1", [{ agentId: "a1", name: "X" }], "hi", deps);
    const end = items.find((it) => it.type === "turn_end") as { usage?: Record<string, number> };
    expect(end.usage).toEqual({ input: 10, output: 2, rounds: 1 });
    expect(end.usage && "cacheRead" in end.usage).toBe(false);
  });

  it("tool_result 带真实耗时 ms；被拒的调用不记耗时（没执行就没有耗时）", async () => {
    const items: { type: string; ms?: number; denied?: boolean; id?: string }[] = [];
    const streamChat = twoRoundStream(echoCall);
    const { deps } = makeDeps({
      streamChat: streamChat as never,
      onRollout: (item) => items.push(item as never),
      getTools: () => ({
        tools: [{ type: "function", function: { name: "srv__echo" } }],
        execute: async () => {
          await new Promise((r) => setTimeout(r, 5));
          return { text: "工具说", ok: true };
        },
      }),
    });
    await runAgentMentions("c1", [{ agentId: "a1", name: "X" }], "hi", deps);
    const result = items.find((it) => it.type === "tool_result");
    expect(result?.ms).toBeTypeOf("number");
    expect(result?.ms).toBeGreaterThanOrEqual(0);
  });

  it("被拒的工具调用：tool_result 标记 denied 且不带 ms", async () => {
    const items: { type: string; ms?: number; denied?: boolean }[] = [];
    const streamChat = twoRoundStream(writeCall);
    const { deps } = makeDeps({
      streamChat: streamChat as never,
      onRollout: (item) => items.push(item as never),
      getTools: () => ({
        tools: [{ type: "function", function: { name: "fs__write_file" } }],
        execute: async () => ({ text: "写好了", ok: true }),
      }),
      confirmToolCalls: async (calls) =>
        calls.map((c) => ({
          kind: "deny" as const,
          call: {
            id: c.id,
            name: c.function.name,
            argsJson: c.function.arguments,
            displayName: "写文件",
            risk: "write" as const,
            summary: "",
            source: "mcp" as const,
          },
          cause: "user" as const,
        })),
    });
    await runAgentMentions("c1", [{ agentId: "a1", name: "X" }], "hi", deps);
    const result = items.find((it) => it.type === "tool_result");
    expect(result?.denied).toBe(true);
    expect(result?.ms).toBeUndefined();
  });
});


/* ------------------------------------------------ P3-T16：失败归因分类 */

describe("classifyTurnFailure（五抽屉 + 兜底）", () => {
  it("用户主动中断不算失败（中断是人的决定，不是系统失败）", () => {
    expect(classifyTurnFailure({ aborted: true })).toBeUndefined();
    const abort = Object.assign(new Error("aborted"), { name: "AbortError" });
    expect(classifyTurnFailure({ error: abort })).toBeUndefined();
  });

  it("上下文塞不下：400/413 与超限特征词命中", () => {
    expect(classifyTurnFailure({ error: new Error("400 context length exceeded") })).toBe(
      "context_overflow",
    );
  });

  it("模型拒答：只认供应商明确的安全/政策措辞", () => {
    expect(classifyTurnFailure({ error: new Error("content_filter triggered") })).toBe(
      "model_refusal",
    );
    expect(classifyTurnFailure({ error: new Error("模型拒答：内容政策不允许") })).toBe(
      "model_refusal",
    );
  });

  it("HITL 全拒：有拒绝且没有工具真的报错", () => {
    expect(classifyTurnFailure({ error: new Error("boom"), denials: 2, toolFailures: 0 })).toBe(
      "hitl_denied",
    );
    // 工具也报过错时归工具：拒绝只是过程，坏的工具才是根因。
    expect(classifyTurnFailure({ error: new Error("boom"), denials: 2, toolFailures: 1 })).toBe(
      "tool_error",
    );
  });

  it("工具报错与上游兜底", () => {
    expect(classifyTurnFailure({ error: new Error("boom"), toolFailures: 3 })).toBe("tool_error");
    expect(classifyTurnFailure({ error: new Error("502 bad gateway") })).toBe("provider_error");
    expect(classifyTurnFailure({ error: "socket hang up" })).toBe("provider_error");
  });

  it("成功收口只有 max_rounds 一类：回答出来了但任务被截断", () => {
    expect(classifyTurnFailure({ maxRounds: true })).toBe("max_rounds");
    expect(classifyTurnFailure({})).toBeUndefined();
  });
});

describe("turn_end.failure（P3-T16：新失败必落一类）", () => {
  const echoSpec = { type: "function", function: { name: "srv__echo" } };
  const echoCall = [
    { id: "call_1", type: "function" as const, function: { name: "srv__echo", arguments: "{}" } },
  ];

  it("工具轮不再有上限：连跑 30 轮工具后仍继续，直到模型自己给出答案（d.350）", async () => {
    const items: { type: string; status?: string; failure?: string; text?: string }[] = [];
    const onRunSettled = vi.fn();
    let rounds = 0;
    // 前 30 轮一直要工具；第 31 轮才收口。旧实现到第 12 轮就会强行收口并写「自动接着做」。
    const streamChat = vi.fn(
      async (
        _p: unknown,
        _m: ChatMessage[],
        o: { onDelta: (t: string) => void; onToolCalls?: (c: unknown[]) => void },
      ) => {
        rounds += 1;
        if (rounds <= 30) {
          o.onToolCalls?.(echoCall);
          o.onDelta("继续");
          return "继续";
        }
        o.onDelta("答案是 42");
        return "答案是 42";
      },
    );
    const { deps } = makeDeps({
      streamChat: streamChat as never,
      onRollout: (item) => items.push(item as never),
      onRunSettled,
      getTools: () => ({
        tools: [echoSpec as never],
        execute: async () => ({ text: "工具说", ok: true }),
      }),
    });

    await runAgentMentions("c1", [{ agentId: "a1", name: "X" }], "hi", deps);

    expect(rounds).toBe(31);
    expect(items.filter((it) => it.type === "tool_result")).toHaveLength(30);
    const finals = items
      .filter((it) => it.type === "assistant_final")
      .map((it) => it.text ?? "")
      .join("\n");
    expect(finals).toContain("答案是 42");
    // 不许再冒出「自动接着做」「预算上限」这类编排层旁白。
    expect(finals).not.toContain("自动接着做");
    expect(finals).not.toContain("预算上限");
    const end = items.find((it) => it.type === "turn_end");
    expect(end?.status).toBe("ok");
    expect(end?.failure).toBeUndefined();
    // 正常收口不带 maxRounds：界面不该再给「继续」入口。
    expect(onRunSettled.mock.calls[0][1]).toMatchObject({ status: "ok" });
    expect((onRunSettled.mock.calls[0][1] as { maxRounds?: boolean }).maxRounds).toBeFalsy();
  });

  it("任务清单没做完也不再自动续跑（d.350：由模型自己决定停不停）", async () => {
    localStorage.clear();
    resetTodoStore();
    setTodos("c1", [
      { content: "已完成的第一步", status: "completed" },
      { content: "还没做完的第二步", status: "in_progress" },
    ]);
    const items: { type: string; text?: string }[] = [];
    let rounds = 0;
    const streamChat = vi.fn(
      async (
        _p: unknown,
        _m: ChatMessage[],
        o: { onDelta: (t: string) => void },
      ) => {
        rounds += 1;
        o.onDelta("先给结论");
        return "先给结论";
      },
    );
    const { deps } = makeDeps({
      streamChat: streamChat as never,
      onRollout: (item) => items.push(item as never),
    });

    await runAgentMentions("c1", [{ agentId: "a1", name: "X" }], "hi", deps);

    // 模型一次就答完：不再因为清单里有未完成项而自动续跑。
    expect(rounds).toBe(1);
    const finals = items
      .filter((it) => it.type === "assistant_final")
      .map((it) => it.text ?? "")
      .join("\n");
    expect(finals).not.toContain("自动接着做");
    expect(finals).toContain("先给结论");
  });

  it("工具报错后上游挂掉：归 tool_error（不是笼统的 provider_error）", async () => {
    const items: { type: string; failure?: string; status?: string }[] = [];
    let round = 0;
    const streamChat = vi.fn(
      async (
        _p: unknown,
        _m: ChatMessage[],
        o: { onDelta: (t: string) => void; onToolCalls?: (c: unknown[]) => void },
      ) => {
        round += 1;
        if (round === 1) {
          o.onToolCalls?.(echoCall);
          return "";
        }
        throw new Error("502 bad gateway");
      },
    );
    const { deps } = makeDeps({
      streamChat: streamChat as never,
      onRollout: (item) => items.push(item as never),
      getTools: () => ({
        tools: [echoSpec as never],
        execute: async () => ({ text: "工具坏了", ok: false }),
      }),
    });
    await runAgentMentions("c1", [{ agentId: "a1", name: "X" }], "hi", deps);
    const end = items.find((it) => it.type === "turn_end");
    expect(end?.status).toBe("error");
    expect(end?.failure).toBe("tool_error");
  });

  it("被 HITL 拒绝后上游挂掉：归 hitl_denied（别让工具背锅）", async () => {
    const items: { type: string; failure?: string }[] = [];
    let round = 0;
    const streamChat = vi.fn(
      async (
        _p: unknown,
        _m: ChatMessage[],
        o: { onDelta: (t: string) => void; onToolCalls?: (c: unknown[]) => void },
      ) => {
        round += 1;
        if (round === 1) {
          o.onToolCalls?.([
            {
              id: "call_1",
              type: "function" as const,
              function: { name: "fs__write_file", arguments: '{"p":"a"}' },
            },
          ]);
          return "";
        }
        throw new Error("500 internal");
      },
    );
    const { deps } = makeDeps({
      streamChat: streamChat as never,
      onRollout: (item) => items.push(item as never),
      getTools: () => ({
        tools: [{ type: "function", function: { name: "fs__write_file" } } as never],
        execute: async () => ({ text: "写好了", ok: true }),
      }),
      confirmToolCalls: async (calls) =>
        calls.map((c) => ({
          kind: "deny" as const,
          call: {
            id: c.id,
            name: c.function.name,
            argsJson: c.function.arguments,
            displayName: "写文件",
            risk: "write" as const,
            summary: "",
            source: "mcp" as const,
          },
          cause: "user" as const,
        })),
    });
    await runAgentMentions("c1", [{ agentId: "a1", name: "X" }], "hi", deps);
    const end = items.find((it) => it.type === "turn_end");
    expect(end?.failure).toBe("hitl_denied");
  });

  it("成功回合不写 failure（正常完成不需要归因）", async () => {
    const items: { type: string; failure?: string }[] = [];
    const { deps } = makeDeps({ onRollout: (item) => items.push(item as never) });
    await runAgentMentions("c1", [{ agentId: "a1", name: "X" }], "hi", deps);
    const end = items.find((it) => it.type === "turn_end");
    expect(end?.failure).toBeUndefined();
  });
});

describe("assistant_final.evidence（P3-T15：完成即证据）", () => {
  function twoRound(calls: unknown[]) {
    const rounds = [
      { text: "我先做一下", calls },
      { text: "做完了", calls: [] as never[] },
    ];
    let round = 0;
    return vi.fn(
      async (
        _p: unknown,
        _m: ChatMessage[],
        o: { onDelta: (t: string) => void; onToolCalls?: (c: unknown[]) => void },
      ) => {
        const r = rounds[round++];
        if (r.calls.length) o.onToolCalls?.(r.calls);
        if (r.text) o.onDelta(r.text);
        return r.text;
      },
    );
  }

  const patchArgs = JSON.stringify({
    patch: "*** Begin Patch\n*** Update File: notes/待办.md\n@@\n-旧\n+新\n*** End Patch",
  });

  it("成功的写调用进 assistant_final.evidence：文件、动作、输出摘要都有", async () => {
    const items: { type: string; evidence?: { files: string[]; commands: string[]; outputDigest?: string } }[] = [];
    const { deps } = makeDeps({
      streamChat: twoRound([
        { id: "call_1", type: "function", function: { name: "file_patch", arguments: patchArgs } },
      ]) as never,
      onRollout: (item) => items.push(item as never),
      getTools: () => ({
        tools: [{ type: "function", function: { name: "file_patch" } } as never],
        execute: async () => ({ text: "已写入磁盘：notes/待办.md", ok: true }),
      }),
    });
    await runAgentMentions("c1", [{ agentId: "a1", name: "X" }], "hi", deps);
    const final = items.find((it) => it.type === "assistant_final");
    expect(final?.evidence?.files).toEqual(["notes/待办.md"]);
    expect(final?.evidence?.commands[0]).toContain("file_patch");
    expect(final?.evidence?.outputDigest).toContain("已写入磁盘");
  });

  it("纯问答回合没有证据：不写空对象冒充「查过无副作用」", async () => {
    const items: { type: string; evidence?: unknown }[] = [];
    const { deps } = makeDeps({ onRollout: (item) => items.push(item as never) });
    await runAgentMentions("c1", [{ agentId: "a1", name: "X" }], "hi", deps);
    const final = items.find((it) => it.type === "assistant_final");
    expect(final).toBeTruthy();
    expect(final?.evidence).toBeUndefined();
  });

  it("失败的写调用不算证据：它什么都没证明", async () => {
    const items: { type: string; evidence?: { files: string[] } }[] = [];
    const { deps } = makeDeps({
      streamChat: twoRound([
        { id: "call_1", type: "function", function: { name: "file_patch", arguments: patchArgs } },
      ]) as never,
      onRollout: (item) => items.push(item as never),
      getTools: () => ({
        tools: [{ type: "function", function: { name: "file_patch" } } as never],
        execute: async () => ({ text: "锚点匹配失败（match-failed）", ok: false }),
      }),
    });
    await runAgentMentions("c1", [{ agentId: "a1", name: "X" }], "hi", deps);
    const final = items.find((it) => it.type === "assistant_final");
    expect(final?.evidence).toBeUndefined();
  });

  it("溢出重试：废尝试里的证据不漏进最终成功轮（attempt 作用域重置）", async () => {
    // 回归：evidencePairs 曾声明在 once() 外，attempt0 里成功执行的 shell 命令
    // 会残留到 aggressive=1 的成功尝试，被误报成「这次回答的证据」。
    const items: { type: string; evidence?: { commands: string[]; outputDigest?: string } }[] = [];
    const prepareHistory = vi.fn(async (rows: ChatMessage[]) => rows);
    const overflow = () =>
      new Error(
        'provider_error: HTTP 400 {"error":{"message":"This model\'s maximum context length is 8192 tokens."}}',
      );
    let n = 0;
    const streamChat = vi.fn(
      async (
        _p: unknown,
        _m: ChatMessage[],
        o: { onDelta: (t: string) => void; onToolCalls?: (c: unknown[]) => void },
      ) => {
        n += 1;
        if (n === 1) {
          // attempt0 round0：执行一次写/读调用（会被记进 evidencePairs）
          o.onToolCalls?.([
            { id: "c0", type: "function", function: { name: "shell_exec", arguments: '{"cmd":"ls"}' } },
          ]);
          return "";
        }
        if (n === 2) {
          // attempt0 round1：抛上下文超限，触发重试；本尝试被丢弃
          throw overflow();
        }
        // attempt1（aggressive=1）：纯问答收口，不应带上一尝试的证据
        o.onDelta("好了");
        return "好了";
      },
    );
    const { deps } = makeDeps({
      prepareHistory,
      streamChat: streamChat as never,
      onRollout: (item) => items.push(item as never),
      getTools: () => ({
        tools: [{ type: "function", function: { name: "shell_exec" } } as never],
        execute: async () => ({ text: "done", ok: true }),
      }),
    });
    await runAgentMentions("c1", [{ agentId: "a1", name: "X" }], "hi", deps);

    // 确实发生了重试
    expect(streamChat).toHaveBeenCalledTimes(3);
    const final = items.find((it) => it.type === "assistant_final");
    expect(final).toBeTruthy();
    expect(final?.evidence).toBeUndefined();
  });

  it("溢出重试：废尝试的同名同参调用不漏进最终尝试的重复计数", async () => {
    // 回归：repeatedCalls 曾声明在 once() 外，attempt0 的两次相同 grep
    // 让 attempt1 的第一次 grep 被误告「本轮第 2 次完全相同」。
    const prepareHistory = vi.fn(async (rows: ChatMessage[]) => rows);
    const overflow = () =>
      new Error(
        'provider_error: HTTP 400 {"error":{"message":"This model\'s maximum context length is 8192 tokens."}}',
      );
    let n = 0;
    const seenToolTexts: string[] = [];
    const streamChat = vi.fn(
      async (
        _p: unknown,
        _m: ChatMessage[],
        o: { onDelta: (t: string) => void; onToolCalls?: (c: unknown[]) => void },
      ) => {
        n += 1;
        if (n === 1) {
          // attempt0 round0：两次同名同参 grep（不同 id）
          o.onToolCalls?.([
            { id: "a1", type: "function", function: { name: "grep", arguments: '{"q":"foo"}' } },
            { id: "a2", type: "function", function: { name: "grep", arguments: '{"q":"foo"}' } },
          ]);
          return "";
        }
        if (n === 2) throw overflow();
        if (n === 3) {
          // attempt1 round0：同样两次 grep，但计数应从头开始
          o.onToolCalls?.([
            { id: "b1", type: "function", function: { name: "grep", arguments: '{"q":"foo"}' } },
            { id: "b2", type: "function", function: { name: "grep", arguments: '{"q":"foo"}' } },
          ]);
          return "";
        }
        o.onDelta("好了");
        return "好了";
      },
    );
    const { deps } = makeDeps({
      prepareHistory,
      streamChat: streamChat as never,
      getTools: () => ({
        tools: [{ type: "function", function: { name: "grep" } } as never],
        execute: async (call: { arguments: string }) => {
          // 回灌给模型的工具消息文本会带重复提醒；这里只记录 attempt1 的
          // 第一发（b1）——它不该带「第 2 次」的旧计数。
          seenToolTexts.push(call.arguments);
          return { text: "hit", ok: true };
        },
      }),
    });
    // 工具结果（含重复提醒）在下一轮才回灌给模型：attempt1 round0 是 n=3，
    // 它产生的 tool 消息出现在 n=4 的 messages 里。
    await runAgentMentions("c1", [{ agentId: "a1", name: "X" }], "hi", deps);
    const attempt1Msgs = (deps.streamChat as ReturnType<typeof vi.fn>).mock.calls[3][1] as {
      role: string;
      content: string;
    }[];
    const toolTexts = attempt1Msgs
      .filter((m) => m.role === "tool" && String(m.content).includes("完全相同"))
      .map((m) => m.content);
    // attempt1 里的第一次 grep（b1）不该有重复提醒，只有第二次（b2）才有「第 1 次」
    expect(toolTexts.filter((t) => t.includes("第 2 次"))).toHaveLength(0);
    expect(toolTexts.filter((t) => t.includes("第 1 次"))).toHaveLength(1);
  });
});

describe("只读工具并行上限（P4/T19）", () => {
  it("一轮 5 个只读调用：并行度不超过 3，且确实并行（不串行白等）", async () => {
    let active = 0;
    let peak = 0;
    let round = 0;
    const calls = Array.from({ length: 5 }, (_, i) => ({
      id: `r${i}`,
      type: "function" as const,
      function: { name: "srv__read", arguments: JSON.stringify({ path: `f${i}.md` }) },
    }));
    const execute = vi.fn(async () => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active -= 1;
      return { text: "内容", ok: true };
    });
    const { deps } = makeDeps({
      streamChat: vi.fn(async (_p, _m, o: { onDelta: (t: string) => void; onToolCalls?: (c: unknown[]) => void }) => {
        round += 1;
        if (round === 1) {
          o.onToolCalls?.(calls);
          return "";
        }
        o.onDelta("都读完了");
        return "都读完了";
      }) as never,
      getTools: () => ({
        tools: calls.map((c) => ({ type: "function", function: { name: c.function.name } })) as never,
        meta: () => ({ risk: "read" as const }),
        execute,
      }),
    });

    await runAgentMentions("c1", [{ agentId: "a1", name: "X" }], "读这五个文件", deps);

    expect(execute).toHaveBeenCalledTimes(5);
    expect(peak).toBeLessThanOrEqual(MAX_PARALLEL_READS);
    expect(peak).toBeGreaterThan(1);
    expect(MAX_PARALLEL_READS).toBe(3);
  });

  it("工具超过兜底超时：不让对话一直挂着，回一条模型能照做的失败文案（d.186）", async () => {
    vi.useFakeTimers();
    try {
      let round = 0;
      const { send, deps } = makeDeps({
        getTools: () => ({
          tools: [{ type: "function", function: { name: "srv__hang", description: "x" } }],
          meta: () => ({ risk: "read" as const }),
          // 永不返回：模拟 MCP 服务端卡死
          execute: () => new Promise<{ text: string; ok: boolean }>(() => {}),
        }),
        streamChat: vi.fn(async (_p: LlmProfile, _msgs: ChatMessage[], o: StreamChatOpts) => {
          round += 1;
          if (round === 1) {
            o.onToolCalls?.([{ id: "t1", type: "function", function: { name: "srv__hang", arguments: "{}" } }]);
            return "";
          }
          return "换个办法试试。";
        }),
      });

      const run = runAgentMentions("c1", [{ agentId: "a1", name: "X" }], "跑一下", deps);
      // 推进到超过兜底超时（真等 180 秒不可能，所以用假时钟）
      await vi.advanceTimersByTimeAsync(TOOL_CALL_TIMEOUT_MS + 1000);
      await run;

      expect(TOOL_CALL_TIMEOUT_MS).toBe(180_000);
      // 模型真的看到了这条失败原因（否则它只能猜）
      const second = (deps.streamChat as ReturnType<typeof vi.fn>).mock.calls[1]?.[1] as ChatMessage[];
      const toolMsg = second.find((row) => row.role === "tool");
      expect(toolMsg?.content).toContain("超过 180 秒没有返回");
      expect(toolMsg?.content).toContain("不");
      // 这一轮是「成功收口」，不是错误气泡
      const frames = send.mock.calls.map((c: unknown[]) => c[0] as { type: string; text?: string });
      expect(frames.some((f) => f.type === "agent_error")).toBe(false);

    } finally {
      vi.useRealTimers();
    }
  });
});
describe("运行中插话（d.199）", () => {
  /**
   * 用户在两轮工具之间补了一句话：模型必须在这一轮继续时就看到它，
   * 而不是等整轮结束。这一例锁「看到了 + 顺序在工具结果之后」。
   */
  it("工具轮取走插话：下一轮请求里带这句 user 消息，且排在工具结果之后", async () => {
    const rounds = [
      {
        text: "我先查一下",
        calls: [
          {
            id: "call_1",
            type: "function" as const,
            function: { name: "srv__echo", arguments: "{}" },
          },
        ],
      },
      { text: "好，先跑测试", calls: [] as never[] },
    ];
    let round = 0;
    const streamChat = vi.fn(
      async (
        _p: unknown,
        _m: ChatMessage[],
        o: { onDelta: (t: string) => void; onToolCalls?: (c: unknown[]) => void },
      ) => {
        const r = rounds[round++];
        if (r.calls.length) o.onToolCalls?.(r.calls);
        if (r.text) o.onDelta(r.text);
        return r.text;
      },
    );
    const drainSteer = vi.fn(() => (drainSteer.mock.calls.length === 1 ? ["先跑测试"] : []));
    const { deps } = makeDeps({
      streamChat: streamChat as never,
      drainSteer,
      getTools: () => ({
        tools: [{ type: "function", function: { name: "srv__echo" } }],
        execute: async () => ({ text: "工具说：hi", ok: true }),
      }),
    });

    await runAgentMentions("c1", [{ agentId: "a1", name: "X" }], "改一下这个文件", deps);

    // 第一轮之前还没有工具结果，不算工具轮；这里只在第二轮取一次
    expect(drainSteer).toHaveBeenCalledTimes(1);
    const second = streamChat.mock.calls[1][1] as ChatMessage[];
    const steerIndex = second.findIndex((m) => m.role === "user" && m.content === "先跑测试");
    const toolIndex = second.findIndex((m) => m.role === "tool");
    expect(steerIndex).toBeGreaterThan(-1);
    // 排在工具结果之后：插进 tool_call/tool 之间会让供应商 400
    expect(toolIndex).toBeGreaterThan(-1);
    expect(steerIndex).toBeGreaterThan(toolIndex);
  });

  it("没有 drainSteer 时行为与加它之前一致（不注入任何 user 消息）", async () => {
    const rounds = [
      {
        text: "",
        calls: [
          {
            id: "call_1",
            type: "function" as const,
            function: { name: "srv__echo", arguments: "{}" },
          },
        ],
      },
      { text: "完成", calls: [] as never[] },
    ];
    let round = 0;
    const streamChat = vi.fn(
      async (
        _p: unknown,
        _m: ChatMessage[],
        o: { onDelta: (t: string) => void; onToolCalls?: (c: unknown[]) => void },
      ) => {
        const r = rounds[round++];
        if (r.calls.length) o.onToolCalls?.(r.calls);
        if (r.text) o.onDelta(r.text);
        return r.text;
      },
    );
    const { deps } = makeDeps({
      streamChat: streamChat as never,
      getTools: () => ({
        tools: [{ type: "function", function: { name: "srv__echo" } }],
        execute: async () => ({ text: "工具说：hi", ok: true }),
      }),
    });

    await runAgentMentions("c1", [{ agentId: "a1", name: "X" }], "改一下这个文件", deps);

    const second = streamChat.mock.calls[1][1] as ChatMessage[];
    expect(second.some((m) => m.role === "user" && m.content === "先跑测试")).toBe(false);
  });
});

describe("上游瞬时错误自动重试（d.203.4.108）", () => {
  /** 收集上行帧（本 describe 局部，不复用别的 describe 里的同名小工具）。 */
  const frames = (send: ReturnType<typeof vi.fn>, type: string) =>
    send.mock.calls.map((call) => call[0] as { type: string }).filter((frame) => frame.type === type);

  it("429/503 且这一轮还没吐字：退避后自动重试，第二次成功就当没失败过", async () => {
    let n = 0;
    const streamChat = vi.fn(async (_p: unknown, _m: unknown, o: { onDelta: (t: string) => void }) => {
      n += 1;
      if (n === 1) throw new LlmHttpError(503, "Service Unavailable", 1);
      o.onDelta("好");
      return "好";
    });
    const onUpstreamRetry = vi.fn();
    const { send, deps } = makeDeps({ streamChat, onUpstreamRetry });

    await runAgentMentions("c1", [{ agentId: "a1", name: "X" }], "hi", deps);

    expect(streamChat).toHaveBeenCalledTimes(2);
    expect(onUpstreamRetry).toHaveBeenCalledTimes(1);
    expect(onUpstreamRetry.mock.calls[0][0]).toMatchObject({ attempt: 1, max: 2 });
    expect(frames(send, "agent_error")).toHaveLength(0);
    expect(frames(send, "agent_finish")[0]).toMatchObject({ text: "好" });
  });

  it("降级提示先写进了输出也不挡重试：工具目录坏 + 首次 503 仍要退避重试（d.412 回归）", async () => {
    let n = 0;
    const streamChat = vi.fn(async (_p: unknown, _m: unknown, o: { onDelta: (t: string) => void }) => {
      n += 1;
      if (n === 1) throw new LlmHttpError(503, "Service Unavailable", 1);
      o.onDelta("恢复后的回答");
      return "恢复后的回答";
    });
    const onUpstreamRetry = vi.fn();
    // 工具目录构建失败会在 askUpstream 之前 emitDelta 一条降级提示进 acc/local。
    // 旧版用 acc==="" 判「没产出」，把这条提示当成已吐字 → 瞬时错误不再重试。
    const { send, deps } = makeDeps({
      streamChat,
      onUpstreamRetry,
      getTools: () => {
        throw new Error("MCP 目录读取失败：EACCES");
      },
    });

    await runAgentMentions("c1", [{ agentId: "a1", name: "X" }], "hi", deps);

    expect(streamChat).toHaveBeenCalledTimes(2);
    expect(onUpstreamRetry).toHaveBeenCalledTimes(1);
    expect(frames(send, "agent_error")).toHaveLength(0);
    // 收口文本含降级说明前缀 + 重试拿到的正文；关键是恢复后的回答在里面。
    const finish = frames(send, "agent_finish")[0] as { type: string; text?: string } | undefined;
    expect(String(finish?.text ?? "")).toContain("恢复后的回答");
  });

  it("连续三次都失败：按上限重试两次后放弃，错误照旧上报", async () => {
    const streamChat = vi.fn(async () => {
      throw new LlmHttpError(502, "Bad Gateway", 1);
    });
    const onUpstreamRetry = vi.fn();
    const { send, deps } = makeDeps({ streamChat, onUpstreamRetry });

    await runAgentMentions("c1", [{ agentId: "a1", name: "X" }], "hi", deps);

    expect(streamChat).toHaveBeenCalledTimes(3);
    expect(onUpstreamRetry).toHaveBeenCalledTimes(2);
    expect(frames(send, "agent_error")).toHaveLength(1);
  });

  it("已经吐过字再断：不重试（重试会让用户看到同一段话说两遍）", async () => {
    const streamChat = vi.fn(async (_p: unknown, _m: unknown, o: { onDelta: (t: string) => void }) => {
      o.onDelta("半");
      throw new LlmHttpError(503, "Service Unavailable", 1);
    });
    const onUpstreamRetry = vi.fn();
    const { send, deps } = makeDeps({ streamChat, onUpstreamRetry });

    await runAgentMentions("c1", [{ agentId: "a1", name: "X" }], "hi", deps);

    expect(streamChat).toHaveBeenCalledTimes(1);
    expect(onUpstreamRetry).not.toHaveBeenCalled();
    expect(frames(send, "agent_error")).toHaveLength(1);
    expect(frames(send, "agent_finish")[0]).toMatchObject({ text: "半" });
  });

  it("400 参数错不重试：重试只是把同一个错误再花一次钱", async () => {
    const streamChat = vi.fn(async () => {
      throw new LlmHttpError(400, "invalid request: bad tool schema");
    });
    const onUpstreamRetry = vi.fn();
    const { send, deps } = makeDeps({ streamChat, onUpstreamRetry });

    await runAgentMentions("c1", [{ agentId: "a1", name: "X" }], "hi", deps);

    expect(streamChat).toHaveBeenCalledTimes(1);
    expect(onUpstreamRetry).not.toHaveBeenCalled();
    expect(frames(send, "agent_error")).toHaveLength(1);
  });

  it("G1：带自托管重试标记的 streamChat 只问一次，外层不再放大（3×6 → 6）", async () => {
    const streamChat = vi.fn(async () => {
      throw new LlmHttpError(429, "Too Many Requests", 1);
    });
    // 模拟 streamChatRouted / modelAutoPilot：内部已有 MAX_ASKS=6 的路由状态机。
    Object.defineProperty(streamChat, SELF_MANAGED_RETRY, { value: true });
    const onUpstreamRetry = vi.fn();
    const { send, deps } = makeDeps({ streamChat, onUpstreamRetry });

    await runAgentMentions("c1", [{ agentId: "a1", name: "X" }], "hi", deps);

    expect(streamChat).toHaveBeenCalledTimes(1);
    expect(onUpstreamRetry).not.toHaveBeenCalled();
    expect(frames(send, "agent_error")).toHaveLength(1);
  });
});


describe("工具超时真的会请求取消（d.206）", () => {
  /** 第一轮要一个工具、第二轮收口；工具行为由调用方给。 */
  function toolRoundChat() {
    let round = 0;
    return vi.fn(
      async (
        _p: unknown,
        _m: unknown,
        o: { onDelta: (t: string) => void; onToolCalls?: (c: unknown[]) => void },
      ) => {
        round += 1;
        if (round % 2 === 1) {
          o.onToolCalls?.([{ id: `c${round}`, type: "function", function: { name: "srv__slow", arguments: "{}" } }]);
          return "";
        }
        o.onDelta("好");
        return "好";
      },
    );
  }

  function frames(send: ReturnType<typeof vi.fn>, type: string) {
    return send.mock.calls.map((call: unknown[]) => call[0] as { type: string }).filter((f) => f.type === type);
  }

  function toolRows(send: ReturnType<typeof vi.fn>, streamChat: ReturnType<typeof vi.fn>) {
    const requests = streamChat.mock.calls.map((call: unknown[]) => call[1] as ChatMessage[]);
    const last = requests.at(-1) ?? [];
    return last.filter((row) => row.role === "tool").map((row) => String(row.content));
  }

  it("超过兜底时限：abort 这次调用（命令/MCP 会真的停下），文案说清「能停的停了」", async () => {
    const seen: AbortSignal[] = [];
    const streamChat = toolRoundChat();
    const { send, deps } = makeDeps({
      streamChat: streamChat as never,
      // 产品里是 180 秒；测试压到 1 秒才能验「超时那一刻真的 abort 了」。
      toolTimeoutMs: 1000,
      getTools: () => ({
        tools: [{ type: "function", function: { name: "srv__slow", description: "x" } }],
        meta: () => ({ risk: "read" as const }),
        execute: (_call: unknown, opts?: { signal?: AbortSignal }) => {
          if (opts?.signal) seen.push(opts.signal);
          return new Promise<{ text: string; ok: boolean }>(() => {});
        },
      }),
    });

    await runAgentMentions("c1", [{ agentId: "a1", name: "X" }], "跑个慢工具", deps);

    expect(seen).toHaveLength(1);
    // 关键断言：超时不是「不再等」——它必须把这次调用的信号 abort 掉，
    // 否则命令进程树、MCP 请求会在没人等之后继续跑。
    expect(seen[0].aborted).toBe(true);
    const texts = toolRows(send, streamChat as ReturnType<typeof vi.fn>);
    const timeoutRow = texts.find((text) => text.includes("没有返回")) ?? "";
    expect(timeoutRow).toContain("已经请求取消这次调用");
    expect(timeoutRow).toContain("能停的（本机命令、MCP 调用）会真的停下");
    expect(timeoutRow).toContain("这不算任务失败");
    // 超时是一条工具结果，不是整轮失败：这一轮照样收口。
    expect(frames(send, "agent_error")).toHaveLength(0);
    expect(frames(send, "agent_finish")).toHaveLength(1);
  });

  it("在时限内返回：不加取消，正常结果照旧回给模型", async () => {
    const seen: AbortSignal[] = [];
    const streamChat = toolRoundChat();
    const { send, deps } = makeDeps({
      streamChat: streamChat as never,
      toolTimeoutMs: 1000,
      getTools: () => ({
        tools: [{ type: "function", function: { name: "srv__slow", description: "x" } }],
        meta: () => ({ risk: "read" as const }),
        execute: async (_call: unknown, opts?: { signal?: AbortSignal }) => {
          if (opts?.signal) seen.push(opts.signal);
          return { text: "工具结果-正常", ok: true };
        },
      }),
    });

    await runAgentMentions("c1", [{ agentId: "a1", name: "X" }], "跑个快工具", deps);

    expect(seen).toHaveLength(1);
    expect(seen[0].aborted).toBe(false);
    expect(toolRows(send, streamChat as ReturnType<typeof vi.fn>).join("|")).toContain("工具结果-正常");
  });
});

describe("核心工具常驻改成注册时声明（d.207）", () => {
  /** 造一份「超过阈值」的工具目录：24 个陌生工具 + 1 个声明了 core 的工具。 */
  function manyTools(declaredCore?: string) {
    const tools = Array.from({ length: 24 }, (_, index) => ({
      type: "function" as const,
      function: { name: `srv__tool_${index}`, description: "x", parameters: { type: "object", properties: {} } },
    }));
    tools.push({
      type: "function" as const,
      function: { name: "company_search", description: "公司库检索", parameters: { type: "object", properties: {} } },
    });
    return {
      tools,
      meta: (name: string) =>
        name === "company_search" && declaredCore === name ? { risk: "read" as const, core: true } : undefined,
      execute: async () => ({ text: "结果", ok: true }),
    };
  }

  /** 第一轮请求里模型的工具清单（按名字）。 */
  function firstRequestToolNames(streamChat: unknown): string[] {
    const first = (streamChat as { mock: { calls: unknown[][] } }).mock.calls[0];
    const opts = first?.[2] as { tools?: { function?: { name?: string } }[] } | undefined;
    return (opts?.tools ?? [])
      .map((tool) => tool.function?.name)
      .filter((name): name is string => typeof name === "string");
  }

  it("桥声明 core 的本地工具会占常驻名额（不在旧名单里也一样）", async () => {
    const { deps } = makeDeps({ getTools: () => manyTools("company_search") });

    await runAgentMentions("c1", [{ agentId: "a1", name: "X" }], "嗯", deps);

    const names = firstRequestToolNames(deps.streamChat);
    expect(names).toContain("company_search");
    // 一个连 tool_search 都算上：确认确实进了「按需发现」模式（否则这条断言没有意义）
    expect(names).toContain("tool_search");
  });

  it("没声明的工具不占常驻名额（挤掉也不该被误钉）", async () => {
    const { deps } = makeDeps({ getTools: () => manyTools(undefined) });

    await runAgentMentions("c1", [{ agentId: "a1", name: "X" }], "嗯", deps);

    const names = firstRequestToolNames(deps.streamChat);
    expect(names).not.toContain("company_search");
    expect(names).toContain("tool_search");
  });
});

describe("主对话进度上报（d.214）", () => {
  it("每开一轮报一次，执行工具时补一条工具名（只说事实，不报百分比）", async () => {
    const rounds = [
      {
        text: "",
        calls: [
          {
            id: "call_1",
            type: "function" as const,
            function: { name: "srv__echo", arguments: '{"q":"hi"}' },
          },
        ],
      },
      { text: "查到了：hi", calls: [] as never[] },
    ];
    let round = 0;
    const streamChat = vi.fn(async (_p: unknown, _m: ChatMessage[], o: {
      onDelta: (t: string) => void;
      onToolCalls?: (c: unknown[]) => void;
    }) => {
      const r = rounds[round++];
      if (!r) return "";
      if (r.calls.length) o.onToolCalls?.(r.calls);
      if (r.text) o.onDelta(r.text);
      return r.text;
    });
    const onProgress = vi.fn();
    const { deps } = makeDeps({
      streamChat: streamChat as never,
      onProgress,
      getTools: () => ({
        tools: [{ type: "function", function: { name: "srv__echo" } }],
        execute: async () => ({ text: "工具说：hi", ok: true }),
      }),
    });

    await runAgentMentions("c1", [{ agentId: "a1", name: "X" }], "hi", deps);

    // 第一轮：先「在思考」，再「正在执行 srv__echo」；第二轮：进入下一轮思考。
    // 顺序就是用户在界面上该看到的顺序——先有轮次，再有工具名。
    expect(onProgress.mock.calls.map(([event]) => event)).toEqual([
      { round: 1, phase: "round" },
      { round: 1, phase: "tool", tool: "srv__echo" },
      { round: 2, phase: "round" },
    ]);
  });

  it("不传 onProgress 时行为不变（缺省不上报，不抛错）", async () => {
    const { deps } = makeDeps();
    await expect(runAgentMentions("c1", [{ agentId: "a1", name: "X" }], "hi", deps)).resolves.toMatchObject({
      abortAll: expect.any(Function),
    });
  });
});

/**
 * 上下文估算校准采样（d.215）：供应商报了 inputTokens 就把「估算 vs 实际」交出去，
 * 让 agentContext/calibration.ts 记一条样本；没报就什么都不做（不能拿 0 当样本）。
 */
describe("上下文估算校准采样（d.215）", () => {
  type Usage = { inputTokens?: number; outputTokens?: number; totalTokens?: number };

  it("供应商报了 inputTokens：把模型、估算值与实际值一起交出去", async () => {
    const onContextSample = vi.fn();
    const { deps } = makeDeps({
      onContextSample,
      streamChat: vi.fn(async (_p, _m, o: { onDelta: (t: string) => void; onUsage?: (u: Usage) => void }) => {
        o.onUsage?.({ inputTokens: 12_000, outputTokens: 40 });
        o.onDelta("好");
        return "好";
      }),
    });

    await runAgentMentions("c1", [{ agentId: "a1", name: "X" }], "hi", deps);

    expect(onContextSample).toHaveBeenCalledTimes(1);
    expect(onContextSample.mock.calls[0]?.[0]).toMatchObject({ model: "m", actual: 12_000 });
    expect(onContextSample.mock.calls[0]?.[0].estimated).toBeGreaterThan(0);
  });

  it("只报了 totalTokens：不采样（缺提示侧数字，等于不知道实际占了多少上下文）", async () => {
    const onContextSample = vi.fn();
    const { deps } = makeDeps({
      onContextSample,
      streamChat: vi.fn(async (_p, _m, o: { onDelta: (t: string) => void; onUsage?: (u: Usage) => void }) => {
        o.onUsage?.({ totalTokens: 99 });
        o.onDelta("好");
        return "好";
      }),
    });

    await runAgentMentions("c1", [{ agentId: "a1", name: "X" }], "hi", deps);

    expect(onContextSample).not.toHaveBeenCalled();
  });

  it("采样回调抛错不影响这一轮收口", async () => {
    const { send, deps } = makeDeps({
      onContextSample: () => {
        throw new Error("采样炸了");
      },
      streamChat: vi.fn(async (_p, _m, o: { onDelta: (t: string) => void; onUsage?: (u: Usage) => void }) => {
        o.onUsage?.({ inputTokens: 9_000, outputTokens: 10 });
        o.onDelta("好");
        return "好";
      }),
    });

    await runAgentMentions("c1", [{ agentId: "a1", name: "X" }], "hi", deps);

    const types = send.mock.calls.map((c: unknown[]) => (c[0] as { type: string }).type);
    expect(types).not.toContain("agent_error");
    expect(types).toContain("agent_finish");
  });
});
/**
 * 工作区 hooks（PreToolUse）：在人工闸门放行之后、bridge.execute 之前。
 *
 * 1. 拒绝时不执行工具，回灌文案说明「被 hooks 拒绝」而不是「用户拒绝」；
 * 2. 轨迹 `denyCause === "hook"`；
 * 3. 允许时行为与没接 hooks 一样（工具照常执行）。
 */
describe("runAgentMentions 工作区 hooks（PreToolUse）", () => {
  function twoRounds(calls: unknown[]) {
    const rounds = [
      { text: "我先做一下", calls },
      { text: "做完了", calls: [] as never[] },
    ];
    let round = 0;
    return vi.fn(async (_p: unknown, _m: ChatMessage[], o: {
      onDelta: (t: string) => void;
      onToolCalls?: (c: unknown[]) => void;
    }) => {
      const r = rounds[round++];
      if (r.calls.length) o.onToolCalls?.(r.calls);
      if (r.text) o.onDelta(r.text);
      return r.text;
    });
  }

  const oneCall = [
    { id: "call_1", type: "function" as const, function: { name: "file_write", arguments: '{"path":"src/a.ts"}' } },
  ];

  function toolMessages(streamChat: unknown): { content: string; tool_call_id?: string }[] {
    const second = (streamChat as ReturnType<typeof vi.fn>).mock.calls[1][1] as ChatMessage[];
    return second.filter((m) => m.role === "tool") as never;
  }

  it("preToolUse 拒绝：bridge.execute 不被调用，回灌 hook 原因，轨迹 denyCause=hook", async () => {
    const execute = vi.fn(async () => ({ text: "写好了", ok: true }));
    const events: { phase: string; denied?: boolean; denyCause?: string }[] = [];
    const preToolUse = vi.fn(async () => ({
      decision: "deny" as const,
      reason: '第 1 条 hook「node scripts/check.js」：不许写 src',
    }));
    const streamChat = twoRounds(oneCall);
    const { deps } = makeDeps({
      streamChat: streamChat as never,
      getTools: () => ({
        tools: [{ type: "function", function: { name: "file_write" } }],
        execute,
      }),
      preToolUse,
      onToolTrace: (_id, e) => events.push(e),
    });

    await runAgentMentions("c1", [{ agentId: "a1", name: "X" }], "hi", deps);

    expect(preToolUse).toHaveBeenCalledWith(
      { name: "file_write", arguments: '{"path":"src/a.ts"}' },
      expect.objectContaining({ agentId: "a1", streamId: expect.any(String) }),
    );
    expect(execute).not.toHaveBeenCalled();
    const content = toolMessages(streamChat)[0].content;
    expect(content).toContain("hooks");
    expect(content).toContain("node scripts/check.js");
    expect(content).toContain("不许写 src");
    expect(content).toContain("未被修改");
    // 不能说成用户拒绝：模型会去劝用户，而不是改参数。
    expect(content).not.toContain("用户拒绝了");
    const end = events.find((e) => e.phase === "end");
    expect(end).toMatchObject({ denied: true, denyCause: "hook" });
  });

  it("preToolUse 允许：工具照常执行，轨迹不带 denyCause", async () => {
    const execute = vi.fn(async () => ({ text: "写好了", ok: true }));
    const events: { phase: string; denied?: boolean; denyCause?: string }[] = [];
    const streamChat = twoRounds(oneCall);
    const { deps } = makeDeps({
      streamChat: streamChat as never,
      getTools: () => ({
        tools: [{ type: "function", function: { name: "file_write" } }],
        execute,
      }),
      preToolUse: async () => ({ decision: "allow" as const }),
      onToolTrace: (_id, e) => events.push(e),
    });

    await runAgentMentions("c1", [{ agentId: "a1", name: "X" }], "hi", deps);

    expect(execute).toHaveBeenCalledTimes(1);
    expect(toolMessages(streamChat)[0].content).toBe("写好了");
    const end = events.find((e) => e.phase === "end");
    expect(end?.denyCause).toBeUndefined();
    expect(end?.denied).toBeUndefined();
  });

  it("preToolUse 抛错：按拒绝处理（fail-closed），工具不执行", async () => {
    const execute = vi.fn(async () => ({ text: "写好了", ok: true }));
    const streamChat = twoRounds(oneCall);
    const { deps } = makeDeps({
      streamChat: streamChat as never,
      getTools: () => ({
        tools: [{ type: "function", function: { name: "file_write" } }],
        execute,
      }),
      preToolUse: async () => {
        throw new Error("hooks 运行器炸了");
      },
    });

    await runAgentMentions("c1", [{ agentId: "a1", name: "X" }], "hi", deps);

    expect(execute).not.toHaveBeenCalled();
    const content = toolMessages(streamChat)[0].content;
    expect(content).toContain("hooks 执行器异常");
    expect(content).toContain("hooks 运行器炸了");
    expect(content).toContain("未被修改");
  });

  it("P1-A：onTurnItem 只发本地强类型事件，不拦住生成", async () => {
    const received: { type?: string; seq?: number }[] = [];
    const { deps } = makeDeps({
      onTurnItem: (item) => {
        received.push(item as { type?: string; seq?: number });
        if (received.length === 1) throw new Error("投影侧坏了也不该拦住生成");
      },
    });
    await runAgentMentions("c1", [{ agentId: "a1", name: "X" }], "你好", deps);
    expect(received.map((i) => i.type)).toEqual(["userMessage", "agentMessage"]);
    expect(received.map((i) => i.seq)).toEqual([0, 1]);
  });
});
