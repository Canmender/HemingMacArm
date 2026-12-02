import { tags } from "@lezer/highlight";
import type { EditorHandle, EditorHostOptions, EditorLoader } from "./EditorPane.js";

/**
 * CodeMirror 6 的真实加载器（**懒加载**：只在知识库页第一次挂编辑器时才 import）。
 *
 * 为什么单独一个文件：`@codemirror/*` 六个包合计几百 KB，静态度 import 会被打进
 * 主 chunk，让主页/聊天首屏跟着付这份成本（规格 §10「CodeMirror 6 增加包体」）。
 * 这里把动态 `import()` 收在一处：
 * - 打包器按静态说明符切出独立 chunk，进知识库页才下载；
 * - 编辑器组件只依赖 `EditorLoader` 接口，jsdom 用例注入假 loader，不加载真编辑器。
 *
 * 主题全部走仓库的 CSS 变量（`--surface` / `--ink` / `--subtle` …），暗色下自动可读；
 * 不写死亮色（d.68 的教训：`bg-white` 这类硬编码亮色在暗色主题下会变成白底浅字）。
 */

export const loadCodeMirrorEditor: EditorLoader = async (
  host: HTMLElement,
  options: EditorHostOptions,
): Promise<EditorHandle> => {
  const [viewMod, stateMod, markdownMod, commandsMod, searchMod, languageMod] = await Promise.all([
    import("@codemirror/view"),
    import("@codemirror/state"),
    import("@codemirror/lang-markdown"),
    import("@codemirror/commands"),
    import("@codemirror/search"),
    import("@codemirror/language"),
  ]);

  const { EditorView, keymap, lineNumbers, highlightActiveLine, drawSelection } = viewMod;
  const { EditorState } = stateMod;
  const { markdown } = markdownMod;
  const { defaultKeymap, history, historyKeymap } = commandsMod;
  const { searchKeymap } = searchMod;
  const { HighlightStyle, syntaxHighlighting } = languageMod;

  /**
   * REQ-002：语义高亮全部引用 CSS 变量，亮/暗主题由 `<html data-theme>` 一处切换。
   * 不再用内置的 `defaultHighlightStyle`（写死的亮色前景配暗色 `--surface` 会不可读）。
   * 每种 token 给不同色彩/字重，正文默认仍继承编辑器的 `--ink`。
   */
  const hemingHighlightStyle = HighlightStyle.define([
    // Markdown 标题：按层级分色，正文结构一眼可辨
    // UPG-KNOW-DESIGN-004：展示字重上限 600，禁用 700/800 的伪粗体观感
    { tag: tags.heading1, color: "var(--chart-1)", fontWeight: "600" },
    { tag: tags.heading2, color: "var(--chart-2)", fontWeight: "600" },
    { tag: tags.heading3, color: "var(--chart-4)", fontWeight: "600" },
    { tag: [tags.heading4, tags.heading5, tags.heading6], color: "var(--editorial-rule)", fontWeight: "600" },
    { tag: tags.strong, fontWeight: "600" },
    { tag: tags.emphasis, fontStyle: "italic" },
    { tag: tags.strikethrough, textDecoration: "line-through" },
    { tag: [tags.link, tags.url], color: "var(--chart-1)", textDecoration: "underline" },
    { tag: tags.quote, color: "var(--muted)", fontStyle: "italic" },
    { tag: tags.list, color: "var(--chart-2)" },
    { tag: tags.meta, color: "var(--editorial-rule)" },
    // 通用代码语义（编辑器里也会写 fenced code）
    { tag: [tags.keyword, tags.modifier, tags.operatorKeyword, tags.tagName], color: "var(--chart-1)" },
    { tag: [tags.string, tags.special(tags.string), tags.attributeValue], color: "var(--chart-2)" },
    { tag: [tags.comment, tags.lineComment, tags.blockComment], color: "var(--muted)", fontStyle: "italic" },
    { tag: [tags.number, tags.bool, tags.null], color: "var(--chart-3)" },
    {
      tag: [
        tags.function(tags.variableName),
        tags.definition(tags.variableName),
        tags.className,
        tags.typeName,
      ],
      color: "var(--chart-4)",
      fontWeight: "600",
    },
    { tag: [tags.propertyName, tags.attributeName], color: "var(--chart-2)" },
    { tag: [tags.punctuation, tags.separator, tags.bracket, tags.operator], color: "var(--editorial-rule)" },
    // 行内代码：沿用控制台的「深底浅字」语义，两套主题都可读
    {
      tag: tags.monospace,
      backgroundColor: "var(--console-bg)",
      color: "var(--console-ink)",
      padding: "0 3px",
      borderRadius: "3px",
    },
    { tag: tags.invalid, color: "var(--chart-3)", textDecoration: "underline wavy" },
  ]);

  const theme = EditorView.theme({
    "&": {
      backgroundColor: "var(--surface)",
      color: "var(--ink)",
      height: "100%",
    },
    ".cm-scroller": {
      // REQ-002：走仓库字体变量，DM Mono / Sarasa Mono SC 才能生效；
      // 后面保留系统等宽兜底，变量缺失时排版仍稳定。
      fontFamily:
        "var(--heming-font-mono), ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
      // UPG-KNOW-DESIGN-004：正文 13px 低于 14px 可读地板
      fontSize: "14px",
      lineHeight: "1.75",
    },
    ".cm-content": { padding: "6px 0" },
    ".cm-gutters": {
      backgroundColor: "var(--subtle)",
      color: "var(--muted)",
      border: "none",
    },
    ".cm-activeLine": { backgroundColor: "var(--subtle-2)" },
    ".cm-activeLineGutter": { backgroundColor: "var(--subtle-3)" },
    // 聚焦指示改由外层 .ui-editor-focus:focus-within 的 inset 描边承担（不影响布局）
    "&.cm-focused": { outline: "none" },
    ".cm-panels": {
      backgroundColor: "var(--subtle)",
      color: "var(--ink)",
      borderColor: "var(--line)",
    },
    ".cm-panels.cm-panels-top": { borderBottom: "1px solid var(--line-soft)" },
    // UPG-KNOW-DESIGN-004：搜索命中走统一 mark 令牌（亮/暗两套都保证对比度）
    ".cm-searchMatch": {
      backgroundColor: "var(--mark-bg)",
      color: "var(--mark-ink)",
      borderRadius: "2px",
    },
    ".cm-searchMatch.cm-searchMatch-selected": {
      outline: "1px solid var(--mark-ink)",
    },
    ".cm-selectionBackground, ::selection": {
      backgroundColor: "var(--subtle-4)",
    },
  });

  const state = EditorState.create({
    doc: options.doc,
    extensions: [
      lineNumbers(),
      highlightActiveLine(),
      drawSelection(),
      history(),
      markdown(),
      syntaxHighlighting(hemingHighlightStyle, { fallback: true }),
      theme,
      keymap.of([...searchKeymap, ...historyKeymap, ...defaultKeymap]),
      EditorView.updateListener.of((update) => {
        if (!update.docChanged) return;
        options.onDocChange(update.state.doc.toString());
      }),
    ],
  });

  const view = new EditorView({ state, parent: host });

  return {
    getValue: () => view.state.doc.toString(),
    setValue: (text: string) => {
      if (view.state.doc.toString() === text) return;
      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: text },
      });
    },
    focus: () => view.focus(),
    scrollToLine: (line: number) => {
      const clamped = Math.min(Math.max(1, line), view.state.doc.lines);
      const target = view.state.doc.line(clamped);
      view.dispatch({
        selection: { anchor: target.from },
        effects: EditorView.scrollIntoView(target.from, { y: "center" }),
      });
      view.focus();
    },
    destroy: () => view.destroy(),
  };
};
