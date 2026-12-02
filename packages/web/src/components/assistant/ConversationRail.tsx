import { shortcutLabel } from "../../lib/platform.js";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import type { Conversation, Message, Workspace } from "@heming/shared";
import { EmptyState } from "../ui/EmptyState.js";
import {
  CheckIcon,
  ChevronIcon,
  FolderIcon,
  FolderPlusIcon,
  MoreIcon,
  PanelLeftIcon,
  PlusIcon,
  SearchIcon,
} from "../icons.js";
import { formatClock } from "../../lib/formatTime.js";
import { hasDraft, subscribeDrafts } from "../../lib/drafts.js";
import { conversationTitle } from "./conversationTitle.js";
import { Button } from "../ui/Button.js";
import {
  groupConversations,
  UNGROUPED_ID,
  type WorkspaceGroup,
} from "../../lib/workspace/group.js";
import { WorkspaceDialog, type WorkspaceDialogMode } from "./WorkspaceDialog.js";
import { UnfinishedTurnBadge } from "../UnfinishedTurnBadge.js";
import { PendingJobBadge } from "../PendingJobBadge.js";
import { RunningTurnBadge } from "../RunningTurnBadge.js";
import type { ConversationContentHit, ConversationContentSearchResult } from "../../lib/api.js";
import {
  CONTENT_SEARCH_DEBOUNCE_MS,
  contentSearchErrorText,
  hitsByConversation,
  hitsOutsideList,
  shouldSearchContent,
} from "../../lib/conversationSearch.js";
import { useUiStore } from "../../store/ui.js";
import { FOCUS_RING_TIGHT } from "../../lib/a11y/focus.js";

/** 工作区选项的展示形状（`path === null` = 未分组）。 */
export interface WorkspaceChoice {
  path: string | null;
  name: string;
}

/** 菜单行几何：40px 高、13px 字、圆角，键盘走位有紧凑焦点环。 */
const PICKER_ROW =
  "flex min-h-10 w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-ui-sm transition-colors duration-fast motion-reduce:transition-none";
const PICKER_ROW_IDLE = "text-body hover:bg-subtle-2 hover:text-ink";
const PICKER_ROW_CURRENT = "bg-subtle-3 font-medium text-ink";

/** 行操作菜单项：36px 高、圆角、整行可点（密集菜单里用紧凑焦点环）。 */
const CONV_MENU_ROW =
  "flex min-h-9 w-full items-center rounded-md px-2.5 py-1 text-left transition-colors duration-fast motion-reduce:transition-none";

/**
 * UPG-CHAT-SELECT-013：工作区选择菜单抽成共享件。
 *
 * 收起态（52px 栏）与展开态（268px 栏）此前各手写一份：收起那份漏了「新对话建在」
 * 标题、当前项的对勾与「新建工作区…」，展开那份则用 `-mt-1` 把菜单压在触发器上。
 * 现在两个入口共用同一组选项、同一套 40px 行几何与 `[aria-current]` 选中态，
 * 只有绝对定位的落点由调用方用 `className` 决定。
 */
function WorkspacePickerMenu({
  choices,
  currentPath,
  onPick,
  onNewWorkspace,
  className = "",
}: {
  choices: readonly WorkspaceChoice[];
  currentPath: string | null;
  onPick: (path: string | null) => void;
  onNewWorkspace: () => void;
  className?: string;
}) {
  return (
    <div
      role="menu"
      aria-label="选择工作区"
      data-testid="new-conversation-workspace-menu"
      className={`ui-menu-pop ui-overlay-shadow absolute z-30 max-h-[280px] overflow-y-auto rounded-xl border border-line-soft bg-surface p-1 ${className}`}
    >
      <p className="px-2 pb-1 pt-1 text-ui-sm text-muted">新对话建在</p>
      {choices.map((choice) => {
        const current = choice.path === currentPath;
        return (
          <button
            key={choice.path ?? UNGROUPED_ID}
            type="button"
            role="menuitem"
            aria-current={current ? "true" : undefined}
            title={choice.path ?? undefined}
            onClick={() => onPick(choice.path)}
            className={`${PICKER_ROW} ${FOCUS_RING_TIGHT} ${current ? PICKER_ROW_CURRENT : PICKER_ROW_IDLE}`}
          >
            <FolderIcon width={14} height={14} aria-hidden="true" className="shrink-0 text-muted" />
            <span className="min-w-0 flex-1 truncate">{choice.name}</span>
            {current ? (
              <CheckIcon width={14} height={14} aria-hidden="true" className="shrink-0 text-accent" />
            ) : null}
          </button>
        );
      })}
      <div className="my-1 border-t border-line-soft" />
      <button
        type="button"
        role="menuitem"
        onClick={onNewWorkspace}
        className={`${PICKER_ROW} ${FOCUS_RING_TIGHT} ${PICKER_ROW_IDLE}`}
      >
        <PlusIcon width={14} height={14} aria-hidden="true" className="shrink-0 text-muted" />
        新建工作区…
      </button>
    </div>
  );
}

