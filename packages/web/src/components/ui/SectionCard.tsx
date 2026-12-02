import type { ReactNode } from "react";

/**
 * 通用分区卡片（③-1：把模型页先跑出来的分区骨架提升为公共基元）。
 *
 * UPG-MODEL-DESIGN-001：`components/model/SectionCard.tsx` 曾是本文件的逐字复制品，
 * 两份同 DOM 同 props 的「分区卡」违反单一来源——模型版已删除，BackupPanel / CloudSyncCard
 * 改为直接用这里。
 *
 * 卡片地面统一 `.ui-section-card`：`.ui-card` 的 9% 墨发丝描边与暗色顶部内高光，
 * 但内边距按编辑部分区（手机 20px / 桌面 24px）放大一档、圆角走 `--r-lg`，
 * 与 `.ui-card`（12px 圆角、16px 内边距）拉开「页级分区 > 卡片」的层级。
 *
 * 与 `EmptyState` 的分工：这里是**有内容**的分区壳；空态/失败态用 `AsyncBoundary`。
 * 标题不写成 <hN>：调用方页面已有 h1/h2 层级，强塞标题级别会造成跳过层级；
 * 需要语义标题时由调用方在 `title` 里传 <h2> 之类的节点（本组件只负责排版）。
 */
export interface SectionCardProps {
  /** 分区图标（建议 16px，取自 icons.tsx）。 */
  icon?: ReactNode;
  title: ReactNode;
  description?: ReactNode;
  /** 标题右侧的动作（按钮/开关）。 */
  action?: ReactNode;
  children: ReactNode;
  /** 额外容器类（可加 margin / grid 跨度）。 */
  className?: string;
}

export function SectionCard({
  icon,
  title,
  description,
  action,
  children,
  className = "",
}: SectionCardProps) {
  return (
    <section className={`ui-section-card${className ? ` ${className}` : ""}`}>
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            {icon ? <span className="shrink-0 text-muted">{icon}</span> : null}
            <div className="text-ui-body font-medium text-ink">{title}</div>
          </div>
          {/* UPG-MODEL-DESIGN-008：说明文字按 62ch 量尺折行，1280px 页面里不再拉成一整行。 */}
          {description ? <p className="mt-1 ui-measure text-ui-sm text-muted">{description}</p> : null}
        </div>
        {action ? <div className="shrink-0">{action}</div> : null}
      </div>
      <div className="mt-4">{children}</div>
    </section>
  );
}
