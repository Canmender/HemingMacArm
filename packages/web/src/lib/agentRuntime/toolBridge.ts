/**
 * 多个 ToolBridge 的合成器（P1）。
 *
 * 各 provider 各自封装自己的工具，会话层不应该为了「再加一个工具」去改所有
 * provider：按名字分发即可。执行契约不变——永不抛，未知工具返回 ok=false。
 */
import type { ToolBridge } from "../agentStream.js";

export function combineToolBridges(bridges: readonly ToolBridge[]): ToolBridge {
  const active = bridges.filter((b) => b && Array.isArray(b.tools));
  const owners = new Map<string, ToolBridge>();
  const tools: unknown[] = [];
  for (const bridge of active) {
    for (const spec of bridge.tools) {
      const name = (spec as { function?: { name?: string } }).function?.name;
      // 同名以先声明者为准：外层包装过的桥先注册时，不能被后来者悄悄替换掉。
      if (typeof name === "string") {
        if (owners.has(name)) continue;
        owners.set(name, bridge);
      }
      tools.push(spec);
    }
  }
  return {
    tools,
    async execute(call, opts) {
      const owner = owners.get(call.name);
      if (!owner) return { ok: false, text: `未知工具：${call.name}` };
      return owner.execute(call, opts);
    },
    meta(name) {
      return owners.get(name)?.meta?.(name);
    },
  };
}
