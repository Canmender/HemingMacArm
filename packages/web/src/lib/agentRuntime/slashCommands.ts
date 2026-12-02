/**
 * 输入框里的本地命令（d.184）：`/` 开头的「命令面板」。
 *
 * 为什么要做：codex / Claude Code 都是打 `/` 就列出可用命令，这里对齐这个动作，
 * 并且把命令面板做成**纯本地**的：`/` 命令不发网络、不落库，只改本会话的界面状态
 * 或触发一次本地动作（`/init` 例外：它换成任务描述后走正常发送路径）。
 *
 * 03-§3.5 瘦身：内置命令只保留 `/plan`、`/goal`、`/rewind`、`/init` 四条；
 * `/compact`、`/subagent`、`/hooks`、`/status`、`/notify`、`/help` 已从面板与
 * 提交分发里移除（压缩仍由自动压缩与上下文页的按钮负责）。工作区的自定义命令
 * `.heming/commands/*.md` 仍会并入面板。
 *
 * 只认「以 `/` 开头、单行」的输入：正常消息里的斜杠（路径、日期、分数）不该弹面板。
 */

export interface SlashCommand {
  /** 用户输入的完整命令（含斜杠）。 */
  command: string;
  /** 面板里的一行标题。 */
  title: string;
  /** 一行说明：它会做什么。 */
  hint: string;
}

/** 计划模式的本地命令名（与 `planMode.ts` 的开关同源，避免两处各写一个字符串）。 */
export const PLAN_COMMAND = "/plan";
/** 会话目标（d.201）：`/goal <一句话>` 设定、`/goal done` 完成、`/goal off` 清除。 */
export const GOAL_COMMAND = "/goal";
/**
 * 轮次回滚（d.290）：`/rewind` 看检查点、`/rewind N` 退回最近 N 轮改过的文件。
 *
 * 只还原文件，对话历史不回退——截断要服务端新接口，见 `rewindCheckpoints.ts` 的模块注释。
 */
export const REWIND_COMMAND = "/rewind";
/**
 * 生成项目约定（d.219）：让模型摸清这个仓库，写一份 `AGENTS.md`。
 *
 * 与其它 `/` 命令不同，它**不是本地命令**：约定文件必须由模型真去读代码才写得准，
 * 所以它只是把一句人话换成一段明确的任务描述，然后走正常的发送路径（会落库、会调工具）。
 */
export const INIT_COMMAND = "/init";

export const SLASH_COMMANDS: readonly SlashCommand[] = [
  {
    command: PLAN_COMMAND,
    title: "计划模式：只读，先给方案",
    hint: "这一轮只保留只读工具；再发一次切回正常",
  },
  {
    command: GOAL_COMMAND,
    title: "设定这次会话的目标",
    hint: "/goal 把登录改成扫码：一句话说清终点，会跨轮写进提示词；/goal done 完成、/goal off 清除",
  },
  {
    command: REWIND_COMMAND,
    title: "把文件退回到几轮之前",
    hint: "/rewind 看有哪些检查点；/rewind 1 退回最近一轮改过的文件（只还原文件，对话历史不动）",
  },
  {
    command: INIT_COMMAND,
    title: "让它摸清这个仓库，写一份 AGENTS.md",
    hint: "会先读 README / package.json / 几个源码文件，再把仓库的规矩写进 AGENTS.md（已存在就在原文上合并，不覆盖你手写的）",
  },
];

/**
 * 当前输入是否在「命令面板」状态：以 `/` 开头、单行、且还没打完命令名。
 * 打完整命令（例如 `/plan` 后跟空格）就不再弹面板——那时用户是在发命令本身。
 */
export function slashQuery(draft: string): string | null {
  if (!draft.startsWith("/")) return null;
  if (draft.includes("\n")) return null;
  // 打完命令再敲空格（`/plan `）：用户是在发这条命令本身，不是在找命令。
  // 注意 `trim()` 会把那个尾随空格吃掉，所以要拿原串比。
  if (draft !== draft.trimEnd()) return null;
  const body = draft.slice(1);
  if (/\s/.test(body)) return null;
  return body;
}

/** 按前缀匹配命令；空查询（只打了个 `/`）返回全部。 */
export function matchSlashCommands(draft: string, all: readonly SlashCommand[] = SLASH_COMMANDS): SlashCommand[] {
  const query = slashQuery(draft);
  if (query === null) return [];
  // 已经打完整条命令：面板收起，下一次 Enter 直接执行（面板留着会挡住「执行」这个动作）。
  if (all.some((item) => item.command === `/${query}`)) return [];
  const q = query.toLowerCase();
  return all.filter((item) => item.command.slice(1).toLowerCase().startsWith(q));
}
