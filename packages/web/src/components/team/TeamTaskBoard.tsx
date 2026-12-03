import { useCallback, useEffect, useMemo, useState } from "react";
import {
  SYSTEM_AGENT,
  SYSTEM_AGENT_ID,
  type TeamItemStatus,
  type TeamMember,
  type TeamPlanItem,
  type TeamTask,
  type TeamTaskPriority,
} from "@heming/shared";
import {
  createTeamTaskComment,
  fetchTeamTaskComments,
  fetchWorkspaceTeam,
  updateTeamTask,
} from "../../lib/api.js";
import type { TeamTaskComment } from "@heming/shared";
import { canManageTeamTasks } from "../../lib/team/roles.js";
import { precheckReview } from "../../lib/team/reviewPrecheck.js";
import { AsyncBoundary } from "../ui/AsyncBoundary.js";
import { EmptyState } from "../ui/EmptyState.js";
import { SkeletonCard } from "../ui/Skeleton.js";
import { Avatar } from "../Avatar.js";
import { Dialog } from "../ui/Dialog.js";
import { Button } from "../ui/Button.js";
import { Select } from "../ui/Select.js";
import { ArrowRightIcon } from "../icons.js";
import { FOCUS_RING } from "../../lib/a11y/focus.js";
import { getTaskSession, bindTaskSession } from "../../lib/team/taskSessionMap.js";
import { startNewConversationIn } from "../../lib/newConversation.js";
import { useUiStore } from "../../store/ui.js";

/**
 * 真·任务看板（团队协作完善 1.2）：
 *
 * 旧的 `TeamBoardView` 读 `team_activities` 摘要、铺成「任务 / 日程」两列，
 * 不能拖卡也不能改状态——用户点进「看板」必然期待落空。这里改成读真正的
 * `team_tasks`（与团队列表同一数据源 `GET /api/teams/:id`），按状态分列，
 * 支持拖拽流转，并复用收紧后的状态机（见 `updateTeamTask` 的 done_locked）。
 *
 * - 拖到「待验收」= 交活（status:done），不直接完成。
 * - 「已完成」（验收通过）列不可拖入：验收只能由组长在任务面板做。
 * - 已完成的任务不能拖回待认领/有卡点（绕过验收）：给出解释，不发请求。
 * - 本人可改自己名下/待认领的任务；组长可改全部（与服务端 forbidden 同口径）。
 */

type ColumnKey = "todo" | "doing" | "blocked" | "review" | "done";

/** accent 是列的语义色：扫一眼就知道卡点/待验收在哪，不靠读文字。 */
const COLUMNS: { key: ColumnKey; label: string; accent: string }[] = [
  { key: "todo", label: "待开始", accent: "bg-line-strong" },
  { key: "doing", label: "进行中", accent: "bg-info" },
  { key: "blocked", label: "有卡点", accent: "bg-danger" },
  { key: "review", label: "待验收", accent: "bg-warn" },
  { key: "done", label: "已完成", accent: "bg-success" },
];

const PRIORITY_LABEL: Record<TeamTaskPriority, string> = {
  low: "低",
  // 设计审计：筛选分段里这一项原来是无字空按钮（24px 宽、无可访问名）。
  // 给「普通」明文后，命中区与可访问名同时达标。卡片角标另按 high 精确判定，
  // 不再拿本字段的真假当作「是否高优先级」（此前 low 也会误显示「高」）。
  normal: "普通",
  high: "高",
};

const STATUS_LABEL: Record<TeamItemStatus, string> = {
  todo: "待开始",
  doing: "进行中",
  done: "已完成",
  blocked: "有卡点",
};

const REVIEW_LABEL: Record<string, string> = {
  pending: "待验收",
  approved: "已验收",
  changes: "打回重做",
};

