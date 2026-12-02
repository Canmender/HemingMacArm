import {
  useEffect,
  useRef,
  type ReactNode,
  type RefObject,
} from "react";

/**
 * 菜单弹层基元（UPG-CHAT-SELECT-001/002 收口）。
 *
 * 背景：聊天页的「更多操作」「安全范围」「语音输入方式」三处都是手写浮层——
 * 各自挂一个 `fixed inset-0` 的隐形 <button> 当遮罩来关菜单。代价是：
 *   · 遮罩会吃掉同层其他控件的点击（点发送键先被遮罩吞掉一次）；
 *   · 遮罩在 Tab 序列里是一个没有名字意义的按钮，读屏会念出「关闭更多操作」这种噪声；
 *   · 没有 Escape 关窗、没有方向键走位，键盘用户进不去菜单项。
 *
 * 这里把三件事收进一个基元：
 *   1. 点击外部关闭——用 pointerdown 且放行「触发器自己」，让触发器继续负责 toggle；
 *   2. Escape 关闭并把焦点还给触发器；
 *   3. ArrowUp / ArrowDown / Home / End 在菜单项之间走位（跳过 disabled）。
 *
 * 面板本身只管表面（`--panel` 底、`1px --line-soft`、12px 圆角、投影、200ms 入场），
 * 定位仍由父级 `relative` 容器决定——菜单贴着触发器长，而不是全屏遮罩里居中。
 */
export interface MenuPopoverProps {
  /** 菜单名（`aria-label`）：读屏念出来的一句「这是什么菜单」。 */
  label: string;
  /** 关闭回调（外部点击、Escape、Tab 离开都会调用）。 */
  onClose: () => void;
  /** 关闭后把焦点还给谁——通常就是触发器。 */
  returnFocusTo?: RefObject<HTMLElement | null>;
  /** 贴左还是贴右展开。 */
  align?: "start" | "end";
  /** 向上（默认，适合输入区）还是向下展开（适合列表行）。 */
  placement?: "up" | "down";
  /** 额外定位/宽度类（父级容器需 `relative`）。 */
  className?: string;
  /** 测试锚点。 */
  testId?: string;
  children: ReactNode;
}

/** 面板里可走位的项：普通菜单项与单选菜单项都算。 */
const ITEM_SELECTOR = '[role="menuitem"]:not([disabled]), [role="menuitemradio"]:not([disabled])';

export function MenuPopover({
  label,
  onClose,
  returnFocusTo,
  align = "start",
  placement = "up",
  className = "",
  testId,
  children,
}: MenuPopoverProps) {
  const panelRef = useRef<HTMLDivElement>(null);

  const items = () =>
    Array.from(panelRef.current?.querySelectorAll<HTMLElement>(ITEM_SELECTOR) ?? []);

  /* 点击外部关闭。用 pointerdown 而不是 click：后者要等 mouseup，
     拖选文字后松手落在外面也会误关。触发器自己的点击放行——它要负责 toggle。 */
  useEffect(() => {
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (panelRef.current?.contains(target)) return;
      const trigger = returnFocusTo?.current;
      if (trigger && trigger.contains(target)) return;
      onClose();
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, [onClose, returnFocusTo]);

  /* Escape 关闭 + 方向键走位。挂在 document 上而不是面板上：
     焦点可能在触发器（还没进菜单）或某个菜单项上。 */
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
        returnFocusTo?.current?.focus();
        return;
      }
      if (event.key === "Tab") {
        // Tab 表示「我想离开这个菜单」，收起但不吞掉 Tab 的默认跳转。
        onClose();
        return;
      }
      const list = items();
      if (list.length === 0) return;
      const activeIndex = list.indexOf(document.activeElement as HTMLElement);
      switch (event.key) {
        case "ArrowDown":
          event.preventDefault();
          list[(activeIndex + 1 + list.length) % list.length]?.focus();
          return;
        case "ArrowUp":
          event.preventDefault();
          list[(activeIndex - 1 + list.length) % list.length]?.focus();
          return;
        case "Home":
          event.preventDefault();
          list[0]?.focus();
          return;
        case "End":
          event.preventDefault();
          list[list.length - 1]?.focus();
          return;
        default:
          return;
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [onClose, returnFocusTo]);

  /* 打开时把焦点放到第一项：键盘用户按 Enter 打开后可以直接用方向键选，
     不需要再 Tab 一次才能进菜单。 */
  useEffect(() => {
    items()[0]?.focus();
  }, []);

  return (
    <div
      ref={panelRef}
      role="menu"
      aria-label={label}
      aria-orientation="vertical"
      data-testid={testId}
      data-placement={placement}
      data-align={align}
      className={`ui-popover-surface ui-menu-pop absolute z-40 rounded-xl border border-line-soft bg-panel p-1 ui-overlay-shadow ${
        placement === "down" ? "top-full mt-1" : "bottom-full mb-1"
      } ${align === "end" ? "right-0" : "left-0"} ${className}`.trim()}
    >
      {children}
    </div>
  );
}

/** 菜单项基元：36–40px 行高、13px 字号、图标 + 文案的固定几何。 */
export function MenuItem({
  onClick,
  icon,
  disabled = false,
  danger = false,
  checked,
  testId,
  label,
  title,
  children,
}: {
  onClick: () => void;
  icon?: ReactNode;
  disabled?: boolean;
  danger?: boolean;
  /** 传入布尔值即为单选菜单项（`role="menuitemradio"`）。 */
  checked?: boolean;
  testId?: string;
  /** 读屏名：同一份菜单在多行里出现时，用它区分「哪一件活」。 */
  label?: string;
  /** 悬停提示（禁用态说明为什么不能点）。 */
  title?: string;
  children: ReactNode;
}) {
  const radio = typeof checked === "boolean";
  return (
    <button
      type="button"
      role={radio ? "menuitemradio" : "menuitem"}
      aria-label={label}
      title={title}
      aria-checked={radio ? checked : undefined}
      disabled={disabled}
      data-testid={testId}
      onClick={onClick}
      className={`flex min-h-9 w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-ui-sm transition-colors duration-fast motion-reduce:transition-none ${
        danger ? "text-danger hover:bg-danger-soft" : "text-ink hover:bg-subtle-2"
      } disabled:cursor-not-allowed disabled:text-muted disabled:hover:bg-transparent`}
    >
      {icon ? (
        <span aria-hidden="true" className="flex w-4 shrink-0 justify-center text-muted">
          {icon}
        </span>
      ) : null}
      <span className="min-w-0 flex-1">{children}</span>
      {radio && checked ? (
        <span aria-hidden="true" className="shrink-0 text-accent">
          <svg viewBox="0 0 16 16" width={14} height={14} fill="none" aria-hidden="true">
            <path
              d="M3.5 8.5l3 3 6-7"
              stroke="currentColor"
              strokeWidth={1.6}
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        </span>
      ) : null}
    </button>
  );
}
