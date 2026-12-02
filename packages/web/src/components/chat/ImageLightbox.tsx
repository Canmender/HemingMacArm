import { type JSX, type ReactNode, useRef } from "react";
import { useModalA11y } from "../useModalA11y.js";
import { IconButton } from "../ui/IconButton.js";
import { XIcon } from "../icons.js";

/**
 * 图片灯箱（UPG-CHAT-DESIGN-009）。
 *
 * ## 为什么抽出来
 *
 * 在这之前仓里有**两套一模一样的实现**：`ChatPrimitives.AttachmentPreview`（附件缩略图）
 * 和 `MarkdownMessage.MarkdownImage`（正文插图）。两套都是 `fixed inset-0 bg-black/75`：
 *
 * - `bg-black/75` 绕过了 `--scrim` 令牌，暗色主题下比其他浮层更黑、更像「外来控件」；
 * - 遮罩上**没有任何关闭按钮**，只能点空白处或按 Esc——触屏与只读屏用户基本只能猜；
 * - 除了图本身什么信息都没有：不知道文件名叫什么、多大。
 *
 * 现在收口成一处：`--scrim` 语义遮罩 + 右上角 44×44 关闭键（真按钮、有读屏名、命中区达标）
 * + 底部文件名/尺寸脚注。焦点循环与背景屏蔽仍复用全仓统一的 `useModalA11y`。
 */
export function ImageLightbox({
  src,
  alt,
  /** 打开按钮的读屏名口径（两个调用点历史上不同，保持各自既有文案以免破坏读屏习惯）。 */
  dialogLabel,
  /** 底部脚注：文件名 / 体积。 */
  caption,
  /** 大图元素的 `data-testid`（两处调用点各自沿用旧 id，测试与排障口径不变）。 */
  imageTestId,
  onClose,
}: {
  src: string;
  alt: string;
  dialogLabel: string;
  caption?: ReactNode;
  imageTestId: string;
  onClose: () => void;
}): JSX.Element {
  const panelRef = useRef<HTMLDivElement | null>(null);
  useModalA11y(panelRef, onClose, { active: true, autoFocus: false });
  return (
    <div
      className="ui-lightbox-scrim ui-enter-pop ui-lightbox-enter fixed inset-0 z-[60] flex items-center justify-center p-6"
      onClick={onClose}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-label={dialogLabel}
        className="relative flex max-h-full max-w-full flex-col items-center gap-2"
        onClick={(e) => e.stopPropagation()}
      >
        <IconButton
          label="关闭大图"
          icon={<XIcon width={18} height={18} />}
          onClick={(e) => {
            e.stopPropagation();
            onClose();
          }}
          className="absolute -right-1 -top-1 h-11 w-11 rounded-full bg-black/35 text-white/90 hover:bg-black/55 hover:text-white"
        />
        <img
          src={src}
          alt={alt}
          className="max-h-[80vh] max-w-[88vw] rounded-lg object-contain shadow-[var(--shadow-overlay)]"
          data-testid={imageTestId}
        />
        {caption ? (
          <p className="max-w-[88vw] truncate text-center text-ui-sm text-white/75">{caption}</p>
        ) : null}
      </div>
    </div>
  );
}
