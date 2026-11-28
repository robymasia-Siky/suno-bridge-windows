"use strict";

const api = window.notaDj;

const DECK_LETTERS = ["A", "B", "C", "D"];
const state = {
  connected: false,
  bpm: 124.0,
  playing: false,
  key: "—",
  quantBeats: 4,
  deckCount: 2,
  xfader: 0, // -1 (A) .. 0 .. +1 (B)
  xfCurve: "power", // power | linear | cut
  masterVol: 0.85,
  tracks: [],
  sessionSlots: [],
  playingTracks: new Map(), // trackId -> playingScene
  decks: DECK_LETTERS.map((letter, idx) => ({
    letter,
    trackId: null,
    assign: idx === 0 ? "A" : idx === 1 ? "B" : "THRU",
    fader: 0.85,
    muted: false,
    soloed: false,
    cue: false,
    eq3Idx: -1,
    filterIdx: -1,
    filterCutoffParam: 0,
    filterTypeParam: -1,
    highDb: 0,
    midDb: 0,
    lowDb: 0,
    killHigh: false,
    killMid: false,
    killLow: false,
    filterNorm: 0.5, // 0 = LPF, 0.5 = Bypass/Center, 1 = HPF
    meterL: 0,
    meterR: 0,
    peakHoldL: 0,
    peakHoldR: 0,
  })),
  masterMeterL: 0,
  masterMeterR: 0,
  ai: {
    running: false,
    rafId: null,
    startTime: 0,
    durationMs: 0,
    direction: "A->B",
    style: "bass_swap",
  },
};

const tapTimes = [];

// ---- Crossfader Math -------------------------------------------------------
function computeCrossfaderGains(x, curve) {
  const t = (Math.max(-1, Math.min(1, x)) + 1) * 0.5; // 0..1
  if (curve === "linear") {
    return { a: Math.min(1, 2 * (1 - t)), b: Math.min(1, 2 * t) };
  }
  if (curve === "cut") {
    return { a: t < 0.96 ? 1 : 0, b: t > 0.04 ? 1 : 0 };
  }
  // Constant Power
  return {
    a: Math.cos(t * Math.PI * 0.5),
    b: Math.sin(t * Math.PI * 0.5),
  };
}

function getEffectiveVolume(deck) {
  const gains = computeCrossfaderGains(state.xfader, state.xfCurve);
  const mult = deck.assign === "A" ? gains.a : deck.assign === "B" ? gains.b : 1.0;
  return Math.max(0, Math.min(1, deck.fader * mult));
}

function pushDeckVolume(deck) {
  if (!deck.trackId) return;
  const vol = getEffectiveVolume(deck);
  void api.call(
    "set_track_volume",
    { trackId: deck.trackId, volume: vol },
    { coalesceKey: `vol:${deck.trackId}` }
  );
}

function applyCrossfader(val, fromUser = true) {
  if (fromUser && state.ai.running) {
    abortAiMix("Manual override — AI yielded");
  }
  state.xfader = Math.max(-1, Math.min(1, val));
  const slider = document.getElementById("crossfader");
  if (slider) slider.value = String(state.xfader);

  const gains = computeCrossfaderGains(state.xfader, state.xfCurve);
  document.getElementById("xfGainA").textContent = `${Math.round(gains.a * 100)}%`;
  document.getElementById("xfGainB").textContent = `${Math.round(gains.b * 100)}%`;

  for (let i = 0; i < state.deckCount; i++) {
    const d = state.decks[i];
    if (d.trackId && d.assign !== "THRU") {
      pushDeckVolume(d);
    }
  }
}

// ---- EQ-3 & Auto Filter Dispatch -------------------------------------------
function pushDeckEq3(deck) {
  if (!deck.trackId || deck.eq3Idx < 0) return;
  void api.call(
    "set_eq3",
    {
      trackId: deck.trackId,
      deviceIndex: deck.eq3Idx,
      lowDb: deck.lowDb,
      midDb: deck.midDb,
      highDb: deck.highDb,
      lowKill: deck.killLow,
      midKill: deck.killMid,
      highKill: deck.killHigh,
      range: "Isolator",
    },
    { coalesceKey: `eq3:${deck.trackId}` }
  );
}

