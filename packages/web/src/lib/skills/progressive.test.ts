import { describe, it, expect } from "vitest";
import type { SkillDefinition } from "./types.js";
import { createSkillLoadTool, mergeLoadedSkills, SKILL_LOAD_TOOL, formatLoadedSkill } from "./progressive.js";

function skill(name: string, instructions: string, enabled = true): SkillDefinition {
  return {
    id: name.toLowerCase(),
    name,
    description: `关于 ${name}`,
    instructions,
    triggers: [],
    tags: [],
    enabled,
    builtin: false,
    version: "1.0.0",
    source: "user",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
}

const skills = [skill("PDF 解析", "第一步：pdftotext。"), skill("报表生成", "用 xlsx 导出。")];
const pool = {
  list: () => skills,
  get: (id: string) => skills.find((s) => s.id === id),
};

describe("P1 渐进式 skill_load", () => {
  it("声明工具并按名字/别名加载正文，回调只在成功后触发", async () => {
    const loaded: SkillDefinition[] = [];
    const tool = createSkillLoadTool({ pool, onLoad: (s) => loaded.push(s) });
    expect(tool.tools).toHaveLength(1);
    expect(tool.meta?.(SKILL_LOAD_TOOL)?.risk).toBe("read");
    const ok = await tool.execute({ name: SKILL_LOAD_TOOL, arguments: JSON.stringify({ name: "pdf 解析" }) });
    expect(ok.ok).toBe(true);
    expect(loaded).toHaveLength(1);
    expect(loaded[0].instructions).toContain("pdftotext");
    const bad = await tool.execute({ name: SKILL_LOAD_TOOL, arguments: JSON.stringify({ name: "不存在" }) });
    expect(bad.ok).toBe(false);
    expect(loaded).toHaveLength(1);
  });

  it("停用技能 / 坏参数都安全拒绝", async () => {
    const off = [skill("停用", "别用", false)];
    const tool = createSkillLoadTool({
      pool: { list: () => off, get: (id) => off.find((s) => s.id === id) },
      onLoad: () => {},
    });
    expect((await tool.execute({ name: SKILL_LOAD_TOOL, arguments: '{"name":"停用"}' })).ok).toBe(false);
    expect((await tool.execute({ name: SKILL_LOAD_TOOL, arguments: "oops" })).ok).toBe(false);
  });

  it("动态段里同名技能只保留最后一次，正文带标题", () => {
    const a = skill("PDF 解析", "旧正文");
    const b = skill("PDF 解析", "新正文");
    const section = mergeLoadedSkills([a, b, skill("报表生成", "导出")]);
    expect(section.match(/已加载技能：PDF 解析/g)).toHaveLength(1);
    expect(section).toContain("新正文");
    expect(section).not.toContain("旧正文");
    expect(formatLoadedSkill(b)).toContain("### 已加载技能：PDF 解析");
  });
});
