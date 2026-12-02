import { useCallback, useEffect, useRef, useState } from "react";
import { useAuthStore } from "../store/auth.js";
import { UserIcon } from "./icons.js";
import { TextField } from "./ui/Field.js";
import { KeyStorageCard } from "./KeyStorageCard.js";
import { ContextSettingsCard } from "./ContextSettingsCard.js";
import { BackgroundModelCard } from "./BackgroundModelCard.js";
import { NetworkPolicyCard } from "./NetworkPolicyCard.js";
import { PersonaCard } from "./PersonaCard.js";
import { HitlPolicyCard } from "./HitlPolicyCard.js";
import { StorageUsageCard } from "./StorageUsageCard.js";
import { MemorySettingsPanel } from "./settings/MemorySettingsPanel.js";
import { ThemeModeCard } from "./settings/ThemeModeCard.js";
import { IslandSettingsCard } from "./settings/IslandSettingsCard.js";
import { useUiStore } from "../store/ui.js";
import { useThemeStore, ACCENT_PRESETS } from "../store/theme.js";
import { normalizeHex, setThemeMode, watchThemeMode } from "../lib/theme.js";
import { ConfirmDialog } from "./ConfirmDialog.js";
import { logOpenState, parseInline, stripInline, toggleLog } from "../lib/changelogUi.js";
import {
  CURRENT_CHANGELOG_VERSION,
  LATEST_USER_UPDATES,
} from "../generated/changelogSummary.js";
import { AsyncBoundary, type AsyncStatus } from "./ui/AsyncBoundary.js";
import { UpdateCard } from "./UpdateCard.js";
import {
  matchSettingsCards,
  sectionLabelOf,
  settingsCardById,
  type SettingsCardMeta,
} from "../lib/settings/registry.js";
import { FOCUS_RING } from "../lib/a11y/focus.js";
import { PageShell } from "./layout/PageShell.js";
import { PAGE_TABLIST, pageTabClass } from "../lib/ui/tabStyles.js";
import { Button } from "../components/ui/Button.js";
import { Switch } from "./ui/Switch.js";
import { BOOT_SOUND_KEY } from "./BootWave.js";

/**
 * 头像文件上限：449_000 字节 → base64 data URL 约 598_700 字符，
 * 低于服务端 UpdateProfileBodySchema.avatar 上限（600_000 字符）；
 * 若取 450_000 字节，base64 后恰为 600_000 字符再加 data: 前缀必超边界，
 * 449_000 留出安全窗（评审遗留修正）。
 */
const MAX_AVATAR_BYTES = 449_000;

/** P2-3：收在「高级诊断」里的卡片；搜索命中时先展开再滚动，避免「搜到了却看不见」。 */
const ADVANCED_CARD_IDS = new Set([
  "local-safety",
  "context-budget",
  "background-model",
  "net-policy",
]);

/** 行内标记渲染：`**粗体**` 加粗、`` `代码` `` 等宽（无 markdown 依赖）。 */
function InlineText({ text }: { text: string }) {
  return (
    <>
      {parseInline(text).map((seg, i) =>
        seg.kind === "bold" ? (
          <strong key={i} className="font-semibold text-ink">
            {seg.text}
          </strong>
        ) : seg.kind === "code" ? (
          /*
           * 行内代码**不再单独降一档字号**：原来写 `text-ui-xs`（11px）时，
           * 像 `~/Heming/logs/csp-report.log` 这种长路径就变成「11px 正文」，
           * 被 `pnpm design:audit` 的 body11 门槛判为「正文冒充元信息」。
           * 等宽 + 浅底已经足够区分，字号跟随正文（12px）。
           */
          <code key={i} className="rounded-sm bg-subtle-2 px-1 font-mono">
            {seg.text}
          </code>
        ) : (
          <span key={i}>{seg.text}</span>
        ),
      )}
    </>
  );
}

/**
 * 应用版本：桌面端由 preload 注入 5 段版本（d.特性.破坏性.修订.构建）。
 *
 * 拿不到注入值时回落到构建期注入的 `__APP_VERSION__`（同一份 hemingVersion）：
 * 云端网页与桌面端共用这份前端产物，浏览器里显示真实版本号比显示「桌面版」有用——
 * 用户能据此判断「看到的是哪一版」，也便于报障时对照。
 */
export function appVersionLabel(): string {
  const v = typeof window !== "undefined" ? window.__heming_version : undefined;
  if (v && v.trim()) return v.trim();
  return typeof __APP_VERSION__ === "string" && __APP_VERSION__.trim() ? __APP_VERSION__.trim() : "—";
}

/** 设置区分组标签（用户要求：改为上侧横向标签页，点击切换）。 */
const SETTINGS_TABS = [
  { id: "profile", label: "个人资料" },
  { id: "model", label: "高级" },
  { id: "appearance", label: "外观" },
  { id: "about", label: "关于" },
] as const;

type SettingsTabId = (typeof SETTINGS_TABS)[number]["id"];

/** 搜索命中后的高亮时长（规格 §2.E：2 秒淡出；用既有 ink 描边，不新增配色）。 */
export const SETTINGS_HIGHLIGHT_MS = 2_000;

