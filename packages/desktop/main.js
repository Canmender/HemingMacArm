"use strict";
const { app, BrowserWindow, WebContentsView, Menu, Tray, nativeImage, dialog, shell, screen, desktopCapturer, ipcMain, Notification, protocol, net, nativeTheme, globalShortcut, systemPreferences } = require("electron");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {
  loadWindowState,
  saveWindowState,
  loadWindowMaximized,
  hasSavedWindowState,
  saveWindowMaximized,
} = require("./window-state");
const { shouldShowSplash, splashWindowOptions } = require("./splash-config");
const { attachSplashLifecycle } = require("./splash-lifecycle");
const {
  cspHeadersFor,
  normalizeCspMode,
  DEFAULT_API_ORIGIN,
  INDEX_FILE,
  resolveRequest,
  resolveWidgetRequest,
  contentTypeFor,
  widgetCspHeaders,
  frameAncestorSource,
  injectWidgetBridgeScript,
  isWidgetBridgeRequest,
} = require("./app-protocol");
function readWidgetTheme(file) { try { const d = JSON.parse(fs.readFileSync(file, "utf8")); return d && (d.theme === "light" || d.theme === "dark" || d.theme === "system") ? d.theme : "system"; } catch { return "system"; } }
function writeWidgetTheme(file, theme) { try { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify({ theme }), "utf8"); } catch {} }
const { appVersion } = require("./app-version");
const { attachCspReporter, createCspReporter } = require("./csp-report.js");
const { buildChildEnv, createStdioBridge } = require("./mcp-stdio");
const { createChildReclaimer } = require("./child-kill");
const { bundledEnv, bundledPython, runtimeStatus } = require("./bundled-runtime");
const { planStdioSpawn, probeLocalRuntime } = require("./local-runtime");
const { helperPath, planPath, buildUpdatePlan, helperEnv } = require("./update-helper");
const { createIslandBridge } = require("./island-bridge");
const { ISLAND_CANVAS_WIDTH, ISLAND_CANVAS_HEIGHT } = require("./island-window");
const darwinShellEnv = require("./platform/darwin/shell-env");
const darwinMenu = require("./platform/darwin/menu");
const darwinIsland = require("./platform/darwin/island");
const darwinScreenCapture = require("./platform/darwin/screen-capture");
const darwinPowerSave = require("./platform/darwin/power-save");
const { captureScreenJpeg } = require("./screen-capture");
const { registerTimetableBrowserIpc } = require("./timetable-browser");


const pkg = require("./package.json");
// 数据根模块必须在下面立即使用前 require（不能等文件后部的 import 行，否则 TDZ）。
const { ensureDataLayout, migrateUserData, resolveDataRoot, seedWikiRules } = require("./data-root");

/**
 * 数据根（d.133）：打包版默认 <安装目录>/data（数据库/插件/知识库/日志都在这里），
 * 首次启用时从旧 userData 迁移登录态/插件/模块（只补缺，不覆盖）。开发态不改变默认。
 */
let dataWikiRoot = "";
const DATA_ROOT = resolveDataRoot({
  platform: process.platform,
  isPackaged: app.isPackaged,
  execDir: path.dirname(process.execPath),
  execPath: process.execPath,
  userData: app.getPath("userData"),
  env: process.env,
});
if (DATA_ROOT) {
  try {
    // 先确认目录真的可建（装到 Program Files 等只读位置时不要先把 userData 指过去）
    const layout = ensureDataLayout(DATA_ROOT);
    migrateUserData(app.getPath("userData"), DATA_ROOT);
    app.setPath("userData", DATA_ROOT);
    dataWikiRoot = layout.wikiRoot;
    seedWikiRules(layout.wikiRoot, path.join(__dirname, "resources", "llm-wiki.md"));
    process.env.HEMING_WIKI_DIR = layout.wikiRoot;
    process.env.HEMING_CRASH_DIR = layout.logsDir;
    console.log("[heming] 数据目录:", DATA_ROOT);
  } catch (err) {
    console.log("[heming] 数据目录初始化失败，继续使用默认 userData：", (err && err.message) || err);
  }
}
if (process.platform === "darwin") {
  void darwinShellEnv.installLoginPath().then((result) => {
    console.log("[heming] login shell PATH", result.ok ? "已注入" : "探测失败，沿用 GUI PATH");
  });
}
const { APP_DEFAULT_URL, originOf, secureOrigins, guardIpc, makeSenderCheck } = require("./secure-origins");
const {
  titleBarOptions,
  applyTitleBarTheme,
  windowBackgroundColor,
  splashBackgroundColor,
  isSupportedTheme,
  resolveTheme,
} = require("./title-bar");
const { registerWikiIpc } = require("./wiki-fs");
const { registerVaultIpc, readRegistry, defaultRegistryFile, ensureStandardVault } = require("./vault-fs");
const { registerChartIpc } = require("./chart-fs");
const { registerExportIpc } = require("./export-fs");
const { registerFileIpc, hydrateAndGcWorktrees } = require("./file-fs");
const { registerShellIpc } = require("./shell-run");
const { registerSecretIpc, encryptAsync, decryptAsync } = require("./secret-store");
const { registerSessionLogIpc } = require("./sessionlog-store");
const { registerNotifyIpc } = require("./notify-bridge");
const { registerWorkflowHttpIpc } = require("./http-bridge");
const { createInfohubEngine } = require("./infohub-engine");
const { createInfohubBridge, registerInfohubIpc, resolveDefaultHome, resolveInfohubPackageDir } =
  require("./infohub-bridge");
const { createNativeBridge } = require("./native-bridge");
const { crashLogDir, installCrashHandlers, attachRenderCrashRecovery } = require("./crash-log");

// Windows 系统通知要求进程 AUMID 与安装快捷方式一致（electron-builder 使用 build.appId）。
// 不设置时 Notification 可能静默不弹（本仓此前只有来电通知，未真机验证过）。
if (process.platform === "win32") {
  app.setAppUserModelId(pkg.build?.appId ?? "com.heming.app");
}

// ── web 界面嵌入（设计 §4）──────────────────────────────────────────────
// 产物打进安装包、用自定义协议本地加载，摆脱「UI 必须部署云端才可见」与「启动依赖网络」。
// 不能用 file://：它不是安全上下文，crypto.subtle 不可用会让 E2E 加密失效。
// 注册为 privileged + secure 后实测 isSecureContext=true 且明文 ws:// 仍可连
// （见设计文档 §3 的真实 Electron 实测表），且不需要放宽任何安全开关。
const EMBEDDED_SCHEME = "app";
const EMBEDDED_HOST = "heming";
const EMBEDDED_ORIGIN = `${EMBEDDED_SCHEME}://${EMBEDDED_HOST}`;
const EMBEDDED_URL = `${EMBEDDED_ORIGIN}/${INDEX_FILE}`;

// ── IPC 来源守卫（③-4 安全复审）─────────────────────────────────────────
// 只该由**主窗口**调用的通道清单：wiki/chart/export/file/secret/notify 这些
// 「能碰本机文件、进程与密钥」的能力，插件窗口一律不该能调。
// 界面插件（widget://）是**独立 origin + 独立最小 preload**，天然拿不到这些通道；
// 这里按通道再收一道：清单内通道只认 mainWindow，fail-closed。
// 不在清单里的通道（如 `app:version` 是 preload 顶层 sendSync）原样透传。
const TRUSTED_CHANNELS = [
  "wiki:info",
  "wiki:list",
  "wiki:read",
  "wiki:write",
  "wiki:remove",
  "wiki:log",
  // 原生知识库（多库 vault，d.114）：根只来自系统目录对话框，所有路径在主进程重新夹取。
  // 与 wiki:* 同级收口——同样能碰用户文件，只认主窗口。
  "vault:list",
  "vault:pick",
  "vault:remove",
  "vault:rename",
  "vault:tree",
  "vault:read",
  "vault:readBinary",
  "vault:write",
  "vault:apply",
  "vault:create",
  "vault:createDir",
  "vault:move",
  "vault:delete",
  "vault:reveal",
  "vault:watch",
  "vault:unwatch",
  "chart:export",
  "chart:list",
  "chart:open",
  "export:write",
  "export:info",
  "secret:available",
  "secret:encrypt",
  "secret:decrypt",
  "secret:capabilities",
  "secret:availableAsync",
  "secret:encryptAsync",
  "secret:decryptAsync",
  "secret:bootstrap",
  "secret:decryptMany",
  "secret:encryptMany",
  // P1 加密 SessionLog：读写本地密文 JSONL，只能由主窗口经 secureIpc 调用。
  "sessionlog:read",
  "sessionlog:append",
  "notify:message",
  "workflow:http",
  "mcp:stdio:request",
  "mcp:stdio:cancel",
  "mcp:stdio:stop",
  "runtime:probe",
  "runtime:status",
  // macOS App Nap 防休眠：引用计数锁也只认主窗口，避免插件窗口干扰。
  "power:acquire",
  "power:release",
  "power:status",
  // 工作区选目录（d.147.4.91.11）：只回绝对路径给渲染层做会话分组，不读目录、不写文件。
  "app:pickDirectory",
  "app:getDataRoot",
  "app:openDataRoot",
  // web 模块体系（d.131）已下线：模块页/模块包全部改由插件体系承担，
  // 这里不再保留 modules:web-list / modules:install / modules:remove 三条主窗通道。
  "update:check",
  "update:download",
  "update:install",
  "update:state",
  "infohub:info",
  "infohub:start",
  "infohub:call",
  "infohub:stop",
  "infohub:pick-home",
  "infohub:pick-python",
  "infohub:engine-info",
  "infohub:engine-ensure",
  "native:call",
  // REQ-023 全局随手问：主窗口是检索执行方，只由主窗口回结果 / 配置快捷键。
  // （浮窗 -> 主进程的 query/transfer/close 走 quickAskIpc 独立门面，不进这份清单。）
  "quickask:results",
  "quickask:getShortcut",
  "quickask:setShortcut",
  // 桌面悬浮岛（形态 B，UPG-ISLAND-P2）：主窗 → 主进程推快照/偏好（真源在 web 侧）。
  // 岛窗 → 主进程的 set-interactive/action/request-focus 走 islandIpc 独立门面，不进这份清单。
  "island:sync-snapshot",
  "island:set-preferences",
  "island:get-preferences",
  // 教务系统内置课表识别浏览器
  "timetable:open-browser",
  "timetable:capture",
  "timetable:close-browser",
];

// ── 崩溃兜底（d.30 · P0-4）─────────────────────────────────────────────
// 此前主进程零兜底：抛一个未捕获异常就直接静默退出，用户只看到「应用莫名其妙没了」，
// 而本机没有任何日志可查。装上兜底后，未捕获异常/未处理的 promise 拒绝都会在
// ~/Heming/logs/ 留一份日志（版本号 + UTC 时间 + 异常信息），排查有据可依。
//
// ★ 必须在 app.whenReady() 之前装：启动早期（协议注册、单例锁、依赖加载）就可能抛，
//   装晚了会漏掉最需要排查的那一段。
//
// ★ 崩溃日志只写本机文件、绝不外发：日志里可能混着用户输入片段（异常 message 常带
//   用户数据），上报等于把个人数据送出设备。代价是拿不到崩溃遥测——个人工具不是
//   商业产品，可接受。详见 crash-log.js 文件头。
const CRASH_LOG_DIR = crashLogDir();
installCrashHandlers({
  appVersion: appVersion(),
  logDir: CRASH_LOG_DIR,
});
console.log("[heming] 崩溃日志目录:", CRASH_LOG_DIR);

// 必须在 app ready 之前注册，否则自定义协议拿不到 secure 语义。
// 两个 scheme：
// - `app://`：本体（主窗）的嵌入产物，与主窗同源；
// - `widget://`：界面插件，`widget://<pluginId>/…` **每个插件一个独立 origin**
//   （读不到 app://heming 的 localStorage：会话、记忆、偏好都在那边）。
protocol.registerSchemesAsPrivileged([
  {
    scheme: EMBEDDED_SCHEME,
    privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true },
  },
]);