/**
 * 会话左栏（单智能体 · 会话模式，对齐 Codex / Claude Code）。
 *
 * 产品只剩一个内置智能体，所以这里**不按智能体分组**；一级信息是**工作区**
 * （本机一个文件夹），二级信息是**会话名**（d.147.4.91.11）。
 *
 * 结构：
 * - 顶部：「工作区」+ 搜索 / 新建工作区两个图标；下面整行「新对话」主按钮，
 *   点它先选这次会话落在哪个工作区（含未分组、空工作区与「新建工作区…」）；
 * - 列表按工作区分组（`groupConversations`）：组头 = 文件夹图标 + 名称 + 会话数 +
 *   折叠 chevron，组头右侧 hover 出「+」直接在该组新建；会话行左缩进 20px；
 * - 当前会话高亮（`aria-current`），含活动会话的组头浅底；有草稿的会话带「草稿」；
 * - 搜索只匹配会话名，命中时忽略折叠状态（`aria-expanded` 与实际渲染一致）；
 * - 常驻不可折叠（d.147.4.89）：折叠会把会话入口藏起来，而侧栏同时承担导航；
 * - 栏顶与栏底各留一个插槽（主导航 / 设置 + 账户），由 `Sidebar` 组装。
 *
 * 会话名优先用服务端 `title`（d.128）；没有标题时由 `conversationTitle` 从已加载消息推导，
 * 未加载消息的会话回落为最后活跃时间。悬停行尾「更多」可改名/移动/删除
 *（删除由调用方二次确认，移动走 `WorkspaceDialog`）。
 */

/** 一次工作区弹窗的打开参数：`new` 新建工作区，`move` 移动某段会话。 */
interface RailDialogState {
  mode: WorkspaceDialogMode;
  /** move 模式：要移动的会话。 */
  conversationId?: string;
  /** move 模式：会话当前工作区（回填输入框）。 */
  initialPath?: string;
}

export interface ConversationRailProps {
  /** 全量会话（组件内会重新按最近活跃排序，不依赖调用方顺序）。 */
  conversations: Conversation[];
  /** 左栏工作区清单（store.workspaces）：分组来源；清单里的空工作区也会成组。 */
  workspaces: Workspace[];
  activeConversationId: string | null;
  /** 已加载消息（store.messages）：用于推导会话名前缀。 */
  messages: Record<string, Message[]>;
  /** 正在新建会话（按钮 busy 态；调用方用同一个标志防重）。 */
  opening?: boolean;
  /** 新建/改名/加载更多失败的原因（显示在栏底，不挡列表）。 */
  error?: string;
  onOpen: (conversationId: string) => void;
  /**
   * d.198：点搜索命中时打开会话并**落到那条消息**。
   *
   * 给了它，点带内容命中的行 / 「更早的会话里也有命中」条目就会走这里（而不是只 `onOpen`）；
   * 不给 = 老行为（只打开会话，停在最新处）。搜索命中自带 `messageId`，所以能精确落点。
   */
  onOpenMessage?: (conversationId: string, messageId: string) => void;
  /**
   * 新建一段 fresh 会话并落到指定工作区（`null` = 未分组）。
   *
   * 主按钮用「当前活动会话所在工作区 → 刚新建的工作区 → 未分组」；
   * 组头「+」用该组的路径。真正的建会话动作由调用方（Sidebar）执行。
   */
  onNewConversation: (workspace: string | null) => void;
  /**
   * 外部请求打开工作区选择菜单（自增计数器；0/未变化 = 不动作）。
   * 会话页空态的「新建会话」不在本栏，靠它把用户领到同一个菜单上。
   */
  newSessionRequest?: number;
  /** 会话改名（行内菜单）：服务端 PATCH 由调用方负责。 */
  onRename: (conversationId: string, title: string) => void | Promise<void>;
  /** 请求删除会话（调用方弹二次确认，rail 不直接删）。 */
  onDeleteRequest: (conv: Conversation) => void;
  /** 把会话挪到工作区（`null` = 移出工作区/未分组）；失败抛错，rail 转 `onError`。 */
  onMoveConversation: (conversationId: string, workspace: string | null) => Promise<void>;
  /** 新建一个工作区（同路径幂等）；失败抛错，rail 转 `onError`。 */
  onAddWorkspace: (path: string) => Promise<void>;
  /** 工作区相关动作失败的原因（交调用方显示在栏底错误区，不挡列表）。 */
  onError?: (message: string) => void;
  /** 还有下一页会话（服务端 limit 分页）；搜索时不显示。 */
  hasMore?: boolean;
  loadingMore?: boolean;
  onLoadMore?: () => void;
  /**
   * 内容搜索（d.197）：给了它，搜索就不只匹配会话名，还会问服务端「哪些会话的**消息正文**
   * 里有这个词」。不给 = 只按会话名过滤（老行为；测试/评测里不必造请求）。
   */
  onSearchContent?: (query: string) => Promise<ConversationContentSearchResult>;
  /**
   * 栏顶插槽（d.147.4.89）：常驻主导航（插件/团队/模型/知识库/插件页）挂在这里。
   *
   * 放插槽而不是搬进 rail：会话列表是「数据」，导航是「外壳」；两者都由
   * `Sidebar` 组装，rail 只负责给它们排位置，不反过来知道有哪些页面。
   */
  topNav?: ReactNode;
  /**
   * 栏底常驻插槽：设置入口 + 账户头像与菜单挂在这里。
   *
   * 栏不再可折叠，所以这里直接收一个节点——不再需要按「收起态/展开态」
   * 给调用方两种排法（d.147.4.88 的 `renderFooter(collapsed)` 已退场）。
   */
  footer?: ReactNode;
}

