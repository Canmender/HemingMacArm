/**
 * 四个模态浮窗共用的纸卡外壳：标题、副标题、右上角关闭、Esc、点遮罩、焦点陷阱。
 *
 * 键盘与焦点契约不在本文件重写，统一交给 `components/useModalA11y.ts`：
 * 本仓十几个弹窗都用它，Esc 只关最内层、Tab 在卡内循环、关闭后焦点归还触发元素。
 * 遮罩根必须带 `fixed` 类名——那正是该 hook 用来认定「哪一层是遮罩」的标记。
 */
import { useId, useRef, type ReactNode } from "react";

import { useModalA11y } from "../../useModalA11y.js";

/** 纸卡宽度档：默认 760，窄卡 640，宽卡 880（都在 640–880 之间）。 */
export type ModalSize = "narrow" | "default" | "wide";

export interface ModalFrameProps {
  /** 标题上方的一行小字，例如「来源」或「团队」。 */
  eyebrow?: string;
  title: string;
  /** 标题下的一句话说明：说清这个浮窗能做什么。 */
  subtitle?: string;
  size?: ModalSize;
  onClose: () => void;
  children: ReactNode;
}

export function ModalFrame({ eyebrow, title, subtitle, size = "default", onClose, children }: ModalFrameProps) {
  const panelRef = useRef<HTMLDivElement | null>(null);
  const titleId = useId();
  useModalA11y(panelRef, onClose);

  return (
    <div
      className="vm-overlay fixed"
      data-testid="vm-overlay"
      onMouseDown={(event) => {
        // 只在遮罩本身按下时关：卡内按住拖到外面松手不该误关。
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        ref={panelRef}
        className={`vm-modal vm-modal--${size}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
      >
        <header className="vm-modal__head">
          <div className="vm-modal__heading">
            {eyebrow ? <div className="vm-modal__eyebrow">{eyebrow}</div> : null}
            <h2 id={titleId} className="vm-modal__title">
              {title}
            </h2>
            {subtitle ? <p className="vm-modal__subtitle">{subtitle}</p> : null}
          </div>
          <button type="button" className="vm-modal__close" onClick={onClose} aria-label={`关闭${title}`}>
            <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" focusable="false">
              <path
                d="M6 6l12 12M18 6L6 18"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.6"
                strokeLinecap="round"
              />
            </svg>
          </button>
        </header>
        <div className="vm-modal__body">{children}</div>
      </div>
    </div>
  );
}