function pushDeckFilter(deck) {
  if (!deck.trackId || deck.filterIdx < 0) return;
  // Bipolar knob: 0..0.46 = LPF (200Hz..18kHz), 0.46..0.54 = Open/Center, 0.54..1 = HPF (20Hz..8kHz)
  const v = deck.filterNorm;
  if (Math.abs(v - 0.5) <= 0.04) {
    void api.call(
      "set_device_bypass",
      { trackId: deck.trackId, deviceIndex: deck.filterIdx, bypassed: true },
      { coalesceKey: `flt_byp:${deck.trackId}` }
    );
    return;
  }
  void api.call(
    "set_device_bypass",
    { trackId: deck.trackId, deviceIndex: deck.filterIdx, bypassed: false },
    { coalesceKey: `flt_byp:${deck.trackId}` }
  );
  const isHpf = v > 0.5;
  if (deck.filterTypeParam >= 0) {
    void api.call(
      "set_device_param",
      { trackId: deck.trackId, deviceIndex: deck.filterIdx, paramIndex: deck.filterTypeParam, value: isHpf ? 1 : 0 },
      { coalesceKey: `flt_type:${deck.trackId}` }
    );
  }
  // Map normalized cutoff (Hz)
  let hz = 1000;
  if (!isHpf) {
    const t = Math.max(0, Math.min(1, v / 0.46)); // 0 -> 120Hz, 1 -> 18000Hz
    hz = 120 * Math.pow(18000 / 120, t);
  } else {
    const t = Math.max(0, Math.min(1, (v - 0.54) / 0.46)); // 0 -> 25Hz, 1 -> 6500Hz
    hz = 25 * Math.pow(6500 / 25, t);
  }
  void api.call(
    "set_device_param",
    { trackId: deck.trackId, deviceIndex: deck.filterIdx, paramIndex: deck.filterCutoffParam, value: hz },
    { coalesceKey: `flt_cut:${deck.trackId}` }
  );
}

// ---- Rotary Knob Rendering & Interaction -----------------------------------
function drawKnob(canvas, norm, bipolar = true, activeColor = "#FF9F1C") {
  const ctx = canvas.getContext("2d");
  const w = canvas.width;
  const h = canvas.height;
  const cx = w / 2;
  const cy = h / 2;
  const r = Math.min(w, h) * 0.36;

  ctx.clearRect(0, 0, w, h);

  const startAng = Math.PI * 0.75;
  const endAng = Math.PI * 2.25;
  const valAng = startAng + norm * (endAng - startAng);

  // Track arc
  ctx.beginPath();
  ctx.arc(cx, cy, r + 4, startAng, endAng);
  ctx.strokeStyle = "#17181A";
  ctx.lineWidth = 3;
  ctx.lineCap = "round";
  ctx.stroke();

  // Active arc
  ctx.beginPath();
  if (bipolar) {
    const midAng = (startAng + endAng) * 0.5;
    ctx.arc(cx, cy, r + 4, Math.min(midAng, valAng), Math.max(midAng, valAng));
  } else {
    ctx.arc(cx, cy, r + 4, startAng, valAng);
  }
  ctx.strokeStyle = activeColor;
  ctx.lineWidth = 3;
  ctx.lineCap = "round";
  ctx.stroke();

  // Knob body
  ctx.beginPath();
  ctx.arc(cx, cy, r, 0, Math.PI * 2);
  ctx.fillStyle = "#303237";
  ctx.fill();
  ctx.strokeStyle = "#45484E";
  ctx.lineWidth = 1;
  ctx.stroke();

  // Pointer
  const px = cx + Math.cos(valAng) * (r - 3);
  const py = cy + Math.sin(valAng) * (r - 3);
  ctx.beginPath();
  ctx.moveTo(cx, cy);
  ctx.lineTo(px, py);
  ctx.strokeStyle = "#F4F5F6";
  ctx.lineWidth = 2;
  ctx.lineCap = "round";
  ctx.stroke();
}

