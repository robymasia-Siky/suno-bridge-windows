// Nota MCP <-> Ableton OSC hybrid transport for Suno Bridge (Windows).
// Allows Suno Bridge to talk directly to Nota's built-in MCP server
// (http://127.0.0.1:3900 by default) without any external bridge script,
// while preserving automatic fallback to Ableton Live (UDP 11000/11001).

"use strict";

const crypto = require("node:crypto");

function getNotaMcpUrl() {
  return process.env.NOTA_MCP_URL || `http://127.0.0.1:${process.env.NOTA_MCP_PORT || "3900"}`;
}
function getDawTarget() {
  return (process.env.SUNO_DAW_TARGET || "auto").toLowerCase(); // "auto" | "nota" | "ableton"
}

function parseMcpResponseText(text) {
  const trimmed = (text || "").trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("{")) {
    return JSON.parse(trimmed);
  }
  // Parse SSE stream ("event: message\ndata: {...}\n\n")
  let lastJson = null;
  for (const line of trimmed.split(/\r?\n/)) {
    if (line.startsWith("data:")) {
      const payload = line.slice(5).trim();
      if (payload && payload.startsWith("{")) {
        try {
          lastJson = JSON.parse(payload);
        } catch {
          // ignore partial/non-json lines
        }
      }
    }
  }
  return lastJson;
}

class NotaMcpClient {
  constructor(baseUrl, logger) {
    this.baseUrl = baseUrl.replace(/\/+$/, "") + "/";
    this.logger = logger;
    this.sessionId = null;
    this.nextId = 1;
    this.initialized = false;
    this.initPromise = null;
  }

  async _postJsonRpc(body, timeoutMs = 4000) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const headers = {
        "Content-Type": "application/json",
        "Accept": "application/json, text/event-stream",
      };
      if (this.sessionId) {
        headers["Mcp-Session-Id"] = this.sessionId;
      }
      const res = await fetch(this.baseUrl, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      const sid = res.headers.get("mcp-session-id") || res.headers.get("Mcp-Session-Id");
      if (sid) this.sessionId = sid;

      if (!res.ok) {
        const errText = await res.text().catch(() => "");
        const err = new Error(`Nota MCP HTTP ${res.status}: ${errText}`);
        err.status = res.status;
        throw err;
      }
      if (res.status === 202 || res.status === 204) return null;
      const text = await res.text();
      return parseMcpResponseText(text);
    } finally {
      clearTimeout(timer);
    }
  }

  async ensureInitialized(timeoutMs = 2000) {
    if (this.initialized) return;
    if (this.initPromise) return this.initPromise;
    this.initPromise = (async () => {
      this.sessionId = null;
      const initRes = await this._postJsonRpc(
        {
          jsonrpc: "2.0",
          id: this.nextId++,
          method: "initialize",
          params: {
            protocolVersion: "2025-03-26",
            capabilities: {},
            clientInfo: { name: "suno-bridge-nota", version: "0.7.33" },
          },
        },
        timeoutMs
      );
      if (!initRes || initRes.error) {
        throw new Error(initRes?.error?.message || "Nota MCP initialize failed");
      }
      await this._postJsonRpc(
        {
          jsonrpc: "2.0",
          method: "notifications/initialized",
          params: {},
        },
        timeoutMs
      ).catch(() => {});
      this.initialized = true;
    })().finally(() => {
      this.initPromise = null;
    });
    return this.initPromise;
  }

  reset() {
    this.initialized = false;
    this.sessionId = null;
  }

  async callTool(name, args = {}, timeoutMs = 10000) {
    await this.ensureInitialized(Math.min(timeoutMs, 2500));
    let res;
    try {
      res = await this._postJsonRpc(
        {
          jsonrpc: "2.0",
          id: this.nextId++,
          method: "tools/call",
          params: { name, arguments: args },
        },
        timeoutMs
      );
    } catch (err) {
      if (err && (err.status === 400 || err.status === 404)) {
        // Session expired or Nota restarted; retry once
        this.reset();
        await this.ensureInitialized(Math.min(timeoutMs, 2500));
        res = await this._postJsonRpc(
          {
            jsonrpc: "2.0",
            id: this.nextId++,
            method: "tools/call",
            params: { name, arguments: args },
          },
          timeoutMs
        );
      } else {
        throw err;
      }
    }
    if (!res) return null;
    if (res.error) {
      throw new Error(res.error.message || `MCP tool ${name} failed`);
    }
    const result = res.result;
    if (result?.isError) {
      const msg = result.content?.map((c) => c.text).join(" ") || `MCP tool ${name} error`;
      throw new Error(msg);
    }
    if (result?.structuredContent !== undefined) {
      return result.structuredContent;
    }
    const text = result?.content?.find((c) => c.type === "text")?.text;
    if (typeof text === "string") {
      try {
        return JSON.parse(text);
      } catch {
        return text;
      }
    }
    return result;
  }
}

