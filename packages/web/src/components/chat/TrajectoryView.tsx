import { useMemo, useState } from "react";
import type { ConversationProgress, ProgressStep, ProgressStepKind, ProgressStepStatus } from "../../lib/progress/model.js";
import { transcriptOf, useChatStore, type ToolTrace } from "../../store/chat.js";
import type { Message } from "@heming/shared";
import { STEP_TONES, formatDuration } from "../progress/status.js";
import { FOCUS_RING_TIGHT } from "../../lib/a11y/focus.js";
import { formatSeconds } from "../../lib/agentRuntime/turnProgress.js";
import { EmptyState } from "../ui/EmptyState.js";
import { Button } from "../ui/Button.js";
import { ChevronIcon, SearchIcon, WorkflowIcon, XIcon } from "../icons.js";

/**
 * 「轨迹」页签（d.351，按 DSH 的轨迹 ledger 重做）。
 *
 * 旧版只画**本轮**：进度模型只描述正在跑的这一次，所以翻回上一轮就什么都看不到。
 * DSH 的轨迹页是**整段会话**的账本：按轮分组、每轮里列出步骤（用户说了什么、
 * 模型想了什么、调了什么工具、得了什么结果、最后答了什么），再配一条时间线与工具栏。
 *
 * 这里的数据有两条来源，合并规则：
 * - 历史：`messages` 里的 `transcript.steps`（d.350 起按「想—做—想」交错记录），
 *   旧消息没有 steps 就退化成「一段思考 + 工具列表」，不假装有顺序；
 * - 当前轮：`progress.steps`（正在跑的那一刻还没有收口成消息）。
 * 两处都不编时间戳：没有 `startedAt/endedAt` 就显示「—」，时间线按等宽分段。
 */

/** 行类别：比步骤模型多出「用户」——账本里没有这一行就不知道每轮从哪开始。 */
type LedgerKind = ProgressStepKind | "user";

const KIND_LABELS: Record<LedgerKind, string> = {
  user: "用户",
  think: "思考",
  tool: "工具",
  confirm: "确认",
  answer: "回答",
};

/** 类别 chip（UPG-CHAT-BADGE-013）：22px/6px/13px·500 的语义胶囊，替代 16px 小方框。 */
function kindClass(kind: LedgerKind): string {
  if (kind === "tool") return "ui-chip ui-chip--warn";
  if (kind === "user") return "ui-chip ui-chip--accent";
  if (kind === "confirm") return "ui-chip ui-chip--plain";
  return "ui-chip ui-chip--plain";
}

/** 一行账本。 */
interface LedgerRow {
  id: string;
  kind: LedgerKind;
  label: string;
  detail?: string;
  status: ProgressStepStatus;
  startedAt?: number;
  endedAt?: number;
  /** 工具参数与结果全文（展开时看）。 */
  args?: string;
  result?: string;
  /** 思考/回答的全文（展开时看）。 */
  text?: string;
}

interface LedgerTurn {
  index: number;
  steps: LedgerRow[];
  running: boolean;
}

function oneLine(text: string, max = 90): string {
  const flat = text.replace(/\s+/g, " ").trim();
  const points = [...flat];
  if (points.length <= max) return flat;
  // d.412 回归：按码点截断，避免把 emoji 代理对劈成落单代理。
  return `${points.slice(0, max - 1).join("")}…`;
}

function msOf(row: { startedAt?: number; endedAt?: number }): number | null {
  if (row.startedAt === undefined || row.endedAt === undefined) return null;
  return Math.max(0, row.endedAt - row.startedAt);
}

function statusOfTool(tool: ToolTrace): ProgressStepStatus {
  return tool.status;
}

