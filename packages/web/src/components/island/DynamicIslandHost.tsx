/**
 * 灵动岛宿主：顶部中央唯一黑曜石悬浮胶囊（top: 12px）。
 *
 * - 静息态：极简 36px 胶囊（空间状态 + 成员/AI 头像叠层），点击展开活动或切换面板；
 * - 实时活动态：`DynamicIslandPill`（P0 抢占时右侧出 `IslandSecondaryPill`），点击展开活动卡片；
 * - 跨看板传递：拖卡靠近顶部（clientY < 130）或点卡片 ↗ 时原地弹出看板投放槽。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { WorkspaceTeam } from "@heming/shared";
import { fetchWorkspaceTeams } from "../../lib/api.js";
import { friendsApi } from "../../lib/v2Api.js";
import type { FriendDTO, FriendRequestDTO } from "../../lib/v2Contract.js";
import {
  expandTimetable,
  importTimetable,
  isInfohubAvailable,
  onInfohubEvent,
} from "../../lib/infohub/client.js";
import { extractSchedulesWithLlm } from "../../lib/blueprint/llmScheduleExtractor.js";
import { useUserProfileStore } from "../../store/userProfile.js";
import { encodeScheduleMeta } from "../../lib/blueprint/scheduleEngine.js";
import { formatTimeRangeBadge } from "../../lib/blueprint/timeRangeCard.js";
import { useLlmStore } from "../../store/llm.js";
import {
  formatClock,
  selectNextUpcomingEvent,
  shiftDateKey,
  toLocalDateKey,
  useScheduleStore,
  type TimelineEvent,
} from "../../store/schedule.js";
import { CANVAS_FILE_DRAG_MIME, parseCanvasFileDrag, type CanvasFileDragPayload } from "../../lib/blueprint/fileDrag.js";
import { startIslandAdapters } from "../../lib/island/adapters.js";
import {
  islandActivityConversationId,
  islandAnnouncement,
} from "../../lib/island/labels.js";
import type { IslandActivity, IslandRemoteAction } from "../../lib/island/types.js";
import { useBlueprintStore } from "../../store/blueprint.js";
import { useAuthStore } from "../../store/auth.js";
import { useSocialStore } from "../../store/social.js";
import {
  useIslandPreferences,
  useIslandSnapshot,
  useIslandStore,
} from "../../store/island.js";
import {
  DynamicIslandPill,
  IslandSecondaryPill,
  type IslandPresence,
} from "./DynamicIslandPill.js";
import { STAMP_DRAG_MIME, type BlueprintStamp } from "../blueprint/BlueprintNodeCard.js";
import { IslandExpandedView } from "./IslandExpandedView.js";
import { IslandTimelinePanel } from "./IslandTimelinePanel.js";
import { TeamAvailabilityPanel } from "./TeamAvailabilityPanel.js";
import { TimetableImportModal } from "./TimetableImportModal.js";
import { onTimetableBrowserExtracted } from "../../lib/timetable/bridge.js";
import type { ExtractedTimetablePayload } from "../../lib/timetable/parser.js";
import { usePipelineProcessStore } from "../../store/pipelineProcess.js";
import { useTeamAvailabilityStore } from "../../store/teamAvailability.js";
import "../../styles/v2-island.css";

function CalendarIcon() {
  return (
    <svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
      <rect x="2" y="3" width="12" height="11" rx="2" />
      <path d="M5 1.8v2.4M11 1.8v2.4M2 6.5h12" />
    </svg>
  );
}

function BoardIcon() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
      <rect x="2" y="2.5" width="5" height="4.5" rx="1" />
      <rect x="9" y="2.5" width="5" height="6.5" rx="1" />
      <rect x="2" y="9" width="5" height="4.5" rx="1" />
      <rect x="9" y="11" width="5" height="2.5" rx="1" />
    </svg>
  );
}

function GridSparkIcon() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
      <rect x="2.5" y="2.5" width="4.2" height="4.2" rx="1" />
      <rect x="9.3" y="2.5" width="4.2" height="4.2" rx="1" />
      <rect x="2.5" y="9.3" width="4.2" height="4.2" rx="1" />
      <rect x="9.3" y="9.3" width="4.2" height="4.2" rx="1" />
    </svg>
  );
}

function startStampDrag(event: React.DragEvent<HTMLElement>, stamp: BlueprintStamp) {
  event.stopPropagation();
  event.dataTransfer.setData(STAMP_DRAG_MIME, JSON.stringify(stamp));
  event.dataTransfer.effectAllowed = "copy";
}

const HOVER_HINT_DELAY_MS = 280;
const CARD_NEAR_ISLAND_EVENT = "heming:card-drag-near-island";
const CARD_LEAVE_ISLAND_EVENT = "heming:card-drag-leave-island";

const FOCUSABLE_SELECTOR =
  "button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex='-1'])";

type TransferDragState =
  | { kind: "card"; nodeId: string; shiftKey: boolean }
  | { kind: "frame"; frameId: string; title: string; cardCount: number; shiftKey: boolean };

function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return (
    target.tagName === "INPUT" ||
    target.tagName === "TEXTAREA" ||
    target.tagName === "SELECT" ||
    target.isContentEditable
  );
}

export function DynamicIslandHost() {
  const snapshot = useIslandSnapshot();
  const preferences = useIslandPreferences();
  const now = useIslandStore((state) => state.now);
  const notices = useBlueprintStore((state) => state.notices);
  const dismissNotice = useBlueprintStore((state) => state.dismissNotice);
  const teamId = useBlueprintStore((state) => state.teamId);
  const teamName = useBlueprintStore((state) => state.teamName);
  const localOnly = useBlueprintStore((state) => state.localOnly);
  const personalBoards = useBlueprintStore((state) => state.personalBoards);
  const teamBoards = useBlueprintStore((state) => state.teamBoards ?? []);
  const activeBoardId = useBlueprintStore((state) => state.activeBoardId);
  const activeBoardScope = useBlueprintStore((state) => state.activeBoardScope);
  const members = useBlueprintStore((state) => state.members);
  const collaborators = useBlueprintStore((state) => state.collaborators ?? {});
  const followedUserId = useBlueprintStore((state) => state.followedUserId);
  const nodes = useBlueprintStore((state) => state.nodes);
  const wires = useBlueprintStore((state) => state.wires);
  const spotlightUserId = useBlueprintStore((state) => state.spotlightUserId);
  const topMenuRequest = useBlueprintStore((state) => state.topMenuRequest);
  const currentUserId = useAuthStore((state) => state.user?.id ?? null);

  const containerRef = useRef<HTMLDivElement | null>(null);
  const clusterRef = useRef<HTMLDivElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const hoverTimerRef = useRef<number | null>(null);
  const focusAfterExpandRef = useRef(false);
  const announcedIdRef = useRef<string | null>(null);
  const handledTopMenuTokenRef = useRef<number | null>(null);
  const closeTimerRef = useRef<number | null>(null);

  const [hoverHint, setHoverHint] = useState(false);
  const [announcement, setAnnouncement] = useState("");
  const [teams, setTeams] = useState<WorkspaceTeam[]>([]);
  const authToken = useAuthStore((state) => state.token);
  const socialTeams = useSocialStore((state) => state.teams);
  const socialFriends = useSocialStore((state) => state.friends);
  const socialIncoming = useSocialStore((state) => state.incoming);
  const socialSnapshots = useSocialStore((state) => state.teamSnapshots);
  const [transferDrag, setTransferDrag] = useState<TransferDragState | null>(null);
  const [fileTransferDrag, setFileTransferDrag] = useState<CanvasFileDragPayload | null>(null);
  const [closing, setClosing] = useState(false);
  const [menuMode, setMenuMode] = useState<"closed" | "boards" | "schedule" | "integrations">("closed");
  const [menuClosing, setMenuClosing] = useState(false);
  const menuCloseTimerRef = useRef<number | null>(null);
  const [newBoardName, setNewBoardName] = useState("");
  const [newTeamBoardName, setNewTeamBoardName] = useState("");
  const [timetableModalOpen, setTimetableModalOpen] = useState(false);
  const [pendingTimetablePayload, setPendingTimetablePayload] = useState<ExtractedTimetablePayload | null>(null);
  const [islandBusyId, setIslandBusyId] = useState<string | null>(null);
  const [teamSearch, setTeamSearch] = useState("");
  const scheduleEvents = useScheduleStore((state) => state.events);
  const teamAvailability = useTeamAvailabilityStore((s) => (teamId ? s.snapshotsByTeam[teamId] : undefined));
  const todayTeamFreeCount = activeBoardScope === "team" ? (teamAvailability?.days[0]?.allFreeSlots.length ?? 0) : 0;
  const syncingLogs = usePipelineProcessStore((state) => state.syncing);
  const lastSyncedLabel = usePipelineProcessStore((state) => state.lastSyncedLabel);
  const pipelineProgress = usePipelineProcessStore((state) => state.progress);
  const processModalOpen = usePipelineProcessStore((state) => state.open);
  const processStepsCount = usePipelineProcessStore((state) => state.steps.length);
  const setSyncingLogs = usePipelineProcessStore((state) => state.setSyncing);
  const setLastSyncedLabel = usePipelineProcessStore((state) => state.setLastSyncedLabel);
  const setPipelineProgress = usePipelineProcessStore((state) => state.setProgress);
  const setProcessModalOpen = useCallback((open: boolean) => {
    if (open) usePipelineProcessStore.getState().openWindow();
    else usePipelineProcessStore.getState().closeWindow();
  }, []);
  const startProcessSession = usePipelineProcessStore((state) => state.startSession);
  const appendProcessStep = usePipelineProcessStore((state) => state.appendStep);
  const setLlmTrace = usePipelineProcessStore((state) => state.setLlmTrace);

  useEffect(() => {
    return onInfohubEvent((event) => {
      if (event.event !== "progress") return;
      const total = Number(event.total ?? 0);
      const current = Number(event.current ?? 0);
      const percent = total > 0 ? Math.min(95, Math.max(5, Math.round((current / total) * 100))) : 50;
      const stageText = String(event.stage || "处理中…");
      setPipelineProgress({
        stage: stageText,
        percent,
        active: true,
        tone: "normal",
      });
      appendProcessStep("running", stageText, total > 0 ? `${current} / ${total}` : undefined);
    });
  }, [appendProcessStep]);

  const loadTeams = useCallback(() => {
    if (useAuthStore.getState().token) {
      void useSocialStore.getState().refreshAll();
    }
    void fetchWorkspaceTeams()
      .then((res) => setTeams(res.teams))
      .catch(() => undefined);
  }, []);

  useEffect(() => {
    if (!authToken) return;
    void useSocialStore.getState().refreshAll();
  }, [authToken]);

  // 监听教务系统浏览器窗口点击「✦ 识别当前页面课表」回传数据，自动打开课表确认浮窗
  useEffect(() => {
    return onTimetableBrowserExtracted((payload) => {
      setPendingTimetablePayload(payload);
      setTimetableModalOpen(true);
    });
  }, []);

  const effectiveTeams = socialTeams.length > 0 ? socialTeams : teams;
  const availabilityTeams = useMemo<WorkspaceTeam[]>(() => {
    if (effectiveTeams.length > 0) return effectiveTeams;
    if (activeBoardScope === "team" && !localOnly && teamId) {
      return [{ id: teamId, name: teamName || "当前团队", goal: "", ownerId: "", createdAt: "", updatedAt: "" }];
    }
    return [];
  }, [activeBoardScope, effectiveTeams, localOnly, teamId, teamName]);

  useEffect(() => {
    if (!authToken || availabilityTeams.length === 0) return;
    void useTeamAvailabilityStore.getState().loadAllTeamsAvailability(
      availabilityTeams.map((t) => t.id),
      { days: 7 },
    );
  }, [authToken, availabilityTeams]);
  const effectiveMembers = useMemo(() => {
    if (localOnly || activeBoardScope !== "team") return members;
    const snap = teamId ? socialSnapshots[teamId] : undefined;
    if (!snap) return members;
    const onlineById = new Map(snap.members.map((m) => [m.user.id, Boolean(m.online)]));
    const friendOnlineById = new Map(socialFriends.map((f) => [f.userId, Boolean(f.online)]));
    return members.map((member) => ({
      ...member,
      online: onlineById.get(member.userId) ?? friendOnlineById.get(member.userId) ?? member.online,
    }));
  }, [activeBoardScope, localOnly, members, socialFriends, socialSnapshots, teamId]);

  const onlineFriendsList = useMemo(
    () => socialFriends.filter((f) => f.online),
    [socialFriends],
  );

  const presence = useMemo<IslandPresence>(() => {
    const onlineCount = effectiveMembers.filter((member) => member.online).length;
    const personalName =
      personalBoards.find((board) => board.id === activeBoardId)?.name ?? "个人看板（默认）";
    return {
      kind: localOnly ? "personal" : "team",
      spaceName: localOnly ? personalName : teamName,
      onlineCount,
      memberCount: effectiveMembers.length,
      pendingSeals: nodes.filter((node) => node.status === "in_review").length,
      cardCount: nodes.length,
      members: effectiveMembers.map((member) => ({
        userId: member.userId,
        displayName: member.displayName,
        online: member.online,
      })),
    };
  }, [activeBoardId, effectiveMembers, localOnly, nodes, personalBoards, teamName]);

  const expanded = snapshot.presentation === "expanded" && snapshot.primary !== null;

  useEffect(() => {
    if (!preferences.enabledInApp) return;
    return startIslandAdapters();
  }, [preferences.enabledInApp]);

  useEffect(() => {
    const primary = snapshot.primary;
    if (primary === null) {
      announcedIdRef.current = null;
      setAnnouncement("");
      return;
    }
    if (announcedIdRef.current === primary.id) return;
    announcedIdRef.current = primary.id;
    const text = islandAnnouncement(primary);
    if (text !== null) setAnnouncement(text);
  }, [snapshot.primary]);

  // 监听拖卡靠近顶部灵动岛：自动弹开跨看板投放槽
  useEffect(() => {
    const onNear = (event: Event) => {
      const detail = (event as CustomEvent<{ nodeId?: string; frameId?: string; title?: string; cardCount?: number; shiftKey?: boolean }>).detail;
      if (!detail?.nodeId && !detail?.frameId) return;
      setTransferDrag((prev) => {
        const shiftKey = Boolean(detail.shiftKey);
        if (detail.frameId) {
          return prev?.kind === "frame"
            && prev.frameId === detail.frameId
            && prev.title === (detail.title ?? "分组")
            && prev.cardCount === (detail.cardCount ?? 0)
            && prev.shiftKey === shiftKey
            ? prev
            : { kind: "frame", frameId: detail.frameId, title: detail.title ?? "分组", cardCount: detail.cardCount ?? 0, shiftKey };
        }
        return prev?.kind === "card" && prev.nodeId === detail.nodeId && prev.shiftKey === shiftKey
          ? prev
          : { kind: "card", nodeId: detail.nodeId!, shiftKey };
      });
      loadTeams();
    };
    const onLeave = () => setTransferDrag(null);
    window.addEventListener(CARD_NEAR_ISLAND_EVENT, onNear);
    window.addEventListener(CARD_LEAVE_ISLAND_EVENT, onLeave);
    return () => {
      window.removeEventListener(CARD_NEAR_ISLAND_EVENT, onNear);
      window.removeEventListener(CARD_LEAVE_ISLAND_EVENT, onLeave);
    };
  }, [loadTeams]);

  // 文件从任务资料袋拖到顶部时，同样展开跨看板投放槽。
  useEffect(() => {
    const onDragOver = (event: DragEvent) => {
      const types = Array.from(event.dataTransfer?.types ?? []);
      if (!types.includes(CANVAS_FILE_DRAG_MIME)) return;
      if (event.clientY >= 150) {
        setFileTransferDrag(null);
        return;
      }
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
      const payload = parseCanvasFileDrag(event.dataTransfer?.getData(CANVAS_FILE_DRAG_MIME) ?? "");
      if (payload) {
        setFileTransferDrag((current) => current?.fileId === payload.fileId ? current : payload);
        loadTeams();
      }
    };
    const clear = () => setFileTransferDrag(null);
    window.addEventListener("dragover", onDragOver);
    window.addEventListener("drop", clear);
    window.addEventListener("dragend", clear);
    return () => {
      window.removeEventListener("dragover", onDragOver);
      window.removeEventListener("drop", clear);
      window.removeEventListener("dragend", clear);
    };
  }, [loadTeams]);

  const scheduleCardToDate = useCallback((nodeId: string, dateKey: string) => {
    const bp = useBlueprintStore.getState();
    const node = bp.nodes.find((n) => n.id === nodeId);
    if (!node) return;
    const sched = useScheduleStore.getState();
    const ev = sched.addManualEvent({
      title: node.title,
      summary: node.summary || `来自画桌卡片 ${node.code}`,
      dateStr: dateKey,
      startTime: "09:00",
      durationMin: 60,
      kind: "flexible_task",
      scope: "personal",
    });
    sched.markLinkedNode(ev.id, node.id);
    sched.setSelectedDateKey(dateKey);
    void bp.updateNode(node.id, { dueLabel: `${dateKey} 09:00` });
    bp.pushNotice(`已将「${node.title}」排入 ${dateKey} 日程`, "quiet");
  }, []);

  // 跨看板松手投放处理（支持投放到看板或直接拖入日程排期）
  useEffect(() => {
    if (!transferDrag) return;
    const onMove = (event: PointerEvent) => {
      setTransferDrag((prev) => (prev && prev.shiftKey !== event.shiftKey ? { ...prev, shiftKey: event.shiftKey } : prev));
    };
    const onUp = (event: PointerEvent) => {
      const el = document.elementFromPoint?.(event.clientX, event.clientY);
      const schedTarget = el?.closest<HTMLElement>("[data-schedule-drop-date]");
      if (schedTarget && transferDrag.kind === "card") {
        const dateKey = schedTarget.dataset.scheduleDropDate;
        if (dateKey) scheduleCardToDate(transferDrag.nodeId, dateKey);
        setTransferDrag(null);
        return;
      }
      const target = el?.closest<HTMLElement>("[data-board-drop-id]");
      if (target) {
        const scope: "team" | "personal" = target.dataset.boardDropScope === "team" ? "team" : "personal";
        const id = target.dataset.boardDropId;
        const boardId = target.dataset.boardDropSubboardId;
        if (id) {
          const destination = { scope, id, ...(boardId ? { boardId } : {}), name: target.dataset.boardDropName };
          if (transferDrag.kind === "frame") {
            void useBlueprintStore
              .getState()
              .transferFrameToBoard(transferDrag.frameId, destination, transferDrag.shiftKey ? "move" : "copy");
          } else {
            void useBlueprintStore
              .getState()
              .transferNodeToBoard(transferDrag.nodeId, destination, transferDrag.shiftKey ? "move" : "copy");
          }
        }
      }
      setTransferDrag(null);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp, true);
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp, true);
    };
  }, [scheduleCardToDate, transferDrag]);

  const transferCurrentToBoard = (destination: { scope: "personal" | "team"; id: string; boardId?: string; name: string }) => {
    const current = transferDrag;
    if (!current) return;
    if (current.kind === "frame") {
      void useBlueprintStore
        .getState()
        .transferFrameToBoard(current.frameId, destination, current.shiftKey ? "move" : "copy");
    } else {
      void useBlueprintStore
        .getState()
        .transferNodeToBoard(current.nodeId, destination, current.shiftKey ? "move" : "copy");
    }
    setTransferDrag(null);
  };

  const restoreFocusToPill = useCallback(() => {
    window.requestAnimationFrame(() => {
      containerRef.current
        ?.querySelector<HTMLElement>("[data-testid='island-compact'], [data-testid='island-minimal'], [data-testid='island-dormant']")
        ?.focus();
    });
  }, []);

  const close = useCallback(
    (restoreFocus: boolean) => {
      if (closeTimerRef.current !== null) return;
      const finish = () => {
        closeTimerRef.current = null;
        setClosing(false);
        useIslandStore.getState().setExpanded(false);
        if (restoreFocus) restoreFocusToPill();
      };
      if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
        finish();
        return;
      }
      setClosing(true);
      closeTimerRef.current = window.setTimeout(finish, 180);
    },
    [restoreFocusToPill],
  );

  const open = useCallback(() => {
    const state = useIslandStore.getState();
    if (state.snapshot.primary === null) return;
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
      setClosing(false);
    }
    focusAfterExpandRef.current = true;
    state.setExpanded(true);
  }, []);

  useEffect(() => {
    if (!expanded || !focusAfterExpandRef.current) return;
    focusAfterExpandRef.current = false;
    const frame = window.requestAnimationFrame(() => {
      const panel = panelRef.current;
      if (panel === null) return;
      if (panel.contains(document.activeElement)) return;
      const first = panel.querySelector<HTMLElement>(FOCUSABLE_SELECTOR) ?? panel;
      first.focus();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [expanded]);

  useEffect(() => {
    if (!expanded) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      const container = containerRef.current;
      if (container === null) return;
      if (!(event.target instanceof Node) || !container.contains(event.target)) return;
      event.preventDefault();
      close(true);
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [expanded, close]);

  const closeMenuSmooth = useCallback(() => {
    if (menuMode === "closed") return;
    if (menuCloseTimerRef.current !== null) window.clearTimeout(menuCloseTimerRef.current);
    setMenuClosing(true);
    menuCloseTimerRef.current = window.setTimeout(() => {
      menuCloseTimerRef.current = null;
      setMenuClosing(false);
      setMenuMode("closed");
    }, 170);
  }, [menuMode]);

  useEffect(() => {
    if (!expanded && menuMode === "closed") return;
    const onPointerDown = (event: PointerEvent) => {
      const container = containerRef.current;
      if (container === null) return;
      if (event.target instanceof Node && container.contains(event.target)) return;
      if (expanded) close(false);
      if (menuMode !== "closed") closeMenuSmooth();
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => document.removeEventListener("pointerdown", onPointerDown, true);
  }, [expanded, menuMode, close, closeMenuSmooth]);

  const latestNotice = notices.at(-1) ?? null;
  useEffect(() => {
    if (!latestNotice) return;
    const timer = window.setTimeout(() => dismissNotice(latestNotice.id), 4500);
    return () => window.clearTimeout(timer);
  }, [latestNotice, dismissNotice]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && menuMode !== "closed" && !isTypingTarget(event.target)) {
        event.preventDefault();
        closeMenuSmooth();
        return;
      }
      if (!(event.ctrlKey || event.metaKey) || !event.shiftKey || event.altKey) return;
      if (event.key.toLowerCase() !== "i") return;
      if (isTypingTarget(event.target)) return;
      const state = useIslandStore.getState();
      if (state.snapshot.primary === null) return;
      event.preventDefault();
      if (state.snapshot.presentation === "expanded") close(true);
      else open();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [close, closeMenuSmooth, menuMode, open]);

  const handlePointerEnter = useCallback(() => {
    if (hoverTimerRef.current !== null) window.clearTimeout(hoverTimerRef.current);
    hoverTimerRef.current = window.setTimeout(() => {
      hoverTimerRef.current = null;
      setHoverHint(true);
    }, HOVER_HINT_DELAY_MS);
  }, []);

  const handlePointerLeave = useCallback(() => {
    if (hoverTimerRef.current !== null) {
      window.clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = null;
    }
    setHoverHint(false);
  }, []);

  useEffect(
    () => () => {
      if (hoverTimerRef.current !== null) window.clearTimeout(hoverTimerRef.current);
      if (closeTimerRef.current !== null) window.clearTimeout(closeTimerRef.current);
      if (menuCloseTimerRef.current !== null) window.clearTimeout(menuCloseTimerRef.current);
    },
    [],
  );

  const handleAction = useCallback(
    (action: IslandRemoteAction) => {
      useIslandStore.getState().handleRemoteAction(action);
      close(false);
    },
    [close],
  );

  const handleSecondaryOpen = useCallback(
    (activity: IslandActivity) => {
      const conversationId = islandActivityConversationId(activity);
      if (conversationId !== null) {
        handleAction({ type: "nav:open-conversation", conversationId });
        return;
      }
      open();
    },
    [handleAction, open],
  );

  const toggleMenu = useCallback(
    (next: "boards" | "schedule" | "integrations") => {
      useIslandStore.getState().setExpanded(false);
      if (menuCloseTimerRef.current !== null) {
        window.clearTimeout(menuCloseTimerRef.current);
        menuCloseTimerRef.current = null;
        setMenuClosing(false);
      }
      if (menuMode === next && !menuClosing) {
        closeMenuSmooth();
        return;
      }
      if (next === "boards" || next === "integrations") loadTeams();
      setMenuMode(next);
    },
    [closeMenuSmooth, loadTeams, menuClosing, menuMode],
  );

  useEffect(() => {
    if (!topMenuRequest || handledTopMenuTokenRef.current === topMenuRequest.token) return;
    handledTopMenuTokenRef.current = topMenuRequest.token;
    useIslandStore.getState().setExpanded(false);
    if (menuCloseTimerRef.current !== null) {
      window.clearTimeout(menuCloseTimerRef.current);
      menuCloseTimerRef.current = null;
      setMenuClosing(false);
    }
    const mapped: "boards" | "schedule" | "integrations" =
      topMenuRequest.mode === "team" ? "integrations" : topMenuRequest.mode;
    if (mapped === "boards" || mapped === "integrations") loadTeams();
    setMenuMode(mapped);
  }, [loadTeams, topMenuRequest]);

  const nextUpcoming = useMemo(() => selectNextUpcomingEvent(scheduleEvents, now), [scheduleEvents, now]);
  const pendingScheduleCount = useMemo(
    () => scheduleEvents.filter((ev) => ev.scope === "personal" && ev.status === "pending").length,
    [scheduleEvents],
  );
  const todayScheduleCount = useMemo(() => {
    const todayKey = toLocalDateKey(now);
    return scheduleEvents.filter((ev) => ev.scope === "personal" && ev.status === "confirmed" && !ev.done && toLocalDateKey(ev.startAtMs) === todayKey).length;
  }, [scheduleEvents, now]);

  const filteredTeams = useMemo(() => {
    const q = teamSearch.trim().toLowerCase();
    if (!q) return effectiveTeams;
    return effectiveTeams.filter((t) => t.name.toLowerCase().includes(q));
  }, [effectiveTeams, teamSearch]);

  const autoSyncIntervalMin = useScheduleStore((state) => state.autoSyncIntervalMin);
  const autoSyncDailyTime = useScheduleStore((state) => state.autoSyncDailyTime);
  const selectedScheduleDateKey = useScheduleStore((state) => state.selectedDateKey);

  const handleSyncRecentSchedules = useCallback(async (options?: { silent?: boolean; forceFull?: boolean }) => {
    const silent = Boolean(options?.silent);
    const forceFull = Boolean(options?.forceFull);
    if (usePipelineProcessStore.getState().syncing) return;

    const llmState = useLlmStore.getState();
    const schedState = useScheduleStore.getState();
    const chosenModelId = schedState.scheduleModelId;
    const modelId =
      (chosenModelId && llmState.models.some((m) => m.id === chosenModelId)
        ? chosenModelId
        : llmState.models[0]?.id) ?? "";
    if (!llmState.gateway.baseUrl.trim() || !modelId) {
      if (!silent) {
        useBlueprintStore.getState().pushNotice("请先在「API 设置」中配置大模型接口与密钥", "quiet");
        useBlueprintStore.getState().openModal("model");
      }
      return;
    }
    const prevCursorTs = forceFull ? 0 : schedState.lastSyncCursorTs;
    const isIncremental = prevCursorTs > 0;
    setSyncingLogs(true);
    startProcessSession(
      isIncremental ? "QQ/微信增量日程识别（阅后即焚）" : "QQ/微信近30天全量日程识别（阅后即焚）",
      !silent,
    );
    setPipelineProgress({ stage: "识别本机 QQ/微信目录…", percent: 10, active: true, tone: "normal" });
    appendProcessStep("running", "识别本机 QQ/微信目录");
    let rawSnippets: Array<{
      source: "wechat" | "qq";
      originLabel: string;
      tsSec: number;
      text: string;
      conversationId?: number;
      senderName?: string;
      isSelf?: boolean;
    }> = [];
    try {
      const {
        callInfohub,
        detectInfohubSources,
        detectedSyncSources,
        onInfohubEvent,
      } = await import("../../lib/infohub/client.js");
      if (!isInfohubAvailable()) {
        throw new Error("QQ/微信本地采集仅在桌面端可用");
      }

      const detected = await detectInfohubSources();
      const syncSources = detectedSyncSources(detected.sources);
      if (syncSources.length === 0) {
        throw new Error("未检测到本机 QQ 或微信数据目录，请确认已登录 PC 端");
      }

      const RECENT_DAYS = 30;
      const sourceLabels = syncSources.map((s) => (s === "qq" ? "QQ" : "微信")).join(" + ");
      setPipelineProgress({
        stage: `全量采集 ${sourceLabels} 近 ${RECENT_DAYS} 天消息…`,
        percent: 20,
        active: true,
        tone: "normal",
      });
      appendProcessStep(
        "running",
        `全量采集 ${sourceLabels} 近 ${RECENT_DAYS} 天消息`,
        "先完成 QQ 与微信双端全量采集，再统一提取日程日志",
      );
      const offProgress = onInfohubEvent((ev) => {
        if (ev.phase !== "sync") return;
        const ratio = ev.total > 0 ? Math.min(1, ev.current / ev.total) : 0.3;
        const pct = Math.round(20 + ratio * 32);
        setPipelineProgress({
          stage: ev.stage ? `采集中：${ev.stage}` : `正在全量采集 ${sourceLabels}…`,
          percent: Math.min(52, Math.max(20, pct)),
          active: true,
          tone: "normal",
        });
      });
      let syncRes: {
        reports?: Array<{ source: string; added: number; conversations?: number; errors?: string[] }>;
      };
      try {
        syncRes = await callInfohub<{
          reports?: Array<{ source: string; added: number; conversations?: number; errors?: string[] }>;
        }>("sync", {
          sources: syncSources,
          sinceDays: RECENT_DAYS,
          full: true,
          ephemeral: true,
          skipAgenda: true,
          skipVoice: false,
        });
      } finally {
        offProgress();
      }
      const reports = syncRes.reports ?? [];
      const syncErrors = reports.flatMap((r) => (r.errors ?? []).map((e) => `${r.source === "qq" ? "QQ" : r.source === "wechat" ? "微信" : r.source}: ${e}`));
      const perSourceSummary = reports
        .filter((r) => r.source === "qq" || r.source === "wechat")
        .map((r) => `${r.source === "qq" ? "QQ" : "微信"} +${Number(r.added || 0)} 条`)
        .join(" / ");
      const addedTotal = reports.reduce((sum, r) => sum + Number(r.added || 0), 0);
      appendProcessStep(
        syncErrors.length > 0 && addedTotal === 0 ? "error" : "ok",
        `双端全量采集完成（${perSourceSummary || `共 ${addedTotal} 条`}）`,
        syncErrors.length > 0 ? `部分提示：${syncErrors.join("; ")}` : undefined,
      );

      setPipelineProgress({ stage: `读取近 ${RECENT_DAYS} 天全量会话消息…`, percent: 58, active: true, tone: "normal" });
      let afterId = 0;
      let hasMore = true;
      const MAX_TOTAL_MESSAGES = 100000;
      while (hasMore && rawSnippets.length < MAX_TOTAL_MESSAGES) {
        const batchRes = await callInfohub<{
          items: Array<{
            id: number;
            conversationId: number;
            source: string;
            convName: string;
            ts: number;
            senderName?: string;
            isSelf?: boolean;
            content: string;
          }>;
          hasMore: boolean;
          nextAfterId: number;
        }>("messages.recent", {
          sinceDays: RECENT_DAYS,
          afterId,
          limit: 2000,
        });
        const items = batchRes.items ?? [];
        for (const m of items) {
          if (!m.content?.trim()) continue;
          rawSnippets.push({
            source: m.source === "qq" ? "qq" : "wechat",
            originLabel: `${String(m.source || "wechat").toUpperCase()} · ${m.convName || "会话"}`,
            tsSec: m.ts,
            text: m.content,
            conversationId: m.conversationId,
            senderName: m.senderName,
            isSelf: m.isSelf,
          });
        }
        hasMore = Boolean(batchRes.hasMore) && items.length > 0 && batchRes.nextAfterId > afterId;
        afterId = batchRes.nextAfterId;
      }

      if (rawSnippets.length === 0 && syncErrors.length > 0) {
        throw new Error(`采集失败：${syncErrors[0]}`);
      }
      if (rawSnippets.length === 0) {
        appendProcessStep("ok", "近 30 天暂无新聊天消息", "请确认 QQ/微信已在电脑端登录运行");
        setPipelineProgress({ stage: "近 30 天暂无新聊天消息（请确认 QQ/微信已登录）", percent: 100, active: false, tone: "normal" });
        if (!silent) {
          useBlueprintStore.getState().pushNotice("近 30 天未采到消息，请确认 QQ/微信已在电脑端登录运行", "quiet");
        }
        return;
      }

      const maxSnippetTs = rawSnippets.reduce((max, s) => (s.tsSec > max ? s.tsSec : max), 0);
      const targetSnippets = isIncremental
        ? rawSnippets.filter((s) => s.tsSec > prevCursorTs - 300)
        : rawSnippets;

      if (isIncremental && targetSnippets.length === 0) {
        appendProcessStep("ok", "增量检查：暂无新增聊天消息", "已跳过大模型调用，零 Token 消耗");
        setLastSyncedLabel(new Date().toLocaleTimeString());
        setPipelineProgress({ stage: "暂无新增消息（增量同步完成）", percent: 100, active: false, tone: "normal" });
        return;
      }

      const qqCount = targetSnippets.filter((s) => s.source === "qq").length;
      const wechatCount = targetSnippets.filter((s) => s.source === "wechat").length;
      appendProcessStep(
        "running",
        `${isIncremental ? "增量" : "全量"}强清洗并送入识别模型 (${modelId})`,
        `QQ ${qqCount} 条 + 微信 ${wechatCount} 条 = 共 ${targetSnippets.length} 条${isIncremental ? `（自上次游标筛选，原全量 ${rawSnippets.length} 条）` : ""}`,
      );
      setPipelineProgress({
        stage: `本地强清洗（QQ ${qqCount} + 微信 ${wechatCount}）并由大模型识别…`,
        percent: 70,
        active: true,
        tone: "normal",
      });
      const recentCutoffKey = shiftDateKey(toLocalDateKey(Date.now()), -7);
      const existingSchedules = useScheduleStore
        .getState()
        .events.filter((ev) => ev.scope === "personal" && toLocalDateKey(ev.startAtMs) >= recentCutoffKey)
        .sort((a, b) => b.startAtMs - a.startAtMs)
        .map((ev) => ({
          dateKey: toLocalDateKey(ev.startAtMs),
          timeStr: ev.allDay ? "全天" : formatClock(ev.startAtMs),
          title: ev.title,
          summary: ev.summary,
          kind: ev.kind,
          category: ev.category,
          involvement: ev.involvement,
          assignee: ev.assignee,
          status: ev.status,
          originLabel: ev.originLabel,
        }));
      const userProfile = useUserProfileStore.getState().profile;
      const logs = await extractSchedulesWithLlm(targetSnippets, {
        baseUrl: llmState.gateway.baseUrl,
        apiKey: llmState.gateway.key,
        model: modelId,
        userProfile,
        existingSchedules,
        onTrace: (ev) => {
          if (ev.stage === "prompt_ready") {
            const batchLabel =
              (ev.batchCount ?? 1) <= 1 ? "单次全量上下文识别" : `分 ${ev.batchCount} 批并发识别`;
            const filterDetail =
              ev.originalCount !== undefined
                ? `强清洗：原始 ${ev.originalCount} 条 → 有效 ${ev.messageCount} 条（${batchLabel}，已附带 ${existingSchedules.length} 条已有日志参考）`
                : `${ev.messageCount} 条消息（${batchLabel}）`;
            appendProcessStep("running", `正在使用 ${ev.model} 识别日程`, filterDetail);
            setPipelineProgress({
              stage: (ev.batchCount ?? 1) <= 1 ? "日程识别中（全量上下文分析）…" : `日程识别中（0/${ev.batchCount} 批）…`,
              percent: 74,
              active: true,
              tone: "normal",
            });
          } else if (ev.stage === "batch_progress") {
            const pct = Math.round(74 + (ev.completed / Math.max(1, ev.total)) * 17);
            setPipelineProgress({
              stage:
                ev.total <= 1
                  ? "日程识别完成，正在校验与去重…"
                  : `日程识别中（${ev.completed}/${ev.total} 批${ev.failed > 0 ? `，${ev.failed} 批超时跳过` : ""}）…`,
              percent: Math.min(91, pct),
              active: true,
              tone: "normal",
            });
          } else if (ev.stage === "response_received") {
            appendProcessStep("ok", `日程识别完成 (${ev.durationMs}ms)`);
          } else if (ev.stage === "parsed") {
            appendProcessStep("ok", `提取出 ${ev.count} 条候选日程`, ev.titles.join("、") || "无新增日程");
          }
        },
      });
      setPipelineProgress({ stage: "写入时间轴待确认收件箱…", percent: 92, active: true, tone: "normal" });
      const { added } = useScheduleStore.getState().ingestExtractedLogs(logs);
      if (maxSnippetTs > 0) {
        useScheduleStore.getState().setLastSyncCursorTs(maxSnippetTs);
      }
      appendProcessStep("ok", `已放入时间轴待确认（新增 ${added} / 共 ${logs.length} 条）`, "不污染看板，确认后落入时间轴");
      setLastSyncedLabel(new Date().toLocaleTimeString());
      setPipelineProgress({ stage: `识别完成（${logs.length} 条，新增 ${added} 条待确认）`, percent: 100, active: false, tone: "normal" });
      if (silent && added > 0) {
        useBlueprintStore.getState().pushNotice(`后台同步发现 ${added} 条新待确认日程`, "quiet");
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : "大模型日程识别失败";
      appendProcessStep("error", "执行失败", msg);
      setPipelineProgress({ stage: msg, percent: 100, active: false, tone: "error" });
      if (!silent) {
        useBlueprintStore.getState().pushNotice(msg, "conflict");
      }
    } finally {
      rawSnippets = [];
      if (isInfohubAvailable()) {
        try {
          const { callInfohub } = await import("../../lib/infohub/client.js");
          await callInfohub("archive.purge", {});
          appendProcessStep("ok", "阅后即焚：已彻底销毁临时聊天库与缓存");
        } catch {
          /* 忽略清理失败 */
        }
      }
      setSyncingLogs(false);
    }
  }, [appendProcessStep, setLastSyncedLabel, setLlmTrace, setPipelineProgress, setSyncingLogs, startProcessSession]);

  // 后台定时静默增量同步（支持每 15 / 30 / 60 分钟，或每天指定时刻）
  const lastDailySyncDateRef = useRef<string>("");
  useEffect(() => {
    if (autoSyncIntervalMin === 0 || !isInfohubAvailable()) return;
    if (autoSyncIntervalMin === -1) {
      const target = /^\d{1,2}:\d{2}$/.test(autoSyncDailyTime) ? autoSyncDailyTime.padStart(5, "0") : "09:00";
      const checkDaily = () => {
        const nowDate = new Date();
        const today = toLocalDateKey(nowDate.getTime());
        const clock = formatClock(nowDate.getTime());
        if (clock === target && lastDailySyncDateRef.current !== today) {
          lastDailySyncDateRef.current = today;
          void handleSyncRecentSchedules({ silent: true });
        }
      };
      const timer = window.setInterval(checkDaily, 30_000);
      return () => window.clearInterval(timer);
    }
    const ms = autoSyncIntervalMin * 60_000;
    const timer = window.setInterval(() => {
      void handleSyncRecentSchedules({ silent: true });
    }, ms);
    return () => window.clearInterval(timer);
  }, [autoSyncIntervalMin, autoSyncDailyTime, handleSyncRecentSchedules]);

  const handleImportTimetable = useCallback(async (raw: string) => {
    if (!isInfohubAvailable()) {
      useBlueprintStore.getState().pushNotice("课表解析桥接仅在桌面端可用", "quiet");
      return;
    }
    setPipelineProgress({ stage: "解析课表与单双周…", percent: 25, active: true, tone: "normal" });
    try {
      const imported = await importTimetable(raw, "auto");
      setPipelineProgress({ stage: "展开课程时间锚点…", percent: 65, active: true, tone: "normal" });
      const expanded = await expandTimetable({
        courses: imported.courses,
        semesterStartMonday: new Date().toISOString().slice(0, 10),
        targetWeek: 1,
      });
      useScheduleStore.getState().ingestTimetableSlots(expanded.slots);
      setPipelineProgress({ stage: `已导入 ${expanded.slots.length} 节课程至极简时间轴`, percent: 100, active: false, tone: "normal" });
      useBlueprintStore.getState().pushNotice(`已导入 ${expanded.slots.length} 节课程到时间轴`, "quiet");
    } catch (err) {
      const msg = err instanceof Error ? err.message : "课表导入失败";
      setPipelineProgress({ stage: msg, percent: 100, active: false, tone: "error" });
      useBlueprintStore.getState().pushNotice(msg, "conflict");
    }
  }, [setPipelineProgress]);

  const handleSendScheduleToBoard = useCallback(async (ev: TimelineEvent) => {
    const bp = useBlueprintStore.getState();
    const durationMin = Math.max(15, Math.round((ev.endAtMs - ev.startAtMs) / 60_000));
    const meta = encodeScheduleMeta(undefined, {
      source: ev.source === "team" ? "manual" : ev.source,
      kind: ev.kind,
      startAtMs: ev.startAtMs,
      endAtMs: ev.endAtMs,
      deadlineAtMs: ev.kind === "deadline" ? ev.startAtMs : undefined,
      durationMin,
      priority: ev.priority,
      splittable: ev.kind === "flexible_task",
      locked: ev.kind === "fixed_event" || ev.kind === "course_anchor",
      originLabel: ev.originLabel,
      logSummary: ev.summary,
      userEdited: true,
    });
    const offset = bp.nodes.length;
    const created = await bp.createNode({
      kind: "work",
      title: ev.title,
      summary: ev.summary || ev.originLabel,
      dueLabel: formatTimeRangeBadge(ev.startAtMs, ev.endAtMs),
      x: 160 + (offset % 4) * 320,
      y: 180 + Math.floor(offset / 4) * 200,
      meta,
    });
    if (created) {
      useScheduleStore.getState().markLinkedNode(ev.id, created.id);
      bp.pushNotice(`已将「${ev.title}」转入当前看板拆解`, "quiet");
    }
  }, []);

  useEffect(() => {
    const onScheduleDropped = () => closeMenuSmooth();
    window.addEventListener("heming:schedule-card-dropped", onScheduleDropped);
    return () => window.removeEventListener("heming:schedule-card-dropped", onScheduleDropped);
  }, [closeMenuSmooth]);

  const createPersonalBoard = () => {
    const trimmed = newBoardName.trim();
    if (!trimmed) return;
    void useBlueprintStore.getState().createPersonalBoard(trimmed);
    setNewBoardName("");
    closeMenuSmooth();
  };

  const createTeamSubBoard = async () => {
    const trimmed = newTeamBoardName.trim();
    if (!trimmed) return;
    setNewTeamBoardName("");
    await useBlueprintStore.getState().createTeamBoard?.(trimmed);
  };

  const activeTeamMeta = useMemo(
    () => (activeBoardScope === "team" ? effectiveTeams.find((t) => t.id === teamId) ?? null : null),
    [activeBoardScope, effectiveTeams, teamId],
  );
  const activeTeamBoard = useMemo(
    () => (activeBoardScope === "team" ? teamBoards.find((b) => b.id === activeBoardId) ?? null : null),
    [activeBoardId, activeBoardScope, teamBoards],
  );
  const canInviteToActiveTeam = Boolean(
    activeBoardScope === "team" &&
      !localOnly &&
      currentUserId &&
      activeTeamMeta?.ownerId === currentUserId,
  );
  const sortedFriendsForIsland = useMemo(
    () =>
      [...socialFriends].sort(
        (a, b) =>
          Number(Boolean(b.online)) - Number(Boolean(a.online)) ||
          (a.displayName || a.username).localeCompare(b.displayName || b.username, "zh-Hans-CN"),
      ),
    [socialFriends],
  );

  const inviteFriendFromIsland = async (friend: FriendDTO) => {
    if (!teamId || activeBoardScope !== "team") return;
    setIslandBusyId(friend.userId);
    try {
      await friendsApi.inviteToTeam(teamId, friend.userId);
      useBlueprintStore.getState().pushNotice(`已邀请 ${friend.displayName} 加入「${teamName}」`, "quiet");
      await Promise.all([
        useSocialStore.getState().refreshAll(),
        useBlueprintStore.getState().refreshMembers?.(),
      ]);
    } catch (err) {
      useBlueprintStore.getState().pushNotice(err instanceof Error ? err.message : "邀请入队失败", "quiet");
    } finally {
      setIslandBusyId(null);
    }
  };

  const reviewRequestFromIsland = async (req: FriendRequestDTO, decision: "accept" | "reject") => {
    setIslandBusyId(req.id);
    try {
      await friendsApi.review(req.id, decision);
      useBlueprintStore.getState().pushNotice(
        decision === "accept" ? `已同意 ${req.fromDisplayName} 的好友申请` : `已拒绝 ${req.fromDisplayName} 的申请`,
        "quiet",
      );
      await useSocialStore.getState().refreshFriendsAndRequests();
      window.dispatchEvent(new CustomEvent("heming:social-updated"));
    } catch {
      useBlueprintStore.getState().pushNotice("处理好友申请失败，稍后再试", "quiet");
    } finally {
      setIslandBusyId(null);
    }
  };

  const jumpToMemberBoard = async (memberUserId: string, targetBoardId?: string) => {
    const bp = useBlueprintStore.getState();
    if (targetBoardId && targetBoardId !== activeBoardId) {
      await bp.switchTeamBoard?.(targetBoardId);
    }
    bp.setFollowedUser(followedUserId === memberUserId ? null : memberUserId);
  };

  if (!preferences.enabledInApp) return null;

  const primary = snapshot.primary;
  const pillDisplayName =
    presence.kind === "team"
      ? activeTeamBoard && !activeTeamBoard.isDefault
        ? `${presence.spaceName} / ${activeTeamBoard.name}`
        : presence.spaceName
      : presence.spaceName;

  return (
    <div
      ref={containerRef}
      className="island-slot"
      data-testid="dynamic-island"
      data-presentation={snapshot.presentation}
      data-closing={closing ? "true" : undefined}
      data-theme={snapshot.theme}
      data-motion={preferences.motionStyle}
      onPointerEnter={handlePointerEnter}
      onPointerLeave={handlePointerLeave}
    >
      <div ref={clusterRef} className="island-cluster">
        {primary === null ? (
          <div className="island-tri-group" data-testid="island-tri">
            {/* 左岛：团队协作与多看板中枢 */}
            <button
              type="button"
              className={`island island-tri-pill island-tri-pill--board${hoverHint ? " is-hover-hint" : ""}`}
              data-testid="island-dormant"
              style={{ width: `${Math.min(340, Math.max(204, pillDisplayName.length * 13 + 128))}px` }}
              aria-expanded={menuMode === "boards" && !menuClosing}
              aria-label={`${presence.kind === "team" ? "团队空间" : "个人看板"} ${pillDisplayName}，${presence.cardCount} 张卡，点击打开团队与看板面板`}
              onClick={() => toggleMenu("boards")}
            >
              {presence.kind === "team" ? (
                <span className="island-dot island-dot--ok" aria-hidden="true" />
              ) : (
                <BoardIcon />
              )}
              <span className="island-tri-board-name">
                {presence.kind === "team" ? `团队 · ${pillDisplayName}` : `个人 · ${pillDisplayName}`}
              </span>
              <span className="island-pill-badge">
                {presence.kind === "team" ? `${presence.onlineCount} 在线` : `${presence.cardCount} 卡`}
              </span>
              {presence.kind === "team" && todayTeamFreeCount > 0 ? (
                <span className="island-pill-badge island-pill-badge--ok" title="今日团队全员共同空闲时段">
                  空闲 {todayTeamFreeCount}
                </span>
              ) : null}
              {socialIncoming.length > 0 ? (
                <span className="island-pill-badge island-pill-badge--accent" title="待处理好友申请">
                  +{socialIncoming.length}
                </span>
              ) : null}
            </button>

            {/* 中岛（C 位）：实时日程与极简时间轴 */}
            <button
              type="button"
              className={`island island-tri-pill island-tri-pill--schedule${hoverHint ? " is-hover-hint" : ""}${nextUpcoming && nextUpcoming.minutesUntil <= 30 ? " is-soon" : ""}`}
              data-testid="island-seg-schedule"
              aria-expanded={menuMode === "schedule" && !menuClosing}
              aria-label="极简时间轴日程与近30天同步"
              onClick={() => toggleMenu("schedule")}
            >
              {pipelineProgress?.active ? (
                <span className="island-spin" aria-hidden="true" />
              ) : nextUpcoming ? (
                <span
                  className={`island-dot island-dot--${nextUpcoming.ongoing || nextUpcoming.minutesUntil <= 30 ? "accent" : "ok"}`}
                  aria-hidden="true"
                />
              ) : (
                <CalendarIcon />
              )}
              <span className="island-tri-schedule-label">
                {pipelineProgress?.active
                  ? `同步识别中 ${pipelineProgress.percent}%`
                  : nextUpcoming
                    ? `${formatClock(nextUpcoming.event.startAtMs)} ${nextUpcoming.event.title}`
                    : "日程 · 时间轴"}
              </span>
              {!pipelineProgress?.active && nextUpcoming ? (
                <span className="island-pill-badge island-pill-badge--accent">
                  {nextUpcoming.ongoing ? "进行中" : nextUpcoming.minutesUntil < 60 ? `${nextUpcoming.minutesUntil}m` : `${Math.round(nextUpcoming.minutesUntil / 60)}h`}
                </span>
              ) : !pipelineProgress?.active ? (
                <span className="island-pill-badge">
                  {todayScheduleCount > 0 ? `今日 ${todayScheduleCount}` : "空闲"}
                </span>
              ) : null}
              {pendingScheduleCount > 0 ? (
                <span className="island-pill-badge island-pill-badge--warn">+{pendingScheduleCount}</span>
              ) : null}
            </button>

            {/* 右岛：独立快捷联动（知识库、模型、开放平台与系统设置） */}
            <button
              type="button"
              className={`island island-tri-pill island-tri-pill--control${hoverHint ? " is-hover-hint" : ""}`}
              data-testid="island-seg-integrations"
              aria-expanded={menuMode === "integrations" && !menuClosing}
              aria-label="快捷联动与系统设置"
              onClick={() => toggleMenu("integrations")}
            >
              <GridSparkIcon />
              <span>快捷联动</span>
            </button>
          </div>
        ) : expanded ? (
          <IslandExpandedView
            snapshot={snapshot}
            now={now}
            panelRef={panelRef}
            onClose={() => close(true)}
            onAction={handleAction}
          />
        ) : (
          <>
            <DynamicIslandPill
              snapshot={snapshot}
              now={now}
              presence={presence}
              hoverHint={hoverHint}
              onOpen={open}
              expanded={expanded}
            />
            {snapshot.secondary !== null ? (
              <IslandSecondaryPill
                activity={snapshot.secondary}
                onOpen={() => handleSecondaryOpen(snapshot.secondary as IslandActivity)}
              />
            ) : null}
          </>
        )}
      </div>

      {/* 跨看板传递投放槽（拖卡靠近顶部或点击卡片 ↗ 时弹出） */}
      {transferDrag ? (
        <div className="island-panel island-transfer-panel" role="region" aria-label="跨看板传递">
          <div className="island-panel-head">
            <span>
              {transferDrag.shiftKey ? "松手移动到…" : "松手复制到…"}
              {transferDrag.kind === "frame" ? ` · ${transferDrag.title}（${transferDrag.cardCount} 卡）` : ""}
            </span>
            <small>默认保留本面板 · 按住 Shift 改为移动</small>
          </div>
          <div className="island-drop-grid">
            {transferDrag.kind === "card" ? (() => {
              const todayKey = toLocalDateKey(now);
              const tomorrowKey = shiftDateKey(todayKey, 1);
              const scheduleSlots: Array<{ dateKey: string; label: string }> = [
                { dateKey: todayKey, label: "排入今天日程" },
                { dateKey: tomorrowKey, label: "排入明天日程" },
              ];
              if (selectedScheduleDateKey && selectedScheduleDateKey !== todayKey && selectedScheduleDateKey !== tomorrowKey) {
                scheduleSlots.push({ dateKey: selectedScheduleDateKey, label: `排入 ${selectedScheduleDateKey.slice(5)} 日程` });
              }
              return scheduleSlots.map((slot) => (
                <button
                  key={`sched-${slot.dateKey}`}
                  type="button"
                  className="island-drop-slot"
                  data-schedule-drop-date={slot.dateKey}
                  onClick={() => {
                    scheduleCardToDate(transferDrag.nodeId, slot.dateKey);
                    setTransferDrag(null);
                  }}
                >
                  <span>📅 {slot.label}</span>
                  <small>时间轴</small>
                </button>
              ));
            })() : null}
            {activeBoardScope === "team" && !localOnly && teamBoards.length > 0
              ? teamBoards.map((board) => {
                  const disabled = activeBoardId === board.id;
                  return (
                    <button
                      key={`tb-${board.id}`}
                      type="button"
                      className="island-drop-slot"
                      data-board-drop-id={teamId}
                      data-board-drop-subboard-id={board.id}
                      data-board-drop-scope="team"
                      data-board-drop-name={`${teamName} · ${board.name}`}
                      disabled={disabled}
                      onClick={() =>
                        transferCurrentToBoard({
                          scope: "team",
                          id: teamId,
                          boardId: board.id,
                          name: `${teamName} · ${board.name}`,
                        })
                      }
                    >
                      <span>{board.name}</span>
                      <small>{disabled ? "当前子看板" : `${teamName}`}</small>
                    </button>
                  );
                })
              : null}
            {personalBoards.map((board) => {
              const disabled = activeBoardScope === "personal" && activeBoardId === board.id;
              return (
                <button
                  key={board.id}
                  type="button"
                  className="island-drop-slot"
                  data-board-drop-id={board.id}
                  data-board-drop-scope="personal"
                  data-board-drop-name={board.name}
                  disabled={disabled}
                  onClick={() => transferCurrentToBoard({ scope: "personal", id: board.id, name: board.name })}
                >
                  <span>{board.name}</span>
                  <small>{disabled ? "当前" : "个人"}</small>
                </button>
              );
            })}
            {effectiveTeams
              .filter((team) => !(activeBoardScope === "team" && !localOnly && teamBoards.length > 0 && team.id === teamId))
              .map((team) => {
                const disabled = activeBoardScope === "team" && teamId === team.id;
                return (
                  <button
                    key={team.id}
                    type="button"
                    className="island-drop-slot"
                    data-board-drop-id={team.id}
                    data-board-drop-scope="team"
                    data-board-drop-name={team.name}
                    disabled={disabled}
                    onClick={() => transferCurrentToBoard({ scope: "team", id: team.id, name: team.name })}
                  >
                    <span>{team.name}</span>
                    <small>{disabled ? "当前" : "团队"}</small>
                  </button>
                );
              })}
          </div>
        </div>
      ) : null}

      {fileTransferDrag ? (
        <div className="island-panel island-transfer-panel" role="region" aria-label="文件跨看板传递">
          <div className="island-panel-head">
            <span>把「{fileTransferDrag.name}」复制到…</span>
            <small>文件保存在云端，原资料袋会保留</small>
          </div>
          <div className="island-drop-grid">
            {activeBoardScope === "team" && !localOnly && teamBoards.length > 0
              ? teamBoards.map((board) => {
                  const disabled = activeBoardId === board.id;
                  return (
                    <button
                      key={`file-tb-${board.id}`}
                      type="button"
                      className="island-drop-slot"
                      disabled={disabled}
                      onDragOver={(event) => {
                        event.preventDefault();
                        if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
                      }}
                      onDrop={(event) => {
                        event.preventDefault();
                        event.stopPropagation();
                        void useBlueprintStore.getState().createFileCardOnBoard(fileTransferDrag, {
                          scope: "team",
                          id: teamId,
                          boardId: board.id,
                          name: `${teamName} · ${board.name}`,
                        });
                        setFileTransferDrag(null);
                      }}
                    >
                      <span>{board.name}</span>
                      <small>{disabled ? "当前子看板" : `${teamName}`}</small>
                    </button>
                  );
                })
              : null}
            {personalBoards.map((board) => {
              const disabled = activeBoardScope === "personal" && activeBoardId === board.id;
              return (
                <button
                  key={`file-${board.id}`}
                  type="button"
                  className="island-drop-slot"
                  disabled={disabled}
                  onDragOver={(event) => {
                    event.preventDefault();
                    if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
                  }}
                  onDrop={(event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    void useBlueprintStore.getState().createFileCardOnBoard(fileTransferDrag, { scope: "personal", id: board.id, name: board.name });
                    setFileTransferDrag(null);
                  }}
                >
                  <span>{board.name}</span>
                  <small>{disabled ? "当前" : "个人"}</small>
                </button>
              );
            })}
            {effectiveTeams
              .filter((team) => !(activeBoardScope === "team" && !localOnly && teamBoards.length > 0 && team.id === teamId))
              .map((team) => {
                const disabled = activeBoardScope === "team" && teamId === team.id;
                return (
                  <button
                    key={`file-${team.id}`}
                    type="button"
                    className="island-drop-slot"
                    disabled={disabled}
                    onDragOver={(event) => {
                      event.preventDefault();
                      if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
                    }}
                    onDrop={(event) => {
                      event.preventDefault();
                      event.stopPropagation();
                      void useBlueprintStore.getState().createFileCardOnBoard(fileTransferDrag, { scope: "team", id: team.id, name: team.name });
                      setFileTransferDrag(null);
                    }}
                  >
                    <span>{team.name}</span>
                    <small>{disabled ? "当前" : "团队"}</small>
                  </button>
                );
              })}
          </div>
        </div>
      ) : null}

      {/* 中岛面板：日程时间轴 */}
      {!expanded && !transferDrag && menuMode === "schedule" ? (
        <div
          className={`island-panel island-panel--rich island-panel--timeline${menuClosing ? " is-closing" : ""}`}
          role="dialog"
          aria-label="极简时间轴日程"
        >
          <IslandTimelinePanel
            activeScope={activeBoardScope}
            activeTeamId={activeBoardId}
            activeTeamName={teamName || presence.spaceName}
            nowMs={now}
            syncing={syncingLogs}
            lastSyncedLabel={lastSyncedLabel}
            pipelineProgress={pipelineProgress}
            processModalOpen={processModalOpen}
            processStepsCount={processStepsCount}
            onSyncRecent={handleSyncRecentSchedules}
            onImportTimetable={handleImportTimetable}
            onOpenTimetableModal={() => {
              closeMenuSmooth();
              setTimetableModalOpen(true);
            }}
            onOpenProcessModal={() => setProcessModalOpen(true)}
            onSendToBoard={handleSendScheduleToBoard}
          />
        </div>
      ) : null}

      {/* 左岛面板：团队协作中枢（工作空间 + 团队内多看板 + 成员聚光/印章/所在板 + 好友系统联动） */}
      {!expanded && !transferDrag && menuMode === "boards" ? (
        <div
          className={`island-panel island-panel--rich island-panel--team${menuClosing ? " is-closing" : ""}`}
          data-testid="island-board-panel"
          role="dialog"
          aria-label="切换工作空间与团队协作"
        >
          <div className="island-panel-hero">
            <div style={{ minWidth: 0, flex: 1 }}>
              <div className="island-panel-eyebrow">
                {activeBoardScope === "team"
                  ? `团队协作空间 · ${teamBoards.length || 1} 块看板`
                  : `个人工作空间 · ${personalBoards.length} 块看板`}
              </div>
              <div className="island-panel-heading">
                {activeBoardScope === "team" ? teamName : presence.spaceName}
                {activeBoardScope === "team" && activeTeamBoard && !activeTeamBoard.isDefault
                  ? ` / ${activeTeamBoard.name}`
                  : ""}
              </div>
              {activeBoardScope === "team" && activeTeamMeta?.goal?.trim() ? (
                <div className="island-panel-sub" title={activeTeamMeta.goal.trim()}>
                  目标：{activeTeamMeta.goal.trim()}
                </div>
              ) : null}
              <div className="island-panel-metrics">
                {activeBoardScope === "team" ? (
                  <span className="island-metric-pill island-metric-pill--ok">
                    <i className="island-dot island-dot--ok" aria-hidden="true" />
                    在线 {presence.onlineCount}/{presence.memberCount}
                  </span>
                ) : (
                  <span className="island-metric-pill">私密草稿</span>
                )}
                <span className="island-metric-pill tabular-nums">{nodes.length} 张卡</span>
                <span className="island-metric-pill tabular-nums">{wires.length} 条线</span>
                {activeBoardScope === "team" && presence.pendingSeals > 0 ? (
                  <span className="island-metric-pill island-metric-pill--accent tabular-nums">
                    {presence.pendingSeals} 待落印
                  </span>
                ) : null}
              </div>
            </div>
            <button
              type="button"
              className="island-hero-action"
              data-island-entry="团队与好友"
              onClick={() => {
                closeMenuSmooth();
                useBlueprintStore.getState().openModal("team");
              }}
            >
              管理团队与好友
              {socialIncoming.length > 0 ? ` (${socialIncoming.length})` : ""}
            </button>
          </div>

          <div className="island-team-grid">
            {/* 左列：团队内多看板 + 个人看板 + 我的团队切换 */}
            <div className="island-team-col">
              {activeBoardScope === "team" && teamBoards.length > 0 ? (
                <div className="island-panel-section">
                  <div className="island-panel-title">
                    <span>「{teamName}」团队看板（{teamBoards.length}）</span>
                  </div>
                  <div className="island-board-list">
                    {teamBoards.map((board) => {
                      const active = activeBoardId === board.id;
                      const hereMembers = effectiveMembers.filter((m) => {
                        if (!m.online) return false;
                        const c = collaborators[m.userId];
                        if (c?.boardId) return c.boardId === board.id;
                        return board.isDefault;
                      });
                      return (
                        <div key={board.id} className={`island-board-row${active ? " is-active" : ""}`}>
                          <button
                            type="button"
                            className={`island-board-item${active ? " is-active" : ""}`}
                            onClick={() => {
                              void useBlueprintStore.getState().switchTeamBoard?.(board.id);
                              closeMenuSmooth();
                            }}
                          >
                            <span style={{ display: "inline-flex", alignItems: "center", gap: 6, minWidth: 0 }}>
                              <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{board.name}</span>
                              {board.isDefault ? <em className="island-mini-tag">默认</em> : null}
                            </span>
                            <span style={{ display: "inline-flex", alignItems: "center", gap: 6, flex: "none" }}>
                              {hereMembers.length > 0 ? (
                                <span className="island-mini-avatars" title={hereMembers.map((m) => m.displayName).join("、")}>
                                  {hereMembers.slice(0, 3).map((m) => (
                                    <i key={m.userId}>{m.displayName.slice(0, 1)}</i>
                                  ))}
                                </span>
                              ) : null}
                              <small>{active ? "当前" : `${board.cardCount} 卡`}</small>
                            </span>
                          </button>
                          {!board.isDefault && !localOnly ? (
                            <button
                              type="button"
                              className="island-board-del"
                              aria-label={`删除团队看板 ${board.name}`}
                              title="删除团队子看板"
                              onClick={() => void useBlueprintStore.getState().deleteTeamBoard?.(board.id)}
                            >
                              ×
                            </button>
                          ) : null}
                        </div>
                      );
                    })}
                  </div>
                  {!localOnly ? (
                    <div className="island-new-board">
                      <input
                        type="text"
                        value={newTeamBoardName}
                        placeholder="在当前团队下新建子看板…"
                        onChange={(event) => setNewTeamBoardName(event.target.value)}
                        onKeyDown={(event) => {
                          if (event.key === "Enter") {
                            event.preventDefault();
                            void createTeamSubBoard();
                          }
                        }}
                      />
                      <button type="button" onClick={() => void createTeamSubBoard()}>
                        新建
                      </button>
                    </div>
                  ) : null}
                </div>
              ) : null}

              <div className="island-panel-section">
                <div className="island-panel-title">
                  <span>个人看板（{personalBoards.length}）</span>
                  {activeBoardScope === "personal" ? (
                    <span className="island-panel-title-hint">当前所在</span>
                  ) : null}
                </div>
                <div className="island-board-list">
                  {personalBoards.map((board) => {
                    const active = activeBoardScope === "personal" && activeBoardId === board.id;
                    const locked = Boolean(board.isDefault || board.isSystemBuiltIn);
                    return (
                      <div key={board.id} className={`island-board-row${active ? " is-active" : ""}`}>
                        <button
                          type="button"
                          className={`island-board-item${active ? " is-active" : ""}`}
                          onClick={() => {
                            void useBlueprintStore.getState().switchPersonalBoard(board.id);
                            closeMenuSmooth();
                          }}
                        >
                          <span className="island-board-item-name">{board.name}</span>
                          <span className="island-board-item-right">
                            {active ? <em className="island-mini-tag">当前</em> : null}
                            {board.isSystemBuiltIn ? <small>内置</small> : active ? <small>{nodes.length} 卡</small> : null}
                          </span>
                        </button>
                        {!locked ? (
                          <button
                            type="button"
                            className="island-board-del"
                            aria-label={`删除个人看板 ${board.name}`}
                            title="删除看板"
                            onClick={() => void useBlueprintStore.getState().deletePersonalBoard(board.id)}
                          >
                            ×
                          </button>
                        ) : null}
                      </div>
                    );
                  })}
                </div>
                <div className="island-new-board">
                  <input
                    type="text"
                    value={newBoardName}
                    placeholder="新建个人看板名称…"
                    onChange={(event) => setNewBoardName(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter") {
                        event.preventDefault();
                        createPersonalBoard();
                      }
                    }}
                  />
                  <button type="button" onClick={createPersonalBoard}>
                    创建
                  </button>
                </div>
              </div>

              <div className="island-panel-section">
                <div className="island-panel-title">
                  <span>我的团队（{effectiveTeams.length}）</span>
                </div>
                {effectiveTeams.length > 3 ? (
                  <div className="island-team-search">
                    <input
                      type="text"
                      value={teamSearch}
                      placeholder="搜索团队名称快速切换…"
                      onChange={(event) => setTeamSearch(event.target.value)}
                    />
                  </div>
                ) : null}
                {effectiveTeams.length === 0 ? (
                  <div className="island-empty-box">
                    <p className="island-panel-empty">还没有加入团队，创建一个团队即可邀请协作者同桌画图。</p>
                    <button
                      type="button"
                      className="island-empty-cta"
                      onClick={() => {
                        closeMenuSmooth();
                        useBlueprintStore.getState().openModal("team");
                      }}
                    >
                      创建或加入团队
                    </button>
                  </div>
                ) : (
                  <div className="island-board-list island-board-list--scroll">
                    {filteredTeams.map((team) => {
                      const active = activeBoardScope === "team" && teamId === team.id;
                      const snap = socialSnapshots[team.id];
                      const onlineTeamCount = snap ? snap.members.filter((m) => m.online).length : null;
                      const totalTeamCount = snap ? snap.members.length : null;
                      const palette = ["var(--v2-sage, #5a8f69)", "var(--v2-slate, #5b7896)", "var(--v2-amber, #c68a32)", "var(--v2-cinnabar, #b83a2d)"];
                      let hash = 0;
                      for (let i = 0; i < team.id.length; i += 1) hash = (hash * 31 + team.id.charCodeAt(i)) >>> 0;
                      const dotColor = palette[hash % palette.length];
                      return (
                        <button
                          key={team.id}
                          type="button"
                          className={`island-board-item${active ? " is-active" : ""}`}
                          onClick={() => {
                            void useBlueprintStore.getState().switchTeam(team.id);
                            closeMenuSmooth();
                          }}
                        >
                          <span style={{ display: "inline-flex", alignItems: "center", gap: 7, minWidth: 0 }}>
                            <span
                              aria-hidden="true"
                              style={{
                                width: 7,
                                height: 7,
                                borderRadius: "50%",
                                flex: "none",
                                background: dotColor,
                                boxShadow: `0 0 0 2px color-mix(in srgb, ${dotColor} 24%, transparent)`,
                              }}
                            />
                            <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{team.name}</span>
                          </span>
                          <small>
                            {onlineTeamCount !== null && totalTeamCount !== null
                              ? `${onlineTeamCount}/${totalTeamCount} 在线`
                              : active
                                ? "当前团队"
                                : "切换"}
                          </small>
                        </button>
                      );
                    })}
                    {filteredTeams.length === 0 ? (
                      <p className="island-panel-empty">没有匹配「{teamSearch}」的团队</p>
                    ) : null}
                  </div>
                )}
              </div>
            </div>

            {/* 右列：当前团队成员协作 + 在线好友系统联动 + 待处理好友申请 */}
            <div className="island-team-col island-team-col--collab">
              {presence.kind === "team" ? (
                <div className="island-panel-section">
                  <div className="island-panel-title">
                    <span>团队成员（{presence.onlineCount}/{effectiveMembers.length} 在线）</span>
                    <span className="island-panel-title-hint">点按聚光 · 拖头像贴印章</span>
                  </div>
                  {effectiveMembers.length === 0 ? (
                    <div className="island-empty-box">
                      <p className="island-panel-empty">当前团队暂无其他成员记录，可从下方好友列表直接邀入。</p>
                    </div>
                  ) : (
                    <div className="island-member-grid">
                      {effectiveMembers.map((member) => {
                        const lit = spotlightUserId === member.userId;
                        const isSelf = member.userId === currentUserId;
                        const activeCount = nodes.filter((n) => n.ownerId === member.userId && n.status !== "accepted").length;
                        const cursor = collaborators[member.userId];
                        const memberBoard = cursor?.boardId
                          ? teamBoards.find((b) => b.id === cursor.boardId)
                          : undefined;
                        const onOtherBoard = Boolean(
                          member.online && memberBoard && memberBoard.id !== activeBoardId,
                        );
                        return (
                          <div
                            key={member.userId}
                            className={`island-member-card${lit ? " is-lit" : ""}${member.online ? " is-online" : ""}`}
                            draggable
                            onDragStart={(event) =>
                              startStampDrag(event, {
                                id: member.userId,
                                name: member.displayName,
                                kind: "human",
                                avatarText: member.displayName.trim().slice(0, 1) || "人",
                              })
                            }
                          >
                            <button
                              type="button"
                              className="island-member-hit"
                              onClick={() =>
                                useBlueprintStore.getState().setSpotlight(lit ? null : member.userId)
                              }
                            >
                              <span className="island-member-avatar" data-online={member.online ? "true" : "false"}>
                                {member.displayName.trim().slice(0, 1) || "人"}
                              </span>
                              <span className="island-member-info">
                                <span className="island-member-name-row">
                                  <strong>{member.displayName}</strong>
                                  {member.role === "owner" ? <em className="island-role-pill">队长</em> : null}
                                  {isSelf ? <em className="island-role-pill is-self">我</em> : null}
                                  {lit ? <em className="island-role-pill is-lit">聚光中</em> : null}
                                </span>
                                <small>
                                  {member.online ? "在线" : "离线"}
                                  {memberBoard ? ` · 在「${memberBoard.name}」` : ""}
                                  {` · 负责 ${activeCount} 卡`}
                                </small>
                              </span>
                            </button>
                            {member.online && !isSelf ? (
                              <button
                                type="button"
                                className={`island-member-jump${followedUserId === member.userId ? " is-following" : ""}`}
                                title={onOtherBoard ? `直达「${memberBoard!.name}」并跟随` : "跟随视角"}
                                onClick={() => void jumpToMemberBoard(member.userId, memberBoard?.id)}
                              >
                                {onOtherBoard ? "直达" : followedUserId === member.userId ? "跟随中" : "跟随"}
                              </button>
                            ) : null}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              ) : (
                <div className="island-panel-section">
                  <div className="island-panel-title">
                    <span>团队协同状态</span>
                    <span className="island-panel-title-hint">个人模式</span>
                  </div>
                  <div className="island-empty-box">
                    <p className="island-panel-empty">
                      {effectiveTeams.length > 0
                        ? `当前在个人私密画桌。你已加入 ${effectiveTeams.length} 个团队，切换到团队看板即可查看在线成员与协同进度。`
                        : "当前在个人私密画桌。创建或加入团队后，可与协作者同桌编辑、聚光定位与验收落印。"}
                    </p>
                    {effectiveTeams.length > 0 ? (
                      <button
                        type="button"
                        className="island-empty-cta"
                        onClick={() => {
                          void useBlueprintStore.getState().switchTeam(effectiveTeams[0].id);
                          closeMenuSmooth();
                        }}
                      >
                        进入「{effectiveTeams[0].name}」协作 →
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="island-empty-cta"
                        onClick={() => {
                          closeMenuSmooth();
                          useBlueprintStore.getState().openModal("team");
                        }}
                      >
                        创建或加入团队
                      </button>
                    )}
                  </div>
                </div>
              )}

              <div className="island-panel-section">
                <div className="island-panel-title">
                  <span>好友在线联动（{onlineFriendsList.length}/{socialFriends.length}）</span>
                  {activeBoardScope === "team" && teamName ? (
                    <span className="island-panel-title-hint">目标：「{teamName}」</span>
                  ) : null}
                </div>

                {socialIncoming.length > 0 ? (
                  <div className="island-friend-reqs">
                    {socialIncoming.slice(0, 3).map((req) => (
                      <div key={req.id} className="island-friend-req-row">
                        <span className="island-friend-req-text">
                          <strong>{req.fromDisplayName}</strong> 申请加你为好友
                        </span>
                        <span className="island-friend-req-ops">
                          <button
                            type="button"
                            className="island-tl-accept-btn"
                            disabled={islandBusyId === req.id}
                            onClick={() => void reviewRequestFromIsland(req, "accept")}
                          >
                            同意
                          </button>
                          <button
                            type="button"
                            className="island-tl-mini-btn"
                            disabled={islandBusyId === req.id}
                            onClick={() => void reviewRequestFromIsland(req, "reject")}
                          >
                            拒绝
                          </button>
                        </span>
                      </div>
                    ))}
                  </div>
                ) : null}

                {sortedFriendsForIsland.length === 0 ? (
                  <p className="island-panel-empty">
                    暂无好友，点右上角「管理团队与好友」搜索并添加协作者。
                  </p>
                ) : (
                  <div className="island-friend-list">
                    {sortedFriendsForIsland.slice(0, 6).map((friend) => {
                      const inCurrentTeam =
                        activeBoardScope === "team" &&
                        effectiveMembers.some((m) => m.userId === friend.userId);
                      const friendLabel = friend.displayName || friend.username;
                      return (
                        <div key={friend.userId} className="island-friend-row">
                          <span className="island-friend-main">
                            <span
                              className="island-friend-avatar"
                              data-online={friend.online ? "true" : "false"}
                              aria-hidden="true"
                            >
                              {friendLabel.trim().slice(0, 1) || "友"}
                            </span>
                            <span className="island-friend-text">
                              <span className="island-friend-name">{friendLabel}</span>
                              <small>{friend.online ? "在线" : "离线"}</small>
                            </span>
                          </span>
                          {activeBoardScope === "team" ? (
                            inCurrentTeam ? (
                              <span className="island-friend-state is-joined">已在队中</span>
                            ) : canInviteToActiveTeam ? (
                              <button
                                type="button"
                                className="island-tl-mini-btn"
                                disabled={islandBusyId === friend.userId}
                                onClick={() => void inviteFriendFromIsland(friend)}
                              >
                                {islandBusyId === friend.userId ? "邀请中…" : `邀入「${teamName}」`}
                              </button>
                            ) : (
                              <span className="island-friend-state">仅队长可邀</span>
                            )
                          ) : (
                            <span className="island-friend-state">
                              {friend.sharedTeamCount > 0 ? `同队 ${friend.sharedTeamCount} 个` : "好友"}
                            </span>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>
          </div>

          {availabilityTeams.length > 0 ? (
            <div className="island-panel-section island-avail-integrated">
              <div className="island-panel-title">
                <span>团队空闲时间表（各团队独立实时计算）</span>
                <span className="island-panel-title-hint">仅上传占用时段 · 不传日程内容</span>
              </div>
              <TeamAvailabilityPanel
                teams={availabilityTeams}
                activeTeamId={teamId}
                activeBoardScope={activeBoardScope}
                nowMs={now}
                onAfterCreateCard={closeMenuSmooth}
              />
            </div>
          ) : null}
        </div>
      ) : null}

      {/* 右岛面板：独立快捷联动（知识库、模型、开放平台与系统设置） */}
      {!expanded && !transferDrag && menuMode === "integrations" ? (
        <div
          className={`island-panel island-panel--rich island-panel--quick${menuClosing ? " is-closing" : ""}`}
          role="dialog"
          aria-label="快捷联动与系统设置"
        >
          <div className="island-panel-hero">
            <div>
              <div className="island-panel-eyebrow">快捷联动</div>
              <div className="island-panel-heading">知识、模型与外部连接</div>
            </div>
          </div>

          <div className="island-panel-section">
            <div className="island-int-grid">
              <button
                type="button"
                className="island-int-btn"
                data-island-entry="脉络知识库"
                onClick={() => {
                  closeMenuSmooth();
                  useBlueprintStore.getState().openOverlay("knowledge");
                }}
              >
                <strong>脉络知识库</strong>
                <small>团队云端共享知识</small>
              </button>
              <button
                type="button"
                className="island-int-btn"
                data-island-entry="API 设置"
                onClick={() => {
                  closeMenuSmooth();
                  useBlueprintStore.getState().openModal("model");
                }}
              >
                <strong>API 设置</strong>
                <small>接口地址与密钥配置</small>
              </button>
              <button
                type="button"
                className="island-int-btn"
                data-island-entry="开放平台"
                onClick={() => {
                  closeMenuSmooth();
                  useBlueprintStore.getState().openModal("openPlatform");
                }}
              >
                <strong>开放平台</strong>
                <small>API 令牌与外部交付</small>
              </button>
              <button
                type="button"
                className="island-int-btn"
                data-island-entry="设置"
                onClick={() => {
                  closeMenuSmooth();
                  useBlueprintStore.getState().openModal("settings");
                }}
              >
                <strong>设置</strong>
                <small>主题、外观与偏好</small>
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {latestNotice && !transferDrag && menuMode === "closed" ? (
        <div className="island-notice" data-tone={latestNotice.tone} role="status" aria-live="polite">
          <span className="island-notice-text">{latestNotice.text}</span>
          <button
            type="button"
            className="island-notice-close"
            aria-label="关闭提示"
            onClick={() => dismissNotice(latestNotice.id)}
          >
            关闭
          </button>
        </div>
      ) : null}

      <div role="status" aria-live="polite" className="sr-only" data-testid="island-live">
        {announcement}
      </div>

      <TimetableImportModal
        open={timetableModalOpen}
        incomingPayload={pendingTimetablePayload}
        onClearIncomingPayload={() => setPendingTimetablePayload(null)}
        onClose={() => setTimetableModalOpen(false)}
      />
    </div>
  );
}
