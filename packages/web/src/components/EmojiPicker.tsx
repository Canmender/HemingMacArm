import type { SVGProps } from "react";

/**
 * 表情选择器（输入栏上方浮层，点选插入草稿）：
 * emoji 只作为消息内容出现于此（界面 chrome 一律细线 SVG，见全局 UI 偏好）。
 */
const EMOJIS = [
  "😀", "😄", "😁", "😂", "🤣", "😊", "😍", "😘",
  "😎", "🤔", "😅", "😭", "👍", "👏", "🎉", "🔥",
  "💯", "🙏", "✅", "❌",
];

export function EmojiPicker({ onPick }: { onPick: (emoji: string) => void }) {
  return (
    <div className="ui-enter-pop ui-pop-enter absolute bottom-full left-12 z-40 mb-1 grid w-[220px] grid-cols-8 gap-1 ui-float rounded-xl p-2">
      {EMOJIS.map((e) => (
        <button
          key={e}
          type="button"
          aria-label={e}
          className="rounded-sm p-1 text-ui-base leading-none hover:bg-subtle-3"
          onClick={() => onPick(e)}
        >
          {e}
        </button>
      ))}
    </div>
  );
}
