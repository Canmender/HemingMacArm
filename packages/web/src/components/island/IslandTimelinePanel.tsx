/**
 * 方案 2 · 极简时间轴面板（灵动岛中岛展开态）：
 * - 顶部日期切换 + 多团队范围过滤（全部 / 仅当前空间）+ 近 30 天同步 / 导入课表 / 新建；
 * - 置顶 DDL 条 + 纵向极简时间轴（课表底块 / 会议实心块 / 空闲时段 / 当前时间红线 / 冲突标记）；
 * - 支持一键「转看板」创建关联卡片，以及底部「AI 待确认收件箱」逐条采纳或忽略。
 */

import { useEffect, useMemo, useState, type DragEvent as ReactDragEvent } from "react";
import {
  normalizeScheduleInvolvement,
  resolveScheduleCategory,
  type ScheduleCategory,
  type ScheduleInvolvement,
  type ScheduleKind,
} from "../../lib/blueprint/scheduleEngine.js";
import type { PipelineProgressState } from "../../store/pipelineProcess.js";
import { useLlmStore } from "../../store/llm.js";
import { useTeamAvailabilityStore } from "../../store/teamAvailability.js";
import { hasUserAiProfile, useUserProfileStore } from "../../store/userProfile.js";
import { computeTeachingWeek } from "../../lib/timetable/weeks.js";
import {
  computeFreeGaps,
  formatClock,
  formatDateHeading,
  SCHEDULE_CARD_DRAG_MIME,
  selectDayTimeline,
  shiftDateKey,
  toLocalDateKey,
  useScheduleStore,
  type TimelineEvent,
} from "../../store/schedule.js";

const WEEKDAY_SHORT = ["一", "二", "三", "四", "五", "六", "日"] as const;

function parseDateKeyLocal(dateKey: string): Date {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateKey);
  if (!m) return new Date();
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12, 0, 0, 0);
}

function buildWeekDays(anchorKey: string): Array<{ dateKey: string; weekday: string; dayNum: number }> {
  const d = parseDateKeyLocal(anchorKey);
  // 周一为一周第一天
  const offsetFromMonday = (d.getDay() + 6) % 7;
  const mondayKey = shiftDateKey(anchorKey, -offsetFromMonday);
  return WEEKDAY_SHORT.map((weekday, idx) => {
    const dk = shiftDateKey(mondayKey, idx);
    const dayNum = Number(dk.slice(8, 10));
    return { dateKey: dk, weekday, dayNum };
  });
}

function buildMonthGrid(year: number, month0: number): Array<{ dateKey: string; dayNum: number; inMonth: boolean }> {
  const first = new Date(year, month0, 1, 12, 0, 0, 0);
  const lead = (first.getDay() + 6) % 7;
  const startKey = shiftDateKey(toLocalDateKey(first.getTime()), -lead);
  const daysInMonth = new Date(year, month0 + 1, 0).getDate();
  const totalCells = lead + daysInMonth > 35 ? 42 : 35;
  const targetPrefix = `${year}-${String(month0 + 1).padStart(2, "0")}-`;
  const cells: Array<{ dateKey: string; dayNum: number; inMonth: boolean }> = [];
  for (let i = 0; i < totalCells; i += 1) {
    const dk = shiftDateKey(startKey, i);
    cells.push({
      dateKey: dk,
      dayNum: Number(dk.slice(8, 10)),
      inMonth: dk.startsWith(targetPrefix),
    });
  }
  return cells;
}

export interface IslandTimelinePanelProps {
  activeScope: "personal" | "team";
  activeTeamId: string;
  activeTeamName: string;
  nowMs: number;
  syncing: boolean;
  lastSyncedLabel: string | null;
  pipelineProgress: PipelineProgressState | null;
  processModalOpen: boolean;
  processStepsCount: number;
  onSyncRecent: (options?: { silent?: boolean; forceFull?: boolean }) => Promise<void>;
  onImportTimetable: (rawText: string) => Promise<void>;
  onOpenTimetableModal?: () => void;
  onOpenProcessModal: () => void;
  onSendToBoard?: (event: TimelineEvent) => Promise<void>;
}

function formatDuration(min: number): string {
  const h = Math.floor(min / 60);
  const m = min % 60;
  if (h > 0 && m > 0) return `${h}h ${m}m`;
  if (h > 0) return `${h}h`;
  return `${m}m`;
}

function kindBadgeLabel(kind: ScheduleKind): string {
  if (kind === "course_anchor") return "课表";
  if (kind === "fixed_event") return "日程";
  if (kind === "deadline") return "DDL";
  return "待办";
}

function involvementBadgeLabel(involvement: ScheduleInvolvement | undefined, assignee?: string): string {
  const norm = normalizeScheduleInvolvement(involvement);
  if (norm === "signup") return assignee ? `需报名·${assignee}` : "需报名";
  if (norm === "delegate") return assignee ? `派给:${assignee}` : "指派他人";
  return "本人";
}

