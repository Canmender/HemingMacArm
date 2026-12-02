import { describe, it, expect } from "vitest";
import type { BlueprintNodeDTO } from "../v2Contract.js";
import {
  clearEmbeddedTimeRangeMeta,
  createDefaultTimeRange,
  encodeEmbeddedTimeRangeMeta,
  formatDurationLabel,
  formatTimeRangeBadge,
  isTimeCard,
  isUniversalCard,
  makeAllDayRange,
  parseEmbeddedTimeRange,
  parseTimeCardRange,
} from "./timeRangeCard.js";

function makeNode(overrides: Partial<BlueprintNodeDTO> = {}): BlueprintNodeDTO {
  return {
    id: "n1",
    teamId: "personal-daily-plan",
    kind: "work",
    code: "W-1",
    title: "万能卡",
    summary: "测试摘要",
    ownerId: null,
    ownerName: "我",
    status: "active",
    x: 100,
    y: 100,
    updatedAt: "2026-11-29T00:00:00.000Z",
    ...overrides,
  };
}

describe("timeRangeCard（独立时间卡与万能卡嵌入约束）", () => {
  it("仅万能卡（work 且非便签/待办/资料/媒体/时间卡）允许被嵌入", () => {
    expect(isUniversalCard(makeNode())).toBe(true);
    expect(isUniversalCard(makeNode({ kind: "review" }))).toBe(false);
    expect(isUniversalCard(makeNode({ meta: { cardType: "sticky" } }))).toBe(false);
    expect(isUniversalCard(makeNode({ meta: { cardType: "todo" } }))).toBe(false);
    expect(isUniversalCard(makeNode({ meta: { cardType: "resource" } }))).toBe(false);
    expect(isUniversalCard(makeNode({ meta: { cardType: "media" } }))).toBe(false);
    expect(isUniversalCard(makeNode({ meta: { cardType: "photo" } }))).toBe(false);
    expect(isUniversalCard(makeNode({ meta: { cardType: "time" } }))).toBe(false);

    expect(isTimeCard(makeNode({ meta: { cardType: "time" } }))).toBe(true);
    expect(isTimeCard(makeNode())).toBe(false);
  });

  it("独立时间卡可解析自定义时间/备注/锁定，而嵌入式解析严格仅限万能卡", () => {
    const startAtMs = new Date(2026, 10, 29, 9, 0).getTime();
    const endAtMs = new Date(2026, 10, 29, 10, 30).getTime();
    const meta = encodeEmbeddedTimeRangeMeta(
      {},
      { startAtMs, endAtMs, note: "项目例会", allDay: false, locked: true },
      true,
    );

    const universal = makeNode({ meta });
    expect(parseEmbeddedTimeRange(universal)).toEqual({
      startAtMs,
      endAtMs,
      note: "项目例会",
      locked: true,
    });
    expect(parseTimeCardRange(universal)).toEqual({
      startAtMs,
      endAtMs,
      note: "项目例会",
      locked: true,
    });

    const standaloneTime = makeNode({ meta: { ...meta, cardType: "time" } });
    expect(parseEmbeddedTimeRange(standaloneTime)).toBeNull();
    expect(parseTimeCardRange(standaloneTime)).toEqual({
      startAtMs,
      endAtMs,
      note: "项目例会",
      locked: true,
    });

    const sticky = makeNode({ meta: { ...meta, cardType: "sticky" } });
    expect(parseEmbeddedTimeRange(sticky)).toBeNull();
    expect(parseTimeCardRange(sticky)).toBeNull();
  });

  it("编码、清除、全天范围与默认范围生成正常", () => {
    const startAtMs = new Date(2026, 10, 29, 14, 0).getTime();
    const endAtMs = new Date(2026, 10, 29, 15, 30).getTime();

    const meta = encodeEmbeddedTimeRangeMeta(
      { customTag: "ok", cardType: "time" },
      { startAtMs, endAtMs, note: "专注写代码", allDay: true, locked: true },
    );
    expect(meta.cardType).toBe("time");
    expect(meta.schedTimeCard).toBe(true);
    expect(meta.schedDurationMin).toBe(90);
    expect(meta.schedTimeNote).toBe("专注写代码");
    expect(meta.schedAllDay).toBe(true);
    expect(meta.schedLocked).toBe(true);

    const cleared = clearEmbeddedTimeRangeMeta(meta);
    expect(cleared.schedTimeCard).toBeUndefined();
    expect(cleared.schedTimeNote).toBeUndefined();
    expect(cleared.schedAllDay).toBeUndefined();
    expect(cleared.schedLocked).toBeUndefined();
    expect(cleared.customTag).toBe("ok");

    expect(formatTimeRangeBadge(startAtMs, endAtMs)).toBe("11/29 14:00–15:30");
    expect(formatDurationLabel(startAtMs, endAtMs)).toBe("1小时30分");

    const allDay = makeAllDayRange(startAtMs);
    expect(allDay.allDay).toBe(true);
    expect(new Date(allDay.startAtMs).getHours()).toBe(0);
    expect(new Date(allDay.endAtMs).getHours()).toBe(23);

    const def = createDefaultTimeRange(startAtMs);
    expect(def.endAtMs - def.startAtMs).toBe(60 * 60_000);
  });
});
