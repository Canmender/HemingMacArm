import { Suspense, lazy, useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useUiStore, type Page } from "./store/ui.js";
import { initTheme } from "./store/theme.js";
import { useAuthStore } from "./store/auth.js";
import { getToken } from "./lib/api.js";
import { SYSTEM_AGENT, SYSTEM_AGENT_ID } from "@heming/shared";
// 常驻壳与登录页保持同步导入：它们是首帧就要画出来的东西（登录表单/标题栏），
// 拆成异步反而会让首屏先闪一块占位。真正重的共创桌与浮窗各自处理。
import { LoginPage } from "./components/LoginPage.js";
import { ShortcutsHelp } from "./components/ShortcutsHelp.js";
import { TitleBar } from "./components/TitleBar.js";
import { BootWave } from "./components/BootWave.js";
import { autoConnectAll } from "./lib/mcp/runtime.js";
import { useInfohubStore } from "./lib/infohub/store.js";
import { bindTeamShareUser } from "./lib/team/share.js";
import { useAppPresence } from "./lib/appPresence.js";
import { useLlmStore } from "./store/llm.js";
import { hasOpenModal } from "./components/useModalA11y.js";
import { SkeletonBlock, SkeletonLine } from "./components/ui/Skeleton.js";
import { Button } from "./components/ui/Button.js";
import { PAGE_WIDTH_CLASS } from "./components/layout/PageShell.js";
import { GlobalFocusRing } from "./components/a11y/GlobalFocusRing.js";
import { useQuickAskTransfer } from "./lib/vault/quickAskTransfer.js";
import { V2Shell } from "./components/v2/V2Shell.js";
import { BlueprintDesk } from "./components/blueprint/BlueprintDesk.js";
import { useBlueprintStore } from "./store/blueprint.js";
import { useAgentCapsuleStore } from "./store/agentCapsule.js";

/**
 * 路由级懒加载：只留「按需出现」的全局浮层。
 *
 * 为什么用 `.then(m => ({ default: m.Xxx }))`：本仓组件都是**命名导出**，
 * 而 `lazy()` 只认 default。这层包一下既满足契约，又不改任何组件的导出形态
 * （改导出形态会波及全部引用与测试）。
 */
const RegistryInstallCard = lazy(() =>
  import("./components/RegistryInstallCard.js").then((m) => ({ default: m.RegistryInstallCard })),
);

/**
 * 懒加载占位：保留与页面结构相近的骨架（左列 + 顶部标题条 + 内容块）。
 *
 * 2.0 已经没有「切页」这回事，但登录恢复/大浮层首次拉起仍需要一个不闪的占位，
 * 且既有 `App.fallback.test.tsx` 以 `data-testid="page-fallback"` 为契约。
 * 纯静态、无定时器/动画；`pointer-events-none` 保证占位期间不截走本应落到壳层的点击。
 */
export function PageFallback() {
  return (
    <div
      data-testid="page-fallback"
      role="status"
      aria-busy="true"
      className="pointer-events-none flex h-full w-full min-w-0 select-none"
    >
      {/* 无障碍：骨架块对读屏无意义，只播报「正在加载页面」 */}
      <span className="sr-only">正在加载页面</span>

      {/* 左列：与「列表 + 内容」型浮层的次级导航同宽 */}
      <div className="hidden w-[184px] shrink-0 flex-col gap-2 border-r border-line-soft p-3 min-[720px]:flex">
        <SkeletonLine className="mb-1 h-3 w-16" />
        <SkeletonLine className="h-2.5 w-[72%]" />
        <SkeletonLine className="h-2.5 w-[56%]" />
        <SkeletonLine className="h-2.5 w-[64%]" />
        <SkeletonLine className="h-2.5 w-[48%]" />
      </div>

      {/* 右侧内容：顶部标题条 + 内容块（骨架基元与各浮层 loading 态同一套观感） */}
      <div className="min-w-0 flex-1 p-4">
        <div className="mb-4 flex items-center justify-between border-b border-line-soft pb-3">
          <SkeletonLine className="h-4 w-32" />
          <SkeletonLine className="h-6 w-16" />
        </div>
        <div className="flex flex-col gap-3">
          <SkeletonLine className="h-3 w-[60%]" />
          <SkeletonLine className="h-3 w-[80%]" />
          <SkeletonBlock className="h-24 w-full rounded-lg" />
          <SkeletonLine className="h-3 w-[40%]" />
        </div>
      </div>
    </div>
  );
}

