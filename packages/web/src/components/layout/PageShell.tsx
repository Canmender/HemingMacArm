/**
 * PageShell：页面级布局与排版基元（d.62 布局/排版统一轮）。
 *
 * 为什么要有它：改造前 16 个页面各自写「页头 + 内边距 + 滚动容器」——
 *   · 内边距 24px / 32px 混用；
 *   · 标题 15px/16px/17px 各种粗细；
 *   · 内容宽度有的通栏、有的 520px、有的 900px，宽屏上左右跳；
 *   · 滚动容器有的在页面根、有的在内部，导致「整页滚」与「列表滚」混在一起。
 *
 * 本组件只做三件事，不接管任何业务逻辑：
 *   1. `h-full` 的纵向布局 + 固定页头 + 可滚内容区；
 *   2. 页头统一用 `.ui-page-title` / `.ui-page-sub`，右侧 `actions` 槽；
 *   3. 内容宽度按语义档位收口（full / wide 1200 / readable 960 / form 760 / prose 680 / narrow 720）。
 *
 * 用法：
 *   <PageShell title="插件区" subtitle="…" actions={<button …/>} width="wide">
 *     …内容…
 *   </PageShell>
 *
 * 页面有自己的双栏/三栏结构时用 `scroll={false}`，把滚动交给内部容器，
 * 但仍保留统一页头（例如智能体页、团队页）。
 */
import type { ReactNode } from "react";

export type PageWidth = "full" | "wideFull" | "wide" | "readable" | "form" | "prose" | "narrow";

/** 宽度档：只用这几档，页面内不要再写 max-w-[…]。
 *  d.140 新增 form(760) / prose(680)：设置页、文档型说明、单列表单此前各自写 760/720/680/440 四套。 */
export const WIDTH_CLASS: Record<PageWidth, string> = {
  full: "",
  /** UPG-MODEL-DESIGN-008：双栏工作台（模型页这类「左列表 + 右详情」）的上限。
   *  1200px 时两栏各 580px 上下、正文行宽偏短；通栏又会把说明文字拉成一行 2000px。
   *  1280px 是「62ch 正文 + 两个 600px 面板」的最小合理上限。 */
  wideFull: "max-w-[1280px]",
  wide: "max-w-[1200px]",
  readable: "max-w-[960px]",
  form: "max-w-[760px]",
  prose: "max-w-[680px]",
  narrow: "max-w-[720px]",
};

/** 宽度档类的只读别名（d.141）：页面内的附属面板（重连/恢复登录等）此前各自写
 *  max-w-[380px] / max-w-[420px] 这类魔法数，与页面内容宽度不同源。
 *  需要「和内容列同宽」的面板从这里取值，别再新写 max-w-[…]。 */
export const PAGE_WIDTH_CLASS = WIDTH_CLASS;

export interface PageShellProps {
  /** 页面标题（必填；字符串或节点，便于带徽标/时间） */
  title: ReactNode;
  /** 标题下方一句话说明 */
  subtitle?: ReactNode;
  /** 页头右侧操作区（按钮、徽标等） */
  actions?: ReactNode;
  /** 内容宽度档位，默认 wide（1200） */
  width?: PageWidth;
  /** 是否由 PageShell 提供滚动容器（默认 true）；双栏/三栏页面传 false */
  scroll?: boolean;
  /** 额外容器类（例如 `bg-surface`） */
  className?: string;
  /** 内容区额外类（例如 `flex flex-col gap-4`） */
  bodyClassName?: string;
  /**
   * 页面级一级页签（传 `<PageTabs …/>`）：紧贴页头下方的一整行，通栏、与页头同左右内边距，
   * 选中项的 2px 下划线（-mb-px）压住本行底边。
   *
   * 为什么单独给一个槽而不是让页面自己塞 headerExtra：插件 / 团队 / 模型三个页面的
   * 页签此前各自摆放（页头下 / 右栏 main 里 / 统计卡之后），同一层级切换在三页上
   * 落在三个位置、三种缩进。位置由 PageShell 统一给，页面只提供页签内容。
   */
  tabs?: ReactNode;
  /** 页头与内容之间插入的附加行（筛选条、状态条等），不滚动 */
  headerExtra?: ReactNode;
  /** 内容区顶部是否留内边距（默认 true；自带 padding 的段落可关）。仅 scroll=true 时生效：
   *  scroll=false 的页面自己管内边距（页签栏与内容列共用同一层 px-6），这里再加会双计。 */
  padded?: boolean;
  children: ReactNode;
}

