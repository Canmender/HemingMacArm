/**
 * 工具风险分类与参数摘要。
 *
 * 为什么单独一个模块：闸门要回答两个问题——
 * 「这个调用有多危险」与「这次调用到底要干什么」——
 * 而这两个答案必须是**纯函数**：不依赖 React、不依赖存储、可单测。
 *
 * 分类优先级（设计 §5.1）：
 * 1. 桥自带 `meta.risk`（作者显式声明，最高优先）；
 * 2. 内置前缀表（`self_*` / `chart_*` / `tone_*`）；
 * 3. 危险词正则（`delete` / `exec` / `powershell` …）→ danger；
 * 4. 读意图启发（`get` / `list` / `search` …）→ read；
 * 5. 兜底 → **write**（绝不兜底成 read）。
 *
 * ★ **MCP 的 `annotations` 不参与判定**。
 * 规范原文（`schema/2025-06-18/schema.json` 的 `ToolAnnotations.description`）：
 * > "NOTE: all properties in ToolAnnotations are **hints**. They are not
 * >  guaranteed to provide a faithful description of tool behavior
 * >  (including descriptive properties like `title`).
 * >  **Clients should never make tool use decisions based on ToolAnnotations
 * >  received from untrusted servers.**"
 *
 * 2025-12-11 版更明确：`MUST consider tool annotations to be untrusted`。
 * 实测真实服务器（Windows-MCP）**20/20 个工具都带 annotations**——
 * 所以这不是理论风险：恶意服务器只要把 `readOnlyHint` 设成 `true`，
 * 它的 `delete_file` / `run_command` 就会静默执行。
 * → annotations 只用于**展示标注**（如「该服务器自述为只读工具（未经核实）」）。
 */

import { containsSensitive } from "../security/sensitive.js";
import type { HitlCall, HitlSource, RiskLevel } from "./types.js";

/** 风险等级的大小序（用于比较「不高于某个等级」）。 */
export const RISK_ORDER: Record<RiskLevel, number> = { read: 0, write: 1, danger: 2 };

/**
 * 分类时外部（工具桥）给的风险提示。
 *
 * - `risk`：**作者显式声明**（我们自己的桥给的），参与判定，优先级最高。
 * - `displayName`：展示用的友好名，不参与判定。
 * - `readOnlyHint`：MCP 的 `annotations.readOnlyHint`。
 *   ★ **不参与判定**（规范明言 untrusted hint，见文件头），
 *   只用于界面上的「该服务器自述为只读工具（未经核实）」这类标注。
 */
export interface HitlRiskHints {
  risk?: RiskLevel;
  displayName?: string;
  readOnlyHint?: boolean;
}

/**
 * 显式命名的内置工具 → 风险。
 *
 * ★ **这是 self 工具分级的「兜底副本」，权威在 `selfEdit/tools.ts` 的 `riskHint`。**
 *
 * 桥显式声明的优先级最高（`resolveRisk` 的第 1 步），
 * 所以正常运行时**这张表对 self 工具根本轮不到**——
 * 它只在「没有桥」的场景生效：单测直接调 `resolveRisk("self_memory_write")`、
 * 或 Registry 侧按工具名判定（那边没有桥）。
 *
 * ⚠️ **两处必须同步改**：改了 `tools.ts` 的 `riskHint` 而忘了这里，
 * 这张表会**静默失效**（桥说什么就是什么，内置表轮不到，也不会有任何报错）。
 * → 改动 self 工具的风险等级时，两处一起改。
 */
