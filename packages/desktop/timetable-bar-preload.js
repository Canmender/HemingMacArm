"use strict";
const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("__timetableBar", {
  ready: () => ipcRenderer.invoke("timetable-bar:ready"),
  navigate: (url) => ipcRenderer.invoke("timetable-bar:navigate", url),
  back: () => ipcRenderer.invoke("timetable-bar:back"),
  forward: () => ipcRenderer.invoke("timetable-bar:forward"),
  reload: () => ipcRenderer.invoke("timetable-bar:reload"),
  capture: () => ipcRenderer.invoke("timetable-bar:capture"),
  onState: (callback) => {
    if (typeof callback !== "function") return () => {};
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on("timetable-bar:state", listener);
    return () => ipcRenderer.removeListener("timetable-bar:state", listener);
  },
});
