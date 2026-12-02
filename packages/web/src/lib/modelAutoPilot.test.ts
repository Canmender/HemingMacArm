/**
 * 零配置自动调度器（G1 / SPEC §3.1.2）单测。
 *
 * 这里只钉**确定性决策**：档位映射、视觉补位、后台轻脑、同池兜底换号，
 * 以及「吐过字就不再换」这条不可退让的底线。所有输入都是固定档案 + 内存存储，
 * 不联网、不读真实 localStorage，也不用假时钟。
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

import type { LlmProfile } from "../store/llm.js";
import type { ChatMessage } from "./llmClient.js";
import {
  AUTO_PILOT_PRESET_KEY,
  AUTO_PILOT_STRATEGY_MAP,
  AutoPilotError,
  DEFAULT_AUTO_PILOT_PRESET,
  MAX_AUTO_PILOT_ASKS,
  backgroundProfiles,
  hasVisionContent,
  isAutoPilotPreset,
  isQuotaFailure,
  quotaBackups,
  readAutoPilotPreset,
  resolveAutoPilotProfile,
  samePoolProfiles,
  visionProfiles,
  wrapWithAutoPilot,
  writeAutoPilotPreset,
} from "./modelAutoPilot.js";
import { setOverride } from "./modelCaps.js";
import type { StorageLike } from "./memory/types.js";
import { isSelfManagedStreamChat } from "./agentRuntime/upstreamRetry.js";

/** 内存存储：每个测试一份，互不干扰。 */
class FakeStorage implements StorageLike {
  private readonly map = new Map<string, string>();
  getItem(k: string): string | null {
    return this.map.get(k) ?? null;
  }
  setItem(k: string, v: string): void {
    this.map.set(k, v);
  }
  removeItem(k: string): void {
    this.map.delete(k);
  }
  /** 写不进去的场景（隐私模式/配额满）。 */
  failWrites = false;
}

const GATEWAY = "https://gw.example.com/v1";

/** 档案工厂：缺省一条「文本 + 工具」的主流连接。 */
function profile(over: Partial<LlmProfile> & { id: string }): LlmProfile {
  return {
    label: over.id,
    provider: "openai",
    baseUrl: GATEWAY,
    apiKey: "sk-test-key",
    model: "deepseek-chat",
    ...over,
  } as LlmProfile;
}

/** 图片消息（`contentParts` 覆盖纯文本）。 */
function imageMessage(text = "看看这张图"): ChatMessage {
  return {
    role: "user",
    content: text,
    contentParts: [{ type: "image", mime: "image/png", data: "iVBORw0KGgo=" }],
  };
}

describe("自动调度档位：用户只说「省钱 / 均衡 / 别断」", () => {
  let storage: FakeStorage;

  beforeEach(() => {
    storage = new FakeStorage();
  });

  it("缺省档位是 balanced，读坏值/缺失都回落", () => {
    expect(DEFAULT_AUTO_PILOT_PRESET).toBe("balanced");
    expect(readAutoPilotPreset(storage)).toBe("balanced");
    storage.setItem(AUTO_PILOT_PRESET_KEY, "\"hacker\"");
    expect(readAutoPilotPreset(storage)).toBe("balanced");
    // 存档是一个裸 JSON 字符串（不是对象），坏值不能把档位带偏
    storage.setItem(AUTO_PILOT_PRESET_KEY, "{ 不是 json");
    expect(readAutoPilotPreset(storage)).toBe("balanced");
  });

  it("档位写回后能读出来", () => {
    expect(writeAutoPilotPreset("frugal", storage)).toBe(true);
    expect(readAutoPilotPreset(storage)).toBe("frugal");
    expect(writeAutoPilotPreset("resilient", storage)).toBe(true);
    expect(readAutoPilotPreset(storage)).toBe("resilient");
  });

  it("只有三档是合法值（别让拼写错误静默生效）", () => {
    expect(isAutoPilotPreset("balanced")).toBe(true);
    expect(isAutoPilotPreset("frugal")).toBe(true);
    expect(isAutoPilotPreset("resilient")).toBe(true);
    expect(isAutoPilotPreset("Balanced")).toBe(false);
    expect(isAutoPilotPreset("cheap")).toBe(false);
    expect(isAutoPilotPreset(null)).toBe(false);
  });

  it("档位 → 路由策略：均衡给 smart、省钱给 usage、别断给 order", () => {
    expect(AUTO_PILOT_STRATEGY_MAP).toEqual({
      balanced: "smart",
      frugal: "usage",
      resilient: "order",
    });
  });
});

