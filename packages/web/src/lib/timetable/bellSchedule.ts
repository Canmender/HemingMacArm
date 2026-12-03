/**
 * 高校作息时间表推算与反推工具：
 *
 * 基于全国高校作息调研规律，只需 4～6 个常用参数即可生成整天 1–14 节精确钟点：
 * - 上午首节（如 07:50 / 08:00 / 08:10 / 08:20 / 08:30）
 * - 单节时长（主流 45 分钟 / 50 分钟）
 * - 小课间（主流 5 分钟 / 10 分钟）与大课间（15 / 20 / 30 分钟）
 * - 上午节数（4 / 5 节）、下午首节（13:00 / 13:30 / 14:00 / 14:30）、晚上首节（18:00 / 18:30 / 19:00 / 19:30）
 * - 可选夏令时下午/晚上统一顺延 +30 分钟
 */

export interface BellScheduleParams {
  morningStart: string; // HH:mm
  sectionDurationMin: number;
  shortBreakMin: number;
  bigBreakMin: number;
  morningSections: number;
  afternoonStart: string; // HH:mm
  afternoonSections: number;
  eveningStart: string; // HH:mm
  eveningSections: number;
  summerShiftMin: number;
}

export const DEFAULT_BELL_PARAMS: BellScheduleParams = {
  morningStart: "08:00",
  sectionDurationMin: 45,
  shortBreakMin: 10,
  bigBreakMin: 20,
  morningSections: 4,
  afternoonStart: "14:00",
  afternoonSections: 4,
  eveningStart: "19:00",
  eveningSections: 4,
  summerShiftMin: 0,
};

export function parseClockToMinutes(clock: string, fallbackMin = 8 * 60): number {
  const m = /^(\d{1,2})[:：](\d{1,2})$/.exec(String(clock || "").trim());
  if (!m) return fallbackMin;
  const h = Math.max(0, Math.min(23, Number(m[1])));
  const min = Math.max(0, Math.min(59, Number(m[2])));
  return h * 60 + min;
}