function attachKnob(canvas, getNorm, setNorm, onReset, labelEl, formatFn) {
  const render = () => {
    const n = getNorm();
    drawKnob(canvas, n, true);
    if (labelEl) labelEl.textContent = formatFn(n);
  };
  render();

  let dragging = false;
  let startY = 0;
  let startVal = 0;

  canvas.addEventListener("mousedown", (e) => {
    dragging = true;
    startY = e.clientY;
    startVal = getNorm();
    e.preventDefault();
  });

  window.addEventListener("mousemove", (e) => {
    if (!dragging) return;
    const dy = startY - e.clientY;
    const next = Math.max(0, Math.min(1, startVal + dy / 140));
    setNorm(next, true);
    render();
  });

  window.addEventListener("mouseup", () => {
    dragging = false;
  });

  canvas.addEventListener("dblclick", () => {
    onReset();
    render();
  });

  canvas.addEventListener("wheel", (e) => {
    e.preventDefault();
    const delta = e.deltaY < 0 ? 0.03 : -0.03;
    const next = Math.max(0, Math.min(1, getNorm() + delta));
    setNorm(next, true);
    render();
  }, { passive: false });

  return render;
}

// ---- Meter Rendering (60fps) -----------------------------------------------
function drawStereoMeter(canvas, l, r) {
  const ctx = canvas.getContext("2d");
  const w = canvas.width;
  const h = canvas.height;
  ctx.clearRect(0, 0, w, h);
  const barW = Math.floor((w - 3) / 2);

  const drawBar = (x, level) => {
    const clamped = Math.max(0, Math.min(1, Math.pow(level, 0.5)));
    const barH = Math.round(clamped * h);
    const grad = ctx.createLinearGradient(0, h, 0, 0);
    grad.addColorStop(0, "#6CC673");
    grad.addColorStop(0.75, "#FF9F1C");
    grad.addColorStop(0.95, "#F06A6E");
    ctx.fillStyle = "#17181A";
    ctx.fillRect(x, 0, barW, h);
    ctx.fillStyle = grad;
    ctx.fillRect(x, h - barH, barW, barH);
  };

  drawBar(0, l);
  drawBar(barW + 3, r);
}

// ---- Render Decks Grid -----------------------------------------------------
const deckUiRefs = new Map();

function dbToNorm(db) {
  // -24 .. +6 dB -> 0 .. 1 (0 dB = 0.8, center-ish visual if linear)
  if (db <= 0) return ((db + 24) / 24) * 0.5;
  return 0.5 + (db / 6) * 0.5;
}
function normToDb(norm) {
  if (norm <= 0.5) return -24 + (norm / 0.5) * 24;
  return ((norm - 0.5) / 0.5) * 6;
}

