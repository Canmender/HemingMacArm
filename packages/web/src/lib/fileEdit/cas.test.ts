import { beforeEach, describe, expect, it } from "vitest";
import type { FileFsBridge, FileReadResponse } from "./bridge.js";
import { clearObservations } from "./observations.js";
import type { FileRoot } from "./paths.js";
import { buildFileToolBridge } from "./tools.js";

const ROOT: FileRoot = { name: "库", path: "D:/库", mode: "write" };

function fakeBridge(initial: Record<string, string>) {
  const files: Record<string, string> = { ...initial };
  const writes: Array<{ path: string; content?: string }> = [];
  const bridge: FileFsBridge = {
    async read({ path }): Promise<FileReadResponse> {
      if (path in files) {
        const content = files[path];
        return { ok: true, content, bytes: new TextEncoder().encode(content).length };
      }
      return { ok: false, code: "not-found", error: "文件不存在" };
    },
    async write({ ops }) {
      for (const op of ops) {
        writes.push({ path: op.path, content: op.content });
        if (op.kind === "write") files[op.path] = op.content ?? "";
        else delete files[op.path];
      }
      return { ok: true, results: ops.map((op) => ({ path: op.path, ok: true })) };
    },
    async pickRoot() {
      return null;
    },
  };
  return { bridge, files, writes };
}

const run = (tools: ReturnType<typeof buildFileToolBridge>, name: string, args: unknown) =>
  tools.execute({ name, arguments: JSON.stringify(args) });

const PATCH = [
  "*** Begin Patch",
  "*** Update File: a.md",
  "@@",
  "-旧行",
  "+新行",
  "*** End Patch",
].join("\n");

describe("P0-B Read-Before-Edit CAS", () => {
  beforeEach(() => clearObservations());

  it("未读先改：file_write 覆盖已有文件被拒，且没写盘", async () => {
    const { bridge, files, writes } = fakeBridge({ "D:/库/a.md": "旧行\n" });
    const tools = buildFileToolBridge({ bridge, roots: () => [ROOT], enableCas: true });
    const result = await run(tools, "file_write", { path: "a.md", content: "新行\n" });
    expect(result.ok).toBe(false);
    expect(result.error?.error_code).toBe("FS_NOT_OBSERVED");
    expect(writes).toHaveLength(0);
    expect(files["D:/库/a.md"]).toBe("旧行\n");
  });

  it("未读先改：file_edit 与 file_patch 同样被拒", async () => {
    const { bridge, writes } = fakeBridge({ "D:/库/a.md": "旧行\n" });
    const tools = buildFileToolBridge({ bridge, roots: () => [ROOT], enableCas: true });
    const edit = await run(tools, "file_edit", { path: "a.md", old_string: "旧行", new_string: "新行" });
    expect(edit.error?.error_code).toBe("FS_NOT_OBSERVED");
    const patch = await run(tools, "file_patch", { patch: PATCH });
    expect(patch.error?.error_code).toBe("FS_NOT_OBSERVED");
    expect(writes).toHaveLength(0);
  });

  it("先 file_read 再改：放行，并把新版本登记为观测", async () => {
    const { bridge, files, writes } = fakeBridge({ "D:/库/a.md": "旧行\n" });
    const tools = buildFileToolBridge({ bridge, roots: () => [ROOT], enableCas: true });
    expect((await run(tools, "file_read", { path: "a.md" })).ok).toBe(true);
    const edit = await run(tools, "file_edit", { path: "a.md", old_string: "旧行", new_string: "新行" });
    expect(edit.ok).toBe(true);
    expect(files["D:/库/a.md"]).toBe("新行\n");
    // 紧接着再改一次不需要重读：写盘成功本身更新了观测
    const again = await run(tools, "file_edit", { path: "a.md", old_string: "新行", new_string: "终行" });
    expect(again.ok).toBe(true);
    expect(writes).toHaveLength(2);
  });

  it("读过之后被外部改动：拒绝覆盖并提示重新 file_read", async () => {
    const { bridge, files, writes } = fakeBridge({ "D:/库/a.md": "旧行\n" });
    const tools = buildFileToolBridge({ bridge, roots: () => [ROOT], enableCas: true });
    await run(tools, "file_read", { path: "a.md" });
    // 模拟另一个进程在磁盘上改了内容（绕过桥，直接使用内存文件系统）
    files["D:/库/a.md"] = "别人改的\n";
    const result = await run(tools, "file_write", { path: "a.md", content: "我的覆盖\n" });
    expect(result.ok).toBe(false);
    expect(result.error?.error_code).toBe("FS_CONCURRENT_MODIFICATION");
    expect(result.error?.retry_with).toContain("file_read");
    expect(writes).toHaveLength(0);
  });

  it("新建文件不需要观测；flag 关闭时历史行为完全不变", async () => {
    const { bridge, files } = fakeBridge({});
    const open = buildFileToolBridge({ bridge, roots: () => [ROOT], enableCas: true });
    expect((await run(open, "file_write", { path: "new.md", content: "新\n" })).ok).toBe(true);

    clearObservations();
    const legacy = buildFileToolBridge({ bridge, roots: () => [ROOT] });
    const result = await run(legacy, "file_write", { path: "new.md", content: "覆盖\n" });
    expect(result.ok).toBe(true);
    expect(files["D:/库/new.md"]).toBe("覆盖\n");
  });
});
