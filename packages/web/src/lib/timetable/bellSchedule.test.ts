import { describe, expect, it } from "vitest";
import {
  generateSectionTimes,
  inferBellParamsFromSectionTimes,
} from "./bellSchedule.js";
import {
  NJU_SECTION_TIMES,
  UESTC_SECTION_TIMES,
  USTC_SECTION_TIMES,
} from "./schools.js";

describe("作息时间表参数化推算与反推", () => {
  it("支持 08:10 起步、5 分钟课间、50 分钟单节与夏令时 +30 分钟生成", () => {
    const times = generateSectionTimes({
      morningStart: "08:10",
      sectionDurationMin: 50,
      shortBreakMin: 5,
      bigBreakMin: 20,
      morningSections: 4,
      afternoonStart: "14:00",
      afternoonSections: 4,
      eveningStart: "19:00",
      eveningSections: 3,
      summerShiftMin: 30,
    });

    expect(times[1]).toEqual(["08:10", "09:00"]);
    expect(times[2]).toEqual(["09:05", "09:55"]);
    expect(times[3]).toEqual(["10:15", "11:05"]);
    expect(times[4]).toEqual(["11:10", "12:00"]);
    expect(times[5]).toEqual(["14:30", "15:20"]);
    expect(times[6]).toEqual(["15:25", "16:15"]);
    expect(times[9]).toEqual(["19:30", "20:20"]);
    expect(times[11]).toEqual(["21:20", "22:10"]);
  });

  it("能从真实高校预设作息反推出上午首节、单节时长与课间", () => {
    const ustc = inferBellParamsFromSectionTimes(USTC_SECTION_TIMES);
    expect(ustc.morningStart).toBe("07:50");
    expect(ustc.sectionDurationMin).toBe(45);
    expect(ustc.shortBreakMin).toBe(5);
    expect(ustc.bigBreakMin).toBe(20);
    expect(ustc.morningSections).toBe(5);
    expect(ustc.afternoonStart).toBe("14:00");

    const nju = inferBellParamsFromSectionTimes(NJU_SECTION_TIMES);
    expect(nju.morningStart).toBe("08:00");
    expect(nju.sectionDurationMin).toBe(50);
    expect(nju.shortBreakMin).toBe(10);

    const uestc = inferBellParamsFromSectionTimes(UESTC_SECTION_TIMES);
    expect(uestc.morningStart).toBe("08:30");
    expect(uestc.shortBreakMin).toBe(5);
    expect(uestc.afternoonStart).toBe("14:30");
  });
});