/**
 * 旧「Alt+数字切页」的历史键位表：2.0 不再有页面路由，这个常量只为
 * `lib/palette/palette.test.ts` 与命令面板的历史口径保持一致而保留（不再监听按键）。
 */
export const SHORTCUT_PAGES: Partial<Record<string, Page>> = {
  "1": "home",
  "2": "team",
  "6": "settings",
  "8": "chat",
};

/**
 * 桌面端（preload 暴露了启动信号通道）的手写段由 splash 窗口负责，
 * web 层不能再写一遍；浏览器/预览环境没有 splash，才由 BootWave 自己播手写段。
 */
const HAS_NATIVE_SPLASH = typeof window.heming?.__onBootReady === "function";

/** 键盘事件是否发生在可输入元素里：`?` / `Ctrl+/` 这类字符键在输入框内必须让给输入。 */
function isEditableTarget(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  if (!el || typeof el.tagName !== "string") return false;
  const tag = el.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  if (el.isContentEditable) return true;
  return typeof el.closest === "function" && el.closest('[contenteditable="true"]') !== null;
}

export function App() {
  // d.02 §4.2：Quick Ask 浮窗的交接只在顶层接一次；页面自己不必知道这个入口。
  useQuickAskTransfer();

  // 应用级在场连接：人在应用里就算在线（团队名册/在线数不再要求「正开着某个会话」）
  useAppPresence();

  // 首帧之前就把主题色写进 CSS 变量，避免刷新时闪回默认墨色
  initTheme();

  const [bootDone, setBootDone] = useState(false);
  const handleBootDone = useCallback(() => setBootDone(true), []);
  const shellRef = useRef<HTMLDivElement>(null);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);

  // 启动动画的圆环落位：登录页用右半区（clipped），其它页保持中心扩散。
  // 登录页第一屏就是登录卡；圆环从窗口中心扩散会横穿卡片，看起来像装饰压字。
  // 判定与 AppShell 的登录分支同口径：无用户且无 token = 登录页。
  const bootUser = useAuthStore((s) => s.user);
  const bootRipplePlacement = !bootUser && !getToken() ? "right" : "center";

  // 本机归档：只探测桥与运行态，不自动拉起 Python（拉起必须由用户点「连接」）。
  useEffect(() => {
    void useInfohubStore.getState().boot();
  }, []);

  // 原生知识库（d.114）：启动时懒加载启动粘合层（`bootVault()` 幂等、失败不抛）。
  // 动态 import 保证 vault 索引与 CodeMirror 编辑器不进首屏 chunk；浏览器无文件桥时
  // bootVault 内部切到内存临时模式，不在这里分叉。
  useEffect(() => {
    void import("./lib/vault/boot.js")
      .then((m) => m.bootVault())
      .catch(() => {
        /* 知识库起不来不影响共创桌与对话（启动期失败只写进 boot 的返回值） */
      });
  }, []);

  // 全局搜索：Ctrl/⌘+K。启动动画期间不响应（与岛内快捷键同一套纪律：
  // 遮罩后面看不见的界面不该接受输入）。模态弹窗开着时同样不响应。
  //
  // 快捷键帮助：`?`（Shift+/）或 Ctrl/⌘+/ 打开同一面板。输入框内不响应——
  // 用户是在打问号，不是在求帮助；Esc 由弹窗骨架（useModalA11y）负责只关自己。
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!bootDone) return;
      if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === "k") {
        e.preventDefault();
        if (hasOpenModal()) return;
        useAgentCapsuleStore.getState().requestFocus();
        return;
      }
      const helpKey =
        (e.key === "?" && !e.metaKey && !e.ctrlKey && !e.altKey) ||
        ((e.metaKey || e.ctrlKey) && !e.altKey && e.key === "/");
      if (!helpKey) return;
      if (isEditableTarget(e.target)) return;
      e.preventDefault();
      if (hasOpenModal()) return;
      setShortcutsOpen(true);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [bootDone]);

  // 动画期间主界面不可交互（规格 §7：动画不可跳过，不响应点击/键盘）。
  // 遮罩挡住了画面，但 AppShell 早已挂载且活着——不加 inert 的话点击会落在看不见的
  // 按钮上，全局快捷键（Ctrl+K）也会在启动动画期间生效。
  // React 18 无 inert 属性类型，用原生 toggleAttribute 等价设置/移除（同 RadarContacts）。
  useEffect(() => {
    shellRef.current?.toggleAttribute("inert", !bootDone);
  }, [bootDone]);

  return (
    <>
      {/* 焦点环样式常驻注入：组件自身幂等（重复渲染也只注入一次），放在常驻壳里一次即可。 */}
      <GlobalFocusRing />
      {/* 包一层仅为挂 inert：不加样式，AppShell 根节点自身的布局决定尺寸 */}
      <div ref={shellRef}>
        <AppShell />
      </div>
      {!bootDone && (
        <BootWave
          onDone={handleBootDone}
          writeFirst={!HAS_NATIVE_SPLASH}
          ripplePlacement={bootRipplePlacement}
        />
      )}
      {/* 全局加一层除了命令面板之外的空壳：面板自己带着遮罩，不需要外层容器 */}

      {/* 快捷键帮助：`?` / Ctrl+/；Esc 由 useModalA11y 只关自己 */}
      {shortcutsOpen && <ShortcutsHelp onClose={() => setShortcutsOpen(false)} />}
    </>
  );
}

