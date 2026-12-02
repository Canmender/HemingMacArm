/**
 * Expanded 浮层：岛点开后的完整卡片（§6.3）。
 *
 * 结构固定为 header / body / footer，三处口径都来自 labels.ts；
 * body 按活动类型分派到卡片（HITL 裁决 / 执行脉搏 / 团队 / 撤回 / 切模型…），
 * footer 只放「离开岛」的安全动作；真正的业务动作由卡片内的按钮经 `onAction` 派发。
 */
import type { ReactNode, RefObject } from "react";import { describeIslandActivity, islandActivityConversationId, islandKindLabel } from "../../lib/island/labels.js";
import { useIslandControls } from "../../lib/island/ctrlHooks.js";
import type {
  IslandActivity,
  IslandRemoteAction,
  IslandSnapshot,
} from "../../lib/island/types.js";
import { HitlIslandCard } from "./cards/HitlIslandCard.js";
import { ProgressIslandCard } from "./cards/ProgressIslandCard.js";
import { QuickModelCard } from "./cards/QuickModelCard.js";
import { TeamIslandCard } from "./cards/TeamIslandCard.js";
import { UndoContextCard } from "./cards/UndoContextCard.js";

function GenericBody({
  activity,
  onAction,
  onOpenSettings,
}: {
  activity: IslandActivity;
  onAction: (action: IslandRemoteAction) => void;
  onOpenSettings?: () => void;
}) {
  const controls = useIslandControls();
  switch (activity.kind) {
    case "team":
      return (
        <TeamIslandCard
          activity={activity}
          onOpenTeam={() => onAction({ type: "nav:open-team", taskId: activity.taskId })}
          onDismiss={() => onAction({ type: "island:dismiss", activityId: activity.id })}
        />
      );
    case "model-alert":
      return (
        <QuickModelCard
          activity={activity}
          agentId={activity.agentId}
          onPick={(profileId) => onAction({ type: "model:switch", profileId, agentId: activity.agentId })}
          onOpenSettings={onOpenSettings}
        />
      );
    case "turn-undo":
      return (
        <UndoContextCard
          activity={activity}
          onUndoAll={() =>
            onAction({
              type: "turn:undo-all",
              paths: activity.paths,
              conversationId: activity.conversationId,
            })
          }
          onUndoOne={(path) =>
            onAction({ type: "turn:undo-one", path, conversationId: activity.conversationId })
          }
        />
      );
    case "context-warn":
      return (
        <div className="island-card">
          <p className="island-meta tabular-nums">
            已用 {activity.used} / {activity.budget} tokens · {Math.round(activity.ratio * 100)}%
          </p>
          <p className="island-note">
            {activity.level === "full" ? "上下文已接近上限，建议立即压缩。" : "上下文超过 80%，建议压缩后再继续。"}
          </p>
          {controls.compact ? (
            <div className="island-decide">
              <button
                type="button"
                className="island-btn island-btn--primary"
                onClick={() =>
                  onAction({ type: "turn:compact", conversationId: activity.conversationId })
                }
              >
                立即压缩
              </button>
            </div>
          ) : null}
        </div>
      );
    case "job-ready":
      return (
        <div className="island-card">
          <p className="island-meta">共有 {activity.readyCount} 条子代理结论待投递。</p>
          <p className="island-note">回到会话后会把结论按顺序交给你。</p>
        </div>
      );
    case "hitl":
    case "turn-progress":
      return null;
  }
}

export function IslandExpandedView({
  snapshot,
  now,
  panelRef,
  onClose,
  onAction,
}: {
  snapshot: IslandSnapshot;
  now: number;
  panelRef: RefObject<HTMLDivElement | null>;
  onClose: () => void;
  onAction: (action: IslandRemoteAction) => void;
}) {
  const controls = useIslandControls();
  const activity = snapshot.primary;
  if (activity === null) return null;

  const text = describeIslandActivity(activity, now);
  const conversationId = islandActivityConversationId(activity);

  let body: ReactNode;
  if (activity.kind === "hitl") {
    const hitl = activity;
    body = (
      <HitlIslandCard
        activity={hitl}
        mainModalBlocking={snapshot.mainModalBlocking}
        onDecide={(verdicts) =>
          onAction({ type: "hitl:decide", requestId: hitl.requestId, verdicts })
        }
      />
    );
  } else if (activity.kind === "turn-progress") {
    body = <ProgressIslandCard activity={activity} now={now} />;
  } else {
    body = (
      <GenericBody
        activity={activity}
        onAction={onAction}
        onOpenSettings={() => {
          onAction({ type: "island:dismiss", activityId: activity.id });
        }}
      />
    );
  }

  const showAbort = activity.kind === "turn-progress" && !!controls.abort;

  return (
    <div
      ref={panelRef}
      className="island island-expanded island-enter"
      role="dialog"
      aria-modal="false"
      aria-label="和鸣灵动岛"
      data-testid="island-expanded"
    >
      <header className="island-head">
        <span className="island-kind">{islandKindLabel(activity)}</span>
        <p className="island-title">{text.label}</p>
        <button type="button" className="island-close" aria-label="收起灵动岛" onClick={onClose}>
          收起
        </button>
      </header>

      <div className="island-body" key={activity.id}>
        {body}
      </div>

      <footer className="island-foot">
        {conversationId !== null ? (
          <button
            type="button"
            className="island-btn island-btn--primary"
            onClick={() => onAction({ type: "nav:open-conversation", conversationId })}
          >
            打开会话
          </button>
        ) : null}
        {showAbort ? (
          <button
            type="button"
            className="island-btn island-btn--ghost"
            onClick={() => onAction({ type: "turn:abort", conversationId: activity.conversationId })}
          >
            中止本轮
          </button>
        ) : null}
        <button type="button" className="island-btn island-btn--ghost" onClick={onClose}>
          {activity.kind === "hitl" ? "稍后处理" : "知道了"}
        </button>
      </footer>
    </div>
  );
}