/** 卡片锚点的通用样式：高亮时给一圈 ink 描边，2 秒后自动消失。 */
function anchorClass(highlighted: boolean): string {
  return `rounded-xl transition-shadow ${
    highlighted ? "outline outline-2 outline-offset-2 outline-ink" : ""
  }`;
}

/** 只认已知分组：外部投递来的字符串可能是旧版本残留或拼错，不能直接喂给 setTab。 */
function isSettingsTabId(value: unknown): value is SettingsTabId {
  return typeof value === "string" && SETTINGS_TABS.some((t) => t.id === value);
}

/**
 * REQ-023：全局随手问（Quick Ask）的快捷键设置。
 *
 * 桥由桌面 preload 暴露（`__heming_quickAsk.getShortcut/setShortcut`），
 * 冲突检测与回退都在主进程做，这里只负责读写与展示：没有桥（浏览器预览/单测）
 * 时显示默认值并禁用保存，绝不假装配置已生效。
 */
const QUICK_ASK_DEFAULT_SHORTCUT = "Alt+Space";

interface QuickAskShortcutBridge {
  getShortcut?: () => Promise<string>;
  setShortcut?: (shortcut: string) => Promise<{ ok: boolean; shortcut: string }>;
}

function quickAskBridge(): QuickAskShortcutBridge | null {
  if (typeof window === "undefined") return null;
  return (window as Window & { __heming_quickAsk?: QuickAskShortcutBridge }).__heming_quickAsk ?? null;
}

function QuickAskShortcutCard() {
  const [shortcut, setShortcut] = useState(QUICK_ASK_DEFAULT_SHORTCUT);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    let alive = true;
    const bridge = quickAskBridge();
    void bridge?.getShortcut?.().then((value) => {
      if (alive && typeof value === "string" && value.trim()) setShortcut(value);
    });
    return () => {
      alive = false;
    };
  }, []);

  const available = Boolean(quickAskBridge()?.setShortcut);

  const commit = () => {
    const value = shortcut.trim();
    if (!value || value.length > 64 || !/^[\w\s+]+$/.test(value)) {
      setError("快捷键格式不正确（例如 Alt+Space）");
      return;
    }
    setError("");
    void quickAskBridge()?.setShortcut?.(value).then((result) => {
      if (result?.shortcut) setShortcut(result.shortcut);
      if (result && !result.ok) setError("该快捷键被占用，已由系统回退，请换一个");
      else setSaved(true);
    });
  };

  return (
    <section aria-label="全局随手问快捷键" className="ui-card max-w-full p-4">
      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
        <span className="ui-section-title">全局随手问快捷键</span>
      </div>
      <p className="mt-1 ui-caption">
        设置全局唤起随手问窗口的快捷键（默认 Alt+Space）；若与其他程序冲突，系统会自动回退。
      </p>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <input
          aria-label="随手问快捷键"
          value={shortcut}
          disabled={!available}
          onChange={(e) => {
            setShortcut(e.target.value);
            setSaved(false);
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter") commit();
          }}
          className={`rounded-md border border-line bg-surface px-2 py-1 text-ui-sm ${FOCUS_RING}`}
        />
        <Button size="sm" onClick={commit} disabled={!available}>
          保存快捷键
        </Button>
        {saved ? <span className="ui-caption text-muted">已保存</span> : null}
        {!available ? <span className="ui-caption text-muted">仅在桌面版可修改</span> : null}
      </div>
      {error ? (
        <p role="alert" className="mt-2 rounded-md bg-danger-soft px-2 py-1 text-ui-sm text-danger">
          {error}
        </p>
      ) : null}
    </section>
  );
}