/** 嵌入产物目录：打包后是 resources/web（electron-builder extraResources），开发时是 web-dist。 */
function webDistDir() {
  return app.isPackaged
    ? path.join(process.resourcesPath, "web")
    : path.join(__dirname, "web-dist");
}

/** 嵌入产物是否可用。不可用则退回远程加载（老包/构建异常时不至于打不开）。 */
function hasEmbeddedWeb() {
  try {
    return fs.existsSync(path.join(webDistDir(), INDEX_FILE));
  } catch {
    return false;
  }
}

// 加载地址优先级：HEMING_DEV_URL（本地开发）> HEMING_WEB_URL > 嵌入式产物 > 默认远程
function resolveAppUrl(env) {
  const e = env || process.env;
  if (e.HEMING_DEV_URL) return e.HEMING_DEV_URL;
  if (e.HEMING_WEB_URL) return e.HEMING_WEB_URL;
  if (hasEmbeddedWeb()) return EMBEDDED_URL;
  return APP_DEFAULT_URL;
}

function isSafeExternalUrl(url) {
  try {
    const u = new URL(url);
    return u.protocol === "http:" || u.protocol === "https:" || u.protocol === "mailto:";
  } catch {
    return false;
  }
}

// 协议白名单内才交给系统浏览器（http/https/mailto），失败仅记日志
function openInSystemBrowser(url) {
  if (!isSafeExternalUrl(url)) return;
  shell.openExternal(url).catch((err) => {
    console.log("[heming] 打开系统浏览器失败:", (err && err.message) || err);
  });
}

// 主 frame 导航白名单：本应用加载源 + 默认远程源 + localhost（dev 代理等）。
// 命中白名单 = 站内路由跳转放行；否则视为「离开应用」，转系统浏览器。
function isAllowedNavigation(url, appUrl) {
  // 嵌入式源按前缀判定：originOf 走 Node 的 URL 实现，自定义非特殊 scheme 的
  // origin 会得到 "null"，拿去比较必然不命中。
  if (typeof url === "string" && (url === EMBEDDED_ORIGIN || url.startsWith(EMBEDDED_ORIGIN + "/"))) {
    return true;
  }
  const target = originOf(url);
  // app:/widget:/file:/data:/blob:/about: 的 URL.origin 是字面量 "null"（不透明源），
  // 不是合法目标；嵌入式 appUrl 的 origin 也是 "null"，只判 truthy 会把所有
  // 不透明源都当同源放行，主窗口可导航到根外并继续持有 preload 桥。
  // 与 app-protocol.js 的 frameAncestorSource 同口径，明确 fail closed。
  if (!target || target === "null") return false;
  if (target === originOf(appUrl)) return true;
  if (target === originOf(APP_DEFAULT_URL)) return true;
  try {
    const host = new URL(url).hostname;
    return host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host === "::1";
  } catch {
    return false;
  }
}

// ── CSP 基线（P0-6，d.60）：协议响应头 + 违例日志 ────────────────────────
//
// 策略本体是 `app-protocol.js` 里的纯函数（可单测），这里只做三件事：
// 1. 从环境变量算灰度模式与 API 源；
// 2. 给 app:// 的响应挂 CSP 头；
// 3. 把渲染层的 CSP 违例 console 消息收进本机日志（限长 + 去重 + 只记元数据）。

/** 灰度模式：`HEMING_CSP_MODE=off|report|enforce`，**默认 report**（先收集违例）。 */
function cspMode() {
  return normalizeCspMode(process.env.HEMING_CSP_MODE);
}

/** 服务端源：HEMING_WEB_URL 的 origin（与嵌入产物构建时注入的 VITE_API_BASE 同源）。 */
function cspApiOrigin() {
  const raw = (process.env.HEMING_WEB_URL || "").trim();
  if (!raw) return DEFAULT_API_ORIGIN;
  try {
    return new URL(raw).origin;
  } catch {
    return DEFAULT_API_ORIGIN;
  }
}

/** 运维附加来源（HEMING_CSP_CONNECT，逗号/空白分隔）：给需要远程明文 http 的部署留的口子。 */
function cspExtraConnect() {
  return String(process.env.HEMING_CSP_CONNECT || "")
    .split(/[\s,]+/)
    .map((value) => value.trim())
    .filter(Boolean);
}

function cspOptions() {
  return {
    mode: cspMode(),
    apiOrigin: cspApiOrigin(),
    extraConnect: cspExtraConnect(),
  };
}

// 上报器本体在 csp-report.js（可单测 + 冒烟复用同一份实现），这里只给「文件在哪」。
let cspReporter = null;

/** 违例日志文件：`~/Heming/logs/csp-report.log`（HEMING_CRASH_DIR 可覆盖）。 */
function cspReportFile() {
  const override = String(process.env.HEMING_CRASH_DIR || "").trim();
  return override
    ? path.join(override, "csp-report.log")
    : path.join(os.homedir(), "Heming", "logs", "csp-report.log");
}

/**
 * 给窗口挂 CSP 违例收集（仅 `console-message` 里的 CSP 消息）。
 * `mode === "off"` 时不挂：关闭了 CSP 就没有违例可收。
 */
function attachCspReportLogger(win) {
  if (cspMode() === "off") return;
  if (!cspReporter) cspReporter = createCspReporter({ file: cspReportFile() });
  attachCspReporter(win.webContents, cspReporter);
}

/**
 * 注册 app:// 的资源处理器（须在 app ready 之后）。逻辑下沉到 app-protocol.js 的
 * 纯函数，这里只做「解析 → 读文件 → 回响应」。
 *
 * 只服务安装包内的 web 产物：宿主加载式模块包（d.131）的 `/modules/...` 路由已随
 * modules 体系下线删除——插件页面走独立的 `widget://` 协议，不再复用 app://。
 */
function installAppProtocol() {
  protocol.handle(EMBEDDED_SCHEME, async (request) => {
    let urlPath = "/";
    try {
      urlPath = new URL(request.url).pathname;
    } catch {
      return new Response("bad request", { status: 400 });
    }
    const root = webDistDir();
    const resolved = resolveRequest(urlPath, root, (f) => {
      try {
        return fs.existsSync(f);
      } catch {
        return false;
      }
    });
    if (!resolved) {
      // 资源缺失或路径越界：不回落首页（回落会把 404 变成难以排查的 MIME 错误）
      return new Response("not found", {
        status: 404,
        headers: { "Content-Type": "text/plain; charset=utf-8", ...cspHeadersFor(urlPath, cspOptions()) },
      });
    }
    try {
      const body = await fs.promises.readFile(resolved.file);
      return new Response(body, {
        status: 200,
        headers: {
          "Content-Type": contentTypeFor(resolved.file),
          // 产物带内容哈希，可长缓存；index.html 不缓存以免版本切换时读到旧壳
          "Cache-Control": resolved.spaFallback ? "no-store" : "public, max-age=31536000, immutable",
          // CSP 基线：off 时为空对象；report-only 时是 Content-Security-Policy-Report-Only
          ...cspHeadersFor(urlPath, cspOptions()),
        },
      });
    } catch {
      return new Response("read failed", {
        status: 500,
        headers: { "Content-Type": "text/plain; charset=utf-8", ...cspHeadersFor(urlPath, cspOptions()) },
      });
    }
  });
}

/* ────────────────────── 界面插件（desktopWidget · d.98） ────────────────────── */

/** 插件目录根：`<userData>/plugins`（主进程独有；渲染层不经 localStorage 决定窗口）。 */
function pluginsRoot() {
  return path.join(app.getPath("userData"), "plugins");
}

/** 老 `pet-state.json`（d.46 桌宠时代的位置/缩放/穿透）：一次性种入 heming.pet 的 state.json。 */
function readLegacyPetState() {
  try {
    const raw = fs.readFileSync(path.join(app.getPath("userData"), "pet-state.json"), "utf8");
    return JSON.parse(raw.replace(/^\uFEFF/, ""));
  } catch {
    return null;
  }
}

/**
 * 界面插件 CSP 里的「本机网关 origin」（审计 P0-1）。
 *
 * 不再放开 `127.0.0.1:*` / `localhost:*` 通配——只给网关自己的 `scheme//host:port`，
 * 且反代启动后才知道端口，所以是「按需解析 + 缓存」：首个 widget 请求会触发
 * ensureMagpieProxy（启动时已自动拉起），失败则该请求的 CSP 里没有网关来源。
 */
let widgetGatewayOrigin = null;
let widgetGatewayOriginProvider = null;

async function resolveWidgetGatewayOrigin() {
  if (widgetGatewayOrigin) return widgetGatewayOrigin;
  if (typeof widgetGatewayOriginProvider !== "function") return null;
  try {
    const baseUrl = await widgetGatewayOriginProvider();
    if (typeof baseUrl === "string" && baseUrl) {
      const url = new URL(baseUrl);
      widgetGatewayOrigin = `${url.protocol}//${url.host}`;
    }
  } catch {
    /* 网关没起来：CSP 不放行任何回环端点（fail-closed），chat 会失败但不越权 */
  }
  return widgetGatewayOrigin;
}

/**
 * 注册 `widget://` 资源处理器。
 *
 * `widget://<pluginId>/<path>` → `<userData>/plugins/<id>/<currentVersion>/<path>`：
 * - host 段只接受**已安装插件**的 id（查注册表，不拼任意目录名）；
 * - 路径解析复用 app-protocol 的防穿越逻辑，并且**不做 SPA 回落**
 *   （入口在清单里显式声明，回落只会把 404 变成一块内容可疑的透明窗）；
 * - 每个响应按该插件的清单 permissions 生成 CSP（不继承主窗的 https: 通配）。
 */
function installWidgetProtocol() {
  protocol.handle(WIDGET_SCHEME, async (request) => {
    let pluginId = "";
    let urlPath = "/";
    try {
      const parsed = new URL(request.url);
      pluginId = String(parsed.hostname || "").toLowerCase();
      urlPath = parsed.pathname;
    } catch {
      return new Response("bad request", { status: 400 });
    }
    // d.141：桥脚本走保留路径，**先于**插件文件解析——插件产物不可能占用它
    // （即便目录里放了同名文件，也不会被读到），版本升级也无法劫持宿主 RPC。
    if (isWidgetBridgeRequest(urlPath)) {
      try {
        const bridge = await fs.promises.readFile(path.join(__dirname, "widget-frame-bridge.js"));
        return new Response(bridge, {
          status: 200,
          headers: {
            "Content-Type": "application/javascript; charset=utf-8",
            "Cache-Control": "no-store",
          },
        });
      } catch (err) {
        console.log("[heming] 读取页面桥脚本失败:", (err && err.message) || err);
        return new Response("bridge unavailable", { status: 500 });
      }
    }
    const record = widgetStore ? widgetStore.get(pluginId) : null;
    const rootDir = widgetStore && record ? widgetStore.currentDir(pluginId) : null;
    if (!record || !rootDir || record.error) {
      return new Response("not found", { status: 404 });
    }
    const permissions = record.permissions || {};
    // 本机网关 origin 精确到端口（审计 P0-1：不再有回环通配）
    const widgetCspOpts = {
      ...cspOptions(),
      gatewayOrigin: await resolveWidgetGatewayOrigin(),
      // d.141：页面被主窗 iframe 内嵌，宿主要在主窗的真实加载源里
      frameAncestors: widgetFrameAncestors(),
    };
    const resolved = resolveWidgetRequest(urlPath, rootDir, (target) => {
      try {
        return fs.existsSync(target);
      } catch {
        return false;
      }
    });
    if (!resolved) {
      return new Response("not found", {
        status: 404,
        headers: { "Content-Type": "text/plain; charset=utf-8", ...widgetCspHeaders(permissions, widgetCspOpts) },
      });
    }
    try {
      const body = await fs.promises.readFile(resolved.file);
      // d.141：HTML 入口注入桥脚本。插件自己的 CSP 会挡内联脚本，所以必须走
      // 同源的真实请求（/__heming_frame_bridge.js）；非 HTML 与超上限的产物原样返回。
      const isHtml = /\.html?$/i.test(resolved.file);
      const injected = isHtml ? injectWidgetBridgeScript(body) : null;
      if (isHtml && !injected) {
        console.log(`[heming] 页面 HTML 超过桥注入上限，跳过注入：${resolved.file}`);
      }
      return new Response(injected || body, {
        status: 200,
        headers: {
          "Content-Type": contentTypeFor(resolved.file),
          // 插件版本目录里的产物每次安装都可能变；本地读盘、包体只有几 MB，
          // 直接 no-store 比引入一套 ETag/版本失效语义更不容易出错。
          "Cache-Control": "no-store",
          ...widgetCspHeaders(permissions, widgetCspOpts),
        },
      });
    } catch {
      return new Response("read failed", {
        status: 500,
        headers: widgetCspHeaders(permissions, widgetCspOpts),
      });
    }
  });
}

