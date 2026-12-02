import { describe, expect, it, vi } from "vitest";
import {
  MAX_SAFE_EDIT_COMMANDS,
  SafeEditTransaction,
  createSafeEditTransaction,
  type SafeEditRoot,
  type SafeEditTransactionDeps,
} from "./safeEditTransaction.js";

const ROOT: SafeEditRoot = { name: "库", path: "/w/lib", mode: "write" };

/** 默认全成功的桥：探测可用、创建工作树、合入/丢弃都成功。 */
function makeDeps(over: Partial<SafeEditTransactionDeps> = {}) {
  return {
    roots: () => [ROOT],
    checkWorktree: vi.fn(async () => ({ ok: true, available: true })),
    createWorktree: vi.fn(async () => ({ ok: true, id: "wt-1", path: "/state/wt-1", branch: "heming/wt-wt-1" })),
    mergeWorktree: vi.fn(async () => ({ ok: true, merged: true, cleaned: true })),
    discardWorktree: vi.fn(async () => ({ ok: true, cleaned: true })),
    beginCheckpoint: vi.fn(async () => undefined),
    ...over,
  } satisfies SafeEditTransactionDeps;
}

describe("SafeEditTransaction：懒隔离与统一 cwd（SPEC §3.3.2）", () => {
  it("构造后是 idle，纯读轮次不隔离；settle 直接 skipped 且不碰 git 桥", async () => {
    const deps = makeDeps();
    const tx = new SafeEditTransaction(deps);
    expect(tx.state).toBe("idle");
    expect(tx.isolation).toBe(null);
    expect(tx.summary()).toMatchObject({ state: "idle", isolation: null, commands: [], files: [] });

    const settled = await tx.settle("committed");
    expect(settled).toMatchObject({ ok: true, skipped: true, outcome: "committed" });
    expect(tx.state).toBe("settled");
    expect(deps.createWorktree).not.toHaveBeenCalled();
    expect(deps.mergeWorktree).not.toHaveBeenCalled();
  });

  it("Git 仓库：懒隔离一次建工作树，重复 ensureIsolated 不再创建", async () => {
    const deps = makeDeps();
    const tx = createSafeEditTransaction(deps);
    const first = await tx.ensureIsolated();
    expect(first).toEqual({
      ok: true,
      isolation: "worktree",
      worktreePath: "/state/wt-1",
      branch: "heming/wt-wt-1",
    });
    expect(tx.state).toBe("isolated");
    expect(tx.isolation).toBe("worktree");

    const second = await tx.ensureIsolated();
    expect(second).toBe(first);
    expect(deps.checkWorktree).toHaveBeenCalledTimes(1);
    expect(deps.createWorktree).toHaveBeenCalledTimes(1);
    expect(deps.checkWorktree).toHaveBeenCalledWith({ roots: [ROOT], writeRoot: ROOT.path });
  });

  it("effectiveCwd 把根内路径映射进工作树，根外路径原样返回（不扩大权限）", async () => {
    const tx = createSafeEditTransaction(makeDeps());
    // 未隔离时是恒等映射。
    expect(tx.effectiveCwd("/w/lib/src")).toBe("/w/lib/src");

    await tx.ensureIsolated();
    expect(tx.effectiveCwd("/w/lib")).toBe("/state/wt-1");
    expect(tx.effectiveCwd("/w/lib/src/a.ts")).toBe("/state/wt-1/src/a.ts");
    // Windows 分隔符也要认。
    expect(tx.effectiveCwd("C:\\w\\lib\\src")).toBe("C:\\w\\lib\\src");
    // 根外路径绝不改写。
    expect(tx.effectiveCwd("/other/place")).toBe("/other/place");
    expect(tx.effectivePath("/w/lib/notes.md")).toBe("/state/wt-1/notes.md");
  });

  it("Windows 路径：反斜杠前缀匹配按 Windows 语义处理", async () => {
    const root: SafeEditRoot = { name: "库", path: "C:\\w\\lib", mode: "write" };
    const tx = createSafeEditTransaction(
      makeDeps({
        roots: () => [root],
        createWorktree: async () => ({ ok: true, id: "wt-2", path: "C:\\state\\wt-2" }),
      }),
    );
    await tx.ensureIsolated();
    expect(tx.effectiveCwd("C:\\w\\lib\\src\\a.ts")).toBe("C:\\state\\wt-2\\src\\a.ts");
    expect(tx.effectiveCwd("C:\\w\\lib")).toBe("C:\\state\\wt-2");
    expect(tx.effectiveCwd("C:\\w\\library")).toBe("C:\\w\\library");
  });

  it("非 Git 仓库：诚实降级到 checkpoint，打检查点并回报原因", async () => {
    const onDegraded = vi.fn();
    const deps = makeDeps({
      checkWorktree: async () => ({ ok: true, available: false, code: "not-a-git-repository" }),
      onDegraded,
    });
    const tx = new SafeEditTransaction(deps);
    const result = await tx.ensureIsolated();
    expect(result).toMatchObject({ ok: false, code: "not-a-git-repository" });
    expect(tx.isolation).toBe("checkpoint");
    expect(deps.beginCheckpoint).toHaveBeenCalledTimes(1);
    expect(deps.createWorktree).not.toHaveBeenCalled();
    expect(onDegraded).toHaveBeenCalledWith({
      reason: "not-a-git-repository",
      message: expect.any(String),
    });
    // 降级下命令不进工作树，但必须如实记账。
    tx.recordCommand("npm test");
    const summary = tx.summary();
    expect(summary.commandsIsolated).toBe(false);
    expect(summary.commands).toEqual(["npm test"]);
    expect(summary.degradedReason).toBe("not-a-git-repository");
  });

  it("detached HEAD 不隔离（建工作树会丢分支语义）", async () => {
    const deps = makeDeps({ checkWorktree: async () => ({ ok: true, available: true, detached: true }) });
    const tx = new SafeEditTransaction(deps);
    expect(await tx.ensureIsolated()).toMatchObject({ ok: false, code: "detached-head" });
    expect(deps.createWorktree).not.toHaveBeenCalled();
  });

  it("创建工作树失败：降级但不抛异常（写入继续，只是不能整体回滚）", async () => {
    const deps = makeDeps({ createWorktree: async () => ({ ok: false, code: "git-error", message: "锁被占用" }) });
    const tx = new SafeEditTransaction(deps);
    const result = await tx.ensureIsolated();
    expect(result).toMatchObject({ ok: false, code: "worktree-create-failed" });
    expect(tx.isolation).toBe("checkpoint");
    expect((result as { message: string }).message).toContain("锁被占用");
  });

  it("探测本身抛错 / 没有可写根 / 根回调抛错：都降级且不抛", async () => {
    const throwing = new SafeEditTransaction(
      makeDeps({
        checkWorktree: async () => {
          throw new Error("bridge down");
        },
      }),
    );
    expect(await throwing.ensureIsolated()).toMatchObject({ ok: false, code: "worktree-unavailable" });

    const readOnly = new SafeEditTransaction(
      makeDeps({ roots: () => [{ name: "只读", path: "/w/ro", mode: "read" }] }),
    );
    expect(await readOnly.ensureIsolated()).toMatchObject({ ok: false, code: "no-write-root" });

    const broken = new SafeEditTransaction(
      makeDeps({
        roots: () => {
          throw new Error("no bridge");
        },
      }),
    );
    expect(await broken.ensureIsolated()).toMatchObject({ ok: false, code: "bridge-missing" });
  });

  it("committed 合入工作树并落定；重复 settle 只 skipped 不再合入", async () => {
    const deps = makeDeps();
    const tx = new SafeEditTransaction(deps);
    await tx.ensureIsolated();
    tx.recordFile("/w/lib/a.ts");

    const result = await tx.settle("committed");
    expect(result).toMatchObject({ ok: true, outcome: "committed", skipped: false, merged: true });
    expect(deps.mergeWorktree).toHaveBeenCalledWith({ id: "wt-1" });
    expect(tx.state).toBe("settled");

    const again = await tx.settle("rolled_back");
    expect(again).toMatchObject({ ok: true, skipped: true, outcome: "committed" });
    expect(deps.discardWorktree).not.toHaveBeenCalled();
  });

  it("rolled_back 丢弃工作树；合入失败时不落定，允许重试", async () => {
    const discard = vi.fn(async () => ({ ok: true, cleaned: true }));
    const tx = new SafeEditTransaction(makeDeps({ discardWorktree: discard }));
    await tx.ensureIsolated();
    expect(await tx.settle("rolled_back")).toMatchObject({ ok: true, outcome: "rolled_back", skipped: false });
    expect(discard).toHaveBeenCalledWith({ id: "wt-1" });

    const failing = new SafeEditTransaction(
      makeDeps({ mergeWorktree: async () => ({ ok: false, code: "merge-conflict", message: "冲突" }) }),
    );
    await failing.ensureIsolated();
    const failed = await failing.settle("committed");
    expect(failed).toMatchObject({ ok: false, code: "merge-conflict" });
    expect(failing.state).toBe("isolated");
    expect(failing.summary().outcome).toBeUndefined();
  });

  it("收口后不能再隔离", async () => {
    const tx = new SafeEditTransaction(makeDeps());
    await tx.settle("committed");
    expect(await tx.ensureIsolated()).toMatchObject({ ok: false, code: "worktree-unavailable" });
  });

  it("记账：命令与文件去重、有上限、summary 是快照", async () => {
    const tx = new SafeEditTransaction(makeDeps());
    await tx.ensureIsolated();
    tx.recordCommand("npm test");
    tx.recordCommand("npm test");
    tx.recordCommand("   ");
    tx.recordFile("/w/lib/a.ts");
    tx.recordFile("/w/lib/a.ts");

    const summary = tx.summary();
    expect(summary.commands).toEqual(["npm test"]);
    expect(summary.files).toEqual(["/w/lib/a.ts"]);
    summary.commands.push("外部改动");
    expect(tx.summary().commands).toEqual(["npm test"]);

    for (let index = 0; index < MAX_SAFE_EDIT_COMMANDS + 5; index += 1) tx.recordCommand(`cmd-${index}`);
    expect(tx.summary().commands.length).toBe(MAX_SAFE_EDIT_COMMANDS);
  });
});