/** 设置区 · 个人资料：头像（data URL）与昵称，保存走 PUT /api/me。 */
export function SettingsPage() {
  const settingsTab = useUiStore((s) => s.settingsTab);
  const consumeSettingsTab = useUiStore((s) => s.consumeSettingsTab);
  /** 命令面板投递的一次性意图（d.108：target=settings → 定位某张卡）。 */
  const paletteIntent = useUiStore((s) => s.paletteIntent);
  const consumePaletteIntent = useUiStore((s) => s.consumePaletteIntent);
  const [tab, setTab] = useState<SettingsTabId>(
    isSettingsTabId(settingsTab) ? settingsTab : "profile",
  );
  /** 卡片内搜索（UX-E）：空查询 = 普通分区视图；有内容 = 跨分区结果面板。 */
  const [query, setQuery] = useState("");
  /** 命中后要滚动/高亮的卡片 id（滚动完立刻消费，避免下次进设置页又被拽走）。 */
  const [focusTarget, setFocusTarget] = useState<string | null>(null);
  /** P2-3：高级诊断默认收起；搜索命中其中的卡时自动展开，保证「搜得到也看得见」。 */
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [highlightId, setHighlightId] = useState<string | null>(null);
  const highlightTimer = useRef<number | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);
  // 只保留仍存在分组页签的卡片：设置区的「导航」页签已随导航轨一起删掉，
  // 注册表里指向旧分组的死卡（导航顺序/知识库与记忆）不该再出现在结果里。
  const results = matchSettingsCards(query).filter((card) => isSettingsTabId(card.section));

  // 外部请求直达某个分组（桌宠未配置模型时点「去设置」）：消费后立刻清空，
  // 否则下次手动进设置页会被这个残留值拽回同一个分组。
  useEffect(() => {
    if (!settingsTab) return;
    if (isSettingsTabId(settingsTab)) setTab(settingsTab);
    consumeSettingsTab();
  }, [settingsTab, consumeSettingsTab]);

  // 点搜索结果：切分组 → 等那一帧渲染完 → 滚动到卡片 + 高亮 2 秒。
  useEffect(() => {
    if (!focusTarget) return;
    if (ADVANCED_CARD_IDS.has(focusTarget)) setAdvancedOpen(true);
    let cancelled = false;
    const raf = window.requestAnimationFrame(() => {
      if (cancelled) return;
      const el = document.querySelector<HTMLElement>(`[data-settings-id="${focusTarget}"]`);
      // jsdom 没有 scrollIntoView：可选调用，测试里由用例自己打桩断言
      el?.scrollIntoView?.({ block: "center", behavior: "smooth" });
      setHighlightId(focusTarget);
      if (highlightTimer.current !== null) window.clearTimeout(highlightTimer.current);
      highlightTimer.current = window.setTimeout(() => {
        highlightTimer.current = null;
        setHighlightId(null);
      }, SETTINGS_HIGHLIGHT_MS);
      setFocusTarget(null); // 消费掉，防重放
    });
    return () => {
      cancelled = true;
      window.cancelAnimationFrame(raf);
    };
  }, [focusTarget]);

  // Esc：关掉结果面板并清空输入（只在搜索态监听，普通视图不抢 Esc）
  useEffect(() => {
    if (!query.trim()) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      setQuery("");
      searchRef.current?.focus();
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, [query]);

  useEffect(
    () => () => {
      if (highlightTimer.current !== null) window.clearTimeout(highlightTimer.current);
    },
    [],
  );

  /** 跳到某张卡片：清空查询、切分组、把滚动/高亮交给上面的 effect。 */
  const jumpToCard = useCallback((card: SettingsCardMeta) => {
    // 分组页签是白名单：注册表里指向已删除分组的卡片（见上）直接忽略，不切到不存在的页签。
    if (!isSettingsTabId(card.section)) return;
    setQuery("");
    setTab(card.section);
    setFocusTarget(card.id);
  }, []);

  // d.108：命令面板 target=settings → 直达某张卡。消费即清；设置页已挂载时靠 store
  // 订阅重渲染触发，未挂载时挂载后第一帧消费，两种情况落到同一段滚动+高亮逻辑。
  useEffect(() => {
    if (paletteIntent?.kind !== "focus-settings") return;
    const cardId = paletteIntent.data?.card;
    const card = cardId ? settingsCardById(cardId) : undefined;
    if (card) jumpToCard(card);
    consumePaletteIntent();
  }, [paletteIntent, consumePaletteIntent, jumpToCard]);

  // 导航轨的二级视图入口（2026-11-14 审计 §4-F1）：`{ kind: "focus-tab", data: { page: "settings", tab } }`。
  // 与上面的 focus-settings 分开：focus-settings 是「定位并高亮某张卡」，这条只切分组页签。
  useEffect(() => {
    if (paletteIntent?.kind !== "focus-tab") return;
    const { page: targetPage, tab: want } = paletteIntent.data ?? {};
    if (targetPage !== "settings" || !want) return;
    if (isSettingsTabId(want)) setTab(want);
    consumePaletteIntent();
  }, [paletteIntent, consumePaletteIntent]);

  const searching = query.trim().length > 0;

  return (
    <PageShell
      scroll={false}
      title="设置"
      subtitle="即时生效，仅本机，不用重启。"
      headerExtra={
        <div className="px-6 pb-3 pt-3 max-[1199px]:px-4">
          {/* d.72 曾把这一列改成居中以填满宽屏；d.138 改回左对齐：
              宽度上限 760 保留（表单行宽不宜过长），但不再 mx-auto——
              居中的结果是与首页/记忆/插件页的左边缘对不上，同一站点两种对齐网格。
              REQ-026：分组索引移到内容区左侧（≥1200px），页头只留全区分组检索。 */}
          <div className="w-full max-w-[760px]">
            {/* 卡片内搜索：跨 5 个分区按「标题 + 关键词 + 分区名」匹配 */}
            <div className="flex flex-wrap items-center gap-2">
              <input
                ref={searchRef}
                type="search"
                aria-label="搜索设置项"
                placeholder="搜索设置项…"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={(e) => {
                  // d.77（R10）：搜完直接回车打开第一项，不用再把鼠标挪到列表上。
                  if (e.key === "Enter" && results.length > 0) {
                    e.preventDefault();
                    jumpToCard(results[0]);
                  }
                }}
                className={`w-full max-w-[420px] ui-input ${FOCUS_RING}`}
              />
              {searching && (
                <span className="ui-caption">
                  {`${results.length} 项匹配`}
                </span>
              )}
            </div>
          </div>
        </div>
      }
    >
      {/* 内容区：REQ-026 ≥1200px 变「左分类索引 + 右表单」；窄屏退回索引在上、表单在下。
          索引与表单共用一份 DOM，不用两套 role=tablist（读屏和测试都只看到一个）。 */}
      <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5 max-[1199px]:px-4">
        <div className="grid w-full grid-cols-1 gap-4 min-[1200px]:grid-cols-[180px_minmax(0,760px)] min-[1200px]:gap-8">
          <div
            className={`${PAGE_TABLIST} min-[1200px]:sticky min-[1200px]:top-0 min-[1200px]:h-fit min-[1200px]:flex-col min-[1200px]:items-stretch min-[1200px]:gap-0`}
            role="tablist"
            aria-label="设置分组"
          >
            {SETTINGS_TABS.map((t) => {
              const active = t.id === tab;
              return (
                <button
                  key={t.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => {
                    setTab(t.id);
                    // 手动切分组 = 结束这次搜索（回到普通分区视图）
                    setQuery("");
                  }}
                  className={`${pageTabClass(active)} min-[1200px]:mb-0 min-[1200px]:w-full min-[1200px]:border-b-0 min-[1200px]:border-l-2 min-[1200px]:px-3 min-[1200px]:text-left ${
                    active
                      ? "min-[1200px]:border-l-ink"
                      : "min-[1200px]:border-l-transparent"
                  }`}
                >
                  {t.label}
                </button>
              );
            })}
          </div>
          {/* 右栏：表单宽度上限仍是 760，保证表单行不过长；min-w-0 防网格列被内容撑破。 */}
          <div className="w-full min-w-0 max-w-[760px]">
          {searching ? (
            <section aria-label="设置搜索结果">
              {results.length === 0 ? (
                <p className="ui-body-sm text-muted">
                  没有匹配的设置项。
                </p>
              ) : (
                <>
                  <ul className="flex flex-col">
                    {results.map((card) => (
                      <li key={card.id}>
                        {/* 审计 F7：搜索结果原来手写一套圆角卡片行（每行一个边框，像五张小卡），
                            与全站列表行不一致。改用 .ui-list-row：48px 行高、行内分隔、hover 走令牌。 */}
                        <button
                          type="button"
                          onClick={() => jumpToCard(card)}
                          className={`ui-list-row w-full text-left ui-body-sm ${FOCUS_RING}`}
                        >
                          <span className="min-w-0 flex-1 truncate">
                            {settingsCardById(card.id)?.title ?? card.title}
                          </span>
                          <span className="shrink-0 ui-caption">
                            · {sectionLabelOf(card.section)}
                          </span>
                        </button>
                      </li>
                    ))}
                  </ul>
                </>
              )}
            </section>
          ) : (
          <>
            {tab === "profile" && (
              <div data-settings-id="profile" className={anchorClass(highlightId === "profile")}>
                <ProfileSection />
              </div>
            )}
            {tab === "model" && (
              <>
                {/* P2-3 核心面③：15 张设置卡收成 4 项常用 + 1 组高级诊断。
                    原来「人设 / 记忆 / 密钥 / 存储 / 工具确认 / 文件边界」混成六段，
                    用户读完仍不知道该改哪个。现在第一屏只有「和鸣记住的偏好」与
                    「工具确认」两件事——前者管它记不记得你，后者管它能不能动手。 */}
                <h2 className="ui-block-title">常用</h2>
                <div
                  data-settings-id="preferences"
                  className={anchorClass(highlightId === "preferences")}
                >
                  <h3 className="ui-card-title">和鸣记住的偏好</h3>
                  <p className="ui-caption mt-1">
                    你写下的偏好和它记住的经历都在这里，不需要再切三个学术分类。
                  </p>
                  <div className="mt-3">
                    <PersonaCard />
                  </div>
                  {/* REQ-017：记忆管理并入这张卡，不新增顶层导航。 */}
                  <div className="mt-4">
                    <MemorySettingsPanel />
                  </div>
                </div>
                <div className="mt-4">
                  <div
                    data-settings-id="hitl-policy"
                    className={anchorClass(highlightId === "hitl-policy")}
                  >
                    <HitlPolicyCard />
                  </div>
                </div>

                {/* 下面这些是排障时才用的旋钮：默认收起，搜索命中时会自动展开。 */}
                <details
                  open={advancedOpen || undefined}
                  onToggle={(event) => setAdvancedOpen(event.currentTarget.open)}
                  className="ui-card mt-5"
                >
                  <summary className="cursor-pointer ui-card-title">高级诊断</summary>
                  <p className="ui-caption mt-1">
                    密钥存储、上下文预算、可写目录、网络策略与存储水位。改完记得回到常用项。
                  </p>

                  <div className="mt-4">
                    <h3 className="ui-block-title">本机空间与安全</h3>
                    {/* P2-3：明文降级告警与一键清理都在下面两张卡里，合并为一个可达目标，
                        不丢任何回滚网与未保存保护。 */}
                    <div
                      data-settings-id="local-safety"
                      className={`${anchorClass(highlightId === "local-safety")} mt-2`}
                    >
                      <KeyStorageCard />
                      <div className="mt-4">
                        <StorageUsageCard />
                      </div>
                    </div>
                  </div>

                  <div className="mt-4">
                    <h3 className="ui-block-title">模型与上下文</h3>
                    <div
                      data-settings-id="context-budget"
                      className={anchorClass(highlightId === "context-budget")}
                    >
                      <ContextSettingsCard />
                    </div>
                    <div
                      data-settings-id="background-model"
                      className={anchorClass(highlightId === "background-model")}
                    >
                      <BackgroundModelCard />
                    </div>
                  </div>

                  <div className="mt-4">
                    <h3 className="ui-block-title">写操作边界</h3>
                    <div
                      data-settings-id="net-policy"
                      className={anchorClass(highlightId === "net-policy")}
                    >
                      <NetworkPolicyCard />
                    </div>
                  </div>

                  {/* REQ-023：全局随手问快捷键设置（桌面桥缺失时只读）。 */}
                  <div className="mt-4">
                    <QuickAskShortcutCard />
                  </div>
                </details>
              </>
            )}
            {tab === "appearance" && <AppearanceTab highlightedId={highlightId} />}
            {tab === "about" && <AboutSection highlightedId={highlightId} />}
            {/* 审计 F8：原来每个分区底部都印一次「和鸣 d.x.y」，五个分区五份版本号，
                「关于」里已有当前版本与更新记录。版本号只留在「关于」。 */}
          </>
        )}
          </div>
        </div>
      </div>
    </PageShell>
  );
}

