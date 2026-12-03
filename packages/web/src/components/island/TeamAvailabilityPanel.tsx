/**
 * 灵动岛「左岛 · 团队面板」内嵌的团队时间联动视图：
 *
 * - 团队有多个，每个团队有自己独立的一张时间协调表（顶部团队胶囊随时切换）；
 * - 统一日期选择表（直接点选未来日期，或通过日期选择器跳转到任意指定日期）；
 * - 点击日期后在下方展开当天 08:00–22:00 横轴：
 *   全员空闲 → 绿色；部分空闲 → 按空闲人数比例呈现不同梯度的暖色；全员忙碌 → 深灰；
 * - 鼠标滑到横轴时段上，实时浮层展示该时段空闲成员以及当天有空闲时间的人员列表（不含日程内容）；
 * - 点击任意包含空闲人员的时段，可一键排入对应团队画桌。
 */
import { useEffect, useMemo, useState } from "react";
import type { WorkspaceTeam } from "@heming/shared";
import { remoteBlueprintBackend } from "../../lib/v2Api.js";
import type { TeamAvailabilityDayDTO, TeamAvailabilitySegmentDTO, TeamAvailabilitySlotDTO } from "../../lib/v2Contract.js";
import { encodeScheduleMeta } from "../../lib/blueprint/scheduleEngine.js";
import { formatTimeRangeBadge } from "../../lib/blueprint/timeRangeCard.js";
import { formatClock } from "../../store/schedule.js";
import { useBlueprintStore } from "../../store/blueprint.js";
import { useTeamAvailabilityStore } from "../../store/teamAvailability.js";

export interface TeamAvailabilityPanelProps {
  teams: WorkspaceTeam[];
  activeTeamId: string;
  activeBoardScope: "personal" | "team";
  nowMs: number;
  onAfterCreateCard?: () => void;
}

const TEAM_COLORS = [
  "var(--v2-sage, #5a8f69)",
  "var(--v2-slate, #5b7896)",
  "var(--v2-amber, #c68a32)",
  "var(--v2-cinnabar, #b83a2d)",
] as const;

const WEEKDAY_ZH = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"] as const;

function teamDotColor(teamId: string): string {
  let hash = 0;
  for (const ch of teamId) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
  return TEAM_COLORS[hash % TEAM_COLORS.length]!;
}

function formatDuration(min: number): string {
  const h = Math.floor(min / 60);
  const m = min % 60;
  if (h > 0 && m > 0) return `${h}h ${m}m`;
  if (h > 0) return `${h}h`;
  return `${m}m`;
}

function parseDateParts(dateKey: string): { month: number; day: number; weekday: string } {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateKey);
  if (!m) return { month: 1, day: 1, weekday: "" };
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const dt = new Date(year, month - 1, day);
  return { month, day, weekday: WEEKDAY_ZH[dt.getDay()] ?? "" };
}

type SegmentTone = "is-all-free" | "is-partial-high" | "is-partial-mid" | "is-partial-low" | "is-none";

function getSegmentTone(seg: TeamAvailabilitySegmentDTO, memberCount: number): SegmentTone {
  const total = Math.max(1, memberCount);
  if (seg.freeCount <= 0) return "is-none";
  if (seg.freeCount >= total && seg.busyCount === 0) return "is-all-free";
  const ratio = seg.freeCount / total;
  if (ratio >= 0.65) return "is-partial-high";
  if (ratio >= 0.35) return "is-partial-mid";
  return "is-partial-low";
}

function getToneLabel(tone: SegmentTone, freeCount: number, memberCount: number): string {
  if (tone === "is-all-free") return `全员空闲 (${freeCount}/${memberCount})`;
  if (tone === "is-none") return `全员忙碌 (0/${memberCount})`;
  return `部分空闲 (${freeCount}/${memberCount})`;
}

