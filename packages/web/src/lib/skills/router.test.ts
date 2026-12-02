import { describe, expect, it } from "vitest";
import { routeSkills } from "./router.js";
import type { SkillDefinition } from "./types.js";

function skill(id: string, name: string): SkillDefinition {
  return {
    id,
    name,
    description: "",
    instructions: "够长的注入正文，测试里不真的注入模型。",
    triggers: ["review"],
    tags: [],
    enabled: true,
    builtin: false,
    version: "1.0.0",
    source: "user",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
}

describe("技能路由确定性", () => {
  it("同分技能按码元定序，注入提示词的顺序跨机器一致（A117）", () => {
    const matches = routeSkills(
      { skills: [skill("a", "a"), skill("z", "Z")] },
      { query: "review", topK: 10, charBudget: 10000 },
    );
    // 0x5A('Z') < 0x61('a')；localeCompare 按音序会反过来。
    expect(matches.map((m) => m.skill.id)).toEqual(["z", "a"]);
  });
});