describe("视觉判定与额度判定", () => {
  it("只有 contentParts 里的 image 才算含图", () => {
    expect(hasVisionContent([{ role: "user", content: "纯文本" }])).toBe(false);
    expect(
      hasVisionContent([
        { role: "user", content: "文本片", contentParts: [{ type: "text", text: "hi" }] },
      ]),
    ).toBe(false);
    expect(hasVisionContent([imageMessage()])).toBe(true);
    // 图片在历史里也要认（不能因为不是最后一条就漏判）
    expect(hasVisionContent([{ role: "user", content: "先看图" }, imageMessage()])).toBe(true);
  });

  it("429 / 402 / 额度文案都算额度类；5xx 与裸 400 不算", () => {
    expect(isQuotaFailure({ status: 429, message: "Too Many Requests" })).toBe(true);
    expect(isQuotaFailure({ status: 402, message: "Payment Required" })).toBe(true);
    // 网关常把额度耗尽包在 200/500 里，只给一段文案
    expect(isQuotaFailure({ status: 500, message: "insufficient quota for this month" })).toBe(true);
    expect(isQuotaFailure({ status: 500, message: "bad gateway" })).toBe(false);
    expect(isQuotaFailure({ status: 400, message: "invalid request body" })).toBe(false);
    expect(isQuotaFailure(new Error("boom"))).toBe(false);
    expect(isQuotaFailure(null)).toBe(false);
  });
});

describe("同池识别（只换端点一致的备用账号）", () => {
  it("同 provider + 同端点（容忍尾斜杠/大小写）算同池，别的都不算", () => {
    const primary = profile({ id: "a", baseUrl: "https://GW.example.com/v1/" });
    const same = profile({ id: "b", baseUrl: "https://gw.example.com/v1" });
    const otherEndpoint = profile({ id: "c", baseUrl: "https://other.example.com/v1" });
    const noModel = profile({ id: "e", model: "" });

    const got = samePoolProfiles(primary, [
      primary,
      same,
      otherEndpoint,
      noModel,
    ]).map((p) => p.id);
    expect(got).toEqual(["b"]);
  });

  it("quotaBackups 不含自己（自己已经在尝试了）", () => {
    const primary = profile({ id: "a" });
    const backup = profile({ id: "b" });
    expect(
      quotaBackups(primary, { profiles: [primary, backup] }).map((p) => p.id),
    ).toEqual(["b"]);
  });
});