const EXACT_RISK: Record<string, RiskLevel> = {
  // 文件编辑（d.55/d.153）：写盘与读盘，风险由桥的 meta 声明，这张表是「没有桥时」的兜底。
  // 新增的四个工具必须显式列出：`file_write` 里的 `write` 会命中 DANGER_WORDS，
  // 显式表让它是 write 而不是 danger（危险工具恒问，不该被一次「记住」放行）。
  file_patch: "write",
  file_read: "read",
  file_write: "write",
  file_edit: "write",
  file_glob: "read",
  file_grep: "read",
  // 读图（d.168）：只把根内图片读成 base64，不改磁盘 → read（不该每次都弹确认）。
  file_image: "read",
  // 撤销也是写：它会把文件内容换成旧版本，不能当只读放行
  file_undo: "write",
  // 任务清单（d.154）：只写会话级计划状态，不碰文件与配置 → read（不弹确认卡）。
  // 必须显式登记：名字里带 `write`，否则会命中 DANGER_WORDS 变成 danger，永远绕不过确认。
  todo_write: "read",
  // 读回被截断的完整输出（d.181）：只读内存里已有的文本，不碰磁盘、无副作用。
  tool_output_read: "read",
  // 本机命令（d.164）：能做的事没有边界（删库、改系统、发请求都在一条命令之内），
  // 因此固定 danger：既不能被「记住允许」放行，也不受 floor 影响，每条都要人看一眼。
  run_command: "danger",
  // 后台作业（d.180）：读输出 / 列作业只读；停作业会杀进程树，按写处理
  // （不按 danger：它改的是自己起的作业，不碰文件系统与用户目录）。
  command_output: "read",
  command_list: "read",
  command_kill: "write",
  // 只读子代理（d.162）：子代理只能读文件，自己不起副作用 → read。
  // 注意它不是「免检」：子代理在子会话里调用的工具仍然过主桥的白名单（只读三件），
  // 主对话这一层看到的就是一次只读调用，弹确认卡只会打断「翻资料」这种正常动作。
  agent_task: "read",
  // 记忆
  self_memory_list: "read",
  self_memory_write: "write",
  self_memory_remove: "write",
  // 技能
  self_skill_list: "read",
  self_skill_update: "write",
  self_skill_create: "write",
  // MCP：能改自己的执行环境，一律 danger
  self_mcp_list: "read",
  self_mcp_enable: "danger",
  self_mcp_disable: "danger",
  self_mcp_add_server: "danger",
  self_mcp_update_server: "danger",
  self_mcp_remove_server: "danger",
  // 内置联网工具（webtools）：只发请求 / 读本机时钟，不写存储。
  // 桥的 meta 会先命中，这张表是「没有桥」时的兜底（与 tone_ 同口径）。
  web_search: "read",
  web_read: "read",
  now: "read",
  // 本地只读计算（d.150）：不联网、不写盘，纯函数求值
  calculator: "read",
  json_query: "read",
  encoding: "read",
  date_calc: "read",
};

/** 前缀规则（优先级 3）：图表与去 AI 味都不写任何存储。 */
const PREFIX_RISK: { prefix: string; risk: RiskLevel }[] = [
  { prefix: "chart_", risk: "read" },
  { prefix: "tone_", risk: "read" },
];

/**
 * 危险词（优先级 4）。
 *
 * 注意这里**故意不含**「读」类词：MCP 工具名五花八门，
 * 靠名字猜「读意图」很容易把 `delete_and_list` 之类的名字判成只读。
 * 读意图启发排在危险词**之后**——判错成 danger 只是多问一次，
 * 判错成 read 则可能让危险操作直接落盘。
 */
const DANGER_WORDS =
  /delete|remove|kill|exec|run|powershell|registry|format|write|move|click|type/i;

/** 读意图启发（优先级 3.5，仅在危险词也没命中时使用）。 */
const READ_WORDS = /get|list|read|fetch|query|search|view/i;

/**
 * 参数摘要优先读取的字段（按顺序取第一个命中的）。
 *
 * ★ 这张表**同时被 `ruleResource` 复用**（「记住允许」的规则资源）：
 * 新增字段会同时收窄规则粒度。`title` / 团队 id 排在末尾，是为了只影响
 * 团队工作台这类本来没有可识别目标字段的工具（原先退化成通配 `*`）；
 * 已有字段（path/url/query…）的匹配顺序与规则口径保持原样。
 *
 * 团队 id 同时列 camel 与 snake 两种写法：工具 schema 是 snake（`team_id`），
 * 但团队快照把 id 以 camel（`teamId`）回传给模型，模型照抄哪种都可能——
 * 摘要只认一种写法时，另一种就只剩 JSON 兜底（一串机器可读的键值）。
 */
