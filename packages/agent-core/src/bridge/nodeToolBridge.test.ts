import { describe, expect, it } from "vitest";
import { createNodeToolBridge, defaultFakeSpec, toolNamesOf, type ComposableToolBridge } from "./nodeToolBridge.js";

const spec = (name: string) => ({ type: "function", function: { name, parameters: { type: "object" } } });

function filesBridge(executed: string[]): ComposableToolBridge {
  return {
    tools: [spec("file_read"), spec("file_write")],
    async execute(call) {
      executed.push(call.name);
      return { text: `files:${call.name}`, ok: true };
    },
    meta(name) {
      return { risk: name === "file_write" ? "write" : "read", displayName: name, origin: "builtin" };
    },
  };
}

function extraBridge(name: string, executed: string[]): ComposableToolBridge {
  return {
    tools: [spec(name)],
    async execute(call) {
      executed.push(call.name);
      return { text: `extra:${call.name}`, ok: true };
    },
  };
}

const call = (name: string) => ({ name, arguments: "{}" });

describe("createNodeToolBridge：按名字分发（SPEC §3.4.1）", () => {
  it("假工具优先，且用声明值返回", async () => {
    const executed: string[] = [];
    const bridge = createNodeToolBridge({
      files: filesBridge(executed),
      fakeTools: [{ name: "weather_query", result: { text: "晴", ok: false } }],
    });
    await expect(bridge.execute(call("weather_query"))).resolves.toEqual({ text: "晴", ok: false });
    expect(executed).toEqual([]);
    expect(bridge.meta?.("weather_query")).toMatchObject({ risk: "read", origin: "mcp" });
  });

  it("真实文件工具按桥实际声明的名字分发，不硬编码", async () => {
    const executed: string[] = [];
    const bridge = createNodeToolBridge({ files: filesBridge(executed) });
    await expect(bridge.execute(call("file_write"))).resolves.toEqual({ text: "files:file_write", ok: true });
    expect(executed).toEqual(["file_write"]);
    expect(bridge.meta?.("file_write")).toMatchObject({ risk: "write" });
  });

  it("extras 按顺序挂载并接管自己的工具名", async () => {
    const executed: string[] = [];
    const bridge = createNodeToolBridge({
      files: filesBridge(executed),
      extras: [null, extraBridge("todo_write", executed), extraBridge("tool_output_read", executed)],
    });
    await expect(bridge.execute(call("todo_write"))).resolves.toEqual({ text: "extra:todo_write", ok: true });
    await expect(bridge.execute(call("tool_output_read"))).resolves.toEqual({
      text: "extra:tool_output_read",
      ok: true,
    });
    expect(toolNamesOf(bridge.tools)).toEqual(new Set(["file_read", "file_write", "todo_write", "tool_output_read"]));
  });

  it("未声明的工具明确失败，不静默成功", async () => {
    const bridge = createNodeToolBridge({ files: filesBridge([]) });
    const result = await bridge.execute(call("mcp_unknown"));
    expect(result.ok).toBe(false);
    expect(result.text).toContain("评测工具未配置：mcp_unknown");
    expect(bridge.meta?.("mcp_unknown")).toBeUndefined();
  });

  it("tools 顺序：文件 → 假工具 → extras（便于回归比对基线）", () => {
    const bridge = createNodeToolBridge({
      files: filesBridge([]),
      fakeTools: [{ name: "fake_a" }],
      extras: [extraBridge("todo_write", [])],
    });
    expect([...toolNamesOf(bridge.tools)]).toEqual(["file_read", "file_write", "fake_a", "todo_write"]);
    expect(defaultFakeSpec({ name: "fake_a" })).toMatchObject({ function: { name: "fake_a" } });
  });

  it("fakeSpecOf 可替换描述口径", () => {
    const bridge = createNodeToolBridge({
      files: filesBridge([]),
      fakeTools: [{ name: "fake_a" }],
      fakeSpecOf: (fake) => spec(`custom_${fake.name}`),
    });
    expect(toolNamesOf(bridge.tools).has("custom_fake_a")).toBe(true);
  });
});
