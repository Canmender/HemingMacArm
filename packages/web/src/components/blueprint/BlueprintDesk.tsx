import { shortcutLabel } from "../../lib/platform.js";
/**
 * 蓝图共创桌：一张可平移缩放的纸，上面摆五类卡、四类线。
 *
 * 职责边界：
 * - 视口（缩放/平移）只复用 `components/graphViewport.ts` 的换算，不自己写坐标数学；
 * - 卡与引脚、连线、菜单、卷宗各自独立组件，本文件只做编排与指针手势状态机；
 * - 手势状态放在 ref 里（平移/拖卡/拉线），指针每帧只动 store 里那一处坐标，
 *   不引起整棵树重渲染。
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type {
  DragEvent as ReactDragEvent,
  KeyboardEvent as ReactKeyboardEvent,
  MouseEvent as ReactMouseEvent,
  PointerEvent as ReactPointerEvent,
} from "react";
import {
  isDragBeyondThreshold,
  resetViewport,
  screenToWorld,
  wheelViewport,
} from "../graphViewport.js";
import type { GraphViewport, ViewportPoint, ViewportSize } from "../graphViewport.js";
import { PIN_SLOTS, type BlueprintNodeDTO } from "../../lib/v2Contract.js";
import { DEFAULT_NODE_TITLE } from "../../lib/v2Api.js";
import {
  createStickyNoteItem,
  getStickyCardColor,
  isStickyCard,
  isTodoCard,
  parseStickyNotes,
  serializeStickyNotes,
  type StickyNote,
} from "../../lib/blueprint/stickyNotes.js";
import {
  createAttachedTodoItem,
  parseAttachedTodos,
  serializeAttachedTodos,
} from "../../lib/blueprint/todoItems.js";
import { isResourceCard, parseResourceFiles, serializeResourceFiles, type ResourceFileRef } from "../../lib/blueprint/resources.js";
import {
  clearEmbeddedTimeRangeMeta,
  createDefaultTimeRange,
  encodeEmbeddedTimeRangeMeta,
  formatTimeRangeBadge,
  isTimeCard,
  isUniversalCard,
  parseTimeCardRange,
  type EmbeddedTimeRange,
} from "../../lib/blueprint/timeRangeCard.js";
import { CANVAS_FILE_DRAG_MIME, parseCanvasFileDrag, type CanvasFileDragPayload } from "../../lib/blueprint/fileDrag.js";
import { createMediaRef, isMediaCard, isMediaFile, mediaKindFor, parseMedia, serializeMedia, MEDIA_DEFAULT_ASPECT_RATIO, MEDIA_DEFAULT_WIDTH } from "../../lib/blueprint/media.js";
import { resolveScheduleCategory } from "../../lib/blueprint/scheduleEngine.js";
import { SCHEDULE_CARD_DRAG_MIME, toLocalDateKey, useScheduleStore, type TimelineEvent } from "../../store/schedule.js";

function extractCardDrawerFiles(node: BlueprintNodeDTO | undefined): CanvasFileDragPayload[] {
  if (!node) return [];
  if (isMediaCard(node)) {
    const media = parseMedia(node.meta);
    if (!media) return [];
    return [{
      fileId: media.fileId,
      name: media.name,
      mime: media.mime,
      size: media.size,
      uploadedAt: media.uploadedAt,
      kind: "media",
    }];
  }
  if (isResourceCard(node)) {
    return parseResourceFiles(node.meta).map((file) => ({
      fileId: file.fileId,
      name: file.name,
      mime: file.mime,
      size: file.size,
      uploadedAt: file.uploadedAt,
      kind: "resource" as const,
    }));
  }
  return [];
}

function findDrawerFolderKeyAt(clientX: number, clientY: number): string | null {
  const stack = typeof document.elementsFromPoint === "function"
    ? document.elementsFromPoint(clientX, clientY)
    : (() => {
        const top = document.elementFromPoint?.(clientX, clientY);
        return top ? [top] : [];
      })();
  for (const el of stack) {
    const folder = el instanceof Element ? el.closest<HTMLElement>("[data-folder-key]") : null;
    if (folder?.dataset.folderKey) return folder.dataset.folderKey;
  }
  return null;
}
import type { AttachedTodoItem } from "../../lib/blueprint/todoItems.js";
import { updateTeamTask, uploadFile } from "../../lib/api.js";
import type { BlueprintPoint } from "../../lib/blueprint/derive.js";
import {
  conflictNodeIds,
  firstInPinFor,
  repoCollisionWires,
  spotlightSplit,
} from "../../lib/blueprint/derive.js";
import { useBlueprintStore } from "../../store/blueprint.js";
import { useAuthStore } from "../../store/auth.js";
import { useSocialStore } from "../../store/social.js";
import { canManageTeamTasks } from "../../lib/team/roles.js";
import { sendTeamPresence } from "../../lib/v2Api.js";
import { clearFrameMeta, framesFromNodes, type BlueprintFrame } from "../../lib/blueprint/frames.js";
import { playHemingSound } from "../../lib/audio/hemingSound.js";
import { BlueprintNodeCard } from "./BlueprintNodeCard.js";
import { BlueprintWireLayer } from "./BlueprintWireLayer.js";
import { DiveInDossier } from "./DiveInDossier.js";
import {
  CARD_W,
  CARD_W_MEDIA,
  CARD_W_RESOURCE,
  CARD_W_TODO,
  DROP_OFFSET,
  cardHeight,
  cardWidth,
  boundEdgePair,
  cardRect,
  curvedWireIntersectsRect,
  gridBackground,
  hitTestCard,
  nearestCompatibleInPin,
  nearestCompatibleOutPin,
  nearestEdgePort,
  oppositeSide,
  resetViewportToContent,
  viewportCssOrigin,
  type EdgeSide,
} from "./geometry.js";
import "../../styles/v2-blueprint.css";

/** jsdom / 首次挂载还没有布局时的兜底视口尺寸。 */
const FALLBACK_SIZE: ViewportSize = { w: 1280, h: 800 };
const EMPTY_PINS: ReadonlySet<string> = new Set();
const EMPTY_WIRES: readonly never[] = [];

interface PointerSample {
  x: number;
  y: number;
}

type DragState =
  | { kind: "pan"; button: number; startX: number; startY: number; panX: number; panY: number; moved: boolean }
  | { kind: "card"; nodeId: string; startX: number; startY: number; origins: Array<{ id: string; x: number; y: number }>; moved: boolean }
  | { kind: "frame"; frameId: string; startX: number; startY: number; originX: number; originY: number; origins: Array<{ id: string; x: number; y: number }>; moved: boolean }
  | { kind: "wire"; startX: number; startY: number; fromNode: string; fromPin: string; moved: boolean }
  | { kind: "marquee"; startX: number; startY: number; currentX: number; currentY: number; additive: boolean; moved: boolean }
  | null;

interface InlineError {
  nodeId: string;
  message: string;
}

interface AlignmentGuides {
  vertical?: number;
  horizontal?: number;
}

interface AlignmentSnap extends AlignmentGuides {
  dx: number;
  dy: number;
}

const SNAP_DISTANCE = 6;

function alignmentSnap(
  moving: { x: number; y: number; w: number; h: number },
  others: readonly { x: number; y: number; w: number; h: number }[],
): AlignmentSnap | null {
  const movingX = [moving.x, moving.x + moving.w / 2, moving.x + moving.w];
  const movingY = [moving.y, moving.y + moving.h / 2, moving.y + moving.h];
  let bestX = SNAP_DISTANCE + 1;
  let bestY = SNAP_DISTANCE + 1;
  let snapDx = 0;
  let snapDy = 0;
  let vertical: number | undefined;
  let horizontal: number | undefined;
  for (const other of others) {
    const otherX = [other.x, other.x + other.w / 2, other.x + other.w];
    const otherY = [other.y, other.y + other.h / 2, other.y + other.h];
    for (const source of movingX) {
      for (const target of otherX) {
        const delta = target - source;
        if (Math.abs(delta) <= SNAP_DISTANCE && Math.abs(delta) < Math.abs(bestX)) {
          bestX = delta;
          snapDx = delta;
          vertical = target;
        }
      }
    }
    for (const source of movingY) {
      for (const target of otherY) {
        const delta = target - source;
        if (Math.abs(delta) <= SNAP_DISTANCE && Math.abs(delta) < Math.abs(bestY)) {
          bestY = delta;
          snapDy = delta;
          horizontal = target;
        }
      }
    }
  }
  if (vertical === undefined && horizontal === undefined) return null;
  return { dx: snapDx, dy: snapDy, ...(vertical !== undefined ? { vertical } : {}), ...(horizontal !== undefined ? { horizontal } : {}) };
}

export interface BlueprintDeskProps {
  className?: string;
}

function classNames(...values: Array<string | false | null | undefined>): string {
  return values.filter(Boolean).join(" ");
}

function isEditableTarget(target: EventTarget | null): boolean {
  const element = target as HTMLElement | null;
  return typeof element?.closest === "function"
    && Boolean(element.closest("input, textarea, select, button, a, [role='button'], [contenteditable='true']"));
}

