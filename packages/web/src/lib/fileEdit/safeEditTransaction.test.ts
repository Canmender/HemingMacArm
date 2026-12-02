import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createDesktopSafeEditTransaction,
  SafeEditTransaction,
} from "./safeEditTransaction.js";
import type { FileRoot } from "./paths.js";

const ROOT: FileRoot = { name: "库", path: "/w/lib", mode: "write" };

/** 桌面桥桩：默认全部成功；传入 over 覆盖单个 channel。 */
function stubWorktreeBridge(over: Record<string, (...args: never[]) => Promise<unknown>> = {}) {
  const bridge = {
    check: vi.fn(async () => ({ ok: true, available: true })),
    create: vi.fn(async () => ({
      ok: true,
      id: "wt-1",
      path: "/state/wt-1",
      branch: "heming/wt-wt-1",
      baseBranch: "main",
      repoRoot: "/w/lib",
      workspace: "/w/lib",
    })),
    diff: vi.fn(async () => ({ ok: false, code: "unused", error: "unused" })),
    merge: vi.fn(async () => ({ ok: true, id: "wt-1", merged: true, cleaned: true })),
    discard: vi.fn(async () => ({ ok: true, id: "wt-1", merged: false, cleaned: true })),
    list: vi.fn(async () => ({ ok: true, worktrees: [] })),
    ...over,
  };
  Object.defineProperty(window, "__heming_worktrees", { value: bridge, configurable: true, writable: true });
  return bridge;
}

afterEach(() => {
  Reflect.deleteProperty(window, "__heming_worktrees");
});

describe("SafeEditTransaction 的 Web 宿主适配（G5 / SPEC §3.3.2）", () => {
  it("没有 Worktree 桥（浏览器端/老安装包）返回 null，绝不造假桥", () => {
    expect(createDesktopSafeEditTransaction({ roots: () => [ROOT] })).toBe(null);
  });

  it("有桥：懒隔离走 worktree:check + create，cwd/路径映射进窄工作树", async () => {
    const bridge = stubWorktreeBridge();
    const onIsolated = vi.fn();
    const tx = createDesktopSafeEditTransaction({ roots: () => [ROOT], onIsolated });
    expect(tx).toBeInstanceOf(SafeEditTransaction);
    expect(tx?.state).toBe("idle");

    const isolated = await tx!.ensureIsolated();
    expect(isolated).toMatchObject({ ok: true, isolation: "worktree", worktreePath: "/state/wt-1" });
    expect(bridge.check).toHaveBeenCalledWith({ roots: [ROOT], path: "/w/lib" });
    expect(bridge.create).toHaveBeenCalledWith({ roots: [ROOT], path: "/w/lib" });
    expect(onIsolated).toHaveBeenCalledWith({
      isolation: "worktree",
      worktreePath: "/state/wt-1",
      branch: "heming/wt-wt-1",
    });

    expect(tx!.effectiveCwd("/w/lib/src")).toBe("/state/wt-1/src");
    expect(tx!.effectiveCwd("/other")).toBe("/other");
  });

  it("committed 收口调 worktree:merge；rolled_back 调 worktree:discard", async () => {
    const bridge = stubWorktreeBridge();
    const committed = createDesktopSafeEditTransaction({ roots: () => [ROOT] });
    await committed!.ensureIsolated();
    expect(await committed!.settle("committed")).toMatchObject({ ok: true, merged: true });
    expect(bridge.merge).toHaveBeenCalledWith({ roots: [ROOT], id: "wt-1" });

    const rolled = createDesktopSafeEditTransaction({ roots: () => [ROOT] });
    await rolled!.ensureIsolated();
    expect(await rolled!.settle("rolled_back")).toMatchObject({ ok: true, cleaned: true });
    expect(bridge.discard).toHaveBeenCalledWith({ roots: [ROOT], id: "wt-1" });
  });

  it("非 Git 工作区：降级到 checkpoint 并上报原因，不假装隔离成功", async () => {
    stubWorktreeBridge({
      check: vi.fn(async () => ({ ok: true, available: false, code: "not-a-git-repository" })),
    });
    const onDegraded = vi.fn();
    const beginCheckpoint = vi.fn(async () => undefined);
    const tx = createDesktopSafeEditTransaction({ roots: () => [ROOT], onDegraded, beginCheckpoint });

    const isolated = await tx!.ensureIsolated();
    expect(isolated).toMatchObject({ ok: false, code: "not-a-git-repository" });
    expect(tx!.isolation).toBe("checkpoint");
    expect(beginCheckpoint).toHaveBeenCalledTimes(1);
    expect(onDegraded).toHaveBeenCalledWith({
      reason: "not-a-git-repository",
      message: expect.any(String),
    });
    expect(tx!.summary()).toMatchObject({ isolation: "checkpoint", commandsIsolated: false });
  });

  it("桥回 ok:false（例如老安装包不支持）：把主进程的 code/error 如实带进降级原因", async () => {
    stubWorktreeBridge({
      check: vi.fn(async () => ({ ok: false, code: "git-error", error: "git 不可用" })),
    });
    const tx = createDesktopSafeEditTransaction({ roots: () => [ROOT] });
    const isolated = await tx!.ensureIsolated();
    expect(isolated).toMatchObject({ ok: false, code: "worktree-unavailable", message: "git 不可用" });
  });

  it("创建失败时降级为 checkpoint，不抛异常（写入继续，只是不能整体回滚）", async () => {
    stubWorktreeBridge({
      create: vi.fn(async () => ({ ok: false, code: "git-exit-128", error: "锁被占用" })),
    });
    const tx = createDesktopSafeEditTransaction({ roots: () => [ROOT] });
    expect(await tx!.ensureIsolated()).toMatchObject({ ok: false, code: "worktree-create-failed" });
    expect(tx!.isolation).toBe("checkpoint");
    tx!.recordCommand("npm run build");
    expect(tx!.summary().commands).toEqual(["npm run build"]);
  });
});
