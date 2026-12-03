/**
 * 学期教学周基准、单双周与固定周次纯函数工具库。
 */
import type { CourseSlotInput } from "../blueprint/scheduleEngine.js";

export type WeekParity = "all" | "odd" | "even";

export interface ParsedCourse {
  id: string;
  courseName: string;
  dayOfWeek: number; // 1 = 周一 .. 7 = 周日
  startSection: number;
  endSection: number;
  weeks: number[];
  oddEven: WeekParity;
  weekText: string;
  campus: string;
  classroom: string;
  teacher: string;
  sourceUrl?: string;
}

export interface SemesterConfig {
  /** 第 1 周周一的本地日期（YYYY-MM-DD）。 */
  semesterStartMonday: string;
  /** 本学期总教学周数（默认 20）。 */
  totalWeeks: number;
  /** 用户设置基准时的方式：direct = 直接设第 1 周，anchor = 指定某天/某周为第 N 周推算。 */
  anchorMode: "direct" | "anchor";
  /** 用户最近一次填写的参考日期（YYYY-MM-DD）。 */
  anchorDate: string;
  /** 参考日期所属的教学周次（1..30）。 */
  anchorWeek: number;
  /** 最近选择的学校 ID。 */
  lastSchoolId?: string;
  /** 校级自定义作息表（例如哈尔滨工程大学 13 节作息表）。 */
  sectionTimes?: Record<number, [string, string]>;
}

export interface TeachingWeekInfo {
  weekNum: number;
  inTerm: boolean;
  parity: "odd" | "even";
  parityLabel: "单周" | "双周";
  label: string;
}

export const DEFAULT_SECTION_TIMES: Record<number, [string, string]> = {
  1: ["08:00", "08:45"],
  2: ["08:55", "09:40"],
  3: ["10:00", "10:45"],
  4: ["10:55", "11:40"],
  5: ["14:00", "14:45"],
  6: ["14:55", "15:40"],
  7: ["16:00", "16:45"],
  8: ["16:55", "17:40"],
  9: ["19:00", "19:45"],
  10: ["19:55", "20:40"],
  11: ["20:50", "21:35"],
  12: ["21:45", "22:30"],
  13: ["22:35", "23:15"],
};

function parseDateKey(dateKey: string): Date {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateKey || "").trim());
  if (!m) {
    const now = new Date();
    return new Date(now.getFullYear(), now.getMonth(), now.getDate());
  }
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
}

