import { useEffect } from "react";
import { contextMeter } from "../lib/agentContext/contextMeter.js";
import { contextWarnActivityId } from "../lib/island/types.js";
import { useIslandStore } from "../store/island.js";
import { useUiStore } from "../store/ui.js";

/** 岛上的上下文提醒只活 8 秒：它是「顺手告诉你一声」，不是常驻告警。 */
const ISLAND_CONTEXT_WARN_TTL_MS = 8000;

/**
 * 已经提醒过的档位（会话 → warn/full）。放在模块级而不是组件 state：
 * 切到别的页面再回来时组件会重挂，但「84% 这件事」不该每挂一次就播一次。
 */
const announcedLevels = new Map<string, "warn" | "full">();

/** 测试用：清掉跨用例的提醒记忆（等价于「新开一次会话」）。 */
export function resetContextWarnAnnouncementsForTest(): void {
  announcedLevels.clear();
}

/**
 * 上下文用量（d.187）：
 *
 * 一行小字，「现在这轮大概会用掉多少上下文」。它回答的是长任务里最容易失控的一个问题——
 * 「它为什么突然忘了前面」。数字是**估算**（与压缩链同一个 `estimateRowsTokens`），
 * 不冒充计费值；安静档（对话还很短）整个不渲染，避免每轮都打扰。
 *
 * d.215 起，估算会按**本机实测**（供应商上报的提示 token）校准一个倍率：
 * 校准过就把话说明白（「已按实测校准」），否则用户会把一个被修正过的数字当成朴素估算，
 * 反而不信它——两种情况的差别必须写在这里，而不是藏进代码。
 *
 * 为什么不做进度条：一行字已经能表达「快到上限了」，进度条会额外抢走输入区的注意力，
 * 而用户真正需要的动作只有「要不要 `/compact`」。
 *
 * d.198 起（灵动岛 P1）：跨过 80% 这一档时顺手在顶栏岛上提一次（8 秒后自散），
 * 让正在别的页面的人也能看到「该压缩了」。只在**跨档**时抬手，不随每次估算刷新重复打扰。
 */
export function ContextMeter({
  used,
  budget,
  calibrated = false,
}: {
  used: number;
  budget: number;
  calibrated?: boolean;
}) {
  const meter = contextMeter(used, budget);
  const level = meter.level;

  useEffect(() => {
    if (level !== "warn" && level !== "full") {
      // 压回去了：下次再涨上来要重新提醒一次。
      for (const [conversationId] of announcedLevels) {
        if (conversationId === useUiStore.getState().activeConversationId) {
          announcedLevels.delete(conversationId);
        }
      }
      return;
    }
    const conversationId = useUiStore.getState().activeConversationId;
    if (!conversationId) return;
    if (announcedLevels.get(conversationId) === level) return;
    announcedLevels.set(conversationId, level);
    useIslandStore.getState().upsertActivity({
      kind: "context-warn",
      id: contextWarnActivityId(conversationId),
      priority: 3,
      ttlMs: ISLAND_CONTEXT_WARN_TTL_MS,
      createdAt: Date.now(),
      conversationId,
      level,
      used,
      budget,
      ratio: meter.ratio,
    });
  }, [level, used, budget, meter.ratio]);

  if (meter.level === "quiet") return null;
  const tone =
    meter.level === "full" ? "text-danger" : meter.level === "warn" ? "text-warn" : "text-muted";
  const title = calibrated
    ? "按当前模型窗口估算，并已用供应商上报的真实提示 token 校准（偏差过大时以实测为准）"
    : "按当前模型窗口估算；超过预算时下一轮会自动压缩早期对话";
  return (
    <p
      role="status"
      aria-label="上下文用量"
      title={title}
      className={`px-chat-gutter pb-1 text-right text-ui-sm tabular-nums ${tone}`}
    >
      {meter.text}
    </p>
  );
}
