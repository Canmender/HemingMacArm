/**
 * 高校教务系统课表导入与学期周次校准浮窗：
 *
 * 1. 支持搜索选择全国高校（或自定义教务网址），一键拉起内置浏览器窗口登录；
 * 2. 监听浏览器顶部「✦ 识别当前页面课表」按钮回传的 DOM 多 frame 数据（含 AI 兜底），
 *    也兼容 WakeUp / VLM JSON / .ics 手动粘贴；
 * 3. 支持两种教学周基准设置：「直接设第 1 周起始日」或「指定某天处于第 N 周自动反推首周」，
 *    实时计算并显示当前教学周及单双周，按每门课固定周 / 单双周规则展开至全学期时间轴。
 */
import { useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";

import { useBlueprintStore } from "../../store/blueprint.js";
import { toLocalDateKey, useScheduleStore } from "../../store/schedule.js";
import {
  captureTimetableFromBrowser,
  closeTimetableBrowser,
  isTimetableBrowserAvailable,
  onTimetableBrowserExtracted,
  openTimetableBrowser,
} from "../../lib/timetable/bridge.js";
import {
  parseExtractedTimetableFrames,
  parseRawTimetableText,
  type ExtractedTimetablePayload,
} from "../../lib/timetable/parser.js";
import {
  ENGINE_LABELS,
  clearSchoolBell,
  filterSchools,
  findSchoolPresetByUrl,
  loadCustomSchools,
  loadSavedSchoolBell,
  saveCustomSchool,
  saveSchoolBell,
  type SchoolPreset,
} from "../../lib/timetable/schools.js";
import {
  areSectionTimesEqual,
  generateSectionTimes,
  inferBellParamsFromSectionTimes,
  type BellScheduleParams,
} from "../../lib/timetable/bellSchedule.js";
import {
  DEFAULT_SECTION_TIMES,
  computeSemesterStartMonday,
  computeTeachingWeek,
  defaultSemesterConfig,
  expandCoursesInWeb,
  formatWeeksSummary,
  mondayOfDateKey,
  parseWeekExpression,
  type ParsedCourse,
  type SemesterConfig,
  type WeekParity,
} from "../../lib/timetable/weeks.js";
import { ModalFrame } from "../v2/modals/ModalFrame.js";

export interface TimetableImportModalProps {
  open: boolean;
  incomingPayload?: ExtractedTimetablePayload | null;
  onClearIncomingPayload?: () => void;
  onClose: () => void;
}

const WEEKDAY_NAMES = ["周一", "周二", "周三", "周四", "周五", "周六", "周日"] as const;

export function TimetableImportModal({
  open,
  incomingPayload,
  onClearIncomingPayload,
  onClose,
}: TimetableImportModalProps) {
  if (!open) return null;
  const content = (
    <TimetableImportModalInner
      incomingPayload={incomingPayload}
      onClearIncomingPayload={onClearIncomingPayload}
      onClose={onClose}
    />
  );
  return typeof document !== "undefined" ? createPortal(content, document.body) : content;
}

function TimetableImportModalInner({
  incomingPayload,
  onClearIncomingPayload,
  onClose,
}: {
  incomingPayload?: ExtractedTimetablePayload | null;
  onClearIncomingPayload?: () => void;
  onClose: () => void;
}) {
  const existingConfig = useScheduleStore((s) => s.semesterConfig);
  const savedCourses = useScheduleStore((s) => s.savedCourses);
  const setSemesterConfig = useScheduleStore((s) => s.setSemesterConfig);
  const applyTimetableCourses = useScheduleStore((s) => s.applyTimetableCourses);
  const clearTimetableEvents = useScheduleStore((s) => s.clearTimetableEvents);

  const todayKey = toLocalDateKey(Date.now());
  const browserAvailable = isTimetableBrowserAvailable();

  const [sourceTab, setSourceTab] = useState<"browser" | "paste">(browserAvailable ? "browser" : "paste");
  const [customSchools, setCustomSchools] = useState<SchoolPreset[]>(() => loadCustomSchools());
  const [schoolQuery, setSchoolQuery] = useState("");
  const [selectedSchool, setSelectedSchool] = useState<SchoolPreset | null>(() => {
    const all = [...loadCustomSchools(), ...filterSchools("")];
    const lastId = existingConfig?.lastSchoolId;
    return (lastId ? all.find((s) => s.id === lastId) : null) ?? all[0] ?? null;
  });
  const [schoolUrl, setSchoolUrl] = useState(() => selectedSchool?.url ?? "https://");
  const [customSchoolName, setCustomSchoolName] = useState("");
  const [browserOpened, setBrowserOpened] = useState(false);

  const [rawText, setRawText] = useState("");
  const [busy, setBusy] = useState(false);
  const [statusMsg, setStatusMsg] = useState<{ tone: "info" | "ok" | "error"; text: string } | null>(null);

  const initConfig = useMemo<SemesterConfig>(() => existingConfig ?? defaultSemesterConfig(), [existingConfig]);
  const [anchorMode, setAnchorMode] = useState<"direct" | "anchor">(initConfig.anchorMode);
  const [directStartDate, setDirectStartDate] = useState(initConfig.semesterStartMonday);
  const [anchorDate, setAnchorDate] = useState(initConfig.anchorDate || todayKey);
  const [anchorWeek, setAnchorWeek] = useState(initConfig.anchorWeek || 1);
  const [totalWeeks, setTotalWeeks] = useState(initConfig.totalWeeks || 20);

  const [draftCourses, setDraftCourses] = useState<ParsedCourse[]>(() => savedCourses);

  const initialBellState = useMemo(() => {
    const schoolBase = selectedSchool?.sectionTimes;
    const savedOverride = loadSavedSchoolBell(selectedSchool?.id);
    if (existingConfig?.sectionTimes && Object.keys(existingConfig.sectionTimes).length > 0) {
      const matchesPreset = Boolean(schoolBase && areSectionTimesEqual(existingConfig.sectionTimes, schoolBase));
      return {
        times: existingConfig.sectionTimes,
        source: matchesPreset ? ("preset" as const) : ("custom" as const),
      };
    }
    if (savedOverride) {
      return { times: savedOverride, source: "custom" as const };
    }
    if (schoolBase) {
      return { times: schoolBase, source: "preset" as const };
    }
    return { times: DEFAULT_SECTION_TIMES, source: "default" as const };
  }, []);

  const [bellSource, setBellSource] = useState<"custom" | "sniffed" | "preset" | "default">(initialBellState.source);
  const [customSectionTimes, setCustomSectionTimes] = useState<Record<number, [string, string]>>(initialBellState.times);
  const [bellParams, setBellParams] = useState<BellScheduleParams>(() =>
    inferBellParamsFromSectionTimes(initialBellState.times),
  );
  const [bellEditorOpen, setBellEditorOpen] = useState(false);
  const [bellFineTuneOpen, setBellFineTuneOpen] = useState(false);

  const maxSectionCount = useMemo(
    () => Math.max(13, ...Object.keys(customSectionTimes).map(Number).filter(Number.isFinite)),
    [customSectionTimes],
  );

  const updateBellParams = (patch: Partial<BellScheduleParams>) => {
    const nextParams: BellScheduleParams = { ...bellParams, ...patch };
    const nextTimes = generateSectionTimes(nextParams);
    setBellParams(nextParams);
    setCustomSectionTimes(nextTimes);
    setBellSource("custom");
  };

  const updateSingleSectionTime = (sec: number, boundIndex: 0 | 1, value: string) => {
    if (!/^\d{2}:\d{2}$/.test(value)) return;
    setCustomSectionTimes((prev) => {
      const current = prev[sec] ?? DEFAULT_SECTION_TIMES[sec] ?? ["08:00", "08:45"];
      const nextPair: [string, string] = boundIndex === 0 ? [value, current[1]] : [current[0], value];
      const next = { ...prev, [sec]: nextPair };
      setBellParams(inferBellParamsFromSectionTimes(next));
      return next;
    });
    setBellSource("custom");
  };

  const resetBellToPreset = () => {
    if (selectedSchool?.id) clearSchoolBell(selectedSchool.id);
    const nextTimes = selectedSchool?.sectionTimes ?? DEFAULT_SECTION_TIMES;
    setCustomSectionTimes(nextTimes);
    setBellParams(inferBellParamsFromSectionTimes(nextTimes));
    setBellSource(selectedSchool?.sectionTimes ? "preset" : "default");
  };

  const filteredSchools = useMemo(
    () => filterSchools(schoolQuery, customSchools).slice(0, 16),
    [customSchools, schoolQuery],
  );

  // 实时根据用户选择的锚点方式计算出第 1 周周一
  const effectiveStartMonday = useMemo(() => {
    if (anchorMode === "direct") {
      return mondayOfDateKey(directStartDate || todayKey);
    }
    return computeSemesterStartMonday(anchorDate || todayKey, anchorWeek || 1);
  }, [anchorDate, anchorMode, anchorWeek, directStartDate, todayKey]);

  const currentTermConfig = useMemo<SemesterConfig>(
    () => ({
      semesterStartMonday: effectiveStartMonday,
      totalWeeks: Math.max(1, Math.min(30, totalWeeks || 20)),
      anchorMode,
      anchorDate: anchorMode === "direct" ? effectiveStartMonday : anchorDate || todayKey,
      anchorWeek: anchorMode === "direct" ? 1 : Math.max(1, Math.min(30, anchorWeek || 1)),
      lastSchoolId: selectedSchool?.id,
      sectionTimes: customSectionTimes,
    }),
    [anchorDate, anchorMode, anchorWeek, customSectionTimes, effectiveStartMonday, selectedSchool?.id, todayKey, totalWeeks],
  );

  const todayWeekInfo = useMemo(
    () => computeTeachingWeek(todayKey, effectiveStartMonday, totalWeeks),
    [effectiveStartMonday, todayKey, totalWeeks],
  );

  const expandedPreviewCount = useMemo(
    () => expandCoursesInWeb(draftCourses, effectiveStartMonday, totalWeeks, customSectionTimes).length,
    [customSectionTimes, draftCourses, effectiveStartMonday, totalWeeks],
  );

  const resolveSchoolPresetForPayload = (url: string): SchoolPreset | null => {
    return findSchoolPresetByUrl(url) ?? selectedSchool;
  };

  const applyExtracted = (payload: ExtractedTimetablePayload) => {
    const matchedSchool = resolveSchoolPresetForPayload(payload.url);
    let activeSource = bellSource;
    let baseTimes = customSectionTimes;
    if (matchedSchool && matchedSchool.id !== selectedSchool?.id) {
      setSelectedSchool(matchedSchool);
      const saved = loadSavedSchoolBell(matchedSchool.id);
      baseTimes = saved ?? matchedSchool.sectionTimes ?? DEFAULT_SECTION_TIMES;
      activeSource = saved ? "custom" : matchedSchool.sectionTimes ? "preset" : "default";
      setCustomSectionTimes(baseTimes);
      setBellParams(inferBellParamsFromSectionTimes(baseTimes));
      setBellSource(activeSource);
    }
    const parsed = parseExtractedTimetableFrames(payload, {
      bigSectionMap: matchedSchool?.bigSectionMap,
      sectionTimes: baseTimes,
    });
    if (parsed.sniffedSectionTimes && activeSource !== "custom") {
      const merged = { ...(matchedSchool?.sectionTimes ?? DEFAULT_SECTION_TIMES), ...parsed.sniffedSectionTimes };
      setCustomSectionTimes(merged);
      setBellParams(inferBellParamsFromSectionTimes(merged));
      setBellSource("sniffed");
      activeSource = "sniffed";
    }
    if (parsed.courses.length > 0) {
      setDraftCourses(parsed.courses);
      const sniffNote = parsed.sniffedSectionTimes && activeSource === "sniffed" ? "（已自动识别网页作息表）" : "";
      setStatusMsg({ tone: "ok", text: `${parsed.diagnostics}${sniffNote}` });
      // 课表识别成功后自动关闭内置教务浏览器窗口
      setBrowserOpened(false);
      void closeTimetableBrowser().catch(() => undefined);
    } else {
      setStatusMsg({ tone: "info", text: parsed.diagnostics });
    }
  };

  useEffect(() => {
    if (!incomingPayload) return;
    applyExtracted(incomingPayload);
    onClearIncomingPayload?.();
  }, [incomingPayload, onClearIncomingPayload]);

  // 自动接收来自教务系统浏览器窗口点击「✦ 识别当前页面课表」回传的页面数据
  useEffect(() => {
    return onTimetableBrowserExtracted((payload) => {
      applyExtracted(payload);
    });
  }, []);

  const handleOpenSchoolBrowser = async () => {
    const url = schoolUrl.trim();
    if (!url) {
      setStatusMsg({ tone: "error", text: "请先选择学校或填写教务系统网址" });
      return;
    }
    setBusy(true);
    setStatusMsg({ tone: "info", text: "正在打开学校教务系统窗口…" });
    try {
      await openTimetableBrowser(url, customSchoolName.trim() || selectedSchool?.name || "教务系统");
      setBrowserOpened(true);
      setStatusMsg({
        tone: "info",
        text: "请在弹出的窗口中完成登录并打开「我的课表」页面，然后点击窗口顶部的绿色按钮「✦ 识别当前页面课表」",
      });
    } catch (err) {
      setStatusMsg({ tone: "error", text: err instanceof Error ? err.message : "无法打开教务浏览器窗口" });
    } finally {
      setBusy(false);
    }
  };

  const handleCaptureNow = async () => {
    setBusy(true);
    setStatusMsg({ tone: "info", text: "正在扫描教务页面课表表格…" });
    try {
      const payload = await captureTimetableFromBrowser();
      applyExtracted(payload);
    } catch (err) {
      setStatusMsg({ tone: "error", text: err instanceof Error ? err.message : "页面采集失败" });
    } finally {
      setBusy(false);
    }
  };

  const handleParsePaste = () => {
    const trimmed = rawText.trim();
    if (!trimmed) {
      setStatusMsg({ tone: "error", text: "请先粘贴 WakeUp / VLM JSON 或 .ics 内容" });
      return;
    }
    try {
      const courses = parseRawTimetableText(trimmed);
      if (courses.length === 0) {
        setStatusMsg({ tone: "error", text: "未从输入内容中识别到课程" });
        return;
      }
      setDraftCourses(courses);
      setStatusMsg({ tone: "ok", text: `已解析出 ${courses.length} 门课程，请在下方核对周次后导入` });
    } catch (err) {
      setStatusMsg({ tone: "error", text: err instanceof Error ? err.message : "课表格式解析失败" });
    }
  };

  const updateCourse = (idx: number, updater: (prev: ParsedCourse) => ParsedCourse) => {
    setDraftCourses((prev) => prev.map((c, i) => (i === idx ? updater(c) : c)));
  };

  const updateCourseParity = (idx: number, parity: WeekParity) => {
    updateCourse(idx, (prev) => {
      const minW = prev.weeks[0] ?? 1;
      const maxW = prev.weeks[prev.weeks.length - 1] ?? Math.min(16, totalWeeks);
      const nextWeeks: number[] = [];
      for (let w = minW; w <= maxW; w += 1) {
        if (parity === "odd" && w % 2 === 0) continue;
        if (parity === "even" && w % 2 === 1) continue;
        nextWeeks.push(w);
      }
      return {
        ...prev,
        oddEven: parity,
        weeks: nextWeeks,
        weekText: formatWeeksSummary(nextWeeks, parity),
      };
    });
  };

  const handleConfirmImport = () => {
    if (selectedSchool?.id && (bellSource === "custom" || bellSource === "sniffed")) {
      saveSchoolBell(selectedSchool.id, customSectionTimes);
    }
    if (draftCourses.length === 0) {
      // 只保存学期教学周锚点与作息表，便于日程显示「第 N 周」及重算钟点
      setSemesterConfig(currentTermConfig, { reexpand: true });
      useBlueprintStore.getState().pushNotice(`已保存教学周与作息设置（今天为 ${todayWeekInfo.label} · ${todayWeekInfo.parityLabel}）`, "quiet");
      onClose();
      return;
    }
    const { courseCount, slotCount } = applyTimetableCourses(draftCourses, currentTermConfig);
    useBlueprintStore.getState().pushNotice(
      `已导入 ${courseCount} 门课程，按单双周/固定周展开 ${slotCount} 节课时至全学期时间轴`,
      "quiet",
    );
    onClose();
  };

  return (
    <ModalFrame
      eyebrow="教务课表与教学周"
      title="导入高校课表"
      subtitle="登录学校教务系统自动识别课表，或自定义首周 / 任意教学周起始日以精准区分单双周与固定周。"
      size="wide"
      onClose={onClose}
    >
      <div className="tt-modal">
        {/* 顶部来源切换 */}
        <div className="tt-tabs" role="tablist" aria-label="课表导入方式">
          <button
            type="button"
            role="tab"
            aria-selected={sourceTab === "browser"}
            className={`tt-tab${sourceTab === "browser" ? " is-active" : ""}`}
            onClick={() => setSourceTab("browser")}
          >
            教务系统浏览器识别
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={sourceTab === "paste"}
            className={`tt-tab${sourceTab === "paste" ? " is-active" : ""}`}
            onClick={() => setSourceTab("paste")}
          >
            WakeUp / JSON / .ics 导入
          </button>
        </div>

        {/* 1. 来源区 */}
        {sourceTab === "browser" ? (
          <section className="tt-card" aria-label="选择学校并打开教务系统">
            <div className="tt-row-between">
              <strong className="tt-card-title">1. 选择学校并打开教务系统登录</strong>
              {!browserAvailable ? (
                <span className="tt-warn-tag">当前为网页模式，内置教务浏览器仅桌面版可用</span>
              ) : null}
            </div>

            <div className="tt-school-search-row">
              <input
                type="search"
                className="tt-input"
                value={schoolQuery}
                placeholder="搜索学校、城市或教务类型（如：浙江大学、武大、正方、强智）…"
                onChange={(e) => setSchoolQuery(e.target.value)}
              />
            </div>

            <div className="tt-school-grid" role="listbox" aria-label="学校列表">
              {filteredSchools.map((school) => {
                const active = selectedSchool?.id === school.id;
                return (
                  <button
                    key={school.id}
                    type="button"
                    role="option"
                    aria-selected={active}
                    className={`tt-school-chip${active ? " is-active" : ""}${school.featured ? " is-featured" : ""}`}
                    onClick={() => {
                      setSelectedSchool(school);
                      setSchoolUrl(school.url);
                      setCustomSchoolName(school.name);
                      const saved = loadSavedSchoolBell(school.id);
                      const nextTimes = saved ?? school.sectionTimes ?? DEFAULT_SECTION_TIMES;
                      setCustomSectionTimes(nextTimes);
                      setBellParams(inferBellParamsFromSectionTimes(nextTimes));
                      setBellSource(saved ? "custom" : school.sectionTimes ? "preset" : "default");
                    }}
                  >
                    <span className="tt-school-head">
                      <span className="tt-school-name">{school.name}</span>
                      {school.featured ? <em className="tt-featured-tag">重点适配</em> : null}
                    </span>
                    <small className="tt-school-meta">
                      {school.city} · {ENGINE_LABELS[school.engine]}
                    </small>
                  </button>
                );
              })}
            </div>

            {(selectedSchool?.altUrls && selectedSchool.altUrls.length > 1) || selectedSchool?.sectionTimes ? (
              <div className="tt-alt-urls" role="group" aria-label="切换学校常用入口">
                {selectedSchool?.altUrls && selectedSchool.altUrls.length > 1 ? (
                  <>
                    <span className="tt-alt-label">常用入口：</span>
                    {selectedSchool.altUrls.map((item) => (
                      <button
                        key={item.url}
                        type="button"
                        className={`tt-alt-btn${schoolUrl.trim() === item.url ? " is-active" : ""}`}
                        onClick={() => setSchoolUrl(item.url)}
                      >
                        {item.label}
                      </button>
                    ))}
                  </>
                ) : null}
                {selectedSchool?.sectionTimes ? (
                  <span
                    className="tt-bell-tag"
                    title={Object.entries(selectedSchool.sectionTimes)
                      .map(([sec, [st, ed]]) => `第${sec}节 ${st}-${ed}`)
                      .join(" · ")}
                  >
                    已启用专属作息时间表
                  </span>
                ) : null}
              </div>
            ) : null}

            <div className="tt-url-row">
              <input
                type="text"
                className="tt-input tt-input--url"
                aria-label="教务系统网址"
                value={schoolUrl}
                placeholder="https:// 填写本校教务系统或统一身份认证入口网址"
                onChange={(e) => setSchoolUrl(e.target.value)}
              />
              <input
                type="text"
                className="tt-input tt-input--short"
                aria-label="自定义学校名称"
                value={customSchoolName}
                placeholder="学校简称（可选）"
                onChange={(e) => setCustomSchoolName(e.target.value)}
              />
              <button
                type="button"
                className="tt-btn tt-btn--ghost"
                title="将当前网址保存为常用学校"
                onClick={() => {
                  if (!schoolUrl.trim()) return;
                  const saved = saveCustomSchool({
                    name: customSchoolName.trim() || "我的学校",
                    url: schoolUrl.trim(),
                    sectionTimes: bellSource === "custom" || bellSource === "sniffed" ? customSectionTimes : selectedSchool?.sectionTimes,
                  });
                  setCustomSchools(loadCustomSchools());
                  setSelectedSchool(saved);
                  setStatusMsg({ tone: "ok", text: `已保存「${saved.name}」到常用学校` });
                }}
              >
                收藏网址
              </button>
            </div>

            {selectedSchool?.tip ? (
              <p className="tt-tip">提示：{selectedSchool.tip}</p>
            ) : null}

            <div className="tt-browser-actions">
              <button
                type="button"
                className="tt-btn tt-btn--primary"
                disabled={busy || !browserAvailable}
                onClick={() => void handleOpenSchoolBrowser()}
              >
                {browserOpened ? "重新打开 / 跳转教务窗口 →" : "打开教务系统浏览器 →"}
              </button>
              {browserOpened ? (
                <button
                  type="button"
                  className="tt-btn tt-btn--secondary"
                  disabled={busy}
                  onClick={() => void handleCaptureNow()}
                >
                  ↻ 立即识别窗口当前页
                </button>
              ) : null}
            </div>
          </section>
        ) : (
          <section className="tt-card" aria-label="文本或文件导入课表">
            <strong className="tt-card-title">1. 粘贴课表 JSON / WakeUp 分享数据 / .ics 日历</strong>
            <textarea
              className="tt-textarea"
              rows={4}
              value={rawText}
              placeholder="支持粘贴 WakeUp 导出 JSON、VLM 识图 JSON 数组、或教务系统导出的 .ics 课表内容…"
              onChange={(e) => setRawText(e.target.value)}
            />
            <div className="tt-browser-actions">
              <button type="button" className="tt-btn tt-btn--primary" onClick={handleParsePaste}>
                解析并预览课程 →
              </button>
            </div>
          </section>
        )}

        {statusMsg ? (
          <div className={`tt-status tt-status--${statusMsg.tone}`} role="status">
            {statusMsg.text}
          </div>
        ) : null}

        {/* 2. 学期教学周锚点配置（首周 or 已知某周反推） */}
        <section className="tt-card" aria-label="学期教学周起始日设置">
          <div className="tt-row-between">
            <strong className="tt-card-title">2. 设置首周或已知周次起始日（用于单双周与固定周判断）</strong>
            <span className={`tt-week-pill${todayWeekInfo.inTerm ? " is-active" : ""}`}>
              今天 {todayKey}：{todayWeekInfo.label} · {todayWeekInfo.parityLabel}
            </span>
          </div>

          <div className="tt-anchor-modes" role="radiogroup" aria-label="教学周校准方式">
            <label className={`tt-radio-pill${anchorMode === "direct" ? " is-active" : ""}`}>
              <input
                type="radio"
                name="tt-anchor-mode"
                checked={anchorMode === "direct"}
                onChange={() => setAnchorMode("direct")}
              />
              <span>直接指定第 1 周（开学第一周）</span>
            </label>
            <label className={`tt-radio-pill${anchorMode === "anchor" ? " is-active" : ""}`}>
              <input
                type="radio"
                name="tt-anchor-mode"
                checked={anchorMode === "anchor"}
                onChange={() => setAnchorMode("anchor")}
              />
              <span>按某一周 / 某天反推首周（例如本周是第 N 周）</span>
            </label>
          </div>

          <div className="tt-anchor-fields">
            {anchorMode === "direct" ? (
              <label className="tt-field">
                <span>第 1 周所在周日期</span>
                <input
                  type="date"
                  className="tt-input"
                  aria-label="第 1 周起始日"
                  value={directStartDate}
                  onChange={(e) => setDirectStartDate(e.target.value)}
                />
              </label>
            ) : (
              <>
                <label className="tt-field">
                  <span>参考日期（默认今天或某周起始日）</span>
                  <input
                    type="date"
                    className="tt-input"
                    aria-label="参考日期"
                    value={anchorDate}
                    onChange={(e) => setAnchorDate(e.target.value)}
                  />
                </label>
                <label className="tt-field">
                  <span>该日期属于第几教学周</span>
                  <input
                    type="number"
                    min={1}
                    max={30}
                    className="tt-input tt-input--num"
                    aria-label="参考周次"
                    value={anchorWeek}
                    onChange={(e) => setAnchorWeek(Math.max(1, Math.min(30, Number(e.target.value) || 1)))}
                  />
                </label>
              </>
            )}

            <label className="tt-field">
              <span>本学期总周数</span>
              <input
                type="number"
                min={1}
                max={30}
                className="tt-input tt-input--num"
                aria-label="本学期总周数"
                value={totalWeeks}
                onChange={(e) => setTotalWeeks(Math.max(1, Math.min(30, Number(e.target.value) || 20)))}
              />
            </label>

            <div className="tt-computed-box">
              <small>推算第 1 周周一</small>
              <strong className="tabular-nums">{effectiveStartMonday}</strong>
            </div>
          </div>
        </section>

        {/* 2.5 作息时间校准（参数一键生成 + 逐节微调） */}
        <section className="tt-card" aria-label="作息时间校准">
          <div className="tt-row-between">
            <div className="tt-bell-head">
              <strong className="tt-card-title">作息时间表</strong>
              <span className={`tt-bell-badge tt-bell-badge--${bellSource}`}>
                {bellSource === "custom"
                  ? "已自定义"
                  : bellSource === "sniffed"
                    ? "自动识别"
                    : bellSource === "preset"
                      ? `${selectedSchool?.shortName ?? "学校"}预设`
                      : "通用默认"}
              </span>
              <span className="tt-bell-summary tabular-nums">
                上午 {customSectionTimes[1]?.[0] ?? bellParams.morningStart} 起 · {bellParams.sectionDurationMin}分/节 · 课间 {bellParams.shortBreakMin}分 · 下午 {customSectionTimes[bellParams.morningSections + 1]?.[0] ?? bellParams.afternoonStart}
              </span>
            </div>
            <div className="tt-mini-ops">
              {bellSource === "custom" || bellSource === "sniffed" ? (
                <button
                  type="button"
                  className="tt-btn tt-btn--ghost tt-btn--xs"
                  onClick={resetBellToPreset}
                >
                  恢复默认
                </button>
              ) : null}
              <button
                type="button"
                className="tt-btn tt-btn--secondary tt-btn--xs"
                aria-expanded={bellEditorOpen}
                onClick={() => setBellEditorOpen((v) => !v)}
              >
                {bellEditorOpen ? "收起作息 ▴" : "调整作息 ▾"}
              </button>
            </div>
          </div>

          {bellEditorOpen ? (
            <div className="tt-bell-editor" data-testid="tt-bell-editor">
              <div className="tt-bell-grid">
                <div className="tt-bell-group">
                  <span className="tt-bell-label">上午首节</span>
                  <div className="tt-bell-pills">
                    {["07:50", "08:00", "08:10", "08:20", "08:30"].map((t) => (
                      <button
                        key={t}
                        type="button"
                        className={`tt-pill-opt${bellParams.morningStart === t ? " is-active" : ""}`}
                        onClick={() => updateBellParams({ morningStart: t })}
                      >
                        {t}
                      </button>
                    ))}
                    <input
                      type="time"
                      className="tt-bell-time-input"
                      aria-label="自定义上午首节时间"
                      value={bellParams.morningStart}
                      onChange={(e) => e.target.value && updateBellParams({ morningStart: e.target.value })}
                    />
                  </div>
                </div>

                <div className="tt-bell-group">
                  <span className="tt-bell-label">单节时长</span>
                  <div className="tt-bell-pills">
                    {[40, 45, 50].map((m) => (
                      <button
                        key={m}
                        type="button"
                        className={`tt-pill-opt${bellParams.sectionDurationMin === m ? " is-active" : ""}`}
                        onClick={() => updateBellParams({ sectionDurationMin: m })}
                      >
                        {m}分
                      </button>
                    ))}
                  </div>
                </div>

                <div className="tt-bell-group">
                  <span className="tt-bell-label">小课间</span>
                  <div className="tt-bell-pills">
                    {[5, 10, 15].map((m) => (
                      <button
                        key={m}
                        type="button"
                        className={`tt-pill-opt${bellParams.shortBreakMin === m ? " is-active" : ""}`}
                        onClick={() => updateBellParams({ shortBreakMin: m })}
                      >
                        {m}分
                      </button>
                    ))}
                  </div>
                </div>

                <div className="tt-bell-group">
                  <span className="tt-bell-label">大课间</span>
                  <div className="tt-bell-pills">
                    {[15, 20, 30].map((m) => (
                      <button
                        key={m}
                        type="button"
                        className={`tt-pill-opt${bellParams.bigBreakMin === m ? " is-active" : ""}`}
                        onClick={() => updateBellParams({ bigBreakMin: m })}
                      >
                        {m}分
                      </button>
                    ))}
                  </div>
                </div>

                <div className="tt-bell-group">
                  <span className="tt-bell-label">上午节数</span>
                  <div className="tt-bell-pills">
                    {[4, 5].map((cnt) => (
                      <button
                        key={cnt}
                        type="button"
                        className={`tt-pill-opt${bellParams.morningSections === cnt ? " is-active" : ""}`}
                        onClick={() => updateBellParams({ morningSections: cnt })}
                      >
                        {cnt}节
                      </button>
                    ))}
                  </div>
                </div>

                <div className="tt-bell-group">
                  <span className="tt-bell-label">下午首节</span>
                  <div className="tt-bell-pills">
                    {["13:00", "13:30", "14:00", "14:30"].map((t) => (
                      <button
                        key={t}
                        type="button"
                        className={`tt-pill-opt${bellParams.afternoonStart === t ? " is-active" : ""}`}
                        onClick={() => updateBellParams({ afternoonStart: t })}
                      >
                        {t}
                      </button>
                    ))}
                    <input
                      type="time"
                      className="tt-bell-time-input"
                      aria-label="自定义下午首节时间"
                      value={bellParams.afternoonStart}
                      onChange={(e) => e.target.value && updateBellParams({ afternoonStart: e.target.value })}
                    />
                  </div>
                </div>

                <div className="tt-bell-group">
                  <span className="tt-bell-label">晚上首节</span>
                  <div className="tt-bell-pills">
                    {["18:00", "18:30", "19:00", "19:30"].map((t) => (
                      <button
                        key={t}
                        type="button"
                        className={`tt-pill-opt${bellParams.eveningStart === t ? " is-active" : ""}`}
                        onClick={() => updateBellParams({ eveningStart: t })}
                      >
                        {t}
                      </button>
                    ))}
                    <input
                      type="time"
                      className="tt-bell-time-input"
                      aria-label="自定义晚上首节时间"
                      value={bellParams.eveningStart}
                      onChange={(e) => e.target.value && updateBellParams({ eveningStart: e.target.value })}
                    />
                  </div>
                </div>

                <div className="tt-bell-group">
                  <span className="tt-bell-label">季节作息</span>
                  <div className="tt-bell-pills">
                    <button
                      type="button"
                      className={`tt-pill-opt${bellParams.summerShiftMin === 30 ? " is-active" : ""}`}
                      onClick={() => updateBellParams({ summerShiftMin: bellParams.summerShiftMin === 30 ? 0 : 30 })}
                    >
                      夏令时下午/晚上 +30分
                    </button>
                    <button
                      type="button"
                      className="tt-pill-opt"
                      onClick={() => setBellFineTuneOpen((v) => !v)}
                    >
                      {bellFineTuneOpen ? "收起逐节微调 ▴" : "逐节微调 ▾"}
                    </button>
                  </div>
                </div>
              </div>

              {bellFineTuneOpen ? (
                <div className="tt-bell-sections" data-testid="tt-bell-sections">
                  {Object.keys(customSectionTimes)
                    .map(Number)
                    .sort((a, b) => a - b)
                    .map((sec) => {
                      const pair = customSectionTimes[sec] ?? ["08:00", "08:45"];
                      return (
                        <div key={sec} className="tt-bell-sec-row">
                          <span className="tt-bell-sec-num">第 {sec} 节</span>
                          <input
                            type="time"
                            className="tt-bell-time-input"
                            aria-label={`第 ${sec} 节开始时间`}
                            value={pair[0]}
                            onChange={(e) => updateSingleSectionTime(sec, 0, e.target.value)}
                          />
                          <span>–</span>
                          <input
                            type="time"
                            className="tt-bell-time-input"
                            aria-label={`第 ${sec} 节结束时间`}
                            value={pair[1]}
                            onChange={(e) => updateSingleSectionTime(sec, 1, e.target.value)}
                          />
                        </div>
                      );
                    })}
                </div>
              ) : null}
            </div>
          ) : null}
        </section>

        {/* 3. 识别课程预览与固定周/单双周校准 */}
        <section className="tt-card" aria-label="课程列表预览与周次校准">
          <div className="tt-row-between">
            <strong className="tt-card-title">
              3. 课程预览与单双周核对（{draftCourses.length} 门 · 展开 {expandedPreviewCount} 节）
            </strong>
            <div className="tt-mini-ops">
              <button
                type="button"
                className="tt-btn tt-btn--ghost"
                onClick={() =>
                  setDraftCourses((prev) => [
                    ...prev,
                    {
                      id: `manual_${Date.now()}`,
                      courseName: "新课程",
                      dayOfWeek: 1,
                      startSection: 1,
                      endSection: 2,
                      weeks: Array.from({ length: 16 }, (_, i) => i + 1),
                      oddEven: "all",
                      weekText: "1-16周",
                      campus: "",
                      classroom: "",
                      teacher: "",
                    },
                  ])
                }
              >
                + 手动加课
              </button>
              {savedCourses.length > 0 ? (
                <button
                  type="button"
                  className="tt-btn tt-btn--danger"
                  onClick={() => {
                    clearTimetableEvents();
                    setDraftCourses([]);
                    setStatusMsg({ tone: "info", text: "已清空所有课表课程" });
                  }}
                >
                  清空已导入课表
                </button>
              ) : null}
            </div>
          </div>

          {draftCourses.length === 0 ? (
            <p className="tt-empty">
              暂无待导入课程。请点击上方「打开教务系统浏览器」，登录后在课表页点「✦ 识别当前页面课表」，或点击「+ 手动加课」。
            </p>
          ) : (
            <div className="tt-course-list">
              {draftCourses.map((course, idx) => (
                <div key={`${course.id}_${idx}`} className="tt-course-row">
                  <input
                    type="text"
                    className="tt-c-name"
                    aria-label="课程名称"
                    value={course.courseName}
                    onChange={(e) => updateCourse(idx, (c) => ({ ...c, courseName: e.target.value }))}
                  />
                  <select
                    className="tt-c-day"
                    aria-label="上课星期"
                    value={course.dayOfWeek}
                    onChange={(e) => updateCourse(idx, (c) => ({ ...c, dayOfWeek: Number(e.target.value) }))}
                  >
                    {WEEKDAY_NAMES.map((name, i) => (
                      <option key={name} value={i + 1}>
                        {name}
                      </option>
                    ))}
                  </select>
                  <div className="tt-c-secs">
                    <input
                      type="number"
                      min={1}
                      max={maxSectionCount}
                      aria-label="开始节次"
                      value={course.startSection}
                      onChange={(e) =>
                        updateCourse(idx, (c) => {
                          const s = Math.max(1, Math.min(maxSectionCount, Number(e.target.value) || 1));
                          return { ...c, startSection: s, endSection: Math.max(s, c.endSection) };
                        })
                      }
                    />
                    <span>-</span>
                    <input
                      type="number"
                      min={1}
                      max={maxSectionCount}
                      aria-label="结束节次"
                      value={course.endSection}
                      onChange={(e) =>
                        updateCourse(idx, (c) => ({
                          ...c,
                          endSection: Math.max(c.startSection, Math.min(maxSectionCount, Number(e.target.value) || c.startSection)),
                        }))
                      }
                    />
                    <span>节</span>
                    {(() => {
                      const st = customSectionTimes[course.startSection]?.[0];
                      const ed = customSectionTimes[course.endSection]?.[1];
                      return st && ed ? <span className="tt-c-clock">{st}–{ed}</span> : null;
                    })()}
                  </div>
                  <input
                    type="text"
                    className="tt-c-weeks"
                    aria-label="上课周次"
                    title="支持如 1-16周、1-16(单)、2-16(双)、1-5,9,11-16周"
                    value={course.weekText}
                    onChange={(e) => {
                      const val = e.target.value;
                      const parsed = parseWeekExpression(val);
                      updateCourse(idx, (c) => ({
                        ...c,
                        weekText: val,
                        weeks: parsed.weeks,
                        oddEven: parsed.oddEven,
                      }));
                    }}
                  />
                  <div className="tt-parity-group" role="group" aria-label="单双周切换">
                    {(["all", "odd", "even"] as const).map((mode) => (
                      <button
                        key={mode}
                        type="button"
                        className={`tt-parity-btn${course.oddEven === mode ? " is-active" : ""}`}
                        onClick={() => updateCourseParity(idx, mode)}
                      >
                        {mode === "all" ? "全" : mode === "odd" ? "单" : "双"}
                      </button>
                    ))}
                  </div>
                  <input
                    type="text"
                    className="tt-c-teacher"
                    aria-label="任课教师"
                    placeholder="教师"
                    value={course.teacher}
                    onChange={(e) => updateCourse(idx, (c) => ({ ...c, teacher: e.target.value }))}
                  />
                  <input
                    type="text"
                    className="tt-c-campus"
                    aria-label="所在校区"
                    placeholder="校区"
                    value={course.campus}
                    onChange={(e) => updateCourse(idx, (c) => ({ ...c, campus: e.target.value }))}
                  />
                  <input
                    type="text"
                    className="tt-c-room"
                    aria-label="上课教室"
                    placeholder="教室"
                    value={course.classroom}
                    onChange={(e) => updateCourse(idx, (c) => ({ ...c, classroom: e.target.value }))}
                  />
                  <button
                    type="button"
                    className="tt-c-del"
                    aria-label={`删除 ${course.courseName}`}
                    onClick={() => setDraftCourses((prev) => prev.filter((_, i) => i !== idx))}
                  >
                    ×
                  </button>
                </div>
              ))}
            </div>
          )}
        </section>

        {/* 底部确认栏 */}
        <footer className="tt-footer">
          <button type="button" className="tt-btn tt-btn--ghost" onClick={onClose}>
            取消
          </button>
          <button type="button" className="tt-btn tt-btn--primary" onClick={handleConfirmImport}>
            {draftCourses.length > 0
              ? `导入全学期课表（${draftCourses.length} 门 · ${expandedPreviewCount} 节）`
              : "保存学期教学周设置"}
          </button>
        </footer>
      </div>
    </ModalFrame>
  );
}
