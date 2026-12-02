import { describe, it, expect } from "vitest";
import {
  classifyWritePath,
  describePlan,
  isProtectedPath,
  normalizePath,
  planSandbox,
  type SandboxProvider,
} from "./sandboxPolicy.js";

const ALL_PROVIDERS: SandboxProvider[] = [
  "windows-restricted-token",
  "macos-sandbox-exec",
  "linux-bwrap",
  "linux-landlock",
];

describe("跨平台沙箱方案规划", () => {
  it("Windows 只读方案：provider 正确、enforcement 固定 partial、writeRoots 强制为空", () => {
    const result = planSandbox({
      platform: "win32",
      mode: "read-only",
      providers: ALL_PROVIDERS,
      readRoots: ["C:\\repo"],
      writeRoots: ["C:\\repo\\src"],
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.plan).toEqual({
      mode: "read-only",
      provider: "windows-restricted-token",
      enforcement: "partial",
      readRoots: ["C:\\repo"],
      writeRoots: [],
    });
    expect(describePlan(result.plan)).toContain("强制级别 partial");
  });

  it("macOS 工作区写入方案：enforcement full，写入根保留", () => {
    const result = planSandbox({
      platform: "darwin",
      mode: "workspace-write",
      providers: ALL_PROVIDERS,
      readRoots: ["/Users/me/repo"],
      writeRoots: ["/Users/me/repo/src"],
      tempRoot: "/tmp/heming",
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.plan).toMatchObject({
      provider: "macos-sandbox-exec",
      enforcement: "full",
      writeRoots: ["/Users/me/repo/src"],
      tempRoot: "/tmp/heming",
    });
  });

  it("Linux 优先 bwrap，缺失时退回 landlock；enforcement full", () => {
    const withBwrap = planSandbox({
      platform: "linux",
      mode: "workspace-write",
      providers: ["linux-landlock", "linux-bwrap"],
      readRoots: ["/home/me/repo"],
      writeRoots: [],
    });
    expect(withBwrap.ok && withBwrap.plan.provider).toBe("linux-bwrap");
    expect(withBwrap.ok && withBwrap.plan.enforcement).toBe("full");

    const fallback = planSandbox({
      platform: "linux",
      mode: "workspace-write",
      providers: ["linux-landlock"],
      readRoots: ["/home/me/repo"],
      writeRoots: [],
    });
    expect(fallback.ok && fallback.plan.provider).toBe("linux-landlock");
  });

  it("没有可用提供者一律拒绝，绝不静默放行", () => {
    for (const platform of ["win32", "darwin", "linux"] as const) {
      const result = planSandbox({
        platform,
        mode: "read-only",
        providers: [],
        readRoots: ["/repo"],
        writeRoots: [],
      });
      expect(result).toMatchObject({ ok: false, code: "SANDBOX_UNAVAILABLE" });
    }
  });

  it("full-access 必须显式指定模式且提供者可用；Windows 仍为 partial", () => {
    const result = planSandbox({
      platform: "win32",
      mode: "full-access",
      providers: ALL_PROVIDERS,
      readRoots: ["C:\\repo"],
      writeRoots: ["C:\\other"],
    });
    expect(result.ok && result.plan.enforcement).toBe("partial");

    const missingMode = planSandbox({
      platform: "linux",
      providers: ALL_PROVIDERS,
      readRoots: ["/repo"],
      writeRoots: [],
      // 模拟 JS 调用漏传 mode：不允许隐式 full-access
      mode: undefined as never,
    });
    expect(missingMode).toMatchObject({ ok: false, code: "UNSUPPORTED_MODE" });

    const noProvider = planSandbox({
      platform: "linux",
      mode: "full-access",
      providers: [],
      readRoots: ["/repo"],
      writeRoots: [],
    });
    expect(noProvider).toMatchObject({ ok: false, code: "SANDBOX_UNAVAILABLE" });
  });

  it("workspace-write 拒绝 readRoots 之外的 writeRoots（归一化后比较）", () => {
    const base = {
      platform: "linux" as const,
      mode: "workspace-write" as const,
      providers: ALL_PROVIDERS,
      readRoots: ["C:/repo"],
      writeRoots: ["C:/repo/../outside"],
    };
    expect(planSandbox(base)).toMatchObject({ ok: false, code: "UNSUPPORTED_MODE" });

    // 大小写、反斜杠、重复分隔符与 . 段归一化后属于根内，应放行
    const inside = planSandbox({ ...base, writeRoots: ["c:\\repo\\.\\src\\"] });
    expect(inside.ok).toBe(true);
    if (inside.ok) expect(inside.plan.writeRoots).toEqual(["c:\\repo\\.\\src\\"]);

    // 前缀相同但段边界不同不得误判为根内
    const sibling = planSandbox({ ...base, writeRoots: ["C:/repo-evil"] });
    expect(sibling.ok).toBe(false);
  });
});

describe("路径归一化与保护路径", () => {
  it("normalizePath 统一斜杠、消解相对段并忽略大小写", () => {
    expect(normalizePath("C:\\Repo\\.\\src\\..\\lib\\")).toBe("c:/repo/lib");
    expect(normalizePath("/a//b/../c")).toBe("/a/c");
  });

  it("识别 Git 钩子目录、Heming 权限与钩子配置（斜杠/大小写均可）", () => {
    expect(isProtectedPath("D:\\repo\\.git\\hooks\\pre-commit")).toBe(true);
    expect(isProtectedPath("/repo/.git/hooks/deep/nested/script.sh")).toBe(true);
    expect(isProtectedPath(".git/hooks")).toBe(true);
    expect(isProtectedPath("D:/repo/.HEMING/PERMISSIONS.JSON")).toBe(true);
    expect(isProtectedPath("D:\\repo\\.heming\\hooks.json")).toBe(true);
  });

  it("不误伤普通文件", () => {
    expect(isProtectedPath("D:/repo/.gitignore")).toBe(false);
    expect(isProtectedPath("D:/repo/.git/hooks-backup/pre-commit")).toBe(false);
    expect(isProtectedPath("D:/repo/.heming/other.json")).toBe(false);
    expect(isProtectedPath("D:/repo/src/permissions.json")).toBe(false);
  });
});

describe("写入路径分类", () => {
  const roots = ["D:/repo"];

  it("保护路径即使在根内也 deny", () => {
    expect(classifyWritePath("D:\\repo\\.git\\hooks\\pre-commit", roots)).toBe("deny");
    expect(classifyWritePath("D:/repo/.heming/permissions.json", roots)).toBe("deny");
  });

  it("根外写 deny，根内写 allow", () => {
    expect(classifyWritePath("D:/other/file.txt", roots)).toBe("deny");
    expect(classifyWritePath("D:/repo/src/file.txt", roots)).toBe("allow");
    expect(classifyWritePath("d:\\repo\\src\\file.txt", roots)).toBe("allow");
  });

  it("无法解析为绝对路径时 ask，不静默放行", () => {
    expect(classifyWritePath("src/file.txt", roots)).toBe("ask");
    expect(classifyWritePath("", roots)).toBe("ask");
  });
});