function fmtTime(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  return Number.isNaN(d.getTime())
    ? iso
    : `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

function columnOf(task: TeamTask): ColumnKey {
  if (task.status === "done") {
    return (task.reviewState ?? "pending") === "approved" ? "done" : "review";
  }
  return task.status as ColumnKey;
}

function isOverdue(task: TeamTask): boolean {
  if (!task.dueAt || task.status === "done") return false;
  return new Date(task.dueAt).getTime() < Date.now();
}

export interface TeamTaskBoardProps {
  teamId: string;
  members: TeamMember[];
  currentUserId: string | null;
  ownerId: string | null;
  /** 详情里的「到团队列表处理」落点：由宿主切到团队列表 Tab；不传则不显示该按钮。 */
  onOpenTeamList?: () => void;
  /** 团队信号深链要打开的任务详情（一次性）；命中即由宿主消费清空。 */
  focusTaskId?: string | null;
}

export function TeamTaskBoard({
  teamId,
  members,
  currentUserId,
  ownerId,
  onOpenTeamList,
  focusTaskId,
}: TeamTaskBoardProps) {
  const [tasks, setTasks] = useState<TeamTask[]>([]);
  const [plans, setPlans] = useState<TeamPlanItem[]>([]);
  const [ready, setReady] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [movingId, setMovingId] = useState<string | null>(null);
  const [memberFilter, setMemberFilter] = useState("");
  const [priorityFilter, setPriorityFilter] = useState<"all" | TeamTaskPriority>("all");
  const [planFilter, setPlanFilter] = useState("");
  const [overdueOnly, setOverdueOnly] = useState(false);
  const [query, setQuery] = useState("");
  /** 点卡片打开的任务详情（列表数据同源；讨论区按需拉，动作走与团队列表同一接口）。 */
  const [detailId, setDetailId] = useState<string | null>(null);
  const [comments, setComments] = useState<TeamTaskComment[]>([]);
  const [commentDraft, setCommentDraft] = useState("");
  const [reviewNote, setReviewNote] = useState("");
  /** 交活门禁：拖到「待验收」或点详情「交活」都先写交付结论，再 PATCH。 */
  const [submitTaskId, setSubmitTaskId] = useState<string | null>(null);
  const [submitResult, setSubmitResult] = useState("");
  /** 文档02 §3.5：看板详情里也能直接看「和鸣预审」只读检查单。 */
  const [precheckOpen, setPrecheckOpen] = useState(false);
  // UPG-TEAM-MOTION-001：拖拽feedback——正在拖哪张卡、指针压在哪一列。
  const [draggingTaskId, setDraggingTaskId] = useState<string | null>(null);
  const [dragOverColumn, setDragOverColumn] = useState<ColumnKey | null>(null);

  const load = useCallback(async () => {
    if (!teamId) {
      setTasks([]);
      setPlans([]);
      setReady(true);
      return;
    }
    setError("");
    try {
      const snap = await fetchWorkspaceTeam(teamId);
      setTasks(snap.tasks);
      setPlans(snap.plans ?? []);
      setReady(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : "加载任务失败");
      setReady(true);
    }
  }, [teamId]);

  useEffect(() => {
    // 切换工作组：筛选条件与打开的详情必须随团队重置（方案 1.2 验收），
    // 否则会把 A 队的负责人/方案筛选甚至详情，套到 B 队的新数据上。
    setMemberFilter("");
    setPriorityFilter("all");
    setPlanFilter("");
    setOverdueOnly(false);
    setQuery("");
    setDetailId(null);
    setNotice("");
    setReady(false);
    void load();
  }, [load]);

  // 团队任务看板实时刷新：监听服务端推送事件、切回窗口或 15s 轮询（仅登录态），不重置用户当前筛选与打开的详情
  useEffect(() => {
    if (!teamId) return;
    const silentRefresh = () => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      void fetchWorkspaceTeam(teamId)
        .then((snap) => {
          setTasks(snap.tasks);
          setPlans(snap.plans ?? []);
        })
        .catch(() => undefined);
    };
    window.addEventListener("heming:task-drawer-refresh", silentRefresh);
    window.addEventListener("heming:team-board-updated", silentRefresh);
    window.addEventListener("focus", silentRefresh);
    const timer = currentUserId ? window.setInterval(silentRefresh, 15_000) : null;
    return () => {
      window.removeEventListener("heming:task-drawer-refresh", silentRefresh);
      window.removeEventListener("heming:team-board-updated", silentRefresh);
      window.removeEventListener("focus", silentRefresh);
      if (timer !== null) window.clearInterval(timer);
    };
  }, [currentUserId, teamId]);

  // 团队信号深链：任务加载出来后打开它的详情，随后由宿主清掉 focusTaskId，不会反复弹开。
  useEffect(() => {
    if (!focusTaskId || !tasks.some((t) => t.id === focusTaskId)) return;
    setDetailId(focusTaskId);
    setPrecheckOpen(false);
  }, [focusTaskId, tasks]);

  // 打开详情时按需拉讨论（列表快照不带留言，避免每张卡都多一份正文）。
  useEffect(() => {
    setComments([]);
    setCommentDraft("");
    setReviewNote("");
    if (!detailId) return;
    let cancelled = false;
    void fetchTeamTaskComments(teamId, detailId)
      .then((data) => {
        if (!cancelled) setComments(data.comments);
      })
      .catch(() => {
        /* 讨论区加载失败不挡详情正文 */
      });
    return () => {
      cancelled = true;
    };
  }, [detailId, teamId]);

  /** 当前打开的详情任务（随列表刷新自动跟随最新数据；任务被删则自然消失）。 */
  const detailTask = tasks.find((t) => t.id === detailId) ?? null;

  const leader = canManageTeamTasks(members, currentUserId);
  const nameOf = useCallback(
    (userId: string | null) =>
      userId ? (members.find((m) => m.user.id === userId)?.user.displayName ?? "成员") : "待认领",
    [members],
  );
  const canEdit = useCallback(
    (task: TeamTask) => leader || task.assigneeId === null || task.assigneeId === currentUserId,
    [leader, currentUserId],
  );

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return tasks.filter((t) => {
      if (memberFilter && t.assigneeId !== memberFilter) return false;
      if (priorityFilter !== "all" && (t.priority ?? "normal") !== priorityFilter) return false;
      // 方案筛选："__none__" = 只看独立任务；否则按 planId 精确匹配。
      if (planFilter === "__none__" ? t.planId !== null : planFilter && t.planId !== planFilter)
        return false;
      if (overdueOnly && !isOverdue(t)) return false;
      if (q && !t.title.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [tasks, memberFilter, priorityFilter, planFilter, overdueOnly, query]);

  const byColumn = useMemo(() => {
    const map: Record<ColumnKey, TeamTask[]> = {
      todo: [],
      doing: [],
      blocked: [],
      review: [],
      done: [],
    };
    for (const t of filtered) map[columnOf(t)].push(t);
    return map;
  }, [filtered]);

  /** 拖拽落下：把任务流转到目标列。所有状态改写都走 updateTeamTask，与团队列表同一接口。 */
  const dropOn = async (taskId: string, target: ColumnKey) => {
    setNotice("");
    const task = tasks.find((t) => t.id === taskId);
    if (!task) return;
    if (!canEdit(task)) {
      setNotice("只能拖动自己名下或待认领的任务；别人的任务请让组长调整");
      return;
    }
    const from = columnOf(task);
    if (from === target) return;

    // 验收通过列不可拖入：只有组长能在任务面板验收通过。
    if (target === "done") {
      setNotice("「已完成」要靠组长验收通过，不能拖进来；交活请拖到「待验收」");
      return;
    }
    // 已完成任务不能拖回待认领/有卡点（绕过验收，服务端 done_locked 也会挡）。
    if (from === "done" || from === "review") {
      setNotice("已交的任务要重开，请让组长打回重做（会记下原因）；本人继续做可在团队列表改回进行中");
      return;
    }
    // 文档02：交活（拖进待验收）必须先写交付结论，与服务端 PATCH 门禁同一口径。
    if (target === "review") {
      setSubmitTaskId(taskId);
      setSubmitResult(task.result ?? "");
      return;
    }
    if (movingId) return;
    setMovingId(taskId);
    try {
      const updated = await updateTeamTask(teamId, taskId, { status: target });
      setTasks((prev) => prev.map((t) => (t.id === updated.id ? updated : t)));
      setNotice("");
    } catch (err) {
      setNotice(err instanceof Error ? err.message : "改状态失败");
    } finally {
      setMovingId(null);
    }
  };

  const onDragStart = (event: React.DragEvent, task: TeamTask) => {
    if (!canEdit(task)) {
      event.preventDefault();
      setNotice("只能拖动自己名下或待认领的任务");
      return;
    }
    event.dataTransfer.setData("text/plain", task.id);
    event.dataTransfer.effectAllowed = "move";
    setDraggingTaskId(task.id);
  };

  /** 交活弹窗提交：与服务端同一条门禁（status:done 必须带 result）。 */
  const submitForReview = async () => {
    const result = submitResult.trim();
    if (!submitTaskId) return;
    if (!result) {
      setNotice("交活前请写一句交付结论（改了什么、证据在哪）");
      return;
    }
    setMovingId(submitTaskId);
    try {
      const updated = await updateTeamTask(teamId, submitTaskId, { status: "done", result });
      setTasks((prev) => prev.map((t) => (t.id === updated.id ? updated : t)));
      setNotice(`「${updated.title}」已交上去，等组长验收`);
      setSubmitTaskId(null);
      setSubmitResult("");
    } catch (err) {
      setNotice(err instanceof Error ? err.message : "交活失败");
    } finally {
      setMovingId(null);
    }
  };

  /** 详情内验收：通过只打标；打回要写清原因（服务端会记 reworkCount）。 */
  const reviewDetailTask = async (verdict: "approve" | "changes") => {
    if (!detailTask || !leader) return;
    const note = reviewNote.trim();
    if (verdict === "changes" && !note) {
      setNotice("打回重做要写一句原因，让做的人知道要改什么");
      return;
    }
    setMovingId(detailTask.id);
    try {
      const updated = await updateTeamTask(teamId, detailTask.id, {
        review: verdict,
        ...(note ? { reviewNote: note } : {}),
      });
      setTasks((prev) => prev.map((t) => (t.id === updated.id ? updated : t)));
      setReviewNote("");
      setNotice(verdict === "approve" ? "已验收通过" : "已打回重做，原因已记下");
    } catch (err) {
      setNotice(err instanceof Error ? err.message : "验收失败");
    } finally {
      setMovingId(null);
    }
  };

  const postComment = async () => {
    if (!detailTask) return;
    const text = commentDraft.trim();
    if (!text) return;
    setMovingId(detailTask.id);
    try {
      const comment = await createTeamTaskComment(teamId, detailTask.id, text);
      setComments((prev) => [...prev, comment]);
      setCommentDraft("");
    } catch (err) {
      setNotice(err instanceof Error ? err.message : "留言失败");
    } finally {
      setMovingId(null);
    }
  };

  /**
   * 文档02 §5.3：从看板详情带着任务上下文切回 chat 主画布。
   * 已有绑定会话就续聊，没有就新建并 bindTaskSession——与「我的任务」入口同一口径，
   * 保证同一任务在两处入口打开的是同一段对话。
   */
  const continueInChat = async () => {
    if (!detailTask) return;
    const task = detailTask;
    const bound = getTaskSession(task.id);
    setDetailId(null);
    try {
      if (bound) useUiStore.getState().openConversation(bound);
      else await startNewConversationIn(null);
      const conversationId = useUiStore.getState().activeConversationId;
      if (!conversationId) return;
      if (!bound) bindTaskSession(task.id, conversationId, { teamId });
      const context = [
        `请推进团队任务「${task.title}」（任务 ID：${task.id}，团队：${teamId}）。`,
        `当前状态：${STATUS_LABEL[task.status]}${task.status === "done" ? ` · ${REVIEW_LABEL[task.reviewState ?? "pending"]}` : ""}。`,
        task.detail ? `需求：${task.detail}` : null,
        task.acceptanceCriteria ? `验收标准：${task.acceptanceCriteria}` : null,
        task.constraints ? `约束：${task.constraints}` : null,
        task.dueAt ? `截止：${fmtTime(task.dueAt)}` : null,
        task.progress ? `最新进展：${task.progress}` : null,
        "推进后请告诉我结果，我会同步回团队看板。",
      ]
        .filter((line): line is string => Boolean(line))
        .join("\n");
      // setPage/openConversation 会清 taskDraft，所以草稿必须在切页之后写入。
      useUiStore.getState().setTaskDraft({
        taskId: task.id,
        conversationId,
        text: context,
        mentions: [{ agentId: SYSTEM_AGENT_ID, name: SYSTEM_AGENT.name }],
      });
    } catch (err) {
      setNotice(err instanceof Error ? err.message : "无法在对话中推进");
    }
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="shrink-0 border-b border-line-soft bg-subtle px-6 py-2.5">
        <div className="flex w-full flex-wrap items-center justify-between gap-x-4 gap-y-2">
          {/* 筛选归左、动作归右：同一行里不再让「刷新」被挤到换行末尾。 */}
          <div className="flex flex-wrap items-center gap-2 ui-caption">
            <input
              aria-label="搜索任务看板"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="搜索任务…"
              className="ui-input h-8 w-[200px] py-0 ui-caption"
            />
            <Select
              label="按负责人筛选看板"
              size="sm"
              value={memberFilter}
              onChange={(next) => setMemberFilter(next)}
              options={[
                { value: "", label: "全部负责人" },
                ...members.map((m) => ({ value: m.user.id, label: m.user.displayName })),
              ]}
              className="w-[132px]"
            />
            <div className="ui-segment-group" role="group" aria-label="优先级筛选">
              {(["all", "high", "normal", "low"] as const).map((p) => (
                <button
                  key={p}
                  type="button"
                  aria-pressed={priorityFilter === p}
                  onClick={() => setPriorityFilter(p)}
                  className="ui-segment"
                >
                  {p === "all" ? "全部优先级" : PRIORITY_LABEL[p]}
                </button>
              ))}
            </div>
            <Select
              label="按方案筛选看板"
              size="sm"
              value={planFilter}
              onChange={(next) => setPlanFilter(next)}
              options={[
                { value: "", label: "全部方案" },
                ...plans.map((p) => ({ value: p.id, label: p.title })),
                { value: "__none__", label: "独立任务" },
              ]}
              className="w-[140px]"
            />
          </div>
          <div className="flex items-center gap-2 ui-caption">
            <span className="text-muted">共 {filtered.length} 项</span>
            <button
              type="button"
              aria-pressed={overdueOnly}
              onClick={() => setOverdueOnly((v) => !v)}
              className="ui-filter-chip"
            >
              只看逾期
            </button>
            <Button type="button" size="sm" variant="ghost" onClick={() => void load()}>
              刷新
            </Button>
          </div>
        </div>
        {/* P2-2 降噪：常驻拖动说明移到「拖起那一刻」，空闲时看板只留筛选与数据。 */}
        {draggingTaskId ? (
          <p role="status" className="ui-panel-enter mt-1 ui-caption text-muted">
            松手放到「待验收」即交活 · 验收由组长完成
          </p>
        ) : null}
        {notice ? (
          <p role="status" className="ui-panel-enter mt-1 ui-caption text-warn">
            {notice}
          </p>
        ) : null}
      </div>

      {/* UPG-TEAM-DESIGN-003：从「五列固定 232px + 整体横滚」改成响应式网格——
          1024–1279px 桌面宽不再横向溢出，列宽随可用空间等分。 */}
      <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5">
        <div className="flex min-h-full flex-col">
          <AsyncBoundary
            status={!ready ? "loading" : error ? "error" : "ready"}
            loadingLabel="正在加载任务"
            loadingClassName="grid gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-5"
            loadingFallback={
              <>
                {[0, 1, 2].map((i) => (
                  <SkeletonCard key={i} lines={3} className="h-40" />
                ))}
              </>
            }
            errorTitle={<>任务看板加载失败：{error}</>}
            onRetry={() => void load()}
            errorClassName="py-10"
          >
            {filtered.length === 0 ? (
              <EmptyState
                className="py-10"
                // 看板空态就是本页正文：用 h2 保住「h1 页标题 + h2 正文标题」两级大纲
                // （设计审计对整页空态有明确的层级要求）。
                titleAs="h2"
                title={tasks.length === 0 ? "还没有任务。去团队列表把目标拆成能派出去的一件事。" : "没有任务命中筛选。"}
              />
            ) : (
              <div className="grid grid-cols-1 items-stretch gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-5">
                {COLUMNS.map((col) => {
                  const cards = byColumn[col.key];
                  return (
                    <section
                      key={col.key}
                      aria-label={col.label}
                      data-testid={`board-col-${col.key}`}
                      data-drop-armed={
                        dragOverColumn === col.key && draggingTaskId ? `${col.key === "done" ? "blocked" : "valid"}` : undefined
                      }
                      className={`ui-drop-col flex min-w-0 flex-col rounded-xl border border-line-soft bg-subtle p-2 ${
                        dragOverColumn === col.key && draggingTaskId
                          ? col.key === "done"
                            ? "ui-drop-col--blocked"
                            : "ui-drop-col--armed"
                          : ""
                      }`}
                      onDragOver={(e) => e.preventDefault()}
                      onDragEnter={() => setDragOverColumn(col.key)}
                      onDragLeave={(e) => {
                        if (!e.currentTarget.contains(e.relatedTarget as Node | null))
                          setDragOverColumn((current) => (current === col.key ? null : current));
                      }}
                      onDrop={(e) => {
                        e.preventDefault();
                        setDragOverColumn(null);
                        setDraggingTaskId(null);
                        const id = e.dataTransfer.getData("text/plain");
                        if (id) void dropOn(id, col.key);
                      }}
                    >
                      <h2 className="mb-1 flex items-center gap-2 px-1 ui-section-title">
                        <span aria-hidden="true" className={`h-2 w-2 shrink-0 rounded-full ${col.accent}`} />
                        <span className="min-w-0 flex-1 truncate">{col.label}</span>
                        <span className="ui-chip ui-chip--plain">{cards.length}</span>
                      </h2>
                      {col.key === "done" && dragOverColumn === "done" && draggingTaskId ? (
                        <p className="mb-1 px-1 ui-caption text-muted">需组长验收</p>
                      ) : null}
                      <div className="flex flex-1 flex-col gap-2">
                      {cards.map((task) => {
                        const editable = canEdit(task);
                        const assignee = members.find((m) => m.user.id === task.assigneeId);
                        return (
                          <article
                            key={task.id}
                            data-testid={`board-card-${task.id}`}
                            draggable={editable}
                            data-dragging={movingId === task.id || draggingTaskId === task.id ? "true" : undefined}
                            onDragStart={(e) => onDragStart(e, task)}
                            onDragEnd={() => {
                              setDraggingTaskId(null);
                              setDragOverColumn(null);
                            }}
                            title={editable ? "拖动改状态" : "别人的任务：只有本人或组长能改"}
                            className={`ui-drag-card relative rounded-xl border border-line-soft bg-surface p-3 ${
                              editable ? "cursor-grab" : "opacity-70"
                            }`}
                          >
                            <div className="flex items-start gap-1.5">
                              {/* UPG-TEAM-BUTTON-003：标题键用 ::after 铺满整张卡，
                                  点卡片任意位置都能看详情，同时 draggable 仍留在外层 <article>。
                                  文本用 pointer-events-none 让点击落在按钮上。 */}
                              <button
                                type="button"
                                aria-label={`查看任务详情 ${task.title}`}
                                className={`min-h-8 min-w-0 flex-1 truncate text-left text-ui-md font-medium text-ink after:absolute after:inset-0 after:content-[''] ${FOCUS_RING}`}
                                onClick={() => setDetailId(task.id)}
                              >
                                {task.title}
                              </button>
                              {task.priority === "high" ? (
                                <span className="ui-chip ui-chip--danger shrink-0">
                                  高
                                </span>
                              ) : null}
                            </div>
                            <div className="mt-1.5 flex items-center gap-1.5 text-ui-sm text-muted tabular-nums">
                              {assignee ? (
                                <>
                                  <Avatar user={assignee.user} size={22} />
                                  <span className="truncate">{assignee.user.displayName}</span>
                                </>
                              ) : (
                                <span>待认领</span>
                              )}
                              {(task.blockedBy?.length ?? 0) > 0 ? (
                                <span title={`${task.blockedBy!.length} 个前置未完成`}>
                                  · 卡 {task.blockedBy!.length}
                                </span>
                              ) : null}
                            </div>
                            {task.planId ? (
                              <div
                                className="mt-1 truncate text-ui-sm text-muted tabular-nums"
                                title={`所属方案：${plans.find((p) => p.id === task.planId)?.title ?? "方案"}`}
                              >
                                方案 · {plans.find((p) => p.id === task.planId)?.title ?? "已关联"}
                              </div>
                            ) : null}
                            {task.dueAt ? (
                              <div
                                className={`mt-1 text-ui-sm tabular-nums ${isOverdue(task) ? "text-danger" : "text-muted"}`}
                              >
                                {isOverdue(task) ? "逾期 " : "截止 "}
                                {task.dueAt.slice(0, 10)}
                              </div>
                            ) : null}
                          </article>
                        );
                      })}
                      {cards.length === 0 ? (
                        // UPG-TEAM-DESIGN-004：单个「空」字看不懂落点，换成虚线投放区提示。
                        <div className="rounded-lg border border-dashed border-line-soft px-2 py-6 text-center text-ui-sm text-muted">
                          <p>暂无任务</p>
                          {currentUserId ? <p className="mt-1">拖到这里</p> : null}
                        </div>
                      ) : null}
                    </div>
                  </section>
                );
              })}
            </div>
          )}
          </AsyncBoundary>
        </div>
      </div>

      {detailTask ? (
        <Dialog
          ariaLabel="任务详情"
          title={detailTask.title}
          description={`${STATUS_LABEL[detailTask.status]}${detailTask.status === "done" ? ` · ${REVIEW_LABEL[detailTask.reviewState ?? "pending"]}` : ""} · ${detailTask.priority && detailTask.priority !== "normal" ? PRIORITY_LABEL[detailTask.priority] : "普通优先级"}`}
          size="md"
          onClose={() => setDetailId(null)}
        >
          <dl className="flex flex-col gap-2 text-ui-md">
            <div className="flex gap-2">
              <dt className="w-20 shrink-0 text-muted">负责人</dt>
              <dd className="min-w-0 flex-1">{nameOf(detailTask.assigneeId)}</dd>
            </div>
            <div className="flex gap-2">
              <dt className="w-20 shrink-0 text-muted">所属方案</dt>
              <dd className="min-w-0 flex-1">
                {detailTask.planId ? (plans.find((p) => p.id === detailTask.planId)?.title ?? "—") : "独立任务"}
              </dd>
            </div>
            <div className="flex gap-2">
              <dt className="w-20 shrink-0 text-muted">截止</dt>
              <dd className={`min-w-0 flex-1 ${isOverdue(detailTask) ? "text-danger" : ""}`}>
                {detailTask.dueAt ? `${fmtTime(detailTask.dueAt)}${isOverdue(detailTask) ? " · 已逾期" : ""}` : "没定"}
              </dd>
            </div>
            <div className="flex gap-2">
              <dt className="w-20 shrink-0 text-muted">需求</dt>
              <dd className="min-w-0 flex-1 whitespace-pre-wrap">{detailTask.detail || "（无）"}</dd>
            </div>
            {detailTask.progress ? (
              <div className="flex gap-2">
                <dt className="w-20 shrink-0 text-muted">最新进展</dt>
                <dd className="min-w-0 flex-1 whitespace-pre-wrap">{detailTask.progress}</dd>
              </div>
            ) : null}
            {detailTask.result ? (
              <div className="flex gap-2">
                <dt className="w-20 shrink-0 text-muted">交付结论</dt>
                <dd className="min-w-0 flex-1 whitespace-pre-wrap">{detailTask.result}</dd>
              </div>
            ) : null}
            {detailTask.reviewNote ? (
              <div className="flex gap-2">
                <dt className="w-20 shrink-0 text-muted">验收备注</dt>
                <dd className="min-w-0 flex-1 whitespace-pre-wrap">{detailTask.reviewNote}</dd>
              </div>
            ) : null}
            {(detailTask.blockedBy?.length ?? 0) > 0 ? (
              <div className="flex gap-2">
                <dt className="w-20 shrink-0 text-muted">前置任务</dt>
                <dd className="min-w-0 flex-1">
                  {detailTask.blockedBy!.map((id) => tasks.find((t) => t.id === id)?.title ?? id).join("、")}
                </dd>
              </div>
            ) : null}
          </dl>
          {detailTask.acceptanceCriteria ? (
            <div className="mt-2 flex gap-2 text-ui-md">
              <span className="w-20 shrink-0 text-muted">验收标准</span>
              <span className="min-w-0 flex-1 whitespace-pre-wrap">{detailTask.acceptanceCriteria}</span>
            </div>
          ) : null}
          {detailTask.constraints ? (
            <div className="mt-2 flex gap-2 text-ui-md">
              <span className="w-20 shrink-0 text-muted">约束</span>
              <span className="min-w-0 flex-1 whitespace-pre-wrap">{detailTask.constraints}</span>
            </div>
          ) : null}
          {detailTask.verificationSummary ? (
            <div className="mt-2 flex gap-2 text-ui-md">
              <span className="w-20 shrink-0 text-muted">自证</span>
              <span className="min-w-0 flex-1 whitespace-pre-wrap">{detailTask.verificationSummary}</span>
            </div>
          ) : null}
          {(detailTask.reworkCount ?? 0) > 0 ? (
            <div className="mt-2 text-ui-sm text-muted">打回重做 {detailTask.reworkCount} 次</div>
          ) : null}

          {/* 文档02：详情可直接交活/验收/讨论，与团队列表共用同一接口，不必跳出看板。 */}
          <div className="mt-4 border-t border-line-soft pt-3">
            <p className="mb-2 ui-caption text-muted">讨论（{comments.length}）</p>
            {comments.length > 0 ? (
              <ul className="mb-2 flex max-h-28 flex-col gap-1 overflow-y-auto text-ui-sm">
                {comments.map((c) => (
                  <li key={c.id} className="min-w-0 truncate">
                    <span className="text-muted">{nameOf(c.authorId)}：</span>
                    {c.text}
                  </li>
                ))}
              </ul>
            ) : null}
            <div className="flex items-center gap-2">
              <input
                aria-label="任务留言"
                value={commentDraft}
                maxLength={1000}
                onChange={(e) => setCommentDraft(e.target.value)}
                placeholder="补充一句讨论…"
                className="ui-input min-w-0 flex-1"
              />
              <Button size="sm" disabled={!commentDraft.trim() || movingId === detailTask.id} onClick={() => void postComment()}>
                留言
              </Button>
            </div>
            <div className="mt-3 flex flex-wrap items-center gap-2">
              <Button
                size="sm"
                variant="ghost"
                data-testid={`board-chat-${detailTask.id}`}
                onClick={() => void continueInChat()}
              >
                在对话中推进
              </Button>
              {canEdit(detailTask) && detailTask.status !== "done" ? (
                <Button
                  size="sm"
                  variant="primary"
                  onClick={() => {
                    setSubmitTaskId(detailTask.id);
                    setSubmitResult(detailTask.result ?? "");
                  }}
                >
                  交活（写交付结论）
                </Button>
              ) : null}
              {leader && detailTask.status === "done" && (detailTask.reviewState ?? "pending") !== "approved" ? (
                <>
                  <Button
                    size="sm"
                    variant="ghost"
                    aria-label={`请和鸣预审 ${detailTask.title}`}
                    data-testid={`board-precheck-${detailTask.id}`}
                    onClick={() => setPrecheckOpen(true)}
                  >
                    请和鸣预审
                  </Button>
                  <input
                    aria-label="验收备注"
                    value={reviewNote}
                    maxLength={1000}
                    onChange={(e) => setReviewNote(e.target.value)}
                    placeholder="打回原因（打回时必填）"
                    className="ui-input min-w-0 flex-1"
                  />
                  <Button size="sm" disabled={movingId === detailTask.id} onClick={() => void reviewDetailTask("approve")}>
                    验收通过
                  </Button>
                  <Button size="sm" variant="danger" disabled={movingId === detailTask.id} onClick={() => void reviewDetailTask("changes")}>
                    打回重做
                  </Button>
                </>
              ) : null}
            </div>
          </div>
          {onOpenTeamList ? (
            <div className="mt-3 flex justify-end">
              <Button
                size="sm"
                variant="primary"
                leadingIcon={<ArrowRightIcon width={14} height={14} aria-hidden="true" className="m-arrow" />}
                onClick={() => {
                  setDetailId(null);
                  onOpenTeamList();
                }}
              >
                到团队列表处理
              </Button>
            </div>
          ) : null}
        </Dialog>
      ) : null}

      {precheckOpen && detailId && tasks.find((t) => t.id === detailId) ? (
        <Dialog
          ariaLabel={`和鸣预审 ${tasks.find((t) => t.id === detailId)?.title ?? ""}`}
          title="和鸣预审检查单"
          description="只读对照，不代替组长做验收裁决。"
          size="md"
          onClose={() => setPrecheckOpen(false)}
          footer={
            <Button size="md" variant="primary" onClick={() => setPrecheckOpen(false)}>
              知道了
            </Button>
          }
        >
          {(() => {
            const task = tasks.find((t) => t.id === detailId)!;
            const report = precheckReview(task, comments.filter((c) => c.taskId === task.id));
            return (
              <div className="flex flex-col gap-2">
                <p className="ui-body-sm font-medium">{report.summary}</p>
                <ul className="flex flex-col gap-1.5">
                  {report.items.map((item) => (
                    <li key={item.label} className="ui-body-sm">
                      <span className="font-medium">
                        {item.state === "ok" ? "✓" : item.state === "warn" ? "!" : "×"} {item.label}
                      </span>
                      <span className="ml-1 text-muted">{item.detail}</span>
                    </li>
                  ))}
                </ul>
              </div>
            );
          })()}
        </Dialog>
      ) : null}

      {submitTaskId ? (
        <Dialog
          ariaLabel="交活门禁"
          title="写一句交付结论"
          description={`「${tasks.find((t) => t.id === submitTaskId)?.title ?? "任务"}」交到待验收前，先留下做了什么、证据在哪，组长才能验收。`}
          size="sm"
          onClose={() => {
            setSubmitTaskId(null);
            setSubmitResult("");
          }}
        >
          <label className="flex flex-col gap-1 text-ui-sm" htmlFor="board-submit-result">
            交付结论（必填，≤1000 字）
            <textarea
              id="board-submit-result"
              className="ui-input min-h-24 w-full resize-y"
              maxLength={1000}
              value={submitResult}
              onChange={(e) => setSubmitResult(e.target.value)}
              placeholder="例如：接口契约已定稿，单测 12 例全绿，见 PR #42"
            />
          </label>
          <div className="mt-3 flex justify-end gap-2">
            <Button
              size="sm"
              variant="ghost"
              onClick={() => {
                setSubmitTaskId(null);
                setSubmitResult("");
              }}
            >
              取消
            </Button>
            <Button size="sm" variant="primary" disabled={!submitResult.trim() || movingId === submitTaskId} onClick={() => void submitForReview()}>
              确认交活
            </Button>
          </div>
        </Dialog>
      ) : null}
    </div>
  );
}
