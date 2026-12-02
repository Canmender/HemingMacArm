"use strict";

/**
 * splash 专用最小桥：只上报「首帧可显示 / 视频播完」两件事。
 * 不暴露 Node、fs、ipcRenderer 或其他主进程能力。
 */
const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("hemingSplash", {
  ready: () => ipcRenderer.send("splash:video-ready"),
  done: () => ipcRenderer.send("splash:video-ended"),
});
