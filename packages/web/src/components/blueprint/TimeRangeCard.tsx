import { useEffect, useState } from "react";
import {
  createDefaultTimeRange,
  formatDurationLabel,
  formatTimeRangeBadge,
  fromDatetimeLocalValue,
  makeAllDayRange,
  toDatetimeLocalValue,
  type EmbeddedTimeRange,
} from "../../lib/blueprint/timeRangeCard.js";

export interface TimeRangeCardProps {
  range: EmbeddedTimeRange | null;
  variant?: "embedded" | "standalone";
  defaultEditing?: boolean;
  onSave: (next: EmbeddedTimeRange) => void | Promise<void>;
  onRemove: () => void | Promise<void>;
  onPeelOut?: () => void;
  onCancelNew?: () => void;
}

function ClockIcon() {
  return (
    <svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
      <circle cx="8" cy="8" r="6" />
      <path d="M8 4.6V8l2.3 1.4" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

export function TimeRangeCard({
  range,
  variant = "embedded",
  defaultEditing = false,
  onSave,
  onRemove,
  onPeelOut,
  onCancelNew,
}: TimeRangeCardProps) {
  const [editing, setEditing] = useState(defaultEditing || !range);
  const [startDraft, setStartDraft] = useState(() =>
    toDatetimeLocalValue(range?.startAtMs ?? createDefaultTimeRange().startAtMs),
  );
  const [endDraft, setEndDraft] = useState(() =>
    toDatetimeLocalValue(range?.endAtMs ?? createDefaultTimeRange().endAtMs),
  );
  const [noteDraft, setNoteDraft] = useState(() => range?.note ?? "");
  const [allDayDraft, setAllDayDraft] = useState(() => Boolean(range?.allDay));
  const [lockedDraft, setLockedDraft] = useState(() => Boolean(range?.locked));
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!range) return;
    setStartDraft(toDatetimeLocalValue(range.startAtMs));
    setEndDraft(toDatetimeLocalValue(range.endAtMs));
    setNoteDraft(range.note ?? "");
    setAllDayDraft(Boolean(range.allDay));
    setLockedDraft(Boolean(range.locked));
    setEditing(false);
    setError("");
  }, [range?.startAtMs, range?.endAtMs, range?.note, range?.allDay, range?.locked]);

  const applyQuickDuration = (minutes: number) => {
    const startMs = fromDatetimeLocalValue(startDraft) ?? Date.now();
    setAllDayDraft(false);
    setStartDraft(toDatetimeLocalValue(startMs));
    setEndDraft(toDatetimeLocalValue(startMs + minutes * 60_000));
    setError("");
  };

  const applyDayPreset = (offsetDays: 0 | 1) => {
    const startMs = fromDatetimeLocalValue(startDraft) ?? Date.now();
    const endMs = fromDatetimeLocalValue(endDraft) ?? startMs + 60 * 60_000;
    const duration = Math.max(15 * 60_000, endMs - startMs);
    const target = new Date();
    target.setDate(target.getDate() + offsetDays);
    const curStart = new Date(startMs);
    target.setHours(curStart.getHours(), curStart.getMinutes(), 0, 0);
    setAllDayDraft(false);
    setStartDraft(toDatetimeLocalValue(target.getTime()));
    setEndDraft(toDatetimeLocalValue(target.getTime() + duration));
    setError("");
  };

  const applyAllDay = () => {
    const baseMs = fromDatetimeLocalValue(startDraft) ?? Date.now();
    const allDay = makeAllDayRange(baseMs);
    setAllDayDraft(true);
    setStartDraft(toDatetimeLocalValue(allDay.startAtMs));
    setEndDraft(toDatetimeLocalValue(allDay.endAtMs));
    setError("");
  };

  const handleSave = async () => {
    const startMs = fromDatetimeLocalValue(startDraft);
    const endMs = fromDatetimeLocalValue(endDraft);
    if (startMs === null || endMs === null) {
      setError("请选择有效的开始与结束时间");
      return;
    }
    if (endMs < startMs) {
      setError("结束时间不能早于开始时间");
      return;
    }
    setError("");
    setSaving(true);
    try {
      const trimmedNote = noteDraft.trim();
      await onSave({
        startAtMs: startMs,
        endAtMs: endMs,
        ...(trimmedNote ? { note: trimmedNote } : {}),
        ...(allDayDraft ? { allDay: true } : {}),
        ...(lockedDraft ? { locked: true } : {}),
      });
      setEditing(false);
    } finally {
      setSaving(false);
    }
  };

  const handleCancel = () => {
    setError("");
    if (!range) {
      onCancelNew?.();
      return;
    }
    setStartDraft(toDatetimeLocalValue(range.startAtMs));
    setEndDraft(toDatetimeLocalValue(range.endAtMs));
    setNoteDraft(range.note ?? "");
    setAllDayDraft(Boolean(range.allDay));
    setLockedDraft(Boolean(range.locked));
    setEditing(false);
  };

  return (
    <div
      className={`bp-time-card bp-time-card--${variant}`}
      data-testid={variant === "standalone" ? "standalone-time-range-card" : "embedded-time-range-card"}
      onPointerDown={(e) => e.stopPropagation()}
      onClick={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => e.stopPropagation()}
    >
      {editing ? (
        <>
          <div className="bp-time-card-head">
            <span className="bp-time-card-title">
              <ClockIcon />
              {variant === "standalone" ? "自定义时间" : "时间范围卡片"}
            </span>
            <div className="bp-time-card-chips">
              <button type="button" className="bp-time-card-chip" onClick={() => applyDayPreset(0)}>
                今天
              </button>
              <button type="button" className="bp-time-card-chip" onClick={() => applyDayPreset(1)}>
                明天
              </button>
              <button type="button" className="bp-time-card-chip" onClick={applyAllDay}>
                全天
              </button>
            </div>
          </div>

          <div className="bp-time-card-chips">
            {[
              { label: "+30分", min: 30 },
              { label: "+1小时", min: 60 },
              { label: "+2小时", min: 120 },
            ].map((preset) => (
              <button
                key={preset.min}
                type="button"
                className="bp-time-card-chip"
                onClick={() => applyQuickDuration(preset.min)}
              >
                {preset.label}
              </button>
            ))}
          </div>

          <label className="bp-time-card-field">
            <span>开始时间</span>
            <input
              type="datetime-local"
              aria-label="开始时间"
              className="bp-time-card-input"
              value={startDraft}
              onChange={(e) => {
                setAllDayDraft(false);
                setStartDraft(e.target.value);
              }}
            />
          </label>

          <label className="bp-time-card-field">
            <span>结束时间</span>
            <input
              type="datetime-local"
              aria-label="结束时间"
              className="bp-time-card-input"
              value={endDraft}
              onChange={(e) => {
                setAllDayDraft(false);
                setEndDraft(e.target.value);
              }}
            />
          </label>

          <label className="bp-time-card-field">
            <span>时间备注</span>
            <input
              type="text"
              aria-label="时间备注"
              className="bp-time-card-input"
              placeholder="时间备注（如：会议 / 截止 / 专注段）"
              maxLength={60}
              value={noteDraft}
              onChange={(e) => setNoteDraft(e.target.value)}
            />
          </label>

          <label className="bp-time-card-lock-row">
            <input
              type="checkbox"
              checked={lockedDraft}
              onChange={(e) => setLockedDraft(e.target.checked)}
            />
            <span>锁定为固定时间锚点（排程不自动挪动）</span>
          </label>

          {error ? <div className="bp-time-card-error">{error}</div> : null}

          <div className="bp-time-card-actions">
            <button type="button" className="bp-time-card-btn" onClick={handleCancel}>
              取消
            </button>
            <button
              type="button"
              disabled={saving}
              className="bp-time-card-btn bp-time-card-btn--primary"
              onClick={() => void handleSave()}
            >
              {saving ? "保存中…" : "保存"}
            </button>
          </div>
        </>
      ) : range ? (
        <div className="bp-time-card-view-wrap">
          <div className="bp-time-card-view">
            <div className="bp-time-card-summary">
              <span className="bp-time-card-icon">
                <ClockIcon />
              </span>
              <strong className="bp-time-card-badge" data-testid="time-range-badge">
                {formatTimeRangeBadge(range.startAtMs, range.endAtMs)}
              </strong>
            </div>
            <span className="bp-time-card-duration">
              {range.allDay ? "全天" : formatDurationLabel(range.startAtMs, range.endAtMs)}
            </span>
          </div>
          <div className="bp-time-card-footer">
            <div className="bp-time-card-meta-row">
              {range.locked ? <span className="bp-time-card-lock-pill">已锁定</span> : null}
              {range.note ? <span className="bp-time-card-note" title={range.note}>{range.note}</span> : null}
            </div>
            <div className="bp-time-card-actions">
              <button
                type="button"
                aria-label="编辑时间范围"
                className="bp-time-card-btn"
                onClick={() => setEditing(true)}
              >
                编辑
              </button>
              {onPeelOut ? (
                <button
                  type="button"
                  aria-label="拆出为独立时间卡"
                  title="拆出为独立时间卡放到画桌"
                  className="bp-time-card-btn"
                  onClick={onPeelOut}
                >
                  ↗
                </button>
              ) : null}
              <button
                type="button"
                aria-label={variant === "standalone" ? "删除时间卡" : "移除时间卡片"}
                className="bp-time-card-remove"
                onClick={() => void onRemove()}
              >
                ×
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
