import { describe, it, expect, vi, afterEach } from "vitest";
import { createSwrSlot, loadSwr, readSwr, TEAM_SWR_TTL_MS } from "./teamSwr.js";

afterEach(() => vi.useRealTimers());

describe("REQ-011(c) team SWR cache", () => {
  it("新鲜值直接返回，不再打网络", async () => {
    vi.useFakeTimers();
    const slot = createSwrSlot<number>();
    const loader = vi.fn(async () => 42);
    await loadSwr(slot, loader);
    expect(readSwr(slot, loader)).toBe(42);
    expect(loader).toHaveBeenCalledTimes(1);
  });

  it("过期值立即返回旧内容，并触发后台刷新（读路径零 await）", async () => {
    vi.useFakeTimers();
    const slot = createSwrSlot<number>();
    const loader = vi.fn(async () => 1);
    await loadSwr(slot, loader);

    vi.advanceTimersByTime(TEAM_SWR_TTL_MS + 1);
    const loader2 = vi.fn(async () => 2);
    expect(readSwr(slot, loader2)).toBe(1); // stale-while-revalidate：不阻塞
    expect(loader2).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(0);
    expect(slot.value).toBe(2);
    expect(readSwr(slot, loader2)).toBe(2);
  });

  it("并发加载去重；失败保留旧值", async () => {
    vi.useFakeTimers();
    const slot = createSwrSlot<number>();
    const ok = vi.fn(async () => 7);
    const [a, b] = await Promise.all([loadSwr(slot, ok), loadSwr(slot, ok)]);
    expect([a, b]).toEqual([7, 7]);
    expect(ok).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(TEAM_SWR_TTL_MS + 1);
    const bad = vi.fn(async (): Promise<number> => {
      throw new Error("网络挂了");
    });
    expect(await loadSwr(slot, bad)).toBe(7);
    expect(slot.value).toBe(7);
  });
});