/** 最近活跃排序键：没有消息的排最后。 */
function lastActivityOf(conv: Pick<Conversation, "lastMessageAt">): number {
  const at = conv.lastMessageAt ? Date.parse(conv.lastMessageAt) : NaN;
  return Number.isFinite(at) ? at : 0;
}

/** 错误对象 → 可读原因（空串表示服务端没给细节）。 */
function reasonOf(err: unknown): string {
  return err instanceof Error && err.message ? err.message : "";
}

export function ConversationRail({
  conversations,
  workspaces,
  activeConversationId,
  messages,
  opening = false,
  error = "",
  onOpen,
  onOpenMessage,
  onNewConversation,
  newSessionRequest = 0,
  onRename,
  onDeleteRequest,
  onMoveConversation,
  onAddWorkspace,
  onError,
  hasMore = false,
  loadingMore = false,
  onLoadMore,
  onSearchContent,
  topNav,
  footer,
}: ConversationRailProps) {
  /**
   * REQ-019：宽度由全局偏好驱动。TopBar 的 Ctrl/⌘+B 与收起态的展开按钮都改同一个
   * store 字段，这里只负责呈现；宽度**不做过渡**（UPG-CHAT-MOTION-010：动画 width 会
   * 每帧重排整个右栏），收起/展开瞬时切换，动效只留给浮层与搜索条。
   */
  const sidebarCollapsed = useUiStore((s) => s.sidebarCollapsed);
  const toggleSidebarCollapsed = useUiStore((s) => s.toggleSidebarCollapsed);
  const [searchOpen, setSearchOpen] = useState(false);
  const [query, setQuery] = useState("");
  const searchRef = useRef<HTMLInputElement>(null);
  /** 草稿变更时重渲染列表（草稿是本机数据，不参与排序）。 */
  const [, setDraftsTick] = useState(0);
  useEffect(() => subscribeDrafts(() => setDraftsTick((n) => n + 1)), []);
  // 点「搜索」后再聚焦：输入框是条件渲染的，必须等它挂载。
  useEffect(() => {
    if (searchOpen) searchRef.current?.focus();
  }, [searchOpen]);

  const titleOf = useCallback(
    (conv: Conversation): string => conversationTitle(conv, messages[conv.id]),
    [messages],
  );
  const sorted = useMemo(
    () => [...conversations].sort((a, b) => lastActivityOf(b) - lastActivityOf(a)),
    [conversations],
  );
  const hasQuery = query.trim() !== "";

  /**
   * 内容搜索（d.197）：会话名匹配是本地过滤，消息正文匹配要问服务端。
   *
   * 三条纪律：
   * - **防抖**：逐字发请求等于把搜索打成按键级流量（250ms 停顿后才发）；
   * - **作废在途响应**：`contentSeq` 自增，晚到的旧响应直接丢，不然打字快时列表会跳；
   * - **失败不装作没搜**：`contentState="error"` 时栏底明说「当前只按会话名匹配」。
   */
  const [contentHits, setContentHits] = useState<ConversationContentHit[]>([]);
  const [contentState, setContentState] = useState<"idle" | "searching" | "done" | "error">("idle");
  const [contentTruncated, setContentTruncated] = useState(false);
  const [contentError, setContentError] = useState("");
  const contentSeq = useRef(0);
  useEffect(() => {
    const q = query.trim();
    if (!onSearchContent || !shouldSearchContent(q)) {
      contentSeq.current += 1;
      setContentHits([]);
      setContentState("idle");
      setContentTruncated(false);
      setContentError("");
      return;
    }
    const seq = contentSeq.current + 1;
    contentSeq.current = seq;
    setContentState("searching");
    const timer = setTimeout(() => {
      onSearchContent(q)
        .then((result) => {
          if (contentSeq.current !== seq) return;
          setContentHits(result.hits ?? []);
          setContentTruncated(Boolean(result.truncated));
          setContentState("done");
          setContentError("");
        })
        .catch((err) => {
          if (contentSeq.current !== seq) return;
          setContentHits([]);
          setContentTruncated(false);
          setContentState("error");
          setContentError(contentSearchErrorText(err));
        });
    }, CONTENT_SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [query, onSearchContent]);

  /** 会话 id → 命中（同一个会话只留一条）。 */
  const contentHitMap = useMemo(() => hitsByConversation(contentHits), [contentHits]);
  /** 命中落在「当前这一页之外」的会话：没法分组渲染，单独列一节，不能默默丢。 */
  const knownConversationIds = useMemo(() => new Set(sorted.map((c) => c.id)), [sorted]);
  const outsideHits = useMemo(
    () => hitsOutsideList(contentHits, knownConversationIds),
    [contentHits, knownConversationIds],
  );

  /** 扁平列表 + 过滤：会话名（本地）或消息正文（服务端命中）任一匹配即保留。 */
  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return sorted;
    return sorted.filter(
      (conv) => titleOf(conv).toLowerCase().includes(q) || contentHitMap.has(conv.id),
    );
  }, [sorted, query, titleOf, contentHitMap]);

  /** 组 → 会话（未分组永远最后；清单里的空组也显示）。 */
  const groups = useMemo(() => groupConversations(visible, workspaces), [visible, workspaces]);

  /** 折叠状态按「组 id」记：`UNGROUPED_ID` 表示未分组组，不会与真实路径冲突。 */
  const [collapsedPaths, setCollapsedPaths] = useState<Set<string>>(() => new Set());
  const toggleGroup = useCallback((groupId: string) => {
    setCollapsedPaths((prev) => {
      const next = new Set(prev);
      if (next.has(groupId)) next.delete(groupId);
      else next.add(groupId);
      return next;
    });
  }, []);

  /** 含活动会话的组 id（高亮用；不受搜索过滤影响，避免搜索时高亮消失）。 */
  const activeGroupId = useMemo(() => {
    const active = conversations.find((conv) => conv.id === activeConversationId);
    if (!active) return null;
    return active.workspace?.trim() || UNGROUPED_ID;
  }, [conversations, activeConversationId]);

  /**
   * 栏头新建工作区后，把它记成「新对话」的落点：用户刚选完文件夹，
   * 下一个新对话理应建在这里（不自动建会话——避免点错就多出一段空对话）。
   */
  const [preferredWorkspace, setPreferredWorkspace] = useState<string | null>(null);
  const activeWorkspace = useMemo(() => {
    const active = conversations.find((conv) => conv.id === activeConversationId);
    return active?.workspace?.trim() || null;
  }, [conversations, activeConversationId]);
  /** 新对话落点：活动会话的工作区 → 刚新建的工作区 → 未分组。 */
  const newConversationWorkspace = activeWorkspace ?? preferredWorkspace;

  /**
   * 「新对话」工作区选择菜单（d.147.4.92.11）：点主按钮先选落在哪个工作区，
   * 而不是默默用当前会话那个——同一栏里同时挂着好几段不同文件夹的会话时，
   * 「新对话建在哪」是用户要自己决定的事。
   *
   * 选项来自分组本身（含空工作区），顺序与列表一致（最近活跃在前、未分组最后），
   * 当前默认落点打勾；菜单底部一条「新建工作区…」复用栏头的 new 弹窗。
   */
  const [pickerOpen, setPickerOpen] = useState(false);
  const workspaceChoices = useMemo(() => {
    const choices = groups.map((group) => ({ path: group.path, name: group.name }));
    // 「未分组」在没有会话时不会成组，但新建会话必须能选它——补在最后保持列表顺序。
    if (!choices.some((choice) => choice.path === null)) {
      choices.push({ path: null, name: "未分组" });
    }
    return choices;
  }, [groups]);

  // 外部请求（会话页空态的「新建会话」）→ 直接把菜单打开。
  // 依赖只看计数器：打开后用户再点外部关掉，不会被这个 effect 重新打开。
  useEffect(() => {
    if (newSessionRequest > 0) setPickerOpen(true);
  }, [newSessionRequest]);

  // 点菜单外 / Escape 关闭（与行内 ⋯ 菜单同一套轻量处理，不抢焦点）。
  useEffect(() => {
    if (!pickerOpen) return;
    const onDown = (e: Event) => {
      const target = e.target as HTMLElement | null;
      if (!target?.closest("[data-workspace-picker]")) setPickerOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setPickerOpen(false);
    };
    document.addEventListener("pointerdown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [pickerOpen]);

  /** 选好工作区：关菜单 → 交给调用方建会话（`null` = 未分组）。 */
  const startIn = (workspace: string | null) => {
    setPickerOpen(false);
    onNewConversation(workspace);
  };

  const closeSearch = () => {
    setQuery("");
    setSearchOpen(false);
  };

  /** d.128：会话行操作菜单 + 行内改名。 */
  const [menuFor, setMenuFor] = useState<string | null>(null);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState("");

  /** 工作区弹窗（新建 / 移动共用一套壳）。 */
  const [dialog, setDialog] = useState<RailDialogState | null>(null);
  const [dialogBusy, setDialogBusy] = useState(false);

  // 点菜单外关闭（回退焦点不抢：菜单只是轻量操作壳）
  useEffect(() => {
    if (!menuFor) return;
    const onDown = (e: Event) => {
      const target = e.target as HTMLElement | null;
      if (!target?.closest("[data-conv-menu]")) setMenuFor(null);
    };
    document.addEventListener("pointerdown", onDown);
    return () => document.removeEventListener("pointerdown", onDown);
  }, [menuFor]);

  const startRename = (conv: Conversation) => {
    setMenuFor(null);
    setRenamingId(conv.id);
    setRenameValue(titleOf(conv));
  };
  const cancelRename = () => {
    setRenamingId(null);
    setRenameValue("");
  };
  const commitRename = async (conv: Conversation) => {
    const next = renameValue.trim();
    if (!next || next === titleOf(conv)) {
      cancelRename();
      return;
    }
    try {
      await onRename(conv.id, next);
      cancelRename();
    } catch {
      /* 失败保留输入：用户可改完再试，错误提示由调用方（AssistantPage）负责 */
    }
  };

  /** 栏头「新建工作区」：打开 new 模式弹窗，不选目录也可以取消。 */
  const openNewWorkspaceDialog = () => {
    setMenuFor(null);
    setDialog({ mode: "new" });
  };

  /** 会话 ⋯ →「移动到工作区…」：回填会话当前工作区，方便原地确认。 */
  const openMoveDialog = (conv: Conversation) => {
    setMenuFor(null);
    setDialog({
      mode: "move",
      conversationId: conv.id,
      initialPath: conv.workspace?.trim() ?? "",
    });
  };

  /** 取消弹窗：提交中不响应（避免把在途请求的结果丢在半路）。 */
  const cancelDialog = () => {
    if (!dialogBusy) setDialog(null);
  };

  /** 确认弹窗：新建工作区 / 移动会话。失败交给 `onError`（栏底错误区）。 */
  const confirmDialog = async (path: string | null) => {
    if (!dialog || dialogBusy) return;
    setDialogBusy(true);
    try {
      if (dialog.mode === "new") {
        if (!path) return;
        await onAddWorkspace(path);
        setPreferredWorkspace(path);
      } else if (dialog.conversationId) {
        await onMoveConversation(dialog.conversationId, path);
      }
      setDialog(null);
    } catch (err) {
      const reason = reasonOf(err);
      const what = dialog.mode === "new" ? "新建工作区失败" : "移动会话失败";
      onError?.(reason ? `${what}：${reason}` : what);
    } finally {
      setDialogBusy(false);
    }
  };

  /** 会话行：一级信息 = 会话名，右侧时间；悬停/聚焦出「更多」操作（改名/移动/删除）。 */
  const renderRow = (conv: Conversation) => {
    const active = conv.id === activeConversationId;
    const title = titleOf(conv);
    const draft = hasDraft(conv.id);
    /** d.197：这条会话的消息正文里有搜索词时，行下补一行命中片段。 */
    const hit = contentHitMap.get(conv.id);

    if (renamingId === conv.id) {
      return (
        <div
          key={conv.id}
          className="mb-0.5 ml-2 flex items-center gap-1 rounded-lg bg-subtle-3 px-2 py-1"
        >
          <input
            aria-label="会话名称"
            autoFocus
            value={renameValue}
            onChange={(e) => setRenameValue(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                void commitRename(conv);
              } else if (e.key === "Escape") {
                e.preventDefault();
                cancelRename();
              }
            }}
            className="ui-input h-7 min-w-0 flex-1 text-ui-sm"
          />
          <Button
            type="button"
            aria-label="保存会话名称"
            size="sm" variant="primary"
            onClick={() => void commitRename(conv)}
          >
            保存
          </Button>
          <Button
            type="button"
            aria-label="取消重命名"
            size="sm" variant="ghost"
            onClick={cancelRename}
          >
            取消
          </Button>
        </div>
      );
    }

    return (
      <div key={conv.id} className="mb-0.5">
        <div
          /* UPG-CHAT-DESIGN-016：268px 栏里缩进从 20px 收到 8px，把省下的 12px 还给标题；
             时间与「更多」不再各占一格——时间绝对定位在右侧，悬停/聚焦时 ⋯ 直接盖在它上面，
             标题可用宽度因此稳住（不再因 ⋯ 出现而跳）。 */
          className={`group relative ml-2 flex items-center rounded-lg transition-colors ${
            active ? "bg-subtle-3" : "hover:bg-subtle-2"
          }`}
        >
          <button
            type="button"
            title={draft ? `${title}（有草稿）` : title}
            aria-label={`打开会话：${title}`}
            aria-current={active ? "true" : undefined}
            onClick={() => (hit && onOpenMessage ? onOpenMessage(conv.id, hit.messageId) : onOpen(conv.id))}
            className="flex min-w-0 flex-1 items-center gap-1.5 rounded-lg px-2.5 py-2 pr-14 text-left"
          >
            <span className={`min-w-0 flex-1 truncate text-ui-sm ${active ? "text-ink" : "text-body"}`}>
              {title}
            </span>
            {draft ? (
              <span className="ui-chip ui-chip--plain shrink-0" title="有未发送的草稿">
                草稿
              </span>
            ) : null}
            {/* d.196：这一轮没跑完（关窗/崩溃/用户停下），进来就能接着做。 */}
            {/* d.212：「正在跑」只是此刻的事实；与下面「未跑完」（过去没跑完）互不替代。 */}
            <RunningTurnBadge conversationId={conv.id} />
            <UnfinishedTurnBadge conversationId={conv.id} />
            {/* d.383：后台子代理算完了，结论在等这个会话被打开。 */}
            <PendingJobBadge conversationId={conv.id} />
          </button>
          <button
            type="button"
            aria-label={`会话操作：${title}`}
            aria-haspopup="menu"
            aria-expanded={menuFor === conv.id}
            onClick={() => setMenuFor((cur) => (cur === conv.id ? null : conv.id))}
            className={`ui-hit absolute right-1 top-1/2 -translate-y-1/2 rounded-md p-1 text-muted transition-colors hover:bg-subtle-3 hover:text-ink ${
              menuFor === conv.id ? "opacity-100" : "ui-reveal"
            }`}
          >
            <MoreIcon width={14} height={14} aria-hidden="true" />
          </button>
          {conv.lastMessageAt ? (
            <span
              data-testid="conv-row-time"
              className="ui-row-time pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 text-ui-sm tabular-nums text-muted"
            >
              {formatClock(conv.lastMessageAt)}
            </span>
          ) : null}
          {menuFor === conv.id ? (
            <div
              role="menu"
              data-conv-menu
              className="ui-menu-pop ui-menu-pop--right ui-overlay-shadow absolute right-1 top-full z-30 mt-1.5 w-44 rounded-xl border border-line-soft bg-surface p-1 text-ui-sm"
            >
              <button
                type="button"
                role="menuitem"
                className={`${CONV_MENU_ROW} ${FOCUS_RING_TIGHT} text-body hover:bg-subtle-2 hover:text-ink`}
                onClick={() => startRename(conv)}
              >
                重命名
              </button>
              <button
                type="button"
                role="menuitem"
                data-conv-menu-move
                className={`${CONV_MENU_ROW} ${FOCUS_RING_TIGHT} text-body hover:bg-subtle-2 hover:text-ink`}
                onClick={() => openMoveDialog(conv)}
              >
                移动到工作区…
              </button>
              <button
                type="button"
                role="menuitem"
                className={`${CONV_MENU_ROW} ${FOCUS_RING_TIGHT} text-danger hover:bg-danger-soft hover:text-danger`}
                onClick={() => {
                  setMenuFor(null);
                  onDeleteRequest(conv);
                }}
              >
                删除
              </button>
            </div>
          ) : null}
        </div>
        {hit ? (
          <p
            data-testid="rail-content-hit-snippet"
            title={hit.snippet}
            className="ml-2 truncate pl-2.5 pr-2 text-ui-sm text-muted"
          >
            {/* d.198：片段本身也可点——用户看到的是这句话，想去的也是这句话。 */}
            {onOpenMessage ? (
              <button
                type="button"
                aria-label={`跳到命中消息：${hit.snippet}`}
                className="max-w-full truncate text-left hover:text-body hover:underline"
                onClick={() => onOpenMessage(conv.id, hit.messageId)}
              >
                {hit.snippet}
              </button>
            ) : (
              hit.snippet
            )}
          </p>
        ) : null}
      </div>
    );
  };

  /**
   * 一个工作区组：组头（可折叠）+ 会话行。
   *
   * 折叠状态只记在组件里（本机 UI 偏好，不进服务端）：`aria-expanded` 由
   * 「是否搜索」与折叠集合共同决定——搜索命中时强制展开，两者始终一致。
   */
  const renderGroup = (group: WorkspaceGroup) => {
    const groupId = group.path ?? UNGROUPED_ID;
    const expanded = hasQuery || !collapsedPaths.has(groupId);
    const active = activeGroupId === groupId;
    return (
      <div key={groupId} className="mb-0.5">
        <div
          className={`group flex items-center rounded-lg transition-colors ${
            active ? "bg-subtle-2" : "hover:bg-subtle-2"
          }`}
        >
          <button
            type="button"
            aria-label={`工作区：${group.name}`}
            aria-expanded={expanded}
            data-workspace-group={groupId}
            onClick={() => toggleGroup(groupId)}
            className="flex min-w-0 flex-1 items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-left"
          >
            <FolderIcon width={14} height={14} aria-hidden="true" className="shrink-0 text-muted" />
            <span className={`min-w-0 flex-1 truncate text-ui-sm ${active ? "text-ink" : "text-body"}`}>
              {group.name}
            </span>
            <ChevronIcon
              width={12}
              height={12}
              aria-hidden="true"
              className={`shrink-0 text-muted transition-transform motion-reduce:transition-none ${
                expanded ? "rotate-90" : ""
              }`}
            />
          </button>
          <button
            type="button"
            aria-label={`在 ${group.name} 新建对话`}
            title={`在 ${group.name} 新建对话`}
            data-workspace-add={groupId}
            onClick={() => onNewConversation(group.path)}
            className="ui-hit ui-reveal mr-1 flex h-6 w-6 items-center justify-center rounded-md text-muted hover:bg-subtle-3 hover:text-ink"
          >
            <PlusIcon width={12} height={12} aria-hidden="true" />
          </button>
        </div>
        {expanded ? (
          <div data-workspace-group-body={groupId} className="ui-page-enter mt-0.5">
            {group.conversations.map(renderRow)}
          </div>
        ) : null}
      </div>
    );
  };

  const renderEmpty = () => {
    if (sorted.length === 0) {
      return (
        // 无会话态只做文案引导：主操作是栏头那颗唯一的「+ 新对话」，这里不再复制一颗主按钮。
        <EmptyState
          className="px-2 py-6"
          title="还没有会话"
          desc="用上方「新对话」开始第一段会话；也可以直接在右侧输入第一句话。"
        />
      );
    }
    return (
      <EmptyState
        className="px-2 py-6"
        title="没有匹配的会话"
        actions={
          <Button type="button" size="sm" variant="ghost" onClick={closeSearch}>
            清空搜索
          </Button>
        }
      />
    );
  };

  /** 无会话且无工作区 → 纯空态；否则始终渲染组（刚建的空工作区不能凭空消失）。 */
  const showEmptyState =
    (sorted.length === 0 && workspaces.length === 0) ||
    (hasQuery && visible.length === 0 && outsideHits.length === 0);

  return (
    <aside
      data-testid="conversation-rail"
      data-collapsed={sidebarCollapsed ? "true" : "false"}
      /* UPG-CHAT-MOTION-010：宽度不做过渡。此前 `transition-[width]` 会在 180ms 内
       * 每帧重排整个右栏（消息流跟着抖），基准明确禁止 width 动画。收起/展开是用户
       * 明确点出来的动作，瞬时切换反而更像「换了一屏」；浮层与搜索条各自补 200ms 入场。 */
      className={`flex shrink-0 flex-col border-r border-line-soft bg-subtle ${
        sidebarCollapsed ? "w-[52px] items-center" : "w-[268px]"
      }`}
    >
      {/* 栏顶：常驻主导航（由 Sidebar 组装；插件页接在知识库之后）。 */}
      {topNav}

      {sidebarCollapsed ? (
        /* 收起态：只留能「回得去」的两个动作——展开与新对话，不渲染搜索框与会话
           列表（52px 里强行塞文字只会溢出）。工作区选择菜单仍可复用。 */
        <div className="flex w-full flex-col items-center gap-1 py-1.5" data-workspace-picker>
          <button
            type="button"
            aria-label={`展开侧栏（${shortcutLabel("B")}）`}
            title={`展开侧栏（${shortcutLabel("B")}）`}
            onClick={toggleSidebarCollapsed}
            className="ui-hit flex h-8 w-8 items-center justify-center rounded-md text-muted transition-colors hover:bg-subtle-2 hover:text-ink"
          >
            <PanelLeftIcon width={16} height={16} aria-hidden="true" />
          </button>
          <button
            type="button"
            aria-label="新建会话"
            title="新建会话"
            aria-haspopup="menu"
            aria-expanded={pickerOpen}
            onClick={() => setPickerOpen((open) => !open)}
            className="ui-hit flex h-8 w-8 items-center justify-center rounded-md border border-line bg-surface text-ink transition-colors hover:bg-subtle-2"
          >
            <PlusIcon width={16} height={16} aria-hidden="true" />
          </button>
          {pickerOpen ? (
            <WorkspacePickerMenu
              choices={workspaceChoices}
              currentPath={newConversationWorkspace}
              onPick={startIn}
              onNewWorkspace={() => {
                setPickerOpen(false);
                openNewWorkspaceDialog();
              }}
              className="left-[52px] top-24 w-[216px]"
            />
          ) : null}
        </div>
      ) : (
        <>
          <header className="flex items-center gap-1 px-3 pb-1 pt-2">
        {/* 栏头只有「工作区」+ 两个图标：文件夹分组是本栏的一级结构，
            产品名已经在顶栏的手写标志里，这里不再复读（d.147.4.89 的纪律）。 */}
        <h2 className="min-w-0 flex-1 truncate text-ui-sm font-medium tracking-[0.01em] text-ink">工作区</h2>
        <button
          type="button"
          aria-label="搜索会话"
          title={searchOpen ? "收起搜索" : "搜索会话"}
          aria-expanded={searchOpen}
          aria-controls="assistant-conversation-search"
          data-testid="rail-search-toggle"
          onClick={() => {
            if (searchOpen) {
              closeSearch();
            } else {
              setSearchOpen(true);
              searchRef.current?.focus();
            }
          }}
          className="ui-hit flex h-7 w-7 items-center justify-center rounded-md text-muted transition-colors hover:bg-subtle-2 hover:text-ink"
        >
          <SearchIcon width={14} height={14} aria-hidden="true" />
        </button>
        <button
          type="button"
          aria-label="新建工作区"
          title="新建工作区"
          data-testid="rail-new-workspace"
          onClick={openNewWorkspaceDialog}
          className="ui-hit flex h-7 w-7 items-center justify-center rounded-md text-muted transition-colors hover:bg-subtle-2 hover:text-ink"
        >
          {/* UPG-CHAT-BADGE-010：单个 folder-plus 图标，替代 Folder+Plus 硬叠加的补丁观感。 */}
          <FolderPlusIcon width={18} height={18} aria-hidden="true" />
        </button>
      </header>

      {/* 主操作：整行圆角「新对话」按钮（这一栏唯一的高饱和大按钮）。
          点击先展开工作区选择（d.147.4.92.11），选完才建会话。 */}
      <div className="relative px-2 pb-2 pt-1" data-workspace-picker>
        <Button
          type="button"
          aria-label="新建会话"
          aria-haspopup="menu"
          aria-expanded={pickerOpen}
          title="新建会话（可选择工作区）"
          onClick={() => setPickerOpen((open) => !open)}
          busy={opening}
          size="md"
          variant="ghost"
          className="w-full justify-center border border-line bg-surface text-ink hover:bg-subtle-2"
        >
          <PlusIcon width={16} height={16} aria-hidden="true" />
          新对话
        </Button>
        {pickerOpen ? (
          <WorkspacePickerMenu
            choices={workspaceChoices}
            currentPath={newConversationWorkspace}
            onPick={startIn}
            onNewWorkspace={() => {
              setPickerOpen(false);
              openNewWorkspaceDialog();
            }}
            className="left-2 right-2 top-full mt-1.5"
          />
        ) : null}
      </div>

      {/* 搜索：默认收起，点栏头放大镜才展开（对齐参考图的图标式入口，不占一行）。
          `#assistant-conversation-search` 容器常驻，`aria-controls` 永远指向存在的节点。 */}
      <div id="assistant-conversation-search" className="ui-enter-pop ui-drop-enter relative mx-2">
        {searchOpen ? (
          <>
            <span className="pointer-events-none absolute left-1 top-1/2 flex h-6 w-6 -translate-y-1/2 items-center justify-center text-muted">
              <SearchIcon width={14} height={14} aria-hidden="true" />
            </span>
            <input
              ref={searchRef}
              type="search"
              aria-label="搜索会话"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  e.stopPropagation();
                  closeSearch();
                }
              }}
              placeholder="搜索会话…"
              className="mb-1 h-8 w-full rounded-lg border border-line-strong bg-surface pl-8 pr-2 text-ui-sm outline-hidden transition-colors placeholder:text-placeholder"
            />
          </>
        ) : null}
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-1.5 pb-2">
        {showEmptyState ? renderEmpty() : groups.map(renderGroup)}
        {/* d.197：命中落在「当前这一页之外」的会话——不能默默丢，单独列出来可点。 */}
        {hasQuery && outsideHits.length > 0 ? (
          <div data-testid="rail-outside-hits" className="mt-1">
            <p className="px-2 pb-0.5 pt-1 text-ui-xs text-muted">更早的会话里也有命中</p>
            {outsideHits.map((h) => (
              <button
                key={h.conversationId}
                type="button"
                onClick={() =>
                  onOpenMessage ? onOpenMessage(h.conversationId, h.messageId) : onOpen(h.conversationId)
                }
                title={h.snippet}
                className="block w-full rounded-lg px-2.5 py-1.5 text-left transition-colors hover:bg-subtle-2"
              >
                <span className="block truncate text-ui-sm text-body">
                  {h.conversationTitle?.trim() ? h.conversationTitle : "未命名会话"}
                </span>
                <span className="block truncate text-ui-xs text-muted">{h.snippet}</span>
              </button>
            ))}
          </div>
        ) : null}
        {hasQuery && (visible.length > 0 || outsideHits.length > 0) ? (
          <p className="ui-caption px-2 py-1">
            {visible.length + outsideHits.length} 条匹配
            {contentState === "searching" ? "（正在搜消息内容…）" : ""}
            {contentState === "done" && contentTruncated ? "（只搜了最近的消息）" : ""}
          </p>
        ) : null}
        {contentError ? (
          <p role="status" className="ui-caption px-2 py-1">
            {contentError}
          </p>
        ) : null}
        {hasMore && !hasQuery ? (
          <Button
            type="button"
            disabled={loadingMore}
            onClick={onLoadMore}
            size="sm" variant="ghost" className="mt-1 w-full"
          >
            {loadingMore ? "加载中…" : "加载更多会话"}
          </Button>
        ) : null}
      </div>

      {error && (
        <p role="alert" className="ui-alert ui-alert-danger mx-2 mb-2">
          {error}
        </p>
      )}
      {/* 栏底：设置入口 + 账户（头像 + 菜单）。原来这里是一行「本机运行 · Key 与
          记忆不出设备」的隐私声明——按用户要求去掉正文，位置让给身份与设置。 */}
        </>
      )}

      {footer ? (
        <div className="shrink-0 border-t border-line-soft p-1.5">{footer}</div>
      ) : null}

      {dialog ? (
        <WorkspaceDialog
          open
          mode={dialog.mode}
          initialPath={dialog.initialPath}
          busy={dialogBusy}
          onCancel={cancelDialog}
          onConfirm={(path) => void confirmDialog(path)}
        />
      ) : null}
    </aside>
  );
}