/** 主进程 → 主窗跳页（widget 气泡点击 / 托盘「设置」）。 */
function openPageInMainWindow(payload) {
  const main = mainWindow;
  if (!main || main.isDestroyed()) return;
  if (!payload || typeof payload !== "object") return;
  // 白名单真源在 shared（WIDGET_ALLOWED_PAGES）；这里是第二份运行期副本，
  // 由 widget-pages.test.js 与 plugin-window.js 一起钉住，三处必须同步。
  const page = ["settings", "team", "tasks", "staff", "infohub"].includes(payload.page) ? payload.page : null;
  if (!page) {
    console.log("[widgets] 丢弃未知页面跳转:", JSON.stringify(payload));
    return;
  }
  try {
    if (main.isMinimized()) main.restore();
    main.show();
    main.focus();
    main.webContents.send("widgets:open-page", {
      page,
      ...(typeof payload.settingsTab === "string" ? { settingsTab: payload.settingsTab } : {}),
      ...(typeof payload.pluginId === "string" ? { pluginId: payload.pluginId } : {}),
    });
  } catch (err) {
    console.log("[widgets] 页面跳转失败:", (err && err.message) || err);
  }
}

/**
 * chatConfig 的请求/应答（规格 §3.4）：主窗知道自己配了哪些智能体与绑定。
 *
 * 1s 超时与 30s 缓存由 plugin-host 负责；这里只做 requestId 关联与 pending 清理。
 * 超时/主窗没接 → resolve(null)，widget 那边降级为空 agents（对话仍可用网关）。
 */
const chatConfigPending = new Map();
let chatConfigRequestSeq = 0;

function requestChatConfigFromMainWindow(timeoutMs) {
  return new Promise((resolve) => {
    const main = mainWindow;
    if (!main || main.isDestroyed()) {
      resolve(null);
      return;
    }
    chatConfigRequestSeq += 1;
    const requestId = `cc-${chatConfigRequestSeq}`;
    const timer = setTimeout(() => {
      chatConfigPending.delete(requestId);
      resolve(null);
    }, Math.max(1, Number(timeoutMs) || 1000));
    chatConfigPending.set(requestId, (config) => {
      clearTimeout(timer);
      chatConfigPending.delete(requestId);
      resolve(config);
    });
    try {
      main.webContents.send("widgets:chat-config-request", { requestId });
    } catch {
      clearTimeout(timer);
      chatConfigPending.delete(requestId);
      resolve(null);
    }
  });
}

function displayWorkAreas() {
  try {
    return screen.getAllDisplays().map((d) => d.workArea);
  } catch {
    return [];
  }
}

// 启动动画 splash：无边框透明置顶窗口，覆盖**主窗口所在显示器**的工作区，
// 加载 splash.html（粒子聚拢 1.5s）。HEMING_NO_SPLASH=1 时跳过（E2E/无头环境）。
//
// 关闭时机 + 启动信号的事件接线在 splash-lifecycle.js（与 Electron 解耦、可单测）：
//   did-finish-load 首次 → 等满粒子段 → 关 splash + 发信号；之后每次加载 → 只重发信号；
//   did-fail-load（非 ERR_ABORTED 主 frame）/ 8s 看门狗 / 主窗口 closed → 兜底关闭。
function createSplashWindow(mainWin, theme = "light", options = {}) {
  if (!shouldShowSplash()) return;
  const restoreMaximized = options.restoreMaximized === true;

  // 多显示器：取主窗口所在显示器的完整 bounds（含任务栏区域）实现真全屏开屏。
  const displayBounds = screen.getDisplayMatching(mainWin.getBounds()).bounds;
  const splash = new BrowserWindow(
    splashWindowOptions(
      displayBounds,
      theme,
      nativeTheme.shouldUseDarkColors === true,
    )
  );
  // 提升至 screen-saver 层级并显式落位到目标显示器全屏边界，压住任务栏且不被主窗抢层。
  splash.setAlwaysOnTop(true, "screen-saver");
  try {
    splash.setBounds(displayBounds);
  } catch {
    // 部分无头环境不接受 setBounds
  }
  splashWindow = splash;
  splash.once("closed", () => {
    if (splashWindow === splash) splashWindow = null;
    if (!mainWin.isDestroyed() && mainWin.isVisible()) mainWin.focus();
    if (islandBridge) islandBridge.refresh();
  });

  // 首帧画完立刻全屏展示，不等主窗或 8MB 视频慢解码，杜绝启动先闪主界面。
  splash.once("ready-to-show", () => {
    if (!splash.isDestroyed() && !splash.isVisible()) splash.show();
  });

  const lifecycle = attachSplashLifecycle({
    splash,
    mainWin,
    now: Date.now,
    setTimer: setTimeout,
    clearTimer: clearTimeout,
    onSplashReady: () => {
      if (splash.isDestroyed()) return;
      if (!splash.isVisible()) splash.show();
    },
    // 开屏收尾时在置顶 splash 背后先露出并最大化主窗口，splash 关闭后再聚焦。
    onBootDone: () => {
      if (mainWin.isDestroyed()) return;
      if (!mainWin.isVisible()) {
        if (typeof mainWin.showInactive === "function") mainWin.showInactive();
        else mainWin.show();
      }
      if (restoreMaximized && !mainWin.isMaximized()) mainWin.maximize();
      if (splash.isDestroyed()) mainWin.focus();
      if (islandBridge) islandBridge.refresh();
      if (mainWin.webContents.isDestroyed()) return;
      try {
        mainWin.webContents.setBackgroundThrottling(true);
      } catch {
        // 窗口此刻正在销毁：恢复节流失败不影响退出
      }
    },
  });

  const onSplashVideoReady = (event) => {
    if (event.sender === splash.webContents) lifecycle.markVideoReady();
  };
  const onSplashVideoEnded = (event) => {
    if (event.sender === splash.webContents) lifecycle.markVideoEnded();
  };
  ipcMain.on("splash:video-ready", onSplashVideoReady);
  ipcMain.on("splash:video-ended", onSplashVideoEnded);
  splash.once("closed", () => {
    ipcMain.removeListener("splash:video-ready", onSplashVideoReady);
    ipcMain.removeListener("splash:video-ended", onSplashVideoEnded);
  });

  // 只保留 Esc 跳过，避免鼠标误点直接截断开屏。
  splash.webContents.on("before-input-event", (_event, input) => {
    if (input && input.type === "keyDown" && input.key === "Escape") lifecycle.skip();
  });

  // 减弱动态偏好只有渲染进程能查到（matchMedia）。这里异步回填给生命周期：
  // 开启时 splash 只是个静止画面，那 3.2s 可见地板没有意义 —— 查到就立刻收尾，
  // 别让这类用户对着静止画面干等（did-finish-load 先到时由 setReducedMotion 就地提前触发）。
  splash.webContents
    .executeJavaScript("matchMedia('(prefers-reduced-motion: reduce)').matches")
    .then((isReduced) => lifecycle.setReducedMotion(isReduced === true))
    .catch(() => {});

  // show:false 创建，加载完成后再 show()，避免白屏闪烁；加载失败（splash.html 缺失等）
  // 则直接收尾，避免留下一块没人管的全屏空白置顶层。
  // REQ-005：把解析后的主题作为 ?theme=light|dark 传给 splash.html，
  // 让第一帧的墨色笔画与原生窗口底色一致（system 主题按系统偏好解析）。
  const splashBase = app.isPackaged
    ? path.join(process.resourcesPath, "app.asar.unpacked")
    : __dirname;
  splash
    .loadFile(path.join(splashBase, "splash.html"), {
      query: { theme: resolveTheme(theme, nativeTheme.shouldUseDarkColors === true) },
    })
    .catch(() => {
      lifecycle.abort();
    });
}

// 主窗口引用：系统通知点击必须回到主窗口，而不是多窗口里随便一个
// （桌宠是独立窗口时，getAllWindows()[0] 不保证是主窗口）。
let mainWindow = null;

// REQ-005 主题同步：记住当前主题（web 通过 widgets:publish 推送 light/dark/system），
// 主题变化时同步原生标题栏控件与窗口/splash 底色。见 applyThemeToWindows。
let currentTheme = "light";
/**
 * 随手问浮窗的主题（UPG-DESK-DESIGN-001）：跟随应用主题记忆，未记录时跟随系统，
 * 与主窗/标题栏同源（resolveTheme）。浮窗是按需创建的，所以变量必须声明在
 * applyThemeToWindows() 首次调用之前，否则会踩 TDZ。
 */
function quickAskTheme() {
  return resolveTheme(currentTheme, nativeTheme.shouldUseDarkColors === true);
}
let quickAskWindow = null;
let splashWindow = null;
let islandBridge = null;

/**
 * 把当前主题应用到原生壳：标题栏控件配色 + 主窗/splash 底色。
 * 只做幂等更新；窗口已销毁或平台不支持时静默跳过（外观更新不该让 IPC 崩掉）。
 */
function applyThemeToWindows() {
  const systemDark = nativeTheme.shouldUseDarkColors === true;
  if (mainWindow && !mainWindow.isDestroyed()) {
    applyTitleBarTheme(mainWindow, currentTheme, systemDark);
    try {
      mainWindow.setBackgroundColor(windowBackgroundColor(currentTheme, systemDark));
    } catch {
      // 个别平台/窗口状态下不可改底色，保留原样即可
    }
  }
  if (splashWindow && !splashWindow.isDestroyed()) {
    try {
      splashWindow.setBackgroundColor(splashBackgroundColor(currentTheme, systemDark));
    } catch {
      // 同上：splash 生命周期短，失败不该影响关闭逻辑
    }
  }
  // UPG-DESK-DESIGN-001：随手问是独立浮窗，主题切换要连底色和页面 data-theme 一起换，
  // 否则用户在暗色 Heming 下唤出的浮窗仍停在上一版配色。
  if (quickAskWindow && !quickAskWindow.isDestroyed()) {
    try {
      quickAskWindow.setBackgroundColor(windowBackgroundColor(currentTheme, systemDark));
    } catch {
      // 同主窗：个别窗口状态不可改底色，静默跳过
    }
    void quickAskWindow.webContents
      .executeJavaScript(
        `document.documentElement.setAttribute("data-theme", ${JSON.stringify(quickAskTheme())});`,
        true,
      )
      .catch(() => {
        // 页面还没加载完就切主题时会被丢弃，下次打开按 ?theme= 重建即可
      });
  }
}

// 桌宠宿主（d.46）：独立透明置顶窗 + 托盘。浏览器端没有这个概念。
let appTray = null;
let isQuitting = false;

/** 界面插件的主题记忆：主窗挂载后会把浅/深色推过来，下次启动先按它初始化（见 widget-theme.js）。 */
function widgetThemeFile() {
  return path.join(app.getPath("userData"), "widget-theme.json");
}

// ③-4 安全复审：只该由主窗口调用的通道统一收口（fail-closed）。
// mainWindow 在 createWindow() 里赋值，闭包在调用时求值，此处只建门面。
const secureIpc = guardIpc(ipcMain, {
  isTrusted: makeSenderCheck(() => mainWindow),
  channels: TRUSTED_CHANNELS,
});

