/**
 * 岛的常驻形态与 P0 抢占时的副槽胶囊。
 *
 * 团队板展示在线脉搏与头像叠层；个人板只显示私密与卡片数，不出现成员/待印鉴。
 * 有实时活动时仍以活动摘要为主，右侧补一枚空间状态，不把岛做成通知中心。
 */
import { describeIslandActivity } from "../../lib/island/labels.js";
import type { IslandActivity, IslandSnapshot } from "../../lib/island/types.js";
import { useBlueprintStore } from "../../store/blueprint.js";
import { STAMP_DRAG_MIME, type BlueprintStamp } from "../blueprint/BlueprintNodeCard.js";
import { IslandCompactView, islandActivityTone } from "./IslandCompactView.js";

export interface IslandPresence {
  kind: "team" | "personal";
  spaceName: string;
  onlineCount: number;
  memberCount: number;
  pendingSeals: number;
  cardCount: number;
  members: Array<{ userId: string; displayName: string; online: boolean }>;
}

function initials(name: string): string {
  return name.trim().slice(0, 1) || "人";
}

function startStampDrag(event: React.DragEvent<HTMLElement>, stamp: BlueprintStamp) {
  event.stopPropagation();
  event.dataTransfer.setData(STAMP_DRAG_MIME, JSON.stringify(stamp));
  event.dataTransfer.effectAllowed = "copy";
}

export function IslandAvatarStack({ presence }: { presence: IslandPresence }) {
  const spotlightUserId = useBlueprintStore((state) => state.spotlightUserId);
  const aiStamp: BlueprintStamp = { id: "heming-ai", name: "和鸣 AI", kind: "ai", avatarText: "鸣" };
  return (
    <span className="island-avatars" aria-label={presence.kind === "team" ? `${presence.memberCount} 位成员与 AI` : "和鸣 AI 印章"}>
      {presence.kind === "team"
        ? presence.members.slice(0, 3).map((member) => (
            <i
              key={member.userId}
              data-online={member.online ? "true" : "false"}
              data-spotlight={spotlightUserId === member.userId ? "true" : "false"}
              title={`${member.displayName}（单击聚光 / 拖到卡片贴印章）`}
              draggable
              onDragStart={(event) =>
                startStampDrag(event, {
                  id: member.userId,
                  name: member.displayName,
                  kind: "human",
                  avatarText: initials(member.displayName),
                })
              }
              onClick={(event) => {
                event.stopPropagation();
                useBlueprintStore
                  .getState()
                  .setSpotlight(spotlightUserId === member.userId ? null : member.userId);
              }}
            >
              {initials(member.displayName)}
            </i>
          ))
        : null}
      <i
        data-online="true"
        data-kind="ai"
        title="和鸣 AI（拖到任意卡片贴印章）"
        draggable
        onDragStart={(event) => startStampDrag(event, aiStamp)}
        onClick={(event) => event.stopPropagation()}
      >
        鸣
      </i>
      {presence.kind === "team" && presence.memberCount > 3 ? <em>+{presence.memberCount - 3}</em> : null}
    </span>
  );
}

function PresenceLabel({ presence }: { presence: IslandPresence }) {
  if (presence.kind === "personal") {
    return (
      <>
        <span className="island-label">{presence.spaceName}</span>
        <span className="island-trailing">{presence.cardCount} 卡</span>
      </>
    );
  }
  return (
    <>
      <span className="island-label">{presence.onlineCount} 人在线</span>
      <span className="island-trailing">
        {presence.pendingSeals > 0 ? `${presence.pendingSeals} 待印鉴` : "协同平稳"}
      </span>
    </>
  );
}