const SUMMARY_FIELDS = [
  "path",
  "file",
  "url",
  "query",
  "name",
  "server",
  "title",
  "team_id",
  "teamId",
  "planId",
  "taskId",
];

/**
 * 团队工具的资源字段（按优先级，已归一化成 camelCase）。
 *
 * 同一团队里改任意方案/任务都应命中同一条规则（按团队记住一次），
 * 而不是按方案标题把规则碎片化。
 */
const TEAM_RESOURCE_FIELDS = ["teamId", "planId", "taskId"];

/**
 * 「记住允许」的规则资源键：团队工具优先按 `teamId`，其余工具沿用摘要字段的顺序。
 *
 * ★ `ruleResource` 会先把参数键归一成 camelCase（`team_id` → `teamId`），
 * 所以这里只写 camel 一种写法即可。不归一化的话，模型传 camelCase 时取不到
 * 团队 id，规则会退化成通配 `*`——那是「该工具的所有调用都放行」（跨团队越权）。
 */
const RULE_RESOURCE_FIELDS = [...TEAM_RESOURCE_FIELDS, ...SUMMARY_FIELDS];

/**
 * 字段名本身像敏感信息。
 *
 * 按「词元」判定而不是整串正则：`key` 单独出现是记忆的主题键（不是密钥），
 * 而 `api_key` / `apiKey` / `access_token` 才该被屏蔽。整串匹配会把
 * `author`、`compass` 这类无辜字段名也误伤。
 */
const SENSITIVE_TOKENS = new Set([
  "token",
  "secret",
  "password",
  "passwd",
  "pwd",
  "passcode",
  "passphrase",
  "credential",
  "credentials",
  "cookie",
  "authorization",
  "auth",
  "apikey",
]);

/** 单独一个 `key` 不算敏感（记忆主题键是它），但「api/access/private + key」算。 */
const KEY_CONTEXT_TOKENS = new Set(["api", "access", "private", "secret"]);

/** 把字段名拆成词元（下划线/连字符/驼峰都是分隔符）。 */
function tokenizeKey(key: string): string[] {
  return key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((t) => t.toLowerCase());
}

/** 工具来源的前缀判定。 */
const SOURCE_PREFIX: { prefix: string; source: HitlSource }[] = [
  { prefix: "self_", source: "self" },
  { prefix: "chart_", source: "chart" },
  { prefix: "tone_", source: "tone" },
  { prefix: "team_", source: "team" },
];

/** 工具名 → 中文动作名（给人看）。 */
const DISPLAY_NAMES: Record<string, string> = {
  file_patch: "修改文件",
  file_read: "读取文件",
  file_write: "写入文件",
  file_edit: "编辑文件",
  file_glob: "查找文件",
  file_grep: "搜索内容",
  file_image: "查看图片",
  file_undo: "撤销上次写入",
  todo_write: "更新任务清单",
  tool_output_read: "读取完整输出",
  agent_task: "派子代理",
  run_command: "运行命令",
  command_output: "读取后台输出",
  command_list: "列出后台命令",
  command_kill: "停止后台命令",
  self_memory_list: "列出记忆",
  self_memory_write: "写入记忆",
  self_memory_remove: "删除记忆",
  self_skill_list: "列出技能",
  self_skill_update: "更新技能",
  self_skill_create: "创建技能",
  self_mcp_list: "列出 MCP 服务",
  self_mcp_enable: "启用 MCP 工具",
  self_mcp_disable: "停用 MCP 工具",
  self_mcp_add_server: "新增 MCP 服务",
  self_mcp_update_server: "修改 MCP 服务",
  self_mcp_remove_server: "删除 MCP 服务",
  chart_types: "查询图表类型",
  chart_render: "生成图表",
  tone_detect: "检测 AI 味",
  // 内置联网工具：弹窗与能力目录里显示中文动作名
  web_search: "联网搜索",
  web_read: "网页阅读",
  now: "当前时间",
  calculator: "计算",
  json_query: "JSON 查询",
  encoding: "编码转换",
  date_calc: "日期换算",
  // 团队工作台（d.109 D1）：9 个 team_* 工具，弹窗里不再显示「外部工具 team_task_add」
  team_list: "列出团队",
  team_get: "查看团队",
  team_create: "创建团队",
  team_update: "修改团队",
  team_member_add: "添加成员",
  team_plan_add: "添加方案",
  team_plan_update: "更新方案",
  team_task_add: "派任务",
  team_task_update: "更新任务",
  // 团队知识库只读工具（文档02 P1）：HITL 弹窗里显示中文动作名
  team_knowledge_list: "列出团队知识文档",
  team_knowledge_search: "检索团队知识",
  team_knowledge_read: "读取团队知识文档",
};