/** 个人资料分组：头像 + 昵称 + 保存。 */
function ProfileSection() {
  const user = useAuthStore((s) => s.user);
  const updateProfile = useAuthStore((s) => s.updateProfile);

  const [displayName, setDisplayName] = useState(user?.displayName ?? "");
  const [avatar, setAvatar] = useState<string | undefined>(user?.avatar);
  const [fileError, setFileError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [saving, setSaving] = useState(false);

  const onPickFile = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    setSaved(false); // 选文件视为编辑，复位「已保存」（与昵称 onChange 行为一致）
    setFileError(null);
    if (!file.type.startsWith("image/")) {
      setFileError("请选择图片文件");
      return;
    }
    if (file.size > MAX_AVATAR_BYTES) {
      setFileError("头像不能超过约 449KB");
      return;
    }
    const reader = new FileReader();
    reader.onload = () => setAvatar(String(reader.result));
    reader.onerror = () => setFileError("读取图片失败，请重试");
    reader.readAsDataURL(file);
  };

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaved(false);
    setError(null);
    setSaving(true);
    try {
      await updateProfile(displayName, avatar);
      setSaved(true);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <section className="max-w-full ui-card p-4">
      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
        {/* 分区头：视觉是 14px 卡片组标题，语义要进大纲（读屏 + 审计门禁只认 h2）。 */}
        <h2 className="ui-section-title">个人资料</h2>
      </div>

      <div className="mt-3 flex items-center gap-4">
        <span className="flex h-14 w-14 shrink-0 items-center justify-center overflow-hidden rounded-full bg-subtle-3 text-muted">
          {avatar ? (
            <img src={avatar} alt="当前头像" className="h-full w-full object-cover" />
          ) : (
            <UserIcon width={24} height={24} />
          )}
        </span>
        <label className="inline-flex cursor-pointer items-center ui-btn ui-btn-sm ui-btn-ghost">
          上传头像
          <input
            type="file"
            accept="image/*"
            aria-label="上传头像"
            className="sr-only"
            onChange={onPickFile}
          />
        </label>
        {fileError && <span className="ui-caption text-danger">{fileError}</span>}
      </div>

      {avatar && (
        <button
          type="button"
          aria-label="恢复默认头像"
          onClick={() => {
            setAvatar(undefined);
            setSaved(false);
          }}
          className="mt-2 rounded-lg border border-line px-3 py-1 text-ui-sm hover:bg-subtle-2"
        >
          恢复默认头像
        </button>
      )}

      <form onSubmit={save} className="mt-4 flex flex-col gap-3">
        {/* d.138：昵称换成 TextField 基元——错误行原来用 text-red-600 且没和输入框关联，
            读屏只说「编辑框」；现在错误行有 role=alert + aria-describedby。 */}
        <TextField
          label="昵称"
          value={displayName}
          maxLength={64}
          onChange={(e) => {
            setDisplayName(e.target.value);
            setSaved(false);
          }}
          error={error}
        />
        <div className="flex items-center gap-3">
          <Button
            type="submit"
            disabled={saving}
            size="md" variant="primary"
          >
            {saving ? "保存中…" : "保存"}
          </Button>
          {saved && (
            <span role="status" className="ui-caption">
              已保存
            </span>
          )}
        </div>
      </form>

    </section>
  );
}