/** 无活动：36px 饱满胶囊仍是可点击的指挥舱入口。 */
export function IslandDormantPill({
  presence,
  onOpen,
  expanded = false,
}: {
  presence: IslandPresence;
  onOpen: () => void;
  expanded?: boolean;
}) {
  const label = presence.kind === "personal"
    ? `${presence.spaceName}，${presence.cardCount} 张卡。打开活动面板`
    : `${presence.onlineCount} 人在线，${presence.pendingSeals > 0 ? `${presence.pendingSeals} 张待印鉴` : "协同平稳"}。打开活动面板`;
  return (
    <button
      type="button"
      className={`island island-dormant island-presence island-presence--${presence.kind}${expanded ? " v2-island-pill--open" : ""}`}
      aria-label={label}
      aria-expanded={expanded}
      data-testid="island-dormant"
      onClick={onOpen}
    >
      <span className={`island-dot island-dot--${presence.kind === "team" ? "ok" : "accent"}`} aria-hidden="true" />
      <PresenceLabel presence={presence} />
      <IslandAvatarStack presence={presence} />
    </button>
  );
}

/** Minimal：28×28 圆点，点击展开。 */
export function IslandMinimalPill({
  activity,
  onOpen,
  expanded = false,
}: {
  activity: IslandActivity;
  onOpen: () => void;
  expanded?: boolean;
}) {
  const text = describeIslandActivity(activity, Date.now());
  return (
    <button
      type="button"
      className="island island-minimal"
      aria-label={`${text.label}。点击打开团队指挥舱`}
      aria-expanded={expanded}
      data-testid="island-minimal"
      onClick={onOpen}
    >
      <span
        className={`island-dot island-dot--${islandActivityTone(activity)}`}
        aria-hidden="true"
      />
    </button>
  );
}

/** Compact：主槽胶囊。`queuedCount` 是排在后面积压的活动数。 */
export function DynamicIslandPill({
  snapshot,
  now,
  presence,
  hoverHint,
  onOpen,
  expanded = false,
}: {
  snapshot: IslandSnapshot;
  now: number;
  presence: IslandPresence;
  hoverHint: boolean;
  onOpen: () => void;
  expanded?: boolean;
}) {
  const activity = snapshot.primary;
  if (activity === null) return null;

  if (snapshot.presentation === "minimal") {
    return <IslandMinimalPill activity={activity} onOpen={onOpen} expanded={expanded} />;
  }

  const text = describeIslandActivity(activity, now);
  const queued = snapshot.queuedCount;
  const ariaLabel = `${text.label}${text.trailing !== null ? `，${text.trailing}` : ""}。点击打开团队指挥舱`;

  return (
    <button
      type="button"
      className={`island island-compact${hoverHint ? " is-hover-hint" : ""}${expanded ? " v2-island-pill--open" : ""}`}
      aria-label={ariaLabel}
      aria-expanded={expanded}
      data-testid="island-compact"
      onClick={onOpen}
    >
      <IslandCompactView activity={activity} now={now} />
      <span className="island-presence-divider" aria-hidden="true" />
      <span className="island-presence-short">
        {presence.kind === "personal" ? presence.spaceName : `${presence.onlineCount} 在线`}
      </span>
      <IslandAvatarStack presence={presence} />
      {queued > 0 ? (
        <span className="island-queued tabular-nums" aria-label={`还有 ${queued} 条动态`}>
          +{queued}
        </span>
      ) : null}
    </button>
  );
}

/** P0 抢占主槽时，原主活动降级为右侧的副槽短胶囊（点它打开所属会话）。 */
export function IslandSecondaryPill({
  activity,
  onOpen,
}: {
  activity: IslandActivity;
  onOpen: () => void;
}) {
  const text = describeIslandActivity(activity, Date.now());
  return (
    <button
      type="button"
      className="island island-secondary"
      aria-label={`副岛：${text.label}。点击查看`}
      data-testid="island-secondary"
      onClick={onOpen}
    >
      <span
        className={`island-dot island-dot--${islandActivityTone(activity)}`}
        aria-hidden="true"
      />
    </button>
  );
}