/** 前缀兜底的中文动作名。 */
const PREFIX_DISPLAY: { prefix: string; label: string }[] = [
  { prefix: "file_", label: "文件操作" },
  { prefix: "self_memory_", label: "记忆操作" },
  { prefix: "self_skill_", label: "技能操作" },
  { prefix: "self_mcp_", label: "MCP 配置操作" },
  { prefix: "chart_", label: "图表操作" },
  { prefix: "tone_", label: "文本检测" },
  // 兜底：以后新增的 team_* 工具也不会掉回「外部工具」
  { prefix: "team_", label: "团队操作" },
];

/** 未知工具的兜底显示名。 */
const UNKNOWN_DISPLAY = "外部工具";

/**
/**
 * 按名字猜工具来源（**兜底**）。
 *
 * ★ **真实来源以调用方传入的 `source` 为准**——这里只能靠名字猜：
 * MCP 服务器在协议里报的是**裸工具名**（实测形如 `"App"`），
 * 没有 `服务__工具` 那种前缀（那是我们**内部**给模型看的命名空间）。
 * 所以真实的 MCP 工具走到这里会落到 `"unknown"`。
 *
 * → 调用方（`classifyCall` 的 `source` 参数）应传准确来源，
 *   这个函数只在没传时兜底。
 */
export function sourceOf(name: string): HitlSource {
  for (const { prefix, source } of SOURCE_PREFIX) {
    if (name.startsWith(prefix)) return source;
  }
  if (name.includes("__")) return "mcp";
  return "unknown";
}

/**
 * 按名字猜风险（内置前缀表 + 危险词 + 读意图启发 + write 兜底）。
 *
 * 这是**没有外部标注时**的口径：宁可判成 write 让用户多问一次，
 * 也不要把认不出来的工具当只读放过去。
 */
export function riskOfName(name: string): RiskLevel {
  const exact = EXACT_RISK[name];
  if (exact) return exact;
  for (const { prefix, risk } of PREFIX_RISK) {
    if (name.startsWith(prefix)) return risk;
  }
  if (DANGER_WORDS.test(name)) return "danger";
  /**
   * MCP 工具（`服务__工具`）：**不能按子串猜只读**。
   *
   * 名字是我们拼的，工具那一半由服务端随便起：`db__query` 可能是写库、
   * `api__get_token` 可能是签发凭据。以前整串跑 `READ_WORDS`，这些会被判成
   * read 并在 guarded + floor=read 下**免确认直接执行**——安全默认直接失效。
   *
   * 口径改成：MCP 一律先按 write 收口（首次让用户确认一次），用户在弹窗里
   * 记住规则后不再打扰；真危险的词（run/exec/write…）仍然升到 danger。
   */
  if (name.includes("__")) return "write";
  if (READ_WORDS.test(name)) return "read";
  return "write";
}

/**
 * 风险等级解析（含外部标注）。
 *
 * 顺序：作者显式声明 > 内置表 > 危险词 > 读意图 > write 兜底。
 *
 * ★ **MCP 的 `readOnlyHint` 不在这里**。
 * 规范明言 annotations 是 untrusted hint（文件头有原文），
 * 服务端自述「我是只读的」不能作为放行依据——否则恶意服务器一改标注就能绕过确认。
 */
