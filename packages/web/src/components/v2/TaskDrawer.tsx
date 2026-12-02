/**
 * 右侧任务抽屉：把跨团队的“我的任务”收成一只可拉开的纸抽屉。
 *
 * - 数据复用现网 `/api/teams`、`/api/teams/:id`、任务创建/更新接口；
 * - 待接取 = 还没指定负责人；
 * - 进行中 = 已经指派给我、尚未完成的全部任务（含 todo / doing / blocked）；
 * - 已完成 = 我名下 done；
 * - 抽屉本身只负责聚合与快速动作，完整任务看板仍在团队页。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties, FormEvent } from "react";
import type { TeamTask, TeamWorkspaceSnapshot } from "@heming/shared";
import {
  createTeamTask,
  fetchWorkspaceTeam,
  fetchWorkspaceTeams,
  updateTeamTask,
} from "../../lib/api.js";
import {
  applyFolderOrder,
  collectTaskDrawerEntries,
  groupTaskDrawerEntries,
  linkedTodoTaskPatches,
  type TaskDrawerEntry,
  type TaskDrawerFolder,
  type TaskDrawerSection,
} from "../../lib/team/taskDrawer.js";
import { CANVAS_FILE_DRAG_MIME, encodeCanvasFileDrag, isMediaMime, parseCanvasFileDrag, type CanvasFileDragPayload } from "../../lib/blueprint/fileDrag.js";
import { canManageTeamTasks } from "../../lib/team/roles.js";
import { useAuthStore } from "../../store/auth.js";
import { useBlueprintStore } from "../../store/blueprint.js";
import "../../styles/task-drawer.css";

const SECTIONS: Array<{ key: TaskDrawerSection; label: string; hint: string }> = [
  { key: "inbox", label: "待接取", hint: "别人派来的、还没人认领的" },
  { key: "active", label: "进行中", hint: "正在推进的活" },
  { key: "done", label: "已完成", hint: "已经交出去的活" },
];

function FolderIcon() {
  return (
    <svg viewBox="0 0 20 20" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M3.2 6.3h5l1.4 1.7h7.2v6.4a1.4 1.4 0 0 1-1.4 1.4H4.6a1.4 1.4 0 0 1-1.4-1.4V6.3Z" />
      <path d="M3.2 8h12.9" opacity=".55" />
    </svg>
  );
}

function PlusIcon() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true">
      <path d="M8 3v10M3 8h10" />
    </svg>
  );
}

function RefreshIcon() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M13 5.8A5.2 5.2 0 1 0 13 10" />
      <path d="M13 3v3.2H9.8" />
    </svg>
  );
}

function ChevronIcon({ direction = "right" }: { direction?: "left" | "right" }) {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={direction === "left" ? "M10 3 5 8l5 5" : "m6 3 5 5-5 5"} />
    </svg>
  );
}

function dueLabel(value: string | null | undefined): string {
  if (!value) return "未设截止";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return `${date.getMonth() + 1}月${date.getDate()}日`;
}

const FOLDER_ORDER_KEY = "heming.task.drawer.folderOrder.v1";
const TEAM_FOLDER_COLORS = ["var(--v2-sage)", "var(--v2-slate)", "var(--v2-amber)", "var(--v2-cinnabar)"] as const;

function teamFolderColor(teamId: string): string {
  let hash = 0;
  for (const char of teamId) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return TEAM_FOLDER_COLORS[hash % TEAM_FOLDER_COLORS.length]!;
}
const FOLDER_DRAG_MIME = "application/x-heming-task-folder";

function loadFolderOrder(): Record<TaskDrawerSection, string[]> {
  try {
    const raw = window.localStorage.getItem(FOLDER_ORDER_KEY);
    const parsed = raw ? JSON.parse(raw) as Record<string, unknown> : null;
    return {
      inbox: Array.isArray(parsed?.inbox) ? parsed.inbox.filter((key): key is string => typeof key === "string") : [],
      active: Array.isArray(parsed?.active) ? parsed.active.filter((key): key is string => typeof key === "string") : [],
      done: Array.isArray(parsed?.done) ? parsed.done.filter((key): key is string => typeof key === "string") : [],
    };
  } catch {
    return { inbox: [], active: [], done: [] };
  }
}

function taskOrigin(entry: TaskDrawerEntry, currentUserId: string): string {
  if (entry.task.assigneeId === null) return `由 ${entry.creatorName} 派发 · 待认领`;
  if (entry.task.createdBy === currentUserId) return "我创建的任务";
  return `来自 ${entry.creatorName} · ${entry.assigneeName}`;
}

export function TaskDrawer() {
  const currentUser = useAuthStore((state) => state.user);
  const activeTeamId = useBlueprintStore((state) => state.teamId);
  const [open, setOpen] = useState(false);
  const [snapshots, setSnapshots] = useState<TeamWorkspaceSnapshot[]>([]);
  const [loading, setLoading] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState("");
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [composeOpen, setComposeOpen] = useState(false);
  const [draftTeamId, setDraftTeamId] = useState("");
  const [draftTitle, setDraftTitle] = useState("");
  const [draftDetail, setDraftDetail] = useState("");
  const [draftDueAt, setDraftDueAt] = useState("");
  const [completionDraft, setCompletionDraft] = useState("");
  const [pendingTaskId, setPendingTaskId] = useState<string | null>(null);
  const [folderOrder, setFolderOrder] = useState<Record<TaskDrawerSection, string[]>>(loadFolderOrder);
  const [draggingFolderKey, setDraggingFolderKey] = useState<string | null>(null);
  const [dropFolderKey, setDropFolderKey] = useState<string | null>(null);
  const [teamFilterId, setTeamFilterId] = useState<string>("all");
  const panelRef = useRef<HTMLDivElement | null>(null);
  const currentUserId = currentUser?.id ?? null;

  const allEntries = useMemo(
    () => currentUserId ? collectTaskDrawerEntries(snapshots, currentUserId) : [],
    [currentUserId, snapshots],
  );
  const entries = useMemo(
    () => teamFilterId === "all" ? allEntries : allEntries.filter((entry) => entry.teamId === teamFilterId),
    [allEntries, teamFilterId],
  );
  const teamTabs = useMemo(() => {
    const countByTeam = new Map<string, number>();
    for (const entry of allEntries) {
      countByTeam.set(entry.teamId, (countByTeam.get(entry.teamId) ?? 0) + 1);
    }
    return snapshots.map((s) => ({
      id: s.team.id,
      name: s.team.name,
      color: teamFolderColor(s.team.id),
      count: countByTeam.get(s.team.id) ?? 0,
    }));
  }, [allEntries, snapshots]);
  const managedSnapshots = useMemo(
    () => currentUserId
      ? snapshots.filter((snapshot) => canManageTeamTasks(snapshot.members, currentUserId))
      : [],
    [currentUserId, snapshots],
  );
  const canCreateTask = managedSnapshots.length > 0;
  const groups = useMemo(() => groupTaskDrawerEntries(entries), [entries]);
  const groupsRef = useRef(groups);
  groupsRef.current = groups;
  const selectedEntry = entries.find((entry) => entry.task.id === selectedTaskId) ?? null;
  const counts = useMemo(() => {
    const next: Record<TaskDrawerSection, number> = { inbox: 0, active: 0, done: 0 };
    for (const entry of entries) next[entry.section] += 1;
    return next;
  }, [entries]);

  const loadTasks = useCallback(async (quiet = false) => {
    if (!currentUserId) {
      setSnapshots([]);
      return;
    }
    if (quiet) setRefreshing(true);
    else setLoading(true);
    setError("");
    try {
      const list = await fetchWorkspaceTeams();
      const settled = await Promise.allSettled(list.teams.map((team) => fetchWorkspaceTeam(team.id)));
      const loaded = settled.flatMap((result) => result.status === "fulfilled" ? [result.value] : []);
      setSnapshots(loaded);
      for (const snapshot of loaded) {
        for (const task of snapshot.tasks) syncTaskToCanvas(snapshot, task);
      }
      if (loaded.length === 0 && list.teams.length > 0) throw new Error("团队任务暂时没有加载出来");
    } catch (err) {
      setError(err instanceof Error ? err.message : "任务抽屉暂时打不开");
    } finally {
      if (quiet) setRefreshing(false);
      else setLoading(false);
    }
  }, [currentUserId]);

  useEffect(() => {
    try {
      window.localStorage.setItem(FOLDER_ORDER_KEY, JSON.stringify(folderOrder));
    } catch {
      /* 本地顺序不可写不影响使用 */
    }
  }, [folderOrder]);

  useEffect(() => {
    const end = () => {
      setDraggingFolderKey(null);
      setDropFolderKey(null);
    };
    const nearDrawer = (event: DragEvent) => {
      if (event.clientX >= window.innerWidth - 180) setOpen(true);
    };
    const onCardOverDrawer = (event: Event) => {
      const detail = (event as CustomEvent<{ clientX: number; clientY: number; open?: boolean }>).detail;
      if (!detail) return;
      if (detail.open) setOpen(true);
      const stack = typeof document.elementsFromPoint === "function"
        ? document.elementsFromPoint(detail.clientX, detail.clientY)
        : (() => {
            const top = document.elementFromPoint?.(detail.clientX, detail.clientY);
            return top ? [top] : [];
          })();
      let hitKey: string | null = null;
      for (const el of stack) {
        const folder = el instanceof Element ? el.closest<HTMLElement>("[data-folder-key]") : null;
        if (folder?.dataset.folderKey) {
          hitKey = folder.dataset.folderKey;
          break;
        }
      }
      setDropFolderKey(hitKey);
    };
    const onCardLeaveDrawer = () => setDropFolderKey(null);
    const onCardDropToDrawer = (event: Event) => {
      const detail = (event as CustomEvent<{ folderKey: string; files: CanvasFileDragPayload[] }>).detail;
      if (!detail?.folderKey || !Array.isArray(detail.files) || detail.files.length === 0) return;
      const folder = groupsRef.current.find((item) => item.key === detail.folderKey);
      if (folder) void dropFilesRef.current(detail.files, folder);
    };
    window.addEventListener("heming:drawer-drag-end", end);
    window.addEventListener("dragover", nearDrawer);
    window.addEventListener("heming:card-drag-over-drawer", onCardOverDrawer);
    window.addEventListener("heming:card-drag-leave-drawer", onCardLeaveDrawer);
    window.addEventListener("heming:card-drop-to-drawer", onCardDropToDrawer);
    return () => {
      window.removeEventListener("heming:drawer-drag-end", end);
      window.removeEventListener("dragover", nearDrawer);
      window.removeEventListener("heming:card-drag-over-drawer", onCardOverDrawer);
      window.removeEventListener("heming:card-drag-leave-drawer", onCardLeaveDrawer);
      window.removeEventListener("heming:card-drop-to-drawer", onCardDropToDrawer);
    };
  }, []);

  useEffect(() => {
    const refresh = () => void loadTasks(true);
    window.addEventListener("heming:task-drawer-refresh", refresh);
    return () => window.removeEventListener("heming:task-drawer-refresh", refresh);
  }, [loadTasks]);

  useEffect(() => {
    void loadTasks();
  }, [loadTasks]);

  useEffect(() => {
    if (!open) return;
    const timer = window.setInterval(() => void loadTasks(true), 30_000);
    return () => window.clearInterval(timer);
  }, [loadTasks, open]);

  useEffect(() => {
    if (!open) return;
    const frame = window.requestAnimationFrame(() => panelRef.current?.focus());
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (composeOpen) setComposeOpen(false);
      else if (selectedTaskId) setSelectedTaskId(null);
      else setOpen(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.cancelAnimationFrame(frame);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [composeOpen, open, selectedTaskId]);

  useEffect(() => {
    if (!composeOpen || draftTeamId) return;
    const preferred = managedSnapshots.find((snapshot) => snapshot.team.id === activeTeamId)?.team.id;
    setDraftTeamId(preferred ?? managedSnapshots[0]?.team.id ?? "");
  }, [activeTeamId, composeOpen, draftTeamId, managedSnapshots]);

  const syncTaskToCanvas = (snapshot: TeamWorkspaceSnapshot, task: TeamTask) => {
    const assigneeName = task.assigneeId
      ? snapshot.members.find((member) => member.user.id === task.assigneeId)?.user.displayName ?? "队友"
      : "";
    const patches = linkedTodoTaskPatches(
      useBlueprintStore.getState().nodes,
      snapshot.team.id,
      task,
      assigneeName,
    );
    for (const item of patches) {
      void useBlueprintStore.getState().updateNode(item.nodeId, item.patch);
    }
  };

  const applyTask = (teamId: string, task: TeamTask) => {
    const snapshot = snapshots.find((item) => item.team.id === teamId);
    setSnapshots((current) => current.map((item) => item.team.id === teamId
      ? { ...item, tasks: item.tasks.map((entry) => entry.id === task.id ? task : entry) }
      : item));
    if (snapshot) syncTaskToCanvas(snapshot, task);
  };

  const startTask = async (entry: TaskDrawerEntry) => {
    if (!currentUserId) return;
    setPendingTaskId(entry.task.id);
    setError("");
    try {
      const updated = await updateTeamTask(entry.teamId, entry.task.id, {
        assigneeId: currentUserId,
        status: "doing",
      });
      applyTask(entry.teamId, updated);
      setSelectedTaskId(updated.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : "接取失败");
    } finally {
      setPendingTaskId(null);
    }
  };

  const resumeTask = async (entry: TaskDrawerEntry) => {
    setPendingTaskId(entry.task.id);
    setError("");
    try {
      const updated = await updateTeamTask(entry.teamId, entry.task.id, { status: "doing" });
      applyTask(entry.teamId, updated);
      setSelectedTaskId(updated.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : "恢复任务失败");
    } finally {
      setPendingTaskId(null);
    }
  };

  const completeTask = async (entry: TaskDrawerEntry) => {
    const result = completionDraft.trim();
    if (!result) {
      setError("完成前写一句交付结论，方便团队知道做成了什么");
      return;
    }
    setPendingTaskId(entry.task.id);
    setError("");
    try {
      const updated = await updateTeamTask(entry.teamId, entry.task.id, {
        status: "done",
        result,
      });
      applyTask(entry.teamId, updated);
      setCompletionDraft("");
      setSelectedTaskId(updated.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : "完成任务失败");
    } finally {
      setPendingTaskId(null);
    }
  };

  const createOwnTask = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!canManageTeamTasks(
      snapshots.find((snapshot) => snapshot.team.id === draftTeamId)?.members ?? [],
      currentUserId,
    )) {
      setError("只有组长或管理者可以在团队任务抽屉创建待办卡。");
      return;
    }
    if (!currentUserId) return;
    const title = draftTitle.trim();
    if (!draftTeamId || !title) {
      setError("先选团队并填写任务标题");
      return;
    }
    setPendingTaskId("create");
    setError("");
    try {
      const created = await createTeamTask(draftTeamId, {
        title,
        detail: draftDetail.trim() || undefined,
        assigneeId: currentUserId,
        priority: "normal",
        dueAt: draftDueAt ? new Date(draftDueAt).toISOString() : null,
      });
      let task = created;
      try {
        task = await updateTeamTask(draftTeamId, created.id, { status: "doing" });
      } catch {
        setError("任务已创建，但还没切到进行中，可以稍后重试");
      }
      setSnapshots((current) => current.map((snapshot) => snapshot.team.id === draftTeamId
        ? { ...snapshot, tasks: [...snapshot.tasks.filter((item) => item.id !== task.id), task] }
        : snapshot));
      setDraftTitle("");
      setDraftDetail("");
      setDraftDueAt("");
      setComposeOpen(false);
      setSelectedTaskId(task.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : "创建任务失败");
    } finally {
      setPendingTaskId(null);
    }
  };

  const moveFolder = (section: TaskDrawerSection, sourceKey: string, targetKey: string) => {
    if (sourceKey === targetKey) return;
    const commit = () => setFolderOrder((current) => {
      const visible = groups.filter((folder) => folder.section === section).map((folder) => folder.key);
      const base = current[section].length > 0 ? current[section].filter((key) => visible.includes(key)) : visible;
      const next = [...base.filter((key) => key !== sourceKey)];
      const index = next.indexOf(targetKey);
      next.splice(index >= 0 ? index : next.length, 0, sourceKey);
      return { ...current, [section]: next };
    });
    const transitionHost = document as Document & { startViewTransition?: (callback: () => void) => void };
    if (document.documentElement.classList.contains("is-reduced-motion") || window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      commit();
      return;
    }
    if (transitionHost.startViewTransition) transitionHost.startViewTransition(commit);
    else commit();
  };

  const dropFilesIntoFolder = useCallback(async (
    files: readonly CanvasFileDragPayload[],
    folder: TaskDrawerFolder,
  ) => {
    setDropFolderKey(null);
    const target = folder.entries[0];
    if (files.length === 0 || !target) return;
    const incomingIds = new Set(files.map((f) => f.fileId));
    const nextFiles = [
      ...(target.bagFiles ?? []).filter((file) => !incomingIds.has(file.fileId)),
      ...files.map((payload) => ({
        fileId: payload.fileId,
        name: payload.name,
        mime: payload.mime,
        size: payload.size,
        uploadedAt: payload.uploadedAt,
      })),
    ].slice(-20);
    setPendingTaskId(target.task.id);
    try {
      const updated = await updateTeamTask(target.teamId, target.task.id, { bagFiles: nextFiles });
      applyTask(target.teamId, updated);
      setSelectedTaskId(updated.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : "文件没能放进资料袋");
    } finally {
      setPendingTaskId(null);
      window.dispatchEvent(new CustomEvent("heming:drawer-drag-end"));
    }
  }, [applyTask]);

  const dropFilesRef = useRef(dropFilesIntoFolder);
  dropFilesRef.current = dropFilesIntoFolder;

  const dropFileIntoFolder = async (event: React.DragEvent, folder: TaskDrawerFolder) => {
    event.preventDefault();
    event.stopPropagation();
    const payload = parseCanvasFileDrag(event.dataTransfer.getData(CANVAS_FILE_DRAG_MIME));
    if (!payload) {
      setDropFolderKey(null);
      return;
    }
    await dropFilesIntoFolder([payload], folder);
  };

  const startBagFileDrag = (event: React.DragEvent, file: TaskDrawerFolder["bagFiles"][number]) => {
    const board = useBlueprintStore.getState();
    const payload = {
      ...file,
      kind: isMediaMime(file.mime) ? "media" as const : "resource" as const,
      originScope: board.activeBoardScope,
      originBoardId: board.activeBoardId,
      cloudSynced: true,
    };
    event.dataTransfer.setData(CANVAS_FILE_DRAG_MIME, encodeCanvasFileDrag(payload));
    event.dataTransfer.setData("text/plain", file.name);
    event.dataTransfer.effectAllowed = "copy";
    window.dispatchEvent(new CustomEvent("heming:drawer-drag-start"));
  };

  const closeDrawer = () => {
    setOpen(false);
    setSelectedTaskId(null);
    setComposeOpen(false);
    setCompletionDraft("");
  };

  return (
    <div className={`v2-task-drawer${open ? " is-open" : ""}`} data-testid="v2-task-drawer">
      {open ? <button type="button" className="v2-task-drawer-scrim" aria-label="关闭任务抽屉" onClick={closeDrawer} /> : null}
      <aside
        ref={panelRef}
        className="v2-task-drawer-panel"
        role="dialog"
        aria-label="任务抽屉"
        aria-modal="false"
        aria-hidden={!open}
        inert={!open}
        tabIndex={-1}
      >
        <header className="v2-task-drawer-head">
          <div>
            <span className="v2-task-drawer-eyebrow">TASK DRAWER · {entries.length} FILES</span>
            <h2>任务抽屉</h2>
            <p>把别人派来的活，和你要推进的活，一起收在这里。</p>
          </div>
          <div className="v2-task-drawer-head-actions">
            <button type="button" className="v2-task-drawer-icon" aria-label="刷新任务" onClick={() => void loadTasks(true)} disabled={refreshing}>
              <RefreshIcon />
            </button>
            <button
              type="button"
              className="v2-task-drawer-new"
              disabled={!canCreateTask}
              title={canCreateTask ? undefined : "只有组长或管理者可以创建团队待办卡"}
              onClick={() => { setComposeOpen(true); setSelectedTaskId(null); }}
            >
              <PlusIcon /> {canCreateTask ? "新任务" : "仅管理者"}
            </button>
          </div>
        </header>

        <div className="v2-task-drawer-stats" aria-label="任务统计">
          {SECTIONS.map((section) => (
            <span key={section.key} data-section={section.key}>
              <b>{counts[section.key]}</b>
              {section.label}
            </span>
          ))}
        </div>

        {teamTabs.length > 1 ? (
          <div className="v2-task-team-filter" role="tablist" aria-label="按团队筛选任务">
            <button
              type="button"
              role="tab"
              aria-selected={teamFilterId === "all"}
              className={`v2-task-team-pill${teamFilterId === "all" ? " is-active" : ""}`}
              onClick={() => setTeamFilterId("all")}
            >
              <span>全部团队</span>
              <small>{allEntries.length}</small>
            </button>
            {teamTabs.map((t) => (
              <button
                key={t.id}
                type="button"
                role="tab"
                aria-selected={teamFilterId === t.id}
                className={`v2-task-team-pill${teamFilterId === t.id ? " is-active" : ""}`}
                onClick={() => setTeamFilterId(t.id)}
              >
                <span className="v2-task-team-dot" style={{ background: t.color }} aria-hidden="true" />
                <span>{t.name}</span>
                <small>{t.count}</small>
              </button>
            ))}
          </div>
        ) : null}

        {error ? <p className="v2-task-drawer-error" role="status">{error}</p> : null}
        {loading ? <p className="v2-task-drawer-loading" role="status">正在拉开抽屉…</p> : null}

        <div className="v2-task-drawer-columns">
          {SECTIONS.map((section) => {
            const sectionFolders = applyFolderOrder(
              groups.filter((folder) => folder.section === section.key),
              folderOrder[section.key],
            );
            return (
              <section key={section.key} className="v2-task-drawer-section" data-section={section.key} aria-label={section.label}>
                <header>
                  <span className="v2-task-drawer-section-dot" />
                  <strong>{section.label}</strong>
                  <span>{sectionFolders.length}</span>
                  <small>{section.hint}</small>
                </header>
                <div className="v2-task-folder-stack">
                  {sectionFolders.length === 0 ? (
                    <div className="v2-task-column-empty">
                      <FolderIcon />
                      <span>{section.key === "inbox" ? "暂无待接取任务" : section.key === "active" ? "暂无进行中的任务" : "暂无已完成任务"}</span>
                    </div>
                  ) : sectionFolders.map((folder, index) => {
                    const lead = folder.entries[0];
                    const selectedInFolder = folder.entries.some((entry) => entry.task.id === selectedTaskId);
                    const personalFolder = folder.entries.every((entry) => entry.task.createdBy === currentUserId);
                    return (
                      <div
                        key={folder.key}
                        className={`v2-task-folder${selectedInFolder ? " is-selected" : ""}${draggingFolderKey === folder.key ? " is-dragging" : ""}${dropFolderKey === folder.key ? " is-file-drop" : ""}`}
                        data-folder-key={folder.key}
                        data-priority={lead?.task.priority ?? "normal"}
                        data-folder-owner={personalFolder ? "personal" : "team"}
                        style={{
                          animationDelay: `${index * 45}ms`,
                          "--folder-accent": teamFolderColor(folder.teamId),
                        } as CSSProperties}
                        onDragOver={(event) => {
                          if (event.dataTransfer.types.includes(CANVAS_FILE_DRAG_MIME)) {
                            event.preventDefault();
                            setDropFolderKey(folder.key);
                          } else if (event.dataTransfer.types.includes(FOLDER_DRAG_MIME)) {
                            event.preventDefault();
                          }
                        }}
                        onDragLeave={() => setDropFolderKey((current) => current === folder.key ? null : current)}
                        onDrop={(event) => {
                          if (event.dataTransfer.types.includes(CANVAS_FILE_DRAG_MIME)) {
                            void dropFileIntoFolder(event, folder);
                            return;
                          }
                          const sourceKey = event.dataTransfer.getData(FOLDER_DRAG_MIME) || draggingFolderKey;
                          if (sourceKey) {
                            event.preventDefault();
                            moveFolder(section.key, sourceKey, folder.key);
                          }
                          setDraggingFolderKey(null);
                        }}
                      >
                        <span className="v2-task-folder-tab">
                          <span className="v2-task-team-dot" style={{ background: teamFolderColor(folder.teamId) }} aria-hidden="true" />
                          {lead?.teamName ?? "团队"}
                          {personalFolder ? " · 我创建" : ""}
                        </span>
                        <span className="v2-task-folder-sheet" aria-hidden="true" />
                        <div className="v2-task-folder-topline">
                          <span className="v2-task-folder-icon"><FolderIcon /></span>
                          <button
                            type="button"
                            className="v2-task-folder-summary"
                            onClick={() => {
                              if (!lead) return;
                              setSelectedTaskId(lead.task.id);
                              setCompletionDraft(lead.task.result ?? "");
                              setComposeOpen(false);
                            }}
                          >
                            <strong>{folder.title}</strong>
                            <span>{folder.entries.length} 项待办{folder.bagFiles.length > 0 ? ` · ${folder.bagFiles.length} 份文件` : ""}</span>
                          </button>
                          <button
                            type="button"
                            className="v2-task-folder-grip"
                            draggable
                            aria-label={`拖动排序 ${folder.title}`}
                            title="拖动调整同组文件袋顺序"
                            onDragStart={(event) => {
                              event.stopPropagation();
                              setDraggingFolderKey(folder.key);
                              event.dataTransfer.setData(FOLDER_DRAG_MIME, folder.key);
                              event.dataTransfer.effectAllowed = "move";
                            }}
                            onDragEnd={() => setDraggingFolderKey(null)}
                          >
                            ⋮⋮
                          </button>
                        </div>

                        <div className="v2-task-folder-items" aria-label={`${folder.title} 内的待办`}>
                          {folder.entries.map((entry) => (
                            <button
                              key={entry.task.id}
                              type="button"
                              className="v2-task-folder-item"
                              aria-pressed={selectedTaskId === entry.task.id}
                              aria-label={`${section.label}：${entry.task.title}`}
                              onClick={() => {
                                setSelectedTaskId(entry.task.id);
                                setCompletionDraft(entry.task.result ?? "");
                                setComposeOpen(false);
                              }}
                            >
                              <span className="v2-task-folder-item-dot" data-priority={entry.task.priority ?? "normal"} />
                              <span className="v2-task-folder-item-copy">
                                <strong>{entry.task.title}</strong>
                                <small>
                                  <em
                                    className="v2-task-team-tag"
                                    style={{ "--team-color": teamFolderColor(entry.teamId) } as CSSProperties}
                                  >
                                    {entry.teamName}
                                  </em>
                                  {" · "}
                                  {dueLabel(entry.task.dueAt)} · {entry.assigneeName}
                                </small>
                              </span>
                              <span className="v2-task-folder-item-arrow">›</span>
                            </button>
                          ))}
                        </div>

                        {folder.bagFiles.length > 0 ? (
                          <div className="v2-task-folder-files" aria-label={`${folder.title} 内的文件`}>
                            {folder.bagFiles.map((file) => (
                              <button
                                key={file.fileId}
                                type="button"
                                className="v2-task-folder-file"
                                draggable
                                title="文件已保存在云端，可拖到任意看板；原文件仍留在资料袋"
                                aria-label={`拖出云端文件 ${file.name}`}
                                onDragStart={(event) => startBagFileDrag(event, file)}
                                onDragEnd={() => window.dispatchEvent(new CustomEvent("heming:drawer-drag-end"))}
                              >
                                <span className="v2-task-folder-file-badge">{file.name.split(".").pop()?.slice(0, 4).toUpperCase() || "FILE"}</span>
                                <span>{file.name}</span>
                                <em className="v2-task-folder-file-cloud">云端</em>
                              </button>
                            ))}
                          </div>
                        ) : null}

                        <div className={`v2-task-folder-drop${dropFolderKey === folder.key ? " is-active" : ""}`}>
                          {dropFolderKey === folder.key ? "松手放入资料袋" : "把资料卡或媒体卡拖到这里"}
                        </div>
                        <span className="v2-task-folder-foot">
                          <FolderIcon />
                          <span>{lead?.task.detail.trim() || "多项目资料袋 · 可拖动排序"}</span>
                        </span>
                      </div>
                    );
                  })}
                </div>
              </section>
            );
          })}
        </div>

        {selectedEntry && !composeOpen ? (
          <section className="v2-task-drawer-detail" aria-label={`任务详情 ${selectedEntry.task.title}`}>
            <header>
              <div>
                <span>{selectedEntry.teamName} · {selectedEntry.section === "inbox" ? "待接取" : selectedEntry.section === "active" ? "进行中" : "已完成"}</span>
                <h3>{selectedEntry.task.title}</h3>
              </div>
              <button type="button" aria-label="收起任务详情" onClick={() => setSelectedTaskId(null)}><ChevronIcon direction="right" /></button>
            </header>
            <p>{selectedEntry.task.detail.trim() || "这条任务没有写补充说明。"}</p>
            <dl>
              <div><dt>来源</dt><dd>{taskOrigin(selectedEntry, currentUserId ?? "")}</dd></div>
              <div><dt>截止</dt><dd>{dueLabel(selectedEntry.task.dueAt)}</dd></div>
              <div><dt>团队</dt><dd>{selectedEntry.teamName}</dd></div>
            </dl>
            {selectedEntry.task.progress ? <p className="v2-task-drawer-progress">进展：{selectedEntry.task.progress}</p> : null}
            {selectedEntry.task.result ? <p className="v2-task-drawer-result">结论：{selectedEntry.task.result}</p> : null}
            {selectedEntry.section === "inbox" ? (
              <button type="button" className="v2-task-drawer-primary" onClick={() => void startTask(selectedEntry)} disabled={pendingTaskId === selectedEntry.task.id}>
                {pendingTaskId === selectedEntry.task.id ? "接取中…" : selectedEntry.task.assigneeId ? "开始处理" : "接取任务"}
              </button>
            ) : null}
            {selectedEntry.section === "active" ? (
              <div className="v2-task-drawer-complete">
                <label>
                  <span>交付结论</span>
                  <textarea
                    rows={2}
                    value={completionDraft}
                    placeholder="写一句做成了什么、怎么验证的"
                    onChange={(event) => setCompletionDraft(event.target.value)}
                  />
                </label>
                <div>
                  {selectedEntry.task.status === "blocked" ? (
                    <button type="button" className="v2-task-drawer-secondary" onClick={() => void resumeTask(selectedEntry)} disabled={pendingTaskId === selectedEntry.task.id}>恢复进行中</button>
                  ) : null}
                  <button type="button" className="v2-task-drawer-primary" onClick={() => void completeTask(selectedEntry)} disabled={pendingTaskId === selectedEntry.task.id}>
                    {pendingTaskId === selectedEntry.task.id ? "提交中…" : "标记完成"}
                  </button>
                </div>
              </div>
            ) : null}
          </section>
        ) : null}

        {composeOpen ? (
          <form className="v2-task-drawer-compose" onSubmit={(event) => void createOwnTask(event)}>
            <header>
              <div><span>NEW FILE</span><h3>新建自己的任务</h3></div>
              <button type="button" aria-label="收起新建任务" onClick={() => setComposeOpen(false)}><ChevronIcon direction="right" /></button>
            </header>
            <label><span>团队</span><select value={draftTeamId} onChange={(event) => setDraftTeamId(event.target.value)} required>
              <option value="">选择团队</option>
              {managedSnapshots.map((snapshot) => <option key={snapshot.team.id} value={snapshot.team.id}>{snapshot.team.name}</option>)}
            </select></label>
            <label><span>任务标题</span><input value={draftTitle} maxLength={120} placeholder="比如：整理下周发布清单" onChange={(event) => setDraftTitle(event.target.value)} required /></label>
            <label><span>补充说明</span><textarea rows={3} value={draftDetail} maxLength={2000} placeholder="要做什么，做到什么程度" onChange={(event) => setDraftDetail(event.target.value)} /></label>
            <label><span>截止时间</span><input type="datetime-local" value={draftDueAt} onChange={(event) => setDraftDueAt(event.target.value)} /></label>
            <button type="submit" className="v2-task-drawer-primary" disabled={pendingTaskId === "create" || managedSnapshots.length === 0}>
              {pendingTaskId === "create" ? "正在放入抽屉…" : "创建并开始"}
            </button>
          </form>
        ) : null}
      </aside>

      <button
        type="button"
        className="v2-task-drawer-handle"
        aria-label={open ? "收起任务抽屉" : "打开任务抽屉"}
        aria-expanded={open}
        onClick={() => open ? closeDrawer() : setOpen(true)}
      >
        <span>{open ? <ChevronIcon direction="right" /> : <ChevronIcon direction="left" />}</span>
        <b>任务</b>
        {counts.inbox + counts.active > 0 ? <i>{counts.inbox + counts.active}</i> : null}
      </button>
    </div>
  );
}
