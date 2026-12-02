import type { ReactNode } from "react";
import { PAGE_TABLIST, pageTabClass } from "../../lib/ui/tabStyles.js";
import { TabIndicator, useTabIndicator } from "../ui/TabIndicator.js";

/**
 * 会话页「编排条」（T32）：两行顶栏。
 *
 * 第一行是「这一轮在什么状态下编排」：会话标题 + 两个 chip（工具调用 / 后台任务）；
 * 第二行是主区切换（对话 / 轨迹 / 上下文）。
 *
 * 派发（agent_task / agent_team / 后台子代理）就发生在对话里，不需要跳到独立页面：
 * d.409 移除了原先那个挂名「多智能体协作」的接入页——它实际是 magpie 检测本机
 * Claude Code/Codex 的接入式辩论页，跟 DSH/Codex 式的子智能体派发不是一回事。
 *
 * 为什么 chip 只用真实数据：参考实现里的「N 个子智能体」我们没有对应实体，
 * 编一个数字出来只会让审计和用户都对不上账。工具调用取本轮进度里的真实计数、
 * 后台任务取任务库里本会话仍在跑的条数，为 0 就老实显示 0。
 *
 * 为什么把页签视觉收去 `lib/ui/tabStyles.js`：一级页签全站统一为下划线式
 * （设置页/插件页/记忆页/团队页都是 PAGE_TABLIST + pageTabClass），会话页再抄一套
 * 药丸样式会让同一个「页面内一级切换」出现两种视觉语言。
 */
export type ChatView = "chat" | "trail" | "context";

/** 页签顺序即使用频率：对话是默认，轨迹看过程，上下文看预算。 */
const VIEW_TABS: ReadonlyArray<{ id: ChatView; label: string }> = [
  { id: "chat", label: "对话" },
  { id: "trail", label: "轨迹" },
  { id: "context", label: "上下文" },
];

/** chip 共用外观（UPG-CHAT-BADGE-008）：22px/6px/13px·500 的纯展示胶囊 + tabular-nums。 */
const CHIP_CLASS = "ui-chip";

export interface OrchestrationBarProps {
  /** 会话标题（调用方用 conversationTitle 算好，组件不认识 store）。 */
  title: string;
  /** 本轮工具调用数（真实：progress.counts.total）。 */
  toolsCount: number;
  /** 本会话仍在跑的后台任务数（真实：任务库按 conversationId 过滤）。 */
  tasksCount: number;
  view: ChatView;
  onViewChange: (view: ChatView) => void;
  /** 右侧动作槽：会话进度、会话内搜索等既有按钮原样搬进来。 */
  right?: ReactNode;
  /**
   * 标题左侧槽位（T32）：返回按钮不属于「编排事实」，但它必须和标题同一行，
   * 所以做成可选槽位——单独再包一行会把「返回 → 标题」的阅读顺序拆散。
   */
  leading?: ReactNode;
}

export function OrchestrationBar({
  title,
  toolsCount,
  tasksCount,
  view,
  onViewChange,
  right,
  leading,
}: OrchestrationBarProps) {
  // UPG-CHAT-MOTION-012：页签切换走 FLIP 下划线滑块，而不是原地换位。
  const { listRef, style: indicatorStyle } = useTabIndicator(view);
  return (
    <div
      data-testid="chat-orchestration"
      className="shrink-0 border-b border-line-soft px-chat-gutter"
    >
      {/* 第一行：标题 + 编排事实。flex-wrap：窄屏（320px）下 chips 换行而不是把标题挤没。 */}
      <div className="flex min-h-11 flex-wrap items-center gap-2 py-1.5">
        {leading}
        <h2 className="ui-section-title min-w-0 truncate">{title}</h2>
        {/* d.02 §3.1：常态不显示「0 个工具调用 / 0 个后台任务」。计数为 0 时整块
            chips 容器都不渲染，标题右侧留白；有真实工作时才露出，避免一眼扫到全是 0。
            仍保留 data-chip 契约供测试与审计核对真实计数。 */}
        {toolsCount > 0 || tasksCount > 0 ? (
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            {toolsCount > 0 ? (
              <span data-chip="tools" className={CHIP_CLASS}>
                {toolsCount} 个工具调用
              </span>
            ) : null}
            {tasksCount > 0 ? (
              <span data-chip="tasks" className={`${CHIP_CLASS} ui-chip--accent ui-chip--live`}>
                {tasksCount} 个后台任务
              </span>
            ) : null}
          </div>
        ) : null}
        {right ? <div className="ml-auto flex items-center gap-2">{right}</div> : null}
      </div>
      {/* 第二行：主区页签。下划线压住分隔线（pageTabClass 自带 -mb-px）。 */}
      <div ref={listRef} role="tablist" aria-label="会话视图" className={`${PAGE_TABLIST} relative`}>
        <TabIndicator style={indicatorStyle} />
        {VIEW_TABS.map((tab) => {
          const active = tab.id === view;
          return (
            <button
              key={tab.id}
              type="button"
              role="tab"
              id={`chat-view-tab-${tab.id}`}
              data-view={tab.id}
              aria-selected={active}
              aria-controls={`chat-view-panel-${tab.id}`}
              onClick={() => onViewChange(tab.id)}
              className={pageTabClass(active)}
            >
              {tab.label}
            </button>
          );
        })}
      </div>
    </div>
  );
}
