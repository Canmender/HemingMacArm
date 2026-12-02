/**
 * Compact 胶囊的内容层：指示器 + 主标签 + 次级事实。
 *
 * 只负责「一眼看清现在在发生什么」，点击与展开由外层 Pill/Host 处理。
 */
import { describeIslandActivity, islandActivityTone } from "../../lib/island/labels.js";
import type { IslandActivity } from "../../lib/island/types.js";

export type { IslandTone } from "../../lib/island/labels.js";
export { islandActivityTone } from "../../lib/island/labels.js";

function Indicator({ activity }: { activity: IslandActivity }) {
  if (activity.kind === "turn-progress") {
    return <span className="island-spin" aria-hidden="true" />;
  }
  return <span className={`island-dot island-dot--${islandActivityTone(activity)}`} aria-hidden="true" />;
}

/** Compact 左半：指示器 + 主标签。 */
export function IslandCompactView({
  activity,
  now,
}: {
  activity: IslandActivity;
  now: number;
}) {
  const text = describeIslandActivity(activity, now);
  return (
    <>
      <span className="island-compact-main">
        <Indicator activity={activity} />
        <span className="island-label">{text.label}</span>
      </span>
      {text.trailing !== null ? (
        <span className="island-trailing tabular-nums">{text.trailing}</span>
      ) : null}
    </>
  );
}
