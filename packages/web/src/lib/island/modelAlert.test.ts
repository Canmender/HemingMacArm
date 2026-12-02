import { describe, expect, it } from "vitest";
import { classifyModelAlertReason } from "./modelAlert.js";

describe("模型侧中断分类（岛 P1）", () => {
  it("把 429/限流翻译成 rate_limit", () => {
    expect(classifyModelAlertReason("请求太频繁（HTTP 429）")).toBe("rate_limit");
    expect(classifyModelAlertReason("upstream rate limit exceeded")).toBe("rate_limit");
  });

  it("把额度/余额翻译成 quota_exhausted", () => {
    expect(classifyModelAlertReason("本月额度已用尽，请充值")).toBe("quota_exhausted");
    expect(classifyModelAlertReason("insufficient quota for this model")).toBe("quota_exhausted");
  });

  it("把路由失败翻译成 route_failed", () => {
    expect(classifyModelAlertReason("路由组内全部失败")).toBe("route_failed");
    expect(classifyModelAlertReason("no available provider for this model")).toBe("route_failed");
  });

  it("普通失败 / 空文本不上岛（岛只报「现在能不能继续」）", () => {
    expect(classifyModelAlertReason("工具执行失败：file_grep 参数不合法")).toBeNull();
    expect(classifyModelAlertReason("")).toBeNull();
    expect(classifyModelAlertReason(null)).toBeNull();
    expect(classifyModelAlertReason(undefined)).toBeNull();
  });
});