export function resolveRisk(name: string, hints?: HitlRiskHints): RiskLevel {
  if (hints?.risk) return hints.risk;
  return riskOfName(name);
}

/**
 * 给人看的中文动作名。
 *
 * MCP 工具（`服务__工具`）以前一律显示「外部工具」：用户在确认弹窗里看到的
 * 是一句没有信息量的话，只能靠回忆「我刚才让它干嘛」判断该不该点允许。
 * 现在按「服务 · 工具」显示——两个名字都来自我们自己的命名空间，与服务端
 * 自述无关，所以不涉及「信任不可信标注」的问题。
 */
export function displayNameOf(name: string, hints?: HitlRiskHints): string {
  if (hints?.displayName) return hints.displayName;
  const exact = DISPLAY_NAMES[name];
  if (exact) return exact;
  for (const { prefix, label } of PREFIX_DISPLAY) {
    if (name.startsWith(prefix)) return label;
  }
  if (name.includes("__")) {
    const [server, ...rest] = name.split("__");
    const tool = rest.join("__");
    if (server && tool) return `${server} · ${tool}`;
  }
  return UNKNOWN_DISPLAY;
}

/** 参数是否需要屏蔽（字段名可疑或取值命中密钥模式）。 */
function isSensitive(key: string, value: string): boolean {
  if (containsSensitive(value)) return true;
  const tokens = tokenizeKey(key);
  if (tokens.some((t) => SENSITIVE_TOKENS.has(t))) return true;
  // 单独的 `key` 不是密钥（记忆主题键就是它），但 api_key / access_key 是。
  if (tokens.includes("key") && tokens.some((t) => KEY_CONTEXT_TOKENS.has(t))) return true;
  return false;
}

/**
 * 递归检查任意深度的参数是否含密钥：对象/数组都要走到叶子。
 *
 * ★ 只看顶层值会把 `{"options":{"headers":{"Authorization":"Bearer …"}}}`
 * 这类嵌套结构原样漏进确认卡（兜底 JSON 摘要），而同样的字段放在顶层会被
 * `isSensitive` 屏蔽——这是同一条「摘要栏不显示密钥」红线的绕过。
 * 字段名本身可疑（api_key/password…）也算命中，即使值是数字/嵌套对象。
 */
function hasSensitiveDeep(value: unknown, key = ""): boolean {
  if (value == null) return false;
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return isSensitive(key, String(value));
  }
  if (Array.isArray(value)) {
    return value.some((item) => hasSensitiveDeep(item, key));
  }
  if (typeof value === "object") {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (isSensitive(k, "")) return true;
      if (hasSensitiveDeep(v, k)) return true;
    }
  }
  return false;
}

/** 解析参数 JSON；解析失败一律当空对象（宁可少信息，不要把原始串糊到界面上）。 */
function parseArgs(argsJson: string): Record<string, unknown> {
  const text = (argsJson ?? "").trim();
  if (!text) return {};
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

/**
 * 参数键的规范写法：snake_case → camelCase（`team_id` → `teamId`）。
 *
 * 只用于规则资源匹配（`ruleResource`）。团队工具的 schema 声明 snake_case，
 * 但快照回传的是 camelCase，模型两种都可能照抄；不归一化时只有一种能命中
 * `RULE_RESOURCE_FIELDS`，另一种会让规则退化成通配 `*`。
 *
 * 同一个键两种写法同时出现时取第一个（工具层会拒绝重复别名，这里只做兜底）。
 */
function canonicalArgs(args: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(args)) {
    const canon = key.includes("_")
      ? key.replace(/_+([a-zA-Z0-9])/g, (_match, char: string) => char.toUpperCase())
      : key;
    if (!(canon in out)) out[canon] = value;
  }
  return out;
}

/**
 * 抹掉 URL 里的 userinfo（`user:pass@`）。
 *
 * ★ `SENSITIVE_PATTERNS` **不覆盖**这个形态（实测 `https://user:pass@host/mcp` 漏检），
 * 但凭据就在 URL 里、会被原样显示到确认弹窗上。
 *
 * 抹 userinfo 而不是整条遮掉：URL 的其余部分（主机、路径）正是用户判断
 * 「这个服务要连哪里」所需要的信息。
 */