function renderDecks() {
  const grid = document.getElementById("decksGrid");
  grid.className = `decks-grid decks-${state.deckCount}`;
  grid.innerHTML = "";
  deckUiRefs.clear();

  for (let i = 0; i < state.deckCount; i++) {
    const deck = state.decks[i];
    const isPlaying = deck.trackId && state.playingTracks.has(deck.trackId);

    const card = document.createElement("section");
    card.className = `deck-card${isPlaying ? " is-playing" : ""}`;

    // Header
    const header = document.createElement("div");
    header.className = "deck-header";

    const badge = document.createElement("span");
    badge.className = "deck-badge";
    badge.textContent = deck.letter;

    const sel = document.createElement("select");
    sel.className = "deck-track-select";
    const emptyOpt = document.createElement("option");
    emptyOpt.value = "";
    emptyOpt.textContent = "— Select Audio Track —";
    sel.appendChild(emptyOpt);
    for (const tr of state.tracks) {
      const opt = document.createElement("option");
      opt.value = String(tr.id);
      opt.textContent = `${tr.name} (#${tr.id})`;
      if (deck.trackId === tr.id) opt.selected = true;
      sel.appendChild(opt);
    }
    sel.addEventListener("change", () => {
      deck.trackId = sel.value ? Number(sel.value) : null;
      void inspectDeckDevices(deck);
      renderDecks();
    });

    const assignWrap = document.createElement("div");
    assignWrap.className = "xf-assign";
    for (const side of ["A", "THRU", "B"]) {
      const b = document.createElement("button");
      b.textContent = side === "THRU" ? "—" : side;
      if (deck.assign === side) b.classList.add("active");
      b.addEventListener("click", () => {
        deck.assign = side;
        pushDeckVolume(deck);
        renderDecks();
      });
      assignWrap.appendChild(b);
    }

    header.append(badge, sel, assignWrap);

    // Session Slots (6 slots)
    const slotsGrid = document.createElement("div");
    slotsGrid.className = "slots-grid";
    for (let s = 0; s < 6; s++) {
      const slotData = state.sessionSlots.find((sl) => sl.trackId === deck.trackId && sl.scene === s);
      const btn = document.createElement("button");
      btn.className = "slot-btn";
      if (!slotData) {
        btn.classList.add("empty");
        btn.innerHTML = `<span class="slot-name">${s + 1}. Empty</span>`;
      } else {
        btn.classList.add("filled");
        if (slotData.state === "playing") btn.classList.add("playing");
        if (slotData.state === "queued") btn.classList.add("queued");
        btn.innerHTML = `<span class="slot-name">${s + 1}. ${slotData.name || "Clip"}</span>`;
      }
      btn.addEventListener("click", async () => {
        if (!deck.trackId) return;
        if (slotData && slotData.state === "playing") {
          await api.call("stop_slot", { trackId: deck.trackId });
        } else if (slotData) {
          await api.call("launch_slot", { trackId: deck.trackId, scene: s });
        } else {
          const file = await api.pickAudio();
          if (file) {
            await api.call("add_session_audio_file", { trackId: deck.trackId, scene: s, path: file });
          }
        }
        await syncFromNota();
      });
      slotsGrid.appendChild(btn);
    }

    // Body: EQ/Filter + Fader/Meter
    const body = document.createElement("div");
    body.className = "deck-body";

    const eqCol = document.createElement("div");
    eqCol.className = "eq-filter-col";

    const createEqRow = (label, getDb, setDb, getKill, setKill) => {
      const row = document.createElement("div");
      row.className = "knob-row";
      const meta = document.createElement("div");
      meta.className = "knob-meta";
      const lbl = document.createElement("span");
      lbl.className = "knob-label";
      lbl.textContent = label;
      const val = document.createElement("span");
      val.className = "knob-val";
      meta.append(lbl, val);

      const canvas = document.createElement("canvas");
      canvas.className = "knob-canvas";
      canvas.width = 42;
      canvas.height = 42;

      const renderKnob = attachKnob(
        canvas,
        () => dbToNorm(getDb()),
        (n, user) => {
          if (user && state.ai.running) abortAiMix("Manual EQ override");
          setDb(normToDb(n));
          pushDeckEq3(deck);
        },
        () => {
          setDb(0);
          pushDeckEq3(deck);
        },
        val,
        (n) => `${normToDb(n).toFixed(1)} dB`
      );

      const killBtn = document.createElement("button");
      killBtn.className = `kill-btn${getKill() ? " active" : ""}`;
      killBtn.textContent = "KILL";
      killBtn.addEventListener("click", () => {
        setKill(!getKill());
        killBtn.classList.toggle("active", getKill());
        pushDeckEq3(deck);
      });

      row.append(meta, canvas, killBtn);
      return { row, renderKnob };
    };

    const highRow = createEqRow(
      "HIGH",
      () => deck.highDb,
      (v) => { deck.highDb = v; },
      () => deck.killHigh,
      (v) => { deck.killHigh = v; }
    );
    const midRow = createEqRow(
      "MID",
      () => deck.midDb,
      (v) => { deck.midDb = v; },
      () => deck.killMid,
      (v) => { deck.killMid = v; }
    );
    const lowRow = createEqRow(
      "LOW",
      () => deck.lowDb,
      (v) => { deck.lowDb = v; },
      () => deck.killLow,
      (v) => { deck.killLow = v; }
    );

    // Filter row
    const fltRow = document.createElement("div");
    fltRow.className = "knob-row";
    const fltMeta = document.createElement("div");
    fltMeta.className = "knob-meta";
    const fltLbl = document.createElement("span");
    fltLbl.className = "knob-label";
    fltLbl.textContent = "FILTER";
    const fltVal = document.createElement("span");
    fltVal.className = "knob-val";
    fltMeta.append(fltLbl, fltVal);

    const fltCanvas = document.createElement("canvas");
    fltCanvas.className = "knob-canvas";
    fltCanvas.width = 42;
    fltCanvas.height = 42;
    const renderFltKnob = attachKnob(
      fltCanvas,
      () => deck.filterNorm,
      (n, user) => {
        if (user && state.ai.running) abortAiMix("Manual Filter override");
        deck.filterNorm = n;
        pushDeckFilter(deck);
      },
      () => {
        deck.filterNorm = 0.5;
        pushDeckFilter(deck);
      },
      fltVal,
      (n) => (Math.abs(n - 0.5) <= 0.04 ? "OFF" : n < 0.5 ? "LPF" : "HPF")
    );
    const fltRst = document.createElement("button");
    fltRst.className = "kill-btn";
    fltRst.textContent = "RST";
    fltRst.addEventListener("click", () => {
      deck.filterNorm = 0.5;
      renderFltKnob();
      pushDeckFilter(deck);
    });
    fltRow.append(fltMeta, fltCanvas, fltRst);

    eqCol.append(highRow.row, midRow.row, lowRow.row, fltRow);

    // Fader & Meter Column
    const faderCol = document.createElement("div");
    faderCol.className = "fader-col";

    const fmWrap = document.createElement("div");
    fmWrap.className = "fader-meter-wrap";

    const meterCanvas = document.createElement("canvas");
    meterCanvas.className = "deck-meter-canvas";
    meterCanvas.width = 16;
    meterCanvas.height = 150;

    const faderInput = document.createElement("input");
    faderInput.type = "range";
    faderInput.className = "v-fader";
    faderInput.min = "0";
    faderInput.max = "1";
    faderInput.step = "0.005";
    faderInput.value = String(deck.fader);
    faderInput.addEventListener("input", () => {
      if (state.ai.running) abortAiMix("Manual fader override");
      deck.fader = Number(faderInput.value);
      pushDeckVolume(deck);
    });

    fmWrap.append(faderInput, meterCanvas);

    const stripBtns = document.createElement("div");
    stripBtns.className = "strip-buttons";

    const mkStripBtn = (text, cls, isActive, onClick) => {
      const b = document.createElement("button");
      b.className = `strip-btn ${cls}${isActive ? " active" : ""}`;
      b.textContent = text;
      b.addEventListener("click", onClick);
      return b;
    };

    const muteBtn = mkStripBtn("M", "mute", deck.muted, async () => {
      if (!deck.trackId) return;
      deck.muted = !deck.muted;
      await api.call("set_track_mute", { trackId: deck.trackId, mute: deck.muted });
      renderDecks();
    });
    const soloBtn = mkStripBtn("S", "solo", deck.soloed, async () => {
      if (!deck.trackId) return;
      deck.soloed = !deck.soloed;
      await api.call("set_track_solo", { trackId: deck.trackId, solo: deck.soloed });
      renderDecks();
    });
    const cueBtn = mkStripBtn("CUE", "cue", deck.cue, () => {
      deck.cue = !deck.cue;
      cueBtn.classList.toggle("active", deck.cue);
    });

    stripBtns.append(muteBtn, soloBtn, cueBtn);
    faderCol.append(fmWrap, stripBtns);
    body.append(eqCol, faderCol);

    // Footer (Load Audio / Stop Deck)
    const footer = document.createElement("div");
    footer.className = "deck-footer";
    const loadBtn = document.createElement("button");
    loadBtn.className = "btn";
    loadBtn.textContent = "+ Load Audio / Suno Stem";
    loadBtn.addEventListener("click", async () => {
      if (!deck.trackId) return;
      const file = await api.pickAudio();
      if (!file) return;
      await api.call("add_session_audio_file", { trackId: deck.trackId, scene: 0, path: file });
      await syncFromNota();
    });
    const stopBtn = document.createElement("button");
    stopBtn.className = "btn";
    stopBtn.textContent = "■ Stop Deck";
    stopBtn.addEventListener("click", async () => {
      if (!deck.trackId) return;
      await api.call("stop_slot", { trackId: deck.trackId });
      await syncFromNota();
    });
    footer.append(loadBtn, stopBtn);

    card.append(header, slotsGrid, body, footer);
    grid.appendChild(card);

    deckUiRefs.set(deck.letter, {
      meterCanvas,
      renderHigh: highRow.renderKnob,
      renderMid: midRow.renderKnob,
      renderLow: lowRow.renderKnob,
      renderFilter: renderFltKnob,
      faderInput,
    });
  }
}