export function PageShell({
  title,
  subtitle,
  actions,
  width = "wide",
  scroll = true,
  className = "",
  bodyClassName = "",
  tabs,
  headerExtra,
  padded = true,
  children,
}: PageShellProps) {
  return (
    <div className={`flex h-full min-h-0 min-w-0 flex-col ${className}`}>
      {/* 窄窗（<1200）收窄内边距：1280/1024 两档下页头与内容都不贴边也不浪费横向空间。
          断点用 arbitrary variant（max-[1199px]:），不新增 Tailwind breakpoint、不动既有 md:/lg:。
          d.68：页头纵向统一（16），横向 24/窄窗 16，与内容区左右内边距同列。
          d.140：py-4 → py-3、items-start → items-center——桌面工具一屏要装内容，
          标题+副标题+actions 居中对齐比「顶对齐 + 上下各 16」省 8–10px，且 actions 不再吊在顶部。 */}
      <header className="flex shrink-0 flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b border-line-soft px-6 py-3 max-[1199px]:px-4">
        <div className="min-w-0">
          <h1 className="ui-page-title">{title}</h1>
          {subtitle ? <p className="ui-page-sub">{subtitle}</p> : null}
        </div>
        {/* actions 允许换行：窄窗下多个按钮 + 徽标不撑破页头（宽窗视觉不变）。 */}
        {actions ? (
          <div className="flex min-w-0 flex-wrap items-center justify-end gap-2">{actions}</div>
        ) : null}
      </header>
      {/* 页签栏：与页头同一左右内边距（24 / 窄窗 16），通栏、不滚动。
          页签自己的 -mb-px 下划线就压在这条 border-b 上——统一在这里给，页面不再各写一套定位。 */}
      {tabs ? (
        <div className="shrink-0 border-b border-line-soft px-6 max-[1199px]:px-4">{tabs}</div>
      ) : null}
      {headerExtra ? <div className="shrink-0 border-b border-line-soft">{headerExtra}</div> : null}
      {/* 2026-11-14 审计 B2：纵向滚 + 横向滚此前同开（overflow-y-auto overflow-x-auto）。
          后果：任何一页稍微宽一点就出现**两条**滚动条，鼠标滚轮在底部横条上失效、
          触控板横向手势会诡异地左右晃动整个页面。
          改成「纵向可滚、横向由内容自己裁」：这里 `overflow-x-hidden`，
          真正需要横滚的表格/代码块由各自容器 `overflow-x-auto` 承担（那些地方才有语义）。 */}
      {scroll ? (
        <div
          className={`min-h-0 min-w-0 flex-1 overflow-y-auto overflow-x-hidden ${padded ? "px-6 py-6 max-[1199px]:px-4" : ""}`}
        >
          <div className={`mx-auto w-full ${WIDTH_CLASS[width]} ${bodyClassName}`}>{children}</div>
        </div>
      ) : (
        /* scroll=false（双栏/三栏页自己管滚动）此前**没有套宽度档**：传 width 也不生效，
           于是记忆页通栏 1330px、设置页 ~720 左对齐、团队页分栏，同站三种宽度策略。
           这里补上同一层宽度容器，并把横向溢出交给内层（见评审报告 P0-1 / P1）。 */
        <div className={`flex min-h-0 min-w-0 flex-1 flex-col ${bodyClassName}`}>
          <div className={`mx-auto flex h-full min-h-0 w-full ${WIDTH_CLASS[width]} flex-col`}>
            {children}
          </div>
        </div>
      )}
    </div>
  );
}
