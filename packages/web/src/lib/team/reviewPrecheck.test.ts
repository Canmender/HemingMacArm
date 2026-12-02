import { describe, expect, it } from "vitest";
import type { TeamTask, TeamTaskComment } from "@heming/shared";
import { precheckReview } from "./reviewPrecheck.js";

const base = {
  id: "t1",
  teamId: "k1",
  planId: null,
  title: "改接口",
  detail: "",
  assigneeId: "u2",
  status: "done",
  createdBy: "u1",
  createdAt: "2026-11-24T00:00:00.000Z",
  updatedAt: "2026-11-24T00:00:00.000Z",
  dueAt: null,
  attachmentFileId: null,
} as TeamTask;

const comment = (text: string): TeamTaskComment => ({
  id: `c${text.length}`,
  teamId: "k1",
  taskId: "t1",
  authorId: "u1",
  text,
  createdAt: "2026-11-24T01:00:00.000Z",
});

describe("和鸣预审检查单（文档02 §3.5，只读）", () => {
  it("材料齐全且讨论无补充约束时给出可裁决结论", () => {
    const result = precheckReview({
      ...base,
      result: "接口已改完，见提交",
      verificationSummary: "pnpm test 全绿，改 3 个文件",
      acceptanceCriteria: "测试通过",
      constraints: "不要改 shared 接口",
    });
    expect(result.ready).toBe(true);
    expect(result.summary).toContain("可以进入人工裁决");
    expect(result.items.every((item) => item.state === "ok")).toBe(true);
  });

  it("缺 result 是不建议验收的硬伤，自证与约束只给提醒", () => {
    const result = precheckReview(base);
    expect(result.ready).toBe(false);
    expect(result.summary).toContain("不建议验收");
    expect(result.items.find((item) => item.label === "交付结论")?.state).toBe("todo");
    expect(result.items.find((item) => item.label === "交付自证")?.state).toBe("warn");
  });

  it("把讨论里的约束口吻列出来给人核对，并标记多次返工", () => {
    const result = precheckReview(
      {
        ...base,
        result: "做完了",
        verificationSummary: "跑过测试",
        acceptanceCriteria: "测试通过",
        constraints: "不许碰 shared",
        reworkCount: 3,
      },
      [comment("注意：必须保留旧接口的向后兼容。"), comment("随便聊两句")],
    );
    const hints = result.items.find((item) => item.label === "讨论里的补充约束");
    expect(hints?.state).toBe("warn");
    expect(hints?.detail).toContain("必须保留旧接口的向后兼容");
    expect(result.items.find((item) => item.label === "返工次数")?.detail).toContain("3 次");
  });
});