export function IslandTimelinePanel({
  activeScope,
  activeTeamId,
  nowMs,
  syncing,
  lastSyncedLabel,
  pipelineProgress,
  processModalOpen,
  processStepsCount,
  onSyncRecent,
  onImportTimetable,
  onOpenTimetableModal,
  onOpenProcessModal,
}: IslandTimelinePanelProps) {
  const events = useScheduleStore((s) => s.events);
  const selectedDateKey = useScheduleStore((s) => s.selectedDateKey);
  const semesterConfig = useScheduleStore((s) => s.semesterConfig);
  const scopeFilter = useScheduleStore((s) => s.scopeFilter);
  const scheduleModelId = useScheduleStore((s) => s.scheduleModelId);
  const lastSyncCursorTs = useScheduleStore((s) => s.lastSyncCursorTs);
  const autoSyncIntervalMin = useScheduleStore((s) => s.autoSyncIntervalMin);
  const autoSyncDailyTime = useScheduleStore((s) => s.autoSyncDailyTime);
  const setSelectedDateKey = useScheduleStore((s) => s.setSelectedDateKey);
  const setScheduleModelId = useScheduleStore((s) => s.setScheduleModelId);
  const setAutoSyncIntervalMin = useScheduleStore((s) => s.setAutoSyncIntervalMin);
  const setAutoSyncDailyTime = useScheduleStore((s) => s.setAutoSyncDailyTime);
  const llmModels = useLlmStore((s) => s.models);
  const effectiveScheduleModelId =
    (scheduleModelId && llmModels.some((m) => m.id === scheduleModelId)
      ? scheduleModelId
      : llmModels[0]?.id) ?? "";
  const acceptPending = useScheduleStore((s) => s.acceptPending);
  const acceptAllPending = useScheduleStore((s) => s.acceptAllPending);
  const dismissPending = useScheduleStore((s) => s.dismissPending);
  const addManualEvent = useScheduleStore((s) => s.addManualEvent);
  const toggleDone = useScheduleStore((s) => s.toggleDone);
  const removeEvent = useScheduleStore((s) => s.removeEvent);
  const busySyncStatus = useTeamAvailabilityStore((s) => s.syncStatus);

  const [addOpen, setAddOpen] = useState(false);
  const [timetableOpen, setTimetableOpen] = useState(false);
  const [profileOpen, setProfileOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [calendarOpen, setCalendarOpen] = useState(false);
  const [monthExpanded, setMonthExpanded] = useState(false);
  const [calMonth, setCalMonth] = useState<{ year: number; month0: number }>(() => {
    const d = parseDateKeyLocal(selectedDateKey);
    return { year: d.getFullYear(), month0: d.getMonth() };
  });
  const [timetableText, setTimetableText] = useState("");
  const [draftCategory, setDraftCategory] = useState<ScheduleCategory>("schedule");
  const [draftTitle, setDraftTitle] = useState("");
  const [draftTime, setDraftTime] = useState("14:30");
  const [draftDuration, setDraftDuration] = useState(60);
  const [draftKind, setDraftKind] = useState<ScheduleKind>("fixed_event");

  const startScheduleDrag = (event: ReactDragEvent<HTMLElement>, item: TimelineEvent) => {
    if (!event.dataTransfer) return;
    event.dataTransfer.setData(SCHEDULE_CARD_DRAG_MIME, JSON.stringify(item));
    event.dataTransfer.setData("text/plain", item.title);
    event.dataTransfer.effectAllowed = "copy";
  };

  const userProfile = useUserProfileStore((s) => s.profile);
  const updateUserProfile = useUserProfileStore((s) => s.updateProfile);
  const resetUserProfile = useUserProfileStore((s) => s.resetProfile);
  const profileConfigured = hasUserAiProfile(userProfile);
  const [profileName, setProfileName] = useState(userProfile.name);
  const [profileIdentity, setProfileIdentity] = useState(userProfile.identity);
  const [profileJobTitle, setProfileJobTitle] = useState(userProfile.jobTitle);
  const [profilePrompt, setProfilePrompt] = useState(userProfile.customPrompt);

  useEffect(() => {
    setProfileName(userProfile.name);
    setProfileIdentity(userProfile.identity);
    setProfileJobTitle(userProfile.jobTitle);
    setProfilePrompt(userProfile.customPrompt);
  }, [userProfile]);

  const todayKey = useMemo(() => toLocalDateKey(nowMs), [nowMs]);
  const isToday = selectedDateKey === todayKey;

  // 键盘快捷键：← / → 切换前/后一天，T 一键回今天
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT" || target.isContentEditable)) {
        return;
      }
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (event.key === "ArrowLeft") {
        event.preventDefault();
        setSelectedDateKey(shiftDateKey(selectedDateKey, -1));
      } else if (event.key === "ArrowRight") {
        event.preventDefault();
        setSelectedDateKey(shiftDateKey(selectedDateKey, 1));
      } else if (event.key === "t" || event.key === "T") {
        event.preventDefault();
        setSelectedDateKey(todayKey);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [selectedDateKey, setSelectedDateKey, todayKey]);

  // 统计每个日期的个人日程圆点与明细列表（大月历视图直接展示日程条）
  const { dayEventStats, dayEventsMap } = useMemo(() => {
    const stats = new Map<string, { total: number; urgent: number }>();
    const listMap = new Map<string, TimelineEvent[]>();
    for (const ev of events) {
      if (ev.scope !== "personal") continue;
      const dk = toLocalDateKey(ev.startAtMs);
      let arr = listMap.get(dk);
      if (!arr) {
        arr = [];
        listMap.set(dk, arr);
      }
      arr.push(ev);
      if (!ev.done) {
        const cur = stats.get(dk) ?? { total: 0, urgent: 0 };
        cur.total += 1;
        if (ev.kind === "deadline" || ev.status === "pending") cur.urgent += 1;
        stats.set(dk, cur);
      }
    }
    for (const arr of listMap.values()) {
      arr.sort((a, b) => a.startAtMs - b.startAtMs);
    }
    return { dayEventStats: stats, dayEventsMap: listMap };
  }, [events]);

  const weekDays = useMemo(() => buildWeekDays(selectedDateKey), [selectedDateKey]);
  const monthGrid = useMemo(() => buildMonthGrid(calMonth.year, calMonth.month0), [calMonth.year, calMonth.month0]);
  const monthPrefix = `${calMonth.year}-${String(calMonth.month0 + 1).padStart(2, "0")}-`;
  const monthTotalCount = useMemo(() => {
    let total = 0;
    for (const [dk, arr] of dayEventsMap.entries()) {
      if (dk.startsWith(monthPrefix)) total += arr.length;
    }
    return total;
  }, [dayEventsMap, monthPrefix]);

  const nextBusyDay = useMemo(() => {
    const futureKeys = [...dayEventStats.keys()].filter((k) => k > selectedDateKey).sort();
    const targetKey = futureKeys[0] ?? [...dayEventStats.keys()].filter((k) => k >= todayKey && k !== selectedDateKey).sort()[0];
    if (!targetKey) return null;
    const count = dayEventStats.get(targetKey)?.total ?? 0;
    return { dateKey: targetKey, count };
  }, [dayEventStats, selectedDateKey, todayKey]);

  const shiftCalMonth = (delta: number) => {
    setCalMonth((prev) => {
      const next = new Date(prev.year, prev.month0 + delta, 1);
      return { year: next.getFullYear(), month0: next.getMonth() };
    });
  };

  const slice = useMemo(
    () => selectDayTimeline(events, selectedDateKey, scopeFilter, activeScope, activeTeamId),
    [events, selectedDateKey, scopeFilter, activeScope, activeTeamId],
  );

  const freeGaps = useMemo(
    () => computeFreeGaps(slice.timedEvents, selectedDateKey),
    [slice.timedEvents, selectedDateKey],
  );

  // 将时间块、空闲时段与当前时间红线按时间顺序交织排布
  const timelineRows = useMemo(() => {
    type Row =
      | { rowType: "event"; ts: number; event: TimelineEvent }
      | { rowType: "gap"; ts: number; startAtMs: number; endAtMs: number; durationMin: number }
      | { rowType: "now"; ts: number };

    const rows: Row[] = slice.timedEvents.map((ev) => ({
      rowType: "event",
      ts: ev.startAtMs,
      event: ev,
    }));
    for (const gap of freeGaps) {
      rows.push({ rowType: "gap", ts: gap.startAtMs, ...gap });
    }
    if (isToday && slice.timedEvents.length > 0) {
      rows.push({ rowType: "now", ts: nowMs });
    }
    rows.sort((a, b) => a.ts - b.ts);
    return rows;
  }, [slice.timedEvents, freeGaps, isToday, nowMs]);

  const submitManual = () => {
    const trimmed = draftTitle.trim();
    if (!trimmed) return;
    const isTodo = draftCategory === "todo";
    const resolvedKind: ScheduleKind = isTodo ? "flexible_task" : "fixed_event";
    addManualEvent({
      title: trimmed,
      dateStr: selectedDateKey,
      startTime: isTodo ? "" : draftTime,
      durationMin: isTodo ? 30 : draftDuration,
      kind: resolvedKind,
      category: draftCategory,
      involvement: "self",
      allDay: isTodo,
      scope: "personal",
    });
    setDraftTitle("");
    setAddOpen(false);
  };

  const saveInlineProfile = () => {
    updateUserProfile({
      name: profileName,
      identity: profileIdentity,
      jobTitle: profileJobTitle,
      customPrompt: profilePrompt,
    });
    setProfileOpen(false);
  };

  const selectedDayEvents = useMemo(
    () => dayEventsMap.get(selectedDateKey) ?? [],
    [dayEventsMap, selectedDateKey],
  );

  return (
    <div
      className={`island-timeline${monthExpanded ? " is-month-expanded" : ""}`}
      data-testid="island-schedule-panel"
    >
      {/* 顶部栏：日期切换 + 整月大展开切换 + 个人日程徽章 */}
      <div className="island-tl-head">
        <div className="island-tl-date-nav">
          {monthExpanded ? (
            <>
              <button
                type="button"
                className="island-tl-nav-btn"
                aria-label="上个月"
                onClick={() => shiftCalMonth(-1)}
              >
                ‹
              </button>
              <span className="island-tl-date-title tabular-nums">
                {calMonth.year}年{calMonth.month0 + 1}月
              </span>
              <button
                type="button"
                className="island-tl-nav-btn"
                aria-label="下个月"
                onClick={() => shiftCalMonth(1)}
              >
                ›
              </button>
              <button
                type="button"
                className="island-tl-today-btn"
                onClick={() => {
                  const d = parseDateKeyLocal(todayKey);
                  setCalMonth({ year: d.getFullYear(), month0: d.getMonth() });
                  setSelectedDateKey(todayKey);
                }}
              >
                回本月
              </button>
              <span className="island-tl-month-stat tabular-nums">本月 {monthTotalCount} 项</span>
            </>
          ) : (
            <>
              <button
                type="button"
                className="island-tl-nav-btn"
                aria-label="前一天"
                title="前一天（←）"
                onClick={() => setSelectedDateKey(shiftDateKey(selectedDateKey, -1))}
              >
                ‹
              </button>
              <button
                type="button"
                className={`island-tl-date-trigger${calendarOpen ? " is-open" : ""}`}
                aria-expanded={calendarOpen}
                aria-label="展开或收起迷你月历"
                onClick={() => {
                  if (!calendarOpen) {
                    const d = parseDateKeyLocal(selectedDateKey);
                    setCalMonth({ year: d.getFullYear(), month0: d.getMonth() });
                  }
                  setCalendarOpen((v) => !v);
                }}
              >
                <span>{formatDateHeading(selectedDateKey, todayKey)}</span>
                <span className="island-tl-caret" aria-hidden="true">{calendarOpen ? "▴" : "▾"}</span>
              </button>
              <button
                type="button"
                className="island-tl-nav-btn"
                aria-label="后一天"
                title="后一天（→）"
                onClick={() => setSelectedDateKey(shiftDateKey(selectedDateKey, 1))}
              >
                ›
              </button>
              {!isToday ? (
                <button
                  type="button"
                  className="island-tl-today-btn"
                  title="回到今天（T）"
                  onClick={() => {
                    setSelectedDateKey(todayKey);
                    setCalendarOpen(false);
                  }}
                >
                  回今天
                </button>
              ) : null}
              {semesterConfig ? (() => {
                const tw = computeTeachingWeek(
                  selectedDateKey,
                  semesterConfig.semesterStartMonday,
                  semesterConfig.totalWeeks,
                );
                return (
                  <button
                    type="button"
                    className={`island-tl-week-badge${tw.inTerm ? " is-in-term" : ""}`}
                    title={`开学第 1 周周一：${semesterConfig.semesterStartMonday}（点此调整首周或管理课表）`}
                    onClick={() => onOpenTimetableModal?.()}
                  >
                    {tw.label} · {tw.parityLabel}
                  </button>
                );
              })() : null}
            </>
          )}
        </div>

        <div className="island-tl-head-right">
          {activeScope === "team" ? (
            <span
              className="island-pill-badge island-pill-badge--ok"
              title="仅上传本人忙碌时段（不含标题内容），供左岛团队空闲时间实时计算"
            >
              {busySyncStatus === "syncing" ? "同步时段中…" : "已脱敏同步团队"}
            </span>
          ) : null}
          <button
            type="button"
            className={`island-tl-expand-btn${monthExpanded ? " is-active" : ""}`}
            aria-expanded={monthExpanded}
            aria-label={monthExpanded ? "收起整月视图" : "大展开查看整月日程"}
            onClick={() => {
              if (!monthExpanded) {
                const d = parseDateKeyLocal(selectedDateKey);
                setCalMonth({ year: d.getFullYear(), month0: d.getMonth() });
                setCalendarOpen(false);
              }
              setMonthExpanded((v) => !v);
            }}
          >
            {monthExpanded ? "收起 ⤡" : "整月 ⤢"}
          </button>
        </div>
      </div>

      {/* 大展开整月视图：左侧完整月历网格（每日直接显示日程条），右侧选中日详情 */}
      {monthExpanded ? (
        <div className="island-tl-month-layout" data-testid="island-schedule-month-view">
          <div className="island-tl-month-board">
            <div className="island-tl-month-wds">
              {WEEKDAY_SHORT.map((w) => (
                <span key={w}>周{w}</span>
              ))}
            </div>
            <div className="island-tl-month-grid">
              {monthGrid.map((cell) => {
                const active = cell.dateKey === selectedDateKey;
                const today = cell.dateKey === todayKey;
                const dayList = dayEventsMap.get(cell.dateKey) ?? [];
                return (
                  <button
                    key={cell.dateKey}
                    type="button"
                    className={`island-tl-month-cell${active ? " is-active" : ""}${today ? " is-today" : ""}${!cell.inMonth ? " is-out" : ""}`}
                    onClick={() => setSelectedDateKey(cell.dateKey)}
                    onDoubleClick={() => {
                      setSelectedDateKey(cell.dateKey);
                      setMonthExpanded(false);
                    }}
                  >
                    <div className="island-tl-month-cell-head">
                      <span className="island-tl-month-daynum tabular-nums">{cell.dayNum}</span>
                      {today ? <span className="island-tl-month-today-tag">今天</span> : null}
                    </div>
                    <div className="island-tl-month-events">
                      {dayList.slice(0, 3).map((ev) => (
                        <span
                          key={ev.id}
                          className={`island-tl-month-chip island-tl-month-chip--${ev.kind}${ev.status === "pending" ? " is-pending" : ""}${ev.done ? " is-done" : ""}`}
                          title={`${formatClock(ev.startAtMs)} ${ev.title}`}
                        >
                          <em className="tabular-nums">{formatClock(ev.startAtMs)}</em>
                          <span>{ev.title}</span>
                        </span>
                      ))}
                      {dayList.length > 3 ? (
                        <span className="island-tl-month-more">+{dayList.length - 3} 更多</span>
                      ) : null}
                    </div>
                  </button>
                );
              })}
            </div>
          </div>

          <aside className="island-tl-month-side" aria-label="选中日期详情">
            <div className="island-tl-month-side-head">
              <div>
                <strong>{formatDateHeading(selectedDateKey, todayKey)}</strong>
                <small>{selectedDayEvents.length > 0 ? `共 ${selectedDayEvents.length} 项日程` : "暂无安排"}</small>
              </div>
              <button
                type="button"
                className="island-link-btn"
                onClick={() => setMonthExpanded(false)}
              >
                日时间轴 →
              </button>
            </div>

            <div className="island-tl-month-side-list">
              {selectedDayEvents.length === 0 ? (
                <div className="island-tl-empty">
                  <p>当天空闲</p>
                  <small>双击任意日期可直接切回该日时间轴</small>
                </div>
              ) : (
                selectedDayEvents.map((ev) => (
                  <div
                    key={ev.id}
                    draggable
                    onDragStart={(e) => startScheduleDrag(e, ev)}
                    title="可拖到画桌生成万能卡片"
                    className={`island-tl-month-side-item island-tl-month-side-item--${ev.kind}${ev.done ? " is-done" : ""}`}
                  >
                    <label className="island-tl-card-main">
                      <input
                        type="checkbox"
                        checked={Boolean(ev.done)}
                        onChange={() => toggleDone(ev.id)}
                      />
                      <span className="island-tl-card-title">{ev.title}</span>
                    </label>
                    <div className="island-tl-month-side-meta">
                      <span className="tabular-nums">
                        {resolveScheduleCategory(ev) === "todo"
                          ? ev.allDay
                            ? "当天待办"
                            : `${formatClock(ev.startAtMs)} 前`
                          : `${formatClock(ev.startAtMs)} - ${formatClock(ev.endAtMs)}`}
                      </span>
                      <span className={`island-tl-kind island-tl-kind--${ev.kind}`}>
                        {ev.status === "pending"
                          ? "待确认"
                          : resolveScheduleCategory(ev) === "todo"
                            ? "待办"
                            : kindBadgeLabel(ev.kind)}
                      </span>
                      {normalizeScheduleInvolvement(ev.involvement) !== "self" ? (
                        <span className={`island-tl-role-tag island-tl-role-tag--${normalizeScheduleInvolvement(ev.involvement)}`}>
                          {involvementBadgeLabel(ev.involvement, ev.assignee)}
                        </span>
                      ) : null}
                      {ev.status === "pending" ? (
                        <button
                          type="button"
                          className="island-tl-accept-btn"
                          onClick={() => acceptPending(ev.id)}
                        >
                          采纳
                        </button>
                      ) : null}
                    </div>
                  </div>
                ))
              )}
            </div>

            <div className="island-tl-month-side-foot">
              <button
                type="button"
                className="island-hero-action"
                disabled={syncing}
                onClick={() => void onSyncRecent()}
              >
                {syncing ? "近30天识别中…" : "同步近30天"}
              </button>
              <button
                type="button"
                className="island-link-btn"
                onClick={() => {
                  setMonthExpanded(false);
                  setAddOpen(true);
                }}
              >
                + 新建日程
              </button>
            </div>
          </aside>
        </div>
      ) : (
        <>

      {/* 7天横向日期条（带日程圆点指示，支持整周翻页） */}
      <div className="island-tl-week-strip" role="tablist" aria-label="本周日期快速切换">
        <button
          type="button"
          className="island-tl-week-arrow"
          aria-label="上一周"
          title="上一周"
          onClick={() => setSelectedDateKey(shiftDateKey(selectedDateKey, -7))}
        >
          «
        </button>
        <div className="island-tl-week-days">
          {weekDays.map((wd) => {
            const active = wd.dateKey === selectedDateKey;
            const today = wd.dateKey === todayKey;
            const stats = dayEventStats.get(wd.dateKey);
            return (
              <button
                key={wd.dateKey}
                type="button"
                role="tab"
                aria-selected={active}
                aria-label={`${wd.dateKey} 周${wd.weekday}${stats ? `，${stats.total} 项日程` : ""}`}
                className={`island-tl-day-pill${active ? " is-active" : ""}${today ? " is-today" : ""}`}
                onClick={() => {
                  setSelectedDateKey(wd.dateKey);
                  setCalendarOpen(false);
                }}
              >
                <span className="island-tl-day-wd">{wd.weekday}</span>
                <span className="island-tl-day-num tabular-nums">{wd.dayNum}</span>
                <span
                  className={`island-tl-day-dot${stats ? (stats.urgent > 0 ? " is-urgent" : " is-normal") : ""}`}
                  aria-hidden="true"
                />
              </button>
            );
          })}
        </div>
        <button
          type="button"
          className="island-tl-week-arrow"
          aria-label="下一周"
          title="下一周"
          onClick={() => setSelectedDateKey(shiftDateKey(selectedDateKey, 7))}
        >
          »
        </button>
      </div>

      {/* 迷你月历弹层（点击日期标题展开，跨周/跨月一键直达） */}
      {calendarOpen ? (
        <div className="island-tl-calendar" role="dialog" aria-label="迷你月历选日">
          <div className="island-tl-cal-head">
            <button type="button" className="island-tl-nav-btn" aria-label="上个月" onClick={() => shiftCalMonth(-1)}>
              ‹
            </button>
            <strong className="tabular-nums">
              {calMonth.year}年{calMonth.month0 + 1}月
            </strong>
            <button type="button" className="island-tl-nav-btn" aria-label="下个月" onClick={() => shiftCalMonth(1)}>
              ›
            </button>
          </div>
          <div className="island-tl-cal-wds">
            {WEEKDAY_SHORT.map((w) => (
              <span key={w}>{w}</span>
            ))}
          </div>
          <div className="island-tl-cal-grid">
            {monthGrid.map((cell) => {
              const active = cell.dateKey === selectedDateKey;
              const today = cell.dateKey === todayKey;
              const stats = dayEventStats.get(cell.dateKey);
              return (
                <button
                  key={cell.dateKey}
                  type="button"
                  className={`island-tl-cal-cell${active ? " is-active" : ""}${today ? " is-today" : ""}${!cell.inMonth ? " is-out" : ""}`}
                  onClick={() => {
                    setSelectedDateKey(cell.dateKey);
                    setCalendarOpen(false);
                  }}
                >
                  <span className="tabular-nums">{cell.dayNum}</span>
                  <span
                    className={`island-tl-day-dot${stats ? (stats.urgent > 0 ? " is-urgent" : " is-normal") : ""}`}
                    aria-hidden="true"
                  />
                </button>
              );
            })}
          </div>
        </div>
      ) : null}

      {/* 动作条：精简高频动作 + 齿轮收拢低频下拉框 */}
      <div className="island-tl-actions">
        <button
          type="button"
          className="island-hero-action"
          disabled={syncing}
          title={lastSyncCursorTs > 0 ? "增量同步最新聊天日程（按住 Shift 点击可全量重扫近30天）" : "同步近30天 QQ/微信日程"}
          onClick={(e) => void onSyncRecent({ forceFull: e.shiftKey })}
        >
          {syncing ? "日程识别中…" : lastSyncCursorTs > 0 ? "增量同步" : "同步近30天"}
        </button>
        <button
          type="button"
          className={`island-tl-capsule-btn${addOpen ? " is-active" : ""}`}
          onClick={() => {
            setAddOpen((v) => !v);
            setTimetableOpen(false);
            setProfileOpen(false);
          }}
        >
          + 新建
        </button>
        <button
          type="button"
          className={`island-tl-capsule-btn${profileOpen ? " is-active" : ""}${profileConfigured ? " is-configured" : ""}`}
          data-testid="island-profile-btn"
          title="自定义我的身份、姓名、职称与补充偏好，随每次识别一起带入"
          onClick={() => {
            setProfileOpen((v) => !v);
            setAddOpen(false);
            setTimetableOpen(false);
          }}
        >
          {profileConfigured
            ? `身份: ${(userProfile.name || userProfile.identity || userProfile.jobTitle || "已设").slice(0, 8)}`
            : "身份/偏好"}
        </button>
        <button
          type="button"
          className={`island-tl-capsule-btn${timetableOpen ? " is-active" : ""}${semesterConfig ? " is-configured" : ""}`}
          data-testid="island-timetable-btn"
          aria-label="导入课表"
          title="导入高校课表或设置教学周"
          onClick={() => {
            if (onOpenTimetableModal) {
              setTimetableOpen(false);
              setAddOpen(false);
              setProfileOpen(false);
              onOpenTimetableModal();
              return;
            }
            setTimetableOpen((v) => !v);
            setAddOpen(false);
            setProfileOpen(false);
          }}
        >
          导入课表
        </button>
        <button
          type="button"
          className={`island-tl-capsule-btn${settingsOpen ? " is-active" : ""}`}
          aria-expanded={settingsOpen}
          aria-label="日程同步设置"
          title="模型选择与后台定时同步设置"
          onClick={() => setSettingsOpen((v) => !v)}
        >
          ⚙ 同步设置
        </button>
        {processStepsCount > 0 ? (
          <button type="button" className="island-link-btn" onClick={onOpenProcessModal}>
            查看过程
          </button>
        ) : null}
        {lastSyncedLabel ? (
          <span className="island-tl-sync-meta">更新于 {lastSyncedLabel}</span>
        ) : null}
      </div>

      {/* 折叠式设置台：模型与后台定时 */}
      {settingsOpen ? (
        <div className="island-tl-settings-bar">
          {llmModels.length > 0 ? (
            <label className="island-tl-setting-field">
              <span>识别模型</span>
              <select
                className="island-tl-model-select"
                aria-label="选择日程识别模型"
                title="选择用于日程识别的模型"
                value={effectiveScheduleModelId}
                disabled={syncing}
                onChange={(e) => setScheduleModelId(e.target.value)}
              >
                {llmModels.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.name || m.id}
                  </option>
                ))}
              </select>
            </label>
          ) : null}
          <label className="island-tl-setting-field">
            <span>自动同步</span>
            <select
              className="island-tl-model-select"
              aria-label="后台定时静默同步"
              title="开启后按固定间隔或每天指定时刻在后台静默增量提取"
              value={String(autoSyncIntervalMin)}
              onChange={(e) => setAutoSyncIntervalMin(Number(e.target.value))}
            >
              <option value="0">定时: 关</option>
              <option value="15">每15分</option>
              <option value="30">每30分</option>
              <option value="60">每60分</option>
              <option value="-1">每天指定</option>
            </select>
          </label>
          {autoSyncIntervalMin === -1 ? (
            <input
              type="time"
              className="island-tl-time-select"
              aria-label="每天定时同步时间"
              title="每天自动静默同步的具体时间"
              value={autoSyncDailyTime}
              onChange={(e) => setAutoSyncDailyTime(e.target.value)}
            />
          ) : null}
        </div>
      ) : null}

      {/* 全天 08:00–22:00 横向密度时间轴 */}
      {(() => {
        const dayStart = parseDateKeyLocal(selectedDateKey);
        dayStart.setHours(8, 0, 0, 0);
        const startMs = dayStart.getTime();
        const spanMs = 14 * 3600_000;
        const nowPct = isToday ? Math.min(100, Math.max(0, ((nowMs - startMs) / spanMs) * 100)) : null;
        return (
          <div className={`island-tl-ruler${isToday ? " is-today" : ""}`} aria-hidden="true">
            <div className="island-tl-ruler-labels tabular-nums">
              <span>08:00</span>
              <span>12:00</span>
              <span className={isToday ? "is-now" : ""}>{isToday ? `现在 ${formatClock(nowMs)}` : "15:00"}</span>
              <span>18:00</span>
              <span>22:00</span>
            </div>
            <div className="island-tl-ruler-track">
              <div className="island-tl-ruler-ticks">
                <i style={{ left: "14.28%" }} />
                <i style={{ left: "28.57%" }} />
                <i style={{ left: "42.85%" }} />
                <i style={{ left: "57.14%" }} />
                <i style={{ left: "71.42%" }} />
                <i style={{ left: "85.71%" }} />
              </div>
              {slice.timedEvents.map((ev) => {
                const left = Math.min(98, Math.max(0, ((ev.startAtMs - startMs) / spanMs) * 100));
                const right = Math.min(100, Math.max(left + 2, ((ev.endAtMs - startMs) / spanMs) * 100));
                const isLive = isToday && !ev.done && nowMs >= ev.startAtMs && nowMs <= ev.endAtMs;
                return (
                  <span
                    key={`r-${ev.id}`}
                    title={`${formatClock(ev.startAtMs)}–${formatClock(ev.endAtMs)} ${ev.title}`}
                    className={`island-tl-ruler-seg island-tl-ruler-seg--${ev.kind}${ev.done ? " is-done" : ""}${isLive ? " is-live" : ""}`}
                    style={{ left: `${left}%`, width: `${Math.max(2, right - left)}%` }}
                  />
                );
              })}
              {nowPct !== null ? (
                <span className="island-tl-ruler-now" style={{ left: `${nowPct}%` }} />
              ) : null}
            </div>
          </div>
        );
      })()}

      {/* 流水线进度条 */}
      {pipelineProgress && !processModalOpen ? (
        <div className="island-tl-progress">
          <div className="island-tl-progress-meta">
            <span>{pipelineProgress.stage}</span>
            <span className="tabular-nums">{pipelineProgress.percent}%</span>
          </div>
          <div
            role="progressbar"
            aria-label="日程同步进度"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={pipelineProgress.percent}
            className="island-tl-progress-track"
          >
            <div
              className="island-tl-progress-bar"
              data-tone={pipelineProgress.tone}
              style={{ width: `${pipelineProgress.percent}%` }}
            />
          </div>
        </div>
      ) : null}

      {/* 内联用户身份与回答偏好表单 */}
      {profileOpen ? (
        <div className="island-tl-form" data-testid="island-profile-form">
          <div className="island-tl-profile-head">
            <strong>我的身份与回答偏好</strong>
            <small>这些信息会随每次识别一起带入，辅助判断本人执行 / 需报名 / 指派他人</small>
          </div>
          <div className="island-tl-profile-grid">
            <input
              type="text"
              value={profileName}
              placeholder="姓名/常用称呼（如：张三）"
              aria-label="姓名或常用称呼"
              onChange={(e) => setProfileName(e.target.value)}
            />
            <input
              type="text"
              value={profileIdentity}
              placeholder="身份/角色（如：班长、研发）"
              aria-label="身份或角色"
              onChange={(e) => setProfileIdentity(e.target.value)}
            />
            <input
              type="text"
              value={profileJobTitle}
              placeholder="职称/职务（如：学习委员、主管）"
              aria-label="职称或职务"
              onChange={(e) => setProfileJobTitle(e.target.value)}
            />
          </div>
          <textarea
            rows={2}
            value={profilePrompt}
            placeholder="补充偏好说明（例如：比赛/活动通知大多需报名或转发全班，学院发给班委的任务由我组织或指派他人）…"
            aria-label="补充偏好说明"
            onChange={(e) => setProfilePrompt(e.target.value)}
          />
          <div className="island-tl-form-row">
            <button type="button" className="island-hero-action" onClick={saveInlineProfile}>
              保存身份
            </button>
            {profileConfigured ? (
              <button
                type="button"
                className="island-tl-mini-btn"
                onClick={() => {
                  resetUserProfile();
                }}
              >
                清空
              </button>
            ) : null}
            <button type="button" className="island-tl-mini-btn" onClick={() => setProfileOpen(false)}>
              收起
            </button>
          </div>
        </div>
      ) : null}

      {/* 内联新建表单（严格区分日程与待办） */}
      {addOpen ? (
        <div className="island-tl-form" data-testid="island-add-form">
          <div className="island-tl-form-row">
            <div className="island-tl-seg" role="radiogroup" aria-label="事项类型">
              <button
                type="button"
                role="radio"
                aria-checked={draftCategory === "schedule"}
                className={`island-tl-seg-btn${draftCategory === "schedule" ? " is-active" : ""}`}
                onClick={() => {
                  setDraftCategory("schedule");
                  setDraftKind("fixed_event");
                }}
              >
                日程（时间段）
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={draftCategory === "todo"}
                className={`island-tl-seg-btn${draftCategory === "todo" ? " is-active" : ""}`}
                onClick={() => {
                  setDraftCategory("todo");
                  setDraftKind("flexible_task");
                }}
              >
                待办（当天事项）
              </button>
            </div>
          </div>
          <input
            type="text"
            value={draftTitle}
            placeholder={
              draftCategory === "todo"
                ? "待办标题（例如：提交实验报告 / 整理会议纪要）…"
                : "日程标题（例如：科研组会 / 下午面试）…"
            }
            onChange={(e) => setDraftTitle(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                submitManual();
              }
            }}
          />
          <div className="island-tl-form-row">
            {draftCategory === "schedule" ? (
              <>
                <input
                  type="time"
                  value={draftTime}
                  onChange={(e) => setDraftTime(e.target.value)}
                  aria-label="开始时间"
                />
                <select
                  value={draftDuration}
                  onChange={(e) => setDraftDuration(Number(e.target.value))}
                  aria-label="预计时长"
                >
                  <option value={30}>30 分钟</option>
                  <option value={60}>1 小时</option>
                  <option value={90}>1.5 小时</option>
                  <option value={120}>2 小时</option>
                </select>
              </>
            ) : null}
            <button type="button" className="island-hero-action" onClick={submitManual}>
              添加
            </button>
          </div>
        </div>
      ) : null}

      {/* 内联课表导入 */}
      {timetableOpen ? (
        <div className="island-tl-form">
          <textarea
            rows={3}
            value={timetableText}
            placeholder="粘贴 WakeUp 课表 JSON / VLM 识别 JSON / .ics 内容…"
            onChange={(e) => setTimetableText(e.target.value)}
          />
          <div className="island-tl-form-row">
            <button
              type="button"
              className="island-hero-action"
              onClick={async () => {
                const raw = timetableText.trim();
                if (!raw) return;
                await onImportTimetable(raw);
                setTimetableText("");
                setTimetableOpen(false);
              }}
            >
              解析并写入时间轴
            </button>
          </div>
        </div>
      ) : null}

      {/* 双栏主体：左栏比例时刻轴 / 右栏今日待办与AI待确认 */}
      <div className={`island-tl-split${slice.todos.length === 0 && slice.pendingAll.length === 0 ? " is-single-col" : ""}`}>
        {/* 左栏：日程时间轴（带纵向比例时刻卡片，可拖到画板） */}
        <div className="island-tl-body island-tl-main-col" data-testid="island-schedule-section">
          {(slice.todos.length > 0 || slice.timedEvents.length > 0) ? (
            <div className="island-tl-section-head">
              <span className="island-tl-section-title">日程时间轴</span>
              <span className="island-tl-section-sub">可拖到画板</span>
              <span className="island-tl-section-count tabular-nums">{slice.timedEvents.length}</span>
            </div>
          ) : null}
          {timelineRows.length === 0 ? (
            slice.todos.length > 0 ? (
              <div className="island-tl-empty-inline">当天暂无固定时间段日程</div>
            ) : (
              <div className="island-tl-empty">
                <p>当天暂无日程与待办</p>
                <small>可点击上方「同步近30天」从微信/QQ 自动提取，或导入高校课表</small>
                {onOpenTimetableModal ? (
                  <button
                    type="button"
                    className="island-tl-jump-btn"
                    onClick={onOpenTimetableModal}
                  >
                    登录教务导入课表 / 设置教学周 →
                  </button>
                ) : null}
                {nextBusyDay ? (
                  <button
                    type="button"
                    className="island-tl-jump-btn"
                    onClick={() => setSelectedDateKey(nextBusyDay.dateKey)}
                  >
                    跳到 {formatDateHeading(nextBusyDay.dateKey, todayKey)}（{nextBusyDay.count} 项）→
                  </button>
                ) : null}
              </div>
            )
          ) : (
            <div className="island-tl-rail-list">
              {timelineRows.map((row, idx) => {
                if (row.rowType === "now") {
                  return (
                    <div key="now-line" className="island-tl-now-line">
                      <span className="island-tl-now-clock tabular-nums">{formatClock(nowMs)}</span>
                      <span className="island-tl-now-dot" aria-hidden="true" />
                      <span className="island-tl-now-bar" />
                      <span className="island-tl-now-label">现在</span>
                    </div>
                  );
                }
                if (row.rowType === "gap") {
                  return (
                    <div key={`gap-${idx}`} className="island-tl-gap">
                      <div className="island-tl-time-col tabular-nums">
                        <span>{formatClock(row.startAtMs)}</span>
                        <small>{formatClock(row.endAtMs)}</small>
                      </div>
                      <div className="island-tl-rail-col" aria-hidden="true">
                        <span className="island-tl-dot island-tl-dot--gap" />
                      </div>
                      <button
                        type="button"
                        className="island-tl-gap-slot"
                        onClick={() => {
                          setDraftCategory("schedule");
                          setDraftTime(formatClock(row.startAtMs));
                          setDraftDuration(Math.min(120, Math.max(30, row.durationMin)));
                          setDraftKind("fixed_event");
                          setAddOpen(true);
                          setTimetableOpen(false);
                          setProfileOpen(false);
                        }}
                      >
                        <span>空闲 {formatDuration(row.durationMin)}</span>
                        <span>+ 安排</span>
                      </button>
                    </div>
                  );
                }
                const ev = row.event;
                const hasConflict = slice.conflictIds.has(ev.id);
                const inv = normalizeScheduleInvolvement(ev.involvement);
                const isLive = isToday && !ev.done && nowMs >= ev.startAtMs && nowMs <= ev.endAtMs;
                return (
                  <div
                    key={ev.id}
                    draggable
                    onDragStart={(e) => startScheduleDrag(e, ev)}
                    title="可拖到画桌生成万能卡片"
                    className={`island-tl-row island-tl-row--${ev.kind}${ev.done ? " is-done" : ""}${hasConflict ? " is-conflict" : ""}${isLive ? " is-live" : ""}`}
                  >
                    <div className="island-tl-time-col tabular-nums">
                      <span>{formatClock(ev.startAtMs)}</span>
                      <small>{formatClock(ev.endAtMs)}</small>
                    </div>
                    <div className="island-tl-rail-col" aria-hidden="true">
                      <span className={`island-tl-dot island-tl-dot--${ev.kind}${hasConflict ? " is-conflict" : ""}${isLive ? " is-live" : ""}`} />
                    </div>
                    <div className="island-tl-card">
                      <div className="island-tl-card-top">
                        <label className="island-tl-card-main">
                          <input
                            type="checkbox"
                            checked={Boolean(ev.done)}
                            onChange={() => toggleDone(ev.id)}
                          />
                          <span className="island-tl-card-title">{ev.title}</span>
                        </label>
                        {isLive ? <span className="island-tl-live-tag">进行中</span> : null}
                        <button
                          type="button"
                          className="island-tl-mini-btn island-tl-del-btn"
                          aria-label={`删除 ${ev.title}`}
                          onClick={() => removeEvent(ev.id)}
                        >
                          ×
                        </button>
                      </div>
                      <div className="island-tl-card-meta">
                        <span className={`island-tl-kind island-tl-kind--${ev.kind}`}>
                          {kindBadgeLabel(ev.kind)}
                        </span>
                        {inv !== "self" ? (
                          <span className={`island-tl-role-tag island-tl-role-tag--${inv}`}>
                            {involvementBadgeLabel(inv, ev.assignee)}
                          </span>
                        ) : null}
                        {hasConflict ? <span className="island-tl-conflict-tag">时间冲突</span> : null}
                        <span className="island-tl-origin">
                          {ev.summary && ev.summary !== ev.title ? ev.summary : ev.originLabel}
                        </span>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* 右栏：今日待办 + AI 待确认收件箱 */}
        {(slice.todos.length > 0 || slice.pendingAll.length > 0) ? (
          <aside className="island-tl-side-col">
            {slice.todos.length > 0 ? (
              <div className="island-tl-todo-section" data-testid="island-todo-section">
                <div className="island-tl-section-head">
                  <span className="island-tl-section-title">今日待办</span>
                  <span className="island-tl-section-count tabular-nums">
                    {slice.todos.filter((t) => !t.done).length}/{slice.todos.length}
                  </span>
                </div>
                <div className="island-tl-ddl-strip">
                  {slice.todos.map((todo) => {
                    const inv = normalizeScheduleInvolvement(todo.involvement);
                    return (
                      <div
                        key={todo.id}
                        draggable
                        onDragStart={(e) => startScheduleDrag(e, todo)}
                        title="可拖到画桌生成万能卡片"
                        className={`island-tl-todo-item${todo.done ? " is-done" : ""}`}
                      >
                        <label className="island-tl-ddl-main">
                          <input
                            type="checkbox"
                            checked={Boolean(todo.done)}
                            onChange={() => toggleDone(todo.id)}
                          />
                          <span className="island-tl-todo-tag">
                            {!todo.allDay && todo.kind === "deadline" ? `${formatClock(todo.startAtMs)}前` : "待办"}
                          </span>
                          <span className="island-tl-ddl-title">{todo.title}</span>
                          {inv !== "self" ? (
                            <span className={`island-tl-role-tag island-tl-role-tag--${inv}`}>
                              {involvementBadgeLabel(inv, todo.assignee)}
                            </span>
                          ) : null}
                        </label>
                        <span className="island-tl-row-ops">
                          <button
                            type="button"
                            className="island-tl-mini-btn"
                            aria-label={`删除 ${todo.title}`}
                            onClick={() => removeEvent(todo.id)}
                          >
                            ×
                          </button>
                        </span>
                      </div>
                    );
                  })}
                </div>
              </div>
            ) : null}

            {slice.pendingAll.length > 0 ? (
              <div className="island-tl-inbox" data-testid="island-schedule-inbox">
                <div className="island-tl-inbox-head">
                  <span>
                    AI 待确认 <strong className="tabular-nums">({slice.pendingAll.length})</strong>
                  </span>
                  <button type="button" className="island-link-btn" onClick={acceptAllPending}>
                    全部采纳
                  </button>
                </div>
                <div className="island-tl-inbox-list">
                  {slice.pendingAll.slice(0, 4).map((item) => {
                    const cat = resolveScheduleCategory(item);
                    const inv = normalizeScheduleInvolvement(item.involvement);
                    const timeLabel =
                      cat === "todo" && item.allDay
                        ? "当天待办"
                        : cat === "todo" && item.kind === "deadline"
                          ? `截止 ${formatClock(item.startAtMs)}`
                          : formatClock(item.startAtMs);
                    return (
                      <div key={item.id} className="island-tl-inbox-item">
                        <div className="island-tl-inbox-info">
                          <div className="island-tl-inbox-title-row">
                            <span className={`island-tl-cat-tag island-tl-cat-tag--${cat}`}>
                              {cat === "todo" ? "待办" : "日程"}
                            </span>
                            {inv !== "self" ? (
                              <span className={`island-tl-role-tag island-tl-role-tag--${inv}`}>
                                {involvementBadgeLabel(inv, item.assignee)}
                              </span>
                            ) : null}
                            <strong>{item.title}</strong>
                          </div>
                          <small className="tabular-nums">
                            <button
                              type="button"
                              className="island-tl-inbox-date-btn"
                              title="跳到该日期预览"
                              onClick={() => setSelectedDateKey(toLocalDateKey(item.startAtMs))}
                            >
                              {toLocalDateKey(item.startAtMs).slice(5)} {timeLabel}
                            </button>
                            {" · "}
                            {item.originLabel}
                          </small>
                        </div>
                        <div className="island-tl-inbox-ops">
                          <button
                            type="button"
                            className="island-tl-accept-btn"
                            onClick={() => {
                              acceptPending(item.id);
                              setSelectedDateKey(toLocalDateKey(item.startAtMs));
                            }}
                          >
                            采纳
                          </button>
                          <button
                            type="button"
                            className="island-tl-mini-btn"
                            onClick={() => dismissPending(item.id)}
                          >
                            忽略
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            ) : null}
          </aside>
        ) : null}
      </div>
        </>
      )}
    </div>
  );
}
