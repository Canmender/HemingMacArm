/**
 * 2.0 协同事件 → 灵动岛脉搏（纯映射）。
 *
 * 契约见 `docs/DATA-AND-API.md` 的 WS 新增五类事件：
 * `radar_conflict` / `work_submitted` / `work_unlocked` / `friend_signal`
 * 都该在顶上那枚岛上留一句人话；`blueprint_updated` 只静默刷新画桌，不打扰人。
 *
 * 为什么不新增一种岛活动 kind：岛的四态/优先级/卡片分派是既有契约
 * （`lib/island/types.ts`），v2 脉搏本质就是「团队高优动态」，
 * 复用 `team` 活动即可，不必为每类事件再造一张卡。
 */
import type {
  IslandActivity,
  IslandConflictSignal,
  IslandDeliverySignal,
  IslandFriendSignal,
  IslandTeamEventType,
  IslandV2PulseKind,
} from "./types.js";

/** 只取做文案需要的字段，其余一律忽略（外部载荷不可信）。 */
interface RawConflict {
  filePath?: unknown;
  actors?: unknown;
  nodeId?: unknown;
}
interface RawDelivery {
  nodeId?: unknown;
  nodeCode?: unknown;
  actorName?: unknown;
  sourcePlatform?: unknown;
}
interface RawFriend {
  kind?: unknown;
  fromDisplayName?: unknown;
}

const MAX_TEXT = 60;

function text(value: unknown, fallback = ""): string {
  if (typeof value !== "string") return fallback;
  const trimmed = value.replace(/\s+/g, " ").trim();
  return trimmed.length > MAX_TEXT ? `${trimmed.slice(0, MAX_TEXT - 1)}…` : trimmed;
}

function actorNames(actors: unknown): string[] {
  if (!Array.isArray(actors)) return [];
  const names: string[] = [];
  for (const actor of actors) {
    if (!actor || typeof actor !== "object") continue;
    const displayName = text((actor as { displayName?: unknown }).displayName);
    if (displayName) names.push(displayName);
    if (names.length >= 3) break;
  }
  return names;
}

function eventTypeFor(value: unknown): IslandTeamEventType {
  switch (value) {
    case "review_pending":
    case "rejected":
    case "overdue_urgent":
    case "assigned":
      return value;
    default:
      return "assigned";
  }
}

function make(
  id: string,
  eventType: IslandTeamEventType,
  title: string,
  summary: string,
  createdAt: number,
  actorName?: string,
  extra: {
    v2Kind?: IslandV2PulseKind;
    conflict?: IslandConflictSignal;
    delivery?: IslandDeliverySignal;
    friend?: IslandFriendSignal;
  } = {},
): IslandActivity {
  return {
    id,
    kind: "team",
    priority: 1,
    ttlMs: 6000,
    createdAt,
    eventType,
    taskId: id,
    title,
    ...(summary ? { summary } : {}),
    ...(actorName ? { actorName } : {}),
    ...extra,
  };
}

/**
 * WS 事件 → 岛活动；不需要播报的返回 null。
 *
 * `now` 只用于没有可信时间戳时的兜底，测试可显式注入。
 */
export function v2IslandPulse(event: unknown, now: number = Date.now()): IslandActivity | null {
  if (!event || typeof event !== "object") return null;
  const frame = event as Record<string, unknown>;
  const type = frame.type;
  const teamId = text(frame.teamId, "local-desk");

  if (type === "radar_conflict") {
    const conflicts = Array.isArray(frame.conflicts) ? frame.conflicts : [];
    const first = conflicts[0] as RawConflict | undefined;
    const filePath = text(first?.filePath);
    const names = actorNames(first?.actors);
    const actors = Array.isArray(first?.actors)
      ? first.actors
          .filter((actor): actor is Record<string, unknown> => Boolean(actor) && typeof actor === "object")
          .slice(0, 4)
          .map((actor) => ({
            displayName: text(actor.displayName),
            ...(text(actor.branch) ? { branch: text(actor.branch) } : {}),
          }))
          .filter((actor) => actor.displayName.length > 0)
      : [];
    const who = names.length > 1 ? `${names.slice(0, 2).join("、")} 两边` : names[0] ?? "两位队友";
    return make(
      `radar:${teamId}:${filePath || "unknown"}`,
      "overdue_urgent",
      "两条手同时改同一份文件",
      `${who} 撞在 ${filePath || "同一处路径"}，先对齐再动手`,
      now,
      undefined,
      {
        v2Kind: "team-conflict",
        conflict: {
          filePath: filePath || "同一处路径",
          ...(text(first?.nodeId) ? { nodeId: text(first?.nodeId) } : {}),
          actors,
        },
      },
    );
  }

  if (type === "work_submitted") {
    const delivery = frame as RawDelivery;
    const actorName = text(delivery.actorName, "队友");
    const code = text(delivery.nodeCode);
    const nodeId = text(delivery.nodeId);
    const platform = text(delivery.sourcePlatform);
    return make(
      `delivery:${teamId}:${nodeId || "none"}:${text(frame.proofId)}`,
      "review_pending",
      `${actorName} 交了新的交付`,
      `${code ? `${code} · ` : ""}${platform ? `来自 ${platform}，` : ""}等你落印`,
      now,
      actorName,
      {
        v2Kind: "work-submitted",
        delivery: {
          actorName,
          nodeCode: code || "待落印",
          ...(nodeId ? { nodeId } : {}),
          ...(platform ? { sourcePlatform: platform } : {}),
        },
      },
    );
  }

  if (type === "work_unlocked") {
    const ids = Array.isArray(frame.unlockedNodeIds) ? frame.unlockedNodeIds : [];
    const count = ids.length;
    if (count === 0) return null;
    return make(
      `unlock:${teamId}:${ids.map((id) => text(id)).join(",")}`,
      "assigned",
      `上游落印，${count} 张卡解锁了`,
      "被卡住的工作项可以继续动手",
      now,
      undefined,
      { v2Kind: "work-unlocked" },
    );
  }

  if (type === "friend_signal") {
    const friend = frame as RawFriend;
    const kind = text(friend.kind);
    const from = text(friend.fromDisplayName);
    if (!from) return null;
    const accepted = kind === "accepted";
    return make(
      `friend:${teamId}:${kind}:${from}`,
      eventTypeFor(accepted ? "assigned" : "review_pending"),
      accepted ? `你和 ${from} 已经是好友` : `收到 ${from} 的好友申请`,
      accepted ? "可以直接把对方拉进队伍" : "在团队浮窗里通过或搁置",
      now,
      from,
      {
        v2Kind: "friend-signal",
        friend: { kind: accepted ? "accepted" : "request", fromDisplayName: from },
      },
    );
  }

  return null;
}
