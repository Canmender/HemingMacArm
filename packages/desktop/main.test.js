"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {
  shouldShowSplash,
  splashWindowOptions,
  splashCloseDelayMs,
  isFatalLoadFailure,
  VIDEO_MS,
  GAP_MS,
  WAVE_MS,
  BOOT_TOTAL_MS,
  LOAD_WATCHDOG_MS,
} = require("./splash-config");

// 直接引用生产代码（splash-config.js 由 main.js require），避免平行实现。
const mainSrc = fs.readFileSync(path.join(__dirname, "main.js"), "utf8");

// 剥掉注释后的源码：下面这些断言靠「字符串首次出现的位置」判断接线顺序，
// 而注释里只要提到 app.whenReady( 就会污染这个位置判断（main.js 里没有正则字面量，
// 所以按行剥注释是安全的）。断言的是**代码**，注释说什么不算。
const mainCode = mainSrc
  .replace(/\/\*[\s\S]*?\*\//g, "")
  .split(/\r?\n/)
  .filter((line) => !/^\s*\/\//.test(line))
  .join("\n");

test("默认环境显示 splash", () => {
  assert.equal(shouldShowSplash({}), true);
  assert.equal(shouldShowSplash(undefined), true);
  assert.equal(shouldShowSplash({ HEMING_NO_SPLASH: "0" }), true);
});

test("HEMING_NO_SPLASH=1 时不显示 splash", () => {
  assert.equal(shouldShowSplash({ HEMING_NO_SPLASH: "1" }), false);
});

test("splash 窗口配置：无边框真全屏置顶 + 实心底板（避免 Windows transparent 破坏全屏）", () => {
  const cfg = splashWindowOptions({ width: 1920, height: 1080 });
  // 无边框真全屏置顶，实心暖纸底板（不再用 transparent:true）
  assert.equal(cfg.frame, false);
  assert.equal(cfg.fullscreen, true);
  assert.equal(cfg.transparent, false);
  assert.equal(cfg.alwaysOnTop, true);
  assert.equal(cfg.skipTaskbar, true);
  // 铺满主显示器完整 bounds
  assert.equal(cfg.width, 1920);
  assert.equal(cfg.height, 1080);
  // 先隐藏创建，避免白屏闪烁；底色跟随暖纸
  assert.equal(cfg.show, false);
  assert.equal(cfg.backgroundColor, "#fefefe");
  // 关掉后台节流：splash 是覆盖全屏的 alwaysOnTop 窗口，开启节流会让它的
  // rAF/定时器被暂停，粒子聚拢动画卡死
  assert.equal(cfg.webPreferences.backgroundThrottling, false);
});

test("多显示器：主屏不在原点时使用 workArea 的 x/y", () => {
  // 主屏位于右侧副屏（非 0,0 原点）
  const cfg = splashWindowOptions({ x: 1920, y: 0, width: 1920, height: 1040 });
  assert.equal(cfg.x, 1920);
  assert.equal(cfg.y, 0);
  assert.equal(cfg.width, 1920);
  assert.equal(cfg.height, 1040);
});

// ── 启动动画时间轴：新开屏 MP4 必须完整播放 10 秒，不做压缩 ──
test("启动动画完整播放前 5s 视频，结束后直接收尾", () => {
  assert.equal(VIDEO_MS, 5000);
  assert.equal(GAP_MS, 0);
  assert.equal(WAVE_MS, 1300);
  assert.equal(BOOT_TOTAL_MS, 5000);
});

test("加载看门狗硬上限 12s（视频/页面均无事件时兜底收掉 splash）", () => {
  assert.equal(LOAD_WATCHDOG_MS, 12000);
});

test("云端极快加载不截断 5s 开屏：只按视频真实结束收尾", () => {
  assert.equal(splashCloseDelayMs(86), 5000 - 86);
  for (const elapsed of [0, 1, 50, 300, 600, 900, 1100]) {
    assert.equal(elapsed + splashCloseDelayMs(elapsed), VIDEO_MS, `elapsed=${elapsed}`);
  }
  assert.equal(splashCloseDelayMs(5000), 200);
  assert.equal(splashCloseDelayMs(-100), VIDEO_MS);
  assert.equal(splashCloseDelayMs(NaN), VIDEO_MS);
});
// ── did-fail-load 判定：子 frame 与 ERR_ABORTED 都不算主页面失败 ──
test("isFatalLoadFailure：主 frame 的普通错误码才算加载失败", () => {
  assert.equal(isFatalLoadFailure(-105, true), true); // ERR_NAME_NOT_RESOLVED
  assert.equal(isFatalLoadFailure(-102, true), true); // ERR_CONNECTION_REFUSED
});

test("isFatalLoadFailure：子 frame 失败不算（不打断启动动画）", () => {
  assert.equal(isFatalLoadFailure(-105, false), false);
  assert.equal(isFatalLoadFailure(-102, false), false);
});

test("isFatalLoadFailure：ERR_ABORTED(-3) 不算失败（导航被主动取消）", () => {
  assert.equal(isFatalLoadFailure(-3, true), false);
});

// ── main.js 接线不变量（无法在 Node 里起 Electron，用源码断言钉住无行为接缝的两处）──
// 关闭时机 / 启动信号 / 失败兜底 / 看门狗 / 主窗口关闭等行为在 splash-lifecycle.test.js
// 用假窗口真实驱动，不在这里做字符串断言。
test("main.js：有启动动画时主窗口 show:false（避免先闪白底主窗口）", () => {
  assert.ok(mainCode.includes("show: !withSplash"));
});

test("main.js：splash 覆盖主窗口所在显示器（多显示器）", () => {
  assert.ok(mainCode.includes("screen.getDisplayMatching(mainWin.getBounds())"));
  assert.ok(!mainCode.includes("screen.getPrimaryDisplay()"));
});

// 主窗口在启动动画期间被 splash 全覆盖，Chromium 会判定其被遮挡；开着节流则 web 端
// BootWave 的 rAF/定时器一起被暂停 → 揭示推不动、白遮罩永久盖住界面（真机复现过）。
test("main.js：主窗口关闭后台节流（遮挡时 rAF/定时器不被暂停）", () => {
  const m = mainCode.match(/webPreferences:\s*\{[\s\S]*?\n {6}\}/);
  assert.ok(m, "未找到主窗口 webPreferences");
  assert.ok(
    m[0].includes("backgroundThrottling: false"),
    "主窗口 webPreferences 必须含 backgroundThrottling: false"
  );
});

// ── 启动默认最大化 ──
test("main.js：主窗口创建后 maximize()（铺满屏幕但保留标题栏与窗口控件）", () => {
  assert.ok(mainCode.includes("win.maximize()"), "启动应最大化主窗口");
  // 不用 fullscreen：真全屏会把自定义标题栏与原生窗口控件一起隐藏
  assert.ok(!/fullscreen:\s*true/.test(mainCode), "不应使用 fullscreen:true");
});

// 最大化时 getBounds() 返回屏幕尺寸，直接落盘会把用户偏好的窗口尺寸覆盖掉；
// 必须用 getNormalBounds() 取还原态尺寸，最大化/还原往返才正确。
test("main.js：窗口尺寸落盘用 getNormalBounds（最大化时不覆盖用户偏好尺寸）", () => {
  const saveCalls = [...mainCode.matchAll(/saveWindowState\(windowStateFile\(\),\s*win\.(\w+)\(\)\)/g)].map(
    (m) => m[1]
  );
  assert.ok(saveCalls.length >= 2, `应有多处落盘（debounce + close），实际 ${saveCalls.length}`);
  assert.ok(
    saveCalls.every((fn) => fn === "getNormalBounds"),
    `所有落盘都必须用 getNormalBounds，实际：${saveCalls.join(", ")}`
  );
});

test("main.js：splash 定位仍需要 getBounds（取当前屏幕，不是还原态）", () => {
  // 上面的断言只约束落盘路径；getDisplayMatching 用 getBounds 是对的（要当前实际位置）
  assert.ok(mainCode.includes("screen.getDisplayMatching(mainWin.getBounds())"));
});

// ── 本地包安装的运行时接线（d.25）──
test("main.js：stdio 桥接注入 planSpawn，并暴露 runtime:probe / runtime:status", () => {
  assert.ok(mainCode.includes("buildChildEnv(bundledEnv("), "探测用的 PATH 要经过 bundledEnv：内置解释器也算本机有");
  assert.ok(mainCode.includes('secureIpc.handle("runtime:status"'), "内置运行时状态要经来源守卫注册（否则渲染层拿不到）");
  assert.ok(mainCode.includes("planSpawn: planStdioSpawn"), "spawn 前必须翻译逻辑命令（Windows 的 npx 是 .cmd）");
  assert.ok(mainCode.includes('secureIpc.handle("runtime:probe"'), "渲染层要能探测本机运行时（经来源守卫注册）");
  // 探测用的 PATH 必须与真正 spawn 时一致，否则界面说「没有」而启动成功（或反之）
  assert.ok(/probeLocalRuntime\(\{[\s\S]{0,120}buildChildEnv\(/.test(mainCode), "探测应使用补全后的 PATH");
  // shell:false 的约束在 mcp-stdio 里，main.js 不允许出现 shell:true
  assert.ok(!/shell:\s*true/.test(mainCode), "禁止任何 shell:true");
});

// ── 内置运行时状态（d.147.4.94.11「内置运行时自包含」）──
test("main.js：runtime:status 进 TRUSTED_CHANNELS，处理器回带 note 的状态快照", () => {
  const trusted = mainCode.match(/const TRUSTED_CHANNELS = \[([\s\S]*?)\];/);
  assert.ok(trusted, "main.js 必须有 TRUSTED_CHANNELS 清单");
  assert.ok(trusted[1].includes('"runtime:status"'), "runtime:status 只认主窗口（进受信清单）");
  assert.ok(mainCode.includes('secureIpc.handle("runtime:status"'), "runtime:status 经 secureIpc 注册");
  assert.ok(
    mainCode.includes('require("./bundled-runtime")'),
    "状态必须来自 bundled-runtime，别在主进程再算一份路径",
  );

  // 处理器直接回 runtimeStatus()：字段与给用户看的 note 都要带上
  const { runtimeStatus } = require("./bundled-runtime");
  const status = runtimeStatus();
  for (const key of ["bundled", "depsReady", "python", "uv", "runtimeDir", "note"]) {
    assert.ok(key in status, `状态快照应含 ${key}`);
  }
  assert.equal(typeof status.note, "string");
  assert.ok(status.note.length > 0, "note 是要直接显示给用户的");
});

test("main.js：子进程回收走 will-quit 闸，不再同步 dispose（d.50）", () => {
  assert.ok(mainCode.includes('require("./child-kill")'), "回收逻辑必须来自 child-kill，别在 main.js 里再写一遍");
  assert.ok(mainCode.includes("createChildReclaimer"), "will-quit 必须经回收闸：dispose 是异步的，同步放行就是孤儿");
  assert.ok(
    /app\.on\("will-quit",\s*\(event\)\s*=>\s*reclaimChildren\(event\)\)/.test(mainCode),
    "will-quit 处理器要接住 event（preventDefault 是拦下来的唯一手段）",
  );
  assert.ok(
    !/app\.on\("will-quit",\s*\(\)\s*=>/.test(mainCode),
    "禁止无 event 的 will-quit：拦不住退出，dispose 的 Promise 会被丢掉",
  );
  // 判据是 idle（含在途回收），不是 running —— 刚点过停止就退出的场景要覆盖
  assert.ok(mainCode.includes("!mcpStdio.idle()"), "MCP 侧按 idle 判要不要拦退出");
  assert.ok(mainCode.includes("infohubBridge.idle()"), "InfoHub 侧按 idle 判要不要拦退出");
});

// 减弱动态偏好只有渲染进程能查到（matchMedia）；查到后回填给生命周期收紧关闭时机，
// 否则这类用户要对着静止画面等满 1.35s 可见地板。
test("main.js：查询减弱动态偏好并回填给 splash 生命周期", () => {
  assert.ok(
    mainCode.includes("prefers-reduced-motion"),
    "main.js 应向 splash 渲染进程查询 prefers-reduced-motion"
  );
  assert.ok(
    /lifecycle\.setReducedMotion\(/.test(mainCode),
    "查到后必须回填 setReducedMotion，否则查询没有意义"
  );
});

// ── web 界面嵌入（app:// 本地加载） ──

test("main.js：app:// 注册为 privileged + secure（E2E 依赖安全上下文）", () => {
  const m = mainCode.match(/registerSchemesAsPrivileged\(\[[\s\S]*?\]\)/);
  assert.ok(m, "未找到 registerSchemesAsPrivileged 调用");
  assert.ok(m[0].includes('scheme: EMBEDDED_SCHEME'), "注册的应是 EMBEDDED_SCHEME");
  assert.ok(m[0].includes("secure: true"), "必须 secure: true，否则 crypto.subtle 不可用、E2E 失效");
  assert.ok(!m[0].includes("allowRunningInsecureContent"), "不应放宽任何安全开关");
});

test("main.js：scheme 注册在 app ready 之前（否则拿不到 secure 语义）", () => {
  const reg = mainCode.indexOf("registerSchemesAsPrivileged(");
  const ready = mainCode.indexOf("app.whenReady(");
  assert.ok(reg > 0 && ready > 0);
  assert.ok(reg < ready, "registerSchemesAsPrivileged 必须出现在 app.whenReady 之前");
});

test("main.js：地址优先级为 dev > 显式远程 > 嵌入式 > 兜底远程", () => {
  const fn = mainCode.match(/function resolveAppUrl\(env\) \{[\s\S]*?\n\}/);
  assert.ok(fn, "未找到 resolveAppUrl");
  const body = fn[0];
  const iDev = body.indexOf("HEMING_DEV_URL");
  const iWeb = body.indexOf("HEMING_WEB_URL");
  const iEmbed = body.indexOf("hasEmbeddedWeb()");
  const iDefault = body.indexOf("APP_DEFAULT_URL");
  assert.ok(iDev > 0 && iWeb > iDev && iEmbed > iWeb && iDefault > iEmbed,
    "优先级顺序应为 HEMING_DEV_URL > HEMING_WEB_URL > hasEmbeddedWeb() > APP_DEFAULT_URL");
});

test("main.js：嵌入产物缺失时退回远程（老包/构建异常不至于打不开）", () => {
  assert.ok(mainCode.includes("hasEmbeddedWeb()"), "应存在嵌入产物可用性判定");
  assert.ok(/hasEmbeddedWeb\(\)\s*\)\s*return EMBEDDED_URL/.test(mainCode) ||
    /if \(hasEmbeddedWeb\(\)\) return EMBEDDED_URL/.test(mainCode),
    "只有产物存在时才用 app:// 地址");
});

test("main.js：导航白名单放行 app://（originOf 对自定义 scheme 会得到 null，必须按前缀判）", () => {
  assert.ok(mainCode.includes("EMBEDDED_ORIGIN + \"/\""), "应按前缀判定嵌入式源");
});

test("main.js：导航白名单不放行任何不透明 origin（file/data/widget/about/blob 会放行到根外）", () => {
  const { originOf, APP_DEFAULT_URL } = require("./secure-origins");
  const fn = mainCode.match(/function isAllowedNavigation\(url, appUrl\) \{[\s\S]*?\n\}/);
  assert.ok(fn, "未找到 isAllowedNavigation");
  const allow = new Function("originOf", "EMBEDDED_ORIGIN", "APP_DEFAULT_URL",
    `${fn[0]}\nreturn isAllowedNavigation;`)(originOf, "app://heming", APP_DEFAULT_URL);
  const app = "app://heming/index.html";
  assert.equal(allow(app, app), true);
  assert.equal(allow("app://heming/foo/bar", app), true);
  // 关键回归：originOf 对这些 URL 返回字面量 "null"，若只判 truthy 就会全部放行。
  for (const url of ["file:///C:/Windows/win.ini", "data:text/html,<h1>pwn</h1>",
    "widget://any-id/index.html", "about:blank", "blob:app://heming/x", "https://evil.com"]) {
    assert.equal(allow(url, app), false, `内嵌模式下不应放行 ${url}`);
  }
  const remote = "http://47.92.39.184/";
  assert.equal(allow("http://47.92.39.184/index.html", remote), true);
  assert.equal(allow("http://localhost:5173/", remote), true);
  assert.equal(allow("data:text/html,x", remote), false);
});

test("main.js：系统浏览器白名单不放行 app://（否则页面链接会把自己导航走）", () => {
  const fn = mainCode.match(/function isSafeExternalUrl\(url\) \{[\s\S]*?\n\}/);
  assert.ok(fn, "未找到 isSafeExternalUrl");
  assert.ok(!fn[0].includes("app:"), "isSafeExternalUrl 只应放行 http/https/mailto");
});

test("main.js：协议处理器在创建窗口之前装好", () => {
  const install = mainCode.indexOf("installAppProtocol(");
  const create = mainCode.indexOf("createWindow();", mainCode.indexOf("app.whenReady("));
  assert.ok(install > 0 && create > 0);
  assert.ok(install < create, "installAppProtocol 必须在 createWindow 之前调用");
});

// ── 崩溃兜底（d.30 · P0-4）──
// 此前主进程零兜底：抛未捕获异常直接静默退出，用户只看到「应用莫名其妙没了」，
// 而本机没有任何日志可查。这几条钉住「装上了、装在早处、且不再自己拉 ICE」。
test("main.js：装上崩溃兜底，且在 app.whenReady 之前（启动早期抛也要留日志）", () => {
  assert.ok(mainCode.includes('require("./crash-log")'), "主进程必须接上 crash-log 模块");
  assert.ok(mainCode.includes("installCrashHandlers("), "必须装 uncaughtException / unhandledRejection 兜底");
  const install = mainCode.indexOf("installCrashHandlers(");
  const ready = mainCode.indexOf("app.whenReady(");
  assert.ok(install > 0 && ready > 0);
  assert.ok(install < ready, "崩溃兜底必须在 app.whenReady 之前装上");
});

test("main.js：渲染进程崩溃接兜底（写日志 + 只重载一次）", () => {
  assert.ok(
    mainCode.includes('attachRenderCrashRecovery(win.webContents'),
    "主窗口 webContents 必须接渲染崩溃兜底"
  );
});

test("main.js：语音通话整套桥已移除（ICE / 最小化 / 通话通知）", () => {
  assert.ok(!/iceBase/.test(mainCode), "主进程不应再有 iceBase 变量");
  assert.ok(!/\/api\/ice-servers/.test(mainCode), "主进程不应再请求 /api/ice-servers");
  assert.ok(!/HEMING_API_BASE/.test(mainCode), "主进程不应再有 HEMING_API_BASE 分支");
  assert.ok(!/voice-call/.test(mainCode), "主进程不应再有 voice-call IPC");
  const preloadSrc = fs.readFileSync(path.join(__dirname, "preload.js"), "utf8");
  assert.ok(!preloadSrc.includes("__heming_ice_servers_get"), "preload 不应再暴露 ICE");
  assert.ok(!preloadSrc.includes("__heming_voice_call"), "preload 不应再暴露通话桥");
});

// ── 本机密钥信封桥（d.36）──
test("密钥信封桥在 createWindow 之前注册（preload 用 sendSync 问可用性）", () => {
  const reg = mainCode.indexOf("registerSecretIpc(secureIpc)");
  const create = mainCode.indexOf("createWindow();"); // 带分号：避开函数定义的 `function createWindow() {`
  assert.ok(reg > 0, "main.js 应注册 secret IPC（经来源守卫）");
  assert.ok(create > 0, "main.js 应调用 createWindow()");
  assert.ok(reg < create, "注册必须早于窗口创建");
});

// ── 系统通知桥（d.39）──
test("main.js：接上系统通知桥，保持主窗口引用并用它聚焦", () => {
  assert.ok(mainCode.includes('require("./notify-bridge")'), "主进程必须接上 notify-bridge");
  assert.ok(mainCode.includes("registerNotifyIpc(secureIpc"), "必须注册 notify IPC（经来源守卫）");
  assert.ok(mainCode.includes("mainWindow = win"), "createWindow 后必须记住主窗口");
  assert.ok(
    /registerNotifyIpc\(secureIpc,\s*\{[\s\S]{0,80}getMainWindow:\s*\(\)\s*=>\s*mainWindow/.test(mainCode),
    "通知点击必须取主窗口，而不是 getAllWindows()[0]"
  );
  assert.ok(
    mainCode.includes("getFocusedWindow: () => BrowserWindow.getFocusedWindow()"),
    "任一应用窗口（含桌宠窗口）在前台时不应弹系统通知"
  );
  // Windows 系统通知要求进程 AUMID 与安装快捷方式一致，否则可能静默不弹。
  assert.ok(
    /process\.platform\s*===\s*["']win32["'][\s\S]{0,120}setAppUserModelId\(pkg\.build\?\.appId/.test(mainCode),
    "AUMID 应在 win32 下取自 package.json build.appId（与安装快捷方式一致）"
  );
});


// ── ③-4 安全复审：IPC 来源守卫接线 ──
// 只该由主窗口调的通道（wiki/chart/export/secret/notify/mcp/update/infohub）必须
// 经来源守卫注册；桌宠窗口与主窗口同源、共用 preload，不能被它越权调这些能力。
test("main.js：受信通道清单覆盖能力型 IPC，且经 guardIpc 按主窗口来源收口", () => {
  assert.ok(mainCode.includes("guardIpc(ipcMain"), "必须建来源守卫门面");
  assert.ok(
    /isTrusted:\s*makeSenderCheck\(\(\)\s*=>\s*mainWindow\)/.test(mainCode),
    "受信来源必须是主窗口（fail-closed，取不到就拒绝）",
  );
  for (const ch of [
    "wiki:write",
    "chart:export",
    "export:write",
    "secret:decryptAsync",
    "notify:message",
    "mcp:stdio:request",
    "mcp:stdio:cancel",
    "update:install",
    "infohub:start",
  ]) {
    assert.ok(mainCode.includes(`"${ch}"`), `受信通道清单应含 ${ch}`);
  }
  // 能力模块必须用守卫门面注册（而不是裸 ipcMain）
  for (const reg of [
    "registerWikiIpc(secureIpc)",
    "registerVaultIpc(secureIpc",
    "registerChartIpc(secureIpc)",
    "registerExportIpc(secureIpc)",
    "registerSecretIpc(secureIpc)",
    "registerNotifyIpc(secureIpc",
    "registerInfohubIpc(secureIpc",
  ]) {
    assert.ok(mainCode.includes(reg), `应使用 secureIpc 注册：${reg}`);
  }
  // app:version 是 preload 顶层 sendSync，必须保持裸 ipcMain（否则非主窗口 preload 拿不到版本）
  assert.ok(mainCode.includes('ipcMain.on("app:version"'), "app:version 不应被来源守卫拦");
});

// ── ③-4 安全复审：IPC 通道不变量（防新通道绕过 secureIpc 门面）──
// 目标：任何「渲染层可调」的通道，要么在 TRUSTED_CHANNELS 里由 secureIpc 按主窗口来源收口，
// 要么出现在显式白名单里并写明理由。新增通道忘了登记 → 这里变红。
const IPC_UNGUARDED_BY_DESIGN = [
  "app:version", // preload 顶层 sendSync 取版本：任何窗口的 preload 都要能问
  "splash:video-ready", // splash 专用；createSplashWindow 内校验 event.sender === splash.webContents
  "splash:video-ended", // 同上，只接受当前 splash 窗口
];
const IPC_WIDGET_PREFIX = "widget:"; // widget 窗口控制通道由 plugin-host.js 内部按 sender 自校验
// file-fs 的文件通道用自己的 `isTrustedSender`（fail-closed）收口，不走 secureIpc 门面；
// 下面的断言同时钉住 file-fs 里确实还有那两道 sender 校验，防止重构时把守卫丢成裸 handler。
const IPC_SELF_GUARDED = ["file:read", "file:write", "file:pick-root", "file:glob", "file:grep", "file:image", "file:undo", "file:backups", "file:backup-preview", "file:reveal", "file:default-root", "shell:run", "shell:cancel", "shell:jobs", "shell:job-output", "shell:job-preview", "shell:job-kill", "worktree:check", "worktree:create", "worktree:diff", "worktree:merge", "worktree:discard", "worktree:list"];

function channelsIn(source, pattern) {
  const out = new Set();
  for (const m of source.matchAll(pattern)) out.add(m[1]);
  return [...out].sort();
}

test("main.js：IPC 通道不变量（新通道不能绕过 secureIpc 门面）", () => {
  const registeredChannels = channelsIn(mainCode, /(?:ipcMain|secureIpc)\.(?:handle|on)\(\s*["']([^"']+)["']/g);
  const securedChannels = channelsIn(mainCode, /secureIpc\.(?:handle|on)\(\s*["']([^"']+)["']/g);
  const bareChannels = channelsIn(mainCode, /ipcMain\.(?:handle|on)\(\s*["']([^"']+)["']/g);

  const trustedListMatch = mainCode.match(/const TRUSTED_CHANNELS = \[([\s\S]*?)\];/);
  assert.ok(trustedListMatch, "main.js 必须有 TRUSTED_CHANNELS 清单");
  const trustedChannels = channelsIn(trustedListMatch[1], /["']([^"']+)["']/g);

  // 能力模块各自的注册通道：必须全在 TRUSTED_CHANNELS（新增通道忘了登记 → 红）
  const moduleFiles = [
    "wiki-fs.js",
    "vault-fs.js",
    "chart-fs.js",
    "export-fs.js",
    "secret-store.js",
    "sessionlog-store.js",
    "notify-bridge.js",
    "infohub-bridge.js",
    "http-bridge.js",
    "timetable-browser.js",
  ];
  const moduleChannels = new Set();
  for (const file of moduleFiles) {
    const fileSrc = fs.readFileSync(path.join(__dirname, file), "utf8");
    // 能力模块既可能直接注册 ipcMain，也可能接收主进程的 secureIpc 门面后再注册
    // （workflow:http 走后者）：两种写法都要扫到，否则「通道忘了登记」的守卫会漏。
    for (const ch of channelsIn(fileSrc, /(?:ipcMain|secureIpc)\.(?:handle|on)\(\s*["']([^"']+)["']/g)) {
      moduleChannels.add(ch);
    }
  }
  for (const ch of moduleChannels) {
    assert.ok(trustedChannels.includes(ch), `能力模块通道不在 TRUSTED_CHANNELS（会被绕过守卫）：${ch}`);
  }

  // main.js 里的裸 ipcMain 注册只允许显式白名单（目前只有 app:version）
  for (const ch of bareChannels) {
    assert.ok(
      IPC_UNGUARDED_BY_DESIGN.includes(ch),
      `main.js 的 IPC 通道必须经 secureIpc（或进显式白名单）：${ch}`,
    );
  }
  // secureIpc 注册的通道必须在清单内（门面只对清单内通道生效，防拼错通道名变成静默放行）
  for (const ch of securedChannels) {
    assert.ok(trustedChannels.includes(ch), `secureIpc 注册了清单外通道（会静默放行）：${ch}`);
  }
  // 清单里每条都必须真的被注册过（防改名后清单残留、守卫变成空转）
  for (const ch of trustedChannels) {
    const registered = registeredChannels.includes(ch) || moduleChannels.has(ch);
    assert.ok(registered, `TRUSTED_CHANNELS 里的通道没有任何注册点（改名残留？）：${ch}`);
  }

  // preload 暴露的每个「调用型」通道（invoke/sendSync/send）都必须受守卫或有显式理由。
  // 这是最外层的防绕过：preload 是渲染层唯一的 IPC 入口，新增桥忘记登记 → 红。
  const preloadSrc = fs.readFileSync(path.join(__dirname, "preload.js"), "utf8");
  const preloadChannels = channelsIn(
    preloadSrc,
    /ipcRenderer\.(?:invoke|sendSync|send)\(\s*["'\`]([^"'\`]+)["'\`]/g,
  );
  for (const ch of preloadChannels) {
    const ok =
      trustedChannels.includes(ch) ||
      IPC_UNGUARDED_BY_DESIGN.includes(ch) ||
      IPC_SELF_GUARDED.includes(ch) ||
      ch.startsWith(IPC_WIDGET_PREFIX);
    assert.ok(ok, `preload 暴露了既不在 TRUSTED_CHANNELS 也不在白名单的通道：${ch}`);
  }

  // 自守卫通道必须仍在各自模块里带 fail-closed 的 sender 校验（不是裸 handler）。
  // 文件通道在 file-fs.js，本机命令通道在 shell-run.js（d.164 拆开：命令执行与文件读写
  // 的生命周期差太多，混在一个模块里会让「文件写队列」和「命令串行队列」互相等待）。
  const selfGuardedModules = ["file-fs.js", "shell-run.js"].map((file) => ({
    file,
    src: fs.readFileSync(path.join(__dirname, file), "utf8"),
  }));
  for (const ch of IPC_SELF_GUARDED) {
    const owner = selfGuardedModules.find((m) => m.src.includes(`"${ch}"`));
    assert.ok(owner, `自守卫通道没有任何模块注册：${ch}`);

  // d.166 不变量：preload 里用 sendSync 问的通道，主进程必须用 ipcMain.on 注册。
  // sendSync 只认同步监听者（event.returnValue），用 ipcMain.handle 注册会让渲染进程
  // 永远等不到返回——表现是**窗口一直加载不出来**。d.166 的桌面桥冒烟就是这么抓到的。
  const desktopSources = fs
    .readdirSync(__dirname)
    .filter((file) => file.endsWith(".js") && !file.endsWith(".test.js"))
    .map((file) => ({ file, src: fs.readFileSync(path.join(__dirname, file), "utf8") }));
  for (const ch of channelsIn(preloadSrc, /ipcRenderer\.sendSync\(\s*["'\x60]([^"'\x60]+)["'\x60]/g)) {
    const syncOwner = desktopSources.find((m) => m.src.includes(`on("${ch}"`));
    assert.ok(syncOwner, `preload 用 sendSync 问 ${ch}，但没有模块用 ipcMain.on 同步注册它（会卡住窗口加载）`);
    const asyncOwner = desktopSources.find((m) => m.src.includes(`handle("${ch}"`));
    assert.ok(!asyncOwner, `${ch} 不能再用 ipcMain.handle 注册：sendSync 通道必须同步回值`);
  }
  }
  // 两个自守卫模块的 sender 校验都必须保持 fail-closed 默认（没接线 = 拒绝）
  for (const mod of selfGuardedModules) {
    assert.ok(
      /isTrustedSender\s*=\s*\(deps\s*&&\s*deps\.isTrustedSender\)\s*\|\|\s*\(\(\)\s*=>\s*false\)/.test(mod.src),
      `${mod.file} 的 sender 校验必须保持 fail-closed 默认（没接线 = 拒绝）`,
    );
  }

});

// ── 工作区选目录（d.147.4.91.11）──

test("app:pickDirectory 经 secureIpc 注册，只在取消/异常时回 null", () => {
  assert.ok(mainCode.includes('secureIpc.handle("app:pickDirectory"'), "必须经来源守卫注册");
  assert.ok(mainCode.includes('"openDirectory"'), "必须弹目录选择器而不是文件");
  assert.ok(mainCode.includes("result.canceled"), "取消要显式判掉");
});

// ── P1 加密 SessionLog（会话内容只密文落盘，IPC 只走主窗守卫）──

test("sessionlog:* 通道经 secureIpc 注册、preload 暴露，且只写密文 JSONL", () => {
  const storeSrc = fs.readFileSync(path.join(__dirname, "sessionlog-store.js"), "utf8");
  const preload = fs.readFileSync(path.join(__dirname, "preload.js"), "utf8");
  for (const channel of ["sessionlog:read", "sessionlog:append"]) {
    assert.ok(mainCode.includes(`"${channel}"`), `TRUSTED_CHANNELS 必须登记 ${channel}`);
    assert.ok(storeSrc.includes(`secureIpc.handle("${channel}"`), `${channel} 必须经来源守卫注册`);
    assert.ok(preload.includes(`ipcRenderer.invoke("${channel}"`), `${channel} 必须由 preload 暴露`);
  }
  assert.ok(mainCode.includes("registerSessionLogIpc(secureIpc"), "主进程必须接线 SessionLog 桥");
  assert.ok(
    /rootDir:\s*path\.join\(app\.getPath\("userData"\),\s*"sessions"\)/.test(mainCode),
    "日志根必须是 userData/sessions（渲染层不能指定路径）",
  );
  assert.ok(storeSrc.includes("session.v1.jsonl"), "落盘文件名必须是 session.v1.jsonl");
  assert.ok(storeSrc.includes("await encodeLine(record, encrypt)"), "append 前必须先加密");
  assert.ok(!/console\.(?:log|info|debug|warn)\([^)]*(?:record|plain|payload)/.test(storeSrc), "不得打印会话内容");
});

test("main.js：灵动岛截屏走 Electron desktopCapturer，不再调用 PowerShell CopyFromScreen", () => {
  assert.ok(mainCode.includes('require("./screen-capture")'), "截屏必须复用 screen-capture 模块");
  assert.ok(mainCode.includes("captureScreenJpeg({"), "截屏必须调用 desktopCapturer 适配层");
  assert.ok(!mainCode.includes("CopyFromScreen"), "禁止 PowerShell/System.Drawing 抓屏：会被杀软拦截");
  assert.ok(!mainCode.includes('execFile("powershell.exe"'), "截屏不得再拉起 powershell.exe");
});
