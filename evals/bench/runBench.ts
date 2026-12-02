#!/usr/bin/env node
/**
 * 基准入口：node --import tsx evals/bench/runBench.ts [--quick] [--json evals/reports/bench.json]
 * --quick 缩减采样次数（冒烟用）；默认完整采样。无网络、无用户数据依赖。
 */
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { runAllBench, type BenchReport } from "./longHistoryBench.js";

function arg(argv: string[], name: string): string | undefined {
  const eq = argv.find((a) => a.startsWith(`--${name}=`));
  if (eq) return eq.slice(name.length + 3);
  const index = argv.indexOf(`--${name}`);
  if (index >= 0 && index + 1 < argv.length && !argv[index + 1].startsWith("--")) return argv[index + 1];
  return undefined;
}

export function formatReport(report: BenchReport): string {
  const line = (m: { name: string; p50Ms: number; p95Ms: number; maxRssDeltaMb: number; detail: string }) =>
    `  ${m.name}\n    p50=${m.p50Ms}ms p95=${m.p95Ms}ms ΔRSS=${m.maxRssDeltaMb}MB\n    ${m.detail}`;
  return [
    "长历史基准（合成内存数据；无网络）",
    line(report.history),
    line(report.sessions.list),
    line(report.sessions.search),
    line(report.subagents),
  ].join("\n");
}

export async function main(argv = process.argv.slice(2)): Promise<number> {
  const quick = argv.includes("--quick");
  const report = await runAllBench({ quick });
  const text = formatReport(report);
  process.stdout.write(`${text}\n`);
  const json = arg(argv, "json");
  if (json) {
    const full = path.resolve(process.cwd(), json);
    await mkdir(path.dirname(full), { recursive: true });
    await writeFile(full, `${JSON.stringify(report, null, 2)}\n`, "utf8");
    process.stdout.write(`报告：${path.relative(process.cwd(), full)}\n`);
  }
  return 0;
}

if (process.argv[1] && path.basename(process.argv[1]).startsWith("runBench")) {
  main().catch((e) => {
    console.error(e);
    process.exitCode = 1;
  });
}