describe("按用途挑脑：vision / background / primary", () => {
  let storage: FakeStorage;

  beforeEach(() => {
    storage = new FakeStorage();
    // 视觉：deepseek-flash 内置表就支持；这里再显式钉一条，避免依赖家族启发
    setOverride("openai", "deepseek-flash", { supportsVision: true }, storage);
  });

  it("vision：首选不支持而同池有支持 → 自动补位并留痕", () => {
    const text = profile({ id: "text-only", model: "deepseek-v4-pro" });
    const sighted = profile({ id: "sighted", model: "deepseek-flash" });
    const decision = resolveAutoPilotProfile("vision", {
      profiles: [text, sighted],
      preferredProfileId: "text-only",
      storage,
    });
    expect(decision.profile.id).toBe("sighted");
    expect(decision.failover).toMatchObject({
      reason: "vision_required",
      fromProfileId: "text-only",
      toProfileId: "sighted",
    });
    expect(decision.reason).toBe("视觉补位");
    // 备选里不该再出现已经选中的那条
    expect(decision.backups.map((p) => p.id)).not.toContain("sighted");
  });

  it("vision：首选本来就支持视觉 → 不换、不留痕", () => {
    const sighted = profile({ id: "sighted", model: "deepseek-flash" });
    const decision = resolveAutoPilotProfile("vision", { profiles: [sighted], storage });
    expect(decision.profile.id).toBe("sighted");
    expect(decision.failover).toBeUndefined();
    expect(decision.reason).toBe("首选已支持视觉");
  });

  it("vision：一条都不支持 → 抛 vision_unavailable，绝不盲发 400", () => {
    const text = profile({ id: "text-only", model: "deepseek-v4-pro" });
    let caught: unknown = null;
    try {
      resolveAutoPilotProfile("vision", { profiles: [text], storage });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(AutoPilotError);
    expect((caught as AutoPilotError).code).toBe("vision_unavailable");
  });

  it("visionProfiles / backgroundProfiles 按用途筛，思考型不当后台轻脑", () => {
    const chat = profile({ id: "chat", model: "deepseek-chat" });
    const reasoner = profile({ id: "reasoner", model: "deepseek-reasoner" });
    const sighted = profile({ id: "sighted", model: "deepseek-flash" });
    const pool = [chat, reasoner, sighted];

    expect(visionProfiles(pool, storage).map((p) => p.id)).toEqual(["sighted"]);
    // 思考型虽然支持工具，但后台摘要用它既贵又慢
    expect(backgroundProfiles(pool, storage).map((p) => p.id)).not.toContain("reasoner");
    expect(backgroundProfiles(pool, storage).map((p) => p.id)).toContain("chat");
  });

  it("background：有更轻的候选就换脑并留痕", () => {
    const main = profile({ id: "main", model: "deepseek-reasoner" });
    const light = profile({ id: "light", model: "deepseek-chat" });
    const decision = resolveAutoPilotProfile("background", {
      profiles: [main, light],
      preferredProfileId: "main",
      storage,
    });
    expect(decision.profile.id).toBe("light");
    expect(decision.failover).toMatchObject({
      reason: "background_light",
      fromProfileId: "main",
      toProfileId: "light",
    });
    // 主模型退到备选，额度兜底时还能用
    expect(decision.backups.map((p) => p.id)).toContain("main");
  });

  it("background：没有更轻的候选 → 安全退回主模型，不为省钱让后台任务失败", () => {
    const main = profile({ id: "main", model: "deepseek-chat" });
    const decision = resolveAutoPilotProfile("background", {
      profiles: [main],
      preferredProfileId: "main",
      storage,
    });
    expect(decision.profile.id).toBe("main");
    expect(decision.failover).toBeUndefined();
    expect(decision.reason).toBe("没有更轻的候选，安全退回主模型");
  });

  it("primary：用绑定档案；没绑就用池首", () => {
    const first = profile({ id: "first" });
    const second = profile({ id: "second", model: "deepseek-flash" });
    expect(
      resolveAutoPilotProfile("primary", { profiles: [first, second], preferredProfileId: "second", storage })
        .profile.id,
    ).toBe("second");
    expect(
      resolveAutoPilotProfile("primary", { profiles: [first], storage }).profile.id,
    ).toBe("first");
  });

  it("一条连接都没有 → no_profile（提示去添加，而不是随便发）", () => {
    let caught: unknown = null;
    try {
      resolveAutoPilotProfile("primary", { profiles: [], storage });
    } catch (error) {
      caught = error;
    }
    expect((caught as AutoPilotError).code).toBe("no_profile");
  });

  it("没有模型/Key 的残档不参与调度", () => {
    const empty = profile({ id: "empty", apiKey: "" });
    const usable = profile({ id: "usable" });
    const decision = resolveAutoPilotProfile("primary", {
      profiles: [empty, usable],
      storage,
    });
    expect(decision.profile.id).toBe("usable");
  });
});

describe("wrapWithAutoPilot：视觉补位 + 单池额度换号", () => {
  let storage: FakeStorage;
  let main: LlmProfile;
  let backup: LlmProfile;

  beforeEach(() => {
    storage = new FakeStorage();
    setOverride("openai", "deepseek-flash", { supportsVision: true }, storage);
    main = profile({ id: "main", model: "deepseek-chat" });
    backup = profile({ id: "backup", model: "deepseek-flash" });
  });

  /** 造一个可观测的假上游：按连接 id 决定行为。 */
  function fakeInner(
    plan: (p: LlmProfile, opts: Record<string, unknown>) => Promise<string> | string,
  ) {
    return vi.fn(async (p: LlmProfile, _m: ChatMessage[], opts: Record<string, unknown>) =>
      plan(p, opts),
    );
  }

  it("包装后就带自托管标记（外层编排不再套一层重试）", () => {
    const wrapped = wrapWithAutoPilot(fakeInner(() => "ok") as never, { storage });
    expect(isSelfManagedStreamChat(wrapped)).toBe(true);
  });

  it("含图但首选不支持视觉 → 先补位再发，绝不给看不见的模型发图", async () => {
    const inner = fakeInner(() => "看懂了");
    const wrapped = wrapWithAutoPilot(inner as never, {
      profiles: [main, backup],
      storage,
    });
    const failovers: unknown[] = [];
    const out = await wrapped(main, [imageMessage()], {
      onAutoFailover: (info) => failovers.push(info),
    });
    expect(out).toBe("看懂了");
    expect(inner).toHaveBeenCalledTimes(1);
    expect(inner.mock.calls[0]![0].id).toBe("backup");
    expect(failovers).toEqual([
      expect.objectContaining({ reason: "vision_required", fromProfileId: "main", toProfileId: "backup" }),
    ]);
  });

  it("单池撞 429 且没吐字 → 换同池备用，结果照常返回", async () => {
    const inner = fakeInner((p) => {
      if (p.id === "main") throw Object.assign(new Error("rate limited"), { status: 429 });
      return "备用答的";
    });
    const wrapped = wrapWithAutoPilot(inner as never, { profiles: [main, backup], storage });
    const failovers: unknown[] = [];
    const out = await wrapped(main, [{ role: "user", content: "你好" }], {
      onAutoFailover: (info) => failovers.push(info),
    });
    expect(out).toBe("备用答的");
    expect(inner).toHaveBeenCalledTimes(2);
    expect(inner.mock.calls[1]![0].id).toBe("backup");
    expect(failovers).toEqual([
      expect.objectContaining({ reason: "quota_switch", fromProfileId: "main", toProfileId: "backup" }),
    ]);
  });

  it("已经吐过字 → 即使 429 也不换（否则用户看到两份回答）", async () => {
    const inner = fakeInner((p, opts) => {
      expect(p.id).toBe("main");
      (opts.onDelta as (t: string) => void)("先说一半");
      throw Object.assign(new Error("rate limited"), { status: 429 });
    });
    const wrapped = wrapWithAutoPilot(inner as never, { profiles: [main, backup], storage });
    const seen: string[] = [];
    await expect(
      wrapped(main, [{ role: "user", content: "你好" }], {
        onDelta: (t: string) => seen.push(t),
      }),
    ).rejects.toMatchObject({ status: 429 });
    expect(inner).toHaveBeenCalledTimes(1);
    expect(seen).toEqual(["先说一半"]);
  });

  it("非额度错误不换号（一次 500 不该悄悄改口径）", async () => {
    const inner = fakeInner(() => {
      throw Object.assign(new Error("bad gateway"), { status: 502 });
    });
    const wrapped = wrapWithAutoPilot(inner as never, { profiles: [main, backup], storage });
    await expect(
      wrapped(main, [{ role: "user", content: "你好" }], {}),
    ).rejects.toMatchObject({ status: 502 });
    expect(inner).toHaveBeenCalledTimes(1);
  });

  it("没有同池备用 → 只问一次，错误原样抛", async () => {
    const inner = fakeInner(() => {
      throw Object.assign(new Error("rate limited"), { status: 429 });
    });
    const wrapped = wrapWithAutoPilot(inner as never, { profiles: [main], storage });
    await expect(
      wrapped(main, [{ role: "user", content: "你好" }], {}),
    ).rejects.toMatchObject({ status: 429 });
    expect(inner).toHaveBeenCalledTimes(1);
  });

  it("换号次数与路由层共用 6 次硬顶", async () => {
    const many = Array.from({ length: 10 }, (_, i) => profile({ id: `p${i}` }));
    const inner = fakeInner(() => {
      throw Object.assign(new Error("rate limited"), { status: 429 });
    });
    const wrapped = wrapWithAutoPilot(inner as never, { profiles: many, storage });
    await expect(wrapped(many[0]!, [{ role: "user", content: "你好" }], {})).rejects.toBeTruthy();
    expect(inner).toHaveBeenCalledTimes(MAX_AUTO_PILOT_ASKS);
  });
});
