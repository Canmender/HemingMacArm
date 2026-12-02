import { forwardRef, type ButtonHTMLAttributes, type ReactNode } from "react";
import { withFocusRing } from "../../lib/a11y/focus.js";
import { CheckIcon } from "../icons.js";

/**
 * 按钮基元（d.138 · 阶段 2 的第一块）。
 *
 * 现状是反过来的：`.ui-btn-*` 这套类早就收口了，但调用方仍各自拼字符串
 * （`className="ui-btn ui-btn-md ui-btn-primary"` 在仓里出现上百次），于是
 *   · 有人忘写 `ui-btn-md`，按钮变成 0 高度；
 *   · 有人给 danger 按钮补 `text-danger`，和 `.ui-btn-danger` 的
 *     白字打架；
 *   · 尺寸/变体的组合没有类型约束，写错也编译得过。
 * 这一层只做三件事：把「变体 + 尺寸」变成 props、把 busy 统一成 disabled +
 * `aria-busy`、把前置图标统一成 `aria-hidden` 的装饰。
 *
 * 样式仍全部落在 `.ui-btn-*` 上——不引入第二套按钮样式，迁移一个地方就少一处
 * 手拼字符串。
 *
 * UPG-MODEL-MOTION-006：busy / done 时标签留在文档流里（opacity:0）撑住宽度，
 * 居中的 12px `.ui-spin`（busy）或绿色对勾（done）覆盖其上，杜绝「保存」→
 * 「保存中…」的横向抖动。覆盖层 aria-hidden、无文本，不改变按钮可访问名。
 */
/**
 * UPG-CHAT-BUTTON-013：新增 `text` 变体。
 *
 * 状态条里的「收起 / 继续讨论 / 清除 / 保留」是**放弃推进**的动作，此前和「继续」
 * 一样用 ghost（描边 + 底色），同一条横幅里两个等重按钮，用户得先读文案才能判断
 * 哪个是主路径。text 变体只留文字，hover 才压一层墨色，把视觉重量让给 primary。
 * 尺寸仍走 `ui-btn-sm`，所以 32px 命中区与其余小按钮一致。
 */
export type ButtonVariant = "primary" | "ghost" | "danger" | "text";
export type ButtonSize = "sm" | "md";

export interface ButtonProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, "className"> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  /** 进行中：禁用 + `aria-busy`，标签淡出、居中 spinner 接管（宽度不变）。 */
  busy?: boolean;
  /** 完成：绿色对勾确认态（由调用方计时，通常 1.2s 后回落）。 */
  done?: boolean;
  /** 前置图标（16px 以内最好）；容器自动 `aria-hidden`。 */
  leadingIcon?: ReactNode;
  /** 追加的布局类（宽、间距、`ml-auto` 等）；不要用它改颜色或字号。 */
  className?: string;
}

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  {
    variant = "primary",
    size = "md",
    busy = false,
    done = false,
    leadingIcon,
    className = "",
    children,
    disabled,
    type = "button",
    ...rest
  },
  ref,
) {
  // 焦点环与 reduced-motion：.ui-btn 只声明了 transition-colors，没有焦点环；
  // 全站按钮都经过这里，补一次比每个调用点各写一遍可靠得多。
  const stateClass = busy ? "is-wait" : done ? "is-done" : "";
  const classes = withFocusRing(
    `ui-btn ui-btn-${size} ui-btn-${variant}${stateClass ? ` ${stateClass}` : ""} motion-reduce:transition-none${className ? ` ${className}` : ""}`,
  );
  return (
    <button
      ref={ref}
      type={type}
      disabled={disabled || busy}
      aria-busy={busy || undefined}
      className={classes}
      {...rest}
    >
      <span className="ui-btn-label inline-flex items-center gap-1.5">
        {leadingIcon ? (
          <span aria-hidden="true" className="inline-flex shrink-0 items-center">
            {leadingIcon}
          </span>
        ) : null}
        {children}
      </span>
      {busy || done ? (
        <span aria-hidden="true" className="ui-btn-state">
          {done ? <CheckIcon width={16} height={16} /> : <span className="ui-spin" />}
        </span>
      ) : null}
    </button>
  );
});
