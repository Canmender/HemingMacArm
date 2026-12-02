"use strict";
/** 记录主进程 macOS 注入点；同步基准 main.js 后可重新执行本脚本（幂等）。 */
const fs = require("node:fs");
const path = require("node:path");

const target = path.join(__dirname, "..", "..", "packages", "desktop", "main.js");
let text = fs.readFileSync(target, "utf8").replace(/\r\n/g, "\n");

function replaceOnce(needle, replacement, label, marker) {
  // 多块注入时 replacement 会随新行变化；用 marker 判定幂等，避免重复插入。
  if (text.includes(marker || replacement)) return;
  if (!text.includes(needle)) throw new Error(`找不到补丁锚点：${label}`);
  text = text.replace(needle, replacement);
  console.log(`[patch] ${label}`);
}

replaceOnce(
  'nativeTheme, globalShortcut } = require("electron");',
  'nativeTheme, globalShortcut, systemPreferences } = require("electron");',
  "systemPreferences 导入",
);

replaceOnce(
  'const { ISLAND_CANVAS_WIDTH, ISLAND_CANVAS_HEIGHT } = require("./island-window");',
  'const { ISLAND_CANVAS_WIDTH, ISLAND_CANVAS_HEIGHT } = require("./island-window");\n' +
    'const darwinShellEnv = require("./platform/darwin/shell-env");\n' +
    'const darwinMenu = require("./platform/darwin/menu");\n' +
    'const darwinIsland = require("./platform/darwin/island");\n' +
    'const darwinScreenCapture = require("./platform/darwin/screen-capture");\n' +
    'const darwinPowerSave = require("./platform/darwin/power-save");',
  "darwin 适配层导入",
  'const darwinPowerSave = require("./platform/darwin/power-save");',
);

replaceOnce(
  'const DATA_ROOT = resolveDataRoot({\n  isPackaged: app.isPackaged,\n  execDir: path.dirname(process.execPath),\n  env: process.env,\n});',
  'const DATA_ROOT = resolveDataRoot({\n  platform: process.platform,\n  isPackaged: app.isPackaged,\n  execDir: path.dirname(process.execPath),\n  execPath: process.execPath,\n  userData: app.getPath("userData"),\n  env: process.env,\n});',
  "数据根注入 userData",
);

replaceOnce(
  'const { APP_DEFAULT_URL, originOf, secureOrigins, guardIpc, makeSenderCheck } = require("./secure-origins");',
  'if (process.platform === "darwin") {\n' +
    '  void darwinShellEnv.installLoginPath().then((result) => {\n' +
    '    console.log("[heming] login shell PATH", result.ok ? "已注入" : "探测失败，沿用 GUI PATH");\n' +
    '  });\n' +
    '}\n' +
    'const { APP_DEFAULT_URL, originOf, secureOrigins, guardIpc, makeSenderCheck } = require("./secure-origins");',
  "login shell PATH 注入",
);

replaceOnce(
  '  function islandWindowOptions() {\n    return {',
  '  function islandWindowOptions() {\n    const options = {',
  "岛窗参数改为可增量配置",
);

replaceOnce(
  '      backgroundThrottling: true,\n      },\n    };\n  }\n\n  function createIslandWindow() {',
  '      backgroundThrottling: true,\n      },\n    };\n' +
    '    if (process.platform === "darwin") options.type = "panel";\n' +
    '    return options;\n' +
    '  }\n\n  function createIslandWindow() {',
  "岛窗 panel 类型",
);

replaceOnce(
  '    try {\n      // screen-saver 层级：全屏应用之上也能看到（文档 03 §7.4-1）。\n      win.setAlwaysOnTop(true, "screen-saver");\n    } catch (error) {\n      console.warn("[heming] 灵动岛置顶失败：", (error && error.message) || error);\n    }',
  '    if (process.platform === "darwin") {\n' +
    '      darwinIsland.applyIslandWindowHooks(win);\n' +
    '    } else {\n' +
    '      try {\n' +
    '        // screen-saver 层级：全屏应用之上也能看到（文档 03 §7.4-1）。\n' +
    '        win.setAlwaysOnTop(true, "screen-saver");\n' +
    '      } catch (error) {\n' +
    '        console.warn("[heming] 灵动岛置顶失败：", (error && error.message) || error);\n' +
    '      }\n' +
    '    }',
  "岛窗 macOS 层级策略",
);

replaceOnce(
  '      // 走 Electron 原生抓屏：不拉 PowerShell/System.Drawing，避免被杀软当作恶意脚本拦截。\n      const jpegBuf = await captureScreenJpeg({ desktopCapturer, display: targetDisplay });',
  '      // 走 Electron 原生抓屏：不拉 PowerShell/System.Drawing，避免被杀软当作恶意脚本拦截。\n' +
    '      let jpegBuf;\n' +
    '      if (process.platform === "darwin") {\n' +
    '        const captureResult = await darwinScreenCapture.captureWithPermission({\n' +
    '          systemPreferences,\n' +
    '          desktopCapturer,\n' +
    '          display: targetDisplay,\n' +
    '        });\n' +
    '        if (!captureResult.ok) throw new Error(captureResult.message || "截屏失败");\n' +
    '        jpegBuf = captureResult.jpeg;\n' +
    '      } else {\n' +
    '        jpegBuf = await captureScreenJpeg({ desktopCapturer, display: targetDisplay });\n' +
    '      }',
  "截屏权限门禁",
);

replaceOnce(
  '  function setupMenu() {\n    const isDev = !app.isPackaged;\n    const template = [];',
  '  function setupMenu() {\n' +
    '    const isDev = !app.isPackaged;\n' +
    '    if (process.platform === "darwin") {\n' +
    '      Menu.setApplicationMenu(Menu.buildFromTemplate(darwinMenu.buildAppMenuTemplate({\n' +
    '        appName: "和鸣",\n' +
    '        isDev,\n' +
    '        onAbout: openAboutInApp,\n' +
    '      })));\n' +
    '      return;\n' +
    '    }\n' +
    '    const template = [];',
  "macOS 原生菜单模板",
);

replaceOnce(
  '  "runtime:status",\n',
  '  "runtime:status",\n' +
    '  // macOS App Nap 防休眠：引用计数锁也只认主窗口，避免插件窗口干扰。\n' +
    '  "power:acquire",\n' +
    '  "power:release",\n' +
    '  "power:status",\n',
  "TRUSTED_CHANNELS 登记 App Nap 通道",
  '  "power:acquire",',
);
replaceOnce(
  '  secureIpc.handle("runtime:status", () => runtimeStatus());',
  '  secureIpc.handle("runtime:status", () => runtimeStatus());\n' +
    '\n' +
    '  // App Nap 防护：智能体任务与手机中继共用一把引用计数锁。\n' +
    '  secureIpc.on("power:acquire", (_event, nextReason) => {\n' +
    '    if (process.platform === "darwin") darwinPowerSave.acquire(nextReason);\n' +
    '  });\n' +
    '  secureIpc.on("power:release", () => {\n' +
    '    if (process.platform === "darwin") darwinPowerSave.release();\n' +
    '  });\n' +
    '  secureIpc.handle("power:status", () => darwinPowerSave.status());',
  "App Nap 防休眠 IPC",
);

replaceOnce(
  '    app.on("before-quit", () => {\n      isQuitting = true;',
  '    app.on("before-quit", () => {\n      if (process.platform === "darwin") darwinPowerSave.releaseAll();\n      isQuitting = true;',
  "退出时释放防休眠锁",
);

fs.writeFileSync(target, text, "utf8");
console.log("[patch] main.js 完成");