/** 历史消息 → 账本行。空消息也要留一行，否则那一轮会凭空消失。 */
function rowsOfMessage(message: Message, index: number): LedgerRow[] {
  const transcript = transcriptOf(message);
  const text = message.payload?.text ?? "";
  if (message.senderType === "user") {
    return [
      {
        id: `u-${message.id}`,
        kind: "user",
        label: oneLine(text, 120) || "（空消息）",
        status: "ok",
        text,
        startedAt: Date.parse(message.createdAt) || undefined,
      },
    ];
  }
  const rows: LedgerRow[] = [];
  const toolsById = new Map((transcript?.tools ?? []).map((tool) => [tool.id, tool]));
  const steps = transcript?.steps ?? [];
  if (steps.length > 0) {
    for (const [i, step] of steps.entries()) {
      const tool = step.kind === "tool" && step.toolId ? toolsById.get(step.toolId) : undefined;
      rows.push({
        id: `h-${message.id}-${i}`,
        kind: step.kind,
        label: tool ? `调用 ${tool.name}` : step.kind === "think" ? "思考" : oneLine(step.text ?? "", 90) || KIND_LABELS[step.kind],
        detail: step.kind === "think" ? oneLine(step.text ?? "") : tool?.result ? oneLine(tool.result) : undefined,
        status: tool ? statusOfTool(tool) : "ok",
        startedAt: tool?.startedAt,
        endedAt: tool?.endedAt,
        args: tool?.args,
        result: tool?.result,
        text: step.text,
      });
    }
  } else {
    // 旧消息：没有分步记录，只还原「思考 + 工具」的粗粒度事实。
    if (transcript?.thinking) {
      rows.push({
        id: `h-${message.id}-think`,
        kind: "think",
        label: "思考",
        detail: oneLine(transcript.thinking),
        status: "ok",
        text: transcript.thinking,
      });
    }
    for (const tool of transcript?.tools ?? []) {
      rows.push({
        id: `h-${message.id}-${tool.id}`,
        kind: "tool",
        label: `调用 ${tool.name}`,
        detail: tool.result ? oneLine(tool.result) : undefined,
        status: statusOfTool(tool),
        startedAt: tool.startedAt,
        endedAt: tool.endedAt,
        args: tool.args,
        result: tool.result,
      });
    }
  }
  if (text.trim().length > 0) {
    rows.push({
      id: `h-${message.id}-answer-${index}`,
      kind: "answer",
      label: oneLine(text, 120),
      status: "ok",
      text,
    });
  }
  return rows;
}

/** 正在跑的那一轮 → 账本行。 */
function rowsOfProgress(progress: ConversationProgress): LedgerRow[] {
  const toolsById = new Map(progress.tools.map((tool) => [tool.id, tool]));
  return progress.steps.map((step: ProgressStep, i) => {
    const tool = toolsById.get(step.id);
    return {
      id: `live-${i}-${step.id}`,
      kind: step.kind,
      label: step.label,
      detail: step.detail,
      status: step.status,
      startedAt: step.startedAt,
      endedAt: step.endedAt,
      args: tool?.args,
      result: tool?.result,
      text: step.kind === "think" ? progress.thinking : undefined,
    };
  });
}

/** 会话 → 轮（用户消息开新轮；连续 agent 消息归入当前轮）。 */
function buildTurns(messages: Message[], live: ConversationProgress | null): LedgerTurn[] {
  const turns: LedgerTurn[] = [];
  let current: LedgerTurn | null = null;
  for (const [index, message] of messages.entries()) {
    const rows = rowsOfMessage(message, index);
    if (message.senderType === "user") {
      if (current && current.steps.length > 0) turns.push(current);
      current = { index: turns.length + 1, steps: [...rows], running: false };
      continue;
    }
    if (!current) current = { index: turns.length + 1, steps: [], running: false };
    current.steps.push(...rows);
  }
  if (current && current.steps.length > 0) turns.push(current);
  if (live) {
    const liveRows = rowsOfProgress(live);
    if (liveRows.length > 0) {
      const last = turns[turns.length - 1];
      if (last && last.steps.length > 0) {
        last.steps.push(...liveRows);
        last.running = !live.hasData ? false : live.phase !== "done";
      } else {
        turns.push({ index: turns.length + 1, steps: liveRows, running: live.phase !== "done" });
      }
    }
  }
  return turns;
}

/** 时间线：一轮一根条，段宽按耗时比例；没有时间戳就等宽。 */
/** d.401：这一轮花了多久——只算同时有起止的行，别把 createdAt 当结束时间。 */
function turnDuration(turn: LedgerTurn): string | null {
  let first = Number.POSITIVE_INFINITY;
  let last = 0;
  for (const row of turn.steps) {
    if (row.startedAt === undefined || row.endedAt === undefined) continue;
    first = Math.min(first, row.startedAt);
    last = Math.max(last, row.endedAt);
  }
  if (!Number.isFinite(first) || last <= first) return null;
  return formatDuration(last - first);
}