export function formatMinutesToClock(totalMinutes: number): string {
  const clamped = ((Math.round(totalMinutes) % 1440) + 1440) % 1440;
  const h = Math.floor(clamped / 60);
  const m = clamped % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

function clampInt(val: number, min: number, max: number, fallback: number): number {
  if (!Number.isFinite(val)) return fallback;
  return Math.max(min, Math.min(max, Math.round(val)));
}

/** 根据极简作息参数一键生成全天 1..N 节钟点表。 */
export function generateSectionTimes(input: Partial<BellScheduleParams>): Record<number, [string, string]> {
  const p: BellScheduleParams = {
    ...DEFAULT_BELL_PARAMS,
    ...input,
  };
  const dur = clampInt(p.sectionDurationMin, 20, 90, 45);
  const shortBr = clampInt(p.shortBreakMin, 0, 30, 10);
  const bigBr = clampInt(p.bigBreakMin, shortBr, 60, 20);
  const mCount = clampInt(p.morningSections, 1, 6, 4);
  const aCount = clampInt(p.afternoonSections, 1, 6, 4);
  const eCount = clampInt(p.eveningSections, 0, 6, 4);
  const shift = clampInt(p.summerShiftMin, -60, 60, 0);

  const out: Record<number, [string, string]> = {};
  let sec = 1;

  const fillBlock = (startMin: number, count: number, useBigBreaks: boolean) => {
    let cursor = startMin;
    for (let i = 0; i < count; i += 1) {
      if (i > 0) {
        const gap = useBigBreaks && i % 2 === 0 ? bigBr : shortBr;
        cursor += gap;
      }
      const end = cursor + dur;
      out[sec] = [formatMinutesToClock(cursor), formatMinutesToClock(end)];
      cursor = end;
      sec += 1;
    }
  };

  fillBlock(parseClockToMinutes(p.morningStart, 8 * 60), mCount, true);
  fillBlock(parseClockToMinutes(p.afternoonStart, 14 * 60) + shift, aCount, true);
  if (eCount > 0) {
    fillBlock(parseClockToMinutes(p.eveningStart, 19 * 60) + shift, eCount, false);
  }

  return out;
}

/** 从已有作息表反推近似参数（用于打开学校预设或已保存作息时同步 UI 控件状态）。 */
export function inferBellParamsFromSectionTimes(
  times: Record<number, [string, string]> | undefined,
): BellScheduleParams {
  if (!times || Object.keys(times).length === 0) return { ...DEFAULT_BELL_PARAMS };
  const keys = Object.keys(times)
    .map(Number)
    .filter((k) => Number.isInteger(k) && k >= 1)
    .sort((a, b) => a - b);
  if (keys.length === 0) return { ...DEFAULT_BELL_PARAMS };

  const first = times[keys[0]!]!;
  const morningStartMin = parseClockToMinutes(first[0], 8 * 60);
  const firstEndMin = parseClockToMinutes(first[1], morningStartMin + 45);
  const dur = clampInt(firstEndMin - morningStartMin, 20, 90, 45);

  let shortBreak = 10;
  let bigBreak = 20;
  let morningSections = 0;
  let afternoonStart = "14:00";
  let afternoonSections = 0;
  let eveningStart = "19:00";
  let eveningSections = 0;

  let phase: "morning" | "afternoon" | "evening" = "morning";
  let prevEnd = morningStartMin;

  for (let idx = 0; idx < keys.length; idx += 1) {
    const pair = times[keys[idx]!]!;
    const st = parseClockToMinutes(pair[0]);
    const ed = parseClockToMinutes(pair[1], st + dur);
    if (idx === 0) {
      morningSections = 1;
      prevEnd = ed;
      continue;
    }
    const gap = st - prevEnd;
    if (phase === "morning") {
      // 上午结束进入下午/午间（间隔通常 >= 40 分钟，或起点已过 12:30）
      if (gap >= 40 || st >= 12 * 60 + 30) {
        phase = "afternoon";
        afternoonStart = pair[0];
        afternoonSections = 1;
      } else {
        morningSections += 1;
        if (idx === 1) shortBreak = clampInt(gap, 0, 30, 10);
        else if (gap >= shortBreak + 5 && gap <= 40) bigBreak = clampInt(gap, shortBreak, 60, 20);
      }
    } else if (phase === "afternoon") {
      // 下午结束进入晚间（间隔 >= 30 分钟且起点 >= 17:45，或起点 >= 18:00）
      if ((gap >= 25 && st >= 17 * 60 + 45) || st >= 18 * 60) {
        phase = "evening";
        eveningStart = pair[0];
        eveningSections = 1;
      } else {
        afternoonSections += 1;
      }
    } else {
      eveningSections += 1;
    }
    prevEnd = ed;
  }

  return {
    morningStart: first[0],
    sectionDurationMin: dur,
    shortBreakMin: shortBreak,
    bigBreakMin: Math.max(shortBreak, bigBreak),
    morningSections: clampInt(morningSections || 4, 1, 6, 4),
    afternoonStart,
    afternoonSections: clampInt(afternoonSections || 4, 1, 6, 4),
    eveningStart,
    eveningSections: clampInt(eveningSections, 0, 6, 4),
    summerShiftMin: 0,
  };
}

/** 判断两份作息表在各节起止钟点上是否完全一致。 */
export function areSectionTimesEqual(
  a: Record<number, [string, string]> | undefined,
  b: Record<number, [string, string]> | undefined,
): boolean {
  if (!a || !b) return false;
  const keysA = Object.keys(a).sort();
  const keysB = Object.keys(b).sort();
  if (keysA.length !== keysB.length) return false;
  for (let i = 0; i < keysA.length; i += 1) {
    const k = Number(keysA[i]);
    if (keysA[i] !== keysB[i]) return false;
    const pa = a[k];
    const pb = b[k];
    if (!pa || !pb || pa[0] !== pb[0] || pa[1] !== pb[1]) return false;
  }
  return true;
}
