import { useRef, useState, type CSSProperties } from "react";
import type { TeamItemStatus, TeamPlanItem, TeamTask, TeamWorkspaceSnapshot } from "@heming/shared";
import {
  createTeamPlan,
  deleteTeamPlan,
  fetchWorkspaceTeam,
  updateTeamPlan,
} from "../../lib/api.js";
import { FOCUS_RING } from "../../lib/a11y/focus.js";
import { memberLoads } from "../../lib/team/load.js";
import { useUiStore } from "../../store/ui.js";
import { ConfirmDialog } from "../ConfirmDialog.js";
import { Dialog } from "../ui/Dialog.js";
import { Button } from "../../components/ui/Button.js";
import { Select } from "../ui/Select.js";
import { IconButton } from "../ui/IconButton.js";
import { TrashIcon } from "../icons.js";
import { EmptyState } from "../ui/EmptyState.js";

/** 方案项状态的中文与流转顺序（点一下切下一档，与任务一致）。 */
export const PLAN_STATUS_LABEL: Record<TeamItemStatus, string> = {
  todo: "待开始",
  doing: "进行中",
  done: "已完成",
  blocked: "有卡点",
};

/** UPG-TEAM-SELECT-003：状态不再「点一下往前挪一档」，改成显式四选一。 */
export const TEAM_STATUS_ORDER: TeamItemStatus[] = ["todo", "doing", "blocked", "done"];

/**
 * 团队方案（d.92）：目标拆成的几条「打算怎么做」。
 *
 * 只做「标题 + 说明 + 状态 + 排序」四件事：方案不是文档编辑器，太长会变成没人更新的大纲。
 * 任务可以挂到方案下（TeamTaskPanel 的 planId 选择），这样「为什么做这件事」有出处。
 */
