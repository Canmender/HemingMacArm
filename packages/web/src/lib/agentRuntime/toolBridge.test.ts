import { describe, it, expect, vi } from "vitest";
import { combineToolBridges } from "./toolBridge.js";
import type { ToolBridge } from "../agentStream.js";

function bridge(name: string, result: string): ToolBridge {
  return {
    tools: [{ type: "function", function: { name, description: name } }],
    async execute(call) {
      return { ok: call.name === name, text: result };
    },
    meta: (n) => (n === name ? { risk: "read", displayName: name } : undefined),
  };
}

describe("P1 组合工具桥", () => {
  it("按名字分发并且工具声明不丢", async () => {
    const combined = combineToolBridges([bridge("a", "AAA"), bridge("b", "BBB")]);
    expect(combined.tools).toHaveLength(2);
    expect((await combined.execute({ name: "a", arguments: "{}" })).text).toBe("AAA");
    expect((await combined.execute({ name: "b", arguments: "{}" })).text).toBe("BBB");
    expect(combined.meta?.("b")?.displayName).toBe("b");
  });

  it("未知工具安全拒绝，不抛", async () => {
    const result = await combineToolBridges([]).execute({ name: "nope", arguments: "{}" });
    expect(result.ok).toBe(false);
    expect(result.text).toContain("未知工具");
  });

  it("同名工具先声明者优先，execute 不重复", async () => {
    const first = bridge("dup", "first");
    const second = bridge("dup", "second");
    const spy = vi.spyOn(second, "execute");
    const combined = combineToolBridges([first, second]);
    expect((await combined.execute({ name: "dup", arguments: "{}" })).text).toBe("first");
    expect(spy).not.toHaveBeenCalled();
  });
});
