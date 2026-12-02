import { describe, expect, it, vi } from "vitest";
import type { LlmProfile } from "../store/llm.js";
import { createAsyncCompaction } from "./agentContext/asyncCompaction.js";
import {
  runAgentMentions,
  turnDiffTextOf,
  withAsyncSummaryToHistory,
  type TurnDiffSnapshotEvent,
} from "./agentStream.js";
import type { ChatMessage } from "./llmClient.js";

const profile: LlmProfile = { id: "p1", label: "l", provider: "openai", apiKey: "k", model: "m" };

type ToolCallWire = {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
};

type StreamOpts = {
  onDelta?: (t: string) => void;
  onToolCalls?: (calls: ToolCallWire[]) => void;
  /** agentStream 传给适配层的可选增量钩子（当前 llmClient 未实现）。 */
  onToolCallDelta?: (delta: { index?: number; name?: string; arguments: string }) => void;
  onFinish?: (reason: string) => void;
  tools?: unknown[];
};

function makeDeps(
  rounds: Array<(o: StreamOpts) => void | Promise<void>>,
  onTurnDiff?: (snapshot: TurnDiffSnapshotEvent) => void,
) {
  let index = 0;
  const executed: Array<{ name: string; arguments: string }> = [];
  const streamChat = vi.fn(async (_p: unknown, _msgs: unknown, o: StreamOpts) => {
    const round = rounds[Math.min(index, rounds.length - 1)];
    index += 1;
    await round?.(o);
    return "";
  });
  const send = vi.fn();
  return {
    executed,
    streamChat,
    deps: {
      getProfile: () => profile,
      getPrompt: () => "sys",
      fetchHistory: async () => [] as ChatMessage[],
      streamChat: streamChat as never,
      send,
      onLocalDelta: vi.fn(),
      onTurnDiff,
      getTools: () => ({
        tools: [{ type: "function", function: { name: "file_patch", description: "patch" } }],
        execute: async (call: { name: string; arguments: string }) => {
          executed.push({ name: call.name, arguments: call.arguments });
          return { ok: true, text: "patched" };
        },
      }),
    } satisfies Parameters<typeof runAgentMentions>[3],
  };
}

const PATCH_ARGS = JSON.stringify({
  path: "src/foo.ts",
  patch: "*** Begin Patch\n+added\n-removed\n*** End Patch",
});

describe("onTurnDiff：流式补丁预览", () => {
  it("增量片段 400ms 节流，工具完成强制上报，且不改最终工具参数", async () => {
    let now = 1000;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => now);
    try {
      const onTurnDiff = vi.fn<(snapshot: TurnDiffSnapshotEvent) => void>();
      const { deps, executed } = makeDeps(
        [
          (o) => {
            o.onToolCallDelta?.({ index: 0, name: "file_patch", arguments: PATCH_ARGS.slice(0, 30) });
            now += 50;
            o.onToolCallDelta?.({ index: 0, name: "file_patch", arguments: PATCH_ARGS.slice(0, 60) });
            now += 50;
            o.onToolCalls?.([
              { id: "t1", type: "function", function: { name: "file_patch", arguments: PATCH_ARGS } },
            ]);
          },
          (o) => o.onDelta?.("完成"),
        ],
        onTurnDiff,
      );

      await runAgentMentions("c1", [{ agentId: "a1", name: "X" }], "改一下", deps);

      // 第一次立刻发；第二次与 onToolCalls 都在 400ms 内被节流；工具完成强制补最后一条。
      expect(onTurnDiff).toHaveBeenCalledTimes(2);
      expect(onTurnDiff.mock.calls[0][0]).toMatchObject({
        turnId: expect.any(String),
        text: "正在编辑 src/foo.ts (+1/-1)",
        edits: [{ path: "src/foo.ts", added: 1, removed: 1 }],
      });
      expect(onTurnDiff.mock.calls[1][0].text).toBe("正在编辑 src/foo.ts (+1/-1)");
      // 预览只是旁路：落盘用的仍是上游给的完整 JSON，一字节没被片段改写。
      expect(executed[0]?.arguments).toBe(PATCH_ARGS);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("畸形片段不抛错、不上报；非写工具不触发预览", async () => {
    const onTurnDiff = vi.fn();
    const { deps } = makeDeps(
      [
        (o) => {
          o.onToolCallDelta?.({ index: 0, name: "file_patch", arguments: '{"path":' });
          o.onToolCallDelta?.({ index: 1, name: "not_a_file_tool", arguments: PATCH_ARGS });
          o.onToolCalls?.([
            { id: "t1", type: "function", function: { name: "not_a_file_tool", arguments: "{}" } },
          ]);
        },
        (o) => o.onDelta?.("完成"),
      ],
      onTurnDiff,
    );

    await expect(runAgentMentions("c1", [{ agentId: "a1", name: "X" }], "hi", deps)).resolves.toBeDefined();
    expect(onTurnDiff).not.toHaveBeenCalled();
  });

  it("文案与空快照：单个文件直出路径，多文件累计并标数", () => {
    expect(turnDiffTextOf([])).toBe("");
    expect(turnDiffTextOf([{ path: "src/a.ts", added: 12, removed: 3 }])).toBe(
      "正在编辑 src/a.ts (+12/-3)",
    );
    expect(
      turnDiffTextOf([
        { path: "src/a.ts", added: 2, removed: 1 },
        { path: "src/b.ts", added: 3, removed: 0 },
      ]),
    ).toBe("正在编辑 src/a.ts 等 2 个文件 (+5/-1)");
  });
});

describe("异步压缩：下一轮摘要与签名失效", () => {
  const input = {
    systemPrompt: "你是和鸣",
    toolsJson: '[{"name":"file_patch"}]',
    older: [{ role: "user" as const, content: "早前消息" }],
  };
  const prepared: ChatMessage[] = [
    { role: "system", content: "【早期对话摘要】\n旧摘要" },
    { role: "user", content: "最近一条" },
  ];

  it("阈值以下不启动；达阈值预取；签名变化作废；take 只交出一次", async () => {
    const summarize = vi.fn(async () => "【早期对话摘要】\n新摘要");
    const compaction = createAsyncCompaction({ summarize });

    compaction.meter(0.5, input);
    expect(summarize).not.toHaveBeenCalled();
    expect(compaction.ready()).toBe(false);

    compaction.meter(0.9, input);
    await compaction.flush();
    expect(summarize).toHaveBeenCalledTimes(1);
    expect(compaction.ready()).toBe(true);

    // 历史条数变化 → 签名失效，旧摘要不能混进新前缀。
    const changed = { ...input, older: [...input.older, { role: "user" as const, content: "新消息" }] };
    compaction.meter(0.9, changed);
    expect(compaction.ready()).toBe(false);
    await compaction.flush();
    expect(summarize).toHaveBeenCalledTimes(2);

    const injected = withAsyncSummaryToHistory(prepared, compaction.take());
    expect(injected).not.toBe(prepared);
    expect(injected[0].role).toBe("system");
    expect(String(injected[0].content)).toContain("新摘要");
    expect(injected[1]).toEqual({ role: "user", content: "最近一条" });
    expect(compaction.take()).toBeNull();
  });

  it("未配置摘要时完全不注入：原数组原引用返回", () => {
    expect(withAsyncSummaryToHistory(prepared, null)).toBe(prepared);
    expect(withAsyncSummaryToHistory(prepared, undefined)).toBe(prepared);
    expect(withAsyncSummaryToHistory(prepared, "   ")).toBe(prepared);
  });
});