function Timeline({
  turns,
  selected,
  onSelect,
  equal,
}: {
  turns: LedgerTurn[];
  selected: number | null;
  onSelect: (index: number) => void;
  equal: boolean;
}) {
  return (
    /* UPG-CHAT-DESIGN-012：旧实现给整条时间线挂了 aria-hidden="true" 且按钮 tabIndex={-1}，
       键盘与读屏用户完全按不到轮次。改成 role="toolbar"，每个轮次是可 Tab 的
       aria-pressed 切换键（32px 命中 + 焦点环）。 */
    <div
      role="toolbar"
      aria-label="轮次时间线"
      className="mb-3 flex items-end gap-1.5"
      data-testid="trajectory-timeline"
    >
      {turns.map((turn) => {
        // d.412 回归：无时间戳时 durations 全是 0，宽度会都塌到 0.5%，时间线几乎全空。
        // 文档承诺「没有时间戳就按等宽分段」，因此全部为 0 时也切成等宽。
        const measured = turn.steps.map((row) => (equal ? 1 : (msOf(row) ?? 0)));
        const useEqual = equal || measured.every((value) => value === 0);
        const durations = useEqual ? turn.steps.map(() => 1) : measured;
        const total = durations.reduce((sum, value) => sum + value, 0) || turn.steps.length || 1;
        return (
          <button
            key={turn.index}
            type="button"
            aria-pressed={selected === turn.index}
            onClick={() => onSelect(turn.index)}
            title={`第 ${turn.index} 轮 · ${turn.steps.length} 步`}
            className={`group flex min-h-8 min-w-0 flex-1 flex-col justify-end gap-1 rounded-md p-1 text-left transition-colors duration-fast motion-reduce:transition-none ${FOCUS_RING_TIGHT} ${
              selected === turn.index ? "bg-subtle-2" : "hover:bg-subtle"
            }`}
          >
            <span className="flex h-2 w-full overflow-hidden rounded-full bg-subtle-3">
              {turn.steps.map((row, i) => {
                const width = ((durations[i] ?? 0) / total) * 100;
                const tone =
                  row.kind === "tool"
                    ? "bg-warn"
                    : row.kind === "user"
                      ? "bg-accent"
                      : row.kind === "confirm"
                        ? "bg-line-strong"
                        : "bg-muted/50";
                return <span key={row.id} className={`${tone} h-full`} style={{ width: `${Math.max(width, 0.5)}%` }} />;
              })}
            </span>
            <span className="truncate text-ui-sm leading-4 tabular-nums text-muted">第 {turn.index} 轮</span>
          </button>
        );
      })}
    </div>
  );
}