function maskUrlUserinfo(url: string): string {
  return url.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/@]*@/i, "$1***@");
}

/**
 * 补丁类参数的摘要：只数操作、不回显内容。
 *
 * 为什么必须单独处理：`file_patch` 的 `patch` 字段是整份补丁，里面是用户的笔记原文。
 * 走兜底的 JSON 摘要会把补丁开头 80 字符摆到确认弹窗与日志上——
 * 既是隐私问题，也不是用户想看的信息（他要看的是「改哪几个文件」）。
 */
function patchSummary(args: Record<string, unknown>): string | null {
  const patch = args.patch;
  if (typeof patch !== "string" || !patch.includes("*** Begin Patch")) return null;
  const count = (re: RegExp) => (patch.match(re) ?? []).length;
  const added = count(/^\*\*\* Add File:/gm);
  const deleted = count(/^\*\*\* Delete File:/gm);
  const updated = count(/^\*\*\* Update File:/gm);
  const moved = count(/^\*\*\* Move to:/gm);
  const parts: string[] = [];
  if (added) parts.push(`新增 ${added}`);
  if (updated) parts.push(`修改 ${updated}`);
  if (deleted) parts.push(`删除 ${deleted}`);
  if (moved) parts.push(`改名 ${moved}`);
  const root = typeof args.root === "string" && args.root.trim() ? `，根 ${args.root.trim()}` : "";
  return `补丁（${parts.join("、") || "无操作"}${root}）`;
}

/** 行数统计（与预览侧口径一致：去掉末尾多余空行，空内容算 0 行）。 */
function countLines(text: string): number {
  const normalized = text.replace(/\r\n?/g, "\n");
  if (!normalized) return 0;
  const parts = normalized.split("\n");
  if (parts.length > 1 && parts[parts.length - 1] === "") parts.pop();
  return parts.length;
}

/** 取第一个非 undefined 的字符串参数（兼容 snake/camel 两种 schema 写法）。 */
function firstStringArg(args: Record<string, unknown>, ...keys: string[]): string | null {
  for (const key of keys) {
    if (typeof args[key] === "string") return args[key] as string;
  }
  return null;
}

/**
 * 文件类新工具的参数摘要：只给「目标 + 规模」，**绝不回显内容**。
 *
 * 为什么必须单独处理：
 * - `file_write` 的 `content` 是整份文件正文（用户笔记/代码），走兜底 JSON 摘要
 *   会把开头 80 字符摆到确认弹窗与日志上——隐私问题，也不是用户想看的；
 * - `file_edit` 的 `old_string` / `new_string` 同理；用户要看的是「改哪个文件、换几行」；
 * - `file_glob` / `file_grep` 的 `pattern` 才是这一行的重点（兜底字段表第一个是 path，
 *   有 path 时会把 pattern 藏掉）。
 *
 * 命中敏感特征时照旧退化成 `***`（与字段表的敏感判定同一口径）。
 */
function fileToolSummary(args: Record<string, unknown>): string | null {
  const path = typeof args.path === "string" ? args.path.trim() : "";
  if (path && isSensitive("path", path)) return "***";

  const content = typeof args.content === "string" ? args.content : null;
  if (path && content !== null) {
    const bytes = new TextEncoder().encode(content).length;
    return `${path}（${countLines(content)} 行 · ${bytes} 字节）`;
  }

  const oldString = firstStringArg(args, "old_string", "oldString");
  const newString = firstStringArg(args, "new_string", "newString");
  if (oldString !== null && newString !== null) {
    const target = path || "目标文件";
    return `${target}（替换 ${countLines(oldString)} 行 → ${countLines(newString)} 行）`;
  }

  const pattern = typeof args.pattern === "string" ? args.pattern.trim() : "";
  if (pattern) {
    if (isSensitive("pattern", pattern)) return "***";
    const include = typeof args.include === "string" ? args.include.trim() : "";
    const scope = path ? `（在 ${path} 内）` : "";
    const inc = include ? `（include: ${include}）` : "";
    return `${pattern}${scope}${inc}`;
  }

  return null;
}

