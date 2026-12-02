/**
 * CLI 依赖边界守卫（HANDOFF §5 P0-2）。
 *
 * 规则很简单：跨包相对导入只允许出现在 `hostRuntime.ts` 这一个宿主接缝里。
 * 任何业务文件重新写 `../../../packages/web/src/...` / `../../desktop/...` 都会让 CLI
 * 再次绑死 web 的目录结构与桌面主进程的文件布局，这正是本轮要收掉的债。
 *
 * 只解析 import/export 的 from 字面量，不扫描普通字符串——`sessions.test.ts` 里就有
 * `../../etc/passwd` 这类路径测试数据，误报会让守卫失去可信度。
 */
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const SRC_DIR = dirname(fileURLToPath(import.meta.url));
const ADAPTER = "hostRuntime.ts";
const GUARD = "dependencyBoundary.test.ts";

/** import X from "..." / export * from "..." / 副作用 import "..." 里的模块说明符。 */
function moduleSpecifiers(source: string): string[] {
  const found: string[] = [];
  const pattern = /(?:^|\n)\s*(?:import|export)\b[\s\S]*?\bfrom\s*["\x27]([^"\x27]+)["\x27]|\bimport\s*["\x27]([^"\x27]+)["\x27]|\brequire\(\s*["\x27]([^"\x27]+)["\x27]\s*\)/g;
  for (const match of source.matchAll(pattern)) {
    found.push(match[1] ?? match[2] ?? match[3]);
  }
  return found;
}

const sources = readdirSync(SRC_DIR)
  .filter((name) => name.endsWith(".ts"))
  .map((name) => ({ name, source: readFileSync(join(SRC_DIR, name), "utf8") }));

describe("CLI 宿主依赖边界", () => {
  it("至少有一个业务文件真正经过宿主接缝（防止守卫和接缝一起被架空）", () => {
    const adapter = sources.find((entry) => entry.name === ADAPTER);
    expect(adapter, `缺少 ${ADAPTER}`).toBeDefined();
    const specifiers = moduleSpecifiers(adapter!.source);
    expect(specifiers.some((s) => s.includes("/web/src/lib/agentStream.js"))).toBe(true);
    expect(specifiers.some((s) => s.includes("/web/src/lib/llmClient.js"))).toBe(true);
    expect(adapter!.source).toContain("../../desktop/shell-run.js");
  });

  it.each(sources.filter((entry) => entry.name !== ADAPTER && entry.name !== GUARD))(
    "$name 不直接跨包导入 web / desktop / evals",
    ({ name, source }) => {
      const forbidden = moduleSpecifiers(source).filter(
        (spec) =>
          /^\.\.\/\.\.\/\.\.\/packages\//.test(spec) ||
          /^\.\.\/\.\.\/desktop\//.test(spec) ||
          spec.includes("/evals/"),
      );
      expect(forbidden, `${name} 请改从 ./hostRuntime.js 或 @heming/agent-core 导入`).toEqual([]);
    },
  );

  it("宿主接缝里的 web / desktop 导入保持收敛（新增模块只能加在这里）", () => {
    const adapter = sources.find((entry) => entry.name === ADAPTER)!;
    const crossPackage = moduleSpecifiers(adapter.source).filter((spec) => spec.startsWith("../"));
    expect(crossPackage.length).toBeGreaterThan(0);
    expect(crossPackage.every((spec) => spec.startsWith("../../../packages/") || spec.startsWith("../../desktop/"))).toBe(true);
  });
});
