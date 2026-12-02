import { MOD_KEY, shortcutLabel } from "../../lib/platform.js";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import type { SearchHit, VaultBridge, VaultStoreApi } from "../../lib/vault/types.js";
import { useVaultStore } from "../../lib/vault/store.js";
import { useTeamKnowledgeStore } from "../../lib/team/teamKnowledgeStore.js";
import { createTeamKnowledge } from "../../lib/api.js";
import { runSearch } from "../../lib/vault/search.js";
import { applyTemplate } from "../../lib/vault/template.js";
import { resolveVaultBridge, describeVaultError } from "../../lib/vault/bridge.js";
import {
  applyStandardRepair,
  inspectStandard,
  isRawRel,
  type StandardReport,
} from "../../lib/vault/standard.js";
import { useUiStore } from "../../store/ui.js";
import { ConfirmDialog } from "../ConfirmDialog.js";
import { IconButton } from "../ui/IconButton.js";
import { Kbd } from "../ui/Kbd.js";
import { PageShell } from "../layout/PageShell.js";
import { hasOpenModal } from "../useModalA11y.js";
import { BacklinkPane } from "./BacklinkPane.js";
import { CanvasPane, emptyCanvas, serializeCanvas } from "./canvas/index.js";
import { EditorPane, type EditorLoader } from "./EditorPane.js";
import { FileTree } from "./FileTree.js";
import { GraphPane } from "./GraphPane.js";
import { NewNoteDialog } from "./NewNoteDialog.js";
import { PreviewPane } from "./PreviewPane.js";
import { TeamKnowledgeView } from "./TeamKnowledgeView.js";
import { QuickOpen } from "./QuickOpen.js";
import { SearchPanel } from "./SearchPanel.js";
import { StandardCheckDialog } from "./StandardCheckDialog.js";
import { TagPanel } from "./TagPanel.js";
import {
  BookIcon,
  CalendarIcon,
  CheckIcon,
  ChevronIcon,
  FolderIcon,
  ListChecksIcon,
  MoreIcon,
  PlusIcon,
  RouteIcon,
  SearchIcon,
  TeamIcon,
  TrashIcon,
  XIcon,
} from "../icons.js";
import {
  DEFAULT_DAILY_TEMPLATE,
  dailyRelOf,
  readDailyConfig,
  templatesOfTree,
  type DailyConfig,
} from "./daily.js";
import { baseName, ensureMdExt, joinRel, parentOf, stripMdExt } from "./model.js";
import { FileIcon } from "../icons.js";
import { Button } from "../../components/ui/Button.js";
import { EmptyState } from "../../components/ui/EmptyState.js";
import { Select } from "../../components/ui/Select.js";

/**
 * 知识库页（vault）：三栏装配。
 *
 * - 左栏：库切换 + 文件树 / 搜索 / 标签（三个面板同一位置切换，窄栏放不下三块常驻内容）；
 * - 中栏：标签页（多文件）+ 编辑器三态（源码 / 分栏 / 阅读）+ 面包屑；图谱作为中栏视图；
 * - 右栏：反链 / 出链 / 未解析 / 大纲 / 属性，可折叠。
 *
 * 数据面只依赖 `VaultStoreApi`（契约在 `lib/vault/types.ts`）：真实实现是
 * `useVaultStore()`，测试注入假 store。组件不自己读文件、不自己解析链接，
 * 所有「索引 → 界面」的换算都在 store 与 `lib/vault` 里，界面只负责展示与编排。
 *
 * 三条产品约定（规格 §4 / §6）：
 * 1. **数据不出设备**：空库态明确写「文件留在本机，不上传」；
 * 2. **浏览器临时模式要显式提示**：没有桌面文件桥时数据只存在当前页面；
 * 3. **未保存拦截**：切文件 / 关标签 / 关页面前都要提示，绝不静默丢修改。
 */

/** 界面用到的 store 扩展面（`VaultStoreApi` 之外的可选能力，缺省时自动降级）。 */
export type KnowledgeStore = VaultStoreApi & {
  /** frontmatter 行号偏移：搜索/大纲跳转要还原成编辑器行号。 */
  lineOffsetOf?: (rel: string) => number;
  /** 直接读正文（嵌入笔记等异步路径用）。 */
  readText?: (rel: string) => Promise<string | null>;
  /** 按目录懒加载子树（W2；缺省时退回整树 refreshTree）。 */
  loadTreeDir?: (rel: string) => Promise<void>;
};

export interface KnowledgePageProps {
  /** 测试注入；缺省时从 `lib/vault/store.js` 取真实 store。 */
  store?: KnowledgeStore;
  /** 测试注入编辑器加载器；缺省懒加载 CodeMirror 6。 */
  editorLoader?: EditorLoader;
  /**
   * 测试注入文件桥（标准检查/补齐用）；缺省 `resolveVaultBridge()`。
   * 与 store 分开注入：检查是「按当前磁盘状态看一眼」，不依赖 store 的树/索引是否最新。
   */
  bridge?: VaultBridge;
}

type LeftTab = "files" | "search" | "tags";

/** 未保存拦截的待执行动作。 */
type PendingAction = {
  label: string;
  run: () => void | Promise<void>;
  /** 「保存并继续」要保存的文件；缺省表示保存当前活动文件（切文件场景）。 */
  saveRel?: string;
};

/* ------------------------------------------------------------------ 实时 store 外壳 */

/** 真实 store 版本：启动粘合层（幂等）+ 首屏视图。 */
function LiveKnowledgePage({ editorLoader, bridge }: { editorLoader?: EditorLoader; bridge?: VaultBridge }) {
  const store = useVaultStore() as KnowledgeStore;

  // 从导航直接进来时再调一次 bootVault（幂等；App 启动时已经调过一次）
  useEffect(() => {
    void import("../../lib/vault/boot.js")
      .then((m) => m.bootVault())
      .catch(() => {
        /* 启动失败只在页面里显示空库态，不影响其它页 */
      });
  }, []);

  return <KnowledgePageShell store={store} editorLoader={editorLoader} bridge={bridge} />;
}

/** 页面入口：有注入 store 走注入（测试 / 嵌入场景），否则走真实 store。 */
export function KnowledgePage({ store, editorLoader, bridge }: KnowledgePageProps = {}) {
  if (store) return <KnowledgePageShell store={store} editorLoader={editorLoader} bridge={bridge} />;
  return <LiveKnowledgePage editorLoader={editorLoader} bridge={bridge} />;
}

/* ------------------------------------------------------------------ 三栏外壳 */