export function BlueprintDesk({ className }: BlueprintDeskProps = {}) {
  const deskRef = useRef<HTMLDivElement>(null);
  const mediaInputRef = useRef<HTMLInputElement>(null);
  const mediaPlacementRef = useRef<{ x: number; y: number } | null>(null);
  const [viewport, setViewport] = useState<GraphViewport>(() => resetViewport());
  const [size, setSize] = useState<ViewportSize>(FALLBACK_SIZE);
  const [panning, setPanning] = useState(false);
  const [inlineError, setInlineError] = useState<InlineError | null>(null);
  const [marquee, setMarquee] = useState<{ x: number; y: number; w: number; h: number } | null>(null);
  const [selectedWireIds, setSelectedWireIds] = useState<string[]>([]);
  const [spacePressed, setSpacePressed] = useState(false);
  const [draggingNodeId, setDraggingNodeId] = useState<string | null>(null);
  const [autoEditNodeId, setAutoEditNodeId] = useState<string | null>(null);
  const [renamingFrameId, setRenamingFrameId] = useState<string | null>(null);
  const [frameTitleDraft, setFrameTitleDraft] = useState("");
  const [alignmentGuides, setAlignmentGuides] = useState<AlignmentGuides | null>(null);
  const [wireMenu, setWireMenu] = useState<{ wireId: string; x: number; y: number } | null>(null);
  const [deskMenu, setDeskMenu] = useState<{ x: number; y: number; worldX: number; worldY: number } | null>(null);
  const [hoveredDeskItem, setHoveredDeskItem] = useState<"universal" | "sticky" | "todo" | "time" | "resource" | "media">("universal");
  const [stickyDockTargetId, setStickyDockTargetId] = useState<string | null>(null);
  const [mediaBusy, setMediaBusy] = useState(false);
  const [fileDropActive, setFileDropActive] = useState(false);
  const [resourceDropBusy, setResourceDropBusy] = useState(false);
  const [peelingSticky, setPeelingSticky] = useState<{
    node: BlueprintNodeDTO;
    note: StickyNote;
    startX: number;
    startY: number;
    x: number;
    y: number;
    moved: boolean;
  } | null>(null);
  const [peelingTodo, setPeelingTodo] = useState<{
    node: BlueprintNodeDTO;
    item: AttachedTodoItem;
    startX: number;
    startY: number;
    x: number;
    y: number;
    moved: boolean;
  } | null>(null);
  const peelingTodoRef = useRef<typeof peelingTodo>(null);
  peelingTodoRef.current = peelingTodo;

  const peelingStickyRef = useRef<typeof peelingSticky>(null);
  peelingStickyRef.current = peelingSticky;
  const stickyDockTargetIdRef = useRef<string | null>(null);
  stickyDockTargetIdRef.current = stickyDockTargetId;
  const [nodeHeights, setNodeHeights] = useState<Map<string, number>>(() => new Map());
  const nodeHeightsRef = useRef<Map<string, number>>(nodeHeights);
  nodeHeightsRef.current = nodeHeights;
  const lastGuidesRef = useRef<AlignmentGuides | null>(null);
  const nearIslandRef = useRef(false);
  const nearDrawerRef = useRef(false);
  const worldOriginRef = useRef<HTMLDivElement | null>(null);
  const worldRef = useRef<HTMLDivElement | null>(null);
  const interactTimerRef = useRef<number | null>(null);
  const wheelRafRef = useRef<number | null>(null);
  const pendingWheelRef = useRef<{ deltaY: number; deltaMode: number; anchor: { x: number; y: number } } | null>(null);

  // 仅在平移/缩放瞬间开启 GPU 合成层（will-change: transform），停止后 60ms 立即撤掉让浏览器按原生 DPI 瞬间锐利重绘。
  const markCanvasInteracting = useCallback(() => {
    worldOriginRef.current?.classList.add("is-interacting");
    worldRef.current?.classList.add("is-interacting");
    if (interactTimerRef.current !== null) window.clearTimeout(interactTimerRef.current);
    interactTimerRef.current = window.setTimeout(() => {
      interactTimerRef.current = null;
      worldOriginRef.current?.classList.remove("is-interacting");
      worldRef.current?.classList.remove("is-interacting");
    }, 60);
  }, []);

  const viewportRef = useRef(viewport);
  viewportRef.current = viewport;
  const sizeRef = useRef(size);
  sizeRef.current = size;
  const dragRef = useRef<DragState>(null);
  const dragStaticRectsRef = useRef<{ dragKey: string; rects: Array<{ x: number; y: number; w: number; h: number }> } | null>(null);
  const lastPointerDownRef = useRef<PointerSample | null>(null);
  const measuredRef = useRef(false);
  const autoFitRef = useRef(false);
  const handledFocusTokenRef = useRef<number | null>(null);
  const lastPresenceAtRef = useRef(0);
  const spacePressedRef = useRef(false);
  const suppressContextMenuRef = useRef(false);
  const suppressContextMenuTimerRef = useRef<number | null>(null);

  const nodes = useBlueprintStore((state) => state.nodes);
  const wires = useBlueprintStore((state) => state.wires);

  useEffect(() => {
    const existing = new Set(wires.map((wire) => wire.id));
    setSelectedWireIds((current) => {
      const next = current.filter((id) => existing.has(id));
      return next.length === current.length ? current : next;
    });
  }, [wires]);
  const conflicts = useBlueprintStore((state) => state.conflicts);
  const members = useBlueprintStore((state) => state.members);

  const selectedNodeId = useBlueprintStore((state) => state.selectedNodeId);
  const selectedNodeIds = useBlueprintStore((state) => state.selectedNodeIds);
  const spotlightUserId = useBlueprintStore((state) => state.spotlightUserId);
  const collaborators = useBlueprintStore((state) => state.collaborators);
  const teamId = useBlueprintStore((state) => state.teamId);
  const localOnly = useBlueprintStore((state) => state.localOnly);
  const activeBoardId = useBlueprintStore((state) => state.activeBoardId);
  const activeBoardScope = useBlueprintStore((state) => state.activeBoardScope);
  const currentUserId = useAuthStore((state) => state.user?.id ?? null);
  const sealMoment = useBlueprintStore((state) => state.sealMoment);
  const followedUserId = useBlueprintStore((state) => state.followedUserId);
  const pending = useBlueprintStore((state) => state.pending);
  const dossierNodeId = useBlueprintStore((state) => state.dossierNodeId);
  const createCardRequest = useBlueprintStore((state) => state.createCardRequest);
  const focusNodeRequest = useBlueprintStore((state) => state.focusNodeRequest);

  const nodeMap = useMemo(() => new Map(nodes.map((node) => [node.id, node])), [nodes]);
  const frames = useMemo(() => framesFromNodes(nodes), [nodes]);

  const rectForNode = useCallback(
    (node: Pick<import("../../lib/v2Contract.js").BlueprintNodeDTO, "id" | "kind" | "x" | "y" | "meta">) => {
      const measured = nodeHeightsRef.current.get(node.id);
      if (measured && measured > 0) return { x: node.x, y: node.y, w: cardWidth(node), h: measured };
      return cardRect(node);
    },
    [],
  );

  useLayoutEffect(() => {
    const desk = deskRef.current;
    if (!desk) return;
    const measure = () => {
      const elements = desk.querySelectorAll<HTMLElement>("[data-node-id]");
      let changed = false;
      const next = new Map<string, number>();
      elements.forEach((el) => {
        const id = el.dataset.nodeId;
        const h = el.offsetHeight;
        if (!id || h <= 0) return;
        next.set(id, h);
        if (nodeHeightsRef.current.get(id) !== h) changed = true;
      });
      if (!changed && next.size === nodeHeightsRef.current.size) return;
      setNodeHeights(next);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => measure());
    desk.querySelectorAll<HTMLElement>("[data-node-id]").forEach((el) => ro.observe(el));

  return () => ro.disconnect();
  }, [nodes]);

  const collisionWires = useMemo(() => repoCollisionWires(nodes, wires), [nodes, wires]);
  const conflictSet = useMemo(() => conflictNodeIds(nodes, conflicts), [nodes, conflicts]);
  const visibleCollaborators = useMemo(() => {
    if (localOnly || activeBoardScope !== "team") return [];
    return Object.values(collaborators).filter((cursor) => !cursor.boardId || cursor.boardId === activeBoardId);
  }, [activeBoardId, activeBoardScope, collaborators, localOnly]);

  const collaboratorByNode = useMemo(() => {
    const map = new Map<string, { displayName: string; mode: "browse" | "drag" | "wire" }>();
    for (const cursor of visibleCollaborators) {
      if (cursor.nodeId) map.set(cursor.nodeId, { displayName: cursor.displayName, mode: cursor.mode });
    }
    return map;
  }, [visibleCollaborators]);
  const spotlight = useMemo(() => spotlightSplit(nodes, spotlightUserId), [nodes, spotlightUserId]);
  const connectedPins = useMemo(() => {
    const map = new Map<string, Set<string>>();
    const add = (nodeId: string, pinId: string) => {
      const slots = map.get(nodeId) ?? new Set<string>();
      slots.add(pinId);
      map.set(nodeId, slots);
    };
    for (const wire of wires) {
      add(wire.fromNode, wire.fromPin);
      add(wire.toNode, wire.toPin);
    }
    return map;
  }, [wires]);

  const dossierNode = dossierNodeId ? nodeMap.get(dossierNodeId) ?? null : null;

  const toLocalPoint = useCallback((clientX: number, clientY: number): ViewportPoint => {
    const rect = deskRef.current?.getBoundingClientRect();
    return { x: clientX - (rect?.left ?? 0), y: clientY - (rect?.top ?? 0) };
  }, []);

  const toWorldPoint = useCallback(
    (clientX: number, clientY: number): BlueprintPoint => {
      const point = toLocalPoint(clientX, clientY);
      return screenToWorld(point, viewportRef.current, sizeRef.current);
    },
    [toLocalPoint],
  );

  const placeMediaFiles = useCallback(async (files: File[], at?: { x: number; y: number }) => {
    const mediaFiles = files.filter(isMediaFile);
    if (mediaFiles.length === 0 || mediaBusy) return;
    setMediaBusy(true);
    const placement = at ?? mediaPlacementRef.current ?? (() => {
      const rect = deskRef.current?.getBoundingClientRect();
      return toWorldPoint(
        (rect?.left ?? 0) + sizeRef.current.w / 2,
        (rect?.top ?? 0) + sizeRef.current.h / 2,
      );
    })();
    mediaPlacementRef.current = null;
    try {
      for (let index = 0; index < mediaFiles.length; index += 1) {
        const file = mediaFiles[index]!;
        const uploaded = await uploadFile(file);
        const media = createMediaRef(uploaded, index);
        const created = await useBlueprintStore.getState().createNode({
          kind: "work",
          title: file.name || "媒体",
          summary: "",
          x: Math.round(placement.x - CARD_W_MEDIA / 2 + index * 24),
          y: Math.round(placement.y - 80 + index * 18),
          meta: { cardType: "media", mediaJson: serializeMedia(media) },
        });
        if (!created) throw new Error("媒体卡片创建失败");
      }
      playHemingSound("done");
    } catch (error) {
      useBlueprintStore.getState().pushNotice(error instanceof Error ? error.message : "媒体添加失败", "quiet");
    } finally {
      setMediaBusy(false);
    }
  }, [mediaBusy, toWorldPoint]);

  const placeResourceFiles = useCallback(async (files: File[], at?: { x: number; y: number }) => {
    const resourceFiles = files.filter((file) => !isMediaFile(file));
    if (resourceFiles.length === 0 || resourceDropBusy) return;
    setResourceDropBusy(true);
    const placement = at ?? mediaPlacementRef.current ?? (() => {
      const rect = deskRef.current?.getBoundingClientRect();
      return toWorldPoint(
        (rect?.left ?? 0) + sizeRef.current.w / 2,
        (rect?.top ?? 0) + sizeRef.current.h / 2,
      );
    })();
    mediaPlacementRef.current = null;
    try {
      for (let index = 0; index < resourceFiles.length; index += 1) {
        const file = resourceFiles[index]!;
        const uploaded = await uploadFile(file);
        const ref: ResourceFileRef = {
          fileId: uploaded.id,
          name: uploaded.name,
          mime: uploaded.mime,
          size: uploaded.size,
          uploadedAt: Date.now(),
        };
        const title = uploaded.name.replace(/\.[^.]+$/, "").slice(0, 80) || "资料卡";
        const created = await useBlueprintStore.getState().createNode({
          kind: "work",
          title,
          summary: "",
          x: Math.round(placement.x - CARD_W_RESOURCE / 2 + index * 26),
          y: Math.round(placement.y - 72 + index * 20),
          meta: { cardType: "resource", resourcesJson: serializeResourceFiles([ref]) },
        });
        if (!created) throw new Error("资料卡创建失败");
      }
      playHemingSound("done");
    } catch (error) {
      useBlueprintStore.getState().pushNotice(error instanceof Error ? error.message : "文件添加失败", "quiet");
    } finally {
      setResourceDropBusy(false);
    }
  }, [resourceDropBusy, toWorldPoint]);


  useEffect(() => {
    const onPaste = (event: ClipboardEvent) => {
      if (isEditableTarget(event.target)) return;
      const files = Array.from(event.clipboardData?.files ?? []);
      if (!files.some(isMediaFile)) return;
      event.preventDefault();
      void placeMediaFiles(files);
    };
    window.addEventListener("paste", onPaste);
    return () => window.removeEventListener("paste", onPaste);
  }, [placeMediaFiles]);

  const showInlineError = useCallback((nodeId: string, message: string) => {
    setInlineError({ nodeId, message });
  }, []);

  // 画桌自己保证有数据：没有团队上下文时落到干净的个人桌面。
  // 已经是 ready 时 init 直接返回，重复挂载也不会重拉。
  useEffect(() => {
    void useBlueprintStore.getState().init();
  }, []);

  // Space 是临时抓手：按下时左键拖空白改为平移，松开立即回到默认框选。
  useEffect(() => {
    const sync = (pressed: boolean) => {
      spacePressedRef.current = pressed;
      setSpacePressed(pressed);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.code !== "Space" || isEditableTarget(event.target)) return;
      event.preventDefault();
      if (!event.repeat) sync(true);
    };
    const onKeyUp = (event: KeyboardEvent) => {
      if (event.code === "Space") sync(false);
    };
    const onBlur = () => sync(false);
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("blur", onBlur);

  return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("blur", onBlur);
    };
  }, []);

  // 首次真正量到尺寸时，把卡片归位进视野；jsdom 没有布局，跳过即可。
  useEffect(() => {
    const element = deskRef.current;
    if (!element) return;
    const apply = () => {
      const rect = element.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      measuredRef.current = true;
      setSize({ w: rect.width, h: rect.height });
    };
    apply();
    if (typeof ResizeObserver === "undefined") {
      window.addEventListener("resize", apply);

  return () => window.removeEventListener("resize", apply);
    }
    const observer = new ResizeObserver(apply);
    observer.observe(element);

  return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (autoFitRef.current || !measuredRef.current) return;
    if (nodes.length === 0) return;
    autoFitRef.current = true;
    setViewport(resetViewportToContent(nodes, sizeRef.current));
  }, [nodes, size]);

  // 快捷联动一键适配画桌全部卡片
  useEffect(() => {
    const onFitDesk = () => {
      const currentNodes = useBlueprintStore.getState().nodes;
      if (currentNodes.length === 0) return;
      setViewport(resetViewportToContent(currentNodes, sizeRef.current));
    };
    window.addEventListener("heming:fit-desk", onFitDesk);
    return () => window.removeEventListener("heming:fit-desk", onFitDesk);
  }, []);

  // 滚轮缩放：React 的 onWheel 是被动监听，拦不住页面滚动，所以挂原生监听。
  // 真机环境下按 rAF 合批高回报率滚轮/触控板事件，避免每毫秒触发 React 重渲染。
  useEffect(() => {
    const element = deskRef.current;
    if (!element) return;
    const onWheel = (event: WheelEvent) => {
      const target = event.target instanceof Element
        ? event.target.closest('[data-resource-preview-scroll="true"]')
        : null;
      if (target) return;
      const rect = element.getBoundingClientRect();
      const anchor = { x: event.clientX - rect.left, y: event.clientY - rect.top };
      markCanvasInteracting();
      event.preventDefault();

      if (!measuredRef.current) {
        setViewport((current) =>
          wheelViewport(current, { deltaY: event.deltaY, deltaMode: event.deltaMode }, anchor, sizeRef.current),
        );
        return;
      }

      const prev = pendingWheelRef.current;
      if (prev && prev.deltaMode === event.deltaMode) {
        prev.deltaY += event.deltaY;
        prev.anchor = anchor;
      } else {
        pendingWheelRef.current = { deltaY: event.deltaY, deltaMode: event.deltaMode, anchor };
      }

      if (wheelRafRef.current === null) {
        wheelRafRef.current = window.requestAnimationFrame(() => {
          wheelRafRef.current = null;
          const batch = pendingWheelRef.current;
          pendingWheelRef.current = null;
          if (!batch) return;
          setViewport((current) =>
            wheelViewport(current, { deltaY: batch.deltaY, deltaMode: batch.deltaMode }, batch.anchor, sizeRef.current),
          );
        });
      }
    };
    element.addEventListener("wheel", onWheel, { passive: false });

    return () => {
      element.removeEventListener("wheel", onWheel);
      if (wheelRafRef.current !== null) {
        window.cancelAnimationFrame(wheelRafRef.current);
        wheelRafRef.current = null;
      }
      if (interactTimerRef.current !== null) {
        window.clearTimeout(interactTimerRef.current);
        interactTimerRef.current = null;
      }
    };
  }, [markCanvasInteracting]);

  // 全局撤回：输入框内保留系统文本撤销，画桌空白/卡片/分组聚焦时撤回最近一次结构变更。
  useEffect(() => {
    const onUndoKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || isEditableTarget(event.target)) return;
      if ((event.ctrlKey || event.metaKey) && !event.shiftKey && !event.altKey && event.key.toLowerCase() === "z") {
        event.preventDefault();
        void useBlueprintStore.getState().undo();
        return;
      }
      if (event.key !== "Delete" && event.key !== "Backspace") return;
      if (selectedWireIds.length > 0) {
        event.preventDefault();
        const ids = [...selectedWireIds];
        setSelectedWireIds([]);
        void useBlueprintStore.getState().disconnectMany(ids);
        return;
      }
      if (useBlueprintStore.getState().selectedNodeIds.length > 0) {
        event.preventDefault();
        void useBlueprintStore.getState().deleteSelectedNodes();
      }
    };
    window.addEventListener("keydown", onUndoKey);
    return () => window.removeEventListener("keydown", onUndoKey);
  }, [selectedWireIds]);

  // 卡片把 pointerdown 抛上来后，桌面才知道该拖卡还是该认作点击。
  const handleCardPointerDown = useCallback((event: ReactPointerEvent<HTMLElement>, nodeId: string) => {
    if (event.button !== 0) return;
    setSelectedWireIds([]);
    const state = useBlueprintStore.getState();
    const node = state.nodes.find((entry) => entry.id === nodeId);
    if (!node) return;
    if (state.pending) state.cancelWire();
    if (event.shiftKey) state.select(nodeId, { additive: true });
    else if (!state.selectedNodeIds.includes(nodeId)) state.select(nodeId);
    const selection = useBlueprintStore.getState().selectedNodeIds;
    const dragIds = selection.includes(nodeId) ? selection : [nodeId];
    const origins = dragIds
      .map((id) => useBlueprintStore.getState().nodes.find((entry) => entry.id === id))
      .filter((entry): entry is NonNullable<typeof entry> => Boolean(entry))
      .map((entry) => ({ id: entry.id, x: entry.x, y: entry.y }));
    dragRef.current = {
      kind: "card",
      nodeId,
      startX: event.clientX,
      startY: event.clientY,
      origins: origins.length > 0 ? origins : [{ id: nodeId, x: node.x, y: node.y }],
      moved: false,
    };
  }, []);

  const handleCardContextMenu = useCallback((event: ReactMouseEvent<HTMLElement>, _nodeId: string) => {
    event.preventDefault();
    event.stopPropagation();
  }, []);

  const handleDeskPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (wireMenu && !(event.target as HTMLElement).closest(".bp-wire-menu")) {
      setWireMenu(null);
    }
    if (deskMenu && !(event.target as HTMLElement).closest(".bp-wire-menu")) {
      setDeskMenu(null);
    }
    if (event.button !== 0 && event.button !== 1 && event.button !== 2) return;
    const target = event.target as HTMLElement;
    if (target.closest("[data-node-id], button, .bp-wire-layer, .bp-wire-menu, .bp-selection-popover, .bp-dossier-backdrop")) {
      return;
    }
    if (!event.shiftKey) setSelectedWireIds([]);
    const state = useBlueprintStore.getState();
    if (state.pending) state.cancelWire();
    const wantsPan = event.button !== 0 || spacePressedRef.current;
    if (wantsPan) {
      dragRef.current = {
        kind: "pan",
        button: event.button,
        startX: event.clientX,
        startY: event.clientY,
        panX: viewportRef.current.pan.x,
        panY: viewportRef.current.pan.y,
        moved: false,
      };
      setPanning(true);
      return;
    }
    dragRef.current = {
      kind: "marquee",
      startX: event.clientX,
      startY: event.clientY,
      currentX: event.clientX,
      currentY: event.clientY,
      additive: event.shiftKey,
      moved: false,
    };
    if (!event.shiftKey && state.selectedNodeId) state.select(null);
  };

  const handleFramePointerDown = (event: ReactPointerEvent<HTMLElement>, frame: BlueprintFrame) => {
    if (event.button !== 0) return;
    if ((event.target as HTMLElement).closest("button, input")) return;
    event.preventDefault();
    event.stopPropagation();
    const state = useBlueprintStore.getState();
    state.selectMany(frame.nodeIds);
    dragRef.current = {
      kind: "frame",
      frameId: frame.id,
      startX: event.clientX,
      startY: event.clientY,
      originX: frame.x,
      originY: frame.y,
      origins: state.nodes
        .filter((node) => frame.nodeIds.includes(node.id))
        .map((node) => ({ id: node.id, x: node.x, y: node.y })),
      moved: false,
    };
  };

  const startFrameRename = (frame: BlueprintFrame) => {
    setRenamingFrameId(frame.id);
    setFrameTitleDraft(frame.title);
  };

  const commitFrameRename = async () => {
    if (!renamingFrameId) return;
    const frameId = renamingFrameId;
    setRenamingFrameId(null);
    await useBlueprintStore.getState().renameFrame(frameId, frameTitleDraft);
  };

  const handleDeskContextMenu = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (suppressContextMenuRef.current) {
      suppressContextMenuRef.current = false;
      event.preventDefault();
      return;
    }
    const target = event.target as HTMLElement;
    if (target.closest("[data-node-id], .bp-dossier-backdrop, .bp-wire-layer")) return;
    event.preventDefault();
    setWireMenu(null);
    const state = useBlueprintStore.getState();
    if (state.pending) {
      state.cancelWire();
    }
    const local = toLocalPoint(event.clientX, event.clientY);
    const world = toWorldPoint(event.clientX, event.clientY);
    setDeskMenu({
      x: Math.max(12, Math.min(sizeRef.current.w - 176, local.x)),
      y: Math.max(12, Math.min(sizeRef.current.h - 210, local.y)),
      worldX: world.x,
      worldY: world.y,
    });
  };

  const handleDeskKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const state = useBlueprintStore.getState();
    if (event.key === "Escape") {
      if (wireMenu) setWireMenu(null);
      if (deskMenu) setDeskMenu(null);
      if (state.pending) state.cancelWire();
      return;
    }
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "g") {
      event.preventDefault();
      void useBlueprintStore.getState().groupSelectedNodes();
      return;
    }
    if (isEditableTarget(event.target)) return;
    if ((event.key === "Tab" || event.key === "Enter") && state.selectedNodeId) {
      event.preventDefault();
      void createRelatedCard(event.key === "Tab" ? "right" : "down");
    }
  };

  // 全局指针状态机：平移 / 拖卡 / 拉线。
  useEffect(() => {
    const onMove = (event: PointerEvent) => {
      const drag = dragRef.current;
      if (!drag) return;
      const dx = event.clientX - drag.startX;
      const dy = event.clientY - drag.startY;
      if (!drag.moved && !isDragBeyondThreshold(dx, dy)) return;
      drag.moved = true;

      if (drag.kind === "pan") {
        setViewport((current) => ({
          zoom: current.zoom,
          pan: { x: drag.panX + dx, y: drag.panY + dy },
        }));
        return;
      }

      if (drag.kind === "marquee") {
        drag.currentX = event.clientX;
        drag.currentY = event.clientY;
        const rect = deskRef.current?.getBoundingClientRect();
        if (!rect) return;
        const x1 = Math.min(drag.startX, event.clientX) - rect.left;
        const y1 = Math.min(drag.startY, event.clientY) - rect.top;
        const x2 = Math.max(drag.startX, event.clientX) - rect.left;
        const y2 = Math.max(drag.startY, event.clientY) - rect.top;
        setMarquee({ x: x1, y: y1, w: x2 - x1, h: y2 - y1 });
        return;
      }

      if (drag.kind === "card") {
        const zoom = viewportRef.current.zoom;
        const state = useBlueprintStore.getState();
        const primary = state.nodes.find((node) => node.id === drag.nodeId);
        const primaryOrigin = drag.origins.find((origin) => origin.id === drag.nodeId);
        const dragKey = `${drag.nodeId}:${drag.startX}:${drag.startY}:${drag.origins.length}`;
        if (dragStaticRectsRef.current?.dragKey !== dragKey) {
          const movingIds = new Set(drag.origins.map((origin) => origin.id));
          dragStaticRectsRef.current = {
            dragKey,
            rects: state.nodes
              .filter((node) => !movingIds.has(node.id))
              .map((node) => rectForNode(node)),
          };
        }
        let adjustX = 0;
        let adjustY = 0;
        if (primary && primaryOrigin) {
          const proposed = {
            ...rectForNode(primary),
            x: primaryOrigin.x + dx / zoom,
            y: primaryOrigin.y + dy / zoom,
          };
          const snap = alignmentSnap(proposed, dragStaticRectsRef.current.rects);
          if (snap) {
            adjustX = snap.dx;
            adjustY = snap.dy;
            const nextV = snap.vertical;
            const nextH = snap.horizontal;
            if (lastGuidesRef.current?.vertical !== nextV || lastGuidesRef.current?.horizontal !== nextH) {
              const guides: AlignmentGuides = {
                ...(nextV !== undefined ? { vertical: nextV } : {}),
                ...(nextH !== undefined ? { horizontal: nextH } : {}),
              };
              lastGuidesRef.current = guides;
              setAlignmentGuides(guides);
            }
          } else if (lastGuidesRef.current !== null) {
            lastGuidesRef.current = null;
            setAlignmentGuides(null);
          }
        }
        setDraggingNodeId((cur) => {
          if (cur !== drag.nodeId) {
            state.setDraggingNodes?.(drag.origins.map((origin) => origin.id));
          }
          return cur === drag.nodeId ? cur : drag.nodeId;
        });
        const invZoom = 1 / zoom;
        state.moveNodesBatch(
          drag.origins.map((origin) => ({
            id: origin.id,
            x: origin.x + dx * invZoom + adjustX,
            y: origin.y + dy * invZoom + adjustY,
          })),
        );
        if (
          drag.origins.length === 1
          && primary
          && primaryOrigin
          && (isStickyCard(primary) || isTodoCard(primary) || isTimeCard(primary))
        ) {
          const sx = primaryOrigin.x + dx / zoom + adjustX + 108;
          const sy = primaryOrigin.y + dy / zoom + adjustY + 70;
          const worldPt = toWorldPoint(event.clientX, event.clientY);
          const target = state.nodes.find((candidate) => {
            if (candidate.id === primary.id || !isUniversalCard(candidate)) return false;
            const rect = rectForNode(candidate);
            const centerHit = sx >= rect.x && sx <= rect.x + rect.w && sy >= rect.y && sy <= rect.y + rect.h;
            const pointerHit = worldPt.x >= rect.x && worldPt.x <= rect.x + rect.w && worldPt.y >= rect.y && worldPt.y <= rect.y + rect.h;
            return centerHit || pointerHit;
          });
          const nextId = target?.id ?? null;
          if (stickyDockTargetIdRef.current !== nextId) {
            stickyDockTargetIdRef.current = nextId;
            setStickyDockTargetId(nextId);
          }
        } else if (stickyDockTargetIdRef.current !== null) {
          stickyDockTargetIdRef.current = null;
          setStickyDockTargetId(null);
        }
        const isNearIsland = event.clientY < 130;
        if (isNearIsland && !nearIslandRef.current) {
          nearIslandRef.current = true;
          window.dispatchEvent(new CustomEvent("heming:card-drag-near-island", {
            detail: { nodeId: drag.nodeId, shiftKey: event.shiftKey },
          }));
        } else if (!isNearIsland && nearIslandRef.current) {
          nearIslandRef.current = false;
          window.dispatchEvent(new CustomEvent("heming:card-drag-leave-island"));
        }
        const drawerFiles = extractCardDrawerFiles(state.nodes.find((item) => item.id === drag.nodeId));
        if (drawerFiles.length > 0) {
          const isNearRightEdge = event.clientX >= window.innerWidth - 180;
          const isInDrawerZone = event.clientX >= window.innerWidth - 460;
          if (isNearRightEdge || (nearDrawerRef.current && isInDrawerZone)) {
            nearDrawerRef.current = true;
            window.dispatchEvent(new CustomEvent("heming:card-drag-over-drawer", {
              detail: { clientX: event.clientX, clientY: event.clientY, open: isNearRightEdge },
            }));
          } else if (nearDrawerRef.current) {
            nearDrawerRef.current = false;
            window.dispatchEvent(new CustomEvent("heming:card-drag-leave-drawer"));
          }
        }
        return;
      }

      if (drag.kind === "frame") {
        const zoom = viewportRef.current.zoom;
        const state = useBlueprintStore.getState();
        useBlueprintStore.getState().moveFrameTo(drag.frameId, drag.originX + dx / zoom, drag.originY + dy / zoom);
        const frame = framesFromNodes(state.nodes).find((item) => item.id === drag.frameId);
        const isNearIsland = event.clientY < 130;
        if (isNearIsland && !nearIslandRef.current) {
          nearIslandRef.current = true;
          window.dispatchEvent(new CustomEvent("heming:card-drag-near-island", {
            detail: {
              frameId: drag.frameId,
              title: frame?.title ?? "分组",
              cardCount: frame?.nodeIds.length ?? drag.origins.length,
              shiftKey: event.shiftKey,
            },
          }));
        } else if (!isNearIsland && nearIslandRef.current) {
          nearIslandRef.current = false;
          window.dispatchEvent(new CustomEvent("heming:card-drag-leave-island"));
        }
        return;
      }

      const world = toWorldPoint(event.clientX, event.clientY);
      const state = useBlueprintStore.getState();
      const portHit = state.pending
        ? nearestEdgePort(state.nodes, rectForNode, world, state.pending.fromNode, 34)
        : null;
      state.moveWire(world, portHit?.nodeId ?? null, portHit?.side ?? null, portHit?.point ?? null);
    };

    const finishWire = async (drag: Extract<DragState, { kind: "wire" }>, event: PointerEvent) => {
      const state = useBlueprintStore.getState();
      const active = state.pending;
      if (!drag.moved) {
        state.cancelWire();
        return;
      }
      if (!active) return;
      const source = state.nodes.find((node) => node.id === active.fromNode);
      if (!source) return;
      const sourceSpec = PIN_SLOTS[source.kind].find((spec) => spec.id === active.fromPin);
      if (!sourceSpec) return;
      const world = toWorldPoint(event.clientX, event.clientY);
      const portHit = nearestEdgePort(state.nodes, rectForNode, world, active.fromNode, 34);
      const hitNode = portHit ? state.nodes.find((n) => n.id === portHit.nodeId) : undefined;
      const createConnectedWork = async () => {
        const node = await state.createNode({
          kind: "work",
          title: DEFAULT_NODE_TITLE.work,
          x: world.x + DROP_OFFSET,
          y: world.y + DROP_OFFSET,
        });
        if (!node) {
          if (useBlueprintStore.getState().pending) useBlueprintStore.getState().cancelWire();
          return;
        }
        const newPin = sourceSpec.dir === "in"
          ? PIN_SLOTS.work.find((spec) => spec.dir === "out" && spec.type === active.type)?.id ?? null
          : firstInPinFor("work", active.type);
        if (newPin) {
          const toSide = oppositeSide(active.fromSide);
          const result = sourceSpec.dir === "in"
            ? await useBlueprintStore.getState().connect({
                fromNode: node.id,
                fromPin: newPin,
                toNode: active.fromNode,
                toPin: active.fromPin,
                type: active.type,
                meta: { fromSide: toSide, toSide: active.fromSide },
              })
            : await useBlueprintStore.getState().connect({
                fromNode: active.fromNode,
                fromPin: active.fromPin,
                toNode: node.id,
                toPin: newPin,
                type: active.type,
                meta: { fromSide: active.fromSide, toSide },
              });
          if (!result.ok) showInlineError(node.id, result.message);
        }
        if (useBlueprintStore.getState().pending) useBlueprintStore.getState().cancelWire();
        setAutoEditNodeId(node.id);
      };

      if (sourceSpec.dir === "out") {
        let target = nearestCompatibleInPin(state.nodes, state.wires, active.fromNode, active.fromPin, world);
        if (!target && hitNode) {
          const fallbackPin = PIN_SLOTS[hitNode.kind].find((spec) => spec.dir === "in" && spec.type === active.type);
          if (fallbackPin) target = { nodeId: hitNode.id, pinId: fallbackPin.id, type: active.type };
        }
        if (target) {
          const toSide = portHit && portHit.nodeId === target.nodeId
            ? portHit.side
            : oppositeSide(active.fromSide);
          const result = await state.connect({
            fromNode: active.fromNode,
            fromPin: active.fromPin,
            toNode: target.nodeId,
            toPin: target.pinId,
            type: active.type,
            meta: { fromSide: active.fromSide, toSide },
          });
          if (!result.ok) {
            showInlineError(active.fromNode, result.message);
            useBlueprintStore.getState().cancelWire();
          }
          return;
        }
        await createConnectedWork();
        return;
      }
      let target = nearestCompatibleOutPin(state.nodes, state.wires, active.fromNode, active.fromPin, world);
      if (!target && hitNode) {
        const fallbackPin = PIN_SLOTS[hitNode.kind].find((spec) => spec.dir === "out" && spec.type === active.type);
        if (fallbackPin) target = { nodeId: hitNode.id, pinId: fallbackPin.id, type: active.type };
      }
      if (target) {
        const fromSide = portHit && portHit.nodeId === target.nodeId
          ? portHit.side
          : oppositeSide(active.fromSide);
        const result = await state.connect({
          fromNode: target.nodeId,
          fromPin: target.pinId,
          toNode: active.fromNode,
          toPin: active.fromPin,
          type: active.type,
          meta: { fromSide, toSide: active.fromSide },
        });
        if (!result.ok) {
          showInlineError(active.fromNode, result.message);
          useBlueprintStore.getState().cancelWire();
        }
        return;
      }
      await createConnectedWork();
    };

    const onUp = (event: PointerEvent) => {
      const drag = dragRef.current;
      if (!drag) return;
      dragRef.current = null;

      if (drag.kind === "pan") {
        setPanning(false);
        if (drag.moved && drag.button !== 0) {
          suppressContextMenuRef.current = true;
          if (suppressContextMenuTimerRef.current !== null) window.clearTimeout(suppressContextMenuTimerRef.current);
          suppressContextMenuTimerRef.current = window.setTimeout(() => {
            suppressContextMenuRef.current = false;
            suppressContextMenuTimerRef.current = null;
          }, 250);
        }
        return;
      }

      if (drag.kind === "marquee") {
        setMarquee(null);
        if (!drag.moved) return;
        const topLeft = toWorldPoint(Math.min(drag.startX, drag.currentX), Math.min(drag.startY, drag.currentY));
        const bottomRight = toWorldPoint(Math.max(drag.startX, drag.currentX), Math.max(drag.startY, drag.currentY));
        const hits = useBlueprintStore.getState().nodes
          .filter((node) => {
            const rect = rectForNode(node);
            return rect.x < bottomRight.x
              && rect.x + rect.w > topLeft.x
              && rect.y < bottomRight.y
              && rect.y + rect.h > topLeft.y;
          })
          .map((node) => node.id);
        const marqueeWorld = {
          x: topLeft.x,
          y: topLeft.y,
          w: bottomRight.x - topLeft.x,
          h: bottomRight.y - topLeft.y,
        };
        const state = useBlueprintStore.getState();
        const currentNodeMap = new Map(state.nodes.map((node) => [node.id, node]));
        const wireHits = state.wires.filter((wire) => {
          const from = currentNodeMap.get(wire.fromNode);
          const to = currentNodeMap.get(wire.toNode);
          if (!from || !to) return false;
          const fromSide = (wire.meta?.fromSide as EdgeSide | undefined) ?? "right";
          const toSide = (wire.meta?.toSide as EdgeSide | undefined) ?? "left";
          const curve = boundEdgePair(rectForNode(from), rectForNode(to), fromSide, toSide);
          return curvedWireIntersectsRect(curve.start, fromSide, curve.end, toSide, marqueeWorld);
        }).map((wire) => wire.id);
        const base = drag.additive ? state.selectedNodeIds : [];
        state.selectMany([...base, ...hits]);
        const wireBase = drag.additive ? selectedWireIds : [];
        setSelectedWireIds([...new Set([...wireBase, ...wireHits])]);
        return;
      }

      if (drag.kind === "card") {
        setDraggingNodeId(null);
        useBlueprintStore.getState().setDraggingNodes?.([]);
        lastGuidesRef.current = null;
        setAlignmentGuides(null);
        const dockTargetId = stickyDockTargetIdRef.current;
        stickyDockTargetIdRef.current = null;
        setStickyDockTargetId(null);
        if (nearIslandRef.current) {
          nearIslandRef.current = false;
          window.dispatchEvent(new CustomEvent("heming:card-drag-leave-island"));
        }
        const wasNearDrawer = nearDrawerRef.current;
        if (wasNearDrawer) {
          nearDrawerRef.current = false;
          window.dispatchEvent(new CustomEvent("heming:card-drag-leave-drawer"));
        }
        if (drag.moved) {
          const drawerFiles = extractCardDrawerFiles(
            useBlueprintStore.getState().nodes.find((item) => item.id === drag.nodeId),
          );
          if (drawerFiles.length > 0) {
            const folderKey = findDrawerFolderKeyAt(event.clientX, event.clientY);
            if (folderKey) {
              window.dispatchEvent(new CustomEvent("heming:card-drop-to-drawer", {
                detail: { folderKey, files: drawerFiles },
              }));
              for (const origin of drag.origins) {
                useBlueprintStore.getState().moveNodeTo(origin.id, origin.x, origin.y);
              }
              playHemingSound("done");
              window.dispatchEvent(new CustomEvent("heming:card-drag-leave-island"));
              return;
            }
          }
        }
        const overBoardDrop = Boolean(
          document.elementFromPoint?.(event.clientX, event.clientY)?.closest("[data-board-drop-id]"),
        );
        if (drag.moved && dockTargetId) {
          const state = useBlueprintStore.getState();
          const stickyNode = state.nodes.find((n) => n.id === drag.nodeId);
          const targetNode = state.nodes.find((n) => n.id === dockTargetId);
          if (stickyNode && targetNode && isStickyCard(stickyNode) && !isStickyCard(targetNode)) {
            const text = (stickyNode.summary || stickyNode.title || "").trim() || "便签";
            const note = createStickyNoteItem(text, getStickyCardColor(stickyNode));
            const existing = parseStickyNotes(targetNode.meta);
            void state
              .updateNode(targetNode.id, {
                meta: { ...(targetNode.meta ?? {}), stickyNotesJson: serializeStickyNotes([note, ...existing]) },
              })
              .then((ok) => {
                if (ok) {
                  void state.deleteNode(stickyNode.id);
                  playHemingSound("done");
                }
              });
            window.dispatchEvent(new CustomEvent("heming:card-drag-leave-island"));
            return;
          }
          if (stickyNode && targetNode && isTodoCard(stickyNode) && !isStickyCard(targetNode) && !isTodoCard(targetNode) && !isResourceCard(targetNode) && !isMediaCard(targetNode)) {
            const item = createAttachedTodoItem(stickyNode);
            const existing = parseAttachedTodos(targetNode.meta);
            void state
              .updateNode(targetNode.id, {
                meta: { ...(targetNode.meta ?? {}), todoItemsJson: serializeAttachedTodos([item, ...existing]) },
              })
              .then((ok) => {
                if (ok) {
                  if (item.linkedTaskId && item.linkedTeamId) {
                    void updateTeamTask(item.linkedTeamId, item.linkedTaskId, {
                      todoGroupId: targetNode.id,
                      todoGroupTitle: targetNode.title,
                    }).then(() => window.dispatchEvent(new CustomEvent("heming:task-drawer-refresh"))).catch(() => undefined);
                  }
                  void state.deleteNode(stickyNode.id);
                  playHemingSound("done");
                }
              });
            window.dispatchEvent(new CustomEvent("heming:card-drag-leave-island"));
            return;
          }
          if (stickyNode && targetNode && isTimeCard(stickyNode) && isUniversalCard(targetNode)) {
            const range = parseTimeCardRange(stickyNode) ?? createDefaultTimeRange();
            void state
              .updateNode(targetNode.id, {
                dueLabel: formatTimeRangeBadge(range.startAtMs, range.endAtMs),
                meta: encodeEmbeddedTimeRangeMeta(targetNode.meta, range, true),
              })
              .then((ok) => {
                if (ok) {
                  void state.deleteNode(stickyNode.id);
                  playHemingSound("done");
                }
              });
            window.dispatchEvent(new CustomEvent("heming:card-drag-leave-island"));
            return;
          }
        }
        if (drag.moved && overBoardDrop) {
          for (const origin of drag.origins) {
            useBlueprintStore.getState().moveNodeTo(origin.id, origin.x, origin.y);
          }
        } else if (drag.moved) {
          for (const origin of drag.origins) {
            void useBlueprintStore.getState().commitNodePosition(origin.id);
          }
          useBlueprintStore.getState().recordNodeMoveUndo(drag.origins);
          const state = useBlueprintStore.getState();
          const currentFrames = framesFromNodes(state.nodes);
          for (const origin of drag.origins) {
            const node = state.nodes.find((item) => item.id === origin.id);
            const frameId = node?.meta?.frameId;
            if (!node || typeof frameId !== "string") continue;
            const frame = currentFrames.find((item) => item.id === frameId);
            if (!frame) continue;
            const rect = cardRect(node);
            const inside = rect.x >= frame.x
              && rect.y >= frame.y
              && rect.x + rect.w <= frame.x + frame.w
              && rect.y + rect.h <= frame.y + frame.h;
            if (!inside) void useBlueprintStore.getState().updateNode(node.id, { meta: clearFrameMeta(node.meta) });
          }
        }
        window.dispatchEvent(new CustomEvent("heming:card-drag-leave-island"));
        return;
      }

      if (drag.kind === "frame") {
        if (drag.moved) {
          void useBlueprintStore.getState().commitFramePosition(drag.frameId);
          useBlueprintStore.getState().recordNodeMoveUndo(drag.origins);
        }
        if (nearIslandRef.current) {
          nearIslandRef.current = false;
          window.dispatchEvent(new CustomEvent("heming:card-drag-leave-island"));
        }
        return;
      }

      void finishWire(drag, event);
    };

    const onCancel = () => {
      const drag = dragRef.current;
      if (!drag) return;
      dragRef.current = null;
      if (drag.kind === "card") {
        for (const origin of drag.origins) {
          useBlueprintStore.getState().moveNodeTo(origin.id, origin.x, origin.y);
        }
      }
      if (drag.kind === "frame") {
        useBlueprintStore.getState().moveFrameTo(drag.frameId, drag.originX, drag.originY);
      }
      if (nearIslandRef.current) {
        nearIslandRef.current = false;
        window.dispatchEvent(new CustomEvent("heming:card-drag-leave-island"));
      }
      if (nearDrawerRef.current) {
        nearDrawerRef.current = false;
        window.dispatchEvent(new CustomEvent("heming:card-drag-leave-drawer"));
      }
      lastGuidesRef.current = null;
      setAlignmentGuides(null);
      setDraggingNodeId(null);
      useBlueprintStore.getState().setDraggingNodes?.([]);
      setMarquee(null);
      setPanning(false);
    };

    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);

  return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
    };
  }, [selectedWireIds, showInlineError, toWorldPoint]);

  // 引脚上的 pointerdown 先被桌面捕获（记录起点），松手时用它区分「点引脚」与「拉线」。
  useEffect(() => {
    if (!pending) {
      if (dragRef.current?.kind === "wire") dragRef.current = null;
      return;
    }
    if (dragRef.current?.kind === "wire") return;
    const start = lastPointerDownRef.current;
    if (!start) return;
    dragRef.current = {
      kind: "wire",
      startX: start.x,
      startY: start.y,
      fromNode: pending.fromNode,
      fromPin: pending.fromPin,
      moved: false,
    };
  }, [pending]);

  // 出错提示 4 秒后自己退场，不挡着继续拖第二根线。
  useEffect(() => {
    if (!inlineError) return;
    const timer = window.setTimeout(() => setInlineError(null), 4000);

  return () => window.clearTimeout(timer);
  }, [inlineError]);

  const createRelatedCard = async (direction: "right" | "down") => {
    const store = useBlueprintStore.getState();
    const source = store.selectedNodeId
      ? store.nodes.find((node) => node.id === store.selectedNodeId)
      : undefined;
    if (!source) return null;
    const outPin = PIN_SLOTS[source.kind].find((spec) => spec.dir === "out");
    const node = await store.createNode({
      kind: "work",
      title: DEFAULT_NODE_TITLE.work,
      x: direction === "right" ? source.x + 320 : source.x,
      y: direction === "right" ? source.y : source.y + cardHeight(source.kind) + 28,
    });
    if (!node) return null;
    if (direction === "right" && outPin) {
      const toPin = PIN_SLOTS.work.find((spec) => spec.dir === "in" && spec.type === outPin.type);
      if (toPin) {
        const result = await useBlueprintStore.getState().connect({
          fromNode: source.id,
          fromPin: outPin.id,
          toNode: node.id,
          toPin: toPin.id,
          type: outPin.type,
        });
        if (!result.ok) showInlineError(node.id, result.message);
      }
    }
    store.select(node.id);
    setAutoEditNodeId(node.id);
    return node;
  };

  const createCardAtCenter = async () => {
    const store = useBlueprintStore.getState();
    const world = screenToWorld(
      { x: sizeRef.current.w / 2, y: sizeRef.current.h / 2 },
      viewportRef.current,
      sizeRef.current,
    );
    const node = await store.createNode({
      kind: "work",
      title: DEFAULT_NODE_TITLE.work,
      x: world.x + DROP_OFFSET,
      y: world.y + DROP_OFFSET,
    });
    if (!node) return;
    store.select(node.id);
    setAutoEditNodeId(node.id);
  };

  useEffect(() => {
    if (createCardRequest === 0) return;
    void createCardAtCenter();
  }, [createCardRequest]);

  useEffect(() => {
    if (!focusNodeRequest || handledFocusTokenRef.current === focusNodeRequest.token) return;
    handledFocusTokenRef.current = focusNodeRequest.token;
    const node = nodeMap.get(focusNodeRequest.nodeId);
    if (!node) return;
    const center = { x: sizeRef.current.w / 2, y: sizeRef.current.h / 2 };
    const zoom = viewportRef.current.zoom;
    setViewport((current) => ({
      zoom: current.zoom,
      pan: {
        x: -(node.x + 134 - center.x) * zoom,
        y: -(node.y + cardHeight(node.kind) / 2 - center.y) * zoom,
      },
    }));
  }, [focusNodeRequest, nodeMap]);

  useEffect(() => {
    if (!followedUserId) return;
    const cursor = collaborators[followedUserId];
    if (!cursor) return;
    const center = { x: sizeRef.current.w / 2, y: sizeRef.current.h / 2 };
    setViewport((current) => ({
      zoom: current.zoom,
      pan: { x: -(cursor.x - center.x) * current.zoom, y: -(cursor.y - center.y) * current.zoom },
    }));
  }, [collaborators, followedUserId]);

  const handleDeskPointerMove = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (!teamId || localOnly) return;
    const now = performance.now();
    if (now - lastPresenceAtRef.current < 80) return;
    lastPresenceAtRef.current = now;
    const world = toWorldPoint(event.clientX, event.clientY);
    const storeState = useBlueprintStore.getState();
    const drag = dragRef.current;
    const draggedNode = drag?.kind === "card"
      ? storeState.nodes.find((n) => n.id === drag.nodeId)
      : undefined;
    const hovered = draggedNode?.id ?? hitTestCard(storeState.nodes, world);
    const mode = drag?.kind === "card" ? "drag" : drag?.kind === "wire" ? "wire" : "browse";
    void sendTeamPresence(teamId, {
      x: world.x,
      y: world.y,
      mode,
      ...(storeState.activeBoardScope === "team" ? { boardId: storeState.activeBoardId } : {}),
      ...(hovered ? { nodeId: hovered } : {}),
      ...(draggedNode ? { nodeX: Math.round(draggedNode.x), nodeY: Math.round(draggedNode.y) } : {}),
    }).catch(() => undefined);
  }, [localOnly, teamId, toWorldPoint]);

  // 团队看板实时刷新：切回窗口或每隔 15 秒静默对齐画桌卡片、子看板列表与成员在线状态
  useEffect(() => {
    if (localOnly || activeBoardScope !== "team" || !teamId) return;
    if (!useAuthStore.getState().token) return;
    const syncBoard = () => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      void useBlueprintStore.getState().refresh();
      void useBlueprintStore.getState().refreshMembers?.();
      void useBlueprintStore.getState().refreshTeamBoards?.();
      void useSocialStore.getState().refreshAll();
    };
    const onVisibility = () => {
      if (document.visibilityState === "visible") syncBoard();
    };
    window.addEventListener("focus", syncBoard);
    document.addEventListener("visibilitychange", onVisibility);
    const timer = window.setInterval(syncBoard, 15_000);
    return () => {
      window.removeEventListener("focus", syncBoard);
      document.removeEventListener("visibilitychange", onVisibility);
      window.clearInterval(timer);
    };
  }, [activeBoardScope, localOnly, teamId]);
  const grid = gridBackground(viewport, size);
  const errorNode = inlineError ? nodeMap.get(inlineError.nodeId) : undefined;
  const activeWireMenuWire = wireMenu ? wires.find((w) => w.id === wireMenu.wireId) ?? null : null;

  const selectionBounds = useMemo(() => {
    if (selectedNodeIds.length < 2 || marquee || draggingNodeId) return null;
    const selected = nodes.filter((n) => selectedNodeIds.includes(n.id));
    if (selected.length < 2) return null;
    const frameIds = selected.map((node) => node.meta?.frameId).filter((id): id is string => typeof id === "string");
    if (frameIds.length === selected.length && new Set(frameIds).size === 1) return null;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const node of selected) {
      const r = rectForNode(node);
      minX = Math.min(minX, r.x);
      minY = Math.min(minY, r.y);
      maxX = Math.max(maxX, r.x + r.w);
      maxY = Math.max(maxY, r.y + r.h);
    }
    return { x: minX - 10, y: minY - 10, w: maxX - minX + 20, h: maxY - minY + 20 };
  }, [draggingNodeId, marquee, nodes, rectForNode, selectedNodeIds]);

  const selectionPopoverPos = useMemo(() => {
    if (!selectionBounds) return null;
    const center = { x: size.w / 2, y: size.h / 2 };
    const worldX = selectionBounds.x + selectionBounds.w / 2;
    const worldY = selectionBounds.y;
    const screen = {
      x: center.x + viewport.pan.x + viewport.zoom * (worldX - center.x),
      y: center.y + viewport.pan.y + viewport.zoom * (worldY - center.y),
    };
    return {
      x: Math.max(120, Math.min(size.w - 120, screen.x)),
      y: Math.max(68, Math.min(size.h - 60, screen.y - 12)),
    };
  }, [selectionBounds, size, viewport]);

  const handlePeelSticky = useCallback(async (
    parentNode: BlueprintNodeDTO,
    note: StickyNote,
    dropAt?: { x: number; y: number },
  ) => {
    const state = useBlueprintStore.getState();
    const remaining = parseStickyNotes(parentNode.meta).filter((item) => item.id !== note.id);
    const ok = await state.updateNode(parentNode.id, {
      meta: { ...(parentNode.meta ?? {}), stickyNotesJson: serializeStickyNotes(remaining) },
    });
    if (!ok) return;
    await state.createNode({
      kind: "work",
      title: note.text.split(/\r?\n/)[0]!.slice(0, 48) || "便签",
      summary: note.text,
      x: Math.round(dropAt ? dropAt.x - 108 : parentNode.x + CARD_W + 28),
      y: Math.round(dropAt ? dropAt.y - 54 : parentNode.y + 24),
      meta: { cardType: "sticky", stickyColor: note.color },
    });
    playHemingSound("done");
  }, []);

  const handlePeelTodo = useCallback(async (
    parentNode: BlueprintNodeDTO,
    item: AttachedTodoItem,
    dropAt?: { x: number; y: number },
  ) => {
    const state = useBlueprintStore.getState();
    const created = await state.createNode({
      kind: "work",
      title: item.text,
      summary: "",
      ownerId: item.ownerId,
      ownerName: item.ownerName,
      dueLabel: item.dueLabel,
      x: Math.round(dropAt ? dropAt.x - CARD_W_TODO / 2 : parentNode.x + CARD_W + 28),
      y: Math.round(dropAt ? dropAt.y - 42 : parentNode.y + 24),
      meta: {
        cardType: "todo",
        cardColor: item.color,
        ...(item.linkedTaskId ? { linkedTodoTaskId: item.linkedTaskId } : {}),
        ...(item.linkedTeamId ? { linkedTodoTeamId: item.linkedTeamId } : {}),
      },
    });
    if (!created) return;
    if (item.done) await state.updateNode(created.id, { status: "accepted" });
    const remaining = parseAttachedTodos(parentNode.meta).filter((todo) => todo.id !== item.id);
    const ok = await state.updateNode(parentNode.id, {
      meta: { ...(parentNode.meta ?? {}), todoItemsJson: serializeAttachedTodos(remaining) },
    });
    if (!ok) {
      await state.deleteNode(created.id);
      return;
    }
    if (item.linkedTaskId && item.linkedTeamId) {
      void updateTeamTask(item.linkedTeamId, item.linkedTaskId, {
        todoGroupId: null,
        todoGroupTitle: "",
      }).then(() => window.dispatchEvent(new CustomEvent("heming:task-drawer-refresh"))).catch(() => undefined);
    }
    playHemingSound("done");
  }, []);

  const startPeelTodo = useCallback((
    event: ReactPointerEvent<HTMLElement>,
    parentNode: BlueprintNodeDTO,
    item: AttachedTodoItem,
  ) => {
    if (event.button !== 0) return;
    const local = toLocalPoint(event.clientX, event.clientY);
    const next = {
      node: parentNode,
      item,
      startX: event.clientX,
      startY: event.clientY,
      x: local.x,
      y: local.y,
      moved: false,
    };
    peelingTodoRef.current = next;
    setPeelingTodo(next);
  }, [toLocalPoint]);

  const startPeelSticky = useCallback((
    event: ReactPointerEvent<HTMLElement>,
    parentNode: BlueprintNodeDTO,
    note: StickyNote,
  ) => {
    if (event.button !== 0) return;
    const local = toLocalPoint(event.clientX, event.clientY);
    const next = {
      node: parentNode,
      note,
      startX: event.clientX,
      startY: event.clientY,
      x: local.x,
      y: local.y,
      moved: false,
    };
    peelingStickyRef.current = next;
    setPeelingSticky(next);
  }, [toLocalPoint]);

  useEffect(() => {
    if (!peelingSticky) return;
    const onMove = (event: PointerEvent) => {
      const drag = peelingStickyRef.current;
      if (!drag) return;
      const local = toLocalPoint(event.clientX, event.clientY);
      const moved = drag.moved || Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY) > 4;
      const next = { ...drag, x: local.x, y: local.y, moved };
      peelingStickyRef.current = next;
      setPeelingSticky(next);
    };
    const onUp = (event: PointerEvent) => {
      const drag = peelingStickyRef.current;
      peelingStickyRef.current = null;
      setPeelingSticky(null);
      if (!drag?.moved) return;
      const world = toWorldPoint(event.clientX, event.clientY);
      void handlePeelSticky(drag.node, drag.note, { x: world.x, y: world.y });
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp, { once: true });
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
    };
  }, [handlePeelSticky, peelingSticky, toLocalPoint, toWorldPoint]);

  useEffect(() => {
    if (!peelingTodo) return;
    const onMove = (event: PointerEvent) => {
      const drag = peelingTodoRef.current;
      if (!drag) return;
      const local = toLocalPoint(event.clientX, event.clientY);
      const moved = drag.moved || Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY) > 4;
      const next = { ...drag, x: local.x, y: local.y, moved };
      peelingTodoRef.current = next;
      setPeelingTodo(next);
    };
    const onUp = (event: PointerEvent) => {
      const drag = peelingTodoRef.current;
      peelingTodoRef.current = null;
      setPeelingTodo(null);
      if (!drag?.moved) return;
      const world = toWorldPoint(event.clientX, event.clientY);
      void handlePeelTodo(drag.node, drag.item, { x: world.x, y: world.y });
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp, { once: true });
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
    };
  }, [handlePeelTodo, peelingTodo, toLocalPoint, toWorldPoint]);

  const chooseMediaFromDeskMenu = () => {
    if (!deskMenu) return;
    mediaPlacementRef.current = { x: deskMenu.worldX, y: deskMenu.worldY };
    setDeskMenu(null);
    mediaInputRef.current?.click();
  };

  const handleFileDrop = (event: ReactDragEvent<HTMLDivElement>) => {
    let scheduleRaw = "";
    try {
      if (event.dataTransfer && typeof event.dataTransfer.getData === "function") {
        scheduleRaw = event.dataTransfer.getData(SCHEDULE_CARD_DRAG_MIME);
      }
    } catch {
      /* 忽略 */
    }
    if (scheduleRaw) {
      try {
        const schedEv = JSON.parse(scheduleRaw) as Partial<TimelineEvent>;
        if (schedEv && typeof schedEv.id === "string" && typeof schedEv.title === "string") {
          event.preventDefault();
          setFileDropActive(false);
          const world = toWorldPoint(event.clientX, event.clientY);
          const startAtMs = typeof schedEv.startAtMs === "number" ? schedEv.startAtMs : Date.now();
          const endAtMs = typeof schedEv.endAtMs === "number" ? Math.max(startAtMs + 15 * 60_000, schedEv.endAtMs) : startAtMs + 60 * 60_000;
          const isTimed = resolveScheduleCategory({
            category: schedEv.category,
            kind: schedEv.kind,
            allDay: schedEv.allDay,
          }) === "schedule";
          const baseMeta: Record<string, string | number | boolean> = {
            scheduleEventId: schedEv.id,
          };
          const meta = isTimed
            ? encodeEmbeddedTimeRangeMeta(
                baseMeta,
                {
                  startAtMs,
                  endAtMs,
                  ...(schedEv.allDay ? { allDay: true } : {}),
                  ...(schedEv.originLabel ? { note: schedEv.originLabel } : {}),
                  ...(schedEv.kind === "fixed_event" ? { locked: true } : {}),
                },
                true,
              )
            : baseMeta;
          void useBlueprintStore.getState().createNode({
            kind: "work",
            title: schedEv.title,
            summary: schedEv.summary || schedEv.originLabel || "",
            dueLabel: isTimed ? formatTimeRangeBadge(startAtMs, endAtMs) : toLocalDateKey(startAtMs),
            x: Math.round(world.x - 138),
            y: Math.round(world.y - 48),
            meta,
          }).then((created) => {
            if (!created) return;
            useScheduleStore.getState().markLinkedNode(schedEv.id!, created.id);
            useBlueprintStore.getState().select(created.id);
            useBlueprintStore.getState().pushNotice(`已将「${schedEv.title}」拖入画桌生成万能卡`, "quiet");
            window.dispatchEvent(new CustomEvent("heming:schedule-card-dropped"));
          });
          return;
        }
      } catch {
        /* 忽略无效 JSON */
      }
    }

    let transferData = "";
    try {
      if (event.dataTransfer && typeof event.dataTransfer.getData === "function") {
        transferData = event.dataTransfer.getData(CANVAS_FILE_DRAG_MIME);
      }
    } catch {
      // 浏览器原生文件拖放可能没有自定义 MIME；继续走 files 分支。
    }
    const transferred = parseCanvasFileDrag(transferData);
    if (transferred) {
      event.preventDefault();
      setFileDropActive(false);
      window.dispatchEvent(new CustomEvent("heming:drawer-drag-end"));
      if (transferred.originScope === "personal" && activeBoardScope === "team" && transferred.cloudSynced === false) {
        useBlueprintStore.getState().pushNotice("这个文件还只在个人看板本地，请先保存到云端再拖入团队看板。", "conflict");
        return;
      }
      const world = toWorldPoint(event.clientX, event.clientY);
      const state = useBlueprintStore.getState();
      const mediaKind = mediaKindFor(transferred.name, transferred.mime);
      const isMedia = transferred.kind === "media" && mediaKind !== null;
      const width = isMedia ? 252 : 276;
      void state.createNode({
        kind: "work",
        title: transferred.name.replace(/\.[^.]+$/, "") || transferred.name,
        summary: "",
        x: Math.round(world.x - width / 2),
        y: Math.round(world.y - 36),
        meta: isMedia
          ? {
              cardType: "media",
              mediaJson: serializeMedia({
                fileId: transferred.fileId,
                name: transferred.name,
                mime: transferred.mime,
                size: transferred.size,
                kind: mediaKind,
                width: MEDIA_DEFAULT_WIDTH,
                aspectRatio: MEDIA_DEFAULT_ASPECT_RATIO,
                tilt: 0,
                uploadedAt: transferred.uploadedAt,
              }),
            }
          : {
              cardType: "resource",
              resourcesJson: serializeResourceFiles([{
                fileId: transferred.fileId,
                name: transferred.name,
                mime: transferred.mime,
                size: transferred.size,
                uploadedAt: transferred.uploadedAt,
              }]),
            },
      }).then((created) => {
        if (!created) return;
        useBlueprintStore.getState().select(created.id);
      });
      return;
    }
    const files = Array.from(event.dataTransfer?.files ?? []);
    if (files.length === 0) return;
    const mediaFiles = files.filter(isMediaFile);
    const resourceFiles = files.filter((file) => !isMediaFile(file));
    if (mediaFiles.length === 0 && resourceFiles.length === 0) return;
    event.preventDefault();
    setFileDropActive(false);
    const world = toWorldPoint(event.clientX, event.clientY);
    if (mediaFiles.length > 0) void placeMediaFiles(mediaFiles, world);
    if (resourceFiles.length > 0) void placeResourceFiles(resourceFiles, world);
  };

  const canCreateTodoOnBoard =
    activeBoardScope === "personal" || canManageTeamTasks(members, currentUserId);

  const handlePeelTimeCard = async (parent: BlueprintNodeDTO, range: EmbeddedTimeRange) => {
    const state = useBlueprintStore.getState();
    const created = await state.createNode({
      kind: "work",
      title: range.note ? `时间 · ${range.note}` : "时间卡",
      summary: "",
      dueLabel: formatTimeRangeBadge(range.startAtMs, range.endAtMs),
      x: Math.round(parent.x + CARD_W + 32),
      y: Math.round(parent.y),
      meta: {
        ...encodeEmbeddedTimeRangeMeta({}, range, true),
        cardType: "time",
      },
    });
    if (created) {
      await state.updateNode(parent.id, {
        dueLabel: "",
        meta: clearEmbeddedTimeRangeMeta(parent.meta),
      });
      state.select(created.id);
      playHemingSound("done");
    }
  };

  const createFromDeskMenu = async (type: "universal" | "sticky" | "todo" | "resource" | "time") => {
    if (!deskMenu) return;
    if (type === "todo" && !canCreateTodoOnBoard) {
      useBlueprintStore.getState().pushNotice("团队画板只有组长或管理者可以创建待办卡。", "quiet");
      return;
    }
    const { worldX, worldY } = deskMenu;
    setDeskMenu(null);
    const state = useBlueprintStore.getState();
    const defaultTime = type === "time" ? createDefaultTimeRange() : null;
    const created = await state.createNode(
      type === "sticky"
        ? {
            kind: "work",
            title: "便签",
            summary: "",
            x: Math.round(worldX - 108),
            y: Math.round(worldY - 36),
            meta: { cardType: "sticky", stickyColor: "butter" },
          }
        : type === "todo"
          ? {
              kind: "work",
              title: "新待办",
              summary: "",
              dueLabel: "",
              x: Math.round(worldX - CARD_W / 2),
              y: Math.round(worldY - 36),
              meta: { cardType: "todo" },
            }
          : type === "time" && defaultTime
            ? {
                kind: "work",
                title: "时间卡",
                summary: "",
                dueLabel: formatTimeRangeBadge(defaultTime.startAtMs, defaultTime.endAtMs),
                x: Math.round(worldX - 140),
                y: Math.round(worldY - 36),
                meta: {
                  ...encodeEmbeddedTimeRangeMeta({}, defaultTime, true),
                  cardType: "time",
                },
              }
            : type === "resource"
            ? {
                kind: "work",
                title: "资料卡",
                summary: "",
                x: Math.round(worldX - CARD_W / 2),
                y: Math.round(worldY - 36),
                meta: { cardType: "resource" },
              }
            : {
                kind: "work",
                title: DEFAULT_NODE_TITLE.work,
                x: Math.round(worldX - CARD_W / 2),
                y: Math.round(worldY - 36),
              },
    );
    if (created) {
      state.select(created.id);
      setAutoEditNodeId(created.id);
    }
  };

  useEffect(() => {
    if (!deskMenu) return;
    setHoveredDeskItem("universal");
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)) return;
      if (event.key === "Escape") {
        event.preventDefault();
        setDeskMenu(null);
        return;
      }
      if (event.key === "1") { event.preventDefault(); void createFromDeskMenu("universal"); }
      else if (event.key === "2") { event.preventDefault(); void createFromDeskMenu("sticky"); }
      else if (event.key === "3" && canCreateTodoOnBoard) { event.preventDefault(); void createFromDeskMenu("todo"); }
      else if (event.key === "4") { event.preventDefault(); void createFromDeskMenu("time"); }
      else if (event.key === "5") { event.preventDefault(); void createFromDeskMenu("resource"); }
      else if (event.key === "6") { event.preventDefault(); chooseMediaFromDeskMenu(); }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [deskMenu, canCreateTodoOnBoard]);

  const selectedNodeIdSet = useMemo(() => new Set(selectedNodeIds), [selectedNodeIds]);
  const stableFinishAutoEdit = useCallback(() => setAutoEditNodeId(null), []);
  const peelHandlersRef = useRef({ handlePeelTodo, handlePeelSticky, handlePeelTimeCard });
  peelHandlersRef.current = { handlePeelTodo, handlePeelSticky, handlePeelTimeCard };
  const stablePeelTodo = useCallback(
    (parent: BlueprintNodeDTO, item: AttachedTodoItem) => {
      void peelHandlersRef.current.handlePeelTodo(parent, item);
    },
    [],
  );
  const stablePeelSticky = useCallback(
    (parent: BlueprintNodeDTO, note: StickyNote) => {
      void peelHandlersRef.current.handlePeelSticky(parent, note);
    },
    [],
  );
  const stablePeelTimeCard = useCallback(
    (parent: BlueprintNodeDTO, range: EmbeddedTimeRange) => {
      void peelHandlersRef.current.handlePeelTimeCard(parent, range);
    },
    [],
  );

  const handleWireSelect = useCallback((wireId: string, additive = false) => {
    setSelectedWireIds((current) => additive
      ? current.includes(wireId) ? current.filter((id) => id !== wireId) : [...current, wireId]
      : [wireId]);
    if (!additive) useBlueprintStore.getState().select(null);
  }, []);

  const handleWireContextMenu = useCallback((event: ReactMouseEvent, wireId: string) => {
    const local = toLocalPoint(event.clientX, event.clientY);
    setWireMenu({
      wireId,
      x: Math.max(12, Math.min(sizeRef.current.w - 168, local.x)),
      y: Math.max(12, Math.min(sizeRef.current.h - 96, local.y)),
    });
  }, [toLocalPoint]);

  const cssOrigin = viewportCssOrigin(viewport, size);
  const visibleNodes = useMemo(() => {
    if (!measuredRef.current || nodes.length <= 24 || size.w <= 0 || size.h <= 0) return nodes;
    const overscan = 600 / Math.max(0.25, viewport.zoom);
    const minX = -cssOrigin.x / viewport.zoom - overscan;
    const maxX = (size.w - cssOrigin.x) / viewport.zoom + overscan;
    const minY = -cssOrigin.y / viewport.zoom - overscan;
    const maxY = (size.h - cssOrigin.y) / viewport.zoom + overscan;
    return nodes.filter((node) => {
      if (selectedNodeIdSet.has(node.id) || draggingNodeId === node.id || autoEditNodeId === node.id) {
        return true;
      }
      const rect = rectForNode(node);
      return rect.x + rect.w >= minX && rect.x <= maxX && rect.y + rect.h >= minY && rect.y <= maxY;
    });
  }, [autoEditNodeId, cssOrigin.x, cssOrigin.y, draggingNodeId, nodeHeights, nodes, selectedNodeIdSet, size.h, size.w, viewport.zoom]);

  return (
    <div
      ref={deskRef}
      className={classNames("bp-desk", "v2-desk", panning && "bp-desk--panning", spacePressed && "bp-desk--grab", pending && "bp-desk--wiring", className)}
      role="application"
      aria-label="蓝图共创桌"
      data-testid="blueprint-desk"
      onPointerDown={handleDeskPointerDown}
      onPointerMove={handleDeskPointerMove}
      onPointerDownCapture={(event) => {
        lastPointerDownRef.current = { x: event.clientX, y: event.clientY };
      }}
      onContextMenu={handleDeskContextMenu}
      onDragOver={(event) => {
        const transfer = event.dataTransfer;
        const types = Array.from(transfer?.types ?? []);
        if (
          !types.includes("Files") &&
          !types.includes(CANVAS_FILE_DRAG_MIME) &&
          !types.includes(SCHEDULE_CARD_DRAG_MIME)
        ) {
          return;
        }
        event.preventDefault();
        transfer.dropEffect = "copy";
        setFileDropActive(true);
      }}
      onDragLeave={(event) => {
        const next = event.relatedTarget as Node | null;
        if (next && event.currentTarget.contains(next)) return;
        setFileDropActive(false);
      }}
      onDrop={handleFileDrop}
      onKeyDown={handleDeskKeyDown}
    >
      <input
        ref={mediaInputRef}
        className="bp-media-input"
        hidden
        type="file"
        accept="image/*,video/*"
        multiple
        aria-label="选择要添加到画布的媒体"
        onChange={(event) => {
          const files = Array.from(event.currentTarget.files ?? []);
          event.currentTarget.value = "";
          if (files.length > 0) void placeMediaFiles(files);
        }}
      />

      {fileDropActive ? (
        <div className="bp-media-drop-hint" aria-hidden="true">
          <span>文件</span>
          <strong>松手生成媒体卡或资料卡</strong>
        </div>
      ) : null}

      {mediaBusy || resourceDropBusy ? (
        <div className="bp-media-status" role="status">正在把文件添加到画布…</div>
      ) : null}

      <div className="bp-grid" aria-hidden="true" style={grid} />
      {/* 一级标题只给读屏与文档大纲：共创桌是页面主体，卡片标题是它的二级。 */}
      <h1 className="bp-sr-only">共创桌</h1>

      <div
        ref={worldOriginRef}
        className="bp-world-origin"
        data-testid="blueprint-canvas"
        data-zoom={viewport.zoom}
        style={{
          transform: `translate(${Math.round(cssOrigin.x)}px, ${Math.round(cssOrigin.y)}px)`,
        }}
      >
        <div ref={worldRef} className="bp-world" style={{ transform: `scale(${viewport.zoom})` }}>
        {frames.map((frame) => (
          <section
            key={frame.id}
            className="bp-frame"
            data-frame-id={frame.id}
            style={{ left: frame.x, top: frame.y, width: frame.w, height: frame.h }}
            aria-label={`分组框 ${frame.title}`}
          >
            <header className="bp-frame-head" onPointerDown={(event) => handleFramePointerDown(event, frame)}>
              <div
                className="bp-frame-title"
                onClick={() => startFrameRename(frame)}
                title="点击改名；拖动标题栏整体移动"
              >
                {renamingFrameId === frame.id ? (
                  <input
                    className="bp-frame-title-input"
                    value={frameTitleDraft}
                    autoFocus
                    style={{ width: `${Math.min(22, Math.max(6, Array.from(frameTitleDraft).length + 1))}ch` }}
                    onChange={(event) => setFrameTitleDraft(event.target.value)}
                    onBlur={() => void commitFrameRename()}
                    onKeyDown={(event) => {
                      event.stopPropagation();
                      if (event.key === "Enter") void commitFrameRename();
                      if (event.key === "Escape") setRenamingFrameId(null);
                    }}
                  />
                ) : (
                  <span>{frame.title}</span>
                )}
              </div>
              <span className="bp-frame-count">{frame.nodeIds.length} 卡</span>
              <button
                type="button"
                className="bp-frame-transfer"
                aria-label={`传递分组 ${frame.title} 到其它看板`}
                title="复制或移动整个分组到其它看板"
                onPointerDown={(event) => event.stopPropagation()}
                onClick={(event) => {
                  event.stopPropagation();
                  window.dispatchEvent(new CustomEvent("heming:card-drag-near-island", {
                    detail: {
                      frameId: frame.id,
                      title: frame.title,
                      cardCount: frame.nodeIds.length,
                      shiftKey: event.shiftKey,
                    },
                  }));
                }}
              >
                <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M5 11 11 5M6 5h5v5" />
                </svg>
              </button>
              <button
                type="button"
                className="bp-frame-dissolve"
                aria-label={`解散分组框 ${frame.title}`}
                title="取消分组，不删除卡片与连线"
                onPointerDown={(event) => event.stopPropagation()}
                onClick={(event) => {
                  event.stopPropagation();
                  void useBlueprintStore.getState().dissolveFrame(frame.id);
                }}
              >
                取消分组
              </button>
            </header>
          </section>
        ))}
        {alignmentGuides?.vertical !== undefined ? (
          <div className="bp-align-guide bp-align-guide--v" style={{ left: alignmentGuides.vertical }} aria-hidden="true" />
        ) : null}
        {alignmentGuides?.horizontal !== undefined ? (
          <div className="bp-align-guide bp-align-guide--h" style={{ top: alignmentGuides.horizontal }} aria-hidden="true" />
        ) : null}
        {selectionBounds ? (
          <div
            className="bp-selection-box"
            aria-hidden="true"
            style={{
              left: selectionBounds.x,
              top: selectionBounds.y,
              width: selectionBounds.w,
              height: selectionBounds.h,
            }}
          />
        ) : null}
        <BlueprintWireLayer
          nodes={nodes}
          wires={wires}
          pending={pending}
          nodeHeights={nodeHeights}
          selectedWireIds={selectedWireIds}
          onWireSelect={handleWireSelect}
          onWireContextMenu={handleWireContextMenu}
        />
        {visibleCollaborators.map((cursor) => (
          <div
            key={cursor.userId}
            className="bp-collab-cursor"
            data-mode={cursor.mode}
            style={{ left: cursor.x, top: cursor.y }}
            aria-label={`${cursor.displayName} 的光标`}
          >
            <span className="bp-collab-dot" aria-hidden="true" />
            <span className="bp-collab-name">{cursor.displayName}</span>
          </div>
        ))}
        {sealMoment && nodeMap.get(sealMoment.nodeId) ? (
          <div
            className="bp-seal-stamp"
            style={{ left: nodeMap.get(sealMoment.nodeId)!.x + 226, top: nodeMap.get(sealMoment.nodeId)!.y - 9 }}
            aria-label="落印完成"
          >
            印
          </div>
        ) : null}
        {visibleNodes.map((node) => (
          <BlueprintNodeCard
            key={node.id}
            node={node}
            selected={selectedNodeIdSet.has(node.id)}
            dragging={draggingNodeId === node.id}
            autoEditTitle={autoEditNodeId === node.id}
            onFinishAutoEdit={stableFinishAutoEdit}
            lit={spotlight.lit.has(node.id)}
            dimmed={spotlight.dimmed.has(node.id)}
            conflicted={conflictSet.has(node.id) || collisionWires.has(node.id)}
            connectedPins={connectedPins.get(node.id) ?? EMPTY_PINS}
            collisionWires={collisionWires.get(node.id) ?? EMPTY_WIRES}
            collaborator={collaboratorByNode.get(node.id) ?? null}
            isWireSource={pending?.fromNode === node.id}
            wireTargetSide={pending?.hoverNodeId === node.id ? pending.hoverSide : null}
            stickyDockHover={stickyDockTargetId === node.id}
            peelingStickyId={peelingSticky?.note.id ?? null}
            peelingTodoId={peelingTodo?.item.id ?? null}
            onPeelTodo={stablePeelTodo}
            onPeelTodoStart={startPeelTodo}
            onPeelSticky={stablePeelSticky}
            onPeelStickyStart={startPeelSticky}
            onPeelTimeCard={stablePeelTimeCard}
            onCardPointerDown={handleCardPointerDown}
            onCardContextMenu={handleCardContextMenu}
          />
        ))}

      {inlineError && errorNode ? (
          <p
            className="bp-inline-error"
            role="status"
            style={{ left: errorNode.x, top: errorNode.y + rectForNode(errorNode).h + 6 }}
          >
            {inlineError.message}
          </p>
        ) : null}
        </div>
      </div>

      {peelingSticky?.moved ? (
        <div
          className={`bp-sticky-ghost bp-card-sticky-item--${peelingSticky.note.color}`}
          style={{ left: peelingSticky.x, top: peelingSticky.y }}
          aria-hidden="true"
        >
          <span>便签</span>
          <p>{peelingSticky.note.text}</p>
        </div>
      ) : null}

      {peelingTodo?.moved ? (
        <div
          className={`bp-todo-ghost bp-card-todo-item--${peelingTodo.item.color}`}
          style={{ left: peelingTodo.x, top: peelingTodo.y }}
          aria-hidden="true"
        >
          <span className="bp-todo-ghost-check" data-done={peelingTodo.item.done ? "true" : "false"} />
          <p>{peelingTodo.item.text}</p>
          <small>{peelingTodo.item.dueLabel || "未设时间"}</small>
        </div>
      ) : null}


      {marquee ? (
        <div
          className="bp-marquee"
          aria-hidden="true"
          style={{ left: marquee.x, top: marquee.y, width: marquee.w, height: marquee.h }}
        />
      ) : null}

      {selectionPopoverPos ? (
        <div
          className="bp-selection-popover"
          role="toolbar"
          aria-label="框选建组操作"
          style={{ left: selectionPopoverPos.x, top: selectionPopoverPos.y }}
          onPointerDown={(event) => event.stopPropagation()}
        >
          <span className="bp-selection-count">已选 {selectedNodeIds.length} 卡</span>
          <button
            type="button"
            className="bp-selection-primary"
            onClick={() => void useBlueprintStore.getState().groupSelectedNodes(undefined, nodeHeightsRef.current)}
          >
            建组
          </button>
          <button type="button" onClick={() => void useBlueprintStore.getState().alignSelectedNodes()}>
            水平对齐
          </button>
          <button type="button" className="bp-selection-danger" onClick={() => void useBlueprintStore.getState().deleteSelectedNodes()}>
            删除
          </button>
        </div>
      ) : null}

      {wireMenu && activeWireMenuWire ? (
        <div
          className="bp-wire-menu"
          role="menu"
          aria-label="连线操作"
          style={{ left: wireMenu.x, top: wireMenu.y }}
          onPointerDown={(event) => event.stopPropagation()}
        >
          <button
            type="button"
            role="menuitem"
            onClick={() => void useBlueprintStore.getState().toggleWireBold(wireMenu.wireId)}
          >
            {activeWireMenuWire.meta?.bold ? "取消加粗" : "加粗连线"}
          </button>
          <div className="bp-wire-style-group" role="group" aria-label="连线颜色">
            <span>颜色</span>
            {["#2b2925", "#a63d2e", "#3e6f63", "#b07b2d", "#4b5f7a", "#7a4f8f"].map((color) => (
              <button
                key={color}
                type="button"
                className="bp-wire-color-dot"
                aria-label={`连线颜色 ${color}`}
                aria-pressed={activeWireMenuWire.meta?.wireColor === color}
                style={{ background: color }}
                onClick={() => {
                  void useBlueprintStore.getState().setWireStyle(wireMenu.wireId, { color });
                }}
              />
            ))}
            <button
              type="button"
              className="bp-wire-style-reset"
              onClick={() => void useBlueprintStore.getState().setWireStyle(wireMenu.wireId, { color: null })}
            >
              默认
            </button>
          </div>
          <div className="bp-wire-style-group" role="group" aria-label="连线粗细">
            <span>粗细</span>
            {[1.8, 3, 4.5, 6].map((width) => (
              <button
                key={width}
                type="button"
                className="bp-wire-width-chip"
                aria-label={`连线粗细 ${width}`}
                aria-pressed={activeWireMenuWire.meta?.wireWidth === width}
                onClick={() => void useBlueprintStore.getState().setWireStyle(wireMenu.wireId, { width })}
              >
                {width === 1.8 ? "细" : width === 3 ? "中" : width === 4.5 ? "粗" : "特粗"}
              </button>
            ))}
          </div>
          <button
            type="button"
            role="menuitem"
            className="bp-wire-menu-danger"
            onClick={() => {
              const id = wireMenu.wireId;
              setWireMenu(null);
              void useBlueprintStore.getState().disconnect(id);
            }}
          >
            断开连线
          </button>
        </div>
      ) : null}

      {deskMenu ? (() => {
        const vw = typeof window !== "undefined" ? window.innerWidth : 1280;
        const vh = typeof window !== "undefined" ? window.innerHeight : 800;
        const clampedX = Math.max(290, Math.min(vw - 290, deskMenu.x));
        const clampedY = Math.max(104, Math.min(vh - 110, deskMenu.y));
        const defTime = createDefaultTimeRange();
        const timeTag = formatTimeRangeBadge(defTime.startAtMs, defTime.endAtMs).split(" ")[1] ?? "时段";
        const fanItems: Array<{
          id: "universal" | "sticky" | "todo" | "time" | "resource" | "media";
          key: string;
          label: string;
          ariaLabel: string;
          tag: string;
          desc: string;
          accent: string;
          angle: string;
          arcY: string;
          disabled?: boolean;
          title?: string;
          onClick: () => void;
        }> = [
          {
            id: "universal",
            key: "1",
            label: "万能卡",
            ariaLabel: "新建万能卡",
            tag: "自由画布",
            desc: "万能卡 · 四边连线，可嵌入时间/便签/待办",
            accent: "var(--v2-ink)",
            angle: "-8deg",
            arcY: "10px",
            onClick: () => void createFromDeskMenu("universal"),
          },
          {
            id: "sticky",
            key: "2",
            label: "便签",
            ariaLabel: "新建便签",
            tag: "随手记",
            desc: "便签 · 轻量灵感便贴，可拖入万能卡",
            accent: "var(--v2-amber)",
            angle: "-4.5deg",
            arcY: "4px",
            onClick: () => void createFromDeskMenu("sticky"),
          },
          {
            id: "todo",
            key: "3",
            label: "待办",
            ariaLabel: `新建待办${canCreateTodoOnBoard ? "" : "（仅管理者）"}`,
            tag: canCreateTodoOnBoard ? "清单任务" : "仅管理者",
            desc: canCreateTodoOnBoard ? "待办 · 勾选完成、截止时间与成员认领" : "团队画板只有组长或管理者可以创建待办卡",
            accent: "var(--v2-sage)",
            angle: "-1.5deg",
            arcY: "0px",
            disabled: !canCreateTodoOnBoard,
            title: canCreateTodoOnBoard ? undefined : "团队画板只有组长或管理者可以创建待办卡",
            onClick: () => void createFromDeskMenu("todo"),
          },
          {
            id: "time",
            key: "4",
            label: "时间卡",
            ariaLabel: "新建时间卡",
            tag: timeTag,
            desc: "时间卡 · 自定义时间范围，可拖入万能卡内部",
            accent: "var(--v2-cinnabar)",
            angle: "1.5deg",
            arcY: "0px",
            onClick: () => void createFromDeskMenu("time"),
          },
          {
            id: "resource",
            key: "5",
            label: "资料卡",
            ariaLabel: "新建资料卡",
            tag: "附件文档",
            desc: "资料卡 · 挂载文档/表格/PDF 共享预览",
            accent: "var(--v2-slate)",
            angle: "4.5deg",
            arcY: "4px",
            onClick: () => void createFromDeskMenu("resource"),
          },
          {
            id: "media",
            key: "6",
            label: "媒体",
            ariaLabel: "添加媒体",
            tag: "图 / 视频",
            desc: "媒体 · 插入图片、GIF 或视频到画桌",
            accent: "#8b5e3c",
            angle: "8deg",
            arcY: "10px",
            onClick: chooseMediaFromDeskMenu,
          },
        ];
        const activeMeta = fanItems.find((item) => item.id === hoveredDeskItem) ?? fanItems[0];
        return (
          <div
            className="bp-desk-fan-menu"
            data-testid="desk-context-menu"
            role="menu"
            aria-label="新建画桌卡片"
            style={{ left: clampedX, top: clampedY }}
            onPointerDown={(event) => event.stopPropagation()}
          >
            <div className="bp-fan-row">
              {fanItems.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  role="menuitem"
                  className="bp-fan-slot"
                  aria-label={item.ariaLabel}
                  disabled={item.disabled}
                  title={item.title}
                  onMouseEnter={() => setHoveredDeskItem(item.id)}
                  onFocus={() => setHoveredDeskItem(item.id)}
                  onClick={item.onClick}
                >
                  <span
                    className="bp-fan-card"
                    style={
                      {
                        "--fan-accent": item.accent,
                        "--fan-angle": item.angle,
                        "--fan-arc-y": item.arcY,
                      } as React.CSSProperties
                    }
                  >
                    <div>
                      <div className="bp-fan-card-top">
                        <span className="bp-fan-key">{item.key}</span>
                        <span className="bp-fan-dot" aria-hidden="true" />
                      </div>
                      <div className="bp-fan-title">{item.label}</div>
                      <div className="bp-fan-tag">{item.tag}</div>
                    </div>
                    <span className="bp-fan-bar" aria-hidden="true" />
                  </span>
                </button>
              ))}
            </div>
            <div className="bp-fan-caption" aria-live="polite">
              <span>{activeMeta.desc}</span>
              <span className="bp-fan-caption-muted">· 按 1–6 快建</span>
            </div>
          </div>
        );
      })() : null}

      {nodes.length === 0 ? (
        <div className="bp-empty-mark" aria-live="polite">
          <span className="bp-empty-seal" aria-hidden="true">空</span>
          <p>{`右键空白处新建卡片 · 左键拖框多选 · ${shortcutLabel("G")} 成组`}</p>
        </div>
      ) : null}

      {dossierNode ? <DiveInDossier node={dossierNode} /> : null}
    </div>
  );
}