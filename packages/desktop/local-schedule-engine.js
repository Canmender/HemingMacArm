"use strict";
/**
 * 和鸣内置轻量化日程与课表引擎（纯 Node.js 零外部依赖）。
 *
 * 为什么内置在桌面主进程里：
 * - 课表解析（WakeUp JSON / VLM JSON / .ics）、单双周展开、流程图依赖排程与
 *   阅后即焚聊天日志编排完全不依赖重型 Python 包，直接用 Node 内置模块实现；
 * - 用户安装和鸣即可开箱使用这 4 项核心能力，无需等待或下载 Python 引擎。
 */

const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const BUILTIN_SCHEDULE_METHODS = new Set([
  "timetable.import",
  "timetable.expand",
  "schedule.optimize",
  "schedule.sync_ephemeral_logs",
]);

const DEFAULT_SECTION_TIMES = {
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
};

const MARKETING_WORDS = ["秒杀", "神券", "外卖", "福利群", "砍一刀", "特价"];
const SCHEDULE_HINT_RE =
  /周[一二三四五六日天]|明天|后天|今天|下周|\d{1,2}[:：点]\d{0,2}|截止|提交|开会|组会|答辩|面试|考试|报名|集合|大概|小时|分钟/;

function isBuiltinScheduleMethod(method) {
  return typeof method === "string" && BUILTIN_SCHEDULE_METHODS.has(method);
}

function parseWeekExpression(text) {
  const cleaned = String(text || "1-16周")
    .trim()
    .replace(/（/g, "(")
    .replace(/）/g, ")")
    .replace(/第/g, "");
  const segments = cleaned.split(/[,，、;；\s]+/).filter(Boolean);
  const weeks = new Set();
  const modes = new Set();
  const partRe = /(\d{1,2})\s*(?:[-~至到]\s*(\d{1,2}))?\s*(?:周)?\s*(?:\(?\s*(单|双)\s*\)?)?/;

  for (const seg of segments) {
    const m = partRe.exec(seg);
    if (!m) continue;
    let start = Number(m[1]);
    let end = m[2] ? Number(m[2]) : start;
    if (start > end) [start, end] = [end, start];
    const mode = m[3] === "单" ? "odd" : m[3] === "双" ? "even" : "all";
    modes.add(mode);
    for (let w = start; w <= end; w += 1) {
      if (mode === "odd" && w % 2 === 0) continue;
      if (mode === "even" && w % 2 === 1) continue;
      weeks.add(w);
    }
  }
  const oddEven = modes.size === 1 ? [...modes][0] : "all";
  return { weeks: [...weeks].sort((a, b) => a - b), oddEven };
}

