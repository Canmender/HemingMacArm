import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * REQ-002：代码块语法高亮的亮/暗双主题回归。
 *
 * vitest 的 jsdom 环境里 `import("shiki/wasm")` 拿到的模块形状与真浏览器不同
 * （`createOnigurumaEngine` 会报 `.stream is not a function`），所以这里 mock 掉
 * wasm/引擎与 core，只让被测模块走真实的主题选择、缓存键构造与失败回落路径。
 * 主题注册情况由 `createHighlighterCore` 实际收到的 themes 数组断言。
 */
const { codeToHtml, registeredThemes, createHighlighterCore } = vi.hoisted(() => {
  const registeredThemes: string[] = [];
  const codeToHtml = vi.fn(
    (code: string, options: { lang: string; theme: string }): string =>
      `<pre class="shiki ${options.theme}"><code>${code}</code></pre>`,
  );
  const highlighter = {
    getLoadedLanguages: () => ["typescript", "javascript", "python"],
    getLoadedThemes: () => [...registeredThemes],
    codeToHtml,
  };
  const createHighlighterCore = vi.fn(
    async (options: { themes: Array<{ name: string }> }): Promise<typeof highlighter> => {
      registeredThemes.push(...options.themes.map((t) => t.name));
      return highlighter;
    },
  );
  return { codeToHtml, registeredThemes, createHighlighterCore };
});

vi.mock("shiki/core", () => ({ createHighlighterCore }));
vi.mock("shiki/engine/oniguruma", () => ({ createOnigurumaEngine: async () => ({}) }));
vi.mock("shiki/wasm", () => ({ default: {} }));
vi.mock("shiki/themes/github-light.mjs", () => ({ default: { name: "github-light" } }));
vi.mock("shiki/themes/github-dark.mjs", () => ({ default: { name: "github-dark" } }));

import { currentHighlightTheme, getHighlighter, highlightCode } from "./highlight.js";

describe("highlight.ts —— 亮/暗双主题（REQ-002）", () => {
  beforeEach(() => {
    codeToHtml.mockClear();
  });
  afterEach(() => {
    document.documentElement.removeAttribute("data-theme");
  });

  it("currentHighlightTheme 读 <html data-theme>，缺省为 light", () => {
    expect(currentHighlightTheme()).toBe("light");
    document.documentElement.dataset.theme = "dark";
    expect(currentHighlightTheme()).toBe("dark");
    document.documentElement.dataset.theme = "light";
    expect(currentHighlightTheme()).toBe("light");
  });

  it("省略 theme 时按 document.documentElement.dataset.theme 选主题", async () => {
    document.documentElement.dataset.theme = "dark";
    const dark = await highlightCode("const probeDark = 1;", "ts");
    expect(dark).toContain("github-dark");
    expect(codeToHtml).toHaveBeenCalledWith("const probeDark = 1;", {
      lang: "typescript",
      theme: "github-dark",
    });

    document.documentElement.dataset.theme = "light";
    const light = await highlightCode("const probeLight = 1;", "ts");
    expect(light).toContain("github-light");
    expect(codeToHtml).toHaveBeenCalledWith("const probeLight = 1;", {
      lang: "typescript",
      theme: "github-light",
    });
  });

  it("同一段代码在两个主题下使用不同缓存键，互不覆盖", async () => {
    const code = "const themeCacheProbe = 42; // 主题隔离";
    const light = await highlightCode(code, "ts", "light");
    const dark = await highlightCode(code, "ts", "dark");
    expect(light).toContain("github-light");
    expect(dark).toContain("github-dark");
    expect(dark).not.toBe(light);
    // 两段不同主题的输出各算了一次（没串到同一个缓存 entry）
    expect(codeToHtml).toHaveBeenCalledTimes(2);
    // 再取一次各自命中自己的缓存，不再分词
    expect(await highlightCode(code, "ts", "light")).toBe(light);
    expect(await highlightCode(code, "ts", "dark")).toBe(dark);
    expect(codeToHtml).toHaveBeenCalledTimes(2);
  });

  it("高亮器同时注册 github-light 与 github-dark", async () => {
    const highlighter = await getHighlighter();
    expect(highlighter).not.toBeNull();
    expect(registeredThemes).toEqual(["github-light", "github-dark"]);
    expect(highlighter!.getLoadedThemes()).toEqual(["github-light", "github-dark"]);
    expect(createHighlighterCore).toHaveBeenCalledTimes(1);
  });
});