// ---- Nota Sync & Setup -----------------------------------------------------
async function inspectDeckDevices(deck) {
  if (!deck.trackId) return;
  const tr = state.tracks.find((t) => t.id === deck.trackId);
  if (!tr) return;
  const eq = tr.devices?.find((d) => d.builtinKind === 16);
  const flt = tr.devices?.find((d) => d.builtinKind === 7);
  deck.eq3Idx = eq ? eq.index : -1;
  deck.filterIdx = flt ? flt.index : -1;
  if (deck.filterIdx >= 0) {
    try {
      const params = await api.call("get_device_params", { trackId: deck.trackId, deviceIndex: deck.filterIdx });
      if (Array.isArray(params)) {
        const cut = params.find((p) => /cutoff|freq/i.test(p.name));
        const typ = params.find((p) => /type|mode/i.test(p.name));
        if (cut) deck.filterCutoffParam = cut.index;
        if (typ) deck.filterTypeParam = typ.index;
      }
    } catch {
      // keep defaults
    }
  }
}

async function setupDjDecksInNota() {
  const btn = document.getElementById("btnSetupDecks");
  btn.disabled = true;
  btn.textContent = "Setting up…";
  try {
    await syncFromNota();
    for (let i = 0; i < state.deckCount; i++) {
      const deck = state.decks[i];
      if (!deck.trackId) {
        const id = await api.call("add_audio_track");
        await api.call("rename_track", { trackId: id, name: `Deck ${deck.letter}` });
        await api.call("set_track_color", { trackId: id, colorIndex: i % 8 });
        deck.trackId = id;
      }
      const ov = await api.call("get_overview");
      const tr = ov?.tracks?.find((t) => t.id === deck.trackId);
      const hasEq3 = tr?.devices?.some((d) => d.builtinKind === 16);
      const hasFlt = tr?.devices?.some((d) => d.builtinKind === 7);
      if (!hasEq3) await api.call("add_device", { trackId: deck.trackId, kind: 16 });
      if (!hasFlt) await api.call("add_device", { trackId: deck.trackId, kind: 7 });
    }
    await api.call("set_launch_quant", { beats: state.quantBeats });
    await syncFromNota();
  } finally {
    btn.disabled = false;
    btn.textContent = "Setup DJ Decks";
  }
}