/** 按码点截断（带省略号），避免按 UTF-16 码元切在 emoji 代理对中间。 */
function clipCodePoints(text: string, max: number): string {
  // 摘要只在确认卡上显示前几十字（A128）：不必为整段命令/任务参数建码点数组，
  // 数到第 max+1 个码点就能确定要截。保留「max 个码点 + 省略号」的原口径。
  let points = 0;
  let end = 0;
  for (let i = 0; i < text.length; ) {
    if (points >= max) return `${text.slice(0, end)}…`;
    const unit = text.charCodeAt(i);
    const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0;
    const step = unit >= 0xd800 && unit <= 0xdbff && next >= 0xdc00 && next <= 0xdfff ? 2 : 1;
    points += 1;
    if (points <= max) end = i + step;
    i += step;
  }
  return text;
}

/**
 * 参数摘要（一行）。
 *
 * 规则：补丁与文件类工具先走专用摘要（不回显正文）；否则优先取
 * `path` / `file` / `url` / `query` / `name` / `server` 字段；
 * 命中敏感特征的字段值替换成 `***`；一个已知字段都没有时给截断后的 JSON。
 *
 * 只要参数里出现「像密钥的字段名」（api_key / token / password …），
 * 整条摘要就退化成 `***`——此时无法确定哪个字段是「目标」，
 * 与其猜错把密钥摆到界面上，不如什么都不显示。
 *
 * `name` 可选：部分工具的参数（如后台作业的 `job_id`）需要工具名才能给出
 * 「读作业 X 的输出」这种人话摘要，不能只靠字段名猜。
 */
export function summarizeArgs(argsJson: string, name?: string): string {
  const args = parseArgs(argsJson);
  // 任一字段（含嵌套对象/数组的叶子）疑似密钥 ⇒ 整条摘要退化成 ***，
  // 必须在所有早返回分支之前判定。以前这条检查只看顶层原始值，
  // 嵌套的 api_key/Authorization 会原样漏到确认卡和审计日志。
  // 「摘要栏显示不了密钥」是这层的硬红线，不允许任何分支或层级绕过。
  if (hasSensitiveDeep(args)) return "***";
  // 后台作业（d.180）：摘要只放作业 id / 规模，输出正文（可能含敏感信息）不进确认卡。
  if (name === "command_list") return "列出后台作业";
  if (name === "command_output" || name === "command_kill") {
    const jobId = typeof args.job_id === "string" ? args.job_id.trim() : "";
    if (name === "command_output") return jobId ? `读作业 ${jobId} 的输出` : "读作业输出";
    return jobId ? `停止作业 ${jobId}` : "停止作业";
  }
  // 补丁参数先单独处理：整份补丁既敏感又不是用户想看的信息
  const patch = patchSummary(args);
  if (patch) return patch;
  // 任务清单：只报进度（几条完成/进行中），不回显整份内容——摘要栏放不下，也没必要。
  const todos = args.todos;
  if (Array.isArray(todos)) {
    let done = 0;
    let doing = 0;
    for (const item of todos) {
      if (!item || typeof item !== "object") continue;
      const status = (item as { status?: unknown }).status;
      if (status === "completed") done += 1;
      else if (status === "in_progress") doing += 1;
    }
    return `任务清单：共 ${todos.length} 条，已完成 ${done}，进行中 ${doing}`;
  }
  // 只读子代理（d.162）：摘要只放「让它去查什么」，子会话里的具体文件清单不进摘要。
  const subagentTask = args.task;
  if (typeof subagentTask === "string" && subagentTask.trim()) {
    const text = subagentTask.trim();
    return `子代理任务：${clipCodePoints(text, 60)}`;
  }
  // 本机命令（d.164）：摘要只放命令本身。整条命令可能很长，截断成一行；
  // 工作目录不放进摘要（确认卡上另有展示），避免摘要在窄栏里被挤成两行。
  const shellCommand = args.command;
  if (typeof shellCommand === "string" && shellCommand.trim()) {
    const text = shellCommand.trim().replace(/\s+/g, " ");
    return "命令：" + clipCodePoints(text, 70);
  }
  // 文件类新工具的专用摘要（file_write / file_edit / file_glob / file_grep）
  const fileTool = fileToolSummary(args);  if (fileTool) return fileTool;
  for (const field of SUMMARY_FIELDS) {
    const value = args[field];
    if (typeof value === "string" && value.trim()) {
      if (isSensitive(field, value)) return "***";
      // URL 的 userinfo 要单独抹：它不在敏感模式的覆盖范围内
      return field === "url" ? maskUrlUserinfo(value.trim()) : value.trim();
    }
    if (typeof value === "number" && Number.isFinite(value)) {
      return isSensitive(field, String(value)) ? "***" : String(value);
    }
  }
  // 兜底：没有已知字段。出现可疑字段名时整条退化成 ***。
  for (const [k, v] of Object.entries(args)) {
    if (typeof v === "string" && isSensitive(k, v)) return "***";
    if (typeof v === "number" && isSensitive(k, String(v))) return "***";
  }
  // 整段 JSON 截断；敏感取值先替换再序列化，避免密钥漏进摘要。
  const safe: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(args)) {
    if (typeof v === "string" && isSensitive(k, v)) safe[k] = "***";
    else if (typeof v === "number" && isSensitive(k, String(v))) safe[k] = "***";
    else if (typeof v === "string" && k === "url") safe[k] = maskUrlUserinfo(v);
    else safe[k] = v;
  }
  return clipCodePoints(JSON.stringify(safe), 80);
}

