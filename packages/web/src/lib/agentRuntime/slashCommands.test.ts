import { describe, expect, it } from "vitest";
import {
  GOAL_COMMAND,
  INIT_COMMAND,
  PLAN_COMMAND,
  REWIND_COMMAND,
  SLASH_COMMANDS,
  matchSlashCommands,
  slashQuery,
} from "./slashCommands.js";

describe("输入框命令面板（d.184 / 03-§3.5 瘦身）", () => {
  it("内置命令只剩 /plan、/goal、/rewind、/init，移除的六个不再出现", () => {
    expect(SLASH_COMMANDS.map((item) => item.command)).toEqual([
      PLAN_COMMAND,
      GOAL_COMMAND,
      REWIND_COMMAND,
      INIT_COMMAND,
    ]);
    const items = matchSlashCommands("/");
    expect(items).toHaveLength(4);
    for (const removed of ["/compact", "/subagent", "/hooks", "/status", "/notify", "/help"]) {
      expect(items.map((i) => i.command)).not.toContain(removed);
      expect(matchSlashCommands(removed)).toEqual([]);
    }
  });

  it("/init 的说明要点明它会写 AGENTS.md 且不覆盖手写内容（d.219）", () => {
    const init = SLASH_COMMANDS.find((item) => item.command === INIT_COMMAND);
    expect(init).toBeDefined();
    expect(init!.hint).toContain("AGENTS.md");
    expect(init!.hint).toContain("合并");
  });

  it("按前缀过滤，且大小写不敏感", () => {
    expect(matchSlashCommands("/PL").map((i) => i.command)).toEqual([PLAN_COMMAND]);
    expect(matchSlashCommands("/rew").map((i) => i.command)).toEqual([REWIND_COMMAND]);
    expect(matchSlashCommands("/com")).toEqual([]);
    expect(matchSlashCommands("/sta")).toEqual([]);
    expect(matchSlashCommands("/zzz")).toEqual([]);
  });

  it("正常消息里的斜杠不弹面板", () => {
    // 路径、日期、分数：都不该被当成命令
    expect(matchSlashCommands("看一下 /docs 目录")).toEqual([]);
    expect(matchSlashCommands("1/2 的平均值")).toEqual([]);
    expect(matchSlashCommands("")).toEqual([]);
  });

  it("多行输入不弹面板（第二行以 / 开头也不行）", () => {
    expect(slashQuery("/plan\n第二行")).toBeNull();
    expect(matchSlashCommands("/plan\n第二行")).toEqual([]);
  });

  it("打完整命令加空格后不再弹面板（那时是在发命令本身）", () => {
    expect(slashQuery("/plan ")).toBeNull();
    expect(matchSlashCommands("/plan ")).toEqual([]);
  });

  it("每个命令都有标题与说明，面板不出现空白行", () => {
    for (const item of SLASH_COMMANDS) {
      expect(item.command.startsWith("/")).toBe(true);
      expect(item.command.trim()).toBe(item.command);
      expect(item.title.length).toBeGreaterThan(0);
      expect(item.hint.length).toBeGreaterThan(0);
    }
  });
});