export function TeamAvailabilityPanel({
  teams,
  activeTeamId,
  activeBoardScope,
  onAfterCreateCard,
}: TeamAvailabilityPanelProps) {
  const snapshotsByTeam = useTeamAvailabilityStore((s) => s.snapshotsByTeam);
  const loadingByTeam = useTeamAvailabilityStore((s) => s.loadingByTeam);
  const errorByTeam = useTeamAvailabilityStore((s) => s.errorByTeam);
  const syncStatus = useTeamAvailabilityStore((s) => s.syncStatus);
  const loadTeamAvailability = useTeamAvailabilityStore((s) => s.loadTeamAvailability);
  const blueprintMembers = useBlueprintStore((s) => s.members);
  const blueprintTeamId = useBlueprintStore((s) => s.teamId);

  const [selectedTeamId, setSelectedTeamId] = useState<string>(() => {
    if (activeBoardScope === "team" && activeTeamId && teams.some((t) => t.id === activeTeamId)) {
      return activeTeamId;
    }
    return teams[0]?.id ?? activeTeamId ?? "";
  });
  const [selectedDateKey, setSelectedDateKey] = useState<string>("");
  const [anchorDateByTeam, setAnchorDateByTeam] = useState<Record<string, string>>({});
  const [hoveredSegKey, setHoveredSegKey] = useState<string | null>(null);
  const [selectedSeg, setSelectedSeg] = useState<TeamAvailabilitySegmentDTO | null>(null);
  const [creatingKey, setCreatingKey] = useState<string | null>(null);

  useEffect(() => {
    if (teams.length === 0) return;
    if (!selectedTeamId || !teams.some((t) => t.id === selectedTeamId)) {
      const preferred =
        activeBoardScope === "team" && activeTeamId && teams.some((t) => t.id === activeTeamId)
          ? activeTeamId
          : teams[0]!.id;
      setSelectedTeamId(preferred);
    }
  }, [activeBoardScope, activeTeamId, selectedTeamId, teams]);

  const currentTeam = useMemo(
    () => teams.find((t) => t.id === selectedTeamId) ?? teams[0] ?? null,
    [selectedTeamId, teams],
  );
  const targetTeamId = currentTeam?.id ?? activeTeamId;
  const targetTeamName = currentTeam?.name ?? "当前团队";
  const anchorDate = targetTeamId ? anchorDateByTeam[targetTeamId] : undefined;

  const snapshot = targetTeamId ? snapshotsByTeam[targetTeamId] : undefined;
  const loading = targetTeamId ? Boolean(loadingByTeam[targetTeamId]) : false;
  const error = targetTeamId ? (errorByTeam[targetTeamId] ?? "") : "";

  useEffect(() => {
    if (!targetTeamId) return;
    void loadTeamAvailability(targetTeamId, {
      days: 7,
      minFreeMin: 30,
      ...(anchorDate ? { date: anchorDate } : {}),
    });
  }, [anchorDate, loadTeamAvailability, targetTeamId]);

  const days = snapshot?.days ?? [];

  useEffect(() => {
    if (days.length === 0) return;
    if (!selectedDateKey || !days.some((d) => d.dateKey === selectedDateKey)) {
      setSelectedDateKey(days[0]!.dateKey);
      setHoveredSegKey(null);
      setSelectedSeg(null);
    }
  }, [days, selectedDateKey]);

  const activeDay: TeamAvailabilityDayDTO | null = useMemo(
    () => days.find((d) => d.dateKey === selectedDateKey) ?? days[0] ?? null,
    [days, selectedDateKey],
  );

  const memberNameMap = useMemo(() => {
    const map = new Map<string, string>();
    if (blueprintTeamId === targetTeamId) {
      for (const m of blueprintMembers) map.set(m.userId, m.displayName);
    }
    for (const m of snapshot?.members ?? []) {
      map.set(m.userId, m.displayName);
    }
    return map;
  }, [blueprintMembers, blueprintTeamId, snapshot?.members, targetTeamId]);

  const resolveNames = (ids: readonly string[] | undefined): string[] => {
    if (!ids || ids.length === 0) return [];
    return ids.map((id) => memberNameMap.get(id) ?? id);
  };

  const dayFreeMemberNames = useMemo(() => {
    if (!activeDay) return [];
    if (activeDay.dayFreeMemberIds && activeDay.dayFreeMemberIds.length > 0) {
      return resolveNames(activeDay.dayFreeMemberIds);
    }
    const union = new Set<string>();
    for (const seg of activeDay.segments) {
      for (const uid of seg.freeMemberIds ?? []) union.add(uid);
    }
    if (union.size > 0) return resolveNames([...union]);
    return [];
  }, [activeDay, memberNameMap]);

  const hoveredInfo = useMemo(() => {
    if (!activeDay || !hoveredSegKey) return null;
    const span = Math.max(1, activeDay.dayEndMs - activeDay.dayStartMs);
    const index = activeDay.segments.findIndex((seg) => `${seg.startMs}-${seg.endMs}` === hoveredSegKey);
    if (index < 0) return null;
    const seg = activeDay.segments[index]!;
    const centerPct = ((seg.startMs + (seg.endMs - seg.startMs) / 2 - activeDay.dayStartMs) / span) * 100;
    const leftPct = Math.max(14, Math.min(86, centerPct));
    const tone = getSegmentTone(seg, snapshot?.memberCount ?? 1);
    const freeNames = resolveNames(seg.freeMemberIds);
    return { seg, leftPct, tone, freeNames };
  }, [activeDay, hoveredSegKey, memberNameMap, snapshot?.memberCount]);

  const scheduleSlotToTeamBoard = async (slot: TeamAvailabilitySlotDTO, freeCount: number, memberCount: number) => {
    if (!targetTeamId) return;
    const key = `${targetTeamId}-${slot.startMs}-${slot.endMs}`;
    setCreatingKey(key);
    try {
      const bp = useBlueprintStore.getState();
      const rangeBadge = formatTimeRangeBadge(slot.startMs, slot.endMs);
      const isAll = freeCount >= memberCount;
      const meta = encodeScheduleMeta(undefined, {
        source: "manual",
        kind: "fixed_event",
        startAtMs: slot.startMs,
        endAtMs: slot.endMs,
        durationMin: slot.durationMin,
        priority: 4,
        splittable: false,
        locked: true,
        originLabel: `团队协作排期 · ${targetTeamName}`,
        logSummary: `${isAll ? "全员空闲" : `${freeCount}/${memberCount}人空闲`} ${rangeBadge}`,
        userEdited: true,
      });
      const input = {
        kind: "work" as const,
        title: `团队协作会议（${formatClock(slot.startMs)}–${formatClock(slot.endMs)}）`,
        summary: `${isAll ? "全员" : `${freeCount}/${memberCount}人`}空闲 ${formatDuration(slot.durationMin)} · 由「${targetTeamName}」时间轴生成`,
        dueLabel: rangeBadge,
        x: 180 + (bp.nodes.length % 4) * 320,
        y: 180 + Math.floor(bp.nodes.length / 4) * 200,
        meta,
      };
      if (activeBoardScope === "team" && bp.teamId === targetTeamId) {
        const created = await bp.createNode(input);
        if (created) {
          bp.select(created.id);
          bp.pushNotice(`已将时段 ${rangeBadge} 排入「${targetTeamName}」画桌`, "quiet");
          onAfterCreateCard?.();
        }
      } else {
        await remoteBlueprintBackend.createNode(targetTeamId, input);
        bp.pushNotice(`已将时段 ${rangeBadge} 排入「${targetTeamName}」画桌`, "quiet");
        onAfterCreateCard?.();
      }
    } catch (err) {
      useBlueprintStore
        .getState()
        .pushNotice(err instanceof Error ? err.message : "排入画桌失败，请稍后重试", "conflict");
    } finally {
      setCreatingKey(null);
    }
  };

  if (teams.length === 0 && !targetTeamId) {
    return (
      <div className="island-empty-box" data-testid="team-availability-panel">
        <p className="island-panel-empty">还没有加入任何团队，创建或加入团队后即可查看各团队独立的日期空闲时间轴。</p>
      </div>
    );
  }

  const memberCount = Math.max(1, snapshot?.memberCount ?? 1);
  const activeDayParts = activeDay ? parseDateParts(activeDay.dateKey) : null;

  return (
    <div className="island-avail" data-testid="team-availability-panel">
      {/* 多个团队切换：每个团队有自己独立的一张日期时间表 */}
      {teams.length > 0 ? (
        <div className="island-avail-teams" role="tablist" aria-label="选择团队时间表">
          {teams.map((team) => {
            const active = team.id === targetTeamId;
            const snap = snapshotsByTeam[team.id];
            return (
              <button
                key={team.id}
                type="button"
                role="tab"
                aria-selected={active}
                data-testid={`avail-team-pill-${team.id}`}
                className={`island-avail-team-pill${active ? " is-active" : ""}`}
                onClick={() => {
                  setSelectedTeamId(team.id);
                  setSelectedDateKey("");
                  setHoveredSegKey(null);
                  setSelectedSeg(null);
                }}
              >
                <span
                  className="island-avail-team-dot"
                  style={{ background: teamDotColor(team.id) }}
                  aria-hidden="true"
                />
                <span className="island-avail-team-name">{team.name}</span>
                {snap ? <em className="island-avail-team-count">{snap.memberCount}人</em> : null}
              </button>
            );
          })}
        </div>
      ) : null}

      <div className="island-avail-privacy">
        <span className="island-avail-privacy-main">
          <i
            className={`island-dot island-dot--${syncStatus === "syncing" ? "accent" : "ok"}`}
            aria-hidden="true"
          />
          <span>
            {snapshot
              ? `「${targetTeamName}」· 已汇合 ${snapshot.syncedMemberCount}/${snapshot.memberCount} 人忙碌时段`
              : `正在同步「${targetTeamName}」时间轴…`}
          </span>
          <em className="island-avail-privacy-tag">仅同步占用时段 · 不传内容</em>
        </span>
        <div className="island-avail-controls">
          <label className="island-avail-date-picker-label">
            <span>选日期</span>
            <input
              type="date"
              aria-label="选择指定日期"
              className="island-avail-date-input"
              value={selectedDateKey || activeDay?.dateKey || ""}
              onChange={(e) => {
                const val = e.target.value;
                if (!val) return;
                setSelectedDateKey(val);
                setHoveredSegKey(null);
                setSelectedSeg(null);
                if (!days.some((d) => d.dateKey === val)) {
                  setAnchorDateByTeam((prev) => ({ ...prev, [targetTeamId]: val }));
                }
              }}
            />
          </label>
          <button
            type="button"
            className="island-tl-mini-btn"
            disabled={loading}
            onClick={() =>
              void loadTeamAvailability(targetTeamId, {
                days: 7,
                minFreeMin: 30,
                ...(anchorDate ? { date: anchorDate } : {}),
              })
            }
          >
            {loading ? "计算中…" : "刷新"}
          </button>
        </div>
      </div>

      {error ? (
        <p className="island-panel-empty" role="alert">
          {error}
        </p>
      ) : null}

      {/* 统一日期表：直接选择具体日期（如 7日、8日、9日等） */}
      {days.length > 0 ? (
        <div className="island-avail-date-strip" role="tablist" aria-label="日期选择表">
          {days.map((d) => {
            const parts = parseDateParts(d.dateKey);
            const isSelected = d.dateKey === activeDay?.dateKey;
            const hasAllFree = d.segments.some((s) => s.freeCount >= memberCount && s.busyCount === 0);
            const hasPartial = !hasAllFree && d.segments.some((s) => s.freeCount > 0);
            const dotTone = hasAllFree ? "is-all-free" : hasPartial ? "is-partial-high" : "is-none";
            return (
              <button
                key={d.dateKey}
                type="button"
                role="tab"
                aria-selected={isSelected}
                data-testid={`avail-date-cell-${d.dateKey}`}
                className={`island-avail-date-cell${isSelected ? " is-active" : ""}`}
                onClick={() => {
                  setSelectedDateKey(d.dateKey);
                  setHoveredSegKey(null);
                  setSelectedSeg(null);
                }}
              >
                <span className="island-avail-date-top">
                  <strong>{parts.day}日</strong>
                  <i className={`island-avail-date-dot ${dotTone}`} aria-hidden="true" />
                </span>
                <span className="island-avail-date-sub">
                  {parts.month}/{String(parts.day).padStart(2, "0")} {parts.weekday}
                </span>
              </button>
            );
          })}
        </div>
      ) : null}

      {/* 选中日期后的 08:00 – 22:00 团队空闲横轴 */}
      {activeDay ? (
        <div className="island-avail-ruler-wrap" data-testid="team-availability-axis">
          <div className="island-avail-ruler-head">
            <span>
              {activeDayParts ? `${activeDayParts.month}月${activeDayParts.day}日 ${activeDayParts.weekday}` : activeDay.dateKey}
              {" · 08:00 – 22:00"}
            </span>
            <span className="island-avail-legend">
              <span><i className="is-all-free" />全员空闲</span>
              <span><i className="is-partial-high" />多数空闲</span>
              <span><i className="is-partial-mid" />半数空闲</span>
              <span><i className="is-partial-low" />少数空闲</span>
              <span><i className="is-none" />全忙</span>
            </span>
          </div>

          <div
            className="island-avail-axis-stage"
            onMouseLeave={() => setHoveredSegKey(null)}
          >
            {hoveredInfo ? (
              <div
                className="island-avail-hover-card"
                role="tooltip"
                data-testid="avail-hover-card"
                style={{ left: `${hoveredInfo.leftPct}%` }}
              >
                <div className="island-avail-hover-head">
                  <strong className="tabular-nums">
                    {formatClock(hoveredInfo.seg.startMs)} – {formatClock(hoveredInfo.seg.endMs)}
                  </strong>
                  <span className={`island-avail-hover-status ${hoveredInfo.tone}`}>
                    {getToneLabel(hoveredInfo.tone, hoveredInfo.seg.freeCount, memberCount)}
                  </span>
                </div>
                <div className="island-avail-hover-row">
                  <span className="island-avail-hover-label">该时段空闲：</span>
                  {hoveredInfo.seg.freeCount === 0 ? (
                    <span className="island-avail-hover-empty">暂无成员空闲</span>
                  ) : hoveredInfo.freeNames.length > 0 ? (
                    <div className="island-avail-hover-chips">
                      {hoveredInfo.freeNames.map((name) => (
                        <span key={name} className="island-avail-hover-chip">
                          {name}
                        </span>
                      ))}
                    </div>
                  ) : (
                    <span>{hoveredInfo.seg.freeCount} 位成员空闲</span>
                  )}
                </div>
                <div className="island-avail-hover-row island-avail-hover-row--day">
                  <span className="island-avail-hover-label">当天有空闲成员：</span>
                  {dayFreeMemberNames.length > 0 ? (
                    <div className="island-avail-hover-chips">
                      {dayFreeMemberNames.map((name) => (
                        <span key={name} className="island-avail-hover-chip is-day">
                          {name}
                        </span>
                      ))}
                    </div>
                  ) : (
                    <span className="island-avail-hover-empty">当天暂无空闲人员</span>
                  )}
                </div>
              </div>
            ) : null}

            <div className="island-avail-bar island-avail-bar--axis" aria-label="团队当日08:00到22:00空闲横轴">
              {activeDay.segments.map((seg) => {
                const segKey = `${seg.startMs}-${seg.endMs}`;
                const span = Math.max(1, activeDay.dayEndMs - activeDay.dayStartMs);
                const widthPct = ((seg.endMs - seg.startMs) / span) * 100;
                const tone = getSegmentTone(seg, memberCount);
                const isHovered = hoveredSegKey === segKey;
                const isSelected = selectedSeg?.startMs === seg.startMs && selectedSeg?.endMs === seg.endMs;
                return (
                  <button
                    key={segKey}
                    type="button"
                    data-testid={`avail-axis-seg-${segKey}`}
                    className={`island-avail-seg ${tone}${isHovered ? " is-hovered" : ""}${isSelected ? " is-selected" : ""}`}
                    style={{ width: `${widthPct}%` }}
                    aria-label={`${formatClock(seg.startMs)}–${formatClock(seg.endMs)} ${getToneLabel(tone, seg.freeCount, memberCount)}`}
                    onMouseEnter={() => setHoveredSegKey(segKey)}
                    onFocus={() => setHoveredSegKey(segKey)}
                    onClick={() => {
                      if (seg.freeCount > 0) setSelectedSeg(seg);
                    }}
                  />
                );
              })}
            </div>

            <div className="island-avail-ticks" aria-hidden="true">
              <span>08:00</span>
              <span>10:00</span>
              <span>12:00</span>
              <span>14:00</span>
              <span>16:00</span>
              <span>18:00</span>
              <span>20:00</span>
              <span>22:00</span>
            </div>
          </div>

          <div className="island-avail-axis-footer">
            {selectedSeg ? (
              <>
                <span className="island-avail-axis-selected">
                  已选时段 <strong className="tabular-nums">{formatClock(selectedSeg.startMs)}–{formatClock(selectedSeg.endMs)}</strong>
                  {" · "}
                  {selectedSeg.freeCount >= memberCount ? "全员空闲" : `${selectedSeg.freeCount}/${memberCount} 人空闲`}
                </span>
                <button
                  type="button"
                  className="island-tl-accept-btn"
                  disabled={creatingKey === `${targetTeamId}-${selectedSeg.startMs}-${selectedSeg.endMs}`}
                  onClick={() =>
                    void scheduleSlotToTeamBoard(
                      {
                        startMs: selectedSeg.startMs,
                        endMs: selectedSeg.endMs,
                        durationMin: Math.max(1, Math.round((selectedSeg.endMs - selectedSeg.startMs) / 60_000)),
                      },
                      selectedSeg.freeCount,
                      memberCount,
                    )
                  }
                >
                  {creatingKey === `${targetTeamId}-${selectedSeg.startMs}-${selectedSeg.endMs}` ? "创建中…" : "+ 排入画桌"}
                </button>
              </>
            ) : (
              <span className="island-panel-title-hint">
                鼠标滑过横轴查看该时段及当天空闲人员 · 点击空闲时段可直接排入团队画桌
              </span>
            )}
          </div>
        </div>
      ) : !loading ? (
        <div className="island-empty-box">
          <p className="island-panel-empty">暂无该日期团队时间数据，成员日程变更后将自动汇合。</p>
        </div>
      ) : null}
    </div>
  );
}
