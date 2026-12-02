/**
 * 代码高亮（shiki）单例 —— 精细导入版。
 *
 * ## 为什么用 shiki 而不是 highlight.js / prism
 *
 * 三者许可都是 MIT，功能也都能用。选 shiki 是因为它与 VS Code 同一套 TextMate
 * 语法与主题——用户在编辑器里看到的配色，和聊天里看到的完全一致。
 *
 * ## 为什么不用 `createHighlighter`
 *
 * 一开始用的是便捷入口 `createHighlighter({ langs: [...] })`，以为传数组就只打包
 * 那几种。**实测不是**：它的语言表是动态 import 的，Rollup 无法静态裁剪，
 * 结果把 shiki 支持的上百种语言全打进产物——构建产物从 685KB 涨到 **12MB**、
 * 多出 309 个 JS 文件，里面全是 emacs-lisp、wolfram、vue-vine 这些
 * 我们永远不会用到的语法。
 *
 * 所以改用 `createHighlighterCore` + 逐个 `import` 语言模块：
 * 静态依赖能被 bundler 精确裁剪，只留下面这张表里的语言。
 *
 * ## 为什么是异步
 *
 * shiki 需要加载 wasm 引擎与语法定义。同步阻塞会让首条消息卡住，
 * 所以返回 Promise：调用方先渲染纯文本，高亮好了再替换。
 */

import { createHighlighterCore, type HighlighterCore } from "shiki/core";
import { createOnigurumaEngine } from "shiki/engine/oniguruma";
import {
  createPromiseCache,
  HIGHLIGHT_CACHE_BYTES,
  HIGHLIGHT_CACHE_MAX,
  makeHighlightKey,
} from "./highlightCache.js";

/** 高亮主题：与应用的亮/暗主题一一对应（REQ-002）。 */
export type HighlightTheme = "light" | "dark";

/**
 * Shiki 主题名。两套都注册进高亮器，切换主题时只换 `codeToHtml` 的 theme 参数，
 * 不必重新加载语法/引擎；同时主题名进入缓存 key，避免暗色命中亮色的旧 HTML。
 */
const THEME_NAMES: Record<HighlightTheme, string> = {
  light: "github-light",
  dark: "github-dark",
};

/**
 * 当前生效的高亮主题（REQ-002）。
 *
 * 唯一读 `<html data-theme>` 的地方：组件与调用方都用这个 helper，
 * 免得各处复制一份 DOM 读取逻辑、漏掉 SSR / jsdom 的无 document 情形。
 */
export function currentHighlightTheme(): HighlightTheme {
  if (typeof document === "undefined") return "light";
  return document.documentElement.dataset.theme === "dark" ? "dark" : "light";
}

let highlighterPromise: Promise<HighlighterCore | null> | null = null;

/**
 * 高亮结果缓存：同一段 (code, lang) 只分词一次。
 *
 * 缓存 Promise 而非字符串，使同一帧里的并发调用共享同一次计算；`null` 也缓存，
 * 避免未知语言 / 加载失败时反复走失败路径。容量有界，按最近使用淘汰。
 */
const highlightCache = createPromiseCache<string | null>(HIGHLIGHT_CACHE_MAX, HIGHLIGHT_CACHE_BYTES);

/**
 * 取共享的高亮器。失败返回 null（调用方回落纯文本）。
 *
 * 失败不抛：高亮是锦上添花，语法定义加载失败不该让整条消息渲染不出来。
 * 也记住失败结果，避免每条消息都重试一遍。
 */
export function getHighlighter(): Promise<HighlighterCore | null> {
  if (!highlighterPromise) {
    highlighterPromise = (async () => {
      try {
        // 两套主题按需一次性注册；沿用逐语言静态 import + wasm 引擎的精细导入方案，
        // 不让便捷入口把上百种语言的语法都打进产物（见文件头说明）。
        const [lightTheme, darkTheme, engine, ...langs] = await Promise.all([
          import("shiki/themes/github-light.mjs"),
          import("shiki/themes/github-dark.mjs"),
          createOnigurumaEngine(import("shiki/wasm")),
          import("shiki/langs/javascript.mjs"),
          import("shiki/langs/typescript.mjs"),
          import("shiki/langs/tsx.mjs"),
          import("shiki/langs/jsx.mjs"),
          import("shiki/langs/python.mjs"),
          import("shiki/langs/json.mjs"),
          import("shiki/langs/bash.mjs"),
          import("shiki/langs/css.mjs"),
          import("shiki/langs/html.mjs"),
          import("shiki/langs/markdown.mjs"),
          import("shiki/langs/sql.mjs"),
          import("shiki/langs/yaml.mjs"),
          import("shiki/langs/diff.mjs"),
          import("shiki/langs/go.mjs"),
          import("shiki/langs/rust.mjs"),
        ]);
        return await createHighlighterCore({
          themes: [lightTheme.default, darkTheme.default],
          langs: langs.map((m) => (m as { default: never }).default),
          engine,
        });
      } catch {
        return null;
      }
    })();
  }
  return highlighterPromise;
}

/** 语言别名 → shiki 认识的 id。用户常写 js/py/sh 这类缩写。 */
const ALIASES: Record<string, string> = {
  js: "javascript",
  ts: "typescript",
  py: "python",
  sh: "bash",
  zsh: "bash",
  shell: "bash",
  yml: "yaml",
  md: "markdown",
  htm: "html",
  rs: "rust",
  golang: "go",
};

/**
 * 把代码高亮成 HTML。未知语言或加载失败时返回 null，调用方回落纯文本。
 *
 * @param code 代码正文
 * @param lang 围栏上标注的语言（可能为空、可能是别名、可能是乱写的）
 * @param theme 高亮主题，省略时按 `document.documentElement.dataset.theme` 现读
 */
export function highlightCode(
  code: string,
  lang: string,
  theme: HighlightTheme = currentHighlightTheme(),
): Promise<string | null> {
  const normalized = (lang || "").trim().toLowerCase();
  // 语言别名在 key 里就归一化，避免 `js` 与 `javascript` 算两次。
  const candidate = ALIASES[normalized] ?? normalized;
  // 主题标识编码进 makeHighlightKey 的 lang 入参：缓存键仍保持
  // 「语言 + 长度 + djb2 哈希」的短结构与原文 validate 校验，不改缓存实现；
  // 但亮/暗两套 HTML 各占一个 key，切换主题绝不会命中上一次的旧主题结果。
  const selectedTheme: HighlightTheme = theme === "dark" ? "dark" : "light";
  const shikiTheme = THEME_NAMES[selectedTheme];
  const key = makeHighlightKey(`${selectedTheme}:${candidate}`, code);

  return highlightCache.getOrCreate(key, async () => {
    const highlighter = await getHighlighter();
    if (!highlighter) return null;

    // 没标语言按纯文本处理：不猜，猜错会把中文注释染成关键字
    if (!candidate) return null;

    try {
      if (!highlighter.getLoadedLanguages().includes(candidate)) return null;
      return highlighter.codeToHtml(code, { lang: candidate, theme: shikiTheme });
    } catch {
      // 语法定义存在但解析失败（罕见，多见于极端嵌套）——回落纯文本
      return null;
    }
  }, code);
}
