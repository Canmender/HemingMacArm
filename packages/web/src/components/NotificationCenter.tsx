import { useEffect, useRef, useState } from "react";
import {
  unreadCount,
  useNotificationStore,
  type AppNotification,
} from "../store/notifications.js";
import { useUiStore } from "../store/ui.js";
import { ConfirmDialog } from "./ConfirmDialog.js";
import { useModalA11y } from "./useModalA11y.js";
import { XIcon } from "./icons.js";
import { Button } from "../components/ui/Button.js";

/**
 * 通知中心入口：铃铛 + 右侧浮层。
 *
 * 放在导航轨底部而不是标题栏：桌面端标题栏只有拖拽带（无系统按钮），
 * 浏览器端干脆不渲染——铃铛得在这两种形态下都在同一个位置。
 */

/** 相对时间（列表里比绝对时间好扫）：刚 / N 分钟前 / N 小时前 / 日期。 */
export function formatRelativeTime(at: number, now: number): string {
  const diff = Math.max(0, now - at);
  if (diff < 60_000) return "刚刚";
  const minutes = Math.floor(diff / 60_000);
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} 小时前`;
  const d = new Date(at);
  if (Number.isNaN(d.getTime())) return "";
  return `${d.getMonth() + 1}月${d.getDate()}日`;
}

const KIND_LABEL: Record<AppNotification["kind"], string> = {
  task: "任务",
  // d.34：等待裁决的工具确认——点开跳回来源智能体会话，弹窗在那儿等着。
  approval: "确认",
  // d.48：常驻幕僚的主动简报——点开去幕僚页看完整证据。
  staff: "幕僚",
  // 自动化任务执行失败——点开去自动化页并选中那条任务（运行记录在那儿）。
  automation: "自动化",
  // d.114：记忆写回知识库失败——记忆条目已保存，只是没落进 vault；点开去记忆页。
  memory: "记忆",
  // 工作流执行失败——点开去工作流页并选中那条工作流（执行记录在那儿）。
  workflow: "工作流",
  // 团队高价值信号——点开进团队页与对应看板任务（文档02 §5.2）。
  team: "团队",
};

/**
 * 类型筛选（d.61 · UX 第二轮 F 轨 / 3.0 去噪）：全部 / 任务 / 待确认 / 团队。
 *
 * 筛选只影响**列表展示**：铃铛未读数与「全部已读」始终按全部通知算——
 * 筛选是「看哪一类」，不是「哪些算未读」。筛选状态只存组件内（不持久化）。
 *
 * 3.0 删掉「幕僚」这一档：团队页已经把幕僚类信号收成「团队」，两个入口只差一个词，
 * 并列摆着反而让用户猜该点哪个。（KIND_LABEL.staff 与 jump() 仍保留，历史通知照常可读。）
 */
type NotificationFilter = "all" | AppNotification["kind"];

const FILTERS: { id: NotificationFilter; label: string }[] = [
  { id: "all", label: "全部" },
  { id: "task", label: "任务" },
  { id: "approval", label: "待确认" },
  { id: "team", label: "团队" },
];

export function NotificationCenter() {
  const items = useNotificationStore((s) => s.items);
  const markRead = useNotificationStore((s) => s.markRead);
  const markAllRead = useNotificationStore((s) => s.markAllRead);
  const remove = useNotificationStore((s) => s.remove);
  const clearAll = useNotificationStore((s) => s.clearAll);
  const openConversation = useUiStore((s) => s.openConversation);
  const focusTask = useUiStore((s) => s.focusTask);

  // 命令面板「打开通知中心」的消费点（d.60）：常驻在导航栏，投了意图就直接开。
  // 消费即清空，intent 变 null 后不会重复打开（幂等）。
  const paletteIntent = useUiStore((s) => s.paletteIntent);
  const consumePaletteIntent = useUiStore((s) => s.consumePaletteIntent);
  useEffect(() => {
    if (paletteIntent?.kind !== "notifications") return;
    setOpen(true);
    consumePaletteIntent();
  }, [paletteIntent, consumePaletteIntent]);

  const [open, setOpen] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);
  const [filter, setFilter] = useState<NotificationFilter>("all");
  const panelRef = useRef<HTMLDivElement>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  // 非模态浮层（aria-modal=false）：不屏蔽背景。屏蔽会把铃铛自己一起 inert 掉，
  // 「点面板外关闭」就失效了——背景可点、Esc 可关才是这个浮层的契约。
  useModalA11y(panelRef, () => setOpen(false), { active: open, blockBackground: false });

  // 点面板外关闭：与导出菜单同一个口径（pointerdown，不用遮罩也能收）
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (!wrapRef.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", onDown);
    return () => document.removeEventListener("pointerdown", onDown);
  }, [open]);

  const unread = unreadCount(items);
  // 列表展示用（未读数仍按全部 items 算，见 FILTERS 注释）
  const visible = filter === "all" ? items : items.filter((item) => item.kind === filter);
  // 时间基准取打开时一次：列表里「3 分钟前」不该每秒重排，重排交给下一次打开。
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (open) setNow(Date.now());
  }, [open]);

  const jump = (item: AppNotification) => {
    markRead(item.id);
    setOpen(false);
    if (item.kind === "memory") {
      // 记忆页已删除（记忆默认全开、后台运行）：历史通知点开落到设置页的记忆卡说明。
      useUiStore.getState().setPage("settings");
      return;
    }
    if (item.kind === "staff") {
      // 旧幕僚入口统一落到自动化插件的「简报」Tab（openStaff 内部处理），不会被路由折回主页
      useUiStore.getState().openStaff();
      return;
    }
    // 放在 staff 之后、task 之前：automation 与 task 都带 id，顺序反了会先命中 task 分支
    // 走进任务区（自动化任务的 id 在任务区里根本不存在）。
    if (item.kind === "workflow" && item.workflowId) {
      useUiStore.getState().focusWorkflow(item.workflowId);
      return;
    }
    if (item.kind === "team" && item.teamId) {
      useUiStore.getState().focusTeamSignal(item.teamId, item.taskId);
      return;
    }
    if (item.kind === "automation" && item.automationId) {
      useUiStore.getState().focusAutomation(item.automationId);
      return;
    }
    if (item.kind === "task" && item.taskId) {
      focusTask(item.taskId, item.conversationId);
      return;
    }
    if (item.conversationId) openConversation(item.conversationId);
  };

  return (
    <div ref={wrapRef} className="group relative">
      <button
        type="button"
        aria-label={`通知中心${unread > 0 ? ` ${unread} 条未读` : ""}`}
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-controls="notification-center-panel"
        onClick={() => {
          setOpen((v) => !v);
          // 打开即视为「已看到有通知」：列表项的未读点保留到逐条点击/全部已读，
          // 但角标不清——清了用户就没法知道哪几条还没细看。
        }}
        className={`flex h-[32px] w-[32px] items-center justify-center rounded-lg transition-colors duration-fast ${
          open ? "bg-ink text-accent-on" : "text-muted hover:bg-subtle-3 hover:text-ink"
        }`}
      >
        <svg
          width={16}
          height={16}
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth={1.5}
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M6 9a6 6 0 1 1 12 0c0 4 1.2 5.4 2 6.2H4c.8-.8 2-2.2 2-6.2z" />
          <path d="M10 19a2 2 0 0 0 4 0" />
        </svg>
        {unread > 0 && (
          <span
            aria-hidden="true"
            className="absolute -right-0.5 -top-0.5 min-w-[15px] rounded-full border border-surface bg-ink px-1 text-center text-ui-xs font-semibold leading-tight text-accent-on"
          >
            {unread}
          </span>
        )}
      </button>
      {/*
       * 未读播报：角标是视觉的，读屏用户靠这条 polite 活区知道「有新通知」。
       * 只在**未读数变化**时文本才变（0 → 不渲染内容），不会随每次渲染重复播报。
       */}
      <p className="sr-only" role="status" aria-live="polite">
        {unread > 0 ? `有 ${unread} 条未读通知` : ""}
      </p>

      {open && (
        <div
          ref={panelRef}
          id="notification-center-panel"
          role="dialog"
          aria-modal="false"
          aria-label="通知中心"
          className="absolute top-full right-0 z-40 mt-1.5 flex max-h-[70vh] w-[320px] max-w-[calc(100vw-24px)] flex-col overflow-hidden ui-float rounded-xl"
        >
          <div className="flex items-center justify-between gap-2 border-b border-line-soft px-3 py-2">
            <span className="ui-section-title">通知中心</span>
            <span className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={markAllRead}
                disabled={unread === 0}
                className="ui-link disabled:opacity-40"
              >
                全部已读
              </button>
              <button
                type="button"
                onClick={() => setConfirmClear(true)}
                disabled={items.length === 0}
                className="ui-link disabled:opacity-40"
              >
                清空
              </button>
              <button
                type="button"
                aria-label="关闭通知中心"
                onClick={() => setOpen(false)}
                className="rounded-sm p-1 text-muted hover:bg-subtle-3 hover:text-ink"
              >
                <XIcon width={14} height={14} aria-hidden="true" />
              </button>
            </span>
          </div>

          {items.length > 0 && (
            <div
              role="group"
              aria-label="按类型筛选通知"
              className="flex items-center gap-1 border-b border-line-soft px-2 py-1.5"
            >
              {FILTERS.map((f) => {
                const active = filter === f.id;
                return (
                  <button
                    key={f.id}
                    type="button"
                    aria-pressed={active}
                    onClick={() => setFilter(f.id)}
                    className={`rounded-sm px-1.5 py-0.5 text-ui-xs transition-colors duration-fast ${
                      active ? "bg-ink text-accent-on" : "text-muted hover:bg-subtle-3 hover:text-ink"
                    }`}
                  >
                    {f.label}
                  </button>
                );
              })}
            </div>
          )}

          <div className="min-h-0 flex-1 overflow-y-auto">
            {items.length === 0 ? (
              <p className="px-3 py-6 text-center text-ui-sm leading-5 text-muted">
                还没有通知。
                <br />
                任务完成、需要确认的工具调用和幕僚简报会出现在这里。
              </p>
            ) : visible.length === 0 ? (
              <p className="px-3 py-6 text-center text-ui-sm text-muted">还没有这类通知</p>
            ) : (
              <ul className="divide-y divide-line-soft">
                {visible.map((item) => (
                  <li key={item.id} className={`px-3 py-2 ${item.read ? "" : "bg-subtle"}`}>
                    <div className="flex items-start gap-2">
                      <button
                        type="button"
                        aria-label={`打开通知：${item.title}`}
                        onClick={() => jump(item)}
                        className="min-w-0 flex-1 text-left"
                      >
                        <div className="flex items-baseline gap-1.5">
                          <span className="shrink-0 rounded-sm border border-line-soft px-1 text-ui-xs text-muted">
                            {KIND_LABEL[item.kind]}
                          </span>
                          <span
                            className={`truncate text-ui-sm ${item.read ? "text-ink" : "font-semibold text-ink"}`}
                          >
                            {item.title}
                          </span>
                        </div>
                        {item.body && (
                          <p className="mt-0.5 line-clamp-2 text-ui-xs leading-4 text-muted">
                            {item.body}
                          </p>
                        )}
                        <span className="mt-0.5 block text-ui-xs text-muted">
                          {formatRelativeTime(item.createdAt, now)}
                        </span>
                      </button>
                      <span className="flex shrink-0 items-center gap-1">
                        {!item.read && (
                          <button
                            type="button"
                            aria-label={`标记已读：${item.title}`}
                            onClick={() => markRead(item.id)}
                            className="rounded-sm px-1 py-0.5 text-ui-xs text-muted hover:bg-subtle-3 hover:text-ink"
                          >
                            已读
                          </button>
                        )}
                        <button
                          type="button"
                          aria-label={`删除通知：${item.title}`}
                          onClick={() => remove(item.id)}
                          className="rounded-sm p-1 text-muted hover:bg-subtle-3 hover:text-ink"
                        >
                          <XIcon width={14} height={14} aria-hidden="true" />
                        </button>
                      </span>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </div>

          {confirmClear && (
            <ConfirmDialog
              title="清空通知"
              onCancel={() => setConfirmClear(false)}
              footer={
                <>
                  <Button
                    type="button"
                    onClick={() => setConfirmClear(false)}
                    size="md" variant="ghost"
                  >
                    取消
                  </Button>
                  <Button
                    type="button"
                    onClick={() => {
                      clearAll();
                      setConfirmClear(false);
                    }}
                    size="md" variant="danger"
                  >
                    清空
                  </Button>
                </>
              }
            >
              <p className="text-ui-sm leading-6">
                清空全部 {items.length} 条通知？<strong className="font-semibold">此操作不可恢复</strong>
                ——未读的也会一起清掉。会话本身的消息与未读角标不受影响，通知只是提醒的副本。
              </p>
            </ConfirmDialog>
          )}
        </div>
      )}
    </div>
  );
}