async function syncFromNota() {
  try {
    const [info, ov, sess, key] = await Promise.all([
      api.call("get_engine_info", {}, { timeoutMs: 2500 }),
      api.call("get_overview", {}, { timeoutMs: 3000 }),
      api.call("get_session", {}, { timeoutMs: 3000 }),
      api.call("get_project_key", {}, { timeoutMs: 2000 }).catch(() => null),
    ]);

    state.connected = true;
    document.getElementById("connDot").classList.add("online");
    document.getElementById("connText").textContent = `Nota ${info?.version || ""} · Connected`;

    state.bpm = Number(ov?.bpm ?? 124);
    state.playing = Boolean(ov?.playing);
    document.getElementById("bpmInput").value = state.bpm.toFixed(1);
    document.getElementById("btnPlay").classList.toggle("playing", state.playing);

    if (key) {
      state.key = typeof key === "string" ? key : key.key || "—";
      document.getElementById("projectKey").textContent = state.key;
    }

    state.tracks = (ov?.tracks || []).filter((t) => t.type === "Audio");
    state.sessionSlots = sess?.filledSlots || [];
    state.playingTracks.clear();
    for (const p of sess?.playing || []) {
      state.playingTracks.set(p.trackId, p.playingScene);
    }

    // Auto-assign first N audio tracks if unassigned
    for (let i = 0; i < state.decks.length; i++) {
      if (!state.decks[i].trackId && state.tracks[i]) {
        state.decks[i].trackId = state.tracks[i].id;
      }
      await inspectDeckDevices(state.decks[i]);
    }
    renderDecks();
  } catch {
    state.connected = false;
    document.getElementById("connDot").classList.remove("online");
    document.getElementById("connText").textContent = "Waiting for Nota MCP (127.0.0.1:3900)…";
  }
}

// ---- AI Intelligent Mix Engine ---------------------------------------------
function abortAiMix(reason = "Stopped") {
  if (state.ai.rafId) cancelAnimationFrame(state.ai.rafId);
  state.ai.running = false;
  state.ai.rafId = null;
  document.getElementById("btnAutoMix").classList.remove("hidden");
  document.getElementById("btnAbortMix").classList.add("hidden");
  document.getElementById("aiStatus").textContent = reason;
  document.getElementById("aiProgressFill").style.width = "0%";
}

