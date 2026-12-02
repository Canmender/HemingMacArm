import { useSyncExternalStore } from "react";
import { Button } from "./ui/Button.js";
import { ComposerBanner } from "./chat/ComposerBanner.js";
import type { SubagentRun } from "../lib/agentRuntime/subagentRuns.js";
import {
  listSubagentJobs,
  subscribeSubagentJobs,
} from "../lib/agentRuntime/subagentJobs.js";

/** 任务描述压成一行：面板只有一条，长的任务书会把「第几轮 / 在调什么」挤掉。 */
function shortTask(task: string, max = 48): string {
  const flat = task.replace(/\s+/g, " ").trim();
  // d.412 回归：按码点截断，避免把 emoji 代理对劈成落单代理。
  const points = [...flat];
  return points.length > max ? `${points.slice(0, max).join("")}…` : flat;
}

function statusLine(run: SubagentRun): string {
  if (run.tool) return `第 ${run.round} 轮 · 正在 ${run.tool}`;
  if (run.round > 0) return `第 ${run.round} 轮 · 思考中`;
  return "刚派出";
}

/**
 * 并行子代理面板（d.200）。
 *
 * 只在「有子代理在跑」时出现——它是一条状态条，不是常驻导航。
 * 每行给的是**事实**：第几轮、正在调哪个只读工具；不给百分比（子代理轮数不定，
 * 百分比只能是编的）。
 *
 * 为什么要「停止」：两个子代理各吃 4 轮，用户可能已经知道答案了，只想停掉它们
 * 把主对话要回来。停止只中断子代理（`withSubagentTool` 的 `createSignal`），
 * 主对话那一轮照常继续。
 *
 * UPG-CHAT-DESIGN-017 / BUTTON-013：壳改走 `ComposerBanner`（info：正在进行时的事实，
 * 不催人动手）；「停止」保持 ghost——它是中断，不该做成朱砂主按钮诱导点击。
 */
export function SubagentRuns({
  runs,
  onStop,
  writable = false,
}: {
  runs: SubagentRun[];
  onStop: () => void;
  /** 用户是否已授权子代理写盘（d.202）——标题要如实写「只读」还是「可写」。 */
  writable?: boolean;
}) {
  const running = runs.filter((run) => run.status === "running");
  // 后台子代理有全局并发上限（d.349）：排队的也得让用户看见，否则「派了 8 个」时
  // 面板只显示 5 个，用户会以为丢了 3 个。
  const jobs = useSyncExternalStore(subscribeSubagentJobs, listSubagentJobs);
  const queued = jobs.filter((job) => job.status === "queued").length;
  if (running.length === 0 && queued === 0) return null;
  return (
    <ComposerBanner
      tone="info"
      testId="subagent-runs"
      ariaLabel={writable ? "可写子代理进度" : "只读子代理进度"}
      actions={
        <Button variant="ghost" size="sm" onClick={onStop}>
          停止
        </Button>
      }
    >
      <span className="shrink-0 font-medium">
        {writable ? "子代理（可写）" : "只读子代理"} · {running.length} 个在跑
        {queued > 0 ? ` · ${queued} 个排队` : ""}
      </span>
      <ul className="min-w-0 flex-1 basis-64 space-y-0.5">
        {running.map((run) => (
          <li key={run.id} className="truncate text-muted" title={run.task}>
            {run.role ? <span className="text-body">「{run.role}」</span> : null}
            {shortTask(run.task)} · {statusLine(run)}
          </li>
        ))}
      </ul>
    </ComposerBanner>
  );
}
