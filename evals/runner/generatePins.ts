/**
 * Pin 文件生成/重冻工具（P2 / 方向六）。
 *
 * 仅在**人工确认**提示词或工具 Schema 的变更合法时使用：
 *   node --import tsx evals/runner/generatePins.ts            # 只打印期望内容
 *   node --import tsx evals/runner/generatePins.ts --write    # 写入 evals/pins/*.pin
 *
 * 评测运行（`--check-pins`）绝不自动改写 pin 文件——那等于把漂移锁变成摆设。
 */
import { writeFile } from "node:fs/promises";
import path from "node:path";
import "./testShims.js";
import { currentPromptSnapshot, PIN_FILES } from "./pinCheck.js";
import { fingerprintSnapshot, hashSnapshotText, stableStringify } from "../../packages/web/src/lib/agentRuntime/snapshotPin.js";

const ROOT = process.cwd(); // 从仓库根运行（命令见文件头）
const PINS_DIR = path.join(ROOT, "evals", "pins");

async function main(): Promise<void> {
  const snapshot = currentPromptSnapshot();
  const system = fingerprintSnapshot({ systemPrompt: snapshot.systemPrompt });
  const tools = {
    version: 1 as const,
    systemHash: system.systemHash,
    toolsHash: hashSnapshotText(stableStringify(JSON.parse(snapshot.toolsJson ?? "null"))),
    savedAt: new Date().toISOString(),
  };
  const payloads: [string, unknown][] = [
    [PIN_FILES.system, system],
    [PIN_FILES.tools, tools],
  ];
  for (const [name, payload] of payloads) {
    const text = `${JSON.stringify(payload, null, 2)}\n`;
    const full = path.join(PINS_DIR, name);
    if (process.argv.includes("--write")) {
      await writeFile(full, text, "utf8");
      console.log(`已写入 ${path.relative(ROOT, full)}`);
    } else {
      console.log(`--- ${name} ---\n${text}`);
    }
  }
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
