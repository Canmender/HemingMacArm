import { afterEach, describe, expect, it, vi } from "vitest";
import { getWorktreeBridge, hasWorktreeBridge } from "./bridge.js";

const KEYS = ["check", "create", "diff", "merge", "discard", "list"] as const;

function fakeBridge(): Record<string, unknown> {
  return Object.fromEntries(KEYS.map((k) => [k, vi.fn(async () => ({ ok: true }))]));
}

describe("REQ-024 Worktree 桥探测", () => {
  afterEach(() => {
    delete (globalThis as { window?: unknown }).window;
    vi.unstubAllGlobals();
  });

  it("没有 window（SSR/Node）时返回 null，绝不造假桥", () => {
    vi.stubGlobal("window", undefined);
    expect(getWorktreeBridge()).toBeNull();
    expect(hasWorktreeBridge()).toBe(false);
  });

  it("浏览器端没有 __heming_worktrees 时返回 null", () => {
    vi.stubGlobal("window", {});
    expect(getWorktreeBridge()).toBeNull();
    expect(hasWorktreeBridge()).toBe(false);
  });

  it("六方法形状不全（老安装包）视为不可用", () => {
    for (const missing of KEYS) {
      const partial = fakeBridge();
      delete partial[missing];
      vi.stubGlobal("window", { __heming_worktrees: partial });
      expect(getWorktreeBridge()).toBeNull();
    }
  });

  it("方法存在但不是函数也视为不可用", () => {
    const broken = fakeBridge();
    broken.create = "not-a-function";
    vi.stubGlobal("window", { __heming_worktrees: broken });
    expect(hasWorktreeBridge()).toBe(false);
  });

  it("六方法齐全时返回真桥，且方法与原始对象一致", () => {
    const bridge = fakeBridge();
    vi.stubGlobal("window", { __heming_worktrees: bridge });
    expect(hasWorktreeBridge()).toBe(true);
    expect(getWorktreeBridge()).toBe(bridge);
  });
});