const NOTE_NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];
function parseKeyToRoot(keyStr) {
  if (!keyStr || typeof keyStr !== "string") return { rootNote: 0, scaleName: "Major" };
  const parts = keyStr.trim().split(/\s+/);
  const note = parts[0] || "C";
  const scaleName = parts.slice(1).join(" ") || "Major";
  const idx = NOTE_NAMES.indexOf(note.toUpperCase());
  return { rootNote: idx >= 0 ? idx : 0, scaleName };
}

function rgbIntToNotaColorIndex(rgbInt) {
  if (typeof rgbInt !== "number" || !Number.isFinite(rgbInt)) return 0;
  // Map 24-bit RGB to Nota's 0..7 palette index deterministically
  const r = (rgbInt >> 16) & 0xff;
  const g = (rgbInt >> 8) & 0xff;
  const b = rgbInt & 0xff;
  if (r > 180 && g < 110 && b < 110) return 0; // red/coral
  if (r > 180 && g >= 110 && b < 100) return 1; // orange
  if (r > 170 && g > 170 && b < 110) return 2; // yellow
  if (g > 150 && r < 140 && b < 140) return 3; // green
  if (g > 140 && b > 140 && r < 120) return 4; // teal/cyan
  if (b > 160 && r < 130) return 5; // blue
  if (r > 130 && b > 150) return 6; // purple
  return 7; // pink/magenta/neutral
}

