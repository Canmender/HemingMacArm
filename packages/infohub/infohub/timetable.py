"""大学课表解析器（纯 Python 标准库）。

支持中文周次/单双周表达式、按学期第 1 周周一日期与节次作息展开、WakeUp JSON、.ics 与 VLM JSON。
"""

from __future__ import annotations

import json
import re
from dataclasses import dataclass
from datetime import date, datetime, time, timedelta
from typing import Any

DEFAULT_SECTION_TIMES: dict[int, tuple[str, str]] = {
    1: ("08:00", "08:45"),
    2: ("08:55", "09:40"),
    3: ("10:00", "10:45"),
    4: ("10:55", "11:40"),
    5: ("14:00", "14:45"),
    6: ("14:55", "15:40"),
    7: ("16:00", "16:45"),
    8: ("16:55", "17:40"),
    9: ("19:00", "19:45"),
    10: ("19:55", "20:40"),
    11: ("20:50", "21:35"),
    12: ("21:45", "22:30"),
}

_WEEK_PART_RE = re.compile(
    r"(?P<start>\d{1,2})\s*(?:[-~至到]\s*(?P<end>\d{1,2}))?\s*(?:周)?\s*(?:\(?\s*(?P<oe>单|双)\s*\)?)?"
)


@dataclass
class CourseItem:
    course_name: str
    day_of_week: int
    start_section: int
    end_section: int
    weeks: list[int]
    odd_even: str = "all"
    classroom: str = ""
    teacher: str = ""
    course_code: str = ""


@dataclass
class CourseTimeSlot:
    course_name: str
    week_num: int
    start_dt: datetime
    end_dt: datetime
    classroom: str = ""
    teacher: str = ""
    locked: bool = True


def parse_week_expression(text: str) -> tuple[list[int], str]:
    """解析中文周次/单双周表达式，返回 (升序周次列表, odd_even 标记)。"""
    cleaned = text.strip().replace("（", "(").replace("）", ")").replace("第", "")
    segments = [s for s in re.split(r"[,，、;；\s]+", cleaned) if s]
    weeks: set[int] = set()
    modes: set[str] = set()
    for segment in segments:
        m = _WEEK_PART_RE.search(segment)
        if not m:
            continue
        start = int(m.group("start"))
        end = int(m.group("end")) if m.group("end") else start
        if start > end:
            start, end = end, start
        local_oe = m.group("oe")
        mode = "odd" if local_oe == "单" else "even" if local_oe == "双" else "all"
        modes.add(mode)
        for w in range(start, end + 1):
            if mode == "odd" and w % 2 == 0:
                continue
            if mode == "even" and w % 2 == 1:
                continue
            weeks.add(w)
    overall = next(iter(modes)) if len(modes) == 1 else "all"
    return sorted(weeks), overall


def _parse_hhmm(hhmm: str) -> time:
    hh, mm = hhmm.split(":")
    return time(int(hh), int(mm))


def expand_courses_for_week(
    courses: list[CourseItem],
    semester_start_monday: date,
    target_week: int,
    section_times: dict[int, tuple[str, str]] | None = None,
) -> list[CourseTimeSlot]:
    table = section_times or DEFAULT_SECTION_TIMES
    week_monday = semester_start_monday + timedelta(days=(target_week - 1) * 7)
    slots: list[CourseTimeSlot] = []
    for c in courses:
        if target_week not in c.weeks:
            continue
        if c.start_section not in table or c.end_section not in table:
            continue
        course_date = week_monday + timedelta(days=c.day_of_week - 1)
        start_t = _parse_hhmm(table[c.start_section][0])
        end_t = _parse_hhmm(table[c.end_section][1])
        slots.append(
            CourseTimeSlot(
                course_name=c.course_name,
                week_num=target_week,
                start_dt=datetime.combine(course_date, start_t),
                end_dt=datetime.combine(course_date, end_t),
                classroom=c.classroom,
                teacher=c.teacher,
            )
        )
    slots.sort(key=lambda s: s.start_dt)
    return slots


