/**
 * 教务系统网页课表全量无 AI 确定性解析器（5 层策略流水线）：
 *
 * 1. Embedded JS 解析（树维/金智 `TaskActivity`、正方/通用 `kbList` JSON）；
 * 2. HTML Grid `<table>` 矩阵解析（自动合并 `el-table`/`ant-table`/`datagrid` 分体表头、深扫前 12 行、支持大节/小节/时刻映射与 `<span title>` 结构化标签）；
 * 3. HTML 列表 `<table>` 解析（支持独立「校区」「教师」「地点」「周次」「时间」列与分体表头）；
 * 4. 现代非表格 `<div>` / CSS Grid / Flex 几何坐标投影解析（用星期列 `x` 区间 + 节次行 `y` 区间定位课程卡片）；
 * 5. 纯文本块兜底解析（兼容打印页与简版课表）。
 *
 * 每门课均完整提取并分离：`courseName`、`teacher`、`campus`（校区）、`classroom`（教室）、`dayOfWeek`、`startSection..endSection`、`weeks`、`oddEven`。
 */
import { useLlmStore } from "../../store/llm.js";
import { findSchoolPresetByUrl } from "./schools.js";
import {
  DEFAULT_SECTION_TIMES,
  formatWeeksSummary,
  parseWeekExpression,
  type ParsedCourse,
} from "./weeks.js";

export interface ExtractedTableCell {
  text: string;
  isOrigin?: boolean;
  rowSpan?: number;
  colSpan?: number;
}

export interface ExtractedTable {
  id?: string;
  className?: string;
  rows: ExtractedTableCell[][];
}

export interface ExtractedGeoBox {
  text: string;
  left: number;
  right: number;
  top: number;
  bottom: number;
}

export interface ExtractedApiPayload {
  url: string;
  text: string;
}

export interface ExtractedZhengfangCell {
  tdId: string;
  rowSpan?: number;
  colSpan?: number;
  lines: string[];
}

export interface ExtractedFrameData {
  url: string;
  title: string;
  apiPayloads?: ExtractedApiPayload[];
  zhengfangCells?: ExtractedZhengfangCell[];
  tables: ExtractedTable[];
  geoHeaders?: ExtractedGeoBox[];
  geoRows?: ExtractedGeoBox[];
  geoCards?: ExtractedGeoBox[];
  scriptHints?: string[];
  text: string;
  error?: string;
}

export interface ExtractedTimetablePayload {
  url: string;
  title: string;
  schoolName?: string;
  capturedAt?: number;
  frames: ExtractedFrameData[];
}

export interface ParseTimetableOptions {
  bigSectionMap?: Record<number, [number, number]>;
  sectionTimes?: Record<number, [string, string]>;
}

export interface TimetableParseResult {
  courses: ParsedCourse[];
  diagnostics: string;
  matchedBy: "api" | "zfcell" | "script" | "grid" | "list" | "divgrid" | "text" | "payload" | "llm" | "none";
  /** 从网页课表行头自动嗅探到的单节起止作息时间（至少命中 3 节才采信）。 */
  sniffedSectionTimes?: Record<number, [string, string]>;
}

const CN_NUM: Record<string, number> = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6 };

const WEEKDAY_TOKENS: Array<{ re: RegExp; day: number }> = [
  { re: /(?:星期一|周一|\bMon(?:day)?\b)/i, day: 1 },
  { re: /(?:星期二|周二|\bTue(?:sday)?\b)/i, day: 2 },
  { re: /(?:星期三|周三|\bWed(?:nesday)?\b)/i, day: 3 },
  { re: /(?:星期四|周四|\bThu(?:rsday)?\b)/i, day: 4 },
  { re: /(?:星期五|周五|\bFri(?:day)?\b)/i, day: 5 },
  { re: /(?:星期六|周六|\bSat(?:urday)?\b)/i, day: 6 },
  { re: /(?:星期[日天]|周[日天]|\bSun(?:day)?\b)/i, day: 7 },
];

const EXPLICIT_CAMPUS_PREFIX_RE =
  /^((?:[\u4e00-\u9fa5]{1,8}(?:校区|校部)|校?本部))(?:[\s·\-()（）]*(.*))?$/;
const PROPER_CAMPUS_RE =
  /^((?:金银湖|常青|余家头|马房山|紫金港|玉泉|西溪|华家池|之江|邯郸|枫林|江湾|张江|兴庆|雁塔|九龙湖|四牌楼|丁家桥|清水河|卫津路|北洋园|良乡|学院路|望江|江安|华西|仙林|鼓楼|宝山|嘉定|四平|徐汇|闵行))(?:[\s·\-()（）]*(.*))?$/;

/**
 * 把「校区 + 教室」组合字符串 cleanly 拆分为 `{ campus, classroom }`。
 */
export function splitCampusAndRoom(
  rawLocation: string,
  explicitCampus = "",
): { campus: string; classroom: string } {
  let campus = String(explicitCampus || "").trim();
  let raw = String(rawLocation || "").trim();
  if (!raw) return { campus, classroom: "" };

  // 先处理显式「(常青校区)科教楼205」或「（金银湖校区）教二-301」
  const parenCampus = /^[(（]([\u4e00-\u9fa5]{2,10}(?:校区|校部|本部))[)）]\s*(.*)$/.exec(raw);
  if (parenCampus) {
    if (!campus) campus = parenCampus[1]!.trim();
    raw = parenCampus[2]!.trim();
    return { campus, classroom: raw };
  }

  const m = EXPLICIT_CAMPUS_PREFIX_RE.exec(raw) ?? PROPER_CAMPUS_RE.exec(raw);
  if (m) {
    const matchedCampus = m[1]!.trim();
    const rest = (m[2] || "").replace(/^[)）\s·\-]+/, "").trim();
    if (rest) {
      if (!campus) {
        campus = matchedCampus.endsWith("校区") || matchedCampus.endsWith("校部") || matchedCampus.endsWith("本部")
          ? matchedCampus
          : `${matchedCampus}校区`;
      }
      return { campus, classroom: rest };
    }
    if (matchedCampus.endsWith("校区") || matchedCampus.endsWith("校部") || matchedCampus.endsWith("本部")) {
      return { campus: campus || matchedCampus, classroom: "" };
    }
  }

  // 若字符串中间带有「XX校区」
  const inlineCampus = /\s+([\u4e00-\u9fa5]{2,8}校区)\b/.exec(raw);
  if (inlineCampus) {
    if (!campus) campus = inlineCampus[1]!.trim();
    raw = raw.replace(inlineCampus[0], "").trim();
  }

  return { campus, classroom: raw };
}

