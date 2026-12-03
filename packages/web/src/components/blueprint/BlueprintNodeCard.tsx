/**
 * 画桌卡片：
 * - 万能卡只承载内容与传递，不再带左上完成钮或右上删除钮；
 * - 待办卡单独呈现内容、时间、人员与完成状态；
 * - 便签卡与万能卡附着便签共用同一套贴纸数据；
 * - 悬停四边居中出 4 个极简圆点（top/right/bottom/left），从任意圆点拖出即可连线。
 */
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type {
  DragEvent as ReactDragEvent,
  KeyboardEvent as ReactKeyboardEvent,
  MouseEvent as ReactMouseEvent,
  PointerEvent as ReactPointerEvent,
} from "react";
import { PIN_SLOTS, type BlueprintNodeDTO, type BlueprintWireDTO } from "../../lib/v2Contract.js";
import { KIND_LABEL } from "../../lib/blueprint/derive.js";
import {
  getStickyCardColor,
  isStickyCard,
  isTodoCard,
  parseStickyNotes,
  serializeStickyNotes,
  STICKY_COLORS,
  type StickyColor,
  type StickyNote,
} from "../../lib/blueprint/stickyNotes.js";
import { CARD_COLORS, getCardColor, type CardColor } from "../../lib/blueprint/cardColors.js";
import { playHemingSound } from "../../lib/audio/hemingSound.js";
import { createTeamTask, fetchFileBlob, fetchFileBlobUrl, updateTeamTask, uploadFile } from "../../lib/api.js";
import {
  formatResourceBytes,
  isResourceCard,
  parseResourceFiles,
  serializeResourceFiles,
  resourceCardWidth,
  resourceFileFormat,
  resourcePreviewKind,
  resourcePreviewLabel,
  resourcePreviewUnavailableReason,
  RESOURCE_MAX_WIDTH,
  RESOURCE_MIN_WIDTH,
  type ResourceFileRef,
} from "../../lib/blueprint/resources.js";
import {
  parseAttachedTodos,
  serializeAttachedTodos,
  type AttachedTodoItem,
} from "../../lib/blueprint/todoItems.js";
import type { OfficePreviewResult } from "../../lib/docs/officePreview.js";
import { CANVAS_FILE_DRAG_MIME, encodeCanvasFileDrag, type CanvasFileDragPayload } from "../../lib/blueprint/fileDrag.js";
import { OfficeResourcePreview } from "./OfficeResourcePreview.js";
import { PdfResourcePreview } from "./PdfResourcePreview.js";
import { WordResourcePreview } from "./WordResourcePreview.js";
import { isMediaCard, isMediaFile, parseMedia, MEDIA_MAX_WIDTH, MEDIA_MIN_WIDTH, serializeMedia } from "../../lib/blueprint/media.js";
import {
  clearEmbeddedTimeRangeMeta,
  encodeEmbeddedTimeRangeMeta,
  formatTimeRangeBadge,
  isTimeCard,
  isUniversalCard,
  parseEmbeddedTimeRange,
  parseTimeCardRange,
  type EmbeddedTimeRange,
} from "../../lib/blueprint/timeRangeCard.js";
import { TimeRangeCard } from "./TimeRangeCard.js";
import { useAuthStore } from "../../store/auth.js";
import { useBlueprintStore } from "../../store/blueprint.js";
import { useVaultStore } from "../../lib/vault/store.js";
import { cardHeight, cardWidth, type EdgeSide } from "./geometry.js";

export interface BlueprintStamp {
  id: string;
  name: string;
  kind: "human" | "ai";
  avatarText: string;
}

export const STAMP_DRAG_MIME = "application/x-heming-stamp";


function beginFileDrag(event: ReactDragEvent<HTMLElement>, payload: CanvasFileDragPayload): void {
  event.stopPropagation();
  event.dataTransfer?.setData(CANVAS_FILE_DRAG_MIME, encodeCanvasFileDrag(payload));
  event.dataTransfer?.setData("text/plain", payload.name);
  if (event.dataTransfer) event.dataTransfer.effectAllowed = "copy";
  window.dispatchEvent(new CustomEvent("heming:drawer-drag-start"));
}

function endFileDrag(): void {
  window.dispatchEvent(new CustomEvent("heming:drawer-drag-end"));
}

function ArrowUpRightIcon() {
  return (
    <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M5 11 11 5M6 5h5v5" />
    </svg>
  );
}

function ClockIcon() {
  return (
    <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="8" cy="8" r="5.5" />
      <path d="M8 4.8V8l2.2 1.4" />
    </svg>
  );
}

function PaperclipIcon() {
  return (
    <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M6.2 8.8l3.6-3.6a2.3 2.3 0 013.2 3.2l-4.8 4.8a3.7 3.7 0 01-5.2-5.2l5-5" />
    </svg>
  );
}

function ResizeIcon() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M9 13h4V9M12.5 3.5l-9 9" />
      <path d="M6.2 3.5h-.2v.2M3.5 6.2v-.2h.2" />
    </svg>
  );
}

function ResourceFormatIcon({ file, compact = false }: { file: ResourceFileRef; compact?: boolean }) {
  const format = resourceFileFormat(file);
  return (
    <span
      className={`bp-resource-file-icon bp-resource-file-icon--${format.id}${compact ? " is-compact" : ""}`}
      data-format={format.id}
      aria-hidden="true"
    >
      <span className="bp-resource-file-icon-fold" />
      <b>{format.short}</b>
    </span>
  );
}

function PersonIcon() {
  return (
    <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="8" cy="5.3" r="2.4" />
      <path d="M3.5 13c.5-2.4 2.2-3.8 4.5-3.8s4 1.4 4.5 3.8" />
    </svg>
  );
}

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