export function TrajectoryView({
  progress,
  conversationId,
}: {
  progress: ConversationProgress;
  /** 会话 id：轨迹按整段会话铺，不只是当前轮。 */
  conversationId?: string | null;
}) {
  const messages = useChatStore((s) => (conversationId ? s.messages[conversationId] : undefined)) ?? [];
  const [query, setQuery] = useState("");
  const [collapsed, setCollapsed] = useState<ReadonlySet<number>>(new Set());
  const [selectedTurn, setSelectedTurn] = useState<number | null>(null);
  const [equal, setEqual] = useState(false);
  /** d.404：只看没成的步——排查「这轮为什么慢/为什么错」时，正常步都是噪音。 */
  const [onlyFailed, setOnlyFailed] = useState(false);
  const [openRow, setOpenRow] = useState<string | null>(null);

  const live = progress.hasData ? progress : null;
  const turns = useMemo(() => buildTurns(messages, live), [messages, live]);
  const allSteps = useMemo(() => turns.flatMap((turn) => turn.steps), [turns]);
  const toolCalls = allSteps.filter((row) => row.kind === "tool").length;
  // d.381：把「工具一共干了多久 / 整段对话跨了多久」也摆出来。上一轮小结（d.380）只看得到最近一轮，
  // 这里看得到整段会话；两者都以各步的起止时间为准，没有时间戳的老消息不编。
  const toolMs = allSteps.reduce((sum, row) => (row.kind === "tool" ? sum + (msOf(row) ?? 0) : sum), 0);
  const spanMs = (() => {
    let first: number | null = null;
    let last: number | null = null;
    for (const row of allSteps) {
      // 只按「有起止两端的步骤」算：用户消息、思考段、正在跑的那一步都只有起点或都没有，
      // 拿它们参与会算出荒唐的数字（刚发的消息与十分钟前的工具之间差了好几天）。
      if (row.startedAt === undefined || row.endedAt === undefined) continue;
      if (first === null || row.startedAt < first) first = row.startedAt;
      if (last === null || row.endedAt > last) last = row.endedAt;
    }
    return first !== null && last !== null && last > first ? last - first : 0;
  })();

  const needle = query.trim().toLowerCase();
  const visibleTurns = useMemo(() => {
    return turns
      .map((turn) => {
        if (selectedTurn !== null && turn.index !== selectedTurn) return null;
        const matched = (row: LedgerRow) =>
          (!onlyFailed || row.status === "error" || row.status === "denied") &&
          (!needle ||
            [row.label, row.detail ?? "", row.args ?? "", row.result ?? "", row.text ?? ""]
              .join("\n")
              .toLowerCase()
              .includes(needle));
        const steps = needle || onlyFailed ? turn.steps.filter(matched) : turn.steps;
        return steps.length > 0 ? { ...turn, steps } : null;
      })
      .filter((turn): turn is LedgerTurn => turn !== null);
  }, [turns, needle, selectedTurn, onlyFailed]);

  const failedSteps = allSteps.filter((row) => row.status === "error" || row.status === "denied").length;
  const filtering = needle.length > 0 || selectedTurn !== null || onlyFailed;
  const visibleCount = visibleTurns.reduce((sum, turn) => sum + turn.steps.length, 0);

  if (turns.length === 0) {
    return (
      <section aria-label="会话轨迹" data-view-panel="trail">
        <h3 className="ui-section-title mb-3">轨迹</h3>
        <EmptyState
          icon={<WorkflowIcon width={24} height={24} />}
          titleAs="h2"
          title="还没有轨迹"
          desc="发送一条消息后，用户输入、思考、工具调用与回答会按轮记在这里。"
          framed
        />
      </section>
    );
  }

  return (
    <section aria-label="会话轨迹" data-view-panel="trail">
      <div className="mb-3 flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="ui-section-title">轨迹</h3>
        <p className="text-ui-sm tabular-nums text-muted" data-testid="trajectory-summary">
          {turns.length} 轮 · {allSteps.length} 步
          {toolCalls > 0 ? ` · ${toolCalls} 次工具调用` : ""}
          {toolMs >= 500 ? ` · 工具 ${formatSeconds(toolMs)}` : ""}
          {spanMs >= 1000 ? ` · 全程 ${formatSeconds(spanMs)}` : ""}
        </p>
      </div>

      {/* 工具栏（DSH 的 TrajectoryToolbar）：搜索、折叠全部轮次、时长/等宽。
          UPG-CHAT-SELECT-011：搜索走 .ui-search（36px + 放大镜 + 清空键），
          「失败」是筛选开关走 .ui-filter-chip（aria-pressed 有实心强调色），
          时长/等宽是二选一（不是开关）走 .ui-segment-group——三种语义三种控件，
          不再让四个开关共用同一个 28px 展示胶囊。 */}
      <div role="toolbar" aria-label="轨迹工具栏" className="mb-2 flex flex-wrap items-center gap-2">
        <div className="ui-search w-64 shrink-0">
          <SearchIcon className="ui-search-icon" width={14} height={14} aria-hidden="true" />
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            aria-label="搜索轨迹"
            placeholder="搜索步骤、工具、参数或结果"
            className="ui-input text-ui-sm"
            autoComplete="off"
            spellCheck={false}
          />
          {query ? (
            <button
              type="button"
              onClick={() => setQuery("")}
              aria-label="清空轨迹搜索"
              className="ui-search-clear"
            >
              <XIcon width={14} height={14} aria-hidden="true" />
            </button>
          ) : null}
        </div>
        <button
          type="button"
          aria-pressed={onlyFailed}
          onClick={() => setOnlyFailed((value) => !value)}
          disabled={failedSteps === 0}
          title={failedSteps === 0 ? "这段对话里没有被拒或报错的步骤" : "只看没成的步骤"}
          className="ui-filter-chip disabled:opacity-50"
        >
          失败 {failedSteps}
        </button>
        <button
          type="button"
          aria-pressed={collapsed.size > 0 && visibleTurns.every((turn) => collapsed.has(turn.index))}
          onClick={() => {
            setCollapsed((current) => {
              const allCollapsed = visibleTurns.every((turn) => current.has(turn.index));
              const next = new Set(current);
              for (const turn of visibleTurns) {
                if (allCollapsed) next.delete(turn.index);
                else next.add(turn.index);
              }
              return next;
            });
          }}
          className="ui-filter-chip"
        >
          {collapsed.size > 0 && visibleTurns.every((turn) => collapsed.has(turn.index)) ? "展开轮次" : "折叠轮次"}
        </button>
        <span role="group" aria-label="时长显示方式" className="ui-segment-group shrink-0">
          <button type="button" aria-pressed={!equal} onClick={() => setEqual(false)} className="ui-segment">
            时长
          </button>
          <button type="button" aria-pressed={equal} onClick={() => setEqual(true)} className="ui-segment">
            等宽
          </button>
        </span>
        {selectedTurn !== null ? (
          <Button type="button" size="sm" variant="ghost" onClick={() => setSelectedTurn(null)}>
            看全部轮次
          </Button>
        ) : null}
        {filtering ? (
          <span className="text-ui-sm tabular-nums text-muted" data-testid="trajectory-filter-count">
            {visibleCount} / {allSteps.length} 步
          </span>
        ) : null}
      </div>

      <Timeline turns={visibleTurns} selected={selectedTurn} onSelect={(index) => setSelectedTurn((current) => (current === index ? null : index))} equal={equal} />

      <div className="ui-traj overflow-hidden rounded-lg border border-line-soft">
        <table className="ui-traj-table w-full border-collapse text-ui-sm">
          <caption className="sr-only">按轮分组的会话轨迹：步骤、类型、内容、状态与耗时</caption>
          <thead>
            <tr className="border-b border-line-soft bg-subtle text-left text-ui-sm text-muted">
              <th scope="col" className="ui-traj-step whitespace-nowrap py-1.5 pl-3 font-medium">步</th>
              <th scope="col" className="ui-traj-kind whitespace-nowrap py-1.5 font-medium">类型</th>
              <th scope="col" className="ui-traj-content py-1.5 font-medium">内容</th>
              <th scope="col" className="ui-traj-status whitespace-nowrap py-1.5 font-medium">状态</th>
              <th scope="col" className="ui-traj-duration whitespace-nowrap py-1.5 pr-3 font-medium">耗时</th>
            </tr>
          </thead>
          <tbody>
            {visibleTurns.map((turn) => {
              const isCollapsed = collapsed.has(turn.index);
              return [
                <tr key={`turn-${turn.index}`} className="border-b border-line-soft bg-subtle/60">
                  <th colSpan={5} scope="rowgroup" className="py-1.5 pl-3 pr-3 text-left font-normal">
                    <button
                      type="button"
                      aria-expanded={!isCollapsed}
                      onClick={() =>
                        setCollapsed((current) => {
                          const next = new Set(current);
                          if (next.has(turn.index)) next.delete(turn.index);
                          else next.add(turn.index);
                          return next;
                        })
                      }
                      className="flex w-full items-baseline gap-2 text-left"
                    >
                      <ChevronIcon
                        width={14}
                        height={14}
                        aria-hidden="true"
                        className={`shrink-0 text-muted transition-transform duration-fast ${isCollapsed ? "" : "rotate-90"}`}
                      />
                      <span className="text-ui-sm font-medium text-ink">第 {turn.index} 轮</span>
                      <span className="text-ui-sm tabular-nums text-muted">
                        {turn.steps.length} 步
                        {turnDuration(turn) ? ` · ${turnDuration(turn)}` : ""}
                        {turn.running ? " · 进行中" : ""}
                      </span>
                    </button>
                  </th>
                </tr>,
                isCollapsed ? (
                  <tr key={`collapsed-${turn.index}`} className="border-b border-line-soft">
                    <td colSpan={5} className="py-1.5 pl-3 pr-3 text-ui-sm text-muted">
                      本轮已折叠：点上面的「展开轮次」展开 {turn.steps.length} 步。
                    </td>
                  </tr>
                ) : (
                  turn.steps.map((row, i) => {
                    const tone = STEP_TONES[row.status];
                    const ms = msOf(row);
                    const duration = ms !== null ? formatDuration(ms) : "—";
                    const expanded = openRow === row.id;
                    const expandable = Boolean(row.args || row.result || row.text || row.detail);
                    return [
                      <tr
                        key={row.id}
                        className="ui-traj-row border-b border-line-soft align-baseline last:border-b-0 hover:bg-subtle"
                      >
                        <td className="ui-traj-step py-1.5 pl-3 text-ui-sm tabular-nums text-muted">#{i + 1}</td>
                        <td className="ui-traj-kind py-1.5">
                          <span className={kindClass(row.kind)}>
                            {KIND_LABELS[row.kind]}
                          </span>
                        </td>
                        <td className="ui-traj-content min-w-0 py-1.5 pr-2">
                          {expandable ? (
                            /* UPG-CHAT-BUTTON-015：展开只由这一颗按钮触发——
                               原来行上还有一层 onClick，按钮里再 stopPropagation，
                               形成「嵌套可点区域」，键盘与读屏都读不出到底点的是谁。 */
                            <button
                              type="button"
                              aria-expanded={expanded}
                              data-testid="trajectory-row-toggle"
                              title={`${row.label}（回车可展开）`}
                              onClick={() => setOpenRow(expanded ? null : row.id)}
                              className={`ui-hit flex w-full items-center gap-1.5 text-left text-ink ${FOCUS_RING_TIGHT}`}
                            >
                              <ChevronIcon
                                width={14}
                                height={14}
                                aria-hidden="true"
                                className={`shrink-0 text-muted transition-transform duration-fast motion-reduce:transition-none ${expanded ? "rotate-90" : ""}`}
                              />
                              <span className="min-w-0 flex-1 truncate">{row.label}</span>
                            </button>
                          ) : (
                            <span className="block truncate text-ink" title={row.label}>
                              {row.label}
                            </span>
                          )}
                          {row.detail ? (
                            <span className="mt-0.5 block truncate text-ui-sm text-muted" title={row.detail}>
                              {row.detail}
                            </span>
                          ) : null}
                        </td>
                        <td className={`ui-traj-status whitespace-nowrap py-1.5 text-ui-sm ${tone.text}`}>{tone.label}</td>
                        <td className="ui-traj-duration whitespace-nowrap py-1.5 pr-3 text-right text-ui-sm tabular-nums text-muted">
                          {duration ?? "—"}
                        </td>
                      </tr>,
                      expanded && expandable ? (
                        <tr key={`${row.id}-detail`} className="border-b border-line-soft bg-subtle/40">
                          <td colSpan={5} className="px-3 py-2">
                            {row.args ? (
                              <div className="mb-1">
                                <span className="text-ui-sm text-muted">参数</span>
                                <pre className="mt-0.5 max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-md border border-line-soft bg-surface p-2 text-ui-sm leading-5 text-ink">
                                  {row.args}
                                </pre>
                              </div>
                            ) : null}
                            {row.result ? (
                              <div>
                                <span className="text-ui-sm text-muted">结果</span>
                                <pre className="mt-0.5 max-h-52 overflow-auto whitespace-pre-wrap break-words rounded-md border border-line-soft bg-surface p-2 text-ui-sm leading-5 text-ink">
                                  {row.result}
                                </pre>
                              </div>
                            ) : null}
                            {!row.result && (row.text || row.detail) ? (
                              <p className="whitespace-pre-wrap break-words text-ui-sm leading-5 text-ink">
                                {row.text ?? row.detail}
                              </p>
                            ) : null}
                          </td>
                        </tr>
                      ) : null,
                    ];
                  })
                ),
              ];
            })}
          </tbody>
        </table>
      </div>

      {visibleTurns.length === 0 ? (
        <p className="mt-3 text-ui-sm text-muted" data-testid="trajectory-no-match">
          {onlyFailed && !needle
            ? "这段会话里没有被拒或报错的步骤：再点一次「失败」取消筛选。"
            : "没有匹配的步骤：换个关键词，或清掉筛选看回整段会话。"}
        </p>
      ) : null}
    </section>
  );
}








