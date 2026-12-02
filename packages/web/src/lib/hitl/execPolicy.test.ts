import { describe, expect, it } from "vitest";
import { assessExecPolicy, commandOfArgs } from "./execPolicy.js";

describe("P0-C 复合命令 ExecPolicy", () => {
  it.each([
    ["echo ok", "allow"],
    ["git status && git diff", "allow"],
    ["echo ok && rm -rf /", "deny"],
    ["echo ok; rm -rf /", "deny"],
    ["echo ok || rm -rf /", "deny"],
    ["echo ok | rm -rf /", "deny"],
    ["echo ok && git reset --hard", "deny"],
    [".heming/permissions.json 改一下", "deny"],
    ["echo $(rm -rf /)", "deny"],
    ["echo `rm -rf /`", "deny"],
    ["echo ok && bash -c 'whoami'", "ask"],
    ["cmd /c dir", "ask"],
    ["powershell -EncodedCommand ZQBjAGgAbw==", "ask"],
    ["node -e 'console.log(1)'", "ask"],
    ["", "ask"],
  ])("%s → %s", (command, verdict) => {
    expect(assessExecPolicy(command).verdict).toBe(verdict);
  });

  it("拆出原子段、去重理由", () => {
    const result = assessExecPolicy("echo ok && rm -rf / && rm -rf /tmp");
    expect(result.segments).toEqual(["echo ok", "rm -rf /", "rm -rf /tmp"]);
    expect(result.verdict).toBe("deny");
    expect(result.reasons).toEqual(["包含破坏性命令或改动安全配置"]);
  });

  it("命令参数解析失败按 ask 处理", () => {
    expect(commandOfArgs('{"command":"echo ok"}')).toBe("echo ok");
    expect(commandOfArgs("not json")).toBe("");
    expect(assessExecPolicy(commandOfArgs("not json")).verdict).toBe("ask");
  });
});
