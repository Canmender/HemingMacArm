import { describe, expect, it } from "vitest";
import { buildAgentContext, type BuiltContext } from "./context.js";
import {
  appendContextUpdate,
  buildCacheSafeContext,
  CONTEXT_UPDATE_END,
  CONTEXT_UPDATE_START,
} from "./cacheSafeContext.js";
import { fingerprintSnapshot } from "./snapshotPin.js";
import { fingerprintOf, observeFingerprint, resetFingerprints } from "../promptCache/breakDetection.js";

function built(overrides: Partial<BuiltContext> = {}): BuiltContext {
  const base: BuiltContext = {
    baseSection: "你是和鸣",
    rulesSection: "",
    filesSection: "",
    runtimeSection: "",
    memorySection: "",
    skillsSection: "",
    systemPrompt: "你是和鸣",
    recalled: { semantic: [], episodic: [], working: [] },
    skills: [],
    recallTrace: {
      injected: [],
      dropped: [],
      scores: {},
      boosts: {},
      superseded: [],
      counts: { semantic: 0, episodic: 0, working: 0 },
    },
  };
  return { ...base, ...overrides };
}

describe("buildCacheSafeContext", () => {
  it("system 只留人设与项目约定，动态段落全部下沉", () => {
    const out = buildCacheSafeContext(
      built({
        rulesSection: "## 项目约定\n用 pnpm",
        runtimeSection: "## 运行环境\n现在是 12:00",
        filesSection: "## 本轮引用\na.md",
        memorySection: "## 记忆\n用户喜欢简洁",
        skillsSection: "## 技能\ncode-review",
      }),
    );
    expect(out.systemPrompt).toBe("你是和鸣\n\n## 项目约定\n用 pnpm");
    expect(out.dynamicUpdate).toContain(CONTEXT_UPDATE_START);
    expect(out.dynamicUpdate).toContain("现在是 12:00");
    expect(out.dynamicUpdate).toContain("a.md");
    expect(out.dynamicUpdate).toContain("用户喜欢简洁");
    expect(out.dynamicUpdate).toContain("code-review");
    expect(out.dynamicUpdate.endsWith(CONTEXT_UPDATE_END)).toBe(true);
    // 动态段绝不回流进 system
    expect(out.systemPrompt).not.toContain("现在是 12:00");
    expect(out.systemPrompt).not.toContain("用户喜欢简洁");
  });

  it("20 轮里每轮变化 todos/now/contextUsage/记忆，system 逐字节不变", () => {
    const first = buildCacheSafeContext(
      built({
        rulesSection: "## 项目约定\n用 pnpm",
        runtimeSection: "## 运行环境\n- 根目录 D:/Heming",
        memorySection: "## 记忆\n第 0 轮",
      }),
    );
    for (let turn = 1; turn <= 20; turn++) {
      const next = buildCacheSafeContext(
        built({
          rulesSection: "## 项目约定\n用 pnpm",
          runtimeSection: `## 运行环境\n- 根目录 D:/Heming\n- 现在 ${turn}:00\n- 上下文 ${turn}%\n- 待办 ${turn} 项`,
          memorySection: `## 记忆\n第 ${turn} 轮`,
          skillsSection: turn % 2 ? "## 技能\ncode-review" : "",
        }),
      );
      expect(next.systemPrompt).toBe(first.systemPrompt);
      expect(next.dynamicUpdate).toContain(`现在 ${turn}:00`);
    }
  });

  it("多轮工具循环 + 动态 runtimeSection/localRules：systemHash / toolsHash 零漂移（G4）", () => {
    resetFingerprints();
    // tools 数组按 G4 在本回合内冻结：这里直接用同一份声明模拟整条工具循环。
    const tools = [
      { type: "function", function: { name: "tool_search" } },
      { type: "function", function: { name: "file_read", description: "读文件" } },
    ];
    const first = buildCacheSafeContext(built({ rulesSection: "## 项目约定\n用 pnpm" }));
    const pin = fingerprintSnapshot({
      systemPrompt: first.systemPrompt,
      toolsJson: JSON.stringify(tools),
    });

    for (let round = 0; round < 8; round += 1) {
      // 每一轮 now / todos / 本地规则 / 记忆都在变（这些是拆到 user 尾部的动态段）
      const next = buildCacheSafeContext(
        built({
          rulesSection: "## 项目约定\n用 pnpm",
          runtimeSection: `## 运行环境\n现在 ${round}:00\n待办 ${round} 项\n本地规则 ${round}`,
          memorySection: `记忆 ${round}`,
          skillsSection: round % 2 ? "## 技能\ncode-review" : "",
        }),
      );
      expect(fingerprintSnapshot({ systemPrompt: next.systemPrompt, toolsJson: JSON.stringify(tools) })).toEqual(pin);
      expect(observeFingerprint("c-g4", fingerprintOf([next.systemPrompt], tools)).detected).toBe(false);
      const user = appendContextUpdate({ role: "user", content: "继续" }, next.dynamicUpdate);
      expect(user.content).toContain(`现在 ${round}:00`);
      expect(user.content).toContain(`本地规则 ${round}`);
    }
  });

  it("无动态段落时不产生更新标记", () => {
    expect(buildCacheSafeContext(built()).dynamicUpdate).toBe("");
  });

  it("与 buildAgentContext 联动：旧的全量 system 会被正确拆开", () => {
    const full = buildAgentContext({
      agentId: "a1",
      conversationId: "c1",
      userText: "hi",
      basePrompt: "你是和鸣",
      rules: "## 约定",
      runtime: "## 运行环境\n现在 9:00",
      files: "## 引用",
      memory: undefined,
      skills: undefined,
    });
    const split = buildCacheSafeContext(full);
    expect(split.systemPrompt).toBe("你是和鸣\n\n## 约定");
    expect(split.dynamicUpdate).toContain("现在 9:00");
    expect(full.systemPrompt).toBe(
      "你是和鸣\n\n## 约定\n\n## 运行环境\n现在 9:00\n\n## 引用",
    );
  });
});

describe("appendContextUpdate", () => {
  it("附在 user 正文尾部，不改原消息对象", () => {
    const row = { role: "user" as const, content: "帮我改文件" };
    const next = appendContextUpdate(row, CONTEXT_UPDATE_START + "\n更新\n" + CONTEXT_UPDATE_END);
    expect(next.content).toBe(
      `帮我改文件\n\n${CONTEXT_UPDATE_START}\n更新\n${CONTEXT_UPDATE_END}`,
    );
    expect(row.content).toBe("帮我改文件");
  });

  it("多模态内容片的第一个 text 片也追加，图片片保持原样", () => {
    const next = appendContextUpdate(
      {
        role: "user",
        content: "看图",
        contentParts: [
          { type: "text", text: "看图" },
          { type: "image", mime: "image/png", data: "AAAA" },
        ],
      },
      "<heming-context-update>更新</heming-context-update>",
    );
    expect(next.contentParts?.[0]).toEqual({
      type: "text",
      text: "看图\n\n<heming-context-update>更新</heming-context-update>",
    });
    expect(next.contentParts?.[1]).toEqual({ type: "image", mime: "image/png", data: "AAAA" });
  });

  it("空更新返回同一引用", () => {
    const row = { role: "user" as const, content: "hi" };
    expect(appendContextUpdate(row, "")).toBe(row);
  });
});
