import { describe, expect, it } from "vitest";
import type { TimelineEvent } from "../../store/schedule.js";
import { extractDesensitizedBusyIntervals } from "./scheduleSync.js";

describe("scheduleSync 脱敏忙碌时段提取", () => {
  it("只提取未完成、已确认个人时间段且自动合并重叠，绝不携带标题或正文", () => {
    const base = new Date(2026, 11, 3, 0, 0, 0, 0).getTime();
    const at = (h: number, m = 0) => base + h * 3_600_000 + m * 60_000;

    const events: TimelineEvent[] = [
      {
        id: "ev-1",
        title: "机密客户会议",
        summary: "合同细节",
        startAtMs: at(9, 0),
        endAtMs: at(10, 30),
        kind: "fixed_event",
        category: "schedule",
        source: "manual",
        originLabel: "手动",
        scope: "personal",
        priority: 4,
        done: false,
        status: "confirmed",
        updatedAt: base,
      },
      {
        id: "ev-2",
        title: "高等数学",
        summary: "东1-101",
        startAtMs: at(10, 0),
        endAtMs: at(11, 40),
        kind: "course_anchor",
        category: "schedule",
        source: "timetable",
        originLabel: "课表",
        scope: "personal",
        priority: 4,
        done: false,
        status: "confirmed",
        updatedAt: base,
      },
      {
        id: "ev-done",
        title: "已完成的约会",
        summary: "",
        startAtMs: at(13, 0),
        endAtMs: at(14, 0),
        kind: "fixed_event",
        category: "schedule",
        source: "manual",
        originLabel: "手动",
        scope: "personal",
        priority: 3,
        done: true,
        status: "confirmed",
        updatedAt: base,
      },
      {
        id: "ev-pending",
        title: "待确认的群消息",
        summary: "",
        startAtMs: at(15, 0),
        endAtMs: at(16, 0),
        kind: "fixed_event",
        category: "schedule",
        source: "wechat",
        originLabel: "WECHAT",
        scope: "personal",
        priority: 3,
        done: false,
        status: "pending",
        updatedAt: base,
      },
      {
        id: "ev-ddl",
        title: "交作业 DDL",
        summary: "",
        startAtMs: at(18, 0),
        endAtMs: at(18, 30),
        kind: "deadline",
        category: "todo",
        allDay: true,
        source: "manual",
        originLabel: "手动",
        scope: "personal",
        priority: 5,
        done: false,
        status: "confirmed",
        updatedAt: base,
      },
    ];

    const intervals = extractDesensitizedBusyIntervals(events, base + 8 * 3_600_000, 7);
    expect(intervals).toEqual([{ startMs: at(9, 0), endMs: at(11, 40) }]);
    expect(Object.keys(intervals[0]!)).toEqual(["startMs", "endMs"]);
  });
});