function createHybridNotaTransport({ udpOpts, createUdpAckClient, createKeepaliveLink, logger }) {
  const notaMcpUrl = getNotaMcpUrl();
  const dawTarget = getDawTarget();
  const udp = createUdpAckClient(udpOpts);
  const mcp = new NotaMcpClient(notaMcpUrl, logger);

  let activeBackend = dawTarget === "ableton" ? "ableton" : null; // "nota" | "ableton" | null
  let inboundMessages = 0;
  let closed = false;
  const subscribers = new Map();
  const listenedProps = new Set();
  const setInstanceId = crypto.randomUUID();
  const setLinkId = crypto.randomUUID();

  // Cached trackIndex -> Nota trackId mapping
  let cachedTracks = [];

  function emitSubscriber(address, args) {
    inboundMessages += 1;
    const set = subscribers.get(address);
    if (!set || set.size === 0) return;
    for (const h of Array.from(set)) {
      try {
        h(args);
      } catch (err) {
        logger?.warn?.("[nota-mcp] subscriber threw", address, err);
      }
    }
  }

  async function refreshTracks() {
    const overview = await mcp.callTool("get_overview", {}, 4000);
    const tracks = Array.isArray(overview?.tracks) ? overview.tracks : [];
    // Keep non-return, non-master tracks in order as 0-based indices
    cachedTracks = tracks.filter((t) => t.type !== "Return" && t.type !== "Master");
    return { overview, regularTracks: cachedTracks };
  }

  async function resolveTrackId(trackIndex) {
    if (trackIndex >= 0 && trackIndex < cachedTracks.length) {
      return cachedTracks[trackIndex].id;
    }
    await refreshTracks();
    if (trackIndex >= 0 && trackIndex < cachedTracks.length) {
      return cachedTracks[trackIndex].id;
    }
    throw new Error(`Track index ${trackIndex} out of range (${cachedTracks.length} tracks)`);
  }

  async function handleNotaRequest(address, args = [], timeoutMs = 10000) {
    inboundMessages += 1;
    switch (address) {
      case "/live/application/get/version": {
        const info = await mcp.callTool("get_engine_info", {}, Math.min(timeoutMs, 2000));
        return ["Nota", info?.version || "0.61"];
      }
      case "/live/song/get/tempo": {
        const tr = await mcp.callTool("get_transport", {}, timeoutMs);
        return [Number(tr?.bpm ?? 120)];
      }
      case "/live/song/get/is_playing": {
        const tr = await mcp.callTool("get_transport", {}, timeoutMs);
        return [tr?.playing ? 1 : 0];
      }
      case "/live/song/get/current_song_time": {
        const tr = await mcp.callTool("get_transport", {}, timeoutMs);
        return [Number(tr?.positionBeats ?? 0)];
      }
      case "/live/song/get/loop": {
        const tr = await mcp.callTool("get_transport", {}, timeoutMs);
        return [tr?.loopEnabled ? 1 : 0];
      }
      case "/live/song/get/loop_start": {
        const tr = await mcp.callTool("get_transport", {}, timeoutMs);
        return [Number(tr?.loopStart ?? 0)];
      }
      case "/live/song/get/loop_length": {
        const tr = await mcp.callTool("get_transport", {}, timeoutMs);
        const len = Math.max(0, Number(tr?.loopEnd ?? 4) - Number(tr?.loopStart ?? 0));
        return [len];
      }
      case "/live/song/get/num_tracks": {
        const { regularTracks } = await refreshTracks();
        return [regularTracks.length];
      }
      case "/live/song/get/file_path": {
        return ["Nota Live Set"];
      }
      case "/live/song/get/connection_state": {
        const { regularTracks } = await refreshTracks();
        return ["Nota Live Set", regularTracks.length, setInstanceId, setLinkId];
      }
      case "/live/song/get/song_length": {
        return [64.0];
      }
      case "/live/song/get/signature_numerator":
        return [4];
      case "/live/song/get/signature_denominator":
        return [4];
      case "/live/song/get/root_note": {
        try {
          const k = await mcp.callTool("get_project_key", {}, timeoutMs);
          return [parseKeyToRoot(typeof k === "string" ? k : k?.key).rootNote];
        } catch {
          return [0];
        }
      }
      case "/live/song/get/scale_name": {
        try {
          const k = await mcp.callTool("get_project_key", {}, timeoutMs);
          return [parseKeyToRoot(typeof k === "string" ? k : k?.key).scaleName];
        } catch {
          return ["Major"];
        }
      }
      case "/live/song/get/metronome":
      case "/live/song/get/session_record":
      case "/live/song/get/session_record_status":
      case "/live/song/get/record_mode":
      case "/live/song/get/arrangement_overdub":
      case "/live/song/get/punch_in":
      case "/live/song/get/punch_out":
      case "/live/song/get/is_ableton_link_enabled":
      case "/live/song/get/back_to_arranger":
        return [0];
      case "/live/song/get/groove_amount":
        return [0.0];
      case "/live/song/get/clip_trigger_quantization":
      case "/live/song/get/midi_recording_quantization":
        return [4];

      case "/live/song/create_audio_track_with_config": {
        const [, name, colorInt] = args;
        const trackId = await mcp.callTool("add_audio_track", {}, timeoutMs);
        if (typeof name === "string" && name.length > 0) {
          await mcp.callTool("rename_track", { trackId, name }, timeoutMs);
        }
        if (typeof colorInt === "number" && colorInt >= 0) {
          await mcp.callTool(
            "set_track_color",
            { trackId, colorIndex: rgbIntToNotaColorIndex(colorInt) },
            timeoutMs
          );
        }
        const { regularTracks } = await refreshTracks();
        const idx = regularTracks.findIndex((t) => t.id === trackId);
        return [idx >= 0 ? idx : regularTracks.length - 1];
      }

      case "/live/song/create_midi_track_with_config": {
        const [, name, colorInt] = args;
        const trackId = await mcp.callTool("add_instrument_track", { kind: 0 }, timeoutMs);
        if (typeof name === "string" && name.length > 0) {
          await mcp.callTool("rename_track", { trackId, name }, timeoutMs);
        }
        if (typeof colorInt === "number" && colorInt >= 0) {
          await mcp.callTool(
            "set_track_color",
            { trackId, colorIndex: rgbIntToNotaColorIndex(colorInt) },
            timeoutMs
          );
        }
        const { regularTracks } = await refreshTracks();
        const idx = regularTracks.findIndex((t) => t.id === trackId);
        return [idx >= 0 ? idx : regularTracks.length - 1];
      }

      case "/live/track/get/name": {
        const [trackIndex] = args;
        const { regularTracks } = await refreshTracks();
        const t = regularTracks[trackIndex];
        return [trackIndex, t ? t.name : ""];
      }

      case "/live/clip_slot/get/has_clip": {
        const [trackIndex, slot] = args;
        const trackId = await resolveTrackId(trackIndex);
        const sess = await mcp.callTool("get_session", {}, timeoutMs);
        const has = Array.isArray(sess?.filledSlots)
          ? sess.filledSlots.some((s) => s.trackId === trackId && s.scene === slot)
          : false;
        return [trackIndex, slot, has ? 1 : 0];
      }

      case "/live/clip_slot/load_file": {
        const [trackIndex, slot, filePath] = args;
        const trackId = await resolveTrackId(trackIndex);
        const ok = await mcp.callTool("add_session_audio_file", { trackId, scene: slot, path: filePath }, timeoutMs);
        return [trackIndex, slot, ok ? "ok" : "load_failed"];
      }

      case "/live/track/create_audio_clip": {
        const [trackIndex, filePath, arrangementBeats = 0] = args;
        const trackId = await resolveTrackId(trackIndex);
        const ok = await mcp.callTool("add_session_audio_file", { trackId, scene: 0, path: filePath }, timeoutMs);
        if (!ok) return [trackIndex, -1, "load_failed"];
        await mcp.callTool(
          "session_slot_to_arrangement",
          { trackId, scene: 0, startBeat: Number(arrangementBeats) || 0 },
          timeoutMs
        ).catch(() => {});
        return [trackIndex, 0, "ok"];
      }

      case "/live/track/duplicate_clip_to_arrangement": {
        const [trackIndex, slot, arrangementBeats = 0] = args;
        const trackId = await resolveTrackId(trackIndex);
        await mcp.callTool(
          "session_slot_to_arrangement",
          { trackId, scene: slot, startBeat: Number(arrangementBeats) || 0 },
          timeoutMs
        );
        return [trackIndex, slot, Number(arrangementBeats) || 0, "ok"];
      }

      case "/live/clip_slot/create_clip": {
        const [trackIndex, slot, lengthBeats = 4] = args;
        const trackId = await resolveTrackId(trackIndex);
        await mcp.callTool(
          "add_session_midi_clip",
          { trackId, scene: slot, lengthBeats: Number(lengthBeats) || 4 },
          timeoutMs
        );
        return [trackIndex, slot, "ok"];
      }

      case "/live/clip/add/notes": {
        const [trackIndex, slot, ...flatNotes] = args;
        const trackId = await resolveTrackId(trackIndex);
        const notes = [];
        for (let i = 0; i + 4 < flatNotes.length; i += 5) {
          notes.push({
            pitch: Number(flatNotes[i]),
            start: Number(flatNotes[i + 1]),
            length: Number(flatNotes[i + 2]),
            velocity: Math.max(0, Math.min(1, Number(flatNotes[i + 3]) / 127)),
          });
        }
        if (notes.length > 0) {
          await mcp.callTool("set_session_notes", { trackId, scene: slot, notes }, timeoutMs);
        }
        return [trackIndex, slot];
      }

      case "/live/clip/get/loop_start":
        return [args[0] ?? 0, args[1] ?? 0, 0.0];

      case "/live/arrangement_clip/get/file_path":
        return [args[0] ?? 0, args[1] ?? 0, ""];

      case "/live/arrangement_clip/get/warp_markers":
        return [args[0] ?? 0, args[1] ?? 0, "[]"];

      case "/live/track/get/arrangement_clips/start_time":
        return [args[0] ?? 0, 0.0];

      case "/live/track/get/is_foldable":
        return [args[0] ?? 0, 0];

      // Silent ACKs for Ableton-specific warp / browser / marker commands
      case "/live/clip/set/warping":
      case "/live/clip/set/warp_mode":
      case "/live/clip/set/warp_markers":
      case "/live/clip/set/start_marker":
      case "/live/clip/set/end_marker":
      case "/live/clip/set/loop_start":
      case "/live/clip/set/loop_end":
      case "/live/clip/set/looping":
      case "/live/clip/set/color":
      case "/live/clip/set/name":
      case "/live/clip/set/muted":
      case "/live/arrangement_clip/set/warping":
      case "/live/arrangement_clip/set/warp_mode":
      case "/live/arrangement_clip/set/warp_markers":
      case "/live/arrangement_clip/set/start_marker":
      case "/live/arrangement_clip/set/end_marker":
      case "/live/arrangement_clip/set/loop_start":
      case "/live/arrangement_clip/set/loop_end":
      case "/live/arrangement_clip/set/looping":
      case "/live/arrangement_clip/set/color":
      case "/live/arrangement_clip/set/name":
      case "/live/browser/add_user_folder":
      case "/live/browser/clear_cache":
        return [args[0] ?? 0, args[1] ?? 0, "ok"];

      default:
        logger?.debug?.(`[nota-mcp] unhandled OSC request ${address}`, args);
        return [];
    }
  }

  async function handleNotaFireAndForget(address, args = []) {
    try {
      if (address.startsWith("/live/song/start_listen/")) {
        const prop = address.slice("/live/song/start_listen/".length);
        listenedProps.add(prop);
        const replyAddr = `/live/song/get/${prop}`;
        const reply = await handleNotaRequest(replyAddr, [], 2500);
        emitSubscriber(replyAddr, reply);
        return;
      }
      switch (address) {
        case "/live/track/set/name": {
          const [trackIndex, name] = args;
          const trackId = await resolveTrackId(trackIndex);
          await mcp.callTool("rename_track", { trackId, name: String(name ?? "") });
          break;
        }
        case "/live/track/set/color": {
          const [trackIndex, colorInt] = args;
          const trackId = await resolveTrackId(trackIndex);
          await mcp.callTool("set_track_color", { trackId, colorIndex: rgbIntToNotaColorIndex(colorInt) });
          break;
        }
        case "/live/track/set/mute": {
          const [trackIndex, mute] = args;
          const trackId = await resolveTrackId(trackIndex);
          await mcp.callTool("set_track_mute", { trackId, mute: Boolean(mute) });
          break;
        }
        case "/live/track/set/solo": {
          const [trackIndex, solo] = args;
          const trackId = await resolveTrackId(trackIndex);
          await mcp.callTool("set_track_solo", { trackId, solo: Boolean(solo) });
          break;
        }
        case "/live/track/set/panning": {
          const [trackIndex, rawPan] = args;
          const pan = typeof rawPan === "object" && rawPan?._osc === "f" ? rawPan.value : Number(rawPan);
          const trackId = await resolveTrackId(trackIndex);
          await mcp.callTool("set_track_pan", { trackId, pan: Math.max(-1, Math.min(1, pan)) });
          break;
        }
        case "/live/clip_slot/delete_clip": {
          const [trackIndex, slot] = args;
          const trackId = await resolveTrackId(trackIndex);
          await mcp.callTool("clear_session_slot", { trackId, scene: slot });
          break;
        }
        case "/live/clip/set/name": {
          const [trackIndex, slot, name] = args;
          const trackId = await resolveTrackId(trackIndex);
          await mcp.callTool("set_session_clip", { trackId, scene: slot, name: String(name ?? "") });
          break;
        }
        case "/live/clip/set/looping": {
          const [trackIndex, slot, looping] = args;
          const trackId = await resolveTrackId(trackIndex);
          await mcp.callTool("set_session_clip", { trackId, scene: slot, loop: Boolean(looping) });
          break;
        }
        default:
          // Ignore other fire-and-forget warp/marker calls
          break;
      }
    } catch (err) {
      logger?.warn?.(`[nota-mcp] fire-and-forget ${address} failed:`, err?.message || err);
    }
  }

  async function probe(address, args, timeoutMs) {
    if (dawTarget !== "ableton") {
      try {
        const res = await handleNotaRequest(address, args, Math.min(timeoutMs || 1500, 1500));
        if (activeBackend !== "nota") {
          activeBackend = "nota";
          logger?.log?.(`[nota-mcp] Connected to Nota MCP at ${notaMcpUrl}`);
        }
        // Push refreshed transport/loop values for subscribed properties
        if (listenedProps.size > 0) {
          void mcp.callTool("get_transport", {}, 1500).then((tr) => {
            if (!tr) return;
            if (listenedProps.has("tempo")) emitSubscriber("/live/song/get/tempo", [Number(tr.bpm ?? 120)]);
            if (listenedProps.has("is_playing")) emitSubscriber("/live/song/get/is_playing", [tr.playing ? 1 : 0]);
            if (listenedProps.has("current_song_time")) emitSubscriber("/live/song/get/current_song_time", [Number(tr.positionBeats ?? 0)]);
            if (listenedProps.has("loop")) emitSubscriber("/live/song/get/loop", [tr.loopEnabled ? 1 : 0]);
            if (listenedProps.has("loop_start")) emitSubscriber("/live/song/get/loop_start", [Number(tr.loopStart ?? 0)]);
            if (listenedProps.has("loop_length")) {
              emitSubscriber("/live/song/get/loop_length", [Math.max(0, Number(tr.loopEnd ?? 4) - Number(tr.loopStart ?? 0))]);
            }
          }).catch(() => {});
        }
        return res;
      } catch {
        if (activeBackend === "nota") {
          activeBackend = null;
          mcp.reset();
        }
        if (dawTarget === "nota") {
          throw new Error("Nota MCP unreachable");
        }
      }
    }

    // Fallback to Ableton UDP OSC
    const res = await udp.request(address, args, timeoutMs);
    if (activeBackend !== "ableton") {
      activeBackend = "ableton";
      logger?.log?.("[nota-mcp] Connected to Ableton Live via OSC");
    }
    return res;
  }

  return {
    bind: () => udp.bind(),
    send: (address, args = []) => {
      if (activeBackend === "nota") {
        void handleNotaFireAndForget(address, args);
        return;
      }
      return udp.send(address, args);
    },
    request: (address, args = [], timeoutMs = 5000) => {
      if (address === "/live/application/get/version") {
        return probe(address, args, timeoutMs);
      }
      if (activeBackend === "nota") {
        return handleNotaRequest(address, args, timeoutMs);
      }
      return udp.request(address, args, timeoutMs);
    },
    waitReply: (address, timeoutMs) => {
      if (activeBackend === "nota") {
        return Promise.resolve([]);
      }
      return udp.waitReply(address, timeoutMs);
    },
    on: (address, handler) => {
      let set = subscribers.get(address);
      if (!set) {
        set = new Set();
        subscribers.set(address, set);
      }
      set.add(handler);
      const unsubUdp = udp.on(address, handler);
      return () => {
        set.delete(handler);
        if (set.size === 0) subscribers.delete(address);
        unsubUdp();
      };
    },
    close: async () => {
      closed = true;
      subscribers.clear();
      listenedProps.clear();
      mcp.reset();
      await udp.close();
    },
    inboundCount: () => inboundMessages + udp.inboundCount(),
    keepalive: (kopts) => {
      const probeArgs = kopts.probeArgs ?? [];
      return createKeepaliveLink({
        probe: () =>
          probe(kopts.probeAddress, probeArgs, kopts.probeTimeoutMs).then(
            kopts.decodeProbe,
            () => null
          ),
        activityCount: () => inboundMessages + udp.inboundCount(),
        isBusy: kopts.isBusy,
        intervalMs: kopts.intervalMs,
        maxMissedProbes: kopts.maxMissedProbes,
        now: kopts.now,
        onConnect: kopts.onConnect,
        onActive: kopts.onActive,
        onDisconnect: kopts.onDisconnect,
      });
    },
  };
}

module.exports = { createHybridNotaTransport, NotaMcpClient };
