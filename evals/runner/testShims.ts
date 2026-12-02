/**
 * Node 下加载 web 源码模块所需的最小浏览器垫片（与 scripts/eval-agent.mjs 同款）。
 * 仅用于 evals/runner 的 node:test 单测：side-effect import，必须先于被测模块。
 */
const g = globalThis as Record<string, unknown>;
if (!g.window) {
  const store = new Map<string, string>();
  const memory = {
    getItem: (k: string) => store.get(String(k)) ?? null,
    setItem: (k: string, v: string) => void store.set(String(k), String(v)),
    removeItem: (k: string) => void store.delete(String(k)),
    clear: () => store.clear(),
    key: (i: number) => Array.from(store.keys())[i] ?? null,
    get length() { return store.size; },
  };
  g.window = g;
  g.localStorage = memory;
  g.sessionStorage = memory;
}
if (!g.document) {
  g.document = {
    createElement: () => ({ style: {}, setAttribute() {}, appendChild() {}, click() {} }),
    body: { appendChild() {}, removeChild() {} },
    hasFocus: () => false,
    querySelectorAll: () => [],
    addEventListener() {},
    removeEventListener() {},
  };
}