/**
 * 登录恢复期的居中状态外壳（d.141）。
 *
 * 内容居中、宽度取 PageShell 的内容档位（prose = 680，说明型短文 + 出口按钮），
 * 窄窗靠 w-full + px-6 自适应，不写死像素宽。
 */
function AuthStatusPanel({ children }: { children: ReactNode }) {
  return (
    <div className="flex h-full w-full items-center justify-center overflow-y-auto px-6 py-8">
      <div className={`mx-auto w-full ${PAGE_WIDTH_CLASS.prose} text-center`}>{children}</div>
    </div>
  );
}

/**
 * 登录恢复失败面板：凭证还在，只是此刻连不上服务端。
 * 不把用户推回登录页，给出「立即重试 / 退出登录」两个明确出口。
 */
function ReconnectPanel({
  message,
  onRetry,
  onLogout,
}: {
  message: string | null;
  onRetry: () => void;
  onLogout: () => void;
}) {
  return (
    <AuthStatusPanel>
      <h1 className="ui-section-title">登录状态已保留</h1>
      <p className="ui-body-sm mt-2 text-body">
        {message ? `暂时连不上服务器：${message}` : "正在重新连接服务器…"}
      </p>
      <div className="mt-4 flex items-center justify-center gap-2">
        <Button type="button" onClick={onRetry} size="md" variant="primary">
          立即重试
        </Button>
        <Button type="button" onClick={onLogout} size="md" variant="ghost">
          退出登录
        </Button>
      </div>
    </AuthStatusPanel>
  );
}