function importTimetablePayload(rawText, fmt = "auto") {
  const text = String(rawText || "").trim();
  if (!text) return [];
  let resolved = fmt;
  if (resolved === "auto") {
    if (text.includes("BEGIN:VCALENDAR") || text.includes("BEGIN:VEVENT")) resolved = "ics";
    else if (text.includes('"courseName"') || text.includes('"startNode"')) resolved = "wakeup";
    else resolved = "vlm_json";
  }

  if (resolved === "wakeup") {
    const payload = JSON.parse(text);
    const rows = Array.isArray(payload) ? payload : Array.isArray(payload?.courses) ? payload.courses : [];
    return rows
      .filter((r) => r && typeof r === "object" && String(r.courseName || r.name || "").trim())
      .map((r) => {
        const startWeek = Number(r.startWeek ?? 1);
        const endWeek = Number(r.endWeek ?? 16);
        const typeFlag = Number(r.type ?? 0);
        const oddEven = typeFlag === 1 ? "odd" : typeFlag === 2 ? "even" : "all";
        const weeks = [];
        for (let w = startWeek; w <= endWeek; w += 1) {
          if (oddEven === "odd" && w % 2 === 0) continue;
          if (oddEven === "even" && w % 2 === 1) continue;
          weeks.push(w);
        }
        const startSection = Number(r.startNode ?? 1);
        const step = Math.max(1, Number(r.step ?? 2));
        return {
          courseName: String(r.courseName || r.name).trim(),
          dayOfWeek: Math.max(1, Math.min(7, Number(r.day ?? 1))),
          startSection,
          endSection: startSection + step - 1,
          weeks,
          oddEven,
          campus: String(r.campus || "").trim(),
          classroom: String(r.room || "").trim(),
          teacher: String(r.teacher || "").trim(),
        };
      });
  }

  if (resolved === "vlm_json") {
    const rows = JSON.parse(text);
    if (!Array.isArray(rows)) throw new Error("课表 JSON 必须是数组");
    return rows
      .filter((r) => r && typeof r === "object" && String(r.course_name || r.courseName || "").trim())
      .map((r) => {
        const sSec = Number(r.start_section ?? r.startSection ?? 1);
        const eSec = Number(r.end_section ?? r.endSection ?? sSec);
        const { weeks, oddEven } = parseWeekExpression(r.week_text || r.weekText || "1-16周");
        return {
          courseName: String(r.course_name || r.courseName).trim(),
          dayOfWeek: Math.max(1, Math.min(7, Number(r.day_of_week ?? r.dayOfWeek ?? 1))),
          startSection: Math.min(sSec, eSec),
          endSection: Math.max(sSec, eSec),
          weeks,
          oddEven,
          campus: String(r.campus || "").trim(),
          classroom: String(r.classroom || "").trim(),
          teacher: String(r.teacher || "").trim(),
        };
      });
  }

  if (resolved === "ics") {
    const courses = [];
    let cur = null;
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (line === "BEGIN:VEVENT") cur = {};
      else if (line === "END:VEVENT" && cur) {
        if (cur.SUMMARY) {
          courses.push({
            courseName: cur.SUMMARY,
            dayOfWeek: 1,
            startSection: 1,
            endSection: 2,
            weeks: Array.from({ length: 16 }, (_, i) => i + 1),
            oddEven: "all",
            classroom: cur.LOCATION || "",
            teacher: "",
          });
        }
        cur = null;
      } else if (cur && line.includes(":")) {
        const idx = line.indexOf(":");
        const key = line.slice(0, idx).split(";")[0].toUpperCase();
        cur[key] = line.slice(idx + 1).trim();
      }
    }
    return courses;
  }

  throw new Error(`不支持的课表格式：${fmt}`);
}

function expandCoursesForWeek(courses, semesterStartMonday, targetWeek, sectionTimes = DEFAULT_SECTION_TIMES) {
  const [y, m, d] = String(semesterStartMonday || new Date().toISOString().slice(0, 10))
    .split("-")
    .map(Number);
  const weekMonday = new Date(y, (m || 1) - 1, (d || 1) + (targetWeek - 1) * 7);
  const times = sectionTimes && typeof sectionTimes === "object" ? { ...DEFAULT_SECTION_TIMES, ...sectionTimes } : DEFAULT_SECTION_TIMES;
  const slots = [];

  for (const c of courses || []) {
    const weeks = Array.isArray(c.weeks) ? c.weeks : [];
    if (!weeks.includes(targetWeek)) continue;
    const sPair = times[c.startSection];
    const ePair = times[c.endSection];
    if (!sPair || !ePair) continue;

    const courseDate = new Date(weekMonday);
    courseDate.setDate(weekMonday.getDate() + (Number(c.dayOfWeek || 1) - 1));
    const [sh, sm] = sPair[0].split(":").map(Number);
    const [eh, em] = ePair[1].split(":").map(Number);

    const startDt = new Date(courseDate.getFullYear(), courseDate.getMonth(), courseDate.getDate(), sh, sm, 0);
    const endDt = new Date(courseDate.getFullYear(), courseDate.getMonth(), courseDate.getDate(), eh, em, 0);
    slots.push({
      courseName: String(c.courseName || ""),
      weekNum: targetWeek,
      dayOfWeek: Number(c.dayOfWeek || 1),
      startSection: Number(c.startSection || 1),
      endSection: Number(c.endSection || c.startSection || 1),
      startAtMs: startDt.getTime(),
      endAtMs: endDt.getTime(),
      campus: String(c.campus || ""),
      classroom: String(c.classroom || ""),
      teacher: String(c.teacher || ""),
    });
  }
  return slots.sort((a, b) => a.startAtMs - b.startAtMs);
}

