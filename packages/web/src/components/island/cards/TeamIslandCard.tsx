/**
 * Expanded 卡片的团队高优动态视图（文档 §4.4 场景四）。
 *
 * 只处理白名单事件（指派 / 待验收 / 被打回 / 逾期），由 `lib/island/adapters.ts`
 * 过滤后才会出现在岛上；卡片本身不判断事件类型，只负责把「发生了什么」讲清楚，
 * 并给出「直达团队看板」与「稍后看」两个出口。
 */
import type { IslandTeamActivity } from "../../../lib/island/types.js";

const EVENT_LABEL: Record<IslandTeamActivity["eventType"], string> = {
  assigned: "团队新任务",
  review_pending: "待你验收",
  rejected: "任务被打回",
  overdue_urgent: "紧急任务逾期",
};

export interface TeamIslandCardProps {
  activity: IslandTeamActivity;
  onOpenTeam: () => void;
  onDismiss: () => void;
}

export function TeamIslandCard({ activity, onOpenTeam, onDismiss }: TeamIslandCardProps) {
  return (
    <div className="island-card">
      <p className="island-meta">
        {EVENT_LABEL[activity.eventType]}
        {activity.actorName ? ` · ${activity.actorName}` : ""}
      </p>
      <p className="island-card-title text-ui-sm">{activity.title}</p>
      {activity.summary ? <p className="island-note">{activity.summary}</p> : null}
      <div className="island-decide">
        <button type="button" className="island-btn island-btn--primary" onClick={onOpenTeam}>
          直达团队看板
        </button>
        <button type="button" className="island-btn island-btn--ghost" onClick={onDismiss}>
          稍后看
        </button>
      </div>
      <p className="island-note">团队高优提醒 6 秒内未展开会收进通知中心，不再打断。</p>
    </div>
  );
}
