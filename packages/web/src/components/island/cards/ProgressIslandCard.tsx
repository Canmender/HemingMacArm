/**
 * Expanded 卡片的执行脉搏视图（P0）。
 *
 * 只陈述事实：第几轮、在跑什么工具、跑了多久、有几个子代理在并行。
 * 动作留给外层的 footer，卡片本身不发起任何操作。
 */
import { formatElapsed } from "../../../lib/agentRuntime/turnProgress.js";
import type { IslandTurnProgressActivity } from "../../../lib/island/types.js";

export function ProgressIslandCard({
  activity,
  now,
}: {
  activity: IslandTurnProgressActivity;
  now: number;
}) {
  const toolLabel =
    activity.phase === "tool" && activity.toolName ? activity.toolName : "等待模型下一步";

  return (
    <div className="island-card">
      <p className="island-meta">来自会话「{activity.conversationLabel}」</p>
      <dl className="island-kv">
        <div className="island-kv-row">
          <dt>轮次</dt>
          <dd className="tabular-nums">第 {activity.round} 轮</dd>
        </div>
        <div className="island-kv-row">
          <dt>当前</dt>
          <dd className="island-mono">{toolLabel}</dd>
        </div>
        <div className="island-kv-row">
          <dt>已用时</dt>
          <dd className="tabular-nums">{formatElapsed(now - activity.startedAt)}</dd>
        </div>
        {activity.subagentRunningCount > 0 ? (
          <div className="island-kv-row">
            <dt>子代理</dt>
            <dd className="tabular-nums">
              {activity.subagentRunningCount} 个在跑
              {activity.subagentQueuedCount > 0
                ? ` · ${activity.subagentQueuedCount} 个排队`
                : ""}
            </dd>
          </div>
        ) : null}
      </dl>
      <p className="island-note">离开会话也能看到这一轮的脉搏，点下方按钮可随时回去接手。</p>
    </div>
  );
}