function expandCoursesForRange(courses, semesterStartMonday, startWeek = 1, endWeek = 20, sectionTimes = DEFAULT_SECTION_TIMES) {
  const lo = Math.max(1, Math.min(30, Number(startWeek || 1)));
  const hi = Math.max(lo, Math.min(30, Number(endWeek || lo)));
  const all = [];
  for (let w = lo; w <= hi; w += 1) {
    all.push(...expandCoursesForWeek(courses, semesterStartMonday, w, sectionTimes));
  }
  return all.sort((a, b) => a.startAtMs - b.startAtMs);
}

function solveScheduleSlots(tasks, horizonSlots = 32) {
  const occupied = new Array(horizonSlots).fill(false);
  const result = {};

  for (const t of tasks) {
    if (t.lockedStartSlot !== null && t.lockedStartSlot !== undefined) {
      const s = Math.max(0, Number(t.lockedStartSlot));
      const e = Math.min(horizonSlots, s + Math.max(1, Number(t.durationSlots || 4)));
      for (let i = s; i < e; i += 1) occupied[i] = true;
      result[t.taskId] = [s, e];
    }
  }

  const remaining = tasks
    .filter((t) => t.lockedStartSlot === null || t.lockedStartSlot === undefined)
    .sort((a, b) => Number(b.priority || 3) - Number(a.priority || 3));

  while (remaining.length > 0) {
    let progressed = false;
    for (let idx = 0; idx < remaining.length; idx += 1) {
      const t = remaining[idx];
      const preds = Array.isArray(t.predecessorIds) ? t.predecessorIds : [];
      if (preds.some((pid) => !(pid in result))) continue;
      const minStart = preds.reduce((acc, pid) => Math.max(acc, result[pid][1]), 0);
      const dur = Math.max(1, Number(t.durationSlots || 4));
      let placed = false;
      for (let s = minStart; s <= horizonSlots - dur; s += 1) {
        if (occupied.slice(s, s + dur).every((used) => !used)) {
          for (let k = s; k < s + dur; k += 1) occupied[k] = true;
          result[t.taskId] = [s, s + dur];
          placed = true;
          break;
        }
      }
      remaining.splice(idx, 1);
      idx -= 1;
      if (placed) progressed = true;
    }
    if (!progressed) break;
  }
  return result;
}

function redactPii(text) {
  let phoneIdx = 0;
  let idIdx = 0;
  let mailIdx = 0;
  return String(text || "")
    .replace(/(?<!\d)(\d{17}[\dXx])(?!\d)/g, () => `<ID_${++idIdx}>`)
    .replace(/(?<!\d)(1[3-9]\d{9})(?!\d)/g, () => `<PHONE_${++phoneIdx}>`)
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, () => `<EMAIL_${++mailIdx}>`);
}

function loadCursor(cursorPath) {
  try {
    if (fs.existsSync(cursorPath)) {
      const data = JSON.parse(fs.readFileSync(cursorPath, "utf8"));
      return {
        lastSyncTsSec: Number(data.lastSyncTsSec || 0),
        seenHashes: new Set(Array.isArray(data.seenHashes) ? data.seenHashes : []),
      };
    }
  } catch {
    /* 水位线损坏时从零开始 */
  }
  return { lastSyncTsSec: 0, seenHashes: new Set() };
}

function saveCursor(cursorPath, cursor) {
  fs.mkdirSync(path.dirname(cursorPath), { recursive: true });
  const hashes = [...cursor.seenHashes].slice(-5000);
  fs.writeFileSync(
    cursorPath,
    JSON.stringify({ lastSyncTsSec: cursor.lastSyncTsSec, seenHashes: hashes }, null, 2),
    "utf8",
  );
}