/**
 * 外观分组（d.68 顺序）：主题模式 → 主题色 → 恢复默认外观。
 *
 * 为什么顺序要改：主题模式决定「亮/暗」，是最粗的一层；主题色只改填充强调色。
 * 从粗到细看下来，用户不用来回跳。
 *
 * 桌面小组件的窗口设置在 d.136 挪到了插件区「插件详情」：用户反馈外观区不该出现
 * 「桌面小组件」卡——窗口的显示/缩放/穿透属于某个插件自己的行为，跟插件放一起才找得到。
 *
 * 各卡片外层用 flex-col gap-3 统一 12px 间距：anchorClass 只管高亮描边、不自带边距，
 * 早先直接平铺会让卡片上下贴死（用户反馈「卡片之间没有间距」）。
 *
 * 「恢复默认外观」用既有 ConfirmDialog 二次确认：它一次改两处（主题模式/主题色），
 * 误点的代价比单张卡片的「恢复默认」大，值得多问一句。
 */
function AppearanceTab({ highlightedId }: { highlightedId: string | null }) {
  const resetAccent = useThemeStore((t) => t.resetAccent);
  const [confirmReset, setConfirmReset] = useState(false);
  // 主题模式卡的模式是卡内 local state（外部重置后不会自己刷新），用 key 重挂载一次
  const [themeModeKey, setThemeModeKey] = useState(0);

  const resetAppearance = () => {
    resetAccent(); // 主题色 → 默认墨色
    setThemeMode("system"); // 主题模式 → 跟随系统
    watchThemeMode({ accent: useThemeStore.getState().accent }); // 立即应用（摘旧挂新系统监听）
    setThemeModeKey((k) => k + 1);
    setConfirmReset(false);
  };

  return (
    <div className="flex max-w-full flex-col gap-3">
      {/* d.67 T3：主题模式（浅色/深色/跟随系统）排在最前，它决定整套配色 */}
      <div data-settings-id="theme-mode" className={anchorClass(highlightedId === "theme-mode")}>
        <ThemeModeCard key={themeModeKey} />
      </div>
      <div
        data-settings-id="accent-color"
        className={anchorClass(highlightedId === "accent-color")}
      >
        <AppearanceSection />
      </div>
      <div data-settings-id="boot-sound" className={anchorClass(highlightedId === "boot-sound")}>
        <BootSoundCard />
      </div>
      <div data-settings-id="island" className={anchorClass(highlightedId === "island")}>
        <IslandSettingsCard />
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-line-soft bg-subtle px-4 py-3">
        <div className="min-w-0">
          <div className="ui-body-sm font-medium">恢复默认外观</div>
          <div className="ui-caption">主题模式跟随系统、主题色墨黑</div>
        </div>
        <Button
          type="button"
          onClick={() => setConfirmReset(true)}
          size="md" variant="ghost"
        >
          恢复默认外观
        </Button>
      </div>

      {confirmReset && (
        <ConfirmDialog
          title="恢复默认外观"
          onCancel={() => setConfirmReset(false)}
          footer={
            <>
              <Button
                type="button"
                onClick={() => setConfirmReset(false)}
                size="md" variant="ghost"
              >
                取消
              </Button>
              <Button
                type="button"
                onClick={resetAppearance}
                size="md" variant="primary"
              >
                恢复默认
              </Button>
            </>
          }
        >
          <p className="ui-body">
            将把主题模式改为「跟随系统」、主题色恢复墨黑。其它设置不受影响。
          </p>
        </ConfirmDialog>
      )}
    </div>
  );
}

