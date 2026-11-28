"use strict";

const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("notaDj", {
  call: (name, args = {}, opts = {}) =>
    ipcRenderer.invoke("nota-dj:call", {
      name,
      args,
      coalesceKey: opts.coalesceKey || null,
      timeoutMs: opts.timeoutMs || 8000,
    }),
  getConfig: () => ipcRenderer.invoke("nota-dj:get-config"),
  setUrl: (url) => ipcRenderer.invoke("nota-dj:set-url", url),
  pickAudio: () => ipcRenderer.invoke("nota-dj:pick-audio"),
});
