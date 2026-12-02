"use strict";

/**
 * 原生壳的菜单栏与托盘文案（UPG-DESK-SELECT-002）。
 *
 * 这一组是**静态契约**测试：`main.js` 一被 Node 加载就会去拿 Electron 模块、
 * 找单例锁，没法在 `node --test` 里直接跑，所以这里断言源码里的关键约束。
 * 行为级别的托盘菜单断言在 `plugin-host.test.js`（那边有 FakeTray 与完整宿主）。
 */

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

// 仓库是 CRLF，断言里写的是多行源码片段，统一折成 LF 再比对。
const read = (file) => fs.readFileSync(path.join(__dirname, file), "utf8").replace(/\r\n/g, "\n");
const MAIN = read("main.js");

test("主窗默认收起菜单栏：自绘 40px 标题栏不能被 Win32 菜单条盖住", () => {
  // 随手问 / 小组件两个窗本来就有 autoHideMenuBar；主窗这次补上，三处保持一致。
  // 随手问窗在主进程里、小组件窗在 plugin-window.js；主窗这次补上，三处保持一致。
  const count = (MAIN.match(/autoHideMenuBar: true,/g) || []).length;
  assert.equal(count, 2, `main.js 里两处（随手问 + 主窗）都该 autoHideMenuBar: true，实际 ${count} 处`);
  // 必须落在 BrowserWindow 选项里，而不是注释里
  const win = MAIN.slice(MAIN.indexOf("const win = new BrowserWindow({"));
  assert.ok(
    win.slice(0, win.indexOf("});")).includes("autoHideMenuBar: true,"),
    "autoHideMenuBar 应写在主窗构造参数里",
  );
});

test("非 macOS 不挂应用菜单，但窗口快捷键要补回来", () => {
  assert.ok(
    MAIN.includes('if (process.platform !== "darwin") {\n      Menu.setApplicationMenu(null);'),
    "非 macOS 应 setApplicationMenu(null)",
  );
  assert.ok(
    MAIN.includes('if (process.platform !== "darwin") bindShellShortcuts(win);'),
    "绑定窗口快捷键要按平台判断，别在 macOS 上重复处理同一次按键",
  );
  assert.ok(MAIN.includes('win.webContents.on("before-input-event"'), "快捷键走 before-input-event");
  assert.ok(MAIN.includes('key === "f11"') && MAIN.includes("win.setFullScreen("), "F11 全屏");
  assert.ok(MAIN.includes("win.webContents.toggleDevTools()"), "开发者工具快捷键");
});

test("「关于和鸣」落在应用内页面（朱砂小印 + 版本），不弹系统对话框", () => {
  assert.ok(MAIN.includes("function openAboutInApp()"), "应有 openAboutInApp()");
  assert.ok(
    MAIN.includes('win.webContents.send("widgets:open-page", { page: "settings", settingsTab: "about" })'),
    "复用白名单跳页通道，落到应用内「关于」页",
  );
  assert.equal(
    (MAIN.match(/label: "关于和鸣"/g) || []).length,
    2,
    "macOS 归属菜单与「帮助」菜单两条入口都该指向应用内页面",
  );
  assert.equal(
    (MAIN.match(/role: "about"/g) || []).length,
    0,
    "原生 about 角色会弹系统对话框，已移除",
  );
  assert.ok(
    !MAIN.includes('dialog.showMessageBox({ type: "info"'),
    "不该再有「关于」系统对话框",
  );
  // 两条入口都走 openAboutInApp，而不是各自写一份
  assert.equal((MAIN.match(/click: \(\) => openAboutInApp\(\)/g) || []).length, 1);
  assert.equal((MAIN.match(/click: \(\) => \{\n\s*openAboutInApp\(\);/g) || []).length, 1);
});