export function formatDateKey(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** 返回指定日期所在自然周的周一日期（YYYY-MM-DD，周一为一周起点）。 */
export function mondayOfDateKey(dateKey: string): string {
  const d = parseDateKey(dateKey);
  const dow = d.getDay(); // 0=周日, 1=周一 .. 6=周六
  const offsetToMonday = dow === 0 ? -6 : 1 - dow;
  d.setDate(d.getDate() + offsetToMonday);
  return formatDateKey(d);
}

/**
 * 已知 `anchorDateKey` 处于第 `anchorWeek` 教学周，反推第 1 周周一日期。
 */
export function computeSemesterStartMonday(anchorDateKey: string, anchorWeek: number): string {
  const weekNum = Math.max(1, Math.min(30, Math.round(Number(anchorWeek) || 1)));
  const anchorMon = parseDateKey(mondayOfDateKey(anchorDateKey));
  anchorMon.setDate(anchorMon.getDate() - (weekNum - 1) * 7);
  return formatDateKey(anchorMon);
}

/**
 * 判断目标日期在当前学期中处于第几周及单双周。
 */
export function computeTeachingWeek(
  targetDateKeyOrMs: string | number,
  semesterStartMonday: string,
  totalWeeks = 20,
): TeachingWeekInfo {
  const target =
    typeof targetDateKeyOrMs === "number"
      ? (() => {
          const d = new Date(targetDateKeyOrMs);
          return new Date(d.getFullYear(), d.getMonth(), d.getDate());
        })()
      : parseDateKey(targetDateKeyOrMs);
  const startMon = parseDateKey(mondayOfDateKey(semesterStartMonday));
  const diffDays = Math.round((target.getTime() - startMon.getTime()) / 86_400_000);
  const weekNum = Math.floor(diffDays / 7) + 1;
  const maxW = Math.max(1, Math.min(30, Number(totalWeeks) || 20));
  const inTerm = weekNum >= 1 && weekNum <= maxW;
  const parity: "odd" | "even" = Math.abs(weekNum) % 2 === 1 ? "odd" : "even";
  const parityLabel: "单周" | "双周" = parity === "odd" ? "单周" : "双周";
  const label =
    weekNum < 1
      ? `距开学还差 ${1 - weekNum} 周`
      : weekNum > maxW
        ? `第 ${weekNum} 周（已超 ${maxW} 周）`
        : `第 ${weekNum} 周`;
  return { weekNum, inTerm, parity, parityLabel, label };
}

/**
 * 解析各种教务系统周次写法：
 * - "1-16周" / "1-16(周)" / "{第1-16周}"
 * - "1-16周(单)" / "1-15单周" / "2-16(双)"
 * - "1-8,10-16周" / "3,5,7-9周(单)"
 */
export function parseWeekExpression(text: string): {
  weeks: number[];
  oddEven: WeekParity;
  weekText: string;
} {
  const raw = String(text || "").trim();
  const normalized = raw
    .replace(/（/g, "(")
    .replace(/）/g, ")")
    .replace(/[\[【{]/g, " ")
    .replace(/[\]】}]/g, " ")
    .replace(/第/g, "")
    .replace(/\|.*$/gm, "")
    .replace(/(\d{1,2})\s*(?:周)?\s*\(\s*(单|双)\s*周?\s*\)/g, "$1($2)")
    .replace(/(\d{1,2})\s*(?:周)?\s*(单|双)\s*周?/g, "$1($2)")
    .trim();

  const segments = normalized.split(/[,，、;；\s]+/).filter(Boolean);
  const standaloneParity: WeekParity | null = segments.some((s) => /^单周?$/.test(s))
    ? "odd"
    : segments.some((s) => /^双周?$/.test(s))
      ? "even"
      : null;

  const weeks = new Set<number>();
  const modes = new Set<WeekParity>();
  const partRe = /^(\d{1,2})\s*(?:[-~至到]\s*(\d{1,2}))?\s*(?:\(\s*(单|双)\s*\))?/;

  for (const seg of segments) {
    const cleanSeg = seg.replace(/\|.*$/, "");
    const m = partRe.exec(cleanSeg);
    if (!m) continue;
    let start = Number(m[1]);
    let end = m[2] ? Number(m[2]) : start;
    if (start < 1 || start > 30) continue;
    end = Math.max(1, Math.min(30, end));
    if (start > end) [start, end] = [end, start];
    const mode: WeekParity =
      m[3] === "单" ? "odd" : m[3] === "双" ? "even" : standaloneParity ?? "all";
    modes.add(mode);
    for (let w = start; w <= end; w += 1) {
      if (mode === "odd" && w % 2 === 0) continue;
      if (mode === "even" && w % 2 === 1) continue;
      weeks.add(w);
    }
  }

  const list = [...weeks].sort((a, b) => a - b);
  if (list.length === 0) {
    return {
      weeks: Array.from({ length: 16 }, (_, i) => i + 1),
      oddEven: "all",
      weekText: raw || "1-16周",
    };
  }
  const oddEven: WeekParity =
    modes.size === 1
      ? [...modes][0]!
      : list.every((w) => w % 2 === 1) && list.length > 1
        ? "odd"
        : list.every((w) => w % 2 === 0) && list.length > 1
          ? "even"
          : "all";
  return { weeks: list, oddEven, weekText: raw || formatWeeksSummary(list, oddEven) };
}

export function formatWeeksSummary(weeks: readonly number[], oddEven: WeekParity = "all"): string {
  const sorted = [...new Set(weeks.filter((w) => w >= 1 && w <= 30))].sort((a, b) => a - b);
  if (sorted.length === 0) return "未选周";
  const step = oddEven === "all" ? 1 : 2;
  const ranges: string[] = [];
  let start = sorted[0]!;
  let prev = sorted[0]!;
  for (let i = 1; i < sorted.length; i += 1) {
    const cur = sorted[i]!;
    if (cur - prev === step) {
      prev = cur;
    } else {
      ranges.push(start === prev ? `${start}` : `${start}-${prev}`);
      start = cur;
      prev = cur;
    }
  }
  ranges.push(start === prev ? `${start}` : `${start}-${prev}`);
  const suffix = oddEven === "odd" ? "周(单)" : oddEven === "even" ? "周(双)" : "周";
  return `${ranges.join(",")}${suffix}`;
}

export type ExpandedCourseSlot = CourseSlotInput & { weekNum: number };

/**
 * 纯前端全学期展开：把识别出的每门课按固定周/单双周展开成带精确时间戳的日程槽位。
 */
export function expandCoursesInWeb(
  courses: readonly ParsedCourse[],
  semesterStartMonday: string,
  totalWeeks = 20,
  sectionTimes: Record<number, [string, string]> = DEFAULT_SECTION_TIMES,
): ExpandedCourseSlot[] {
  const startMon = parseDateKey(mondayOfDateKey(semesterStartMonday));
  const maxW = Math.max(1, Math.min(30, Number(totalWeeks) || 20));
  const slots: ExpandedCourseSlot[] = [];

  const times = sectionTimes && Object.keys(sectionTimes).length > 0
    ? { ...DEFAULT_SECTION_TIMES, ...sectionTimes }
    : DEFAULT_SECTION_TIMES;

  for (const c of courses) {
    const sPair = times[c.startSection] ?? times[1] ?? DEFAULT_SECTION_TIMES[1]!;
    const ePair = times[c.endSection] ?? times[c.startSection] ?? sPair;
    const [sh, sm] = sPair[0].split(":").map(Number);
    const [eh, em] = ePair[1].split(":").map(Number);
    const validWeeks = Array.isArray(c.weeks) ? c.weeks : [];

    for (const weekNum of validWeeks) {
      if (weekNum < 1 || weekNum > maxW) continue;
      if (c.oddEven === "odd" && weekNum % 2 === 0) continue;
      if (c.oddEven === "even" && weekNum % 2 === 1) continue;
      const dt = new Date(startMon);
      dt.setDate(startMon.getDate() + (weekNum - 1) * 7 + (Math.max(1, Math.min(7, c.dayOfWeek)) - 1));
      const startDt = new Date(dt.getFullYear(), dt.getMonth(), dt.getDate(), sh || 8, sm || 0, 0);
      const endDt = new Date(dt.getFullYear(), dt.getMonth(), dt.getDate(), eh || 9, em || 40, 0);
      slots.push({
        courseName: c.courseName,
        weekNum,
        startAtMs: startDt.getTime(),
        endAtMs: endDt.getTime(),
        campus: c.campus,
        classroom: c.classroom,
        teacher: c.teacher,
      });
    }
  }

  return slots.sort((a, b) => a.startAtMs - b.startAtMs);
}

export function defaultSemesterConfig(): SemesterConfig {
  const todayKey = formatDateKey(new Date());
  const month = new Date().getMonth() + 1;
  const year = new Date().getFullYear();
  // 春季通常 2 月底/3 月初开学，秋季通常 9 月初开学
  const guessStart =
    month >= 8 || month === 1
      ? mondayOfDateKey(`${month === 1 ? year - 1 : year}-09-01`)
      : mondayOfDateKey(`${year}-02-24`);
  return {
    semesterStartMonday: guessStart,
    totalWeeks: 20,
    anchorMode: "anchor",
    anchorDate: todayKey,
    anchorWeek: Math.max(1, Math.min(20, computeTeachingWeek(todayKey, guessStart, 20).weekNum || 1)),
  };
}
