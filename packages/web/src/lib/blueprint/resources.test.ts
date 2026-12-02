import { describe, expect, it } from "vitest";
import { resourceCardWidth, resourceFileFormat, RESOURCE_MAX_WIDTH, RESOURCE_MIN_WIDTH } from "./resources.js";

function file(name: string, mime = "application/octet-stream") {
  return { name, mime };
}

describe("资料卡标准文件格式", () => {
  it("常见文件使用标准格式标识", () => {
    expect(resourceFileFormat(file("方案.pdf", "application/pdf"))).toMatchObject({ id: "pdf", short: "PDF" });
    expect(resourceFileFormat(file("说明.docx"))).toMatchObject({ id: "word", short: "DOC" });
    expect(resourceFileFormat(file("预算.xlsx"))).toMatchObject({ id: "excel", short: "XLS" });
    expect(resourceFileFormat(file("汇报.pptx"))).toMatchObject({ id: "ppt", short: "PPT" });
    expect(resourceFileFormat(file("记录.txt", "text/plain"))).toMatchObject({ id: "text", short: "TXT" });
    expect(resourceFileFormat(file("归档.zip"))).toMatchObject({ id: "archive", short: "ZIP" });
    expect(resourceFileFormat(file("资料.bin"))).toMatchObject({ id: "file", short: "FILE" });
  });

  it("资料卡宽度会保存并按最小值/最大值收口", () => {
    expect(resourceCardWidth({})).toBe(276);
    expect(resourceCardWidth({ resourceWidth: 420 })).toBe(420);
    expect(resourceCardWidth({ resourceWidth: 10 })).toBe(RESOURCE_MIN_WIDTH);
    expect(resourceCardWidth({ resourceWidth: 9999 })).toBe(RESOURCE_MAX_WIDTH);
  });
});
