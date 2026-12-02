import { describe, it, expect } from "vitest";
import { formatDuration, stepDuration } from "./status.js";

describe("formatDuration（A65）", () => {
  it("秒数四舍五入跨分钟时向前进位，不出现 1m60s", () => {
    expect(formatDuration(119_900)).toBe("2m");
    expect(formatDuration(119_400)).toBe("1m59s");
    expect(formatDuration(60_000)).toBe("1m");
    expect(formatDuration(59_600)).toBe("59.6s");
  });

  it("不到一分钟但四舍五入到 60.0s 时进位成 1m，不输出 60.0s", () => {
    expect(formatDuration(59_900)).toBe("59.9s");
    expect(formatDuration(59_950)).toBe("1m");
    expect(formatDuration(59_999)).toBe("1m");
    expect(formatDuration(60_000)).toBe("1m");
  });

  it("stepDuration 复用同一口径", () => {
    expect(stepDuration({ id: "s", kind: "tool", label: "跑测试", status: "ok", startedAt: 0, endedAt: 119_900 })).toBe("2m");
    expect(stepDuration({ id: "s", kind: "tool", label: "跑测试", status: "ok", startedAt: 0, endedAt: 59_950 })).toBe("1m");
  });
});