async function startAiMix() {
  if (state.ai.running) return;
  const dir = document.getElementById("aiDirection").value;
  const style = document.getElementById("aiStyle").value;
  const bars = Number(document.getElementById("aiBars").value) || 8;

  const deckA = state.decks[0];
  const deckB = state.decks[1];
  const fromDeck = dir === "A->B" ? deckA : deckB;
  const toDeck = dir === "A->B" ? deckB : deckA;

  if (!fromDeck.trackId || !toDeck.trackId) {
    document.getElementById("aiStatus").textContent = "Assign Deck A & B first!";
    return;
  }

  // Launch incoming deck's first filled slot if not already playing
  if (!state.playingTracks.has(toDeck.trackId)) {
    const firstSlot = state.sessionSlots.find((s) => s.trackId === toDeck.trackId);
    if (firstSlot) {
      await api.call("launch_slot", { trackId: toDeck.trackId, scene: firstSlot.scene });
    }
  }
  if (!state.playing) {
    await api.call("play");
  }

  const beats = bars * 4;
  const durationMs = (beats / Math.max(40, state.bpm)) * 60 * 1000;

  state.ai = {
    running: true,
    rafId: null,
    startTime: performance.now(),
    durationMs,
    direction: dir,
    style,
  };

  document.getElementById("btnAutoMix").classList.add("hidden");
  document.getElementById("btnAbortMix").classList.remove("hidden");
  document.getElementById("aiStatus").textContent = `Mixing ${dir} (${style.replace("_", " ")})…`;

  // Initial setup for Bass Swap
  if (style === "bass_swap") {
    toDeck.lowDb = -24;
    pushDeckEq3(toDeck);
    deckUiRefs.get(toDeck.letter)?.renderLow();
  }

  let swapped = false;

  const tick = (now) => {
    if (!state.ai.running) return;
    const elapsed = now - state.ai.startTime;
    const p = Math.max(0, Math.min(1, elapsed / state.ai.durationMs));
    document.getElementById("aiProgressFill").style.width = `${(p * 100).toFixed(1)}%`;

    // Crossfader interpolation
    const targetXf = dir === "A->B" ? -1 + 2 * p : 1 - 2 * p;
    if (style === "drop_cut") {
      applyCrossfader(p < 0.9 ? (dir === "A->B" ? -1 : 1) : (dir === "A->B" ? 1 : -1), false);
    } else {
      applyCrossfader(targetXf, false);
    }

    // Bass Swap at midpoint (50%)
    if (style === "bass_swap" && !swapped && p >= 0.5) {
      swapped = true;
      fromDeck.lowDb = -24;
      toDeck.lowDb = 0;
      pushDeckEq3(fromDeck);
      pushDeckEq3(toDeck);
      deckUiRefs.get(fromDeck.letter)?.renderLow();
      deckUiRefs.get(toDeck.letter)?.renderLow();
    }

    // Filter Sweep on outgoing deck
    if (style === "filter_sweep") {
      fromDeck.filterNorm = 0.5 + p * 0.45; // HPF sweep up
      pushDeckFilter(fromDeck);
      deckUiRefs.get(fromDeck.letter)?.renderFilter();
    }

    if (p >= 1) {
      // Restore outgoing deck EQ/Filter silently after fade out
      fromDeck.lowDb = 0;
      fromDeck.filterNorm = 0.5;
      pushDeckEq3(fromDeck);
      pushDeckFilter(fromDeck);
      deckUiRefs.get(fromDeck.letter)?.renderLow();
      deckUiRefs.get(fromDeck.letter)?.renderFilter();
      abortAiMix(`Transition ${dir} complete`);
      return;
    }

    state.ai.rafId = requestAnimationFrame(tick);
  };

  state.ai.rafId = requestAnimationFrame(tick);
}

// ---- 60fps Meter Polling Loop ----------------------------------------------
async function pollMeters() {
  if (state.connected) {
    try {
      const m = await api.call("get_master_meter", {}, { timeoutMs: 600 });
      if (m) {
        state.masterMeterL = Math.max(m.peakL || 0, state.masterMeterL * 0.85);
        state.masterMeterR = Math.max(m.peakR || 0, state.masterMeterR * 0.85);
        drawStereoMeter(document.getElementById("masterMeter"), state.masterMeterL, state.masterMeterR);
      }
      for (let i = 0; i < state.deckCount; i++) {
        const d = state.decks[i];
        if (!d.trackId) continue;
        const tm = await api.call("get_track_meter", { trackId: d.trackId }, { timeoutMs: 600 });
        const ui = deckUiRefs.get(d.letter);
        if (tm && ui) {
          d.meterL = Math.max(tm.peakL || 0, d.meterL * 0.82);
          d.meterR = Math.max(tm.peakR || 0, d.meterR * 0.82);
          drawStereoMeter(ui.meterCanvas, d.meterL, d.meterR);
        }
      }
    } catch {
      // ignore transient meter poll errors
    }
  }
  setTimeout(pollMeters, 45);
}

