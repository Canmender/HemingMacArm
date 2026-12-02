import type { SlashCommand } from "../lib/agentRuntime/slashCommands.js";
import { Kbd } from "./ui/Kbd.js";

/**
 * 输入框上方的命令面板（d.184）。
 *
 * 只负责「显示 + 点选」；键盘（↑↓ / Enter / Esc）由输入框统一处理，
 * 否则两处各拦一次 keydown，会出现「面板选了 A、输入框又提交了 B」。
 *
 * UPG-CHAT-SELECT-012：与 `@` 文件补全共用同一套浮层语言——
 * `rounded-xl + --shadow-overlay + bg-panel` 的壳、40px 行高、
 * 选中行 2px 左侧朱砂锚点、底部键帽脚标。原来是 `py-1.5` 的紧凑行、
 * 无锚点也无键位提示，和文件补全看起来像两个产品的菜单。
 */
export function SlashCommandMenu({
  items,
  activeIndex,
  onPick,
}: {
  items: readonly SlashCommand[];
  activeIndex: number;
  onPick: (command: string) => void;
}) {
  if (items.length === 0) return null;
  return (
    <div className="px-chat-gutter pb-1">
      <div
        role="listbox"
        aria-label="可用命令"
        className="ui-overlay-shadow ui-enter-pop ui-drop-enter overflow-hidden rounded-xl border border-line bg-panel p-1"
      >
        <ul role="presentation">
          {items.map((item, index) => {
            const active = index === Math.min(activeIndex, items.length - 1);
            return (
              <li
                key={item.command}
                role="option"
                aria-selected={active}
                className={`relative flex min-h-10 cursor-pointer items-center gap-2 rounded-lg px-2.5 py-1.5 ${
                  active
                    ? "bg-subtle-3 text-ink before:absolute before:bottom-1.5 before:left-0 before:top-1.5 before:w-0.5 before:rounded-full before:bg-heming-accent"
                    : "text-ink hover:bg-subtle-2"
                }`}
                // onMouseDown 而不是 onClick：click 之前输入框会先失焦，某些浏览器会先提交表单。
                onMouseDown={(event) => {
                  event.preventDefault();
                  onPick(item.command);
                }}
              >
                <code className="shrink-0 font-mono text-ui-sm font-medium text-ink">{item.command}</code>
                <span className="min-w-0 flex-1 truncate text-ui-sm text-ink">{item.title}</span>
                <span className="hidden shrink-0 text-ui-sm text-muted sm:inline">{item.hint}</span>
              </li>
            );
          })}
        </ul>
        <div className="mt-1 flex items-center gap-1 border-t border-line-soft px-2 pb-0.5 pt-1.5 text-ui-sm text-muted">
          <Kbd>↑</Kbd>
          <Kbd>↓</Kbd>
          <span className="ml-0.5">选择</span>
          <Kbd className="ml-1.5">Enter</Kbd>
          <span className="ml-0.5">发送</span>
          <Kbd className="ml-1.5">Esc</Kbd>
          <span className="ml-0.5">关闭</span>
        </div>
      </div>
    </div>
  );
}