function detectWeekday(cellText: string): number | null {
  for (const item of WEEKDAY_TOKENS) {
    if (item.re.test(cellText)) return item.day;
  }
  return null;
}

function mapClockToSection(clockStr: string, sectionTimes: Record<number, [string, string]>): number | null {
  const m = /(\d{1,2})[:：](\d{2})/.exec(clockStr);
  if (!m) return null;
  const targetMin = Number(m[1]) * 60 + Number(m[2]);
  let bestSec: number | null = null;
  let bestDiff = Number.POSITIVE_INFINITY;
  for (const [secStr, pair] of Object.entries(sectionTimes)) {
    const [sh, sm] = pair[0].split(":").map(Number);
    const diff = Math.abs(sh! * 60 + sm! - targetMin);
    if (diff < bestDiff) {
      bestDiff = diff;
      bestSec = Number(secStr);
    }
  }
  return bestDiff <= 45 ? bestSec : null;
}

function detectSectionRange(
  rowHeaderText: string,
  fallbackSection: number | null,
  options: ParseTimetableOptions = {},
): [number, number] | null {
  const clean = rowHeaderText
    .replace(/\d{1,2}[:：]\d{2}(?:\s*[-~至到]\s*\d{1,2}[:：]\d{2})?/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  const bigMatch = /(?:第\s*)?([一二三四五六\d])\s*大节/.exec(clean);
  if (bigMatch) {
    const idx = CN_NUM[bigMatch[1]!] ?? Number(bigMatch[1]);
    if (idx >= 1 && idx <= 6) {
      return options.bigSectionMap?.[idx] ?? [idx * 2 - 1, idx * 2];
    }
  }

  const rangeMatch = /(?:第\s*)?(\d{1,2})\s*[-~至到]\s*(\d{1,2})\s*节?/.exec(clean);
  if (rangeMatch) {
    const s = Math.max(1, Math.min(13, Number(rangeMatch[1])));
    const e = Math.max(s, Math.min(13, Number(rangeMatch[2])));
    return [s, e];
  }
  const singleMatch = /(?:第\s*)?(\d{1,2})\s*节/.exec(clean) || /(?:^|\s)(\d{1,2})$/.exec(clean);
  if (singleMatch) {
    const s = Math.max(1, Math.min(13, Number(singleMatch[1])));
    return [s, s];
  }

  // 若行头是纯时刻（如 "08:00-09:35" / "13:30"），用学校作息反推小节号
  const times = options.sectionTimes ?? DEFAULT_SECTION_TIMES;
  const clockRange = /(\d{1,2}[:：]\d{2})\s*[-~至到]\s*(\d{1,2}[:：]\d{2})/.exec(rowHeaderText);
  if (clockRange) {
    const s1 = mapClockToSection(clockRange[1]!, times);
    const s2 = mapClockToSection(clockRange[2]!, {
      ...times,
      // 按结束时刻对齐节次结尾
      ...Object.fromEntries(Object.entries(times).map(([k, v]) => [k, [v[1], v[0]] as [string, string]])),
    });
    if (s1 !== null) {
      return [s1, s2 !== null && s2 >= s1 ? s2 : Math.min(13, s1 + 1)];
    }
  }
  const singleClock = /(\d{1,2}[:：]\d{2})/.exec(rowHeaderText);
  if (singleClock) {
    const s = mapClockToSection(singleClock[1]!, times);
    if (s !== null) return [s, s];
  }

  if (fallbackSection !== null && /(?:上午|下午|晚上|第)/.test(rowHeaderText)) {
    return [fallbackSection, fallbackSection];
  }
  return null;
}

function makeCourseId(c: Omit<ParsedCourse, "id">): string {
  return `${c.courseName}_${c.dayOfWeek}_${c.startSection}_${c.endSection}_${c.weeks.join(",")}`;
}

function isIgnorableHeaderOrEmpty(line: string): boolean {
  const t = line.trim();
  if (!t || t === "---COURSE_SPLIT---") return true;
  if (/^(?:节次|时间|星期[一二三四五六日天]|周[一二三四五六日天]|上午|下午|晚上|备注)$/.test(t)) return true;
  return false;
}

/**
 * 解析格子或卡片内单门课程的文本块，完整提取课程名、教师、校区、教室、节次与单双周。
 */
function parseCourseBlock(
  lines: string[],
  dayOfWeek: number,
  defaultStartSec: number,
  defaultEndSec: number,
  sourceUrl?: string,
): ParsedCourse | null {
  const cleanLines = lines.map((l) => l.trim()).filter((l) => l && l !== "---COURSE_SPLIT---");
  if (cleanLines.length === 0) return null;

  const joined = cleanLines.join("\n");
  if (cleanLines.length === 1 && cleanLines[0]!.length <= 2 && /^\d+$/.test(cleanLines[0]!)) return null;

  // 1. 节次提取
  let startSection = defaultStartSec;
  let endSection = defaultEndSec;
  const secMatch = /(?:\(|\{|\[|第)?\s*(\d{1,2})\s*[-~至到]\s*(\d{1,2})\s*节/.exec(joined);
  if (secMatch) {
    startSection = Math.max(1, Math.min(13, Number(secMatch[1])));
    endSection = Math.max(startSection, Math.min(13, Number(secMatch[2])));
  }

  // 2. 周次提取
  let weekRaw = "1-16周";
  const weekLineMatch =
    /(?:周数|周次|节\/周)?[:：\s]*([{\[(第]*\d{1,2}(?:\s*[-~至到,，、]\s*\d{1,2})*\s*(?:周|\(周\)|\[周\])?\s*(?:[(（\[]?\s*[单双]\s*[)）\]]?周?)?)/i.exec(
      joined,
    );
  const weekSpecific =
    /(?:第?\s*\d{1,2}\s*(?:[-~至到,，、]\s*\d{1,2})*\s*(?:周|\(周\))(?:\s*[(（\[]?[单双][)）\]]?)?|\d{1,2}\s*[-~至到]\s*\d{1,2}\s*[(（\[]\s*[单双]\s*[)）\]](?:周)?)/.exec(
      joined,
    );
  if (weekSpecific) weekRaw = weekSpecific[0];
  else if (weekLineMatch && /\d/.test(weekLineMatch[1]!) && !/\d{1,2}[:：]\d{2}/.test(weekLineMatch[0])) {
    weekRaw = weekLineMatch[1]!;
  }
  const { weeks, oddEven, weekText } = parseWeekExpression(weekRaw);

  // 3. 校区 / 教室 / 教师 / 课程名提取（优先读取带标签提示的行）
  let rawCampus = "";
  let rawRoom = "";
  let teacher = "";
  const candidateNames: string[] = [];

  for (const line of cleanLines) {
    if (isIgnorableHeaderOrEmpty(line)) continue;

    const campusPrefixed = /^校区[:：]\s*(.+)/.exec(line);
    if (campusPrefixed) {
      rawCampus = campusPrefixed[1]!.trim();
      continue;
    }
    const roomPrefixed = /^(?:上课)?(?:地点|教室|场地)[:：]\s*(.+)/.exec(line);
    if (roomPrefixed) {
      rawRoom = roomPrefixed[1]!.trim();
      continue;
    }
    const teacherPrefixed = /^(?:任课)?(?:教师|老师|主讲(?:教师)?)[:：]\s*(.+)/.exec(line);
    if (teacherPrefixed) {
      teacher = teacherPrefixed[1]!.replace(/[(（][^）)]*(?:教授|讲师|师|博|硕)[)）]/g, "").trim();
      continue;
    }
    const secWeekPrefixed = /^(?:节\/周|周次|周数|节次)[:：]\s*(.+)/.exec(line);
    if (secWeekPrefixed) {
      continue;
    }

    if (/^(?:教学班|学分|考核|总学时|周学时|课程性质|开课学院|选课备注|教学班组成)[:：]/.test(line)) continue;

    // 同一行可能把「周次 + 教师 + 地点」挤在一起（如 "1-16(周) 李明 教三302"）
    if (/^\(?第?\d{1,2}[-~,，、]/.test(line) || /\d{1,2}-\d{1,2}节/.test(line) || /\d{1,2}-\d{1,2}\s*\(?周/.test(line)) {
      const stripped = line
        .replace(/[(（\[{]?第?\s*\d{1,2}\s*[-~至到,，、]\s*\d{1,2}\s*节?[)）\]}]?/g, " ")
        .replace(/[(（\[{]?第?\s*\d{1,2}(?:\s*[-~至到,，、]\s*\d{1,2})*\s*(?:周|\(周\))(?:\s*[(（\[]?[单双][)）\]]?)?[)）\]}]?/g, " ")
        .replace(/\s+/g, " ")
        .trim();
      if (stripped) {
        for (const tok of stripped.split(/\s+/)) {
          if (!rawRoom && /(?:金银湖|常青|启航|主楼|基础楼|逸夫|科教|楼|室|馆|教|院|区|实验室|机房|\d+#\d+|\d{3,4}|[A-Za-z]-?\d{3}|\d{2}[A-Za-z])/.test(tok)) {
            rawRoom = tok;
          } else if (!teacher && /^[\u4e00-\u9fa5]{2,5}$/.test(tok)) {
            teacher = tok;
          }
        }
      }
      continue;
    }
    candidateNames.push(line);
  }

  let courseName = candidateNames[0] ?? cleanLines[0]!;
  courseName = courseName
    .replace(/^[★☆●◆]\s*/, "")
    .replace(/[(（]\s*\d{1,2}\s*[-~至到]\s*\d{1,2}\s*节\s*[)）]/g, "")
    .replace(/\{.*?\}/g, "")
    .trim();
  if (!courseName || /^(?:空|无课|-+|暂无.*)$/.test(courseName)) return null;

  for (const extra of candidateNames.slice(1)) {
    const cleanExtra = extra.replace(/[(（](?:教授|副教授|讲师|助教)[)）]/g, "").trim();
    if (!rawRoom && /(?:金银湖|常青|启航|主楼|基础楼|逸夫|科教|楼|室|馆|教|院|区|实验室|操场|机房|\d+#\d+|\d{3,4}|[A-Za-z]-?\d{3}|\d{2}[A-Za-z])/.test(cleanExtra)) {
      rawRoom = cleanExtra;
    } else if (!teacher && cleanExtra.length <= 14 && !/\d{2}/.test(cleanExtra)) {
      teacher = cleanExtra;
    }
  }

  const { campus, classroom } = splitCampusAndRoom(rawRoom, rawCampus);

  const base: Omit<ParsedCourse, "id"> = {
    courseName,
    dayOfWeek,
    startSection,
    endSection,
    weeks,
    oddEven,
    weekText,
    campus,
    classroom,
    teacher,
    sourceUrl,
  };
  return { ...base, id: makeCourseId(base) };
}

function splitCellCourseBlocks(rawText: string): string[][] {
  const text = String(rawText || "").trim();
  if (!text) return [];
  const rawSections = text.split("---COURSE_SPLIT---");
  const blocks: string[][] = [];

  for (const part of rawSections) {
    const lines = part.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (lines.length === 0) continue;
    let buf: string[] = [];
    for (const line of lines) {
      if (buf.length >= 2 && /^(?:\(\d{1,2}-\d{1,2}节\)|[★☆])/.test(line) && buf.some((b) => /\d+-\d+周/.test(b))) {
        blocks.push(buf);
        buf = [line];
      } else {
        buf.push(line);
      }
    }
    if (buf.length > 0) blocks.push(buf);
  }
  return blocks;
}

/**
 * 将现代框架（ElementUI `el-table` / AntD `ant-table` / EasyUI `datagrid`）拆开的
 * 「仅表头 table + 仅表体 table」自动合并成同一张表。
 */
function mergeSplitHeaderTables(tables: readonly ExtractedTable[]): ExtractedTable[] {
  const merged: ExtractedTable[] = [];
  for (let i = 0; i < tables.length; i += 1) {
    const cur = tables[i]!;
    const next = tables[i + 1];
    if (
      next &&
      cur.rows.length >= 1 &&
      cur.rows.length <= 3 &&
      next.rows.length >= 1 &&
      Math.abs((cur.rows[0]?.length ?? 0) - (next.rows[0]?.length ?? 0)) <= 1
    ) {
      const headerHit = cur.rows.some((row) => {
        const weekdays = row.filter((c) => detectWeekday(c.text) !== null).length;
        const listCols = row.filter((c) => /课程|时间|节次|周次|教室|地点|教师|校区/.test(c.text)).length;
        return weekdays >= 3 || listCols >= 2;
      });
      if (headerHit) {
        merged.push({
          id: next.id || cur.id,
          className: next.className || cur.className,
          rows: [...cur.rows, ...next.rows],
        });
        i += 1;
        continue;
      }
    }
    merged.push(cur);
  }
  return merged;
}

function parseGridTable(
  table: ExtractedTable,
  sourceUrl?: string,
  options: ParseTimetableOptions = {},
): ParsedCourse[] {
  const rows = table.rows;
  if (!rows || rows.length < 2) return [];

  // 向下最多扫 12 行，兼容页面标题行、学号信息行占位在表头上方的情形
  let headerRowIdx = -1;
  const colToDay = new Map<number, number>();
  for (let r = 0; r < Math.min(12, rows.length); r += 1) {
    const mapping = new Map<number, number>();
    for (let c = 0; c < rows[r]!.length; c += 1) {
      const day = detectWeekday(rows[r]![c]!.text);
      if (day !== null) mapping.set(c, day);
    }
    if (mapping.size >= 3) {
      headerRowIdx = r;
      for (const [k, v] of mapping) colToDay.set(k, v);
      break;
    }
  }
  if (headerRowIdx < 0) return [];

  const parsed: ParsedCourse[] = [];
  let autoSec = 1;

  for (let r = headerRowIdx + 1; r < rows.length; r += 1) {
    const row = rows[r]!;
    const labelText = [row[0]?.text || "", row[1]?.text || ""].filter((s) => !detectWeekday(s)).join(" ");
    const secRange = detectSectionRange(labelText, autoSec, options);
    if (secRange) autoSec = secRange[1] + 1;
    const defaultStart = secRange ? secRange[0] : Math.max(1, r - headerRowIdx);

    for (const [colIdx, dayOfWeek] of colToDay) {
      const cell = row[colIdx];
      if (!cell || cell.isOrigin === false) continue;
      const cellText = cell.text.trim();
      if (!cellText) continue;
      const rowSpan = Math.max(1, Math.min(8, Number(cell.rowSpan || 1)));
      const defaultEnd = secRange && rowSpan === 1
        ? secRange[1]
        : Math.min(13, defaultStart + rowSpan - 1);

      const blocks = splitCellCourseBlocks(cellText);
      for (const lines of blocks) {
        const course = parseCourseBlock(lines, dayOfWeek, defaultStart, defaultEnd, sourceUrl);
        if (course) parsed.push(course);
      }
    }
  }

  return parsed;
}

function parseListTable(table: ExtractedTable, sourceUrl?: string): ParsedCourse[] {
  const rows = table.rows;
  if (!rows || rows.length < 2) return [];

  let headerRowIdx = -1;
  let nameCol = -1;
  let timeCol = -1;
  let dayCol = -1;
  let secCol = -1;
  let weekCol = -1;
  let campusCol = -1;
  let roomCol = -1;
  let teacherCol = -1;

  for (let r = 0; r < Math.min(6, rows.length); r += 1) {
    const header = rows[r]!.map((c) => c.text.trim());
    const nIdx = header.findIndex((h) => /^课程(?:名|名称)?$|课程名称|课程名/.test(h));
    const tIdx = header.findIndex((h) => /上课时间|时间节次|节次时间|上课日期|时间/.test(h));
    const dIdx = header.findIndex((h) => /^(?:星期|周几)$/.test(h));
    const sIdx = header.findIndex((h) => /^(?:节次|节数|小节|起止节次)$/.test(h));
    if (nIdx >= 0 && (tIdx >= 0 || dIdx >= 0 || sIdx >= 0)) {
      headerRowIdx = r;
      nameCol = nIdx;
      timeCol = tIdx;
      dayCol = dIdx;
      secCol = sIdx;
      weekCol = header.findIndex((h) => /周次|周数|教学周|起止周/.test(h));
      campusCol = header.findIndex((h) => /校区/.test(h));
      roomCol = header.findIndex((h) => /地点|教室|场地/.test(h));
      teacherCol = header.findIndex((h) => /教师|老师|主讲/.test(h));
      break;
    }
  }

  if (headerRowIdx < 0 || nameCol < 0) return [];

  const parsed: ParsedCourse[] = [];
  for (let r = headerRowIdx + 1; r < rows.length; r += 1) {
    const row = rows[r]!;
    const courseName = (row[nameCol]?.text || "").trim();
    if (!courseName) continue;

    const combinedTime = [
      dayCol >= 0 ? row[dayCol]?.text || "" : "",
      secCol >= 0 ? row[secCol]?.text || "" : "",
      timeCol >= 0 ? row[timeCol]?.text || "" : "",
    ]
      .filter(Boolean)
      .join(" ");
    if (!combinedTime) continue;

    const chunks = (timeCol >= 0 && dayCol < 0 ? (row[timeCol]?.text || "") : combinedTime)
      .split(/\r?\n|；|;/)
      .map((s) => s.trim())
      .filter(Boolean);

    for (const chunk of chunks) {
      const day = detectWeekday(chunk) ?? (dayCol >= 0 ? detectWeekday(row[dayCol]?.text || "") : null);
      if (day === null) continue;
      const secMatch = /(\d{1,2})\s*[-~至到]\s*(\d{1,2})\s*节?/.exec(chunk);
      const sSec = secMatch ? Math.max(1, Math.min(13, Number(secMatch[1]))) : 1;
      const eSec = secMatch ? Math.max(sSec, Math.min(13, Number(secMatch[2]))) : sSec + 1;
      const weekCandidate = weekCol >= 0 ? row[weekCol]?.text || chunk : chunk;
      const { weeks, oddEven, weekText } = parseWeekExpression(weekCandidate);
      const { campus, classroom } = splitCampusAndRoom(
        roomCol >= 0 ? (row[roomCol]?.text || "").trim() : "",
        campusCol >= 0 ? (row[campusCol]?.text || "").trim() : "",
      );
      const base: Omit<ParsedCourse, "id"> = {
        courseName,
        dayOfWeek: day,
        startSection: sSec,
        endSection: eSec,
        weeks,
        oddEven,
        weekText,
        campus,
        classroom,
        teacher: teacherCol >= 0 ? (row[teacherCol]?.text || "").trim() : "",
        sourceUrl,
      };
      parsed.push({ ...base, id: makeCourseId(base) });
    }
  }
  return parsed;
}

function findClosingParenOutsideQuotes(text: string): number {
  let quote: string | null = null;
  let escaped = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\") {
      escaped = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ")") {
      return i;
    }
  }
  return -1;
}

/**
 * 策略 1 · 解析网页内联 JS 数据（树维/金智 `TaskActivity` 与正方/自研 `kbList` JSON）。
 */
function parseScriptHints(
  scriptHints: readonly string[] = [],
  sourceUrl?: string,
): ParsedCourse[] {
  const out: ParsedCourse[] = [];
  for (const script of scriptHints) {
    // 1A. 树维 / 金智 EAMS: activity = new TaskActivity(teacherId, teacherName, courseId, courseName, roomId, roomName, vaildWeeks, ...)
    if (script.includes("TaskActivity")) {
      const blocks = script.split(/new\s+TaskActivity\s*\(/);
      for (let i = 1; i < blocks.length; i += 1) {
        const chunk = blocks[i]!;
        const argsEnd = findClosingParenOutsideQuotes(chunk);
        if (argsEnd < 0) continue;
        const argsRaw = chunk.slice(0, argsEnd);
        const strArgs = Array.from(argsRaw.matchAll(/["']([^"']*)["']/g)).map((m) => m[1]!);
        if (strArgs.length < 7) continue;
        const teacher = strArgs[1]?.trim() || "";
        const courseName = strArgs[3]?.replace(/\([A-Za-z0-9]{4,}\)$/, "").trim() || strArgs[3]?.trim() || "";
        const { campus, classroom } = splitCampusAndRoom(strArgs[5] || "");
        const weekMask = strArgs[6] || "";
        const weeks: number[] = [];
        for (let w = 1; w < weekMask.length && w <= 30; w += 1) {
          if (weekMask[w] === "1") weeks.push(w);
        }
        const oddEven =
          weeks.length > 1 && weeks.every((w) => w % 2 === 1)
            ? "odd"
            : weeks.length > 1 && weeks.every((w) => w % 2 === 0)
              ? "even"
              : "all";
        const rest = chunk.slice(argsEnd);
        const indexMatches = Array.from(rest.matchAll(/index\s*=\s*(\d+)\s*\*\s*unitCount\s*\+\s*(\d+)/g));
        const unitSecs = new Map<number, number[]>();
        for (const im of indexMatches) {
          const day = Number(im[1]) + 1;
          const sec = Number(im[2]) + 1;
          if (day < 1 || day > 7 || sec < 1 || sec > 13) continue;
          const arr = unitSecs.get(day) ?? [];
          arr.push(sec);
          unitSecs.set(day, arr);
        }
        if (!courseName) continue;
        for (const [dayOfWeek, secs] of unitSecs) {
          const startSection = Math.min(...secs);
          const endSection = Math.max(...secs);
          const resolvedWeeks = weeks.length > 0 ? weeks : Array.from({ length: 16 }, (_, k) => k + 1);
          const base: Omit<ParsedCourse, "id"> = {
            courseName,
            dayOfWeek,
            startSection,
            endSection,
            weeks: resolvedWeeks,
            oddEven,
            weekText: formatWeeksSummary(resolvedWeeks, oddEven),
            campus,
            classroom,
            teacher,
            sourceUrl,
          };
          out.push({ ...base, id: makeCourseId(base) });
        }
      }
    }

    // 1B. 正方/自研内联 JSON (`kbList: [...]`)
    const kbListMatch = /"kbList"\s*:\s*(\[[\s\S]*?\])/.exec(script);
    if (kbListMatch) {
      try {
        const list = JSON.parse(kbListMatch[1]!) as Array<Record<string, unknown>>;
        for (const item of list) {
          const course = normalizeKbListRow(item, sourceUrl);
          if (course) out.push(course);
        }
      } catch {
        /* 忽略非法 JSON 片段 */
      }
    }
  }
  return out;
}

function normalizeKbListRow(item: Record<string, unknown>, sourceUrl?: string): ParsedCourse | null {
  const courseName = String(item.kcmc ?? item.courseName ?? item.kcm ?? "").trim();
  if (!courseName) return null;
  const day =
    Number(item.xqj ?? item.dayOfWeek ?? item.day ?? 0) ||
    detectWeekday(String(item.xqjmc ?? "")) ||
    1;
  const jcRaw = String(item.jcs ?? item.jcor ?? item.jc ?? item.sections ?? "1-2");
  const jcMatch = /(\d{1,2})\s*[-~至到,，]\s*(\d{1,2})/.exec(jcRaw);
  const jcSingle = /(\d{1,2})/.exec(jcRaw);
  const sSec = jcMatch ? Number(jcMatch[1]) : jcSingle ? Number(jcSingle[1]) : 1;
  const eSec = jcMatch ? Number(jcMatch[2]) : sSec + 1;
  const { weeks, oddEven, weekText } = parseWeekExpression(String(item.zcd ?? item.zc ?? item.weekText ?? "1-16周"));
  const { campus, classroom } = splitCampusAndRoom(
    String(item.cdmc ?? item.classroom ?? item.room ?? item.jxdd ?? ""),
    String(item.xqmc ?? item.campus ?? ""),
  );
  const base: Omit<ParsedCourse, "id"> = {
    courseName,
    dayOfWeek: Math.max(1, Math.min(7, day)),
    startSection: Math.max(1, sSec),
    endSection: Math.min(13, Math.max(sSec, eSec)),
    weeks,
    oddEven,
    weekText,
    campus,
    classroom,
    teacher: String(item.xm ?? item.js ?? item.teacher ?? "").trim(),
    sourceUrl,
  };
  return { ...base, id: makeCourseId(base) };
}

/**
 * 策略 0 · 解析页面同源直采或 XHR/Fetch 嗅探到的教务 JSON 接口载荷（正方 `kbList` 等）。
 */
function parseApiPayloads(
  apiPayloads: readonly ExtractedApiPayload[] = [],
  sourceUrl?: string,
): ParsedCourse[] {
  const out: ParsedCourse[] = [];
  for (const entry of apiPayloads) {
    const txt = String(entry.text || "").trim();
    if (!txt) continue;
    if (txt.includes("TaskActivity")) {
      out.push(...parseScriptHints([txt], entry.url || sourceUrl));
      continue;
    }
    try {
      const json = JSON.parse(txt) as unknown;
      const list = Array.isArray(json)
        ? json
        : json && typeof json === "object"
          ? ((json as Record<string, unknown>).kbList as unknown[] | undefined) ??
            ((json as Record<string, unknown>).courses as unknown[] | undefined) ??
            ((json as Record<string, unknown>).rows as unknown[] | undefined) ??
            ((json as Record<string, unknown>).list as unknown[] | undefined) ??
            (((json as Record<string, unknown>).datas as Record<string, unknown> | undefined)?.rows as unknown[] | undefined)
          : undefined;
      if (!Array.isArray(list)) continue;
      for (const item of list) {
        if (!item || typeof item !== "object") continue;
        const c = normalizeKbListRow(item as Record<string, unknown>, entry.url || sourceUrl);
        if (c) out.push(c);
      }
    } catch {
      /* 忽略非 JSON 响应 */
    }
  }
  return out;
}

/**
 * 策略 1 · 解析正方 V9 `<td id="星期-节次">` + `.timetable_con` 结构化卡片。
 */
function parseZhengfangCells(
  cells: readonly ExtractedZhengfangCell[] = [],
  sourceUrl?: string,
): ParsedCourse[] {
  const out: ParsedCourse[] = [];
  for (const cell of cells) {
    const idMatch = /^(\d{1,2})-(\d{1,2})$/.exec(String(cell.tdId || "").trim());
    if (!idMatch) continue;
    const dayOfWeek = Math.max(1, Math.min(7, Number(idMatch[1])));
    const defaultStart = Math.max(1, Math.min(13, Number(idMatch[2])));
    const defaultEnd = Math.min(13, defaultStart + Math.max(1, Number(cell.rowSpan || 1)) - 1);
    const blocks = splitCellCourseBlocks((cell.lines || []).join("\n"));
    for (const lines of blocks) {
      const course = parseCourseBlock(lines, dayOfWeek, defaultStart, defaultEnd, sourceUrl);
      if (course) out.push(course);
    }
  }
  return out;
}

/**
 * 策略 4 · 非表格 `div` / CSS Grid 几何坐标投影解析：
 * 用页面可见的星期表头水平位置 (`left..right`) 和节次/时刻行垂直位置 (`top..bottom`) 定位课表卡片。
 */
function parseGeometricDivGrid(
  frame: ExtractedFrameData,
  options: ParseTimetableOptions = {},
): ParsedCourse[] {
  const headers = frame.geoHeaders ?? [];
  const rowLabels = frame.geoRows ?? [];
  const cards = frame.geoCards ?? [];
  if (headers.length < 3 || cards.length === 0) return [];

  const dayCols = headers
    .map((h) => ({ ...h, day: detectWeekday(h.text), cx: (h.left + h.right) / 2 }))
    .filter((h): h is ExtractedGeoBox & { day: number; cx: number } => h.day !== null);
  if (dayCols.length < 3) return [];

  const secRows = rowLabels
    .map((r) => ({ ...r, range: detectSectionRange(r.text, null, options), cy: (r.top + r.bottom) / 2 }))
    .filter((r): r is ExtractedGeoBox & { range: [number, number]; cy: number } => r.range !== null)
    .sort((a, b) => a.cy - b.cy);

  const out: ParsedCourse[] = [];
  for (const card of cards) {
    const cx = (card.left + card.right) / 2;
    // 优先找水平区间包含中心点的星期列，否则找中心距最近的星期列
    let matchedCol = dayCols.find((col) => cx >= col.left - 8 && cx <= col.right + 8);
    if (!matchedCol) {
      matchedCol = [...dayCols].sort((a, b) => Math.abs(a.cx - cx) - Math.abs(b.cx - cx))[0];
    }
    if (!matchedCol) continue;

    let defaultStart = 1;
    let defaultEnd = 2;
    if (secRows.length > 0) {
      const overlapping = secRows.filter((sr) => sr.bottom >= card.top + 4 && sr.top <= card.bottom - 4);
      if (overlapping.length > 0) {
        defaultStart = Math.min(...overlapping.map((o) => o.range[0]));
        defaultEnd = Math.max(...overlapping.map((o) => o.range[1]));
      } else {
        const cardCy = (card.top + card.bottom) / 2;
        const nearest = [...secRows].sort((a, b) => Math.abs(a.cy - cardCy) - Math.abs(b.cy - cardCy))[0]!;
        defaultStart = nearest.range[0];
        defaultEnd = nearest.range[1];
      }
    }

    const blocks = splitCellCourseBlocks(card.text);
    for (const lines of blocks) {
      const course = parseCourseBlock(lines, matchedCol.day, defaultStart, defaultEnd, frame.url);
      if (course) out.push(course);
    }
  }
  return out;
}

/**
 * 策略 5 · 纯文本兜底提取：扫描页面正文内「星期X + 节次/周次」连续行块。
 */
function parseFreeformText(text: string, sourceUrl?: string): ParsedCourse[] {
  const raw = String(text || "").trim();
  if (!raw) return [];
  const paragraphs = raw.split(/\n{2,}/).map((p) => p.split(/\r?\n/).map((l) => l.trim()).filter(Boolean));
  const out: ParsedCourse[] = [];

  for (const lines of paragraphs) {
    if (lines.length === 0) continue;
    const joined = lines.join(" ");
    const day = detectWeekday(joined);
    const hasWeekOrSec = /\d{1,2}\s*[-~至到]\s*\d{1,2}\s*(?:周|节)/.test(joined);
    if (day === null || !hasWeekOrSec) continue;

    // 剥离「星期一」等开头后交给 parseCourseBlock 解析
    const cleanedLines = lines
      .map((l) => l.replace(/(?:星期[一二三四五六日天]|周[一二三四五六日天])/g, " ").trim())
      .filter(Boolean);
    const course = parseCourseBlock(cleanedLines, day, 1, 2, sourceUrl);
    if (course) out.push(course);
  }
  return out;
}

export function deduplicateCourses(courses: readonly ParsedCourse[]): ParsedCourse[] {
  const byId = new Map<string, ParsedCourse>();
  for (const c of courses) {
    if (!byId.has(c.id)) byId.set(c.id, c);
  }
  return [...byId.values()].sort(
    (a, b) => a.dayOfWeek - b.dayOfWeek || a.startSection - b.startSection || a.courseName.localeCompare(b.courseName, "zh-Hans-CN"),
  );
}

function padClock(raw: string): string {
  const m = /^(\d{1,2})[:：](\d{2})$/.exec(raw.trim());
  if (!m) return raw.trim();
  return `${String(Number(m[1])).padStart(2, "0")}:${m[2]}`;
}

/**
 * 从网页表格左侧行头或几何区块中自动嗅探单节起止作息时间（例如 "第1节 08:10-08:55"）。
 */
export function sniffSectionTimesFromFrames(
  frames: readonly ExtractedFrameData[],
): Record<number, [string, string]> | undefined {
  const sniffed: Record<number, [string, string]> = {};
  const singleSecClockRe =
    /(?:^|[^\d\-~至到])第?\s*(\d{1,2})\s*(?:小?节|课)?\s*[\s(（\[【]*(\d{1,2}[:：]\d{2})\s*[-~至到—]+\s*(\d{1,2}[:：]\d{2})/;

  const inspectText = (text: string) => {
    const clean = String(text || "").replace(/\s+/g, " ").trim();
    if (!clean || clean.length > 80) return;
    if (/\d+\s*[-~至到]\s*\d+\s*节|大节/.test(clean)) return;
    const m = singleSecClockRe.exec(clean);
    if (!m) return;
    const sec = Number(m[1]);
    if (!Number.isInteger(sec) || sec < 1 || sec > 16) return;
    const st = padClock(m[2]!);
    const ed = padClock(m[3]!);
    const [sh, sm] = st.split(":").map(Number);
    const [eh, em] = ed.split(":").map(Number);
    const diff = (eh! * 60 + em!) - (sh! * 60 + sm!);
    if (diff < 25 || diff > 80) return;
    if (!sniffed[sec]) sniffed[sec] = [st, ed];
  };

  for (const frame of frames || []) {
    for (const table of frame.tables || []) {
      for (const row of table.rows || []) {
        for (const cell of row.slice(0, 2)) {
          inspectText(cell.text);
        }
      }
    }
    for (const box of frame.geoRows || []) {
      inspectText(box.text);
    }
  }

  return Object.keys(sniffed).length >= 3 ? sniffed : undefined;
}

/**
 * 无 AI 全量课表识别入口：依次运行 JS 数据、格子表（含分体表头）、列表、Div 几何坐标与纯文本 5 层识别。
 */
export function parseExtractedTimetableFrames(
  payload: ExtractedTimetablePayload,
  options: ParseTimetableOptions = {},
): TimetableParseResult {
  const apiCourses: ParsedCourse[] = [];
  const zfCellCourses: ParsedCourse[] = [];
  const scriptCourses: ParsedCourse[] = [];
  const gridCourses: ParsedCourse[] = [];
  const listCourses: ParsedCourse[] = [];
  const divGridCourses: ParsedCourse[] = [];
  const textCourses: ParsedCourse[] = [];

  const matchedPreset = findSchoolPresetByUrl(payload.url);
  const sniffedSectionTimes = sniffSectionTimesFromFrames(payload.frames || []);
  const baseTimes = options.sectionTimes ?? matchedPreset?.sectionTimes ?? DEFAULT_SECTION_TIMES;
  const resolvedOptions: ParseTimetableOptions = {
    ...options,
    bigSectionMap: options.bigSectionMap ?? matchedPreset?.bigSectionMap,
    sectionTimes: sniffedSectionTimes ? { ...baseTimes, ...sniffedSectionTimes } : baseTimes,
  };

  let totalTables = 0;
  let totalApiPayloads = 0;
  let totalZfCells = 0;
  const frameErrors: string[] = [];

  for (const frame of payload.frames || []) {
    if (frame.error) frameErrors.push(frame.error);
    if (frame.apiPayloads && frame.apiPayloads.length > 0) {
      totalApiPayloads += frame.apiPayloads.length;
      apiCourses.push(...parseApiPayloads(frame.apiPayloads, frame.url));
    }
    if (frame.zhengfangCells && frame.zhengfangCells.length > 0) {
      totalZfCells += frame.zhengfangCells.length;
      zfCellCourses.push(...parseZhengfangCells(frame.zhengfangCells, frame.url));
    }
    if (frame.scriptHints && frame.scriptHints.length > 0) {
      scriptCourses.push(...parseScriptHints(frame.scriptHints, frame.url));
    }
    const normalizedTables = mergeSplitHeaderTables(frame.tables || []);
    totalTables += normalizedTables.length;
    for (const table of normalizedTables) {
      const fromGrid = parseGridTable(table, frame.url, resolvedOptions);
      if (fromGrid.length > 0) gridCourses.push(...fromGrid);
      else listCourses.push(...parseListTable(table, frame.url));
    }
    divGridCourses.push(...parseGeometricDivGrid(frame, resolvedOptions));
    if (frame.text) {
      textCourses.push(...parseFreeformText(frame.text, frame.url));
    }
  }

  if (apiCourses.length > 0) {
    const deduped = deduplicateCourses(apiCourses);
    return {
      courses: deduped,
      matchedBy: "api",
      ...(sniffedSectionTimes ? { sniffedSectionTimes } : {}),
      diagnostics: `已从教务课表接口直采精准识别 ${deduped.length} 门课程安排（含教师/校区/教室）`,
    };
  }
  if (zfCellCourses.length > 0) {
    const deduped = deduplicateCourses(zfCellCourses);
    return {
      courses: deduped,
      matchedBy: "zfcell",
      ...(sniffedSectionTimes ? { sniffedSectionTimes } : {}),
      diagnostics: `已从教务课表卡片格网精准识别 ${deduped.length} 门课程安排`,
    };
  }
  if (gridCourses.length > 0) {
    const deduped = deduplicateCourses(gridCourses);
    return {
      courses: deduped,
      matchedBy: "grid",
      ...(sniffedSectionTimes ? { sniffedSectionTimes } : {}),
      diagnostics: `已从教务格子课表精准识别 ${deduped.length} 门课程安排`,
    };
  }
  if (scriptCourses.length > 0) {
    const deduped = deduplicateCourses(scriptCourses);
    return {
      courses: deduped,
      matchedBy: "script",
      ...(sniffedSectionTimes ? { sniffedSectionTimes } : {}),
      diagnostics: `已从教务页面数据直出识别 ${deduped.length} 门课程安排`,
    };
  }
  if (listCourses.length > 0) {
    const deduped = deduplicateCourses(listCourses);
    return {
      courses: deduped,
      matchedBy: "list",
      ...(sniffedSectionTimes ? { sniffedSectionTimes } : {}),
      diagnostics: `已从教务课程列表识别 ${deduped.length} 门课程安排`,
    };
  }
  if (divGridCourses.length > 0) {
    const deduped = deduplicateCourses(divGridCourses);
    return {
      courses: deduped,
      matchedBy: "divgrid",
      ...(sniffedSectionTimes ? { sniffedSectionTimes } : {}),
      diagnostics: `已从网页坐标网格识别 ${deduped.length} 门课程安排`,
    };
  }
  if (textCourses.length > 0) {
    const deduped = deduplicateCourses(textCourses);
    return {
      courses: deduped,
      matchedBy: "text",
      ...(sniffedSectionTimes ? { sniffedSectionTimes } : {}),
      diagnostics: `已从网页正文识别 ${deduped.length} 门课程安排`,
    };
  }

  const errHint = frameErrors.length > 0 ? `；采集异常：${frameErrors[0]}` : "";
  return {
    courses: [],
    matchedBy: "none",
    ...(sniffedSectionTimes ? { sniffedSectionTimes } : {}),
    diagnostics: `未提取到课程数据（扫描 ${(payload.frames || []).length} 个页面框架、${totalApiPayloads} 条接口响应、${totalZfCells} 个课程格子、${totalTables} 张表格${errHint}）。请确认已完成登录、选中了当前学年学期并看到具体课程格子后再点击「✦ 识别当前页面课表」。`,
  };
}

/**
 * 解析手动粘贴的 WakeUp JSON / VLM JSON / .ics。
 */
export function parseRawTimetableText(rawText: string): ParsedCourse[] {
  const text = String(rawText || "").trim();
  if (!text) return [];

  if (text.includes("BEGIN:VCALENDAR") || text.includes("BEGIN:VEVENT")) {
    const courses: ParsedCourse[] = [];
    let cur: Record<string, string> | null = null;
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (line === "BEGIN:VEVENT") cur = {};
      else if (line === "END:VEVENT" && cur) {
        if (cur.SUMMARY) {
          const { campus, classroom } = splitCampusAndRoom(cur.LOCATION || "");
          const base: Omit<ParsedCourse, "id"> = {
            courseName: cur.SUMMARY,
            dayOfWeek: 1,
            startSection: 1,
            endSection: 2,
            weeks: Array.from({ length: 16 }, (_, i) => i + 1),
            oddEven: "all",
            weekText: "1-16周",
            campus,
            classroom,
            teacher: "",
          };
          courses.push({ ...base, id: makeCourseId(base) });
        }
        cur = null;
      } else if (cur && line.includes(":")) {
        const idx = line.indexOf(":");
        const key = line.slice(0, idx).split(";")[0]!.toUpperCase();
        cur[key] = line.slice(idx + 1).trim();
      }
    }
    return deduplicateCourses(courses);
  }

  const parsed = JSON.parse(text) as unknown;
  const rows = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === "object" && Array.isArray((parsed as { courses?: unknown[] }).courses)
      ? (parsed as { courses: unknown[] }).courses
      : null;
  if (!Array.isArray(rows)) {
    throw new Error("请输入 WakeUp JSON、课程数组 JSON 或 .ics 内容");
  }

  const out: ParsedCourse[] = [];
  for (const item of rows) {
    if (!item || typeof item !== "object") continue;
    const r = item as Record<string, unknown>;
    const courseName = String(r.courseName ?? r.course_name ?? r.name ?? "").trim();
    if (!courseName) continue;

    if (r.startNode !== undefined || r.startWeek !== undefined) {
      const startWeek = Number(r.startWeek ?? 1);
      const endWeek = Number(r.endWeek ?? 16);
      const typeFlag = Number(r.type ?? 0);
      const oddEven = typeFlag === 1 ? "odd" : typeFlag === 2 ? "even" : "all";
      const weeks: number[] = [];
      for (let w = startWeek; w <= endWeek; w += 1) {
        if (oddEven === "odd" && w % 2 === 0) continue;
        if (oddEven === "even" && w % 2 === 1) continue;
        weeks.push(w);
      }
      const startSection = Math.max(1, Number(r.startNode ?? 1));
      const step = Math.max(1, Number(r.step ?? 2));
      const { campus, classroom } = splitCampusAndRoom(
        String(r.room ?? r.classroom ?? ""),
        String(r.campus ?? ""),
      );
      const base: Omit<ParsedCourse, "id"> = {
        courseName,
        dayOfWeek: Math.max(1, Math.min(7, Number(r.day ?? r.dayOfWeek ?? 1))),
        startSection,
        endSection: Math.min(13, startSection + step - 1),
        weeks,
        oddEven,
        weekText: `${startWeek}-${endWeek}周${oddEven === "odd" ? "(单)" : oddEven === "even" ? "(双)" : ""}`,
        campus,
        classroom,
        teacher: String(r.teacher ?? "").trim(),
      };
      out.push({ ...base, id: makeCourseId(base) });
    } else {
      const sSec = Math.max(1, Number(r.start_section ?? r.startSection ?? 1));
      const eSec = Math.max(sSec, Number(r.end_section ?? r.endSection ?? sSec + 1));
      const { weeks, oddEven, weekText } = parseWeekExpression(String(r.week_text ?? r.weekText ?? "1-16周"));
      const { campus, classroom } = splitCampusAndRoom(
        String(r.classroom ?? r.room ?? ""),
        String(r.campus ?? ""),
      );
      const base: Omit<ParsedCourse, "id"> = {
        courseName,
        dayOfWeek: Math.max(1, Math.min(7, Number(r.day_of_week ?? r.dayOfWeek ?? r.day ?? 1))),
        startSection: sSec,
        endSection: Math.min(13, eSec),
        weeks,
        oddEven,
        weekText,
        campus,
        classroom,
        teacher: String(r.teacher ?? "").trim(),
      };
      out.push({ ...base, id: makeCourseId(base) });
    }
  }
  return deduplicateCourses(out);
}

/**
 * 可选实验性文本 AI 兜底：常规教务网页均由上方 5 层确定性抓取完成，无需 AI。
 */
export async function extractTimetableWithLlm(
  payload: ExtractedTimetablePayload,
  preferredModelId?: string,
): Promise<TimetableParseResult> {
  const llmState = useLlmStore.getState();
  const modelId = preferredModelId || llmState.models[0]?.id;
  if (!modelId || !llmState.gateway?.baseUrl) {
    return {
      courses: [],
      matchedBy: "none",
      diagnostics: "未配置可用模型；常规教务课表可直接通过网页抓取识别。",
    };
  }

  const corpus = (payload.frames || [])
    .map((f, idx) => `--- Frame ${idx + 1}: ${f.title || f.url} ---\n${f.text || ""}`)
    .join("\n\n")
    .slice(0, 12000);

  if (!corpus.trim()) {
    return { courses: [], matchedBy: "none", diagnostics: "网页无可提取文本" };
  }

  const endpoint = `${llmState.gateway.baseUrl.replace(/\/+$/, "")}/chat/completions`;
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (llmState.gateway.key?.trim()) {
    headers.Authorization = `Bearer ${llmState.gateway.key.trim()}`;
  }

  const res = await fetch(endpoint, {
    method: "POST",
    headers,
    body: JSON.stringify({
      model: modelId,
      temperature: 0.1,
      messages: [
        {
          role: "system",
          content:
            "你是高校教务课表抽取器。请只输出 JSON 数组，每个元素格式为：{\"courseName\":\"课程名\",\"dayOfWeek\":1,\"startSection\":1,\"endSection\":2,\"weekText\":\"1-16周(单)\",\"campus\":\"校区\",\"classroom\":\"教室\",\"teacher\":\"教师\"}。dayOfWeek 为 1-7（1=周一），严禁输出多余文字。",
        },
        {
          role: "user",
          content: `请从以下教务系统页面文本中提取所有课程：\n\n${corpus}`,
        },
      ],
    }),
  });
  if (!res.ok) {
    throw new Error(`AI 请求失败（HTTP ${res.status}）`);
  }
  const data = (await res.json()) as {
    choices?: Array<{ message?: { content?: string } }>;
  };
  const content = data.choices?.[0]?.message?.content || "";
  const jsonMatch = /\[[\s\S]*\]/.exec(content);
  if (!jsonMatch) {
    return { courses: [], matchedBy: "none", diagnostics: "未能抽取到课程 JSON" };
  }
  const courses = parseRawTimetableText(jsonMatch[0]);
  return {
    courses,
    matchedBy: "llm",
    diagnostics: `已提取出 ${courses.length} 门课程安排`,
  };
}