// 单例锁：拿不到锁直接退出；second-instance 时聚焦已存在窗口
const gotLock = app.requestSingleInstanceLock();

if (!gotLock) {
  app.quit();
} else {
  // 安全上下文白名单（E2E 设计 §2.1）：须在 whenReady 之前调用，恢复 crypto.subtle。
  const origins = secureOrigins();
  if (origins) app.commandLine.appendSwitch("unsafely-treat-insecure-origin-as-secure", origins);

  // GPU 硬件加速与光栅化管线：让画布缩放、平移、媒体解码与合成走 GPU，保留 HEMING_DISABLE_GPU=1 逃生口。
  if (process.env.HEMING_DISABLE_GPU !== "1") {
    app.commandLine.appendSwitch("enable-gpu-rasterization");
    app.commandLine.appendSwitch("enable-zero-copy");
    app.commandLine.appendSwitch("enable-oop-rasterization");
    app.commandLine.appendSwitch("enable-accelerated-2d-canvas");
    app.commandLine.appendSwitch("disable-renderer-backgrounding");
    if (process.platform === "win32") {
      app.commandLine.appendSwitch("use-angle", "d3d11");
    }
  }

  app.on("second-instance", () => {
    console.log("[heming] 检测到第二实例，聚焦已有窗口");
    const win = BrowserWindow.getAllWindows()[0];
    if (!win) return;
    if (win.isMinimized()) win.restore();
    win.focus();
  });

  function windowStateFile() {
    return path.join(app.getPath("userData"), "window-state.json");
  }

  function createWindow() {
    const appUrl = resolveAppUrl();
    const stateFile = windowStateFile();
    // REQ-013：首次启动（没有 state 文件）铺满屏幕；之后完全按用户上次的选择恢复，
    // 不再无条件 maximize()（用户手动还原后，下次启动应保持还原态）。
    const firstLaunch = !hasSavedWindowState(stateFile);
    const restoreMaximized = firstLaunch || loadWindowMaximized(stateFile);
    const bounds = loadWindowState(stateFile, displayWorkAreas());
    // 有启动动画时不显示主窗口：默认 show:true 会在 splash 之前先把白底主窗口画出来
    // （白闪）。改由 createSplashWindow 在 splash 可见后再 show()。
    const withSplash = shouldShowSplash();
    // REQ-005：启动时先按记忆的主题（widget-theme.json）设置原生壳配色，
    // 避免暗色用户冷启动先闪一帧浅色标题栏/窗口底。
    currentTheme = readWidgetTheme(widgetThemeFile());
    const systemDark = nativeTheme.shouldUseDarkColors === true;

    const win = new BrowserWindow({
      ...bounds,
      // 自定义标题栏（设计 §3/§4）：隐藏系统栏 + 保留原生控件，内容延伸到窗口顶部
      ...titleBarOptions(process.platform, currentTheme, systemDark),
      // 有启动动画时不显示主窗口（见上）：splash 可见后再 show()，避免 splash 之前白闪
      show: !withSplash,
      // UPG-DESK-SELECT-002：主窗是自绘标题栏，Win32 菜单栏一露出来就盖在 40px 标题栏上。
      // 与随手问/小组件窗保持一致（那两处本来就有），先把「按 Alt 才出现」这条路收掉；
      // 真正不挂菜单见 setupMenu()（非 macOS 直接 setApplicationMenu(null)）。
      autoHideMenuBar: true,
      backgroundColor: windowBackgroundColor(currentTheme, systemDark),
      title: "和鸣",
      webPreferences: {
        preload: path.join(__dirname, "preload.js"),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        // backgroundThrottling:false —— 启动动画期间 splash 覆盖整个工作区，主窗口会被
        // Chromium 判定为被遮挡；开启节流会让 web 端 BootWave 的 rAF/定时器一起被暂停，
        // 揭示永远推不动、白遮罩永久盖住界面。关掉节流保证声波段照常播放。
        backgroundThrottling: false,
        // 关闭内置拼写词典加载，节省 ~20MB 内存与冷启动磁盘 I/O
        spellcheck: false,
      },
    });

    // 有开屏时不能在此调用 win.maximize()：Windows 上对 show:false 的窗口调 maximize()
    // 会强制立刻显示主窗并抢焦点，导致开屏前先闪出主界面。最大化延后到 onBootDone 执行。
    if (restoreMaximized && !withSplash) {
      win.maximize();
    }

    mainWindow = win;
    // UPG-DESK-SELECT-002：非 macOS 没有应用菜单了，窗口级快捷键（全屏/开发者工具/重新加载）
    // 在这里补回来；macOS 走系统菜单栏，不重复绑定（否则同一次按键会被处理两遍）。
    if (process.platform !== "darwin") bindShellShortcuts(win);
    // REQ-013：没有 splash 时生命周期不会介入关闭流程；主渲染进程 did-finish-load
    // 就是这里的 bootDone 信号——立即恢复标准后台节流，不留永久免节流窗口。
    if (!withSplash) {
      win.webContents.once("did-finish-load", () => {
        if (win.isDestroyed() || win.webContents.isDestroyed()) return;
        try {
          win.webContents.setBackgroundThrottling(true);
        } catch {
          // 窗口正在销毁：恢复失败不影响退出
        }
      });
    }
    // 再兜底刷一次原生控件配色（Linux 不支持 titleBarOverlay 时构造期可能没生效）。
    applyThemeToWindows();
    // CSP 违例收集（report-only 期的主要证据来源；enforce 期也能看到被挡了什么）
    attachCspReportLogger(win);
    win.on("close", (event) => {
      // 关闭主窗默认退到系统托盘；只有托盘「退出和鸣」/ before-quit 才真关闭。
      if (!isQuitting) {
        event.preventDefault();
        win.hide();
        islandBridge.refresh();
        return;
      }
      // d.141：页面是主窗里的 iframe，主窗关掉页面自然消失；这里只清宿主登记，
    });
    win.on("closed", () => {
      if (mainWindow === win) mainWindow = null;
    });

    // 桌面悬浮岛（形态 B）：主窗焦点变化决定岛何时接管显示，主窗关闭时销毁岛窗
    // （否则隐藏的岛窗会让 window-all-closed 永远不触发，非 macOS 退不出去）。
    attachIslandWindowHooks(win);

    // 窗口位置尺寸记忆：resize/move 后 debounce 500ms 落盘，关闭时立即落盘。
    // 用 getNormalBounds() 而非 getBounds()——最大化时 getBounds() 返回屏幕尺寸，
    // 直接存会把用户偏好的窗口尺寸覆盖掉；getNormalBounds() 取还原态尺寸，
    // 最大化/还原往返才正确。
    let saveTimer = null;
    const scheduleSave = () => {
      if (saveTimer) clearTimeout(saveTimer);
      saveTimer = setTimeout(() => {
        saveTimer = null;
        saveWindowState(windowStateFile(), win.getNormalBounds());
        // 单独记最大化标记（读—改—写，不覆盖上面写入的还原态 bounds）
        saveWindowMaximized(windowStateFile(), win.isMaximized());
      }, 500);
    };
    win.on("resize", scheduleSave);
    win.on("move", scheduleSave);
    // 最大化/还原也走同一条 debounce：既落盘的还原态尺寸，也记下当前最大化标记
    win.on("maximize", scheduleSave);
    win.on("unmaximize", scheduleSave);
    win.on("close", () => {
      if (saveTimer) {
        clearTimeout(saveTimer);
        saveTimer = null;
      }
      saveWindowState(windowStateFile(), win.getNormalBounds());
      saveWindowMaximized(windowStateFile(), win.isMaximized());
    });

    // window.open / target=_blank 一律 deny 并转系统浏览器：主窗口不开新页。
    // 界面插件窗口由主进程按清单建（独立 origin、透明置顶、单例），从不走 window.open。
    win.webContents.setWindowOpenHandler(({ url }) => {
      console.log("[heming] 新窗口请求转系统浏览器打开:", url);
      openInSystemBrowser(url);
      return { action: "deny" };
    });

    // 主 frame 导航拦截：离开白名单的跳转改走系统浏览器（站内路由不受影响）
    win.webContents.on("will-navigate", (event, url) => {
      if (isAllowedNavigation(url, appUrl)) return;
      event.preventDefault();
      console.log("[heming] 拦截离开应用的导航，转系统浏览器打开:", url);
      openInSystemBrowser(url);
    });


    // 开发模式 F12 快捷键打开开发者工具（Ctrl+Shift+I 由菜单 role 提供）
    if (!app.isPackaged) {
      win.webContents.on("before-input-event", (event, input) => {
        if (input.type === "keyDown" && input.key === "F12") {
          win.webContents.toggleDevTools();
          event.preventDefault();
        }
      });
    }

    // 先挂 splash 再 loadURL：确保 did-finish-load/did-fail-load 监听器不会漏掉极快的首次加载。
    // 每次启动都完整播放；自动化/无头环境仍可用 HEMING_NO_SPLASH=1 跳过。
    createSplashWindow(win, currentTheme, { restoreMaximized });

    // 来电时停止任务栏闪烁（窗口获得焦点 = 用户已看到来电）
    win.loadURL(appUrl);

    // 渲染进程崩溃兜底：写一条崩溃日志 + 自动重载**一次**。
    // 只重载一次：崩溃循环（每次加载都崩）会把机器刷爆，重载后还崩说明问题不在这一次
    // 渲染，剩下的事是让人看到日志，而不是让机器一直重启。
    // 详见 crash-log.js。
    attachRenderCrashRecovery(win.webContents, {
      appVersion: appVersion(),
      logDir: CRASH_LOG_DIR,
    });

    return win;
  }

  // ── REQ-023 全局随手问（Quick Ask）─────────────────────────────────────
  // 独立的最小浮窗：contextIsolation:true + sandbox:true + 独立 preload（quickAsk.js），
  // 桥里只有提问 / 收结果 / 转入主会话 / 关闭，拿不到 vault/fs/secret 等任何能力。
  // 实际的混合检索在【主窗口】里由 web 侧 quickAskBridge.ts 完成，结果经主进程中转。
  const QUICK_ASK_DEFAULT_SHORTCUT = "Alt+Space";
  const QUICK_ASK_SHORTCUT_FILE = "quick-ask-settings.json";
  const QUICK_ASK_HTML = path.join(__dirname, "quick-ask.html");
  const QUICK_ASK_PRELOAD = path.join(__dirname, "quickAsk.js");
  let registeredQuickAskShortcut = "";

  function quickAskSettingsFile() {
    return path.join(app.getPath("userData"), QUICK_ASK_SHORTCUT_FILE);
  }

  function normalizeQuickAskShortcut(value) {
    if (typeof value !== "string") return QUICK_ASK_DEFAULT_SHORTCUT;
    const text = value.trim();
    // Electron accelerator（修饰键+主键）很短；限制长度/字符集，避免畸形值写进配置。
    if (!text || text.length > 64 || !/^[\w\s+]+$/.test(text)) return QUICK_ASK_DEFAULT_SHORTCUT;
    return text;
  }

  function readQuickAskShortcut() {
    try {
      const file = quickAskSettingsFile();
      if (fs.existsSync(file)) {
        const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
        return normalizeQuickAskShortcut(parsed && parsed.shortcut);
      }
    } catch (error) {
      console.warn("[heming] 读取 Quick Ask 快捷键配置失败，使用默认值：", (error && error.message) || error);
    }
    return QUICK_ASK_DEFAULT_SHORTCUT;
  }

  function writeQuickAskShortcut(shortcut) {
    const next = normalizeQuickAskShortcut(shortcut);
    try {
      const file = quickAskSettingsFile();
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify({ shortcut: next }, null, 2), "utf8");
    } catch (error) {
      console.warn("[heming] 保存 Quick Ask 快捷键配置失败：", (error && error.message) || error);
    }
    return next;
  }

  function registerQuickAskShortcut() {
    try {
      if (registeredQuickAskShortcut && globalShortcut.isRegistered(registeredQuickAskShortcut)) {
        globalShortcut.unregister(registeredQuickAskShortcut);
      }
    } catch (error) {
      console.warn("[heming] 注销旧 Quick Ask 快捷键失败：", (error && error.message) || error);
    }
    const shortcut = readQuickAskShortcut();
    try {
      const ok = globalShortcut.register(shortcut, () => toggleQuickAskWindow());
      if (ok) {
        registeredQuickAskShortcut = shortcut;
        console.log("[heming] 全局随手问快捷键已注册：", shortcut);
        return true;
      }
      // 冲突（系统/其它应用占用）只记日志，不阻断应用启动。
      console.warn("[heming] 全局快捷键注册失败（可能已被占用）：", shortcut);
    } catch (error) {
      console.warn("[heming] 全局快捷键注册异常（可能被占用）：", (error && error.message) || error);
    }
    return false;
  }

  const CAPSULE_GLOBAL_SHORTCUT = "CommandOrControl+Shift+J";
  let registeredCapsuleShortcut = false;

  function registerCapsuleShortcut() {
    try {
      if (registeredCapsuleShortcut && globalShortcut.isRegistered(CAPSULE_GLOBAL_SHORTCUT)) {
        globalShortcut.unregister(CAPSULE_GLOBAL_SHORTCUT);
      }
      registeredCapsuleShortcut = globalShortcut.register(CAPSULE_GLOBAL_SHORTCUT, () => {
        if (!mainWindow || mainWindow.isDestroyed()) return;
        if (mainWindow.isMinimized()) mainWindow.restore();
        mainWindow.show();
        mainWindow.focus();
        void mainWindow.webContents
          .executeJavaScript('window.dispatchEvent(new CustomEvent("heming:summon-capsule"))', true)
          .catch(() => {});
      });
    } catch {
      registeredCapsuleShortcut = false;
    }
  }

  function unregisterQuickAskShortcut() {
    try {
      if (registeredQuickAskShortcut && globalShortcut.isRegistered(registeredQuickAskShortcut)) {
        globalShortcut.unregister(registeredQuickAskShortcut);
      }
      if (registeredCapsuleShortcut && globalShortcut.isRegistered(CAPSULE_GLOBAL_SHORTCUT)) {
        globalShortcut.unregister(CAPSULE_GLOBAL_SHORTCUT);
      }
    } catch {
      // 退出兜底，不抛错
    }
    registeredQuickAskShortcut = "";
    registeredCapsuleShortcut = false;
  }

  function quickAskWindowOptions() {
    return {
      width: 620,
      height: 460,
      minWidth: 420,
      minHeight: 300,
      show: false,
      resizable: false,
      alwaysOnTop: true,
      skipTaskbar: true,
      autoHideMenuBar: true,
      // 与主窗同一落地：跟随应用主题记忆，而不是只看系统偏好（否则暗色 Heming 会闪一下亮冷灰）
      backgroundColor: windowBackgroundColor(currentTheme, nativeTheme.shouldUseDarkColors === true),
      webPreferences: {
        preload: QUICK_ASK_PRELOAD,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        backgroundThrottling: false,
        // 关闭内置拼写词典加载，节省 ~20MB 内存与冷启动磁盘 I/O
        spellcheck: false,
      },
    };
  }

  function openQuickAskWindow() {
    // 单例复用：已存在就显示/聚焦，不重复建窗。
    if (quickAskWindow && !quickAskWindow.isDestroyed()) {
      if (quickAskWindow.isMinimized()) quickAskWindow.restore();
      quickAskWindow.show();
      quickAskWindow.focus();
      return quickAskWindow;
    }
    const win = new BrowserWindow(quickAskWindowOptions());
    quickAskWindow = win;
    win.once("ready-to-show", () => {
      if (!win.isDestroyed()) {
        win.show();
        win.focus();
      }
    });
    win.on("closed", () => {
      if (quickAskWindow === win) quickAskWindow = null;
    });
    void win.loadFile(QUICK_ASK_HTML, { query: { theme: quickAskTheme() } }).catch((error) => {
      console.warn("[heming] Quick Ask 页面加载失败：", (error && error.message) || error);
    });
    return win;
  }

  function hideQuickAskWindow() {
    if (quickAskWindow && !quickAskWindow.isDestroyed() && quickAskWindow.isVisible()) {
      quickAskWindow.hide();
    }
  }

  function toggleQuickAskWindow() {
    if (quickAskWindow && !quickAskWindow.isDestroyed() && quickAskWindow.isVisible()) {
      hideQuickAskWindow();
    } else {
      openQuickAskWindow();
    }
  }

  function isQuickAskSender(event) {
    if (!event || !event.sender) return false;
    const senderWindow = BrowserWindow.fromWebContents(event.sender);
    return !!senderWindow && !senderWindow.isDestroyed() &&
      (senderWindow === quickAskWindow || senderWindow === mainWindow);
  }

  // 浮窗侧的三个通道用**独立门面**收口（名字不与 secureIpc 冲突，便于审计）。
  const quickAskIpc = guardIpc(ipcMain, {
    isTrusted: isQuickAskSender,
    channels: ["quickask:query", "quickask:transfer", "quickask:close"],
  });

  function postToMainWindow(channel, payload) {
    if (!mainWindow || mainWindow.isDestroyed()) return false;
    mainWindow.webContents.send(channel, payload);
    return true;
  }

  function postToQuickAskWindow(channel, payload) {
    if (!quickAskWindow || quickAskWindow.isDestroyed()) return false;
    quickAskWindow.webContents.send(channel, payload);
    return true;
  }

  quickAskIpc.on("quickask:query", (_event, payload) => {
    const requestId = payload && typeof payload.requestId === "string" ? payload.requestId : "";
    const question = payload && typeof payload.question === "string" ? payload.question.slice(0, 2000) : "";
    // UPG-DESK-SELECT-001：检索范围只有两档，白名单化后再转发，别把任意字符串递进主窗口。
    const scope = payload && payload.scope === "current" ? "current" : "all";
    if (!question) return;
    if (!postToMainWindow("quickask:request", { requestId, question, scope })) {
      postToQuickAskWindow("quickask:results", {
        requestId,
        question,
        scope,
        hits: [],
        error: "主窗口尚未就绪，请稍后再试",
      });
    }
  });

  quickAskIpc.on("quickask:transfer", (_event, payload) => {
    const question = payload && typeof payload.question === "string" ? payload.question.slice(0, 2000) : "";
    const hits = payload && Array.isArray(payload.hits) ? payload.hits.slice(0, 8) : [];
    if (!question) return;
    // web 侧 quickAskBridge.ts 监听 quickask:to-main，派发 heming:quickask-transfer 事件。
    postToMainWindow("quickask:to-main", { question, hits });
    hideQuickAskWindow();
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
  });

  quickAskIpc.on("quickask:close", () => hideQuickAskWindow());

  // 主窗口回结果 / 配置快捷键：走常规受信门面，只认主窗口来源。
  secureIpc.on("quickask:results", (_event, payload) => {
    if (!payload || typeof payload !== "object") return;
    postToQuickAskWindow("quickask:results", payload);
  });
  secureIpc.handle("quickask:getShortcut", () => readQuickAskShortcut());
  secureIpc.handle("quickask:setShortcut", (_event, shortcut) => {
    const next = writeQuickAskShortcut(shortcut);
    const ok = registerQuickAskShortcut();
    return { ok, shortcut: next };
  });

  // ── 桌面悬浮岛（形态 B，UPG-ISLAND-P2）────────────────────────────────────
  // 岛只是「镜像」：真源在 web 侧 store/island.ts，经 preload 把脱敏快照推过来；
  // 主进程不判断优先级、不攒队列，只做 显示/穿透/多屏定位/置顶（文档 03 §7.3/§7.4）。
  // 窗口固定 460×360 透明画布：动画不碰 setBounds，避免 DWM 闪烁与混合 DPI 抖动。
  const ISLAND_HTML = path.join(__dirname, "island.html");
  const ISLAND_PRELOAD = path.join(__dirname, "island-preload.js");
  let islandWindow = null;

  function islandWindowOptions() {
    const options = {
      width: ISLAND_CANVAS_WIDTH,
      height: ISLAND_CANVAS_HEIGHT,
      transparent: true,
      frame: false,
      hasShadow: false,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      focusable: false,
      alwaysOnTop: true,
      show: false,
      backgroundColor: "#00000000",
      title: "和鸣 · 灵动岛",
      webPreferences: {
        preload: ISLAND_PRELOAD,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        backgroundThrottling: true,
      },
    };
    if (process.platform === "darwin") options.type = "panel";
    return options;
  }

  function createIslandWindow() {
    const win = new BrowserWindow(islandWindowOptions());
    if (process.platform === "darwin") {
      darwinIsland.applyIslandWindowHooks(win);
    } else {
      try {
        // screen-saver 层级：全屏应用之上也能看到（文档 03 §7.4-1）。
        win.setAlwaysOnTop(true, "screen-saver");
      } catch (error) {
        console.warn("[heming] 灵动岛置顶失败：", (error && error.message) || error);
      }
    }
    try {
      // 默认整窗穿透；只有指针进入可见胶囊时由 island.html 请求临时放行（§7.4-3）。
      win.setIgnoreMouseEvents(true, { forward: true });
    } catch (error) {
      console.warn("[heming] 灵动岛穿透初始化失败：", (error && error.message) || error);
    }
    try {
      win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    } catch {
      // 个别平台/窗口状态不支持，保持默认即可
    }
    win.once("closed", () => {
      if (islandWindow === win) islandWindow = null;
    });
    islandWindow = win;
    return win;
  }

  islandBridge = createIslandBridge({
    getMainWindow: () => mainWindow,
    isSplashVisible: () => !!(splashWindow && !splashWindow.isDestroyed()),
    createIslandWindow,
    loadWindow: (win) => win.loadFile(ISLAND_HTML),
    showInactive: (win) => win.showInactive(),
    hide: (win) => win.hide(),
    isVisible: (win) => win.isVisible(),
    setBounds: (win, bounds) => win.setBounds(bounds),
    setIgnoreMouseEvents: (win, ignore) => win.setIgnoreMouseEvents(ignore, { forward: true }),
    setFocusable: (win, focusable) => win.setFocusable(focusable),
    focusWindow: (win) => win.focus(),
    setContentProtection: (win, enabled) => win.setContentProtection(enabled),
    sendSnapshot: (win, snapshot) => {
      if (win.isDestroyed()) return;
      win.webContents.send("island:snapshot", snapshot);
    },
    sendToMain: (channel, payload) => postToMainWindow(channel, payload),
    focusMainWindow: () => showMainWindowFromTray(),
    getDisplays: () => screen.getAllDisplays(),
    getCursorPoint: () => screen.getCursorScreenPoint(),
    setInterval,
    clearInterval,
    now: () => Date.now(),
    log: (...args) => console.warn(...args),
  });

  // 岛窗侧的三个通道只认岛窗（与 quickAskIpc 同款独立门面，名字不冲突、便于审计）。
  function isIslandSender(event) {
    if (!event || !event.sender) return false;
    const senderWindow = BrowserWindow.fromWebContents(event.sender);
    return !!senderWindow && !senderWindow.isDestroyed() && senderWindow === islandWindow;
  }

  const islandIpc = guardIpc(ipcMain, {
    isTrusted: isIslandSender,
    channels: ["island:set-interactive", "island:action", "island:request-focus"],
  });

  islandIpc.on("island:set-interactive", (_event, payload) => {
    islandBridge.setInteractive(payload === true);
  });
  function showScreenShutterFlash(display) {
    try {
      const firstDisplay = screen.getAllDisplays()[0];
      const area = (display && display.bounds) || (firstDisplay && firstDisplay.bounds);
      if (!area) return;
      const flashWin = new BrowserWindow({
        x: Math.round(area.x),
        y: Math.round(area.y),
        width: Math.round(area.width),
        height: Math.round(area.height),
        frame: false,
        transparent: true,
        resizable: false,
        movable: false,
        focusable: false,
        skipTaskbar: true,
        hasShadow: false,
        alwaysOnTop: true,
        show: false,
        webPreferences: {
          sandbox: true,
          contextIsolation: true,
          nodeIntegration: false,
        },
      });
      flashWin.setIgnoreMouseEvents(true, { forward: true });
      flashWin.setAlwaysOnTop(true, "screen-saver");
      const html = `<!doctype html><html><head><meta charset="utf-8"><style>
        html,body{margin:0;width:100%;height:100%;overflow:hidden;background:transparent;}
        .shutter{position:fixed;inset:0;pointer-events:none;border:3px solid rgba(224,120,95,0.92);box-shadow:inset 0 0 48px rgba(224,120,95,0.28);background:rgba(255,255,255,0.22);animation:flashOut 380ms cubic-bezier(0.22,1,0.36,1) forwards;}
        .tag{position:fixed;top:56px;left:50%;transform:translateX(-50%);padding:4px 12px;border-radius:999px;background:rgba(18,19,22,0.9);color:#f7f6f2;font:500 12px/1.4 "Microsoft YaHei",system-ui,sans-serif;border:1px solid rgba(224,120,95,0.55);animation:tagPop 380ms ease forwards;}
        @keyframes flashOut{0%{opacity:1;}30%{opacity:0.78;background:rgba(255,255,255,0.06);}100%{opacity:0;background:transparent;}}
        @keyframes tagPop{0%{opacity:0;transform:translate(-50%,-6px);}25%{opacity:1;transform:translate(-50%,0);}100%{opacity:0;transform:translate(-50%,-4px);}}
      </style></head><body><div class="shutter"></div><div class="tag">已截屏 · 正在解析屏幕内容</div></body></html>`;
      void flashWin.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`).catch(() => {});
      flashWin.once("ready-to-show", () => {
        if (!flashWin.isDestroyed()) flashWin.showInactive();
      });
      setTimeout(() => {
        if (!flashWin.isDestroyed()) flashWin.destroy();
      }, 420);
    } catch {
      /* 闪光动画失败不影响主流程 */
    }
  }

  async function captureScreenForIsland() {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    let tmpJpg = "";
    try {
      const cursor = screen.getCursorScreenPoint();
      const targetDisplay = screen.getDisplayNearestPoint(cursor);
      // 走 Electron 原生抓屏：不拉 PowerShell/System.Drawing，避免被杀软当作恶意脚本拦截。
      let jpegBuf;
      if (process.platform === "darwin") {
        const captureResult = await darwinScreenCapture.captureWithPermission({
          systemPreferences,
          desktopCapturer,
          display: targetDisplay,
        });
        if (!captureResult.ok) throw new Error(captureResult.message || "截屏失败");
        jpegBuf = captureResult.jpeg;
      } else {
        jpegBuf = await captureScreenJpeg({ desktopCapturer, display: targetDisplay });
      }
      tmpJpg = path.join(os.tmpdir(), `heming-capture-${Date.now()}-${Math.random().toString(36).slice(2, 7)}.jpg`);
      fs.writeFileSync(tmpJpg, jpegBuf);

      // 截屏成功后立刻播放全屏快门闪光动画，明确告知用户已完成截屏
      showScreenShutterFlash(targetDisplay);
      const imageDataUrl = `data:image/jpeg;base64,${jpegBuf.toString("base64")}`;

      let ocrText = "";
      if (nativeBridge && typeof nativeBridge.call === "function") {
        try {
          const ocrRes = await nativeBridge.call("ocr.batch", { paths: [tmpJpg], max_chars: 6000 });
          const results = ocrRes && ocrRes.results && typeof ocrRes.results === "object" ? ocrRes.results : {};
          ocrText = String(results[tmpJpg] || Object.values(results)[0] || "").trim();
        } catch (err) {
          console.warn("[heming] 截屏 OCR 跳过：", (err && err.message) || err);
        }
      }

      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send("island:remote-action", {
          type: "island:screen-capture-result",
          ocrText,
          imageDataUrl,
          capturedAt: Date.now(),
        });
      }
    } catch (err) {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send("island:remote-action", {
          type: "island:screen-capture-result",
          ocrText: "",
          imageDataUrl: "",
          capturedAt: Date.now(),
          error: (err && err.message) || "截屏失败",
        });
      }
    } finally {
      if (tmpJpg) {
        try {
          fs.unlinkSync(tmpJpg);
        } catch {
          /* 忽略临时文件清理失败 */
        }
      }
    }
  }

  islandIpc.on("island:action", (_event, payload) => {
    if (payload && payload.type === "island:screen-capture") {
      islandBridge.setInteractive(false);
      void captureScreenForIsland();
      return;
    }
    const isNavAction = payload && typeof payload.type === "string" && payload.type.startsWith("nav:");
    if (isNavAction && (!mainWindow || mainWindow.isDestroyed())) {
      showMainWindowFromTray();
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.once("did-finish-load", () => {
          islandBridge.receiveAction(payload);
        });
      }
      return;
    }
    islandBridge.receiveAction(payload);
  });
  islandIpc.on("island:request-focus", () => {
    islandBridge.requestFocus();
  });

  // 主窗侧的快照/偏好通道走常规受信门面（只认 mainWindow）。
  secureIpc.on("island:sync-snapshot", (_event, payload) => {
    islandBridge.syncSnapshot(payload);
  });
  secureIpc.on("island:set-preferences", (_event, payload) => {
    islandBridge.setPreferences(payload);
  });
  secureIpc.handle("island:get-preferences", () => islandBridge.getState().preferences);

  /**
   * 主窗焦点状态机接线：主窗失焦/最小化时岛接管显示，回到前台时收回；
   * 主窗关闭时销毁岛窗——否则 window-all-closed 永远不触发，非 macOS 退不出去。
   */
  function attachIslandWindowHooks(win) {
    const refresh = () => islandBridge.refresh();
    win.on("focus", refresh);
    win.on("blur", refresh);
    win.on("minimize", refresh);
    win.on("restore", refresh);
    win.on("hide", refresh);
    win.on("show", refresh);
    islandBridge.start();
  }

  // —— MCP stdio 传输（桌面端才有）——
  // 渲染进程没有 child_process 权限，故由主进程拉起 MCP 服务子进程并用换行分隔的
  // JSON-RPC 通信；渲染层经 preload 的 __mcp_stdio.request 逐条调用。
  const mcpStdio = createStdioBridge({
    spawn: require("node:child_process").spawn,
    log: (line) => console.log(line),
    planSpawn: planStdioSpawn,
  });

  // —— InfoHub 本机进程桥（d.45 信息中枢）——
  // 归档数据只留在本机：主进程用 stdio 拉起 Python 桥，不开端口、不走网络。
  // d.116 起 Python 引擎是**选装**：安装包里不再携带，首次启用时从更新源补下载
  // 官签名包，落到 `<userData>/modules` 后自动拉起。开发态若未安装，退回仓库源码，
  // 避免每次改前端都得先构建模块包。
  // 注意：module-store/package/download 只服务这个 Python 引擎的选装/补下载，
  // 与已下线的 web 模块体系（页面经 app:// 加载）无关。
  let infohubBridge = null;
  let nativeBridge = null;

  // web 模块体系（d.131）已下线：不再有 /api/modules 拉取、模块安装 IPC 与
  // app:// 的 /modules/... 路由——自动化/信息中枢页面改由插件体系的 widget:// 承担。

  const infohubEngine = createInfohubEngine({
    dir: path.join(app.getPath("userData"), "modules"),
    log: (line) => console.log(line),
    broadcast: (payload) => {
      if (!mainWindow || mainWindow.isDestroyed()) return;
      mainWindow.webContents.send("infohub:engine", payload);
    },
  });

  /** 内置 InfoHub 源码目录：打包态指向 resources/infohub，开发态指向仓库 ../infohub。 */
  const bundledEngineDir = () => {
    const dir = resolveInfohubPackageDir({
      isPackaged: app.isPackaged,
      resourcesPath: process.resourcesPath,
      dirname: __dirname,
    });
    return dir && fs.existsSync(dir) ? dir : "";
  };

  /** 引擎目录：已安装的选装/热更引擎优先，否则直接使用随包内置的轻量化引擎。 */
  const infohubEngineDirs = () => {
    const dirs = infohubEngine.dirs();
    if (dirs.packageDir) return dirs;
    const builtin = bundledEngineDir();
    if (builtin) return { packageDir: builtin, libraryDir: "", version: app.isPackaged ? "builtin" : "dev" };
    return { packageDir: "", libraryDir: "", version: "" };
  };

  /** 首次用到某服务时先握手（initialize → notifications/initialized）。 */
  const ensureStdioReady = async (serverId, config) => {
    if (mcpStdio.running().includes(serverId)) return true;
    await mcpStdio.request(serverId, config, "initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "heming", version: "1.0.0" },
    });
    mcpStdio.notify(serverId, config, "notifications/initialized");
    return true;
  };

  secureIpc.handle("mcp:stdio:request", async (_event, payload) => {
    const { serverId, config, method, params, requestId } = payload || {};
    if (typeof serverId !== "string" || !serverId) throw new Error("缺少 serverId");
    if (typeof method !== "string" || !method) throw new Error("缺少 method");
    const fresh = !mcpStdio.running().includes(serverId);
    if (fresh && method !== "initialize") await ensureStdioReady(serverId, config);
    const result = await mcpStdio.request(serverId, config, method, params, {
      ...(Number.isInteger(requestId) && requestId > 0 ? { requestId } : {}),
    });
    if (fresh && method === "initialize") {
      mcpStdio.notify(serverId, config, "notifications/initialized");
    }
    return result;
  });

  // 用户点「中断」：只取消这一条在途请求（发 notifications/cancelled、立刻拒绝），
  // 不杀进程——同一服务上别的调用可能还在跑。
  secureIpc.handle("mcp:stdio:cancel", (_event, payload) => {
    const { serverId, requestId } = payload || {};
    if (typeof serverId !== "string" || !serverId) throw new Error("缺少 serverId");
    if (!Number.isInteger(requestId) || requestId <= 0) throw new Error("缺少 requestId");
    return mcpStdio.cancel(serverId, requestId);
  });

  secureIpc.handle("mcp:stdio:stop", (_event, serverId) => mcpStdio.stop(String(serverId)));

  // sandbox 的 preload 读不到本地 app-version.js，版本号改由这里同步提供。
  // 必须在 createWindow() 之前注册：preload 顶层就会 sendSync 取一次。
  ipcMain.on("app:version", (event) => {
    event.returnValue = appVersion();
  });

  // 必须在 createWindow() 之前注册：preload 顶层就会 sendSync 取一次。
  registerSecretIpc(secureIpc);

  // 选一个本机文件夹当「工作区」（d.147.4.91.11）：只回传绝对路径给渲染层做分组，
  // 不读目录内容、不写任何文件。取消/异常一律 null，让界面按「没选」处理。
  secureIpc.handle("app:getDataRoot", () => ({
    path: DATA_ROOT || app.getPath("userData"),
    isInstallDir: Boolean(DATA_ROOT),
  }));
  secureIpc.handle("app:openDataRoot", async () => {
    const target = DATA_ROOT || app.getPath("userData");
    const err = await shell.openPath(target);
    return !err;
  });

  secureIpc.handle("app:pickDirectory", async (_event, title) => {
    try {
      const options = {
        title: typeof title === "string" && title ? title : "选择工作区文件夹",
        properties: ["openDirectory", "createDirectory"],
      };
      const result = mainWindow ? await dialog.showOpenDialog(mainWindow, options) : await dialog.showOpenDialog(options);
      if (result.canceled || !result.filePaths || !result.filePaths[0]) return null;
      return result.filePaths[0];
    } catch {
      return null;
    }
  });

  // —— 本机运行时探测（d.25 本地包安装）——
  // Registry 的 npm / pypi 服务要在用户机器上拉起 npx / uvx。装之前必须先知道
  // 「这台机器跑不跑得起来」，否则用户只会在连接阶段看到一条莫名其妙的失败。
  // 只回传能力布尔与解析到的路径，不执行任何命令、不写任何东西。
  // PATH 用 buildChildEnv 补全过的那份：与真正 spawn 时的查找范围一致，
  // 不然会出现「探测说没有、启动却成功了」这种自相矛盾的界面。
  // PATH 用 `buildChildEnv(bundledEnv(...))`：内置运行时（包内解释器 + 内置 uv）也算
  // 「本机有」。否则会出现自相矛盾的界面——系统能力明明跑在包内 Python 上，
  // 这里却报「未安装 uv」，用户被提示去装一个根本不需要的东西。
  secureIpc.handle("runtime:probe", () =>
    probeLocalRuntime({ env: buildChildEnv(bundledEnv({ ...process.env })), execPath: process.execPath }),
  );

  // 内置运行时状态（d.147.4.94.11）：只回路径与布尔，不执行命令。
  // 系统能力区据此说清「跑的是包内运行时」还是「退回系统 uvx」——
  // 出问题时用户看到的日志与界面提示要对得上。
  secureIpc.handle("runtime:status", () => runtimeStatus());

  // App Nap 防护：智能体任务与手机中继共用一把引用计数锁。
  secureIpc.on("power:acquire", (_event, nextReason) => {
    if (process.platform === "darwin") darwinPowerSave.acquire(nextReason);
  });
  secureIpc.on("power:release", () => {
    if (process.platform === "darwin") darwinPowerSave.release();
  });
  secureIpc.handle("power:status", () => darwinPowerSave.status());

  // 子进程回收闸（d.50）：`will-quit` 是同步事件，回收却是异步的 —— 旧写法发完
  // dispose 就任由 Electron 退下去，两个桥里 `child.kill()` 只杀直接子进程，
  // Python 的转写/bot 与 MCP 的 npx→node→Chromium 全留在机器上。
  // 这里改成「拦一次 → 等回收 → 再退」，并由 reclaimer 自带硬超闸：
  // 进程杀不动也不能让用户关不掉应用。没有子进程时一律不拦，退出零延迟。
  const reclaimChildren = createChildReclaimer({
    tasks: () => {
      // REQ-023：退出前释放全局快捷键（不额外挂 will-quit，避免破坏 d.50 的回收闸结构）。
      unregisterQuickAskShortcut();
      const list = [];
      // 判据是「有没有活着的或正在回收的子进程」，不是「界面有没有在跑」：
      // 用户几秒前点过停止，回收可能还在后台跑，这时退出照样要等它。
      if (!mcpStdio.idle()) list.push(() => mcpStdio.disposeAll());
      if (infohubBridge && !infohubBridge.idle()) list.push(() => infohubBridge.dispose());
      if (nativeBridge) list.push(() => nativeBridge.dispose());
      // 界面插件窗口与托盘：同步销毁（托盘不销毁会在托盘区留下一个幽灵图标）。
      // 它们不是子进程，但同属「退出前必须收口」的资源；放在这里统一收口，
      // 而不是再挂一个无 event 的 will-quit——那种处理器拦不住退出（见 main.test 的守卫）。
    },
    onQuit: () => app.quit(),
    log: (line) => console.warn(line),
  });
  app.on("will-quit", (event) => reclaimChildren(event));

  /* ------------------------------------------------------- 自动更新 */

  // 延后 require：electron-updater 依赖 electron 的 app 对象，
  // 在模块顶层 require 会在某些测试环境里触发「app未就绪」。
  const { createUpdater } = require("./auto-update");
  const { autoUpdater } = require("electron-updater");

  // 开发态（electron .）不检查更新：那里没有真实安装包，
  // 拉到的 latest.yml 只会指向线上包，调试时看到误导性的提示。
  if (!app.isPackaged) {
    console.log("[heming] 开发模式，跳过自动更新初始化");
  } else {
    // 把 electron-updater 的内部日志接到 console：更新失败时
    // 用户只会看到「没更新」，看不到原因，日志是唯一的排查线索。
    // 不用 electron-log —— 那是额外依赖，而这里只需要输出到已有日志通道。
    autoUpdater.logger = {
      info: (message) => console.log("[updater]", message),
      warn: (message) => console.warn("[updater]", message),
      error: (message) => console.error("[updater]", message),
      debug: (message) => console.debug("[updater]", message),
    };
  }

  const updater = createUpdater({ autoUpdater, app, log: (line) => console.log(line) });

  /** 把状态推给渲染进程（设置区的更新区、启动提示条）。 */
  const pushUpdateState = (state) => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) win.webContents.send("update:state", state);
    }
  };
  updater.subscribe(pushUpdateState);

  secureIpc.handle("update:check", () => updater.check());
  secureIpc.handle("update:download", () => updater.download());
  secureIpc.handle("update:install", () => installUpdate());
  secureIpc.handle("update:state", () => updater.getState());

  /**
   * 应用内「重启并安装」。
   *
   * 优先交给随安装包内置的自绘安装器助手（`resources/updater/setup.exe`）：
   * 它会显示和首次安装一样的窗口，并在应用退出后静默装上已下载的版本。
   * 助手缺失（从旧安装包升级上来、构建时没放进去）或拿不到下载路径时，
   * 回退到 electron-updater 自带的安装流程——任何情况下更新都要能完成。
   */
  function installUpdate() {
    const fallback = () => updater.quitAndInstall();
    if (!app.isPackaged) return fallback();

    const state = updater.getState();
    const installer = typeof updater.getDownloadedInstaller === "function" ? updater.getDownloadedInstaller() : null;
    if (state.status !== "downloaded" || !installer) return fallback();

    // d.203.4.107：交接给安装器之前先查空间。安装器会先删旧程序再解压，
    // 装不下时程序已经没了——2026-11-16 那次「更新后应用打不开」就是这么来的。
    // 空间不够就当场拒绝（状态里带着可直接展示的中文说明）。
    if (typeof updater.checkSpace === "function") {
      const space = updater.checkSpace();
      if (space && space.ok === false) {
        console.warn("[updater] 磁盘空间不足，已取消安装：", space.message);
        return false;
      }
    }

    const helper = helperPath(process.resourcesPath);
    if (!fs.existsSync(helper) || !fs.existsSync(installer)) {
      console.warn("[updater] 更新助手不可用，回退到内置安装流程：", { helper, installer });
      return fallback();
    }

    const plan = buildUpdatePlan({
      installerPath: installer,
      installDir: path.dirname(process.execPath),
      version: state.available ? state.available.version : state.currentVersion,
      currentVersion: state.currentVersion,
      relaunch: true,
    });
    if (!plan) return fallback();

    try {
      const file = planPath(os.tmpdir());
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(plan, null, 2), "utf8");

      const child = require("node:child_process").spawn(helper, [], {
        detached: true,
        stdio: "ignore",
        windowsHide: false,
        env: helperEnv(file),
      });
      child.unref();
      console.log("[updater] 已交给自绘更新助手：", helper);
      // 给助手一点时间把自己的主程序读起来，再退，免得刚启动就撞上目录清理。
      setTimeout(() => app.quit(), 500);
      return true;
    } catch (error) {
      console.error("[updater] 更新助手启动失败，回退到内置安装流程：", error && error.message);
      return fallback();
    }
  }

  // 启动后延迟一小会儿再检查：冷启动时不必和界面抢网络，
  // 也不至于让用户等更新检查才看到首屏。
  setTimeout(() => {
    void updater.check({ silent: true });
    updater.scheduleCheck();
  }, 8_000);

  /**
   * UPG-DESK-SELECT-002：「关于和鸣」不再弹系统 Win32 对话框——主窗里本来就有
   * Editorial Ink 的「关于」页（朱砂小印 + 版本号 + 更新日志）。这里复用界面插件那条
   * 白名单跳页通道（widgets:open-page → App.tsx 的 onOpenPage），主窗自己切页。
   */
  function openAboutInApp() {
    const win = mainWindow;
    if (!win || win.isDestroyed()) return false;
    try {
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
      win.webContents.send("widgets:open-page", { page: "settings", settingsTab: "about" });
      return true;
    } catch {
      // 窗口正在销毁：什么都不做，别在主进程里抛
      return false;
    }
  }

  /**
   * UPG-DESK-SELECT-002：非 macOS 不再挂应用菜单（否则按 Alt 会露出 Win32 的
   * 文件/编辑/视图/窗口/帮助），原来靠菜单加速键的窗口快捷键在这里补回来。
   * 编辑类快捷键（Ctrl+C/V/X/A、撤销）由 Chromium 自己处理，不在此列。
   */
  function bindShellShortcuts(win) {
    win.webContents.on("before-input-event", (event, input) => {
      if (input.type !== "keyDown") return;
      const key = (input.key || "").toLowerCase();
      const ctrl = input.control === true;
      if (key === "f11") {
        event.preventDefault();
        win.setFullScreen(!win.isFullScreen());
        return;
      }
      if (app.isPackaged) return;
      if (key === "f12" || (ctrl && input.shift === true && key === "i")) {
        event.preventDefault();
        win.webContents.toggleDevTools();
      } else if (ctrl && key === "r") {
        event.preventDefault();
        win.webContents.reload();
      }
    });
  }

  function setupMenu() {
    const isDev = !app.isPackaged;
    if (process.platform === "darwin") {
      Menu.setApplicationMenu(Menu.buildFromTemplate(darwinMenu.buildAppMenuTemplate({
        appName: "和鸣",
        isDev,
        onAbout: openAboutInApp,
      })));
      return;
    }
    const template = [];

    // macOS 归属菜单（简化：关于 + 退出）；Windows 不需要
    if (process.platform === "darwin") {
      template.push({
        label: "和鸣",
        submenu: [
          { label: "关于和鸣", click: () => openAboutInApp() },
          { type: "separator" },
          { role: "quit", label: "退出和鸣" },
        ],
      });
    }

    template.push(
      {
        label: "文件",
        submenu: [{ role: "quit", label: "退出" }],
      },
      {
        label: "编辑",
        submenu: [
          { role: "undo", label: "撤销" },
          { role: "redo", label: "重做" },
          { type: "separator" },
          { role: "cut", label: "剪切" },
          { role: "copy", label: "复制" },
          { role: "paste", label: "粘贴" },
          { type: "separator" },
          { role: "selectAll", label: "全选" },
        ],
      },
      {
        label: "视图",
        submenu: [
          { role: "reload", label: "重新加载" },
          { type: "separator" },
          { role: "zoomIn", label: "放大" },
          { role: "zoomOut", label: "缩小" },
          { role: "resetZoom", label: "恢复缩放" },
          { type: "separator" },
          // 开发者工具仅 dev 模式可见（生产隐藏）
          ...(isDev
            ? [
                { role: "toggleDevTools", label: "开发者工具" },
                { type: "separator" },
              ]
            : []),
          { role: "togglefullscreen", label: "全屏" },
        ],
      },
      {
        label: "窗口",
        submenu: [
          { role: "minimize", label: "最小化" },
          {
            label: "缩放",
            click: (menuItem, browserWindow) => {
              if (!browserWindow) return;
              if (browserWindow.isMaximized()) browserWindow.unmaximize();
              else browserWindow.maximize();
            },
          },
          { role: "close", label: "关闭" },
        ],
      },
      {
        label: "帮助",
        submenu: [
          {
            label: "关于和鸣",
            click: () => {
              openAboutInApp();
            },
          },
        ],
      }
    );

    // UPG-DESK-SELECT-002：Windows/Linux 上不挂应用菜单——旧版按 Alt 会把 Win32 的
    // 「文件/编辑/视图/窗口/帮助」盖在自绘 40px 标题栏上（macOS 的菜单栏在系统顶栏，
    // 不存在这个问题，保留）。菜单去掉后窗口快捷键由 bindShellShortcuts 补。
    if (process.platform !== "darwin") {
      Menu.setApplicationMenu(null);
      return;
    }
    Menu.setApplicationMenu(Menu.buildFromTemplate(template));
  }

  console.log("[heming] 版本", appVersion());
  // CSP 灰度模式：off / report（默认）/ enforce。report 期违例会写 ~/Heming/logs/csp-report.log
  console.log("[heming] CSP 模式", cspMode());

function showMainWindowFromTray() {
  if (!mainWindow || mainWindow.isDestroyed()) {
    createWindow();
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  if (typeof mainWindow.moveTop === "function") mainWindow.moveTop();
  mainWindow.focus();
  if (islandBridge) islandBridge.refresh();
}

function requestQuickCreateCardFromTray() {
  showMainWindowFromTray();
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const send = () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    mainWindow.webContents.send("heming:quick-create-card");
  };
  if (mainWindow.webContents.isLoading()) mainWindow.webContents.once("did-finish-load", send);
  else send();
}

function setupApplicationTray() {
  if (appTray) return appTray;
  try {
    const icon = nativeImage.createFromPath(path.join(__dirname, "assets", "widget-tray.png"));
    appTray = new Tray(icon.isEmpty() ? undefined : icon.resize({ width: 16, height: 16 }));
    appTray.setToolTip("和鸣 · 个人看板（默认）");
    appTray.on("click", showMainWindowFromTray);
    const preferences = islandBridge.getState().preferences || {};
    const setIslandMode = (desktopMode) => {
      const current = islandBridge.getState().preferences || {};
      islandBridge.setPreferences({ ...current, desktopMode, showWhenDormant: true });
    };
    appTray.setContextMenu(Menu.buildFromTemplate([
      { label: "显示主工作台", click: showMainWindowFromTray },
      { label: "快速记一张卡", click: requestQuickCreateCardFromTray },
      { type: "separator" },
      { label: "灵动岛：最小化/托盘时桌面顶置", type: "radio", checked: preferences.desktopMode !== "off", click: () => setIslandMode("auto-handoff") },
      { label: "关闭桌面灵动岛", type: "radio", checked: preferences.desktopMode === "off", click: () => setIslandMode("off") },
      { type: "separator" },
      {
        label: "退出和鸣",
        click: () => {
          isQuitting = true;
          app.quit();
        },
      },
    ]));
    return appTray;
  } catch (error) {
    console.warn("[heming] 系统托盘创建失败：", (error && error.message) || error);
    appTray = null;
    return null;
  }
}
app.whenReady().then(() => {
    // 自定义协议处理器须在创建窗口之前装好，否则首次 loadURL 会拿到空响应
    // 自定义协议处理器须在创建窗口之前装好，否则首次 loadURL 会拿到空响应
    installAppProtocol();
    if (dataWikiRoot) {
      void ensureStandardVault(dataWikiRoot).catch((err) => {
        console.warn("[heming] 初始化默认知识库结构失败：", (err && err.message) || err);
      });
    }
    setupMenu();
    // 个人知识库文件桥（卡帕西 LLM Wiki 标准）：必须在窗口创建前注册
    registerWikiIpc(secureIpc);
    // 原生知识库（多库 vault，d.114）：注册表在 ~/Heming/vaults.json，根只来自系统目录对话框。
    // 首次启动会把既有 ~/Heming/wiki 自动登记为「和鸣知识库」（不移动文件）。
    registerVaultIpc(secureIpc, {
      dialog,
      shell,
      getMainWindow: () => mainWindow,
    });
    // 图表导出桥：把生成的图表写到 ~/Heming/charts
    registerChartIpc(secureIpc);
    // 记忆导出文件桥（d.35）：把记忆 JSON 写到 ~/Heming/exports
    registerExportIpc(secureIpc);
    // 文件编辑桥（d.55 · file_patch）：只在用户显式添加的可写根内读写。
    // 只接受**主窗口**的调用——桌宠窗口等其它渲染进程不能经这里改用户文件；
    // 路径判定、软链/硬链拒绝、上限与 tmp+rename 原子写都在 file-fs.js 里兜底。
    registerFileIpc(ipcMain, {
      dialog,
      getMainWindow: () => mainWindow,
      // 未分组会话的默认工作区：桌面端固定给 ~/文档/和鸣，主进程建目录后把路径下发；
      // 渲染层只能拿到这一个路径，不能指定别处（file-fs.js 的 file:default-root 不接受参数）。
      defaultRootDir: path.join(DATA_ROOT || app.getPath("userData"), "files"),
      // 写入备份目录（d.170）：撤销上一次写入靠它。放 userData 下而不是工作区里——
      // 备份是应用自己的账，不该出现在用户的文件树里（也避免被 file_glob 当成源文件）。
      backupDir: path.join(app.getPath("userData"), "backups"),
      // 「在文件夹里显示」（d.234）：只用来让系统高亮已授权根里的路径。
      shell,
      isTrustedSender: (event) => {
        if (!mainWindow) return false;
        return BrowserWindow.fromWebContents(event.sender) === mainWindow;
      },
      // Worktree 沙箱的状态目录（G5）：放 userData 而不是系统临时目录——临时目录会被
      // 系统清理，一旦清掉「有未合并改动的窄工作树」就再也找不回来了。
      worktreeStateDir: path.join(app.getPath("userData"), "worktrees"),
    });
    // 启动恢复 + GC（G5）：上次退出时遗留的 Worktree 会话在这里接回来——干净/目录已失的
    // 自动回收，有未合并改动的重新出现在「工作树」列表里等用户合入或丢弃。
    // 失败只记日志：回收是附加动作，绝不能因为它没做成就让应用起不来。
    void hydrateAndGcWorktrees({ stateDir: path.join(app.getPath("userData"), "worktrees") }).then(
      (result) => {
        if (result.cleaned.length || result.errors?.length) {
          console.log(
            `[worktree] 启动回收：清理 ${result.cleaned.length} 个，恢复 ${result.worktrees.length} 个待处理`,
          );
        }
      },
      (error) => console.warn("[worktree] 启动回收失败（不影响使用）：", error?.message || error),
    );
    // 本机命令桥（d.164 · run_command）：能做的事没有边界，因此与文件桥分开一个通道、
    // 只认主窗口、工作目录必须落在可写根内；超时/输出上限/杀进程树在 shell-run.js 里。
    // 每条命令仍然要过渲染层的 HITL 确认（run_command 的风险等级是 danger，不会被「记住允许」）。
    registerShellIpc(ipcMain, {
      isTrustedSender: (event) => {
        if (!mainWindow) return false;
        return BrowserWindow.fromWebContents(event.sender) === mainWindow;
      },
    });
    // 本机密钥信封桥（d.36）：preload 在页面加载时用 sendSync 问可用性，
    // 所以必须早于 createWindow()。
        // P1 加密 SessionLog：复用 secret-store 的 safeStorage 异步加解密，
    // 密文 JSONL 落在 userData/sessions/<threadId>/session.v1.jsonl；
    // 只经 secureIpc 暴露给主窗口，渲染层拿不到文件根路径，内容永远是密文落盘。
    registerSessionLogIpc(secureIpc, {
      rootDir: path.join(app.getPath("userData"), "sessions"),
      encrypt: encryptAsync,
      decrypt: decryptAsync,
    });
    // 工作流 HTTP 桥（d.87）：渲染层 fetch 受 CORS 限制，由主进程代发给
    // 工作流「HTTP 请求」节点；只放行 http/https，响应体 20MB 上限。
    registerWorkflowHttpIpc(secureIpc);
    // 系统通知桥（d.39）：消息提醒只在窗口不在前台时由渲染层请求；
    // 点击通知显式聚焦主窗口（桌宠窗口不能截走通知跳转）。
    registerNotifyIpc(secureIpc, {
      Notification,
      getMainWindow: () => mainWindow,
      // 任一应用窗口在前台（含桌宠窗口）就不弹系统通知。
      getFocusedWindow: () => BrowserWindow.getFocusedWindow(),
    });
    nativeBridge = createNativeBridge({
      isPackaged: app.isPackaged,
      resourcesPath: process.resourcesPath,
    });
    secureIpc.handle("native:call", (_event, req) => {
      const safe = req && typeof req === "object" ? req : {};
      return nativeBridge.call(safe.method, safe.params);
    });
    // 信息中枢（d.45）：优先直连 Rust heming-native.exe（1.64MB 零 Python 依赖），必要时回落 Python 桥。
    infohubBridge = createInfohubBridge({
      spawn: require("node:child_process").spawn,
      log: (line) => console.log(line),
      packageDir: () => infohubEngineDirs().packageDir,
      libraryDir: () => infohubEngineDirs().libraryDir,
      // 默认归档目录跟着数据根走：打包版是 `<安装目录>/data/infohub`，
      // 开发态回落到 userData；不再默认写到 `~/Heming/infohub`。
      defaultHome: resolveDefaultHome(DATA_ROOT || app.getPath("userData")),
      bundledPythonPath: bundledPython(),
      nativeBridge,
    });
    infohubBridge.onEvent((event) => {
      for (const win of BrowserWindow.getAllWindows()) {
        if (!win.isDestroyed()) win.webContents.send("infohub:event", event);
      }
    });
    registerInfohubIpc(secureIpc, {
      bridge: infohubBridge,
      dialog,
      windowFromEvent: (event) => BrowserWindow.fromWebContents(event.sender),
    });
    // 内置或选装引擎：只要随包内置引擎存在即直接就绪，无需用户联网下载。
    secureIpc.handle("infohub:engine-info", () => {
      const base = infohubEngine.info();
      if (base.installed) return base;
      const builtin = bundledEngineDir();
      if (builtin) return { ...base, installed: true, version: app.isPackaged ? "builtin" : "dev" };
      return base;
    });
    secureIpc.handle("infohub:engine-ensure", async (_event, payload) => {
      if (!infohubEngine.info().installed && bundledEngineDir()) {
        return {
          ...infohubEngine.info(),
          installed: true,
          version: app.isPackaged ? "builtin" : "dev",
          updated: false,
        };
      }
      const requested = payload && typeof payload === "object" ? payload.version : undefined;
      const result = await infohubEngine.ensure(requested);
      if (result.updated) infohubBridge?.stop({ killDelayMs: 0, silent: true });
      return result;
    });
    const timetableBrowser = registerTimetableBrowserIpc({
      ipcMain,
      secureIpc,
      guardIpc,
      BrowserWindow,
      WebContentsView,
      getMainWindow: () => mainWindow,
    });
    createWindow();
    setupApplicationTray();

    // 桌面悬浮岛（形态 B）：多屏/分辨率变化时重新取工作区并钳制画布位置（§7.4-2）。
    for (const islandDisplayEvent of ["display-metrics-changed", "display-added", "display-removed"]) {
      screen.on(islandDisplayEvent, () => islandBridge.handleDisplaysChanged());
    }

    // REQ-023：app.ready 之后才能注册全局快捷键；冲突已在注册函数内部吞掉并记日志。
    registerQuickAskShortcut();
    registerCapsuleShortcut();

    // REQ-005：只有跟随系统的主题需要响应 OS 明暗切换；显式 light/dark 不受影响。
    nativeTheme.on("updated", () => {
      if (currentTheme === "system") applyThemeToWindows();
    });

    // ── 界面插件宿主（d.98：桌宠已拆成 heming.pet 插件）──
    app.on("before-quit", () => {
      if (process.platform === "darwin") darwinPowerSave.releaseAll();
      isQuitting = true;
      timetableBrowser.close();
      islandBridge.stop();
      islandBridge.destroy();
      if (appTray) {
        try { appTray.destroy(); } catch { /* 退出阶段托盘可能已被系统回收 */ }
        appTray = null;
      }
    });

    app.on("activate", () => {
      if (!mainWindow || mainWindow.isDestroyed()) createWindow();
      else showMainWindowFromTray();
    });
  });

  app.on("window-all-closed", () => {
    if (isQuitting || !appTray) {
      if (process.platform !== "darwin") app.quit();
    }
  });
}