/**
 * REQ-026：启动动画/提示音的可见开关。
 * BootWave.tsx:37 早已预留 BOOT_SOUND_KEY（localStorage，缺省开），但设置页没有入口；
 * 这里补入口且与 BootWave 读写同一把钥匙，不引入第二套状态或额外依赖。
 */
function BootSoundCard() {
  const [enabled, setEnabled] = useState(() => {
    try {
      return localStorage.getItem(BOOT_SOUND_KEY) !== "off";
    } catch {
      return true; // 隐私模式禁用存储时按缺省（开启）显示
    }
  });

  const onChange = (next: boolean) => {
    setEnabled(next);
    try {
      localStorage.setItem(BOOT_SOUND_KEY, next ? "on" : "off");
    } catch {
      // 存不进去时至少保留本次会话的可见状态，不让设置页崩。
    }
  };

  return (
    <section aria-label="启动动画与提示音" className="max-w-full ui-card p-4">
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <h2 className="ui-section-title">启动动画与提示音</h2>
          <p className="mt-1 ui-caption leading-5">
            关闭后不再播放启动提示音；启动动画仍可点击或按 Esc 跳过。
          </p>
        </div>
        <Switch
          label="启动动画与提示音"
          checked={enabled}
          onChange={onChange}
          className="shrink-0"
        />
      </div>
    </section>
  );
}