def parse_vlm_courses_json(raw_json: str) -> list[CourseItem]:
    data = json.loads(raw_json)
    if not isinstance(data, list):
        raise ValueError("课表 JSON 必须是数组")
    result: list[CourseItem] = []
    for item in data:
        if not isinstance(item, dict):
            continue
        name = str(item.get("course_name", "")).strip()
        if not name:
            continue
        day = int(item.get("day_of_week", 1))
        s_sec = int(item.get("start_section", 1))
        e_sec = int(item.get("end_section", s_sec))
        weeks, oe = parse_week_expression(str(item.get("week_text", "1-16周")))
        result.append(
            CourseItem(
                course_name=name,
                day_of_week=max(1, min(7, day)),
                start_section=min(s_sec, e_sec),
                end_section=max(s_sec, e_sec),
                weeks=weeks,
                odd_even=oe,
                classroom=str(item.get("classroom", "")).strip(),
                teacher=str(item.get("teacher", "")).strip(),
            )
        )
    return result


def parse_wakeup_json(raw_json: str) -> list[CourseItem]:
    payload: Any = json.loads(raw_json)
    rows = payload.get("courses", []) if isinstance(payload, dict) else payload
    if not isinstance(rows, list):
        return []
    items: list[CourseItem] = []
    for row in rows:
        if not isinstance(row, dict):
            continue
        name = str(row.get("courseName") or row.get("name") or "").strip()
        if not name:
            continue
        day = int(row.get("day", 1))
        start_node = int(row.get("startNode", 1))
        step = int(row.get("step", 2))
        start_week = int(row.get("startWeek", 1))
        end_week = int(row.get("endWeek", 16))
        type_flag = int(row.get("type", 0))
        oe = "odd" if type_flag == 1 else "even" if type_flag == 2 else "all"
        weeks = [
            w
            for w in range(start_week, end_week + 1)
            if not (oe == "odd" and w % 2 == 0) and not (oe == "even" and w % 2 == 1)
        ]
        items.append(
            CourseItem(
                course_name=name,
                day_of_week=max(1, min(7, day)),
                start_section=start_node,
                end_section=start_node + max(1, step) - 1,
                weeks=weeks,
                odd_even=oe,
                classroom=str(row.get("room") or "").strip(),
                teacher=str(row.get("teacher") or "").strip(),
            )
        )
    return items


def parse_ics_events(ics_text: str) -> list[dict[str, str]]:
    events: list[dict[str, str]] = []
    current: dict[str, str] | None = None
    for raw_line in ics_text.splitlines():
        line = raw_line.strip()
        if line == "BEGIN:VEVENT":
            current = {}
        elif line == "END:VEVENT" and current is not None:
            events.append(current)
            current = None
        elif current is not None and ":" in line:
            key_part, val = line.split(":", 1)
            key = key_part.split(";", 1)[0].upper()
            current[key] = val.strip()
    return events


def import_timetable_payload(raw_text: str, fmt: str = "auto") -> list[CourseItem]:
    """统一课表导入入口：自动识别 WakeUp JSON / VLM JSON / ICS。"""
    text = raw_text.strip()
    if not text:
        return []
    resolved = fmt
    if resolved == "auto":
        if "BEGIN:VCALENDAR" in text or "BEGIN:VEVENT" in text:
            resolved = "ics"
        elif '"courseName"' in text or '"startNode"' in text:
            resolved = "wakeup"
        else:
            resolved = "vlm_json"

    if resolved == "wakeup":
        return parse_wakeup_json(text)
    if resolved == "vlm_json":
        return parse_vlm_courses_json(text)
    if resolved == "ics":
        items: list[CourseItem] = []
        for ev in parse_ics_events(text):
            summary = ev.get("SUMMARY", "").strip()
            if not summary:
                continue
            items.append(
                CourseItem(
                    course_name=summary,
                    day_of_week=1,
                    start_section=1,
                    end_section=2,
                    weeks=list(range(1, 17)),
                    odd_even="all",
                    classroom=ev.get("LOCATION", "").strip(),
                )
            )
        return items
    raise ValueError(f"不支持的课表格式：{fmt}")
