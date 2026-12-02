/**
 * Expanded 卡片的「模型额度 / 限流」视图（文档 §4.4 场景五）。
 *
 * 与 `ModelSwitcher` 同一语义：候选来自 `useLlmStore.profiles`，最多列 5 项、
 * 单选、点选即绑定到该智能体的下一轮（`setBinding` 在 store 的远端动作里执行）。
 * 差异只在视觉：这里一屏放下，选中项用 2px 朱砂左锚点，和会话里的切换器对齐。
 */
import { useLlmStore } from "../../../store/llm.js";
import type { IslandModelAlertActivity } from "../../../lib/island/types.js";

const MAX_CHOICES = 5;

const REASON_LABEL: Record<IslandModelAlertActivity["reason"], string> = {
  rate_limit: "模型限流",
  quota_exhausted: "额度用尽",
  route_failed: "路由失败",
};

export interface QuickModelCardProps {
  activity: IslandModelAlertActivity;
  /** 目标智能体：用来高亮它当前绑定的模型。 */
  agentId?: string;
  onPick: (profileId: string) => void;
  onOpenSettings?: () => void;
}

export function QuickModelCard({ activity, agentId, onPick, onOpenSettings }: QuickModelCardProps) {
  const profiles = useLlmStore((state) => state.profiles);
  const bindings = useLlmStore((state) => state.bindings);
  const boundId = agentId ? (bindings[agentId] ?? null) : null;
  const choices = profiles.slice(0, MAX_CHOICES);

  return (
    <div className="island-card">
      <p className="island-meta">
        {REASON_LABEL[activity.reason]} · 当前模型「{activity.currentModelLabel}」
      </p>
      <p className="island-note">{activity.message}</p>
      {choices.length === 0 ? (
        <p className="island-note">还没有配置可切换的模型，去「设置 → 模型」添加一个。</p>
      ) : (
        <div className="island-model-list" role="radiogroup" aria-label="切换模型">
          {choices.map((profile) => {
            const checked = profile.id === boundId;
            return (
              <button
                key={profile.id}
                type="button"
                role="radio"
                aria-checked={checked}
                className={`island-model-option${checked ? " is-checked" : ""}`}
                onClick={() => onPick(profile.id)}
              >
                <span className="island-model-name">{profile.label}</span>
                <span className="island-model-hint island-mono">{profile.model}</span>
              </button>
            );
          })}
        </div>
      )}
      {onOpenSettings ? (
        <button type="button" className="island-btn island-btn--ghost" onClick={onOpenSettings}>
          打开模型设置
        </button>
      ) : null}
      <p className="island-note">点选后从下一轮开始生效；当前这一轮不会被中断。</p>
    </div>
  );
}
