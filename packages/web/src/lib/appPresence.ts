import { useEffect } from "react";
import { connectWs } from "./ws.js";
import { useAuthStore } from "../store/auth.js";
import { useIslandStore } from "../store/island.js";
import { useBlueprintStore } from "../store/blueprint.js";
import { useSocialStore } from "../store/social.js";
import { handleTeamSignal } from "./team/teamSignals.js";
import { v2IslandPulse } from "./island/v2Pulse.js";
import { V2_EVENT_TYPES } from "./v2Contract.js";
import { useUiStore } from "../store/ui.js";
import { useTeamAvailabilityStore } from "../store/teamAvailability.js";
import { handleGlobalRelayEvent } from "./relayBridge.js";

/**
 * 应用级「在场」连接（d.88）。
 *
 * 服务端的在线判定只看 `/api/ws` 有没有已鉴权的 socket（`presence.ts`）。而此前只有
 * **打开某个智能体会话**才建 WS——于是人明明在团队页/首页，团队名册却把他算成离线，
 * 页头「0 人在线」和自己那行「刚刚活跃」同屏自相矛盾（团队审计 P1-3）。
 *
 * 这里在登录后维持一条**只用于在场**的轻连接：
 * - 不消费业务事件（各页面自己按需建连），只保住 socket；
 * - 登出/卸载即关闭；
 * - 断线重连由 `connectWs` 自己负责（1s→2s→…→30s），不需要上层再写一套。
 *
 * 为什么不改服务端 presence 口径：在线=当前进程内有连接，是既有语义；
 * 客户端该做的是「人在应用里就连着」，而不是把「在线」重新定义成「最近活跃」。
 */
export function useAppPresence(enabled = true): void {
  // 只看 token，不看 status：启动时会话恢复会短暂经过 pending，若依赖 status
  // 就会在启动瞬间「连上→断开→再连上」，多一次无意义的重连（也把「离开必关」的配平搅乱）。
  const token = useAuthStore((s) => s.token);

  useEffect(() => {
    if (!enabled || !token) return;
    const handle = connectWs({
      // 团队信号是**全局**通知（不绑当前会话），由这条常驻连接统一处理；
      // 其它业务事件仍由页面自己的连接处理。
      onEvent: (event) => {
        // 手机 ↔ 电脑接力：会话页没挂载时由这条常驻连接接住明文入站消息，
        // 先聚焦目标会话再打开浮层；会话页挂载后会从 relayBridge 取走并跑 agent。
        // 会话页自己持有 WS 时全局桥不插手，避免同一条消息触发两次。
        const relay = handleGlobalRelayEvent(event, useAuthStore.getState().user?.id);
        if (relay) {
          useUiStore.getState().focusConversation(relay.conversationId);
          useBlueprintStore.getState().openOverlay("conversation");
          return;
        }
        if (event.type === "team_signal") {
          handleTeamSignal(event, {
            publishIsland: (activity) => useIslandStore.getState().upsertActivity(activity),
          });
          void useSocialStore.getState().refreshAll();
          void useBlueprintStore.getState().refreshMembers?.();
          if (typeof window !== "undefined") {
            window.dispatchEvent(new CustomEvent("heming:social-updated"));
            window.dispatchEvent(new CustomEvent("heming:task-drawer-refresh"));
          }
          return;
        }
        // 2.0 协同事件（契约 CONTRACT.md「新增 WS 事件」）：先让画桌静默校准，
        // 再挑需要人抬眼的几类在岛上留一句——`blueprint_updated` 只刷新不打扰。
        if (V2_EVENT_TYPES.has(event.type)) {
          const eventType: string = event.type;
          const blueprint = useBlueprintStore.getState();
          blueprint.applyRealtime(event);
          if (eventType === "friend_signal") {
            void useSocialStore.getState().refreshFriendsAndRequests();
            if (typeof window !== "undefined") {
              window.dispatchEvent(new CustomEvent("heming:social-updated"));
            }
          } else if (eventType === "presence_cursor") {
            const uid = (event as { userId?: string }).userId;
            if (uid) useSocialStore.getState().markUserOnline(uid, true);
          } else if (eventType === "blueprint_updated") {
            if (typeof window !== "undefined") {
              window.dispatchEvent(new CustomEvent("heming:team-board-updated"));
            }
          } else if (eventType === "team_availability_updated") {
            const avail = event as {
              teamId?: string;
              snapshot?: import("./v2Contract.js").TeamAvailabilitySnapshotDTO;
            };
            if (avail.teamId) {
              useTeamAvailabilityStore.getState().applyRealtimeSnapshot(avail.teamId, avail.snapshot);
            }
          }
          const pulse = v2IslandPulse(event);
          if (pulse) useIslandStore.getState().upsertActivity(pulse);
        }
      },
    });
    return () => handle.close();
  }, [token, enabled]);
}