// ---- Wire Controls & Shortcuts ---------------------------------------------
function init() {
  renderDecks();

  document.getElementById("btnPlay").addEventListener("click", async () => {
    await api.call("play");
    await syncFromNota();
  });
  document.getElementById("btnStop").addEventListener("click", async () => {
    await api.call("stop");
    await syncFromNota();
  });
  document.getElementById("btnRefresh").addEventListener("click", () => void syncFromNota());
  document.getElementById("btnSetupDecks").addEventListener("click", () => void setupDjDecksInNota());

  document.getElementById("bpmInput").addEventListener("change", (e) => {
    const val = Math.max(40, Math.min(220, Number(e.target.value) || 124));
    state.bpm = val;
    void api.call("set_tempo", { bpm: val });
  });

  document.getElementById("btnTapTempo").addEventListener("click", () => {
    const now = performance.now();
    if (tapTimes.length > 0 && now - tapTimes[tapTimes.length - 1] > 2500) {
      tapTimes.length = 0;
    }
    tapTimes.push(now);
    if (tapTimes.length >= 2) {
      const diffs = [];
      for (let i = 1; i < tapTimes.length; i++) diffs.push(tapTimes[i] - tapTimes[i - 1]);
      const avg = diffs.reduce((a, b) => a + b, 0) / diffs.length;
      const bpm = Math.round((60000 / avg) * 10) / 10;
      if (bpm >= 40 && bpm <= 220) {
        state.bpm = bpm;
        document.getElementById("bpmInput").value = bpm.toFixed(1);
        void api.call("set_tempo", { bpm });
      }
    }
  });

  document.getElementById("quantSelect").addEventListener("change", (e) => {
    state.quantBeats = Number(e.target.value);
    void api.call("set_launch_quant", { beats: state.quantBeats });
  });

  // 2/4 Deck toggle
  document.querySelectorAll("#deckModeToggle .seg-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll("#deckModeToggle .seg-btn").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      state.deckCount = Number(btn.dataset.decks);
      renderDecks();
    });
  });

  // Crossfader & curves
  document.getElementById("crossfader").addEventListener("input", (e) => {
    applyCrossfader(Number(e.target.value), true);
  });
  document.querySelectorAll(".xf-snap").forEach((btn) => {
    btn.addEventListener("click", () => applyCrossfader(Number(btn.dataset.xf), true));
  });
  document.querySelectorAll("#curveSelect .seg-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll("#curveSelect .seg-btn").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      state.xfCurve = btn.dataset.curve;
      applyCrossfader(state.xfader, true);
    });
  });

  // Master Volume
  document.getElementById("masterVol").addEventListener("input", (e) => {
    const v = Number(e.target.value);
    state.masterVol = v;
    const db = v <= 0.001 ? "-∞" : (20 * Math.log10(v)).toFixed(1);
    document.getElementById("masterVolVal").textContent = `${db} dB`;
    void api.call("set_master_volume", { volume: v }, { coalesceKey: "master_vol" });
  });

  // AI Mix
  document.getElementById("btnAutoMix").addEventListener("click", () => void startAiMix());
  document.getElementById("btnAbortMix").addEventListener("click", () => abortAiMix("Aborted by DJ"));

  // Keyboard shortcuts
  window.addEventListener("keydown", (e) => {
    if (e.target.tagName === "INPUT" || e.target.tagName === "SELECT") return;
    if (e.code === "Space") {
      e.preventDefault();
      void api.call(state.playing ? "stop" : "play").then(syncFromNota);
    } else if (e.code === "ArrowLeft") {
      applyCrossfader(state.xfader - 0.1, true);
    } else if (e.code === "ArrowRight") {
      applyCrossfader(state.xfader + 0.1, true);
    }
  });

  void syncFromNota();
  setInterval(() => void syncFromNota(), 4000);
  void pollMeters();
}

init();