function KnowledgePageShell({
  store,
  editorLoader,
  bridge: bridgeOverride,
}: {
  store: KnowledgeStore;
  editorLoader?: EditorLoader;
  bridge?: VaultBridge;
}) {
  const [leftTab, setLeftTab] = useState<LeftTab>("files");
  /**
   * 知识库来源：默认个人库（本地 vault）。选到某团队时切到团队库视图。
   * 复用团队页会话级选择（lib/team/selection.ts）的键，切队一次全局生效。
   */
  const [sourceKind, setSourceKind] = useState<"personal" | "team">("personal");
  const [sourceTeamId, setSourceTeamId] = useState("");
  const knowledgeTeams = useTeamKnowledgeStore((s) => s.teams);
  const loadKnowledgeTeams = useTeamKnowledgeStore((s) => s.loadTeams);
  const resetKnowledge = useTeamKnowledgeStore((s) => s.reset);
  // 进页拉一次团队列表（供下拉 optgroup；失败静默，个人库不受影响）。
  useEffect(() => {
    void loadKnowledgeTeams();
  }, [loadKnowledgeTeams]);
  useEffect(() => {
    if (sourceKind !== "personal" || store.vaults.length > 0 || knowledgeTeams.length === 0) return;
    setSourceKind("team");
    setSourceTeamId(knowledgeTeams[0]!.id);
  }, [knowledgeTeams, sourceKind, store.vaults.length]);
  /** 选源：个人库走 store 既有语义，团队库走团队 store；切回个人库时清团队内存。 */
  const selectSource = useCallback(
    (value: string) => {
      if (value.startsWith("team:")) {
        setSourceTeamId(value.slice(5));
        setSourceKind("team");
      } else {
        setSourceKind("personal");
        setSourceTeamId("");
        resetKnowledge();
        if (value) void store.setActiveVault(value);
      }
    },
    [store, resetKnowledge],
  );
  const [activeTag, setActiveTag] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [graphOpen, setGraphOpen] = useState(false);
  const [rightOpen, setRightOpen] = useState(true);
  /** REQ-019：窄屏反链抽屉（<1280px 时右栏改为按需浮层）。 */
  const [backlinkDrawerOpen, setBacklinkDrawerOpen] = useState(false);
  /** REQ-019：低频页头动作收进溢出菜单，保证 1024px 下页头只占一行。 */
  const [moreOpen, setMoreOpen] = useState(false);
  const moreRef = useRef<HTMLDivElement>(null);
  const [pending, setPending] = useState<PendingAction | null>(null);
  const [removeConfirm, setRemoveConfirm] = useState(false);
  // 发布到团队：个人库笔记 → 团队知识库（人显式确认，不自动同步）。
  const [publishOpen, setPublishOpen] = useState(false);
  const [publishTeamId, setPublishTeamId] = useState("");
  const [publishing, setPublishing] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [revealLine, setRevealLine] = useState<number | null>(null);
  // 第二轮：快速切换 / 新建笔记（带模板） / 知识库设置（日记与模板）
  const [quickOpenOpen, setQuickOpenOpen] = useState(false);
  const [newNoteDir, setNewNoteDir] = useState<string | null>(null);
  // 卡帕西标准：检查结果、动作进度、失败项（弹窗里的展示状态）
  const [standardOpen, setStandardOpen] = useState(false);
  const [standardReport, setStandardReport] = useState<StandardReport | null>(null);
  const [standardChecking, setStandardChecking] = useState(false);
  const [standardRepairing, setStandardRepairing] = useState(false);
  const [standardMessage, setStandardMessage] = useState<string | null>(null);
  const [standardFailures, setStandardFailures] = useState<{ rel: string; message: string }[]>([]);
  const [dailyConfig, setDailyConfig] = useState<DailyConfig>(() =>
    readDailyConfig(store.activeVaultId),
  );
  const noticeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const activeRel = store.activeRel;
  const activeMeta = store.vaults.find((vault) => vault.id === store.activeVaultId) ?? null;
  const activePage = activeRel ? (store.index?.pages.get(activeRel) ?? null) : null;
  const activeDoc = activeRel ? (store.docs.get(activeRel) ?? null) : null;
  const activeDirty = activeRel ? store.dirty.has(activeRel) : false;
  /**
   * raw/ 只读：标准里 raw 是「事实基准」，任何人（包括智能体）都不该改它。
   * 现役文件桥没有按目录分读写权限的通道，所以在界面这一层强制阅读态：
   * 编辑器不挂载、不提供保存，并明确告诉用户为什么。
   */
  const rawReadOnly = activeRel ? isRawRel(activeRel) : false;
  const effectiveMode = rawReadOnly ? "read" : store.mode;

  const showNotice = useCallback((message: string) => {
    setNotice(message);
    if (noticeTimer.current) clearTimeout(noticeTimer.current);
    noticeTimer.current = setTimeout(() => setNotice(null), 4000);
  }, []);

  useEffect(
    () => () => {
      if (noticeTimer.current) clearTimeout(noticeTimer.current);
    },
    [],
  );

  /** 打开发布弹窗：记住当前团队（默认第一个），正文在提交时现读，避免读到旧缓存。 */
  const openPublish = useCallback(() => {
    setPublishTeamId((prev) => prev || knowledgeTeams[0]?.id || "");
    setPublishOpen(true);
  }, [knowledgeTeams]);

  /**
   * 确认发布到团队：读当前笔记正文（含未保存修改则先提示保存），
   * 然后 POST 到团队知识库；成功由服务端记 team_event 摘要。
   */
  const confirmPublish = useCallback(async () => {
    if (!activeRel || !publishTeamId) return;
    if (activeDirty) {
      showNotice("请先保存当前笔记，再发布到团队。");
      return;
    }
    const text = store.readText ? await store.readText(activeRel) : (store.docs.get(activeRel)?.text ?? null);
    if (text == null) {
      showNotice("读取笔记正文失败，发布已取消。");
      return;
    }
    setPublishing(true);
    try {
      const title = stripMdExt(baseName(activeRel)) || activeRel;
      await createTeamKnowledge(publishTeamId, {
        title,
        content: text.slice(0, 20000),
        sourceVault: store.activeVaultId ?? undefined,
      });
      setPublishOpen(false);
      showNotice(`已发布「${title}」到团队知识库。`);
    } catch (err) {
      showNotice(`发布失败：${err instanceof Error ? err.message : "请稍后重试"}`);
    } finally {
      setPublishing(false);
    }
  }, [activeRel, activeDirty, publishTeamId, store, showNotice]);

  // 首次进入且还没加载过库：补一次（bootVault 失败或从导航直达时兜底）
  useEffect(() => {
    if (store.vaults.length === 0 && store.indexStatus !== "indexing") {
      void store.loadVaults();
    }
    // 只在挂载时兜底一次
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 关页面前的未保存拦截：浏览器/Electron 关闭窗口时提示
  useEffect(() => {
    if (store.dirty.size === 0) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [store.dirty]);

  /** 打开文件：有未保存修改时先问一句。 */
  const requestOpen = useCallback(
    (rel: string) => {
      if (rel === store.activeRel) return;
      const run = () => {
        setGraphOpen(false);
        void store.openFile(rel);
      };
      if (store.activeRel && store.dirty.has(store.activeRel)) {
        setPending({ label: "切到这个文件", run });
        return;
      }
      run();
    },
    [store],
  );

  /** 关闭标签：有未保存修改时先问一句。 */
  const requestClose = useCallback(
    (rel: string) => {
      // 走到这里的脏标签已经问过用户（保存 / 不保存），force 只用来越过 closeFile 的二次守卫；
      // 否则「不保存」会原地弹「有未保存的修改」而关不掉。
      const run = () => store.closeFile(rel, { force: true });
      if (store.dirty.has(rel)) {
        setPending({ label: "关闭这个标签", run, saveRel: rel });
        return;
      }
      run();
    },
    [store],
  );

  /** 保存并继续 / 不保存继续 / 取消。 */
  const resolvePending = async (mode: "save" | "discard") => {
    const action = pending;
    setPending(null);
    if (!action) return;
    if (mode === "save") {
      const target = action.saveRel ?? activeRel;
      if (!target) return;
      const ok = await store.saveFile(target);
      if (!ok) return; // 保存失败：store.error 已是中文原因，停在这里不继续
    }
    await action.run();
  };

  // 图片：走桌面桥读二进制转 data URL（浏览器内存桥同样实现）
  const resolveImage = useCallback(
    async (rel: string): Promise<string | null> => {
      const bridge = resolveVaultBridge();
      const vaultId = store.activeVaultId;
      if (!bridge || !vaultId) return null;
      const image = await bridge.readBinary(vaultId, rel);
      return image?.dataUrl ?? null;
    },
    [store.activeVaultId],
  );

  // 嵌入笔记：先查已打开的文档缓存；没有就按需读一次（异步，读不到就退回 chip）
  const resolveDoc = useCallback(
    (rel: string): { rel: string; text: string } | null => {
      const cached = store.docs.get(rel);
      if (cached) return { rel, text: cached.text };
      return null;
    },
    [store.docs],
  );

  /** 未解析链接 → 在当前文件同目录建页并打开。 */
  const createPage = useCallback(
    (target: string) => {
      const dir = activeRel ? parentOf(activeRel) : "";
      const rel = joinRel(dir, ensureMdExt(target));
      if (isRawRel(rel)) {
        showNotice("raw/ 是只读来源目录，请在 wiki/ 下新建页面。");
        return;
      }
      void (async () => {
        const ok = await store.createFile(rel);
        if (ok) await store.openFile(rel);
      })();
    },
    [store, activeRel, showNotice],
  );

  /** 大纲/搜索结果跳行：行号已由 store 还原（搜索走 lineOffsetOf），这里只负责滚动。 */
  const jumpToLine = useCallback((line: number) => {
    setGraphOpen(false);
    setRevealLine(line);
    // 同一行连续点两次也要能重新触发（effect 依赖数值）
    setTimeout(() => setRevealLine(null), 1200);
  }, []);

  /** 新建笔记：库根或文件树右键目录。 */
  const createFile = useCallback(
    (dirRel: string, fileName: string) => {
      const rel = joinRel(dirRel, fileName);
      // raw/ 只读（标准口径）：入口直接挡掉，别让用户写完才发现不该改来源材料
      if (isRawRel(rel)) {
        showNotice("raw/ 是只读来源目录：原始材料不该改。要写笔记请放到 wiki/ 下。");
        return;
      }
      void (async () => {
        const ok = await store.createFile(rel);
        if (ok) await store.openFile(rel);
      })();
    },
    [store, showNotice],
  );

  /** 重命名/移动文件：raw/ 是只读来源，不允许改名或移进移出。 */
  const renameFile = useCallback(
    (from: string, to: string) => {
      if (isRawRel(from) || isRawRel(to)) {
        showNotice("raw/ 是只读来源目录，不能改名或移到别处。");
        return;
      }
      void store.renameFile(from, to);
    },
    [store, showNotice],
  );

  const revealInOs = useCallback(
    (rel: string) => {
      const bridge = bridgeOverride ?? resolveVaultBridge();
      const vaultId = store.activeVaultId;
      if (!bridge || !vaultId) {
        showNotice("浏览器临时模式没有系统文件管理器入口。");
        return;
      }
      void bridge
        .reveal(vaultId, rel)
        .catch(() => showNotice("无法在资源管理器中定位：路径可能已失效。"));
    },
    [bridgeOverride, store.activeVaultId, showNotice],
  );

  /** 「打开目录」：默认库根（安装目录/数据根下的 wiki）常被问「到底存哪了」，一键定位过去。 */
  const revealRoot = useCallback(() => {
    const bridge = bridgeOverride ?? resolveVaultBridge();
    const vaultId = store.activeVaultId;
    if (store.ephemeral || !bridge || !vaultId) {
      showNotice("浏览器临时模式没有系统文件管理器入口。");
      return;
    }
    void bridge
      .reveal(vaultId, "")
      .catch(() => showNotice("打不开知识库目录：可能已被移动或删除。"));
  }, [bridgeOverride, store.activeVaultId, store.ephemeral, showNotice]);

  /* ── 卡帕西标准检查：结构（目录 + 根文件）+ 页面 frontmatter ── */

  /**
   * 跑一次标准检查。
   *
   * 为什么目录树现读 bridge 而不是用 store.tree：用户可能刚在资源管理器里删了目录，
   * 「检查」的意义就是看磁盘现在的样子；frontmatter 则用已经解析好的索引（不重复读盘）。
   */
  const runStandardCheck = useCallback(async () => {
    const bridge = bridgeOverride ?? resolveVaultBridge();
    const vaultId = store.activeVaultId;
    if (!vaultId) {
      setStandardMessage("还没有打开知识库，无法检查。");
      setStandardReport(null);
      return;
    }
    setStandardChecking(true);
    setStandardMessage(null);
    setStandardFailures([]);
    try {
      const tree = await bridge.tree(vaultId, { depth: 4 });
      setStandardReport(inspectStandard({ tree, pages: store.index?.pages ?? null }));
    } catch (err) {
      setStandardReport(null);
      setStandardMessage(`检查失败：${describeVaultError(err)}`);
    } finally {
      setStandardChecking(false);
    }
  }, [bridgeOverride, store.activeVaultId, store.index]);

  const openStandardCheck = useCallback(() => {
    setStandardOpen(true);
    void runStandardCheck();
  }, [runStandardCheck]);

  /**
   * 一键补齐结构。只补缺失项（`applyStandardRepair` 不覆盖已有文件），
   * 完成后刷新文件树并重跑检查——用户能立刻看到「还差什么」而不是相信一句成功提示。
   */
  const runStandardRepair = useCallback(async () => {
    const bridge = bridgeOverride ?? resolveVaultBridge();
    const vaultId = store.activeVaultId;
    if (!vaultId || !standardReport) return;
    setStandardRepairing(true);
    setStandardMessage(null);
    setStandardFailures([]);
    try {
      const result = await applyStandardRepair(bridge, vaultId, standardReport);
      setStandardFailures(result.failures);
      const parts: string[] = [];
      if (result.createdDirs.length) parts.push(`${result.createdDirs.length} 个目录`);
      if (result.createdFiles.length) parts.push(`${result.createdFiles.length} 个根文件`);
      if (result.failures.length > 0) {
        setStandardMessage(`补齐完了，但有 ${result.failures.length} 项没成功（见下）。`);
      } else {
        const suffix = store.ephemeral ? "（浏览器临时模式：只改当前页面，刷新即丢。）" : "";
        setStandardMessage(
          parts.length > 0
            ? `已补齐 ${parts.join("、")}；已有的文件一个都没动。${suffix}`
            : "没有需要补齐的内容。",
        );
      }
      await store.refreshTree();
      const tree = await bridge.tree(vaultId, { depth: 4 });
      setStandardReport(inspectStandard({ tree, pages: store.index?.pages ?? null }));
    } catch (err) {
      setStandardMessage(`补齐失败：${describeVaultError(err)}`);
    } finally {
      setStandardRepairing(false);
    }
  }, [bridgeOverride, store, standardReport]);

  // ── 第二轮新增能力：模板 / 日记 / 快速切换 / 画布 / 新建文件夹 ──

  /** 可用模板：从目录树里的 templates/*.md 算（没有就是空列表，只给空白笔记）。 */
  const templates = useMemo(() => templatesOfTree(store.tree), [store.tree]);

  /** 切库时重新读该库的日记设置（每个库一套）。 */
  useEffect(() => {
    setDailyConfig(readDailyConfig(store.activeVaultId));
  }, [store.activeVaultId]);

  /** 读库内文本：优先 store.readText，其次退回文件桥（浏览器临时模式返回 null）。 */
  const readTextOf = useCallback(
    async (rel: string): Promise<string | null> => {
      if (store.readText) return store.readText(rel);
      const bridge = resolveVaultBridge();
      const vaultId = store.activeVaultId;
      if (!bridge || !vaultId) return null;
      const doc = await bridge.read(vaultId, rel);
      return doc?.text ?? null;
    },
    [store],
  );

  /** 依据模板生成正文（无模板时返回 undefined = 建空文件）。 */
  const buildNoteText = useCallback(
    async (rel: string, templateRel: string | null): Promise<string | undefined> => {
      const options = {
        title: stripMdExt(baseName(rel)),
        vaultName: activeMeta?.name ?? "",
      };
      if (!templateRel) {
        // 日记默认带 date frontmatter；普通新建笔记保持空白，让用户自己写
        return rel === dailyRelOf(dailyConfig)
          ? applyTemplate({ template: DEFAULT_DAILY_TEMPLATE, ...options })
          : undefined;
      }
      const template = await readTextOf(templateRel);
      if (template === null) {
        showNotice(`模板读不到：${templateRel}，已改为空白笔记。`);
        return undefined;
      }
      // 占位符口径统一走引擎 applyTemplate（未知占位符原样保留）
      return applyTemplate({ template, ...options });
    },
    [activeMeta?.name, dailyConfig, readTextOf, showNotice],
  );

  /** 新建并打开一篇笔记（模板可空）。 */
  const createNoteAt = useCallback(
    async (rel: string, templateRel: string | null) => {
      if (isRawRel(rel)) {
        showNotice("raw/ 是只读来源目录，请在 wiki/ 下新建笔记。");
        return;
      }
      const text = await buildNoteText(rel, templateRel);
      const ok = await store.createFile(rel, text);
      if (ok) await store.openFile(rel);
    },
    [buildNoteText, store, showNotice],
  );

  /** 「今天」：日记存在就打开，不存在就按模板创建。 */
  const openToday = useCallback(async () => {
    const rel = dailyRelOf(dailyConfig);
    setGraphOpen(false);
    const exists = store.index?.pages.has(rel) || store.docs.has(rel);
    if (exists) {
      await store.openFile(rel);
      return;
    }
    await createNoteAt(rel, dailyConfig.templatePath ?? null);
  }, [dailyConfig, store, createNoteAt]);

  /** 新建画布：`未命名画布.canvas`（重名自动加序号），写入空画布 JSON 并打开。 */
  const createCanvas = useCallback(async () => {
    const base = "未命名画布";
    let rel = `${base}.canvas`;
    let seq = 2;
    const taken = (candidate: string) =>
      store.docs.has(candidate) ||
      store.openFiles.includes(candidate) ||
      Boolean(store.index?.pages.has(candidate));
    while (taken(rel) && seq < 1000) {
      rel = `${base}-${seq}.canvas`;
      seq += 1;
    }
    const ok = await store.createFile(rel, serializeCanvas(emptyCanvas()));
    if (ok) await store.openFile(rel);
  }, [store]);

  /** 新建文件夹：走 store.createDir（W1/W2；成功后 store 自己把新目录合进树）。 */
  const createFolder = useCallback(
    async (dirRel: string, folderName: string) => {
      const rel = joinRel(dirRel, folderName.trim());
      if (!rel) return;
      try {
        const ok = await store.createDir(rel);
        if (!ok) showNotice("新建文件夹失败：可能已存在或没有权限。");
      } catch {
        showNotice("新建文件夹失败：可能已存在或没有权限。");
      }
    },
    [store, showNotice],
  );

  /** 溢出菜单：点外部或 Esc 关闭（与账户菜单同一套交互纪律）。 */
  useEffect(() => {
    if (!moreOpen) return;
    const onDown = (e: Event) => {
      if (!moreRef.current?.contains(e.target as Node)) setMoreOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMoreOpen(false);
    };
    document.addEventListener("pointerdown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [moreOpen]);

  /* UPG-KNOW-BUTTON-008：菜单打开时把焦点送给第一个菜单项（原来打开后焦点还在触发键上，
     键盘用户按 ↓ 没有任何反应），容器上的 ↓/↑/Home/End 做 roving focus。 */
  useEffect(() => {
    if (!moreOpen) return;
    moreRef.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus();
  }, [moreOpen]);

  const onMoreMenuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    const items = Array.from(
      event.currentTarget.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ).filter((item) => !item.hasAttribute("disabled"));
    if (items.length === 0) return;
    event.preventDefault();
    const current = items.indexOf(document.activeElement as HTMLElement);
    const next =
      event.key === "ArrowDown"
        ? (current + 1) % items.length
        : event.key === "ArrowUp"
          ? (current - 1 + items.length) % items.length
          : event.key === "Home"
            ? 0
            : items.length - 1;
    items[next]?.focus();
  };

  // Ctrl/⌘+O：页面内快速切换（离开知识库页卸载监听，不劫持全站快捷键）
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey) return;
      if (e.key.toLowerCase() !== "o") return;
      // 有模态弹窗开着时让位：否则会在弹窗上面再叠一层浮层
      if (hasOpenModal()) return;
      e.preventDefault();
      setQuickOpenOpen(true);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // 命令面板投递的知识库动作（vaultIntent）：进入页面后消费一次
  const vaultIntent = useUiStore((s) => s.vaultIntent);
  const consumeVaultIntent = useUiStore((s) => s.consumeVaultIntent);
  useEffect(() => {
    if (!vaultIntent) return;
    consumeVaultIntent();
    switch (vaultIntent.kind) {
      case "open":
        if (vaultIntent.rel) requestOpen(vaultIntent.rel);
        break;
      case "new":
        setNewNoteDir(activeRel ? parentOf(activeRel) : "");
        break;
      case "daily":
        void openToday();
        break;
      case "canvas":
        void createCanvas();
        break;
      default:
        break;
    }
    // 依赖 token：同一动作连点两次也要各执行一次
  }, [vaultIntent, consumeVaultIntent, requestOpen, activeRel, openToday, createCanvas]);

  // 搜索结果：查询串变化就重算（索引就绪前 results 恒空）
  const hits = useMemo<SearchHit[]>(() => {
    if (!searchQuery.trim() || !store.index) return [];
    return runSearch(store.index, searchQuery, {
      lineOffsetOf: (rel) => store.lineOffsetOf?.(rel) ?? 0,
    });
  }, [store.index, store.lineOffsetOf, searchQuery]);

  // 标签过滤：给文件树换成「按标签筛过的页面列表」
  const tagFilteredRels = useMemo(() => {
    if (!activeTag || !store.index) return null;
    return [...(store.index.tags.get(activeTag) ?? [])].sort((a, b) => a.localeCompare(b));
  }, [store.index, activeTag]);

  const openFiles = store.openFiles;
  const showLibraryEmpty = store.vaults.length === 0;
  const dirtyCount = store.dirty.size;

  /* 库切换下拉的分组选项（UPG-KNOW-SELECT-001）：个人库 / 团队库两组，
     两处页头（团队视图与主视图）共用同一份，避免两处文案漂移。 */
  const sourceGroups = useMemo(
    () => [
      {
        label: "Obsidian 本地库",
        options: store.vaults.map((vault) => ({ value: vault.id, label: vault.name })),
      },
      ...(knowledgeTeams.length > 0
        ? [
            {
              label: "云端知识库",
              options: knowledgeTeams.map((team) => ({
                value: `team:${team.id}`,
                label: team.name,
              })),
            },
          ]
        : []),
    ],
    [store.vaults, knowledgeTeams],
  );

  /* ── 团队库视图：选到团队时整页换成团队文档列表 + 只读预览 ──
     放在空库态之前：即便本机一个本地库都没有，团队库仍可用。 */
  if (sourceKind === "team" && sourceTeamId) {
    const teamName = knowledgeTeams.find((t) => t.id === sourceTeamId)?.name ?? "团队";
    return (
      <PageShell
        title="知识库"
        subtitle={`团队知识库 · ${teamName}（只读，成员显式发布）`}
        width="full"
        scroll={false}
        actions={
          <Select
            label="切换知识库"
            className="w-[168px]"
            value={`team:${sourceTeamId}`}
            onChange={selectSource}
            groups={sourceGroups}
          />
        }
      >
        <TeamKnowledgeView teamId={sourceTeamId} teamName={teamName} />
      </PageShell>
    );
  }

  /* ── 空库态：整页只留一个明确的开始动作与隐私说明 ── */
  if (showLibraryEmpty) {
    return (
      /* 统一壳：页头与其它 16 个页面同源（宽度、标题字号、内边距都由 PageShell 决定）。 */
      <PageShell
        title="知识库"
        width="readable"
        scroll={false}
        bodyClassName="items-center justify-center gap-3 px-6"
      >
        {/* 简约 · 大气：空库态左对齐，留白建立层次；文案原样保留（用例按「不会上传」查找）。 */}
        <div className="w-full max-w-[480px] py-10">
          <p className="text-ui-lg font-semibold leading-8 text-ink">
            云端知识库
          </p>
          <p className="ui-body mt-4 max-w-[440px] text-muted">
            加入团队后直接在云端查看共享知识。
            <span className="mt-1 block font-medium text-ink">需要本地笔记时，可以接入已有的 Obsidian 库。</span>
          </p>
          <div className="mt-6 flex items-center gap-2">
            <Button
              type="button"
              size="md" variant="primary"
              onClick={() => void store.pickVault()}
            >
              接入 Obsidian 库
            </Button>
            <Button
              type="button"
              size="md" variant="ghost"
              onClick={() => void store.loadVaults()}
            >
              读取已接入的库
            </Button>
          </div>
          {store.ephemeral ? (
            <p className="ui-caption mt-3 max-w-[440px] text-muted">
              当前是浏览器临时模式：没有桌面文件桥，打开的库只存在内存里，刷新即丢。
            </p>
          ) : null}
          {store.error ? (
            <p role="alert" className="ui-alert ui-alert-danger mt-3">
              {store.error}
            </p>
          ) : null}
        </div>
      </PageShell>
    );
  }

  /**
   * REQ-019：同一份反链内容在两种布局里复用——宽屏是常驻右栏，窄屏是按需抽屉。
   * 没有打开文件时返回 null：右栏的空占位文案（「反链 · 出链 · …」）整块撤掉，
   * 把 264px 让给中栏编辑器。
   */
  const backlinkPane = activeRel ? (
    <BacklinkPane
      rel={activeRel}
      backlinks={store.backlinksOf(activeRel)}
      outlinks={store.outlinksOf(activeRel)}
      unresolved={store.unresolvedOf(activeRel)}
      headings={activePage?.headings ?? []}
      frontmatter={activePage?.frontmatter ?? {}}
      onOpen={requestOpen}
      onCreatePage={createPage}
      onJumpToLine={(line) => jumpToLine(line + (store.lineOffsetOf?.(activeRel) ?? 0))}
    />
  ) : null;

  return (
    <PageShell
      title="知识库"
      subtitle="云端知识库；本地可接入 Obsidian 库。"
      /* 三栏工作台（目录 / 编辑器 / 反链）保留通栏：960 会把编辑区压成一条缝，
         而空库态仍用 readable（一句话居中时太宽反而难读）。 */
      width="full"
      scroll={false}
      actions={
        <>
          {/* REQ-019 页头预算：1024px 下必须一行。保留「库切换 + 新建笔记 +
              搜索/图谱/侧栏开关 + 更多」，其余低频动作（日记、标准检查、设置、
              换库、移除、发布）进「更多操作」菜单。原来这些动作并排 11 个控件，
              在 1024px 会被 PageShell 的 flex-wrap 挤到第二行。 */}
          <Select
            label="切换知识库"
            className="w-[168px]"
            value={sourceKind === "team" ? `team:${sourceTeamId}` : (store.activeVaultId ?? "")}
            onChange={selectSource}
            groups={sourceGroups}
          />
          <Button
            type="button"
            size="md" variant="primary"
            onClick={() => setNewNoteDir(activeRel ? parentOf(activeRel) : "")}
          >
            <PlusIcon width={14} height={14} />
            新建笔记
          </Button>
          {/* 常用图标：搜索 / 图谱 / 右侧面板。保持 32×32 命中区，不缩水。 */}
          <span className="flex shrink-0 items-center gap-0.5">
            <IconButton
              label={`快速切换笔记（${shortcutLabel("O")}）`}
              icon={<SearchIcon width={16} height={16} />}
              onClick={() => setQuickOpenOpen(true)}
            />
            <IconButton
              label="图谱"
              aria-pressed={graphOpen}
              className={graphOpen ? "bg-subtle-2 text-ink" : undefined}
              icon={<RouteIcon width={16} height={16} />}
              onClick={() => setGraphOpen((prev) => !prev)}
            />
            <IconButton
              label={rightOpen ? "折叠右侧面板" : "展开右侧面板"}
              icon={<ChevronIcon width={16} height={16} className={`transition-transform duration-fast ${rightOpen ? "rotate-180" : ""}`} />}
              onClick={() => setRightOpen((prev) => !prev)}
            />
          </span>
          <div ref={moreRef} className="relative shrink-0">
            <IconButton
              label="更多操作"
              icon={<MoreIcon width={16} height={16} />}
              aria-haspopup="menu"
              aria-expanded={moreOpen}
              onClick={() => setMoreOpen((open) => !open)}
            />
            {moreOpen ? (
              <div
                role="menu"
                aria-label="更多操作"
                className="ui-menu-pop ui-menu-pop--right absolute right-0 top-full z-40 mt-1 w-[196px] rounded-xl border border-line-soft bg-surface p-1 ui-overlay-shadow"
                onKeyDown={onMoreMenuKeyDown}
              >
                <button
                  type="button"
                  role="menuitem"
                  className="flex min-h-8 w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-ui-sm text-body transition-colors hover:bg-subtle-3 hover:text-ink focus-visible:bg-subtle-3 focus-visible:text-ink"
                  onClick={() => {
                    setMoreOpen(false);
                    void openToday();
                  }}
                >
                  <CalendarIcon width={14} height={14} className="shrink-0" />
                  打开今天的日记
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="flex min-h-8 w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-ui-sm text-body transition-colors hover:bg-subtle-3 hover:text-ink focus-visible:bg-subtle-3 focus-visible:text-ink"
                  onClick={() => {
                    setMoreOpen(false);
                    openStandardCheck();
                  }}
                >
                    <ListChecksIcon width={14} height={14} className="shrink-0" />
                  标准检查
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="flex min-h-8 w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-ui-sm text-body transition-colors hover:bg-subtle-3 hover:text-ink focus-visible:bg-subtle-3 focus-visible:text-ink"
                  onClick={() => {
                    setMoreOpen(false);
                    void store.pickVault();
                  }}
                >
                    <FolderIcon width={14} height={14} className="shrink-0" />
                  接入 Obsidian 库
                </button>
                {sourceKind === "personal" && activeRel && knowledgeTeams.length > 0 ? (
                  <button
                    type="button"
                    role="menuitem"
                    aria-label="发布当前笔记到团队"
                    className="flex min-h-8 w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-ui-sm text-body transition-colors hover:bg-subtle-3 hover:text-ink focus-visible:bg-subtle-3 focus-visible:text-ink"
                    onClick={() => {
                      setMoreOpen(false);
                      openPublish();
                    }}
                  >
                    <TeamIcon width={14} height={14} className="shrink-0" />
                    发布到团队
                  </button>
                ) : null}
                {activeMeta ? (
                  <button
                    type="button"
                    role="menuitem"
                    className="flex min-h-8 w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-ui-sm text-danger transition-colors hover:bg-danger-soft hover:text-danger focus-visible:bg-danger-soft"
                    aria-label={`移除知识库 ${activeMeta.name}（不删除文件）`}
                    onClick={() => {
                      setMoreOpen(false);
                      setRemoveConfirm(true);
                    }}
                  >
                    <TrashIcon width={14} height={14} className="shrink-0" />
                    移除知识库
                  </button>
                ) : null}
              </div>
            ) : null}
          </div>

          {store.indexStatus === "indexing" ? (
            <span className="ui-chip ui-chip--plain" aria-live="polite">
              <span className="ui-spin" aria-hidden="true" />
              索引中 {Math.round(store.indexProgress * 100)}%
            </span>
          ) : store.indexStatus === "ready" ? (
            <span className="ui-chip ui-chip--ok">{store.index ? store.index.pages.size : 0} 篇笔记</span>
          ) : null}
        </>
      }
    >

      {/* 顶部提示条（临时模式/库根回落/索引失败/操作反馈）：固定在内容区顶端，页头之下 */}
      <div className="flex shrink-0 flex-col gap-1.5 px-3 pt-2 empty:hidden">
        {store.ephemeral ? (
          <p className="ui-alert ui-alert-muted" role="status">
            浏览器临时模式：没有桌面文件桥，笔记只存在当前页面，刷新即丢；要保存请用桌面版打开本地库。
          </p>
        ) : null}

        {/* 默认库根说明：安装目录不可写回落/两处都不可写时由主进程给出中文原因，原样展示不静默 */}
        {activeMeta?.rootNote ? (
          <p className="ui-alert ui-alert-muted" role="status">
            {activeMeta.rootNote}
          </p>
        ) : null}

        {store.error ? (
          <div className="flex items-center gap-2">
            <p role="alert" className="ui-alert ui-alert-danger min-w-0 flex-1">
              {store.error}
            </p>
            {/* 索引失败是「失败」不是「空库」：给原地重试，别让用户只能刷新整个页面。 */}
            {store.indexStatus === "error" ? (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                onClick={() => void store.buildIndexNow()}
              >
                重试
              </Button>
            ) : null}
          </div>
        ) : null}
        {notice ? (
          <p className="ui-alert ui-alert-muted" role="status">
            {notice}
          </p>
        ) : null}
      </div>

      <div className="relative flex min-h-0 flex-1">
        {/* ── 左栏 ── */}
        <aside
          data-testid="knowledge-left"
          className="flex w-[248px] shrink-0 flex-col border-r border-line-soft bg-panel"
        >
          {/* 三栏各自的可见标签已经是页签/页头，再叠一个视觉标题只会重复；
              用 sr-only 的 h2 把「这两栏是什么」交给读屏与大纲（审计门禁只认 h1/h2/h3）。 */}
          <h2 className="sr-only">文件列表</h2>
          {/* UPG-KNOW-SELECT-004：三个并列按钮各挂 .ui-hit，命中区在 2px 间距下互相吃掉；
              改成标准分段控件 + 真正的 tablist 语义（aria-selected / →← roving）。 */}
          <div
            role="tablist"
            aria-label="侧栏视图"
            className="ui-segment-group flex shrink-0 rounded-none border-b border-line-soft px-1.5 py-1"
            onKeyDown={(event) => {
              if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
              const tabs: LeftTab[] = ["files", "search", "tags"];
              const index = tabs.indexOf(leftTab);
              const next =
                event.key === "ArrowRight"
                  ? (index + 1) % tabs.length
                  : (index - 1 + tabs.length) % tabs.length;
              event.preventDefault();
              setLeftTab(tabs[next]!);
              event.currentTarget
                .querySelectorAll<HTMLElement>('[role="tab"]')
                [next]?.focus();
            }}
          >
            {(["files", "search", "tags"] as LeftTab[]).map((tab) => (
              <button
                key={tab}
                type="button"
                role="tab"
                aria-selected={leftTab === tab}
                tabIndex={leftTab === tab ? 0 : -1}
                onClick={() => setLeftTab(tab)}
                className="ui-segment flex-1 justify-center"
              >
                {tab === "files" ? "文件" : tab === "search" ? "搜索" : "标签"}
              </button>
            ))}
          </div>

          <div className="min-h-0 flex-1 overflow-hidden">
            {leftTab === "files" ? (
              tagFilteredRels ? (
                <div className="flex h-full flex-col">
                  <p className="ui-body-sm flex items-center justify-between px-2 py-1">
                    <span>标签 #{activeTag}</span>
                    <button
                      type="button"
                      className="ui-link"
                      onClick={() => setActiveTag(null)}
                    >
                      清除
                    </button>
                  </p>
                  <div className="min-h-0 flex-1 overflow-y-auto px-1.5 pb-2">
                    {tagFilteredRels.length === 0 ? (
                      <p className="px-2 py-3 text-ui-md text-muted">这个标签下还没有笔记。</p>
                    ) : (
                      tagFilteredRels.map((rel) => (
                        <button
                          key={rel}
                          type="button"
                          aria-current={rel === activeRel ? "page" : undefined}
                          onClick={() => requestOpen(rel)}
                          className={`relative block min-h-8 w-full truncate rounded-md px-2 py-1 text-left text-ui-md transition-colors ${
                            rel === activeRel
                              ? "bg-subtle-2 font-medium text-ink before:absolute before:left-0 before:top-1.5 before:bottom-1.5 before:w-0.5 before:rounded-full before:bg-heming-accent"
                              : "text-body hover:bg-subtle-3 hover:text-ink"
                          }`}
                        >
                          {rel}
                        </button>
                      ))
                    )}
                  </div>
                </div>
              ) : (
                <FileTree
                  tree={store.tree}
                  activeRel={activeRel}
                  dirty={store.dirty}
                  onOpen={requestOpen}
                  onCreateFile={createFile}
                  onCreateFolder={(dirRel, folderName) => void createFolder(dirRel, folderName)}
                  onRename={(from, to) => renameFile(from, to)}
                  onDelete={(rel) => void store.deleteFile(rel)}
                  onReveal={revealInOs}
                  onExpandDir={(rel) => {
                    // 目录按需加载：W2 的 loadTreeDir 只拉这一层；老 store 退回整树刷新。
                    // 桥的 tree() 单次最多返回 20000 节点，大树必须靠按需补拉。
                    if (typeof store.loadTreeDir === "function") {
                      void store.loadTreeDir(rel);
                      return;
                    }
                    void store.refreshTree();
                  }}
                />
              )
            ) : leftTab === "search" ? (
              <SearchPanel
                query={searchQuery}
                onQueryChange={setSearchQuery}
                hits={hits}
                searched={Boolean(searchQuery.trim())}
                disabled={!store.index}
                onOpenHit={(hit) => {
                  requestOpen(hit.rel);
                  jumpToLine(hit.line);
                }}
                onClear={() => setSearchQuery("")}
              />
            ) : (
              <TagPanel
                tags={store.index?.tags ?? new Map<string, string[]>()}
                activeTag={activeTag}
                onSelectTag={(tag) => {
                  setActiveTag(tag);
                  setLeftTab("files");
                }}
              />
            )}
          </div>
        </aside>

        {/* ── 中栏 ── */}
        <main data-testid="knowledge-center" className="flex min-w-0 flex-1 flex-col">
          <h2 className="sr-only">编辑器</h2>
          {/* 标签页 */}
          <div
            role="tablist"
            aria-label="打开的文件"
            className="flex shrink-0 items-center gap-0.5 overflow-x-auto border-b border-line-soft px-1.5 py-1"
          >
            {openFiles.length === 0 ? (
              <span className="ui-caption px-1">还没有打开的文件</span>
            ) : (
              openFiles.map((rel) => {
                const active = rel === activeRel;
                return (
                  <span
                    key={rel}
                    className={`flex shrink-0 items-center rounded-sm ${
                      active ? "bg-subtle-3" : "hover:bg-subtle-2"
                    }`}
                  >
                    <button
                      type="button"
                      role="tab"
                      aria-selected={active}
                      onClick={() => requestOpen(rel)}
                      title={rel}
                      className={`max-w-[180px] truncate px-2 py-1 text-ui-sm ${
                        active ? "font-medium text-ink" : "text-muted"
                      }`}
                    >
                      {store.dirty.has(rel) ? (
                        <span
                          role="img"
                          aria-label="未保存"
                          className="mr-1 inline-block h-1.5 w-1.5 shrink-0 rounded-full bg-warn align-middle"
                        />
                      ) : null}
                      {baseName(rel)}
                    </button>
                    <button
                      type="button"
                      aria-label={`关闭标签 ${baseName(rel)}`}
                      onClick={() => requestClose(rel)}
                      className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-muted transition-colors hover:bg-subtle-4 hover:text-ink"
                    >
                      <XIcon width={14} height={14} aria-hidden="true" />
                    </button>
                  </span>
                );
              })
            )}
          </div>

          {graphOpen ? (
            <div className="min-h-0 flex-1">
              <GraphPane index={store.index} activeRel={activeRel} onOpen={requestOpen} />
            </div>
          ) : activeRel ? (
            <>
              {/* 面包屑 + 三态切换（raw/ 只读时换成只读徽标与原因）。
                  UPG-KNOW-SELECT-003：三态原来各是一个 Button、选中态实心强调色填充，
                  一排里出现多个「主按钮」；改为单个分段控件，克制强调色用量。 */}
              <div className="flex shrink-0 items-center gap-2 border-b border-line-soft px-3 py-1.5">
                <span className="min-w-0 flex-1 truncate text-ui-xs text-muted" title={activeRel}>
                  {parentOf(activeRel) ? `${parentOf(activeRel)} / ` : ""}
                  <span className="text-ink">{baseName(activeRel)}</span>
                </span>
                {rawReadOnly ? (
                  <span className="ui-caption flex items-center gap-1 text-muted">
                    <span className="ui-chip ui-chip--note">只读来源</span>
                    raw/ 是事实基准，编辑与保存已关闭
                  </span>
                ) : (
                  <span
                    role="group"
                    aria-label="编辑模式"
                    className="ui-segment-group shrink-0"
                  >
                    {(
                      [
                        ["source", "源码"],
                        ["split", "分栏"],
                        ["read", "阅读"],
                      ] as const
                    ).map(([mode, label]) => (
                      <button
                        key={mode}
                        type="button"
                        aria-pressed={store.mode === mode}
                        onClick={() => store.setMode(mode)}
                        className="ui-segment"
                      >
                        {label}
                      </button>
                    ))}
                  </span>
                )}
              </div>

              {/* index.md / log.md 由智能体维护：人可以改，但给出提醒，避免和它的索引口径打架 */}
              {activeRel === "index.md" || activeRel === "log.md" ? (
                <p className="ui-caption mx-3 mt-1.5 text-muted">
                  {activeRel === "index.md" ? "index.md" : "log.md"} 由智能体维护
                  （{activeRel === "index.md" ? "按类别补条目 + 一句话摘要" : "只追加、不改历史"}）；
                  手动改也可以，但请保持同样的写法。
                </p>
              ) : null}

              <div className="min-h-0 flex-1">
                {rawReadOnly ? (
                  // raw/：不挂载编辑器（连脏标记都不该产生），只用预览渲染原文
                  <div className="flex h-full min-h-0 flex-col">
                    <p className="ui-alert ui-alert-muted mx-3 mt-2" role="status">
                      raw/ 放的是原始来源（文章、论文、访谈记录）。标准要求它只读，保证每条结论都能追溯回原文；
                      需要记笔记请放到 wiki/ 下。
                    </p>
                    <div className="min-h-0 flex-1 overflow-y-auto p-4" data-testid="vault-preview-pane">
                      <PreviewPane
                        rel={activeRel}
                        text={activeDoc?.text ?? activePage?.body ?? ""}
                        index={store.index}
                        onOpenLink={requestOpen}
                        onCreatePage={createPage}
                        resolveImage={resolveImage}
                        resolveDoc={resolveDoc}
                        loadDoc={async (rel) => {
                          const text = await readTextOf(rel);
                          return text === null ? null : { rel, text };
                        }}
                      />
                    </div>
                  </div>
                ) : activeRel.toLowerCase().endsWith(".canvas") ? (
                  // Canvas 接入：`.canvas` 用画布组件替换编辑器；onChange 只写缓存，
                  // 落盘仍走 Ctrl+S / store.saveFile（与 markdown 同一套脏标记与保存链路）。
                  <CanvasPane
                    text={activeDoc?.text ?? ""}
                    onChange={(next) => store.editFile(activeRel, next)}
                    readOnly={store.mode === "read"}
                    onOpenLink={requestOpen}
                    resolveAsset={resolveImage}
                  />
                ) : (
                  <EditorPane
                    rel={activeRel}
                    text={activeDoc?.text ?? activePage?.body ?? ""}
                    mode={effectiveMode}
                    dirty={activeDirty}
                    loader={editorLoader}
                    onChange={(text) => store.editFile(activeRel, text)}
                    onSave={() => void store.saveFile(activeRel)}
                    revealLine={revealLine}
                    renderPreview={() => (
                      <PreviewPane
                        rel={activeRel}
                        text={activeDoc?.text ?? activePage?.body ?? ""}
                        index={store.index}
                        onOpenLink={requestOpen}
                        onCreatePage={createPage}
                        resolveImage={resolveImage}
                        resolveDoc={resolveDoc}
                        loadDoc={async (rel) => {
                          // 异步嵌入：缓存里没有时按需读一次（限深 1 由 PreviewPane 控制）
                          const text = await readTextOf(rel);
                          return text === null ? null : { rel, text };
                        }}
                      />
                    )}
                  />
                )}
              </div>
            </>
          ) : (
            <EmptyState
              className="min-h-0 flex-1"
              icon={<FileIcon width={20} height={20} />}
              title="还没有打开笔记"
              desc={
                <>
                  写 <code className="rounded-sm bg-subtle-3 px-1">[[页面名]]</code> 建立双链，
                  写 <code className="rounded-sm bg-subtle-3 px-1">#标签</code> 归类；
                  <Kbd className="ml-1">{MOD_KEY}</Kbd><Kbd>O</Kbd> 可以快速切换笔记。
                </>
              }
              actions={
                <>
                  <Button
                    type="button"
                    size="sm" variant="primary"
                    onClick={() => setNewNoteDir("")}
                  >
                    新建笔记
                  </Button>
                  <Button
                    type="button"
                    size="sm" variant="ghost"
                    onClick={() => void openToday()}
                  >
                    打开今天的日记
                  </Button>
                </>
              }
            />
          )}
        </main>

        {/* ── 右栏 / 窄屏反链抽屉 ──
            宽屏（>=1280px）：保留原来的常驻 264px 右栏；无文件时不再渲染空占位。
            窄屏（<1280px）：右栏整体收进浮层，只有打开文件时才出现触发按钮，
            中栏因此多得 264px——1024px 下编辑区不再被挤成 244px。 */}
        {rightOpen && backlinkPane ? (
          /* UPG-KNOW-BUTTON-006：原来是手写 32×32 按钮 + Tailwind shadow-sm，
             与全站 IconButton + --shadow-raised 的浮层控件不是一套。 */
          <IconButton
            label="打开反链面板"
            className="absolute right-2 top-2 z-20 rounded-lg border border-line-soft bg-surface shadow-[var(--shadow-raised)] min-[1280px]:hidden"
            icon={<BookIcon width={16} height={16} />}
            onClick={() => setBacklinkDrawerOpen(true)}
          />
        ) : null}

        {rightOpen ? (
          <aside
            data-testid="knowledge-right"
            className="hidden w-[264px] shrink-0 flex-col border-l border-line-soft bg-panel min-[1280px]:flex"
          >
            <h2 className="sr-only">笔记预览与反链</h2>
            {backlinkPane}
          </aside>
        ) : null}

        {backlinkDrawerOpen && backlinkPane ? (
          <div className="absolute inset-0 z-30 min-[1280px]:hidden">
            <button
              type="button"
              aria-label="关闭反链面板"
              className="bg-scrim absolute inset-0 h-full w-full cursor-default"
              onClick={() => setBacklinkDrawerOpen(false)}
            />
            <aside
              data-testid="knowledge-backlink-drawer"
              aria-label="反链与大纲"
              className="absolute right-0 top-0 flex h-full w-[264px] max-w-[85%] flex-col border-l border-line-soft bg-panel ui-overlay-shadow"
            >
              <div className="flex shrink-0 items-center justify-between gap-2 border-b border-line-soft px-3 py-2">
                <h2 className="text-ui-sm font-medium text-ink">反链与大纲</h2>
                <IconButton
                  label="关闭反链面板"
                  icon={<XIcon width={16} height={16} />}
                  onClick={() => setBacklinkDrawerOpen(false)}
                />
              </div>
              <div className="min-h-0 flex-1 overflow-hidden">{backlinkPane}</div>
            </aside>
          </div>
        ) : null}
      </div>

      {/* 状态栏：脏文件计数 + 快捷键提示 + 当前库根（默认库就是安装目录/数据根下的 wiki） */}
      <footer className="flex shrink-0 items-center gap-3 border-t border-line-soft px-3 py-1 text-ui-sm text-muted">
        {/* d.141（F-05）：浏览器临时模式没有文件桥，笔记只在内存里——此时页脚再说
            「全部已保存」与上方「刷新即丢」横幅自相矛盾，用户会信前者而关页丢笔记。 */}
        <span>
          {store.ephemeral
            ? dirtyCount > 0
              ? `${dirtyCount} 个文件未保存（临时保存，刷新即丢）`
              : "临时保存（仅本页，刷新即丢）"
            : dirtyCount > 0
              ? `${dirtyCount} 个文件未保存`
              : "全部已保存"}
        </span>
        <span className="flex items-center gap-1">
          {/* UPG-KNOW-DESIGN-003：Ctrl+S / Ctrl+F 已由编辑器状态栏承担，
              这里只保留库级快捷键，避免两条横条上下叠着说同一句话。 */}
          <Kbd>{MOD_KEY}</Kbd><Kbd>O</Kbd> 快速切换
        </span>
        <span className="ml-auto flex min-w-0 items-center gap-2">
          <span className="truncate" title={activeMeta?.root ?? ""}>
            {activeMeta?.managed ? "默认库：" : ""}
            {activeMeta?.root ?? ""}
          </span>
          {activeMeta ? (
            <button
              type="button"
              className="ui-link shrink-0"
              aria-label="在资源管理器中打开知识库根目录"
              onClick={revealRoot}
            >
              打开目录
            </button>
          ) : null}
        </span>
      </footer>

      {pending ? (
        <ConfirmDialog
          title="有未保存的修改"
          onCancel={() => setPending(null)}
          footer={
            <>
              <Button type="button" size="md" variant="ghost" onClick={() => setPending(null)}>
                取消
              </Button>
              <Button
                type="button"
                size="md" variant="ghost"
                onClick={() => void resolvePending("discard")}
              >
                不保存
              </Button>
              <Button
                type="button"
                size="md" variant="primary"
                onClick={() => void resolvePending("save")}
              >
                保存并{pending.label === "关闭这个标签" ? "关闭" : "切换"}
              </Button>
            </>
          }
        >
          <p className="ui-body-sm">
            当前文件有未保存的修改，{pending.label}前要保存吗？
          </p>
          <p className="ui-caption mt-1">不保存会丢弃这次编辑的内容。</p>
        </ConfirmDialog>
      ) : null}

      {removeConfirm && activeMeta ? (
        <ConfirmDialog
          title={`移除知识库 ${activeMeta.name}？`}
          onCancel={() => setRemoveConfirm(false)}
          footer={
            <>
              <Button
                type="button"
                size="md" variant="ghost"
                onClick={() => setRemoveConfirm(false)}
              >
                取消
              </Button>
              <Button
                type="button"
                size="md" variant="danger"
                onClick={() => {
                  const id = activeMeta.id;
                  setRemoveConfirm(false);
                  void store.removeVault(id);
                }}
              >
                移除
              </Button>
            </>
          }
        >
          <p className="ui-body-sm">
            只从和鸣的库列表里移除，<span className="font-medium">不会删除磁盘上的任何文件</span>。
          </p>
          <p className="ui-caption mt-1">之后仍可以用「打开本地库」重新加回来。</p>
        </ConfirmDialog>
      ) : null}

      {/* 发布到团队：人显式确认，声明不自动同步；智能体无服务端身份，不能代发。 */}
      {publishOpen ? (
        <ConfirmDialog
          title="发布当前笔记到团队知识库"
          onCancel={() => setPublishOpen(false)}
          footer={
            <>
              <Button
                type="button"
                size="md" variant="ghost"
                onClick={() => setPublishOpen(false)}
              >
                取消
              </Button>
              <Button
                type="button"
                size="md" variant="primary"
                disabled={publishing || !publishTeamId}
                onClick={() => void confirmPublish()}
              >
                {publishing ? "发布中…" : "确认发布"}
              </Button>
            </>
          }
        >
          <p className="ui-body-sm">
            将当前笔记<span className="font-medium">复制一份</span>发布到所选团队，
            团队成员可见。
          </p>
          <div className="ui-body-sm mt-2">
            <span className="ui-field-label">目标团队</span>
            <Select
              label="选择发布到的团队"
              size="md"
              className="mt-1 w-full"
              value={publishTeamId}
              onChange={setPublishTeamId}
              options={knowledgeTeams.map((team) => ({ value: team.id, label: team.name }))}
            />
          </div>
          <p className="ui-caption mt-2 text-muted">
            只发布这一次快照，之后本地改动不会自动同步；智能体不能代替你发布。
          </p>
        </ConfirmDialog>
      ) : null}

      {/* 快速切换（Ctrl+O）：独立浮层，不占用页面布局 */}
      <QuickOpen
        open={quickOpenOpen}
        index={store.index}
        recent={store.openFiles}
        onClose={() => setQuickOpenOpen(false)}
        onOpen={requestOpen}
      />

      {/* 新建笔记（带模板）：由页头按钮或命令面板 vaultIntent=new 触发 */}
      {newNoteDir !== null ? (
        <NewNoteDialog
          dir={newNoteDir}
          templates={templates}
          onCancel={() => setNewNoteDir(null)}
          onCreate={(fileName, templateRel) => {
            const dir = newNoteDir;
            setNewNoteDir(null);
            if (dir === null) return;
            void createNoteAt(joinRel(dir, fileName), templateRel);
          }}
        />
      ) : null}

      {/* 卡帕西标准检查：只报告 + 补齐缺失结构，绝不改写已有内容 */}
      {standardOpen ? (
        <StandardCheckDialog
          rootPath={activeMeta?.root ?? ""}
          report={standardReport}
          checking={standardChecking}
          repairing={standardRepairing}
          message={standardMessage}
          failures={standardFailures}
          onCheck={() => void runStandardCheck()}
          onRepair={() => void runStandardRepair()}
          onClose={() => setStandardOpen(false)}
        />
      ) : null}

    </PageShell>
  );
}