export function TeamPlanPanel({
  teamId,
  plans,
  tasks = [],
  members = [],
  busy,
  onChanged,
  onError,
}: {
  teamId: string;
  plans: TeamPlanItem[];
  /** 挂在方案下的任务（痛点 7：方案→任务进度汇总），用 planId 关联。 */
  tasks?: TeamTask[];
  /** 成员负载摘要要带上名字（文档02 §3.4「让和鸣拆成任务」入口）。 */
  members?: TeamWorkspaceSnapshot["members"];
  busy: boolean;
  onChanged: (snapshot: TeamWorkspaceSnapshot) => void;
  /** 面板内的失败同时上报给页级错误条（上一轮 TeamWorkspace 已在传，这里补上类型与调用）。 */
  onError?: (message: string) => void;
}) {
  const [title, setTitle] = useState("");
  const [detail, setDetail] = useState("");
  const [adding, setAdding] = useState(false);
  /** 待删除方案：先出应用内确认框，确认后才真的发请求（取消不发）。 */
  const [pendingDelete, setPendingDelete] = useState<TeamPlanItem | null>(null);
  /** 打开确认框时焦点落在「取消」：误按回车不会执行破坏性操作。 */
  const cancelRef = useRef<HTMLButtonElement | null>(null);
  /**
   * 面板自己的错误：就地显示在方案卡片里，而不是只写到页顶（W-06）。
   * 关闭按钮或下一次成功提交时清掉，避免一次失败长期挂在那里。
   */
  const [panelError, setPanelError] = useState("");
  /** 添加方案的提交中标记：双击「保存」只允许发一次请求（W-04）。 */
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  /**
   * 正在切状态/删除的方案 id：ref 做同步判定（两次点击可能同帧发生），
   * state 只负责禁用按钮，连点第二下不会再发请求、只前进一档。
   */
  const [pendingIds, setPendingIds] = useState<string[]>([]);
  const pendingRef = useRef(new Set<string>());
  /** 点击时取最新 props 里的方案，避免用闭包里的旧状态算下一档。 */

  /** 每个方案挂了多少任务、完成多少、是否逾期（痛点 7：一眼看到方案进度）。 */
  const planProgress = (planId: string) => {
    const linked = tasks.filter((t) => t.planId === planId);
    const done = linked.filter((t) => t.status === "done").length;
    const now = Date.now();
    const overdue = linked.filter(
      (t) => t.status !== "done" && t.dueAt && new Date(t.dueAt).getTime() < now,
    ).length;
    return { total: linked.length, done, overdue };
  };

  /** 让和鸣拆任务：带方案内容与当前负载跳去对话，草案仍需人确认后才批量入库。 */
  const [breakdownPlan, setBreakdownPlan] = useState<TeamPlanItem | null>(null);
  const breakdownPrompt = (plan: TeamPlanItem) => {
    const loads = memberLoads(tasks);
    const roster = members
      .map((member) => {
        const load = loads.get(member.user.id);
        if (!load) return `- ${member.user.displayName}：空闲`;
        return `- ${member.user.displayName}：${load.actionable ?? load.open} 项可做（${load.highPriority ?? 0} 高优），压力分 ${load.weightScore ?? load.open}`;
      })
      .join("\n");
    return (
      `请把团队方案「${plan.title}」拆成 2–8 个可派发的任务，先给出拆解草案，先别写入。\n` +
      `方案说明：${plan.detail || "（未填写说明）"}\n` +
      `成员当前负载：\n${roster || "- （暂无成员）"}\n` +
      "要求：每件写清标题、负责人建议、优先级、截止日；步骤间有依赖时用 tempId / dependsOn 表达；等我确认后再用 team_task_add 批量入库。"
    );
  };

  const isPending = (id: string) => pendingIds.includes(id);

  const beginPending = (id: string) => {
    if (pendingRef.current.has(id)) return false;
    pendingRef.current.add(id);
    setPendingIds([...pendingRef.current]);
    return true;
  };

  const endPending = (id: string) => {
    pendingRef.current.delete(id);
    setPendingIds([...pendingRef.current]);
  };

  const refresh = async () => onChanged(await fetchWorkspaceTeam(teamId));

  /** 面板内的失败：既就地显示在方案卡片里，也上报给页级错误条。 */
  const report = (message: string) => {
    setPanelError(message);
    onError?.(message);
  };

  const add = async () => {
    const clean = title.trim();
    if (!clean) {
      report("请填写方案标题");
      return;
    }
    // 服务端没有创建方案的幂等键：重复提交会真的多出一条方案（W-04）。
    if (savingRef.current) return;
    savingRef.current = true;
    setSaving(true);
    setPanelError("");
    try {
      await createTeamPlan(teamId, {
        title: clean,
        detail: detail.trim() || undefined,
        orderIndex: plans.length,
      });
      setTitle("");
      setDetail("");
      setAdding(false);
      await refresh();
    } catch (err) {
      report(err instanceof Error && err.message ? err.message : "添加方案失败");
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  // UPG-TEAM-SELECT-003：直接选目标状态，不再「点一下往前挪一档」。
  const setPlanStatus = async (plan: TeamPlanItem, next: TeamItemStatus) => {
    if (next === plan.status) return;
    if (!beginPending(plan.id)) return;
    setPanelError("");
    try {
      await updateTeamPlan(teamId, plan.id, { status: next });
      await refresh();
    } catch (err) {
      report(err instanceof Error && err.message ? err.message : "更新方案失败");
    } finally {
      endPending(plan.id);
    }
  };

  const remove = async (plan: TeamPlanItem) => {
    if (!beginPending(plan.id)) return;
    setPanelError("");
    try {
      await deleteTeamPlan(teamId, plan.id);
      await refresh();
    } catch (err) {
      report(err instanceof Error && err.message ? err.message : "删除方案失败");
    } finally {
      endPending(plan.id);
    }
  };

  const confirmRemove = async () => {
    const plan = pendingDelete;
    if (!plan) return;
    setPendingDelete(null);
    await remove(plan);
  };

  return (
    <section aria-label="团队方案" className="ui-card p-4">
      <div className="flex items-center gap-2">
        <h2 className="ui-block-title">方案</h2>
        <span className="ui-chip ui-chip--plain">{plans.length}</span>
        <button
          type="button"
          className="ui-link ml-auto"
          onClick={() => setAdding((v) => !v)}
        >
          {adding ? "取消" : "添加方案"}
        </button>
      </div>

      {panelError && (
        <div role="alert" className="ui-alert ui-alert-danger mt-2 flex items-start gap-2">
          <span className="min-w-0 flex-1 break-words">{panelError}</span>
          {/* UPG-TEAM-BUTTON-001：错误条里的关闭键从裸下划线（约 16px 高）改成 32px 命中区的文字键。 */}
          <button
            type="button"
            className="ui-hit shrink-0 rounded-md px-2 py-1 text-ui-sm text-muted transition-colors duration-fast hover:bg-danger-soft hover:text-danger motion-reduce:transition-none"
            onClick={() => setPanelError("")}
          >
            关闭
          </button>
        </div>
      )}

      {adding && (
        <form
          className="mt-3 border-t border-line-soft pt-3"
          onSubmit={(e) => {
            e.preventDefault();
            void add();
          }}
        >
          <input
            aria-label="方案标题"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder="例如：先把周报自动化"
            className="ui-input w-full"
          />
          <textarea
            aria-label="方案说明"
            value={detail}
            onChange={(e) => setDetail(e.target.value)}
            placeholder="怎么做、验收标准（可选）"
            rows={2}
            className="ui-input mt-1.5 w-full resize-y"
          />
          <Button
            type="submit"
            size="sm" variant="primary" className="mt-2"
            disabled={busy || saving}
            busy={saving}
          >
            保存
          </Button>
        </form>
      )}

      {/* UPG-TEAM-DESIGN-001：方案行同样收成发丝分隔行，卡片只保留页面这一层。 */}
      {plans.length === 0 ? (
        // UPG-TEAM-DESIGN-004：空态走统一 .ui-empty（左对齐、13–14px），不再是一行灰字。
        <EmptyState
          compact
          className="mt-2"
          title="还没有方案。"
          desc="方案是「从目标到任务」的中间层：先写几条做法，再把任务挂上去。"
        />
      ) : (
        <ol className="mt-3 flex flex-col">
          {plans.map((plan, i) => (
            <li
              key={plan.id}
              className={`flex items-start gap-2 border-b border-line-soft py-3 first:pt-0 last:border-b-0 last:pb-0 ${FOCUS_RING}`}
            >
              <span className="mt-0.5 w-4 shrink-0 text-ui-sm tabular-nums text-muted">
                {i + 1}
              </span>
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-ui-md font-medium">{plan.title}</span>
                  <Select
                    label={`方案状态 ${plan.title}`}
                    variant="inline"
                    size="sm"
                    value={plan.status}
                    disabled={isPending(plan.id)}
                    title={isPending(plan.id) ? "正在提交…" : "改方案状态"}
                    onChange={(next) => void setPlanStatus(plan, next as TeamItemStatus)}
                    options={TEAM_STATUS_ORDER.map((value) => ({
                      value,
                      label: PLAN_STATUS_LABEL[value],
                    }))}
                  />
                </div>
                {plan.detail && (
                  <p className="ui-measure mt-1 whitespace-pre-wrap text-ui-md leading-relaxed text-body">
                    {plan.detail}
                  </p>
                )}
                {(() => {
                  const p = planProgress(plan.id);
                  if (p.total === 0) return null;
                  return (
                    <div className="mt-1" aria-label={`方案进度 ${plan.title}`}>
                      <div className="flex items-center gap-2 text-ui-sm text-muted">
                        <span>
                          {p.done}/{p.total} 任务完成
                        </span>
                        {p.overdue > 0 ? <span className="text-danger">{p.overdue} 个逾期</span> : null}
                      </div>
                      <div className="ui-plan-bar mt-0.5">
                        <div
                          className={`ui-plan-bar__fill${p.overdue > 0 ? " ui-plan-bar__fill--overdue" : ""}`}
                          style={{ "--ratio": p.done / p.total } as CSSProperties}
                        />
                      </div>
                    </div>
                  );
                })()}
              </div>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                aria-label={`让和鸣拆成任务 ${plan.title}`}
                onClick={() => setBreakdownPlan(plan)}
              >
                让和鸣拆成任务
              </Button>
              {/* UPG-TEAM-BUTTON-001：裸 12px 文字「删除」→ 32×32 图标键（命中区靠 .ui-hit 再撑到 44px）。 */}
              <IconButton
                label={`删除方案 ${plan.title}`}
                icon={<TrashIcon width={16} height={16} />}
                tone="danger"
                disabled={isPending(plan.id)}
                className="shrink-0"
                onClick={() => setPendingDelete(plan)}
              />
            </li>
          ))}
        </ol>
      )}
      {breakdownPlan ? (
        <Dialog
          ariaLabel="让和鸣拆成任务"
          title="让和鸣拆成任务"
          description="预填的方案与负载提示词；到对话里确认草案后才会批量入库。"
          size="md"
          onClose={() => setBreakdownPlan(null)}
          footer={
            <>
              <Button
                type="button"
                size="md"
                variant="ghost"
                onClick={() => setBreakdownPlan(null)}
              >
                取消
              </Button>
              <Button
                type="button"
                size="md"
                variant="ghost"
                onClick={() => void navigator.clipboard?.writeText(breakdownPrompt(breakdownPlan))}
              >
                复制提示词
              </Button>
              <Button
                type="button"
                size="md"
                onClick={() => {
                  setBreakdownPlan(null);
                  useUiStore.getState().setPage("chat");
                }}
              >
                去对话
              </Button>
            </>
          }
        >
          <textarea
            aria-label="拆解提示词"
            className="ui-input min-h-40 w-full"
            readOnly
            value={breakdownPrompt(breakdownPlan)}
          />
        </Dialog>
      ) : null}
      {pendingDelete ? (
        <ConfirmDialog
          title="删除方案？"
          onCancel={() => setPendingDelete(null)}
          initialFocusRef={cancelRef}
          footer={
            <>
              <Button
                type="button"
                ref={cancelRef}
                size="md" variant="ghost"
                onClick={() => setPendingDelete(null)}
              >
                取消
              </Button>
              <Button
                type="button"
                size="md" variant="danger"
                onClick={() => void confirmRemove()}
              >
                删除
              </Button>
            </>
          }
        >
          <p className="ui-body-sm">
            删除方案「{pendingDelete.title}」？方案本身删除后不可恢复；挂在它下面的任务会保留，但会解绑为「不挂方案」。
          </p>
        </ConfirmDialog>
      ) : null}
    </section>
  );
}
