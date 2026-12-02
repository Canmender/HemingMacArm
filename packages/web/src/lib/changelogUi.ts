/**
 * 更新日志渲染用的纯函数（REQ-009）。
 *
 * 刻意不 import 任何 generated/* 数据：SettingsPage 首屏只需这些无状态工具，
 * 全量 CHANGELOG / RELEASE_NOTES 在打开「关于 → 更新日志」时才动态 import。
 * lib/changelog.ts 继续 re-export 这些符号，兼容既有测试/消费者。
 */

/** 行内片段：粗体 / 行内代码 / 普通文本。 */
export type InlineSegment =
  | { kind: "text"; text: string }
  | { kind: "bold"; text: string }
  | { kind: "code"; text: string };

/**
 * 把 `**粗体**` 与 `` `代码` `` 解析成片段序列。
 * 未闭合的标记按普通文本处理（宁可少一点样式，也不显示原始符号）。
 */
export function parseInline(input: string): InlineSegment[] {
  const text = String(input ?? "");
  const out: InlineSegment[] = [];
  let i = 0;
  let buffer = "";
  const flush = () => {
    if (buffer) {
      out.push({ kind: "text", text: buffer });
      buffer = "";
    }
  };
  while (i < text.length) {
    if (text.startsWith("**", i)) {
      const end = text.indexOf("**", i + 2);
      if (end > i + 2) {
        flush();
        out.push({ kind: "bold", text: text.slice(i + 2, end) });
        i = end + 2;
        continue;
      }
    }
    if (text[i] === "`") {
      const end = text.indexOf("`", i + 1);
      if (end > i + 1) {
        flush();
        out.push({ kind: "code", text: text.slice(i + 1, end) });
        i = end + 1;
        continue;
      }
    }
    buffer += text[i];
    i += 1;
  }
  flush();
  return out;
}

/** 去掉行内标记的纯文本（用于搜索/无障碍标签这类场景）。 */
export function stripInline(input: string): string {
  return parseInline(input)
    .map((s) => s.text)
    .join("");
}

/**
 * 展开状态：显式操作用户说了算；没动过的条目里，**当前版本那条默认展开**。
 * 默认只取决于本条：点开/折叠别的历史版本不该让当前版本自己收起来。
 */
export function logOpenState(
  state: Record<string, boolean>,
  version: string,
  isCurrent: boolean,
): boolean {
  const explicit = state[version];
  if (typeof explicit === "boolean") return explicit;
  return isCurrent;
}

/** 点一下切换某条的展开状态，返回新状态（不改原对象）。 */
export function toggleLog(
  state: Record<string, boolean>,
  version: string,
  isCurrent: boolean,
): Record<string, boolean> {
  return { ...state, [version]: !logOpenState(state, version, isCurrent) };
}
