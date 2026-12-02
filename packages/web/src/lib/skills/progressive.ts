/**
 * 渐进式技能加载（P1 / 文档01 方向三）。
 *
 * 技能池默认只把「名字 + 一句话描述」放进路由段；正文要等模型显式调用
 * `skill_load` 才进上下文。正文不进 system —— 交给调用方塞进下一轮的
 * `<heming-context-update>`，保住静态前缀的 KV Cache。
 */
import type { ToolBridge } from "../agentStream.js";
import type { SkillDefinition } from "./types.js";

export const SKILL_LOAD_TOOL = "skill_load";

export interface SkillSource {
  list(): SkillDefinition[];
  get(id: string): SkillDefinition | undefined;
}

export interface SkillLoadOptions {
  pool: SkillSource;
  /** 加载成功后回调：把正文登记为下一轮动态上下文（同一会话内去重由调用方决定）。 */
  onLoad: (skill: SkillDefinition) => void;
  /** 单次注入上限（字符）；超出截断，避免一份技能吃掉整轮上下文。 */
  maxChars?: number;
}

export const SKILL_LOAD_SPEC = {
  type: "function",
  function: {
    name: SKILL_LOAD_TOOL,
    description:
      "按技能名加载一份技能的完整操作说明。只列名字时表示「可能有用」；真正要用之前先加载，按它的步骤做。",
    parameters: {
      type: "object",
      properties: { name: { type: "string", description: "技能名或技能 id（大小写不敏感）" } },
      required: ["name"],
      additionalProperties: false,
    },
  },
};

export interface LoadedSkillSection {
  name: string;
  instructions: string;
}

/** 生成一段可追加到动态段的技能正文（带标题，避免多份技能混在一起）。 */
export function formatLoadedSkill(skill: SkillDefinition): string {
  return [`### 已加载技能：${skill.name}`, "", skill.instructions.trim()].join("\n");
}

export function createSkillLoadTool(options: SkillLoadOptions): ToolBridge {
  const limit = options.maxChars ?? 8000;
  const find = (raw: string): SkillDefinition | undefined => {
    const needle = raw.trim().toLowerCase();
    if (!needle) return undefined;
    const direct = options.pool.get(raw.trim());
    if (direct) return direct;
    return options.pool.list().find((s) => s.name.toLowerCase() === needle || s.id.toLowerCase() === needle);
  };
  return {
    tools: [SKILL_LOAD_SPEC],
    async execute(call) {
      try {
        const args = JSON.parse(call.arguments || "{}") as { name?: unknown };
        if (typeof args.name !== "string" || !args.name.trim()) {
          return { ok: false, text: "skill_load 需要 name 参数。" };
        }
        const skill = find(args.name);
        if (!skill) {
          const names = options.pool.list().filter((s) => s.enabled).map((s) => s.name).slice(0, 40);
          return {
            ok: false,
            text: `没有叫「${args.name}」的技能。可用技能：${names.join("、") || "（无）"}`,
          };
        }
        if (!skill.enabled) return { ok: false, text: `技能「${skill.name}」已停用，不能加载。` };
        const full = skill.instructions.trim();
        const instructions = full.length > limit ? `${full.slice(0, limit).trimEnd()}\n…（正文超长已截断）` : full;
        options.onLoad({ ...skill, instructions });
        return { ok: true, text: `已加载技能「${skill.name}」，按它的说明继续。` };
      } catch {
        return { ok: false, text: "skill_load 参数不是合法 JSON。" };
      }
    },
    meta(name) {
      return name === SKILL_LOAD_TOOL ? { risk: "read" as const, displayName: "加载技能", core: true } : undefined;
    },
  };
}

/** 把多次加载拼成一段动态上下文；同名只保留最后一次，顺序稳定。 */
export function mergeLoadedSkills(skills: readonly SkillDefinition[]): string {
  if (!skills.length) return "";
  const byName = new Map<string, SkillDefinition>();
  for (const skill of skills) byName.set(skill.name, skill);
  return [...byName.values()].map(formatLoadedSkill).join("\n\n");
}