/** 登录页/主界面内容：与启动动画并行挂载（动画仅作遮罩），不做时序门禁。 */
function AppShell() {
  const authStatus = useAuthStore((s) => s.status);
  const authUser = useAuthStore((s) => s.user);
  const restoreError = useAuthStore((s) => s.restoreError);
  const restore = useAuthStore((s) => s.restore);
  const logout = useAuthStore((s) => s.logout);
  const [deskPhase, setDeskPhase] = useState<"logged-out" | "entering-desk" | "in-desk">(
    authUser ? "in-desk" : "logged-out",
  );
  // token 自恢复是“免登录直进”，不播插线转场；只有真正提交登录才播。
  const resumedSessionRef = useRef(Boolean(authUser) || Boolean(getToken()));

  useEffect(() => {
    void restore();
  }, [restore]);

  // 登录成功的第一帧还不能硬切：保留登录页覆盖层，底层先挂 V2Shell 预热数据。
  useLayoutEffect(() => {
    if (authUser && deskPhase === "logged-out") {
      setDeskPhase(resumedSessionRef.current ? "in-desk" : "entering-desk");
      resumedSessionRef.current = false;
    } else if (!authUser && deskPhase !== "logged-out") {
      setDeskPhase("logged-out");
      if (!getToken()) resumedSessionRef.current = false;
    }
  }, [authUser, deskPhase]);

  useEffect(() => {
    if (deskPhase !== "entering-desk") return;
    const reduced =
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const timer = window.setTimeout(() => setDeskPhase("in-desk"), reduced ? 160 : 780);
    return () => window.clearTimeout(timer);
  }, [deskPhase]);

  /**
   * 团队共享设置按账号隔离（隐私边界）：同一台电脑换账号登录时，
   * 上一个人的共享开关 / 清除水位不能继承给下一个人，否则新账号会在
   * 从未同意的情况下把本机任务、日程、用量上报给全站团队。
   * `bindTeamShareUser` 内部处理「首次绑定认领 / 同账号 no-op / 换账号清空」。
   */
  useEffect(() => {
    if (!authUser) return;
    bindTeamShareUser(authUser.id);
  }, [authUser]);

  // 网络恢复时立刻再试一次，不必等退避到点
  useEffect(() => {
    const onOnline = () => {
      if (getToken() && !useAuthStore.getState().user) void restore();
    };
    window.addEventListener("online", onOnline);
    return () => window.removeEventListener("online", onOnline);
  }, [restore]);

  /**
   * 登录成功后自动连接 MCP 服务并发现工具（用户要求：不要每次手动点）。
   *
   * 只在已登录时做：登录前拉起 MCP 子进程纯属浪费（用户可能压根不用）。
   * 失败静默——MCP 不可用不该挡住进主界面，用户在插件浮层里能看到具体原因。
   */
  const [mcpReady, setMcpReady] = useState(false);
  useEffect(() => {
    if (!authUser || mcpReady) return;
    setMcpReady(true); // 早于 await 设位：避免 restore 抖动导致重复连接
    void autoConnectAll().catch(() => {
      /* 失败由插件浮层呈现，不打扰主流程 */
    });
  }, [authUser, mcpReady]);

  // 系统通知点击 → 主进程回传会话 id → 打开会话（未登录时忽略，登录后再点即可）
  useEffect(() => {
    const bridge = typeof window !== "undefined" ? window.__heming_notify : undefined;
    if (!bridge?.onOpen) return;
    return bridge.onOpen((id) => {
      if (!id || !useAuthStore.getState().user) return;
      useUiStore.getState().openConversation(id);
    });
  }, []);

  const hasToken = Boolean(getToken());
  if (!authUser && hasToken) {
    return (
      <div className="flex h-screen flex-col overflow-hidden">
        <TitleBar />
        <div className="flex min-h-0 flex-1">
          {authStatus === "pending" && !restoreError ? (
            <AuthStatusPanel>
              <p role="status" className="ui-body-sm text-muted">
                正在恢复登录…
              </p>
            </AuthStatusPanel>
          ) : (
            <ReconnectPanel message={restoreError} onRetry={() => void restore()} onLogout={logout} />
          )}
        </div>
      </div>
    );
  }

  const entering = Boolean(authUser) && deskPhase === "entering-desk";
  const showLogin = !authUser || entering;
  const stackPhase = !authUser ? "logged-out" : entering ? "entering" : "in-desk";
  return (
    <div className="v2-auth-stack" data-phase={stackPhase}>
      {authUser ? <V2Shell key="desk" desk={<BlueprintDesk />} /> : null}
      {showLogin ? <LoginPage key="login" entering={entering} /> : null}
      {authUser ? (
        <Suspense fallback={null}>
          <RegistryInstallCard />
        </Suspense>
      ) : null}
    </div>
  );
}
