// Electron main-process controller for Nota DJ Mixer window & throttled MCP bridge.
"use strict";

const path = require("node:path");
const { NotaMcpClient } = require("./notaMcpTransport.cjs");

function registerNotaDjController({ app, BrowserWindow, ipcMain, dialog }) {
  let djWindow = null;
  let mcpUrl = process.env.NOTA_MCP_URL || `http://127.0.0.1:${process.env.NOTA_MCP_PORT || "3900"}`;
  let mcp = new NotaMcpClient(mcpUrl, console);

  // Coalesce rapid parameter updates by key (e.g. "vol:12", "eq3:12:0") so UI stays 60fps
  // and Nota.Mcp never gets backed up during fast fader/crossfader sweeps.
  const latestQueue = new Map();
  let flushing = false;

  async function flushCoalesced() {
    if (flushing) return;
    flushing = true;
    try {
      while (latestQueue.size > 0) {
        const entries = Array.from(latestQueue.entries());
        latestQueue.clear();
        for (const [, task] of entries) {
          try {
            const res = await mcp.callTool(task.name, task.args, task.timeoutMs || 5000);
            task.resolve(res);
          } catch (err) {
            task.reject(err);
          }
        }
      }
    } finally {
      flushing = false;
    }
  }

  ipcMain.handle("nota-dj:call", async (_evt, { name, args = {}, coalesceKey = null, timeoutMs = 8000 }) => {
    if (coalesceKey) {
      return new Promise((resolve, reject) => {
        const prev = latestQueue.get(coalesceKey);
        if (prev) prev.resolve(null); // superseded by newer value
        latestQueue.set(coalesceKey, { name, args, timeoutMs, resolve, reject });
        void flushCoalesced();
      });
    }
    return mcp.callTool(name, args, timeoutMs);
  });

  ipcMain.handle("nota-dj:get-config", () => ({ mcpUrl }));

  ipcMain.handle("nota-dj:set-url", (_evt, newUrl) => {
    if (typeof newUrl === "string" && newUrl.trim()) {
      mcpUrl = newUrl.trim();
      mcp.reset();
      mcp = new NotaMcpClient(mcpUrl, console);
    }
    return { mcpUrl };
  });

  ipcMain.handle("nota-dj:pick-audio", async () => {
    const res = await dialog.showOpenDialog(djWindow || undefined, {
      title: "Select Audio Track / Stem for Nota Deck",
      properties: ["openFile"],
      filters: [
        { name: "Audio Files", extensions: ["wav", "flac", "mp3", "aiff", "aif", "ogg"] },
        { name: "All Files", extensions: ["*"] },
      ],
    });
    if (res.canceled || !res.filePaths?.length) return null;
    return res.filePaths[0];
  });

  function openDjWindow() {
    if (djWindow && !djWindow.isDestroyed()) {
      if (djWindow.isMinimized()) djWindow.restore();
      djWindow.show();
      djWindow.focus();
      return djWindow;
    }
    djWindow = new BrowserWindow({
      width: 1280,
      height: 820,
      minWidth: 980,
      minHeight: 680,
      backgroundColor: "#1E1F22",
      title: "Nota DJ Mixer — Traktor Mode & AI Mix",
      autoHideMenuBar: true,
      webPreferences: {
        preload: path.join(__dirname, "djPreload.cjs"),
        contextIsolation: true,
        nodeIntegration: false,
      },
    });
    djWindow.loadFile(path.join(__dirname, "..", "app", "dj.html"));
    djWindow.on("closed", () => {
      djWindow = null;
    });
    return djWindow;
  }

  return { openDjWindow };
}

module.exports = { registerNotaDjController };
