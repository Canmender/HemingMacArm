import type { ReactNode } from "react";

/**
 * 输入区上方通知条的单一骨架（UPG-CHAT-DESIGN-017 / UPG-CHAT-BUTTON-013）。
 *
 * 这一摞条子（当前目标、计划已就绪、后台作业已结束、续跑、轮次上限、本会话改动、
 * 子代理进度、本轮可撤回、后台作业清单）原先各写各的壳：外边距 `mx-3` / `mx-4`
 * 混用，圆角 `rounded-md` / `rounded-lg` 混用，描边 `border-line` /
 * `border-subtle-3` 混用，正文字号 `text-ui-sm` / `text-ui-md` 混用，底色从
 * `--subtle` 到 `--subtle-2` 随手挑。结果同一列里八条横幅像四个人做的。
 *
 * 现在只剩这一个壳：1.5rem 侧边距（`--chat-gutter`，窄屏收 0.75rem）、
 * `rounded-lg`、hairline 描边、13px 正文、一个 6px 语义点（或调用方给的语义图标）、
 * 右侧动作区。语调只表达「这条有多急」，不表达品牌色——朱砂留给真正的主推进按钮。
 */
export type ComposerBannerTone = "neutral" | "accent" | "info" | "warn" | "danger";

const TONE_BOX: Record<ComposerBannerTone, string> = {
  neutral: "border-line-soft bg-subtle-2",
  accent: "border-line-soft bg-subtle-2",
  info: "border-info-line bg-info-soft",
  warn: "border-warn-line bg-warn-soft",
  danger: "border-danger-line bg-danger-soft",
};

const TONE_DOT: Record<ComposerBannerTone, string> = {
  neutral: "bg-muted",
  accent: "bg-accent",
  info: "bg-info",
  warn: "bg-warn",
  danger: "bg-danger",
};

export interface ComposerBannerProps {
  /** 语义语调：neutral 常驻提醒 / accent 等你决定 / info 进展 / warn 没跑完 / danger 失败。 */
  tone?: ComposerBannerTone;
  /** 语义图标：给了就替代 6px 语义点（两者同时出现是双重信号，反而更吵）。 */
  icon?: ReactNode;
  /** 右侧动作区：主推进按钮在前，收起类在后（用 `variant="text"`）。 */
  actions?: ReactNode;
  /** 正文。包在 flex-1 的横向容器里，可直接放「标签 + 截断文本」或整块清单。 */
  children: ReactNode;
  testId?: string;
  ariaLabel?: string;
  className?: string;
}

export function ComposerBanner({
  tone = "neutral",
  icon,
  actions,
  children,
  testId,
  ariaLabel,
  className = "",
}: ComposerBannerProps) {
  return (
    <div
      role="status"
      aria-live="polite"
      data-testid={testId}
      aria-label={ariaLabel}
      className={`mx-chat-gutter mb-1.5 flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-lg border px-3 py-2 text-ui-sm text-ink ${TONE_BOX[tone]}${className ? ` ${className}` : ""}`}
    >
      <span aria-hidden="true" className="inline-flex shrink-0 items-center">
        {icon ?? <span className={`block h-1.5 w-1.5 rounded-full ${TONE_DOT[tone]}`} />}
      </span>
      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-3 gap-y-1">{children}</div>
      {actions ? <div className="flex shrink-0 items-center gap-1">{actions}</div> : null}
    </div>
  );
}