/** 外观分组：主题色（预设色板 + 自定义十六进制；只驱动填充色，正文保持墨色）。 */
function AppearanceSection() {
  const accent = useThemeStore((t) => t.accent);
  const setAccent = useThemeStore((t) => t.setAccent);
  const resetAccent = useThemeStore((t) => t.resetAccent);
  const [accentError, setAccentError] = useState<string | null>(null);
  // 受控输入：值以 store 为准做本地镜像。此前用 defaultValue + 受控外写，
  // 保存后输入框会回退到旧值（闭包里的 accent 还没更新），恢复默认也不刷新。
  const [custom, setCustom] = useState(accent);
  const [applied, setApplied] = useState(false);

  useEffect(() => {
    setCustom(accent);
  }, [accent]);

  const applyCustom = (raw: string) => {
    const value = raw.trim();
    if (!value) {
      setCustom(accent);
      return;
    }
    if (!setAccent(value)) {
      // UPG-CORE-DESIGN-003：区分「格式非法」与「紫色相禁用」，给出对应提示。
      setAccentError(
        normalizeHex(value)
          ? "紫色系不符合暖纸朱砂美学，请换一个颜色"
          : "请输入十六进制色，如 #2f5bd7",
      );
      return;
    }
    setAccentError(null);
    setApplied(true);
  };

  return (
    <section
      aria-label="主题色"
      className="max-w-full ui-card p-4"
    >
      <div className="flex items-center gap-2">
        <h2 className="ui-section-title">主题色</h2>
        {/* d.138：色点原本只有 title/aria-label 带名字，界面上六个圆点没有一处文字说明；
            选中后也看不出「现在是什么色」。这里把当前色名写出来（自定义色显示「自定义」）。 */}
        <span className="ui-caption">
          {/* JSX 会吃掉行首空格，分隔点要显式写成表达式，否则读屏拼成「主题色· 墨黑」。 */}
          {" · "}
          {ACCENT_PRESETS.find((p) => p.color === accent)?.name ?? "自定义"}
        </span>
        {applied && (
          <span role="status" className="ui-caption">
            已生效
          </span>
        )}
      </div>
      <div className="mt-1 ui-caption">
        作用于选中项与主按钮的填充色。
      </div>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        {ACCENT_PRESETS.map((p) => (
          <button
            key={p.id}
            type="button"
            aria-label={`主题色 ${p.name}`}
            aria-pressed={accent === p.color}
            title={p.name}
            onClick={() => {
              setAccent(p.color);
              setAccentError(null);
              setApplied(true);
            }}
            className={`ui-hit h-6 w-6 rounded-full border border-line ${
              // 选中环用 --ink + --surface 做 offset：写死 #1a1a1a/白 offset 在暗色下
              // 要么环看不见、要么套一圈白光。深色色点（墨黑）也靠 border-line 才不至于融进卡片。
              accent === p.color ? "ring-2 ring-offset-2 ring-ink ring-offset-surface" : ""
            }`}
            style={{ backgroundColor: p.color }}
          />
        ))}
        <label className="flex items-center gap-1 ui-caption">
          自定义
          <input
            aria-label="自定义主题色"
            value={custom}
            placeholder="#2f5bd7"
            onChange={(e) => {
              setCustom(e.target.value);
              setAccentError(null);
            }}
            onBlur={(e) => applyCustom(e.target.value)}
            className="w-[92px] ui-input"
          />
        </label>
        <Button
          type="button"
          aria-label="恢复默认颜色"
          onClick={() => {
            resetAccent();
            setAccentError(null);
            setApplied(true);
          }}
          size="md" variant="ghost"
        >
          恢复默认
        </Button>
      </div>
      {accentError && <div role="alert" className="mt-2 ui-caption text-danger">{accentError}</div>}
    </section>
  );
}

/** 更新日志默认只展开最近 N 个版本：611 条平铺是一面墙，用户只想看最近改了什么。 */
const RECENT_LOG_LIMIT = 20;

/** 按需加载的完整历史（只在用户打开子视图时调用，Vite 会拆出独立 chunk）。 */
type ChangelogRecord = {
  version: string;
  date: string;
  title: string;
  bullets: string[];
  paragraphs: string[];
};
type ChangelogArchive = {
  entries: ChangelogRecord[];
  notesByVersion: Map<string, ChangelogRecord>;
};

async function loadChangelogArchive(): Promise<ChangelogArchive> {
  const [{ CHANGELOG }, { RELEASE_NOTES }] = await Promise.all([
    import("../generated/changelog.js"),
    import("../generated/releaseNotes.js"),
  ]);
  return {
    entries: CHANGELOG,
    notesByVersion: new Map(RELEASE_NOTES.map((n) => [n.version, n])),
  };
}

/**
 * 关于分组：软件更新 + 更新日志入口。
 *
 * REQ-009：首屏只渲染轻量摘要（generated/changelogSummary.ts），
 * 点「查看更新日志」才动态 import 全量历史，并用 AsyncBoundary 统一 loading/error。
 */
