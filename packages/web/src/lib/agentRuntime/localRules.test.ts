import { describe, it, expect } from "vitest";
import type { FileFsBridge } from "../fileEdit/bridge.js";
import type { FileRoot } from "../fileEdit/paths.js";
import { createLocalRuleDiscovery } from "./localRules.js";

const roots: FileRoot[] = [{ name: "repo", path: "D:/repo", mode: "write" }];

function bridge(files: Record<string, string>, calls: string[] = []): FileFsBridge {
  return {
    read: async ({ path }) => {
      calls.push(path);
      const key = path.replace(/\\/g, "/");
      return key in files
        ? ({ ok: true as const, content: files[key], bytes: files[key].length, path })
        : ({ ok: false as const, code: "not-found", error: "没有这个文件" });
    },
    write: async () => ({ ok: true as const, results: [], written: 0 }),
    pickRoot: async () => null,
  };
}

describe("P1 动态局部 AGENTS.md", () => {
  it("沿访问路径向上发现子目录约定，近的优先，且不重复注入", async () => {
    const calls: string[] = [];
    const b = bridge(
      {
        "D:/repo/AGENTS.md": "根约定",
        "D:/repo/src/AGENTS.md": "src 约定：用 pnpm",
        "D:/repo/src/deep/AGENTS.override.md": "deep 约定：别改生成文件",
      },
      calls,
    );
    const discovery = createLocalRuleDiscovery({ bridge: b, roots, knownTexts: ["根约定"] });
    const first = await discovery.observe(["D:/repo/src/deep/a.ts"]);
    expect(first.files.map((f) => f.text)).toEqual([
      "deep 约定：别改生成文件",
      "src 约定：用 pnpm",
    ]);
    expect(first.section).toContain("## 局部约定（执行中遇到）");
    expect(calls).toContain("D:/repo/src/deep/AGENTS.override.md");

    const second = await discovery.observe(["D:/repo/src/deep/a.ts", "D:/repo/src/b.ts"]);
    expect(second.files).toHaveLength(0); // 同一份内容不再进动态段
  });

  it("桥缺失 / 根外路径 / 读失败都静默返回空", async () => {
    const none = createLocalRuleDiscovery({ bridge: null, roots });
    expect((await none.observe(["D:/repo/src/a.ts"])).section).toBe("");
    const b = bridge({ "D:/repo/src/AGENTS.md": "约定" });
    const outside = createLocalRuleDiscovery({ bridge: b, roots });
    expect((await outside.observe(["D:/elsewhere/a.ts"])).files).toEqual([]);
  });

  it("reset 后重新发现（新会话不继承去重账）", async () => {
    const b = bridge({ "D:/repo/src/AGENTS.md": "约定" });
    const discovery = createLocalRuleDiscovery({ bridge: b, roots });
    expect((await discovery.observe(["D:/repo/src/a.ts"])).files).toHaveLength(1);
    discovery.reset();
    expect((await discovery.observe(["D:/repo/src/a.ts"])).files).toHaveLength(1);
  });
});
