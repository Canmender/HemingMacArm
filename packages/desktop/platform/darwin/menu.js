"use strict";
/**
 * macOS 原生应用菜单（platform/darwin/menu.js）
 *
 * Edit 菜单里的 Copy/Paste/Cut/Undo/SelectAll 是渲染层 Cmd+C/V/X/Z/A 生效的前提，
 * 少一个 role 就会静默失效。把模板抽成纯函数，便于在 Windows CI 上直接断言。
 */
function buildAppMenuTemplate(options = {}) {
  const appName = options.appName || "和鸣";
  const isDev = options.isDev === true;
  const onAbout = options.onAbout || (() => {});

  return [
    {
      label: appName,
      submenu: [
        { label: `关于${appName}`, click: onAbout },
        { type: "separator" },
        { role: "services", label: "服务" },
        { type: "separator" },
        { role: "hide", label: `隐藏${appName}` },
        { role: "hideOthers", label: "隐藏其他" },
        { role: "unhide", label: "显示全部" },
        { type: "separator" },
        { role: "quit", label: `退出${appName}` },
      ],
    },
    {
      label: "文件",
      submenu: [{ role: "close", label: "关闭窗口" }],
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
        { role: "delete", label: "删除" },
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
        ...(isDev ? [{ type: "separator" }, { role: "toggleDevTools", label: "开发者工具" }] : []),
        { type: "separator" },
        { role: "togglefullscreen", label: "进入全屏" },
      ],
    },
    {
      label: "窗口",
      submenu: [
        { role: "minimize", label: "最小化" },
        { role: "zoom", label: "缩放" },
        { role: "front", label: "置于最前" },
        { type: "separator" },
        { role: "close", label: "关闭" },
      ],
    },
    {
      label: "帮助",
      submenu: [{ label: `关于${appName}`, click: onAbout }],
    },
  ];
}

/** 渲染层快捷键提示文案：与前端 Cmd 适配保持一致。 */
function shortcutLabel(shortcut, platform = "darwin") {
  if (platform !== "darwin" || typeof shortcut !== "string") return shortcut;
  return shortcut
    .replace(/Ctrl\+/g, "⌘")
    .replace(/Meta\+/g, "⌘")
    .replace(/Alt\+/g, "⌥")
    .replace(/Shift\+/g, "⇧");
}

module.exports = { buildAppMenuTemplate, shortcutLabel };