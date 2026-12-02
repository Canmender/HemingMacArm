import { beforeEach, describe, expect, it } from "vitest";
import { canonicalJson, contentHash, systemHash, toolsHash, toolSpecHash } from "./fingerprint.js";
import {
  MAX_TRACKED_CONVERSATIONS,
  detectBreak,
  fingerprintOf,
  observeFingerprint,
  resetFingerprints,
  type PromptFingerprint,
} from "./breakDetection.js";

describe("fingerprint", () => {
  it("contentHash 确定性：同内容同 hash、不同内容不同 hash", () => {
    expect(contentHash("hello")).toBe(contentHash("hello"));
    expect(contentHash("hello")).not.toBe(contentHash("world"));
    expect(contentHash("hello")).toMatch(/^[0-9a-f]{16}$/);
  });

  it("canonicalJson 键序无关（tools 对象键顺序变化不影响指纹）", () => {
    expect(canonicalJson({ b: 2, a: 1 })).toBe(canonicalJson({ a: 1, b: 2 }));
    expect(toolsHash([{ name: "read", description: "x" }])).toBe(
      toolsHash([{ description: "x", name: "read" }]),
    );
  });

  it("toolsHash 区分工具数组变化；systemHash 区分文本变化", () => {
    expect(toolsHash([{ name: "a" }])).not.toBe(toolsHash([{ name: "b" }]));
    expect(toolsHash([])).not.toBe(toolsHash([{ name: "a" }]));
    expect(systemHash("a")).not.toBe(systemHash("b"));
    expect(toolSpecHash({ name: "a" })).toBe(toolSpecHash({ name: "a" }));
  });
});

describe("breakDetection", () => {
  beforeEach(() => resetFingerprints());

  it("首次调用只记录、不报断链", () => {
    const info = observeFingerprint("c1", fingerprintOf(["sys"], []));
    expect(info.detected).toBe(false);
    expect(info.reasons).toEqual([]);
  });

  it("system 变化 → 断链原因含 system", () => {
    observeFingerprint("c1", fingerprintOf(["sys v1"], []));
    const info = observeFingerprint("c1", fingerprintOf(["sys v2"], []));
    expect(info.detected).toBe(true);
    expect(info.reasons).toContain("system");
  });

  it("tools 变化 → 断链原因含 tools 并给出变化下标", () => {
    observeFingerprint("c1", fingerprintOf(["sys"], [{ name: "a" }, { name: "b" }]));
    const info = observeFingerprint("c1", fingerprintOf(["sys"], [{ name: "a" }, { name: "c" }]));
    expect(info.detected).toBe(true);
    expect(info.reasons).toContain("tools");
    expect(info.changedToolIndices).toContain(1);
  });

  it("工具数量变化也算 tools 断链", () => {
    observeFingerprint("c1", fingerprintOf(["sys"], [{ name: "a" }]));
    const info = observeFingerprint("c1", fingerprintOf(["sys"], [{ name: "a" }, { name: "b" }]));
    expect(info.reasons).toContain("tools");
  });

  it("无变化时 detected=false", () => {
    observeFingerprint("c1", fingerprintOf(["sys"], [{ name: "a" }]));
    const info = observeFingerprint("c1", fingerprintOf(["sys"], [{ name: "a" }]));
    expect(info.detected).toBe(false);
    expect(info.reasons).toEqual([]);
  });

  it("会话之间互不干扰", () => {
    observeFingerprint("c1", fingerprintOf(["one"], []));
    const info = observeFingerprint("c2", fingerprintOf(["two"], []));
    expect(info.detected).toBe(false);
  });

  it("LRU 上限：超过 MAX_TRACKED_CONVERSATIONS 后最早会话被淘汰（首次语义重现）", () => {
    for (let i = 0; i < MAX_TRACKED_CONVERSATIONS; i += 1) {
      observeFingerprint(`c${i}`, fingerprintOf(["x"], []));
    }
    // 再插入一个新会话，才真正超过上限、淘汰最早的 c0。
    observeFingerprint(`c${MAX_TRACKED_CONVERSATIONS}`, fingerprintOf(["new"], []));
    const info = observeFingerprint("c0", fingerprintOf(["changed"], []));
    expect(info.detected).toBe(false); // 已被淘汰，视为首次
  });

  it("detectBreak 处理 undefined 前置状态与 cacheControl", () => {
    const cur: PromptFingerprint = {
      systemHash: "s",
      toolsHash: "t",
      cacheControlHash: "none",
      perToolHashes: [],
    };
    expect(detectBreak(undefined, cur).detected).toBe(false);
    expect(detectBreak({ ...cur, cacheControlHash: "old" }, cur).reasons).toContain("cacheControl");
  });
});