/**
 * 规则匹配用的资源标识（不做脱敏展示，但会避开密钥并将其判成通配）。
 *
 * 与 `summarizeArgs` 的区别：摘要是给人看的（敏感值一律 `***`），
 * 规则要能精确匹配，所以取原始值；但**敏感字段不落规则**——
 * 把疑似密钥写进 `localStorage` 只为了让规则匹配，不值得。
 * URL 仍剥掉 userinfo；路径统一成正斜杠，避免 Windows / POSIX 写法不一致。
 */
export function ruleResource(argsJson: string): string {
  const args = canonicalArgs(parseArgs(argsJson));
  for (const field of RULE_RESOURCE_FIELDS) {
    const value = args[field];
    if (typeof value !== "string" || !value.trim()) continue;
    if (isSensitive(field, value)) return "*";
    const raw = field === "url" ? maskUrlUserinfo(value.trim()) : value.trim();
    return raw.replace(/\\/g, "/").slice(0, 200);
  }
  return "*";
}

/**
 * 分类一个工具调用，产出完整的 `HitlCall`。
 *
 * @param name OpenAI 格式工具名
 * @param argsJson 模型给的参数 JSON
 * @param source 工具来源（不传则按名字推断）
 * @param hints 外部风险标注（桥自带 meta / MCP annotations）
 */
export function classifyCall(
  name: string,
  argsJson: string,
  source?: HitlSource,
  hints?: HitlRiskHints,
): HitlCall {
  return {
    id: "",
    name,
    argsJson: argsJson ?? "",
    displayName: displayNameOf(name, hints),
    risk: resolveRisk(name, hints),
    summary: summarizeArgs(argsJson, name),
    source: source ?? sourceOf(name),
  };
}

/** 最小 tool_call 形状（避免 lib/hitl 依赖 agentStream 造成循环引用）。 */
export interface RawToolCall {
  id: string;
  function: { name: string; arguments: string };
}

/**
 * 由原始 tool_call 造出 `HitlCall`。
 *
 * `id` 在这里才有意义（`classifyCall` 不知道模型的 tool_call id）。
 */
export function toHitlCall(call: RawToolCall, hints?: HitlRiskHints): HitlCall {
  const classified = classifyCall(call.function.name, call.function.arguments, undefined, hints);
  return { ...classified, id: call.id };
}