function AboutSection({ highlightedId }: { highlightedId: string | null }) {
  const [view, setView] = useState<"overview" | "archive">("overview");
  const [status, setStatus] = useState<AsyncStatus>("loading");
  const [archive, setArchive] = useState<ChangelogArchive | null>(null);
  const [logState, setLogState] = useState<Record<string, boolean>>({});
  const [showAllLogs, setShowAllLogs] = useState(false);
  // 桥在桌面安装版里由 preload 注入；网页版没有——按审计 P1-3，搜索命中后不能只剩空框
  const hasUpdateBridge =
    typeof window !== "undefined" && Boolean(window.__heming_update);

  const openArchive = useCallback(() => {
    setView("archive");
    setStatus("loading");
    void loadChangelogArchive().then(
      (data) => {
        setArchive(data);
        setStatus("ready");
      },
      () => setStatus("error"),
    );
  }, []);

  // 搜索「更新日志」命中并跳到这里时，等同于用户打开子视图
  useEffect(() => {
    if (highlightedId === "changelog" && view === "overview") openArchive();
  }, [highlightedId, view, openArchive]);

  const latest = LATEST_USER_UPDATES[0];
  const entries = archive?.entries ?? [];

  return (
    <div className="flex max-w-full flex-col gap-3">
      {/* REQ-026：朱砂小印只在这里与登录页各出现一次，暗色自动走 --seal 提亮变体。 */}
      <div className="mb-1 flex items-center gap-3 px-1" aria-hidden="true">
        <span className="ui-seal-stamp">和</span>
        <span className="ui-editorial-rule w-16" />
      </div>
      <div data-settings-id="update" className={anchorClass(highlightedId === "update")}>
        {hasUpdateBridge ? (
          <UpdateCard currentVersion={appVersionLabel()} />
        ) : (
          <section aria-label="软件更新" className="ui-card p-4">
            <h2 className="ui-section-title">软件更新</h2>
            <p className="mt-1 ui-caption leading-5">
              更新由桌面安装版自动检查；网页版随服务端更新。
            </p>
          </section>
        )}
      </div>

      <div data-settings-id="changelog" className={anchorClass(highlightedId === "changelog")}>
        <section
          aria-label="更新日志"
          className="max-w-full ui-card p-4"
        >
          <div className="flex items-center justify-between gap-3">
            <h2 className="ui-section-title">更新日志</h2>
            <span className="ui-caption">当前 {appVersionLabel()}</span>
          </div>

          {view === "overview" ? (
            <>
              <div className="mt-1 ui-caption">
                {latest
                  ? `最近版本 ${stripInline(latest.title)}（${latest.version}）`
                  : `当前版本 ${CURRENT_CHANGELOG_VERSION}`}
              </div>
              <div className="mt-2">
                <Button type="button" size="sm" variant="primary" onClick={openArchive}>
                  查看更新日志
                </Button>
              </div>
            </>
          ) : (
            <>
              <div className="mt-1 flex flex-wrap items-center justify-between gap-2">
                <span className="ui-caption">
                  点击条目看这一版对用户的影响；工程记录（根因、验证口径）见仓库 CHANGELOG.md，不在这里展开。
                </span>
                <Button type="button" size="sm" variant="ghost" onClick={() => setView("overview")}>
                  收起更新日志
                </Button>
              </div>
              <div className="mt-2">
                <AsyncBoundary
                  status={status}
                  loadingLabel="正在加载更新日志"
                  errorTitle="更新日志加载失败"
                  errorDesc="稍后再试。"
                  onRetry={openArchive}
                  emptyTitle="暂无更新日志"
                >
                  <ul className="flex flex-col gap-1">
                    {entries.slice(0, showAllLogs ? entries.length : RECENT_LOG_LIMIT).map((entry) => {
                      const isCurrent = entry.version === appVersionLabel();
                      const open = logOpenState(logState, entry.version, isCurrent);
                      const notes = archive?.notesByVersion.get(entry.version);
                      return (
                        <li key={entry.version} className="rounded-lg border border-line-soft">
                          <button
                            type="button"
                            aria-expanded={open}
                            aria-label={`更新日志 ${entry.version}`}
                            onClick={() => setLogState((prev) => toggleLog(prev, entry.version, isCurrent))}
                            className="flex min-h-8 w-full items-center gap-2 px-2 py-1.5 text-left hover:bg-subtle"
                          >
                            <span className="text-ui-sm font-semibold">{entry.version}</span>
                            {isCurrent && (
                              <span className="rounded-full border border-line px-1.5 text-ui-xs text-muted">
                                当前
                              </span>
                            )}
                            <span className="min-w-0 flex-1 truncate ui-caption">
                              {stripInline(notes?.title ?? entry.title) || entry.date}
                            </span>
                            <span className="shrink-0 ui-caption">{open ? "收起" : "展开"}</span>
                          </button>
                          {open && (
                            <div className="border-t border-line-soft px-3 py-2">
                              <div className="ui-caption">{entry.date}</div>
                              {notes ? (
                                <>
                                  <div className="mt-0.5 text-ui-sm font-medium">
                                    <InlineText text={notes.title} />
                                  </div>
                                  <ul className="mt-2 flex flex-col gap-1">
                                    {(notes.bullets.length > 0 ? notes.bullets : notes.paragraphs).map((line, i) => (
                                      <li key={i} className="flex gap-1.5 text-ui-sm leading-relaxed">
                                        <span className="text-muted">·</span>
                                        <span className="min-w-0 flex-1">
                                          <InlineText text={line} />
                                        </span>
                                      </li>
                                    ))}
                                  </ul>
                                </>
                              ) : (
                                <p className="mt-1 text-ui-sm leading-relaxed text-muted">
                                  这一版还没有用户版说明；工程记录见仓库 CHANGELOG.md。
                                </p>
                              )}
                            </div>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                  {!showAllLogs && entries.length > RECENT_LOG_LIMIT ? (
                    <Button
                      type="button"
                      size="sm" variant="ghost" className="mt-2"
                      onClick={() => setShowAllLogs(true)}
                    >
                      显示更早的 {entries.length - RECENT_LOG_LIMIT} 个版本
                    </Button>
                  ) : null}
                </AsyncBoundary>
              </div>
            </>
          )}
        </section>
      </div>
    </div>
  );
}
