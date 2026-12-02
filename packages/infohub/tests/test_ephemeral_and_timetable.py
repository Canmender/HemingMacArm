from __future__ import annotations

import json
import os
import unittest
from datetime import date
from pathlib import Path

from infohub.bridge import _ALLOWED_METHODS, _dispatch, Bridge
from infohub.ephemeral_sync import (
    ChatMessage,
    ScheduleTask,
    SyncCursor,
    run_ephemeral_log_sync,
)
from infohub.timetable import (
    expand_courses_for_week,
    import_timetable_payload,
    parse_week_expression,
)


class EphemeralAndTimetableTests(unittest.TestCase):
    def test_bridge_allows_new_methods(self) -> None:
        for method in (
            "messages.recent",
            "schedule.sync_ephemeral_logs",
            "schedule.optimize",
            "timetable.import",
            "timetable.expand",
        ):
            self.assertIn(method, _ALLOWED_METHODS)

    def test_timetable_import_and_odd_even_expand(self) -> None:
        payload = json.dumps(
            [
                {
                    "course_name": "高等数学",
                    "day_of_week": 1,
                    "start_section": 1,
                    "end_section": 2,
                    "week_text": "1-16周(单)",
                    "classroom": "教一-302",
                },
                {
                    "course_name": "数据结构",
                    "day_of_week": 2,
                    "start_section": 3,
                    "end_section": 4,
                    "week_text": "2-16周(双)",
                    "classroom": "实验楼-204",
                },
            ],
            ensure_ascii=False,
        )
        courses = import_timetable_payload(payload, "vlm_json")
        self.assertEqual(len(courses), 2)
        w1, oe1 = parse_week_expression("1-8周(单),10-12周")
        self.assertEqual(w1, [1, 3, 5, 7, 10, 11, 12])
        self.assertEqual(oe1, "all")

        slots_w1 = expand_courses_for_week(courses, date(2026, 9, 7), 1)
        slots_w2 = expand_courses_for_week(courses, date(2026, 9, 7), 2)
        self.assertEqual([s.course_name for s in slots_w1], ["高等数学"])
        self.assertEqual([s.course_name for s in slots_w2], ["数据结构"])

    def test_ephemeral_sync_purges_temp_dir_and_dedups(self) -> None:
        msgs = [
            ChatMessage("wechat", "m1", "c1", "科研群", "师兄", 1000, "明天下午2点组会，联系13812345678"),
            ChatMessage("qq", "m2", "c2", "外卖群", "bot", 1100, "美团神券秒杀"),
        ]

        def fetch_fn(sandbox: Path, since_ts: int) -> list[ChatMessage]:
            (sandbox / "tmp_msg.db").write_text("plain", encoding="utf-8")
            return [m for m in msgs if m.ts_sec >= since_ts]

        res1 = run_ephemeral_log_sync(
            fetch_fn,
            None,
            SyncCursor(),
            "2026-11-30",
            [ScheduleTask("math", "高等数学", duration_slots=4, locked_start_slot=0)],
        )
        self.assertFalse(os.path.exists(res1.temp_dir_path))
        self.assertEqual(len(res1.arranged_logs), 1)
        self.assertNotIn("13812345678", res1.arranged_logs[0].log_summary)

        msgs.append(ChatMessage("qq", "m3", "c3", "课程群", "班长", 2000, "周五前提交实验报告"))
        res2 = run_ephemeral_log_sync(fetch_fn, None, res1.next_cursor, "2026-11-30")
        self.assertFalse(os.path.exists(res2.temp_dir_path))
        self.assertEqual(res2.scanned_count, 1)
        self.assertEqual(len(res2.arranged_logs), 1)

    def test_bridge_dispatch_timetable_and_optimize(self) -> None:
        bridge = Bridge()
        imported = _dispatch(
            bridge,
            "timetable.import",
            {
                "rawText": json.dumps(
                    [
                        {
                            "courseName": "操作系统",
                            "day": 3,
                            "startNode": 1,
                            "step": 2,
                            "startWeek": 1,
                            "endWeek": 16,
                            "type": 0,
                        }
                    ]
                ),
                "format": "wakeup",
            },
        )
        self.assertEqual(len(imported["courses"]), 1)
        expanded = _dispatch(
            bridge,
            "timetable.expand",
            {
                "courses": imported["courses"],
                "semesterStartMonday": "2026-09-07",
                "targetWeek": 1,
            },
        )
        self.assertEqual(len(expanded["slots"]), 1)
        opt = _dispatch(
            bridge,
            "schedule.optimize",
            {
                "tasks": [
                    {"taskId": "c1", "title": "操作系统", "durationSlots": 4, "lockedStartSlot": 0},
                    {"taskId": "t1", "title": "写实验", "durationSlots": 4, "priority": 5},
                ]
            },
        )
        self.assertEqual(opt["slots"]["t1"], [4, 8])


if __name__ == "__main__":
    unittest.main()