function runEphemeralLogSync(params = {}, { home } = {}) {
  const baseDir = home || path.join(os.tmpdir(), "heming-schedule");
  const cursorPath = path.join(baseDir, "ephemeral_cursor.json");
  const cursor = loadCursor(cursorPath);
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "heming-ephemeral-"));
  let rawMessages = [];

  try {
    const incoming = Array.isArray(params.messages) ? params.messages : [];
    let maxTs = cursor.lastSyncTsSec;
    const nextHashes = new Set(cursor.seenHashes);

    for (let i = 0; i < incoming.length; i += 1) {
      const m = incoming[i];
      if (!m || typeof m !== "object") continue;
      const tsSec = Number(m.ts || 0);
      if (tsSec < cursor.lastSyncTsSec) continue;
      maxTs = Math.max(maxTs, tsSec);
      const source = String(m.source || "wechat");
      const convId = String(m.convId || "default");
      const msgId = String(m.msgId || i);
      const fp = crypto.createHash("sha256").update(`${source}|${convId}|${msgId}|${tsSec}`).digest("hex");
      if (nextHashes.has(fp)) continue;
      nextHashes.add(fp);
      rawMessages.push({
        source,
        convId,
        convName: String(m.convName || "会话"),
        tsSec,
        text: String(m.text || ""),
      });
    }

    const scannedCount = rawMessages.length;
    const tasks = [];
    const metaById = new Map();

    rawMessages.forEach((m, idx) => {
      if (MARKETING_WORDS.some((w) => m.text.includes(w))) return;
      if (!SCHEDULE_HINT_RE.test(m.text)) return;
      const safeText = redactPii(m.text);
      const taskId = `log_${maxTs}_${idx}`;
      const priority = /截止|组会|考试|答辩/.test(safeText) ? 4 : 3;
      tasks.push({ taskId, title: safeText.split(/\r?\n/)[0].slice(0, 36), durationSlots: 4, priority });
      metaById.set(taskId, {
        originLabel: `${m.source.toUpperCase()} · ${m.convName}`,
        logSummary: safeText.slice(0, 80),
        priority,
        source: m.source === "qq" ? "qq" : "wechat",
      });
    });

    const anchors = Array.isArray(params.anchors)
      ? params.anchors.map((a, idx) => ({
          taskId: String(a.taskId || a.id || `anchor_${idx}`),
          durationSlots: Math.max(1, Number(a.durationSlots || 4)),
          lockedStartSlot: Number(a.lockedStartSlot || 0),
        }))
      : [];

    const horizonSlots = Math.max(8, Math.min(96, Number(params.horizonSlots || 32)));
    const solved = solveScheduleSlots([...anchors, ...tasks], horizonSlots);

    const arrangedLogs = [];
    for (const t of tasks) {
      const slot = solved[t.taskId];
      if (!slot) continue;
      const meta = metaById.get(t.taskId);
      arrangedLogs.push({
        logId: t.taskId,
        originLabel: meta.originLabel,
        title: t.title,
        logSummary: meta.logSummary,
        startSlot: slot[0],
        endSlot: slot[1],
        priority: meta.priority,
        source: meta.source,
      });
    }

    saveCursor(cursorPath, { lastSyncTsSec: maxTs, seenHashes: nextHashes });
    return {
      arrangedLogs,
      scannedCount,
      purgedRawMessages: true,
      tempWorkspaceDeleted: true,
      lastSyncTsSec: maxTs,
      _tempDirPath: tempDir,
    };
  } finally {
    rawMessages = [];
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

function handleBuiltinScheduleMethod(method, params = {}, options = {}) {
  if (method === "timetable.import") {
    return { courses: importTimetablePayload(params.rawText, params.format || "auto") };
  }
  if (method === "timetable.expand") {
    if (params.startWeek !== undefined || params.endWeek !== undefined) {
      const slots = expandCoursesForRange(
        params.courses || [],
        params.semesterStartMonday,
        params.startWeek ?? 1,
        params.endWeek ?? 20,
        params.sectionTimes,
      );
      return { slots };
    }
    const slots = expandCoursesForWeek(
      params.courses || [],
      params.semesterStartMonday,
      Math.max(1, Math.min(30, Number(params.targetWeek || 1))),
      params.sectionTimes,
    );
    return { slots };
  }
  if (method === "schedule.optimize") {
    const tasks = Array.isArray(params.tasks) ? params.tasks : [];
    const horizonSlots = Math.max(8, Math.min(96, Number(params.horizonSlots || 32)));
    return { slots: solveScheduleSlots(tasks, horizonSlots) };
  }
  if (method === "schedule.sync_ephemeral_logs") {
    return runEphemeralLogSync(params, options);
  }
  throw new Error(`未知内置排程方法：${method}`);
}

module.exports = {
  BUILTIN_SCHEDULE_METHODS,
  handleBuiltinScheduleMethod,
  importTimetablePayload,
  isBuiltinScheduleMethod,
  parseWeekExpression,
  redactPii,
};