function todoToDatetimeLocalValue(raw: string | undefined): string {
  if (!raw) return "";
  const normalized = raw.trim().replace(" ", "T");
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(normalized)) return normalized.slice(0, 16);
  const parsed = Date.parse(raw);
  if (Number.isNaN(parsed)) return "";
  const date = new Date(parsed);
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}T${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

function formatTodoDueLabel(datetimeLocal: string): string {
  return datetimeLocal ? datetimeLocal.replace("T", " ").slice(0, 16) : "";
}

function quickTodoDueValue(preset: "today" | "tomorrow" | "friday"): string {
  const now = new Date();
  const target = new Date(now);
  if (preset === "tomorrow") target.setDate(now.getDate() + 1);
  if (preset === "friday") {
    const diff = (5 - now.getDay() + 7) % 7 || 7;
    target.setDate(now.getDate() + diff);
  }
  return `${target.getFullYear()}-${pad2(target.getMonth() + 1)}-${pad2(target.getDate())}T18:00`;
}


export interface BlueprintNodeCardProps {
  node: BlueprintNodeDTO;
  selected: boolean;
  dragging?: boolean;
  autoEditTitle?: boolean;
  onFinishAutoEdit?: () => void;
  lit: boolean;
  dimmed: boolean;
  conflicted: boolean;
  connectedPins: ReadonlySet<string>;
  collisionWires: readonly BlueprintWireDTO[];
  collaborator?: { displayName: string; mode: "browse" | "drag" | "wire" } | null;
  isWireSource?: boolean;
  wireTargetSide?: EdgeSide | null;
  stickyDockHover?: boolean;
  peelingStickyId?: string | null;
  peelingTodoId?: string | null;
  onPeelTodo?: (node: BlueprintNodeDTO, item: AttachedTodoItem) => void;
  onPeelTodoStart?: (event: ReactPointerEvent<HTMLElement>, node: BlueprintNodeDTO, item: AttachedTodoItem) => void;
  onPeelSticky?: (node: BlueprintNodeDTO, note: StickyNote) => void;
  onPeelStickyStart?: (event: ReactPointerEvent<HTMLElement>, node: BlueprintNodeDTO, note: StickyNote) => void;
  onPeelTimeCard?: (node: BlueprintNodeDTO, range: EmbeddedTimeRange) => void;
  onCardPointerDown: (event: ReactPointerEvent<HTMLElement>, nodeId: string) => void;
  onCardContextMenu: (event: ReactMouseEvent<HTMLElement>, nodeId: string) => void;
}

function classNames(...values: Array<string | false | null | undefined>): string {
  return values.filter(Boolean).join(" ");
}

export const BlueprintNodeCard = memo(function BlueprintNodeCard({
  node,
  selected,
  dragging = false,
  autoEditTitle = false,
  onFinishAutoEdit,
  lit,
  dimmed,
  conflicted,
  collaborator = null,
  isWireSource = false,
  wireTargetSide = null,
  stickyDockHover = false,
  peelingStickyId = null,
  peelingTodoId = null,
  onPeelTodo,
  onPeelTodoStart,
  onPeelSticky,
  onPeelStickyStart,
  onPeelTimeCard,
  onCardPointerDown,
  onCardContextMenu,
}: BlueprintNodeCardProps) {
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState(node.title);
  const [stickyDraft, setStickyDraft] = useState(() => node.summary || (node.title === "便签" ? "" : node.title));
  const [draggingAttachedStickyId, setDraggingAttachedStickyId] = useState<string | null>(null);
  const [resourceBusy, setResourceBusy] = useState(false);
  const [resourceError, setResourceError] = useState<string | null>(null);
  const [openingResourceId, setOpeningResourceId] = useState<string | null>(null);
  const [previewFileId, setPreviewFileId] = useState<string | null>(null);
  const [resourcePreview, setResourcePreview] = useState<{
    status: "loading" | "ready" | "error";
    fileId: string;
    kind: "image" | "text" | "office" | "pdf" | "word";
    text: string;
    imageUrl: string | null;
    office: OfficePreviewResult | null;
    error: string | null;
    truncated: boolean;
  } | null>(null);
  const [mediaUrl, setMediaUrl] = useState<string | null>(null);
  const [mediaLoading, setMediaLoading] = useState(false);
  const [mediaError, setMediaError] = useState<string | null>(null);
  const [mediaResizeWidth, setMediaResizeWidth] = useState<number | null>(null);
  const [resourceResizeWidth, setResourceResizeWidth] = useState<number | null>(null);
  const [todoPopover, setTodoPopover] = useState<"time" | "person" | null>(null);
  const [todoDueDraft, setTodoDueDraft] = useState("");
  const [todoPopoverBusy, setTodoPopoverBusy] = useState(false);
  const [todoPopoverError, setTodoPopoverError] = useState("");
  const inputRef = useRef<HTMLInputElement | null>(null);
  const stickyInputRef = useRef<HTMLTextAreaElement | null>(null);
  const todoContentRef = useRef<HTMLTextAreaElement | null>(null);
  const stickyListRef = useRef<HTMLDivElement | null>(null);
  const stickyFlipRef = useRef<Map<string, { x: number; y: number }> | null>(null);
  const activeTeamId = useBlueprintStore((state) => state.teamId);
  const blueprintLocalOnly = useBlueprintStore((state) => state.localOnly);
  const teamMembers = useBlueprintStore((state) => state.members);
  const authUser = useAuthStore((state) => state.user);
  const stickyCard = isStickyCard(node);
  const todoCard = isTodoCard(node);
  const resourceCard = isResourceCard(node);
  const mediaCard = isMediaCard(node);
  const universalCard = isUniversalCard(node);
  const timeCard = isTimeCard(node);
  const embeddedTimeRange = useMemo(() => parseEmbeddedTimeRange(node), [node]);
  const standaloneTimeRange = useMemo(() => (timeCard ? parseTimeCardRange(node) : null), [node, timeCard]);
  const [addingTimeCard, setAddingTimeCard] = useState(false);
  const media = useMemo(() => parseMedia(node.meta), [node.meta]);
  const displayedMediaWidth = mediaResizeWidth ?? media?.width ?? 252;
  const displayedResourceWidth = resourceResizeWidth ?? resourceCardWidth(node.meta);
  const stickyColor = getStickyCardColor(node);
  const cardColor = getCardColor(node);

  useEffect(() => {
    if (!stickyCard) return;
    setStickyDraft(node.summary || (node.title === "便签" ? "" : node.title));
  }, [node.summary, node.title, stickyCard]);

  useEffect(() => {
    if (!media) {
      setMediaUrl(null);
      setMediaError(null);
      setMediaLoading(false);
      return;
    }
    let cancelled = false;
    let objectUrl: string | null = null;
    setMediaLoading(true);
    setMediaError(null);
    void fetchFileBlobUrl(media.fileId)
      .then((url) => {
        if (cancelled) {
          if (typeof URL.revokeObjectURL === "function") URL.revokeObjectURL(url);
          return;
        }
        objectUrl = url;
        setMediaUrl(url);
      })
      .catch((error) => {
        if (!cancelled) setMediaError(error instanceof Error ? error.message : "媒体加载失败");
      })
      .finally(() => {
        if (!cancelled) setMediaLoading(false);
      });
    return () => {
      cancelled = true;
      if (objectUrl && typeof URL.revokeObjectURL === "function") URL.revokeObjectURL(objectUrl);
    };
  }, [media?.fileId]);

  const persistMediaWidth = async (width: number) => {
    if (!media) return;
    const next = { ...media, width: Math.round(Math.max(MEDIA_MIN_WIDTH, Math.min(MEDIA_MAX_WIDTH, width))) };
    await useBlueprintStore.getState().updateNode(node.id, {
      meta: { ...(node.meta ?? {}), mediaJson: serializeMedia(next) },
    });
  };

  const persistResourceWidth = async (width: number) => {
    const next = Math.round(Math.max(RESOURCE_MIN_WIDTH, Math.min(RESOURCE_MAX_WIDTH, width)));
    await useBlueprintStore.getState().updateNode(node.id, {
      meta: { ...(node.meta ?? {}), resourceWidth: next },
    });
  };

  const startResourceResize = (event: ReactPointerEvent<HTMLButtonElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    const startX = event.clientX;
    const startWidth = displayedResourceWidth;
    let latestWidth = startWidth;
    const onMove = (moveEvent: PointerEvent) => {
      latestWidth = Math.max(RESOURCE_MIN_WIDTH, Math.min(RESOURCE_MAX_WIDTH, startWidth + moveEvent.clientX - startX));
      setResourceResizeWidth(latestWidth);
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      setResourceResizeWidth(null);
      void persistResourceWidth(latestWidth);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp, { once: true });
  };

  const startMediaResize = (event: ReactPointerEvent<HTMLButtonElement>) => {
    if (!media || event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    const startX = event.clientX;
    const startWidth = displayedMediaWidth;
    let latestWidth = startWidth;
    const onMove = (moveEvent: PointerEvent) => {
      latestWidth = Math.max(MEDIA_MIN_WIDTH, Math.min(MEDIA_MAX_WIDTH, startWidth + moveEvent.clientX - startX));
      setMediaResizeWidth(latestWidth);
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      setMediaResizeWidth(null);
      void persistMediaWidth(latestWidth);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp, { once: true });
  };



  useEffect(() => {
    if (!autoEditTitle) return;
    if (stickyCard) {
      const frame = window.requestAnimationFrame(() => {
        stickyInputRef.current?.focus();
      });
      return () => window.cancelAnimationFrame(frame);
    }
    if (todoCard) {
      setTitleDraft(node.title);
      const frame = window.requestAnimationFrame(() => {
        todoContentRef.current?.focus();
        todoContentRef.current?.select();
      });
      return () => window.cancelAnimationFrame(frame);
    }
    setTitleDraft(node.title);
    setEditingTitle(true);
  }, [autoEditTitle, node.title, stickyCard, todoCard]);

  useEffect(() => {
    if (!editingTitle) return;
    const frame = window.requestAnimationFrame(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [editingTitle]);

  const stamps: BlueprintStamp[] = useMemo(() => {
    const raw = node.meta?.stampsJson;
    if (typeof raw !== "string" || !raw) return [];
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed)
        ? parsed.filter((item): item is BlueprintStamp => Boolean(item && typeof item.id === "string"))
        : [];
    } catch {
      return [];
    }
  }, [node.meta?.stampsJson]);

  const isDone = node.status === "accepted";

  const commitTitleEdit = async () => {
    setEditingTitle(false);
    onFinishAutoEdit?.();
    const trimmed = titleDraft.trim();
    if (!trimmed || trimmed === node.title) {
      setTitleDraft(node.title);
      return;
    }
    const updated = await useBlueprintStore.getState().updateNode(node.id, { title: trimmed });
    if (!updated) return;
    if (todoCard) {
      const current = useBlueprintStore.getState().nodes.find((item) => item.id === node.id);
      if (current) await syncTodoTaskToDrawer(current, owners[0] ?? null);
    }
    for (const todo of attachedTodos) {
      if (!todo.linkedTaskId || !todo.linkedTeamId) continue;
      void updateTeamTask(todo.linkedTeamId, todo.linkedTaskId, { todoGroupTitle: trimmed })
        .then(() => window.dispatchEvent(new CustomEvent("heming:task-drawer-refresh")))
        .catch(() => undefined);
    }
  };

  const handleToggleDone = async (event: ReactMouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    const nextDone = !isDone;
    const updated = await useBlueprintStore.getState().updateNode(node.id, { status: nextDone ? "accepted" : "active" });
    if (updated && todoCard) await syncTodoTaskStatus(nextDone);
  };

  const handleRemoveStamp = async (event: ReactMouseEvent<HTMLButtonElement>, stampId: string) => {
    event.stopPropagation();
    const nextMeta = { ...(node.meta ?? {}), stampsJson: JSON.stringify(stamps.filter((item) => item.id !== stampId)) };
    await useBlueprintStore.getState().updateNode(node.id, { meta: nextMeta });
  };

  const handleEdgePortDown = (
    event: ReactPointerEvent<HTMLButtonElement>,
    side: EdgeSide,
  ) => {
    if (event.button !== 0) return;
    event.stopPropagation();
    const slots = PIN_SLOTS[node.kind];
    const slot =
      slots.find((item) => item.dir === "out") ??
      slots[0];
    if (!slot) return;
    const cardEl = event.currentTarget.closest("[data-node-id]") as HTMLElement | null;
    const h = (cardEl && cardEl.offsetHeight > 0 ? cardEl.offsetHeight : 0) || cardHeight(node.kind);
    const width = cardWidth(node);
    const point =
      side === "top"
        ? { x: node.x + width / 2, y: node.y }
        : side === "right"
          ? { x: node.x + width, y: node.y + h / 2 }
          : side === "bottom"
            ? { x: node.x + width / 2, y: node.y + h }
            : { x: node.x, y: node.y + h / 2 };
    useBlueprintStore.getState().startWire(node.id, slot.id, point, side);
  };

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLElement>) => {
    if (event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    useBlueprintStore.getState().select(node.id);
  };

  const owners = useMemo(() => {
    const raw = node.meta?.ownerIdsJson;
    if (typeof raw === "string" && raw) {
      try {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          const valid = parsed.filter((item): item is { userId: string; displayName: string } =>
            Boolean(item && typeof item.userId === "string" && typeof item.displayName === "string"),
          );
          if (valid.length > 0) return valid;
        }
      } catch {
        /* 忽略异常 JSON */
      }
    }
    const validOwner = node.ownerName && node.ownerName !== "待认领" ? node.ownerName : "";
    return validOwner ? [{ userId: node.ownerId ?? validOwner, displayName: validOwner }] : [];
  }, [node.meta?.ownerIdsJson, node.ownerId, node.ownerName]);
  const ownerSummary = owners.map((item) => item.displayName).join("、");
  const todoOwnerOptions = useMemo(() => {
    const map = new Map<string, { userId: string; displayName: string; online?: boolean }>();
    for (const owner of owners) map.set(owner.userId, owner);
    for (const member of teamMembers) {
      map.set(member.userId, { userId: member.userId, displayName: member.displayName, online: member.online });
    }
    if (authUser && !map.has(authUser.id)) map.set(authUser.id, { userId: authUser.id, displayName: authUser.displayName, online: true });
    return [...map.values()];
  }, [authUser, owners, teamMembers]);

  async function syncTodoTaskToDrawer(subject: BlueprintNodeDTO, owner: { userId: string; displayName: string } | null) {
    if (blueprintLocalOnly || !activeTeamId) {
      if (owner) useBlueprintStore.getState().pushNotice("本机桌面不会同步任务抽屉，加入团队后会自动生效。", "quiet");
      return false;
    }
    const linkedTaskId = typeof subject.meta?.linkedTodoTaskId === "string" ? subject.meta.linkedTodoTaskId : "";
    const linkedTeamId = typeof subject.meta?.linkedTodoTeamId === "string" && subject.meta.linkedTodoTeamId
      ? subject.meta.linkedTodoTeamId
      : activeTeamId;
    const dueAt = typeof subject.meta?.todoDueAt === "string" && subject.meta.todoDueAt ? subject.meta.todoDueAt : null;
    try {
      if (linkedTaskId) {
        await updateTeamTask(linkedTeamId, linkedTaskId, {
          title: subject.title,
          detail: subject.summary ?? "",
          assigneeId: owner?.userId ?? null,
          dueAt,
          status: owner ? "doing" : "todo",
        });
      } else {
        const created = await createTeamTask(activeTeamId, {
          title: subject.title,
          detail: subject.summary ?? "",
          assigneeId: owner?.userId ?? null,
          dueAt,
          priority: "normal",
        });
        if (owner) {
          try {
            await updateTeamTask(activeTeamId, created.id, { status: "doing" });
          } catch {
            /* 已带执行人，抽屉仍会按 assigned + todo 归入进行中。 */
          }
        }
        await useBlueprintStore.getState().updateNode(subject.id, {
          meta: { ...subject.meta, linkedTodoTaskId: created.id, linkedTodoTeamId: activeTeamId },
        });
      }
      window.dispatchEvent(new CustomEvent("heming:task-drawer-refresh"));
      return true;
    } catch (error) {
      setTodoPopoverError(error instanceof Error ? error.message : "任务抽屉同步失败");
      return false;
    }
  }

  async function syncTodoTaskStatus(done: boolean) {
    const current = useBlueprintStore.getState().nodes.find((item) => item.id === node.id);
    const linkedTaskId = typeof current?.meta?.linkedTodoTaskId === "string" ? current.meta.linkedTodoTaskId : "";
    const linkedTeamId = typeof current?.meta?.linkedTodoTeamId === "string" ? current.meta.linkedTodoTeamId : activeTeamId;
    if (!current || !linkedTaskId || !linkedTeamId) return;
    try {
      await updateTeamTask(linkedTeamId, linkedTaskId, done
        ? { status: "done", result: current.summary?.trim() || "已在画布标记完成" }
        : { status: "doing" });
      window.dispatchEvent(new CustomEvent("heming:task-drawer-refresh"));
    } catch {
      /* 画布状态已更新；抽屉同步失败不打断用户 */
    }
  };

  const attachedStickies = useMemo(() => parseStickyNotes(node.meta), [node.meta]);
  const attachedTodos = useMemo(() => parseAttachedTodos(node.meta), [node.meta]);
  const resourceFiles = useMemo(() => parseResourceFiles(node.meta).slice(0, 1), [node.meta]);
  const resourceFilesKey = resourceFiles.map((file) => `${file.fileId}:${file.name}:${file.mime}`).join("|");
  const selectedResourceFile = useMemo(
    () => resourceFiles.find((file) => file.fileId === previewFileId) ?? null,
    [previewFileId, resourceFiles],
  );
  const selectedResourceFormat = selectedResourceFile ? resourceFileFormat(selectedResourceFile) : null;

  useEffect(() => {
    if (resourceFiles.length === 0) {
      setPreviewFileId(null);
      setResourcePreview(null);
      return;
    }
    setPreviewFileId((current) => current && resourceFiles.some((file) => file.fileId === current) ? current : resourceFiles[0]!.fileId);
  }, [resourceFilesKey]);

  useEffect(() => {
    if (!selectedResourceFile) {
      setResourcePreview(null);
      return;
    }
    let cancelled = false;
    let objectUrl: string | null = null;
    const file = selectedResourceFile;
    setResourcePreview({
      status: "loading",
      fileId: file.fileId,
      kind: "text",
      text: "",
      imageUrl: null,
      office: null,
      error: null,
      truncated: false,
    });
    void (async () => {
      const kind = resourcePreviewKind(file);
      if (kind === "unsupported") {
        if (!cancelled) {
          setResourcePreview({
            status: "error",
            fileId: file.fileId,
            kind: "text",
            text: "",
            imageUrl: null,
            office: null,
            error: resourcePreviewUnavailableReason(file) ?? "这个格式暂不支持卡内预览。",
            truncated: false,
          });
        }
        return;
      }
      const blob = await fetchFileBlob(file.fileId);
      if (cancelled) return;
      if (kind === "office" && /\.docx$/i.test(file.name)) {
        objectUrl = URL.createObjectURL(blob);
        if (cancelled) {
          if (typeof URL.revokeObjectURL === "function") URL.revokeObjectURL(objectUrl);
          return;
        }
        setResourcePreview({
          status: "ready",
          fileId: file.fileId,
          kind: "word",
          text: "",
          imageUrl: objectUrl,
          office: null,
          error: null,
          truncated: false,
        });
        return;
      }
      if (kind === "pdf") {
        objectUrl = URL.createObjectURL(blob);
        if (cancelled) {
          if (typeof URL.revokeObjectURL === "function") URL.revokeObjectURL(objectUrl);
          return;
        }
        setResourcePreview({
          status: "ready",
          fileId: file.fileId,
          kind: "pdf",
          text: "",
          imageUrl: objectUrl,
          office: null,
          error: null,
          truncated: false,
        });
        return;
      }
      if (kind === "image") {
        objectUrl = URL.createObjectURL(blob);
        if (cancelled) {
          if (typeof URL.revokeObjectURL === "function") URL.revokeObjectURL(objectUrl);
          return;
        }
        setResourcePreview({
          status: "ready",
          fileId: file.fileId,
          kind: "image",
          text: "",
          imageUrl: objectUrl,
          office: null,
          error: null,
          truncated: false,
        });
        return;
      }
      const format = resourceFileFormat(file);
      const structured = kind === "office" || (format.id === "excel" && /\.csv$/i.test(file.name));
      if (structured) {
        const { parseOfficePreview } = await import("../../lib/docs/officePreview.js");
        const office = await parseOfficePreview(blob, file.name);
        if (cancelled) return;
        setResourcePreview({
          status: office.ok ? "ready" : "error",
          fileId: file.fileId,
          kind: "office",
          text: "",
          imageUrl: null,
          office,
          error: office.ok ? null : office.error,
          truncated: false,
        });
        return;
      }
      const { parseDocument } = await import("../../lib/docs/parse.js");
      const parsed = await parseDocument(blob, file.name);
      if (cancelled) return;
      if (!parsed.ok) {
        setResourcePreview({
          status: "error",
          fileId: file.fileId,
          kind: "text",
          text: "",
          imageUrl: null,
          office: null,
          error: parsed.error ?? "文档解析失败。",
          truncated: false,
        });
        return;
      }
      setResourcePreview({
        status: "ready",
        fileId: file.fileId,
        kind: "text",
        text: parsed.text.slice(0, 1_600),
        imageUrl: null,
        office: null,
        error: null,
        truncated: parsed.truncated || parsed.text.length > 1_600,
      });
    })().catch((error) => {
      if (!cancelled) {
        setResourcePreview({
          status: "error",
          fileId: file.fileId,
          kind: "text",
          text: "",
          imageUrl: null,
          office: null,
          error: error instanceof Error ? error.message : "资料预览失败",
          truncated: false,
        });
      }
    });
    return () => {
      cancelled = true;
      if (objectUrl && typeof URL.revokeObjectURL === "function") URL.revokeObjectURL(objectUrl);
    };
  }, [previewFileId, resourceFilesKey]);

  const hasStamps = stamps.length > 0;
  const stickyOrderKey = attachedStickies.map((note) => note.id).join("|");

  const captureStickyLayout = () => {
    const root = stickyListRef.current;
    if (!root) return;
    const next = new Map<string, { x: number; y: number }>();
    for (const element of root.querySelectorAll<HTMLElement>("[data-sticky-id]")) {
      const id = element.dataset.stickyId;
      if (!id) continue;
      const rect = element.getBoundingClientRect();
      next.set(id, { x: rect.left, y: rect.top });
    }
    stickyFlipRef.current = next;
  };

  useLayoutEffect(() => {
    const previous = stickyFlipRef.current;
    stickyFlipRef.current = null;
    if (!previous || previous.size === 0) return;
    if (typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const root = stickyListRef.current;
    if (!root) return;
    for (const element of root.querySelectorAll<HTMLElement>("[data-sticky-id]")) {
      const id = element.dataset.stickyId;
      const before = id ? previous.get(id) : undefined;
      if (!before || typeof element.animate !== "function") continue;
      const after = element.getBoundingClientRect();
      const dx = before.x - after.x;
      const dy = before.y - after.y;
      if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) continue;
      element.animate(
        [
          { translate: `${dx}px ${dy}px`, offset: 0 },
          { translate: "0 0", offset: 1 },
        ],
        { duration: 240, easing: "cubic-bezier(0.22, 0.84, 0.34, 1)" },
      );
    }
  }, [stickyOrderKey]);


  const commitStickyDraft = async () => {
    onFinishAutoEdit?.();
    const trimmed = stickyDraft.trim();
    const nextTitle = trimmed ? trimmed.split(/\r?\n/)[0]!.slice(0, 48) : "便签";
    if (trimmed === node.summary && nextTitle === node.title) return;
    await useBlueprintStore.getState().updateNode(node.id, {
      title: nextTitle,
      summary: trimmed,
    });
  };

  const handleStickyColorChange = async (color: StickyColor) => {
    await useBlueprintStore.getState().updateNode(node.id, {
      meta: { ...(node.meta ?? {}), cardType: "sticky", stickyColor: color },
    });
  };

  const handleTodoColorChange = async (color: CardColor) => {
    await useBlueprintStore.getState().updateNode(node.id, {
      meta: { ...(node.meta ?? {}), cardType: "todo", cardColor: color },
    });
  };

  const persistAttachedStickies = async (next: StickyNote[]) => {
    return useBlueprintStore.getState().updateNode(node.id, {
      meta: { ...(node.meta ?? {}), stickyNotesJson: serializeStickyNotes(next) },
    });
  };

  const handleRemoveAttachedSticky = async (event: ReactMouseEvent<HTMLButtonElement>, noteId: string) => {
    event.stopPropagation();
    await persistAttachedStickies(attachedStickies.filter((item) => item.id !== noteId));
  };

  const reorderAttachedSticky = async (sourceId: string, targetId: string) => {
    if (!sourceId || sourceId === targetId) return;
    const next = [...attachedStickies];
    const sourceIndex = next.findIndex((item) => item.id === sourceId);
    const targetIndex = next.findIndex((item) => item.id === targetId);
    if (sourceIndex < 0 || targetIndex < 0) return;
    const [moved] = next.splice(sourceIndex, 1);
    if (!moved) return;
    next.splice(targetIndex, 0, moved);
    captureStickyLayout();
    const ok = await persistAttachedStickies(next);
    if (!ok) stickyFlipRef.current = null;
  };

  const persistAttachedTodos = async (next: AttachedTodoItem[]) => {
    await useBlueprintStore.getState().updateNode(node.id, {
      meta: { ...(node.meta ?? {}), todoItemsJson: serializeAttachedTodos(next) },
    });
  };

  const toggleAttachedTodo = async (event: ReactMouseEvent<HTMLButtonElement>, item: AttachedTodoItem) => {
    event.stopPropagation();
    const nextDone = !item.done;
    await persistAttachedTodos(attachedTodos.map((todo) => (
      todo.id === item.id ? { ...todo, done: nextDone } : todo
    )));
    if (item.linkedTaskId && item.linkedTeamId) {
      void updateTeamTask(item.linkedTeamId, item.linkedTaskId, nextDone
        ? { status: "done", result: item.text.trim() || "已在万能卡内标记完成" }
        : { status: "doing" })
        .then(() => window.dispatchEvent(new CustomEvent("heming:task-drawer-refresh")))
        .catch(() => undefined);
    }
  };

  const removeAttachedTodo = async (event: ReactMouseEvent<HTMLButtonElement>, itemId: string) => {
    event.stopPropagation();
    const item = attachedTodos.find((todo) => todo.id === itemId);
    await persistAttachedTodos(attachedTodos.filter((todo) => todo.id !== itemId));
    if (item?.linkedTaskId && item.linkedTeamId) {
      void updateTeamTask(item.linkedTeamId, item.linkedTaskId, {
        todoGroupId: null,
        todoGroupTitle: "",
      }).then(() => window.dispatchEvent(new CustomEvent("heming:task-drawer-refresh"))).catch(() => undefined);
    }
  };

  const uploadResources = async (files: FileList | null) => {
    if (!files || files.length === 0 || resourceBusy || resourceFiles.length > 0) return;
    const incoming = Array.from(files);
    const accepted = incoming.filter((file) => !isMediaFile(file));
    const rejectedMedia = incoming.length - accepted.length;
    if (rejectedMedia > 0) {
      setResourceError("图片、GIF 和视频请使用媒体卡，资料卡只接收文档与资料文件。");
    } else {
      setResourceError(null);
    }
    if (accepted.length === 0) return;
    setResourceBusy(true);
    try {
      const added: ResourceFileRef[] = [];
      for (const file of accepted.slice(0, 1)) {
        const uploaded = await uploadFile(file);
        added.push({
          fileId: uploaded.id,
          name: uploaded.name,
          mime: uploaded.mime,
          size: uploaded.size,
          uploadedAt: Date.now(),
        });
      }
      const next = added.slice(0, 1);
      await useBlueprintStore.getState().updateNode(node.id, {
        meta: { ...(node.meta ?? {}), resourcesJson: serializeResourceFiles(next) },
      });
      if (added[0]) setPreviewFileId(added[0].fileId);
      playHemingSound("done");
    } catch (error) {
      setResourceError(error instanceof Error ? error.message : "资料上传失败");
    } finally {
      setResourceBusy(false);
    }
  };

  const openResource = async (fileId: string, name: string) => {
    setOpeningResourceId(fileId);
    setResourceError(null);
    try {
      const url = await fetchFileBlobUrl(fileId);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = name;
      anchor.rel = "noopener";
      anchor.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 2_000);
    } catch (error) {
      setResourceError(error instanceof Error ? error.message : "资料打开失败");
    } finally {
      setOpeningResourceId(null);
    }
  };

  const removeResource = async (event: ReactMouseEvent<HTMLButtonElement>, fileId: string) => {
    event.stopPropagation();
    await useBlueprintStore.getState().updateNode(node.id, {
      meta: { ...(node.meta ?? {}), resourcesJson: serializeResourceFiles(resourceFiles.filter((item) => item.fileId !== fileId)) },
    });
  };

  if (mediaCard) {
    return (
      <article
        data-testid={`blueprint-node-${node.id}`}
        data-node-id={node.id}
        data-kind={node.kind}
        data-card-type="media"
        data-selected={selected ? "true" : undefined}
        data-dimmed={dimmed ? "true" : undefined}
        className={classNames(
          "bp-card",
          "bp-card--media",
          selected && "bp-card--selected",
          dragging && "bp-card--dragging",
          lit && "bp-card--lit",
          dimmed && "bp-card--dimmed",
          conflicted && "bp-card--conflict",
        )}
        style={{ left: node.x, top: node.y, width: displayedMediaWidth }}
        tabIndex={0}
        role="group"
        aria-label={`媒体 ${media?.name ?? node.title}`}
        onPointerDown={(event) => {
          if (event.button !== 0) return;
          if ((event.target as HTMLElement).closest("button, input, .bp-media-tape")) return;
          onCardPointerDown(event, node.id);
        }}
        onContextMenu={(event) => {
          event.preventDefault();
          event.stopPropagation();
          onCardContextMenu(event, node.id);
        }}
        onKeyDown={handleKeyDown}
      >
        <figure
          className="bp-media-print"
          style={{ aspectRatio: media?.aspectRatio ?? 4 / 3, transform: `rotate(${media?.tilt ?? 0}deg)` }}
        >
          <span
            className="bp-media-tape"
            draggable={Boolean(media)}
            title="拖动胶带把原文件放进任务资料袋"
            aria-label={media ? `拖出媒体文件 ${media.name}` : undefined}
            onPointerDown={(event) => event.stopPropagation()}
            onDragStart={(event) => {
              if (!media) return;
              beginFileDrag(event, {
                fileId: media.fileId,
                name: media.name,
                mime: media.mime,
                size: media.size,
                uploadedAt: media.uploadedAt,
                kind: "media",
              });
            }}
            onDragEnd={endFileDrag}
          />
          {mediaUrl && media?.kind === "video" ? (
            <video
              src={mediaUrl}
              aria-label={media.name}
              controls
              loop
              playsInline
              preload="metadata"
              onLoadedMetadata={(event) => {
                const video = event.currentTarget;
                if (!media || video.videoWidth <= 0 || video.videoHeight <= 0) return;
                const aspectRatio = video.videoWidth / video.videoHeight;
                if (Math.abs(media.aspectRatio - aspectRatio) < 0.005) return;
                const next = { ...media, aspectRatio, width: displayedMediaWidth };
                void useBlueprintStore.getState().updateNode(node.id, {
                  meta: { ...(node.meta ?? {}), mediaJson: serializeMedia(next) },
                });
              }}
            />
          ) : mediaUrl ? (
            <img
              src={mediaUrl}
              alt={media?.name ?? node.title}
              draggable={false}
              onLoad={(event) => {
                const image = event.currentTarget;
                if (!media || image.naturalWidth <= 0 || image.naturalHeight <= 0) return;
                const aspectRatio = image.naturalWidth / image.naturalHeight;
                if (Math.abs(media.aspectRatio - aspectRatio) < 0.005) return;
                const next = { ...media, aspectRatio, width: displayedMediaWidth };
                void useBlueprintStore.getState().updateNode(node.id, {
                  meta: { ...(node.meta ?? {}), mediaJson: serializeMedia(next) },
                });
              }}
            />
          ) : (
            <div className="bp-media-placeholder" data-loading={mediaLoading ? "true" : undefined} role="status">
              {mediaError ? `媒体加载失败：${mediaError}` : mediaLoading ? "正在取媒体…" : "没有媒体"}
            </div>
          )}
        </figure>
        <button
          type="button"
          className="bp-media-resize"
          aria-label="调整媒体大小"
          title="拖动调整大小（锁定比例）"
          onPointerDown={startMediaResize}
          onKeyDown={(event) => {
            if (!media) return;
            const step = event.shiftKey ? 32 : 12;
            if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
            event.preventDefault();
            event.stopPropagation();
            const delta = event.key === "ArrowRight" ? step : -step;
            void persistMediaWidth(displayedMediaWidth + delta);
          }}
        >
          <ResizeIcon />
        </button>
      </article>
    );
  }

  const openTodoTimePopover = () => {
    const raw = typeof node.meta?.todoDueAt === "string" && node.meta.todoDueAt ? node.meta.todoDueAt : node.dueLabel;
    setTodoDueDraft(todoToDatetimeLocalValue(raw));
    setTodoPopoverError("");
    setTodoPopover("time");
  };

  const saveTodoDue = async () => {
    setTodoPopoverBusy(true);
    setTodoPopoverError("");
    const display = formatTodoDueLabel(todoDueDraft);
    const todoDueAt = todoDueDraft ? new Date(todoDueDraft).toISOString() : "";
    const ok = await useBlueprintStore.getState().updateNode(node.id, {
      dueLabel: display,
      meta: { ...(node.meta ?? {}), todoDueAt },
    });
    if (ok) {
      const current = useBlueprintStore.getState().nodes.find((item) => item.id === node.id);
      if (current) await syncTodoTaskToDrawer(current, owners[0] ?? null);
      setTodoPopover(null);
    } else {
      setTodoPopoverError("截止时间保存失败");
    }
    setTodoPopoverBusy(false);
  };

  const chooseTodoOwner = async (owner: { userId: string; displayName: string } | null) => {
    setTodoPopoverBusy(true);
    setTodoPopoverError("");
    const ownerIdsJson = owner ? JSON.stringify([owner]) : "[]";
    const ok = await useBlueprintStore.getState().updateNode(node.id, {
      ownerId: owner?.userId ?? null,
      ownerName: owner?.displayName ?? "待认领",
      meta: { ...(node.meta ?? {}), ownerIdsJson },
    });
    if (ok) {
      const current = useBlueprintStore.getState().nodes.find((item) => item.id === node.id);
      const synced = current ? await syncTodoTaskToDrawer(current, owner) : false;
      if (synced || blueprintLocalOnly || !owner) setTodoPopover(null);
    } else {
      setTodoPopoverError("执行人保存失败");
    }
    setTodoPopoverBusy(false);
  };

  if (resourceCard) {
    return (
      <article
        data-testid={`blueprint-node-${node.id}`}
        data-node-id={node.id}
        data-kind={node.kind}
        data-card-type="resource"
        data-selected={selected ? "true" : undefined}
        data-dimmed={dimmed ? "true" : undefined}
        className={classNames(
          "bp-card",
          "bp-card--resource",
          selected && "bp-card--selected",
          dragging && "bp-card--dragging",
          lit && "bp-card--lit",
          dimmed && "bp-card--dimmed",
          conflicted && "bp-card--conflict",
        )}
        style={{ left: node.x, top: node.y, width: displayedResourceWidth }}
        tabIndex={0}
        role="group"
        aria-label={`资料卡 ${node.code} ${node.title}，${resourceFiles.length} 份资料`}
        onPointerDown={(event) => {
          if (event.button !== 0) return;
          if ((event.target as HTMLElement).closest("button, input")) return;
          onCardPointerDown(event, node.id);
        }}
        onContextMenu={(event) => {
          event.preventDefault();
          event.stopPropagation();
          onCardContextMenu(event, node.id);
        }}
        onDoubleClick={(event) => {
          if ((event.target as HTMLElement).closest("button, input")) return;
          useBlueprintStore.getState().openDossier(node.id);
        }}
        onKeyDown={handleKeyDown}
      >
        {(["top", "right", "bottom", "left"] as const).map((side) => (
          <button
            key={side}
            type="button"
            className={`bp-edge-dot bp-edge-dot--${side}`}
            data-port-side={side}
            data-port-snap={wireTargetSide === side ? "true" : undefined}
            aria-label={`从 ${node.title} 连线`}
            onPointerDown={(event) => handleEdgePortDown(event, side)}
          />
        ))}
        <div className="bp-resource-head">
          <h2 className="bp-card-title bp-resource-title">{node.title}</h2>
          <button
            type="button"
            className="bp-card-transfer"
            aria-label={`传递 ${node.title} 到其它看板`}
            onClick={(event) => {
              event.stopPropagation();
              window.dispatchEvent(new CustomEvent("heming:card-drag-near-island", {
                detail: { nodeId: node.id, shiftKey: event.shiftKey },
              }));
            }}
          >
            <ArrowUpRightIcon />
          </button>
        </div>
        {resourceFiles.length === 0 ? (
        <label className="bp-resource-upload">
          <PaperclipIcon />
          <span>{resourceBusy ? "正在上传…" : "上传资料"}</span>
          <input
            type="file"
            accept=".pdf,.doc,.docx,.ppt,.pptx,.xls,.xlsx,.txt,.md,.markdown,.csv,.tsv,.json,.xml,.yaml,.yml,.rtf,.odt,.odp,.ods,.epub"
            disabled={resourceBusy}
            aria-label="选择资料文件"
            onChange={(event) => {
              void uploadResources(event.currentTarget.files);
              event.currentTarget.value = "";
            }}
          />
        </label>
        ) : null}
        {resourceError ? <p className="bp-resource-error" role="status">{resourceError}</p> : null}
        {resourceFiles.length > 0 ? (
          <>
          <div className="bp-resource-list" aria-label="已上传资料">
            {resourceFiles.map((file) => {
              const format = resourceFileFormat(file);
              const selected = previewFileId === file.fileId;
              return (
                <div key={file.fileId} className="bp-resource-item" data-selected={selected ? "true" : undefined}>
                  <button
                    type="button"
                    className="bp-resource-open"
                    aria-label={`预览资料 ${file.name}`}
                    aria-pressed={selected}
                    draggable
                    onDragStart={(event) => beginFileDrag(event, {
                      fileId: file.fileId,
                      name: file.name,
                      mime: file.mime,
                      size: file.size,
                      uploadedAt: file.uploadedAt,
                      kind: "resource",
                    })}
                    onDragEnd={endFileDrag}
                    onClick={(event) => {
                      event.stopPropagation();
                      setPreviewFileId(file.fileId);
                    }}
                  >
                    <ResourceFormatIcon file={file} />
                    <span className="bp-resource-file-copy">
                      <strong>{file.name}</strong>
                      <small>{format.label} · {formatResourceBytes(file.size)}</small>
                    </span>
                    <span className="bp-resource-file-state">{selected ? "预览中" : "查看"}</span>
                  </button>
                  <button
                    type="button"
                    className="bp-resource-launch"
                    aria-label={`打开资料 ${file.name}`}
                    title="用系统应用打开"
                    disabled={openingResourceId === file.fileId}
                    onClick={(event) => {
                      event.stopPropagation();
                      void openResource(file.fileId, file.name);
                    }}
                  >
                    <ArrowUpRightIcon />
                  </button>
                  <button
                    type="button"
                    className="bp-resource-remove"
                    aria-label={`移除资料 ${file.name}`}
                    onClick={(event) => void removeResource(event, file.fileId)}
                  >
                    ×
                  </button>
                </div>
              );
            })}
          </div>

        {selectedResourceFile ? (
          <section
            className="bp-resource-preview"
            aria-label={`资料预览 ${selectedResourceFile.name}`}
            data-resource-preview-scroll="true"
            onWheel={(event) => event.stopPropagation()}
          >
            <header>
              <ResourceFormatIcon file={selectedResourceFile} compact />
              <span className="bp-resource-preview-file-copy">
                <strong>{selectedResourceFile.name}</strong>
                <small>{selectedResourceFormat?.label} · {formatResourceBytes(selectedResourceFile.size)}</small>
              </span>
              <em>{selectedResourceFormat?.short}</em>
            </header>
            {resourcePreview?.fileId !== selectedResourceFile.fileId || resourcePreview?.status === "loading" ? (
              <p className="bp-resource-preview-state">正在读取内容…</p>
            ) : resourcePreview?.status === "error" ? (
              <p className="bp-resource-preview-state" role="status">{resourcePreview.error}</p>
            ) : resourcePreview?.kind === "office" && resourcePreview.office ? (
              <OfficeResourcePreview preview={resourcePreview.office} fileName={selectedResourceFile.name} />
            ) : resourcePreview?.kind === "pdf" && resourcePreview.imageUrl ? (
              <PdfResourcePreview url={resourcePreview.imageUrl} fileName={selectedResourceFile.name} />
            ) : resourcePreview?.kind === "word" && resourcePreview.imageUrl ? (
              <WordResourcePreview url={resourcePreview.imageUrl} fileName={selectedResourceFile.name} />
            ) : resourcePreview?.kind === "image" && resourcePreview.imageUrl ? (
              <img src={resourcePreview.imageUrl} alt={`资料预览 ${selectedResourceFile.name}`} draggable={false} />
            ) : (
              <>
                <pre>{resourcePreview?.text || "文档里没有可显示的文本。"}</pre>
                {resourcePreview?.truncated ? <small>内容较长，已显示开头部分。</small> : null}
              </>
            )}
          </section>
        ) : null}
          </>
        ) : (
          <p className="bp-resource-empty">还没有资料，点上方按钮上传文件。</p>
        )}
        <button
          type="button"
          className="bp-resource-resize"
          aria-label="调整资料卡大小"
          title="拖动调整资料卡宽度"
          onPointerDown={startResourceResize}
          onKeyDown={(event) => {
            const step = event.shiftKey ? 32 : 12;
            if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
            event.preventDefault();
            event.stopPropagation();
            const delta = event.key === "ArrowRight" ? step : -step;
            const nextWidth = Math.max(RESOURCE_MIN_WIDTH, Math.min(RESOURCE_MAX_WIDTH, displayedResourceWidth + delta));
            setResourceResizeWidth(nextWidth);
            void persistResourceWidth(nextWidth);
          }}
        >
          <ResizeIcon />
        </button>
      </article>
    );
  }

  if (todoCard) {
    return (
      <article
        data-testid={`blueprint-node-${node.id}`}
        data-node-id={node.id}
        data-kind={node.kind}
        data-card-type="todo"
        data-card-color={cardColor}
        data-selected={selected ? "true" : undefined}
        data-dimmed={dimmed ? "true" : undefined}
        className={classNames(
          "bp-card",
          "bp-card--todo",
          `bp-card--color-${cardColor}`,
          selected && "bp-card--selected",
          dragging && "bp-card--dragging",
          isDone && "bp-card--done",
          lit && "bp-card--lit",
          dimmed && "bp-card--dimmed",
          conflicted && "bp-card--conflict",
        )}
        style={{ left: node.x, top: node.y }}
        tabIndex={0}
        role="group"
        aria-label={`待办 ${node.code} ${node.title}${ownerSummary ? `，负责人 ${ownerSummary}` : ""}`}
        onPointerDown={(event) => {
          if (event.button !== 0) return;
          if ((event.target as HTMLElement).closest("button, textarea, input, select")) return;
          onCardPointerDown(event, node.id);
        }}
        onContextMenu={(event) => {
          event.preventDefault();
          event.stopPropagation();
          onCardContextMenu(event, node.id);
        }}
        onKeyDown={handleKeyDown}
      >
        {(["top", "right", "bottom", "left"] as const).map((side) => (
          <button
            key={side}
            type="button"
            className={`bp-edge-dot bp-edge-dot--${side}`}
            data-port-side={side}
            data-port-snap={wireTargetSide === side ? "true" : undefined}
            aria-label={`从 ${node.title} 连线`}
            onPointerDown={(event) => handleEdgePortDown(event, side)}
          />
        ))}

        <div className="bp-todo-head">
          <button
            type="button"
            className="bp-todo-check"
            data-done={isDone ? "true" : "false"}
            aria-label={isDone ? `取消完成 ${node.title}` : `标记完成 ${node.title}`}
            onClick={(event) => void handleToggleDone(event)}
          >
            {isDone ? "✓" : ""}
          </button>
          <span className="bp-todo-label">待办</span>
          <button
            type="button"
            className="bp-card-transfer"
            aria-label={`传递 ${node.title} 到其它看板`}
            title="复制或移动到其它看板"
            onClick={(event) => {
              event.stopPropagation();
              window.dispatchEvent(
                new CustomEvent("heming:card-drag-near-island", {
                  detail: { nodeId: node.id, shiftKey: event.shiftKey },
                }),
              );
            }}
          >
            <ArrowUpRightIcon />
          </button>
        </div>

        <div className="bp-todo-colors" role="radiogroup" aria-label="待办颜色">
          {CARD_COLORS.map((color) => (
            <button
              key={color.id}
              type="button"
              role="radio"
              aria-checked={cardColor === color.id}
              aria-label={`待办颜色：${color.label}`}
              className={`bp-todo-color-swatch bp-todo-color-swatch--${color.id}${cardColor === color.id ? " is-active" : ""}`}
              onClick={(event) => {
                event.stopPropagation();
                void handleTodoColorChange(color.id);
              }}
            />
          ))}
        </div>

        <textarea
          ref={todoContentRef}
          className="bp-todo-content"
          rows={2}
          value={titleDraft}
          aria-label="待办内容"
          onChange={(event) => setTitleDraft(event.target.value)}
          onBlur={() => void commitTitleEdit()}
          onKeyDown={(event) => {
            event.stopPropagation();
            if (event.key === "Escape") {
              setTitleDraft(node.title);
              event.currentTarget.blur();
            }
            if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
              event.currentTarget.blur();
            }
          }}
        />
        {node.summary ? <p className="bp-todo-note">{node.summary}</p> : null}

        <div className="bp-todo-meta">
          <button
            type="button"
            data-empty={node.dueLabel ? "false" : "true"}
            onClick={(event) => {
              event.stopPropagation();
              openTodoTimePopover();
            }}
          >
            <ClockIcon />
            <span>{node.dueLabel || "设置时间"}</span>
          </button>
          <button
            type="button"
            data-empty={ownerSummary ? "false" : "true"}
            onClick={(event) => {
              event.stopPropagation();
              setTodoPopoverError("");
              setTodoPopover("person");
            }}
          >
            <PersonIcon />
            <span>{ownerSummary || "添加人员"}</span>
          </button>
        </div>

        {todoPopover ? (
          <div
            className={`bp-todo-popover bp-todo-popover--${todoPopover}`}
            role="dialog"
            aria-label={todoPopover === "time" ? "设置待办时间" : "选择待办执行人"}
            onPointerDown={(event) => event.stopPropagation()}
          >
            <header>
              <strong>{todoPopover === "time" ? "设置时间" : "选择执行人"}</strong>
              <button type="button" aria-label="关闭待办浮窗" onClick={() => setTodoPopover(null)}>×</button>
            </header>
            {todoPopoverError ? <p className="bp-todo-popover-error" role="status">{todoPopoverError}</p> : null}
            {todoPopover === "time" ? (
              <>
                <label>
                  <span>截止时间</span>
                  <input
                    type="datetime-local"
                    aria-label="待办截止时间"
                    value={todoDueDraft}
                    onChange={(event) => setTodoDueDraft(event.target.value)}
                  />
                </label>
                <div className="bp-todo-due-presets">
                  <button type="button" onClick={() => setTodoDueDraft(quickTodoDueValue("today"))}>今天 18:00</button>
                  <button type="button" onClick={() => setTodoDueDraft(quickTodoDueValue("tomorrow"))}>明天 18:00</button>
                  <button type="button" onClick={() => setTodoDueDraft(quickTodoDueValue("friday"))}>本周五</button>
                  <button type="button" onClick={() => setTodoDueDraft("")}>清除</button>
                </div>
                <button type="button" className="bp-todo-popover-save" disabled={todoPopoverBusy} onClick={() => void saveTodoDue()}>
                  {todoPopoverBusy ? "保存中…" : "保存时间"}
                </button>
              </>
            ) : (
              <div className="bp-todo-owner-list" role="listbox" aria-label="执行人列表">
                {todoOwnerOptions.length === 0 ? (
                  <p className="bp-todo-popover-empty">团队里还没有可选成员</p>
                ) : todoOwnerOptions.map((owner) => {
                  const selected = owner.userId === node.ownerId;
                  return (
                    <button
                      key={owner.userId}
                      type="button"
                      role="option"
                      aria-selected={selected}
                      className={selected ? "is-active" : undefined}
                      disabled={todoPopoverBusy}
                      onClick={() => void chooseTodoOwner(owner)}
                    >
                      <span>{owner.displayName.slice(0, 1)}</span>
                      <strong>{owner.displayName}</strong>
                      {owner.online ? <small>在线</small> : null}
                    </button>
                  );
                })}
                <button type="button" className="bp-todo-owner-clear" disabled={todoPopoverBusy} onClick={() => void chooseTodoOwner(null)}>
                  不指定执行人
                </button>
              </div>
            )}
          </div>
        ) : null}
      </article>
    );
  }

  if (stickyCard) {
    return (
      <article
        data-testid={`blueprint-node-${node.id}`}
        data-node-id={node.id}
        data-kind={node.kind}
        data-card-type="sticky"
        data-selected={selected ? "true" : undefined}
        data-dimmed={dimmed ? "true" : undefined}
        className={classNames(
          "bp-card",
          "bp-card--sticky",
          `bp-card--sticky-${stickyColor}`,
          selected && "bp-card--selected",
          dragging && "bp-card--dragging",
          lit && "bp-card--lit",
          dimmed && "bp-card--dimmed",
        )}
        style={{ left: node.x, top: node.y }}
        tabIndex={0}
        role="group"
        aria-label={`便签 ${node.code} ${stickyDraft || "空白便签"}`}
        onPointerDown={(event) => {
          if (event.button !== 0) return;
          if ((event.target as HTMLElement).closest("button, textarea")) return;
          onCardPointerDown(event, node.id);
        }}
        onContextMenu={(event) => {
          event.preventDefault();
          event.stopPropagation();
          onCardContextMenu(event, node.id);
        }}
        onKeyDown={handleKeyDown}
      >
        <div className="bp-sticky-card-head">
          <span className="bp-sticky-card-tape" aria-hidden="true" />
          <div className="bp-sticky-card-colors" role="group" aria-label="便签颜色">
            {STICKY_COLORS.map((c) => (
              <button
                key={c}
                type="button"
                className={`bp-sticky-card-dot bp-sticky-swatch--${c}${stickyColor === c ? " is-active" : ""}`}
                aria-label={`切换为${c}色便签`}
                onClick={(event) => {
                  event.stopPropagation();
                  void handleStickyColorChange(c);
                }}
              />
            ))}
          </div>
        </div>
        <textarea
          ref={stickyInputRef}
          className="bp-sticky-card-body"
          style={{ outline: "2px solid transparent" }}
          rows={3}
          value={stickyDraft}
          placeholder="写点便签，拖到万能卡上可贴入…"
          aria-label="便签内容"
          onChange={(event) => setStickyDraft(event.target.value)}
          onBlur={() => void commitStickyDraft()}
          onKeyDown={(event) => {
            event.stopPropagation();
            if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
              event.currentTarget.blur();
            }
          }}
        />
      </article>
    );
  }

  if (timeCard) {
    return (
      <article
        data-testid={`blueprint-node-${node.id}`}
        data-node-id={node.id}
        data-kind={node.kind}
        data-card-type="time"
        data-selected={selected ? "true" : undefined}
        data-dimmed={dimmed ? "true" : undefined}
        data-wire-source={isWireSource ? "true" : undefined}
        className={classNames(
          "bp-card",
          "bp-card--time",
          selected && "bp-card--selected",
          dragging && "bp-card--dragging",
          wireTargetSide && "bp-card--wire-target",
          lit && "bp-card--lit",
          dimmed && "bp-card--dimmed",
        )}
        style={{
          left: node.x,
          top: node.y,
        }}
        tabIndex={0}
        role="group"
        aria-label={`时间卡 ${node.code} ${node.title}`}
        onPointerDown={(event) => {
          if (event.button !== 0) return;
          if ((event.target as HTMLElement).closest("button, input")) return;
          onCardPointerDown(event, node.id);
        }}
        onContextMenu={(event) => {
          event.preventDefault();
          event.stopPropagation();
          onCardContextMenu(event, node.id);
        }}
        onKeyDown={handleKeyDown}
      >
        {(["top", "right", "bottom", "left"] as const).map((side) => (
          <button
            key={side}
            type="button"
            className={`bp-edge-dot bp-edge-dot--${side}`}
            data-port-side={side}
            data-port-snap={wireTargetSide === side ? "true" : undefined}
            aria-label={`从 ${node.title} 连线`}
            onPointerDown={(event) => handleEdgePortDown(event, side)}
          />
        ))}

        <div className="bp-minimal-head">
          {editingTitle ? (
            <input
              ref={inputRef}
              className="bp-card-title-input"
              value={titleDraft}
              onChange={(event) => setTitleDraft(event.target.value)}
              onBlur={() => void commitTitleEdit()}
              onKeyDown={(event) => {
                event.stopPropagation();
                if (event.key === "Enter") void commitTitleEdit();
                if (event.key === "Escape") {
                  setTitleDraft(node.title);
                  setEditingTitle(false);
                  onFinishAutoEdit?.();
                }
              }}
            />
          ) : (
            <h2
              className="bp-card-title bp-minimal-title"
              title={`${node.title}（双击编辑标题）`}
              onDoubleClick={(event) => {
                event.stopPropagation();
                setTitleDraft(node.title);
                setEditingTitle(true);
              }}
            >
              {node.title}
            </h2>
          )}
          <span className="bp-time-card-hint">可拖入万能卡</span>
        </div>

        <TimeRangeCard
          variant="standalone"
          range={standaloneTimeRange}
          defaultEditing={!standaloneTimeRange}
          onSave={async (next) => {
            await useBlueprintStore.getState().updateNode(node.id, {
              dueLabel: formatTimeRangeBadge(next.startAtMs, next.endAtMs),
              meta: {
                ...encodeEmbeddedTimeRangeMeta(node.meta, next, true),
                cardType: "time",
              },
            });
          }}
          onRemove={async () => {
            await useBlueprintStore.getState().deleteNode(node.id);
          }}
        />
      </article>
    );
  }

  return (
    <article
      data-testid={`blueprint-node-${node.id}`}
      data-node-id={node.id}
      data-kind={node.kind}
      data-card-type="universal"
      data-card-color={cardColor}
      data-selected={selected ? "true" : undefined}
      data-dimmed={dimmed ? "true" : undefined}
      data-wire-source={isWireSource ? "true" : undefined}
      className={classNames(
        "bp-card",
        "bp-card--minimal",
        `bp-card--color-${cardColor}`,
        selected && "bp-card--selected",
        dragging && "bp-card--dragging",
        stickyDockHover && "bp-card--sticky-dock-hover",
        attachedStickies.length > 0 && "bp-card--has-stickies",
        attachedTodos.length > 0 && "bp-card--has-todos",
        wireTargetSide && "bp-card--wire-target",
        lit && "bp-card--lit",
        dimmed && "bp-card--dimmed",
        conflicted && "bp-card--conflict",
      )}
      style={{
        left: node.x,
        top: node.y,
      }}
      tabIndex={0}
      role="group"
      aria-label={`${KIND_LABEL[node.kind]} ${node.code} ${node.title}`}
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        if ((event.target as HTMLElement).closest("button, input")) return;
        onCardPointerDown(event, node.id);
      }}
      onContextMenu={(event) => {
        event.preventDefault();
        event.stopPropagation();
        onCardContextMenu(event, node.id);
      }}
      onDoubleClick={(event) => {
        if ((event.target as HTMLElement).closest("button, input")) return;
        useBlueprintStore.getState().openDossier(node.id);
      }}
      onKeyDown={handleKeyDown}
    >
      {/* 四边居中连接圆点：悬停显示，任意圆点拖出即可连线 */}
      {(["top", "right", "bottom", "left"] as const).map((side) => (
        <button
          key={side}
          type="button"
          className={`bp-edge-dot bp-edge-dot--${side}`}
          data-port-side={side}
          data-port-snap={wireTargetSide === side ? "true" : undefined}
          aria-label={`从 ${node.title} 连线`}
          onPointerDown={(event) => handleEdgePortDown(event, side)}
        />
      ))}

      <div className="bp-minimal-head">
        {editingTitle ? (
          <input
            ref={inputRef}
            className="bp-card-title-input"
            value={titleDraft}
            onChange={(event) => setTitleDraft(event.target.value)}
            onBlur={() => void commitTitleEdit()}
            onKeyDown={(event) => {
              event.stopPropagation();
              if (event.key === "Enter") void commitTitleEdit();
              if (event.key === "Escape") {
                setTitleDraft(node.title);
                setEditingTitle(false);
                onFinishAutoEdit?.();
              }
            }}
          />
        ) : (
          <h2
            className="bp-card-title bp-minimal-title"
            title={`${node.title}（双击编辑）`}
          >
            {node.title}
          </h2>
        )}

        <div className="bp-minimal-actions">
          {collaborator ? (
            <span className="bp-card-collab" title={collaborator.displayName}>
              {collaborator.displayName.slice(0, 1)}
            </span>
          ) : null}
          {universalCard && !embeddedTimeRange && !addingTimeCard ? (
            <button
              type="button"
              className="bp-card-transfer"
              data-testid="embed-time-card-btn"
              aria-label="嵌入时间卡片"
              title="嵌入时间卡片（选择时间范围）"
              onClick={(event) => {
                event.stopPropagation();
                setAddingTimeCard(true);
              }}
            >
              时
            </button>
          ) : null}
          <button
            type="button"
            className="bp-card-transfer"
            aria-label={`传递 ${node.title} 到其它看板`}
            title="复制或移动到其它看板"
            onClick={(event) => {
              event.stopPropagation();
              window.dispatchEvent(
                new CustomEvent("heming:card-drag-near-island", {
                  detail: { nodeId: node.id, shiftKey: event.shiftKey },
                }),
              );
            }}
          >
            <ArrowUpRightIcon />
          </button>
        </div>
      </div>

      {node.summary ? <p className="bp-minimal-summary">{node.summary}</p> : null}

      {typeof node.meta?.knowledgeRel === "string" && node.meta.knowledgeRel ? (
        <button
          type="button"
          className="bp-time-card-chip"
          data-testid="card-knowledge-link"
          style={{ marginTop: 6, width: "fit-content" }}
          title={`在知识库中打开：${node.meta.knowledgeRel}`}
          onClick={(event) => {
            event.stopPropagation();
            const rel = String(node.meta?.knowledgeRel ?? "");
            useBlueprintStore.getState().openOverlay("knowledge");
            if (rel) void useVaultStore.getState().openFile(rel);
          }}
        >
          脉络 · {String(node.meta.knowledgeTitle || node.meta.knowledgeRel)}
        </button>
      ) : null}

      {universalCard && (embeddedTimeRange || addingTimeCard) ? (
        <TimeRangeCard
          range={embeddedTimeRange}
          defaultEditing={addingTimeCard && !embeddedTimeRange}
          onPeelOut={
            onPeelTimeCard && embeddedTimeRange
              ? () => onPeelTimeCard(node, embeddedTimeRange)
              : undefined
          }
          onSave={async (next) => {
            await useBlueprintStore.getState().updateNode(node.id, {
              dueLabel: formatTimeRangeBadge(next.startAtMs, next.endAtMs),
              meta: encodeEmbeddedTimeRangeMeta(node.meta, next, true),
            });
            setAddingTimeCard(false);
          }}
          onRemove={async () => {
            await useBlueprintStore.getState().updateNode(node.id, {
              dueLabel: "",
              meta: clearEmbeddedTimeRangeMeta(node.meta),
            });
            setAddingTimeCard(false);
          }}
          onCancelNew={() => setAddingTimeCard(false)}
        />
      ) : null}

      {hasStamps ? (
        <div className="bp-card-stamps" aria-label="已贴印章">
          {stamps.map((stamp) => (
            <span key={stamp.id} className="bp-stamp" data-kind={stamp.kind}>
              <span>{stamp.avatarText}</span>
              <span>{stamp.name}</span>
              <button
                type="button"
                className="bp-stamp-remove"
                aria-label={`移除 ${stamp.name}`}
                onClick={(event) => void handleRemoveStamp(event, stamp.id)}
              >
                ×
              </button>
            </span>
          ))}
        </div>
      ) : null}

      {attachedTodos.length > 0 ? (
        <div className="bp-card-todos" aria-label="内嵌待办组件">
          {attachedTodos.map((item) => (
            <div
              key={item.id}
              className={classNames(
                "bp-card-todo-item",
                `bp-card-todo-item--${item.color}`,
                peelingTodoId === item.id && "is-peeling",
              )}
              data-done={item.done ? "true" : "false"}
              data-color={item.color}
              role="button"
              tabIndex={0}
              title="拖动到画桌可放回独立待办"
              aria-label={`拖动待办「${item.text.slice(0, 24)}」到画桌`}
              onPointerDown={(event) => {
                if (event.button !== 0) return;
                if ((event.target as HTMLElement).closest("button, input, select")) return;
                event.stopPropagation();
                onPeelTodoStart?.(event, node, item);
              }}
              onKeyDown={(event) => {
                if (event.key !== "Enter" && event.key !== " ") return;
                if ((event.target as HTMLElement).closest("button, input, select")) return;
                event.preventDefault();
                event.stopPropagation();
                onPeelTodo?.(node, item);
              }}
            >
              <button
                type="button"
                className="bp-card-todo-check"
                aria-label={item.done ? `取消完成 ${item.text}` : `完成 ${item.text}`}
                onClick={(event) => void toggleAttachedTodo(event, item)}
              >
                {item.done ? "✓" : ""}
              </button>
              <div className="bp-card-todo-main">
                <strong>{item.text}</strong>
                <span>
                  {item.dueLabel || "未设时间"}
                  {item.ownerName && item.ownerName !== "待认领" ? ` · ${item.ownerName}` : ""}
                </span>
              </div>
              <button
                type="button"
                className="bp-card-todo-remove"
                aria-label={`移出待办 ${item.text}`}
                onClick={(event) => void removeAttachedTodo(event, item.id)}
              >
                ×
              </button>
            </div>
          ))}
        </div>
      ) : null}

      {attachedStickies.length > 0 ? (
        <div ref={stickyListRef} className="bp-card-stickies" aria-label="附着便签">
          {attachedStickies.map((note) => (
            <div
              key={note.id}
              className={classNames(
                "bp-card-sticky-item",
                `bp-card-sticky-item--${note.color}`,
                peelingStickyId === note.id && "is-peeling",
                draggingAttachedStickyId === note.id && "is-dragging",
              )}
              role="group"
              tabIndex={-1}
              data-sticky-id={note.id}
              aria-label={`卡片内便签「${note.text.slice(0, 24)}」，拖动调整顺序`}
              onDragOver={(event) => {
                if (draggingAttachedStickyId) event.preventDefault();
              }}
              onDrop={(event) => {
                event.preventDefault();
                event.stopPropagation();
                const sourceId = draggingAttachedStickyId ?? event.dataTransfer?.getData("text/plain") ?? "";
                setDraggingAttachedStickyId(null);
                void reorderAttachedSticky(sourceId, note.id);
              }}
            >
              <button
                type="button"
                className="bp-card-sticky-grip"
                draggable
                aria-label={`拖动调整便签位置：${note.text.slice(0, 24)}`}
                title="拖动调整位置"
                onDragStart={(event) => {
                  event.stopPropagation();
                  setDraggingAttachedStickyId(note.id);
                  event.dataTransfer?.setData("text/plain", note.id);
                  if (event.dataTransfer) event.dataTransfer.effectAllowed = "move";
                }}
                onDragEnd={() => setDraggingAttachedStickyId(null)}
              >
                ⋮⋮
              </button>
              <p>{note.text}</p>
              <div className="bp-card-sticky-actions">
                {onPeelSticky ? (
                  <button
                    type="button"
                    aria-label="撕下便签放到画桌"
                    title="撕下放到画桌"
                    onClick={(event) => {
                      event.stopPropagation();
                      onPeelSticky(node, note);
                    }}
                  >
                    <ArrowUpRightIcon />
                  </button>
                ) : null}
                <button
                  type="button"
                  aria-label="移除便签"
                  title="移除便签"
                  onClick={(event) => void handleRemoveAttachedSticky(event, note.id)}
                >
                  ×
                </button>
              </div>
            </div>
          ))}
        </div>
      ) : null}
    </article>
  );
});
