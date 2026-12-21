// Audio workspace (Audition-style waveform editor): files, zoomable
// waveform / spectral view, selection editing, effects (Rust DSP in the
// desktop app, Web Audio fallbacks in a browser), loudness and level
// meters, recording, markers and export.

import { el, clear, iconButton, segmented, toggle, spin, propRow, section, sheet, confirm, prompt, toast, errorToast, store, save, clamp, formatTime, keyLabel, debounce, form, contextMenu, showMenu } from "../ui.js";
import { icon } from "../icons.js";
import { split, dock } from "../dock.js";
import { registerAll, item, run } from "../commands.js";
import { choose, addRecent } from "../files.js";
import { fs, native, audio as dspBridge, media } from "../bridge.js";
import { withExtensions } from "../app.js";
import { AudioDoc, silence, planarToInterleaved, interleavedToPlanar } from "./doc.js";

const ws = { id: "audio", title: "Audio", docs: [], doc: null, playing: false, spectral: store("audio:spectral", false), loop: false };
let ctxRef, canvas, overview, tabs, filesList, historyList, infoBox, loudBox, markersList, meterL, meterR, timeLabel, selLabel, playBtn, recBtn;
let audioCtx = null;
let playState = null;
let clipboard = null;
let noiseProfile = null;

const doc = () => ws.doc;
function ac() {
  if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)({ latencyHint: "interactive" });
  return audioCtx;
}

// --- view geometry -------------------------------------------------------------------------
function view(d = ws.doc) {
  if (!d.view) d.view = { start: 0, spp: Math.max(1, d.length / Math.max(200, canvas.clientWidth || 800)) };
  return d.view;
}
const xOf = (s) => (s - view().start) / view().spp;
const sOf = (x) => Math.round(view().start + x * view().spp);

function clampView() {
  const v = view(), d = ws.doc;
  const W = canvas.clientWidth || 800;
  v.spp = clamp(v.spp, 1 / 32, Math.max(1, d.length / Math.max(50, W - 20)) * 1.05);
  v.start = clamp(v.start, 0, Math.max(0, d.length - W * v.spp));
}

function zoomAt(f, x) {
  if (!ws.doc) return;
  const v = view();
  const s = v.start + x * v.spp;
  v.spp /= f;
  v.start = s - x * v.spp;
  clampView();
  draw();
}

function fit() {
  if (!ws.doc) return;
  ws.doc.view = null;
  view();
  draw();
}

// --- drawing ------------------------------------------------------------------------------
let frame = 0;
function draw() {
  if (!frame) frame = requestAnimationFrame(paint);
}

let specCache = null;
function paint() {
  frame = 0;
  const dpr = devicePixelRatio || 1;
  const W = canvas.clientWidth, H = canvas.clientHeight;
  if (canvas.width !== Math.round(W * dpr) || canvas.height !== Math.round(H * dpr)) { canvas.width = Math.round(W * dpr); canvas.height = Math.round(H * dpr); }
  const g = canvas.getContext("2d");
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  const cs = getComputedStyle(document.documentElement);
  g.fillStyle = cs.getPropertyValue("--bg-sunken");
  g.fillRect(0, 0, W, H);
  const d = ws.doc;
  if (!d) {
    g.fillStyle = cs.getPropertyValue("--text-3");
    g.font = "14px " + getComputedStyle(document.body).fontFamily;
    g.textAlign = "center";
    g.fillText("Open an audio file, drop one here, or press " + keyLabel("Mod+Shift+R") + " to record.", W / 2, H / 2);
    paintOverview();
    return;
  }
  clampView();
  const v = view();
  const RUL = 22, DB = 38;
  const lanes = d.channels;
  const laneH = (H - RUL) / lanes;
  // Selection.
  if (d.sel) {
    const a = xOf(d.sel.a), b = xOf(d.sel.b);
    g.fillStyle = "rgba(255,255,255,0.13)";
    g.fillRect(a, RUL, b - a, H - RUL);
  }
  if (ws.spectral) paintSpectral(g, W, H, RUL, laneH);
  for (let c = 0; c < lanes; c++) {
    const y0 = RUL + c * laneH, mid = y0 + laneH / 2, amp = laneH / 2 - 6;
    g.strokeStyle = "rgba(127,127,127,0.25)";
    g.beginPath(); g.moveTo(0, mid + 0.5); g.lineTo(W, mid + 0.5); g.stroke();
    for (const db of [-6, -12]) { const k = Math.pow(10, db / 20) * amp; g.beginPath(); g.moveTo(DB, mid - k + 0.5); g.lineTo(W, mid - k + 0.5); g.moveTo(DB, mid + k + 0.5); g.lineTo(W, mid + k + 0.5); g.stroke(); }
    if (!ws.spectral) {
      if (v.spp < 1.5) {
        // Sample-level: draw the line and points.
        g.strokeStyle = "#5ee28a";
        g.beginPath();
        const s0 = Math.floor(v.start), s1 = Math.min(d.length, Math.ceil(v.start + W * v.spp) + 1);
        for (let s = s0; s < s1; s++) { const x = xOf(s), y = mid - d.ch[c][s] * amp; s === s0 ? g.moveTo(x, y) : g.lineTo(x, y); }
        g.stroke();
        if (v.spp < 0.2) { g.fillStyle = "#5ee28a"; for (let s = s0; s < s1; s++) g.fillRect(xOf(s) - 2, mid - d.ch[c][s] * amp - 2, 4, 4); }
      } else {
        g.fillStyle = "#3fcf73";
        for (let x = 0; x < W; x++) {
          const [lo, hi] = d.range(c, v.start + x * v.spp, v.start + (x + 1) * v.spp);
          g.fillRect(x, mid - hi * amp, 1, Math.max(1, (hi - lo) * amp));
        }
      }
    }
    // dB scale.
    g.fillStyle = cs.getPropertyValue("--panel");
    g.fillRect(0, y0, DB, laneH);
    g.fillStyle = cs.getPropertyValue("--text-3");
    g.font = "9px " + cs.getPropertyValue("--mono");
    g.textAlign = "right";
    g.fillText(d.channels > 1 ? (c ? "R" : "L") : "M", DB - 4, y0 + 12);
    for (const db of [0, -6, -12]) { const k = Math.pow(10, db / 20) * amp; g.fillText(String(db), DB - 4, mid - k + 3); }
    g.fillText("-∞", DB - 4, mid + 3);
    g.fillStyle = cs.getPropertyValue("--border");
    g.fillRect(0, y0 + laneH - 1, W, 1);
  }
  // Markers.
  for (const m of d.markers) {
    const x = xOf(m.at);
    if (x < -2 || x > W + 2) continue;
    g.strokeStyle = "#ff9f0a";
    g.setLineDash([4, 3]);
    g.beginPath(); g.moveTo(x + 0.5, RUL); g.lineTo(x + 0.5, H); g.stroke();
    g.setLineDash([]);
    g.fillStyle = "#ff9f0a";
    g.textAlign = "left";
    g.fillText(m.name, x + 4, RUL + 10);
  }
  // Ruler.
  g.fillStyle = cs.getPropertyValue("--panel");
  g.fillRect(0, 0, W, RUL);
  g.fillStyle = cs.getPropertyValue("--text-3");
  g.strokeStyle = cs.getPropertyValue("--text-3");
  g.textAlign = "left";
  const secPerPx = v.spp / d.rate;
  const steps = [0.001, 0.002, 0.005, 0.01, 0.02, 0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600];
  const step = steps.find((s) => s / secPerPx >= 80) || 600;
  const t0 = v.start / d.rate, t1 = (v.start + W * v.spp) / d.rate;
  g.beginPath();
  for (let t = Math.floor(t0 / step) * step; t <= t1; t += step) {
    const x = Math.round(xOf(t * d.rate)) + 0.5;
    g.moveTo(x, 12); g.lineTo(x, RUL);
    g.fillText(formatTime(t), x + 3, 10);
  }
  g.stroke();
  if (d.sel) {
    g.fillStyle = "rgba(61,139,253,0.6)";
    g.fillRect(xOf(d.sel.a), 0, xOf(d.sel.b) - xOf(d.sel.a), 4);
  }
  // Cursor / playhead.
  const px = Math.round(xOf(ws.playing && playState ? playState.pos : d.cursor)) + 0.5;
  g.strokeStyle = ws.playing ? "#4fd1ff" : "#ffd60a";
  g.beginPath(); g.moveTo(px, 0); g.lineTo(px, H); g.stroke();
  paintOverview();
}

function paintOverview() {
  const dpr = devicePixelRatio || 1;
  const W = overview.clientWidth, H = overview.clientHeight;
  if (overview.width !== Math.round(W * dpr)) { overview.width = Math.round(W * dpr); overview.height = Math.round(H * dpr); }
  const g = overview.getContext("2d");
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, W, H);
  const d = ws.doc;
  if (!d) return;
  const spp = d.length / W;
  g.fillStyle = "#3fcf73aa";
  for (let x = 0; x < W; x++) {
    let lo = 0, hi = 0;
    for (let c = 0; c < d.channels; c++) { const [a, b] = d.range(c, x * spp, (x + 1) * spp); lo = Math.min(lo, a); hi = Math.max(hi, b); }
    g.fillRect(x, H / 2 - hi * (H / 2 - 2), 1, Math.max(1, (hi - lo) * (H / 2 - 2)));
  }
  const v = view();
  g.strokeStyle = "#fff";
  g.fillStyle = "rgba(255,255,255,0.12)";
  const a = v.start / spp, w = (canvas.clientWidth * v.spp) / spp;
  g.fillRect(a, 0, w, H);
  g.strokeRect(a + 0.5, 0.5, Math.max(2, w - 1), H - 1);
}

// Spectrogram of the visible range, cached per view.
function fftMag(input) {
  const n = input.length;
  const re = new Float32Array(input), im = new Float32Array(n);
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) { [re[i], re[j]] = [re[j], re[i]]; }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len, wr = Math.cos(ang), wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let k = 0; k < len / 2; k++) {
        const a = i + k, b = a + len / 2;
        const tr = re[b] * cr - im[b] * ci, ti = re[b] * ci + im[b] * cr;
        re[b] = re[a] - tr; im[b] = im[a] - ti; re[a] += tr; im[a] += ti;
        const ncr = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = ncr;
      }
    }
  }
  const out = new Float32Array(n / 2);
  for (let i = 0; i < n / 2; i++) out[i] = Math.hypot(re[i], im[i]);
  return out;
}

function paintSpectral(g, W, H, RUL, laneH) {
  const d = ws.doc, v = view();
  const key = [d.version, v.start, v.spp, W, H, d.channels].join(":");
  if (!specCache || specCache.key !== key) {
    const N = 1024;
    const win = new Float32Array(N).map((_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (N - 1)));
    const img = new ImageData(Math.max(1, Math.round(W)), Math.max(1, Math.round(H - RUL)));
    const cols = img.width, rows = img.height;
    const colorOf = (t) => {
      // Inferno-like ramp.
      const stops = [[0, 0, 4], [40, 11, 84], [101, 21, 110], [159, 42, 99], [212, 72, 66], [245, 125, 21], [250, 193, 39], [252, 255, 164]];
      const x = clamp(t, 0, 1) * (stops.length - 1), i = Math.floor(x), f = x - i;
      const a = stops[i], b = stops[Math.min(stops.length - 1, i + 1)];
      return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f, a[2] + (b[2] - a[2]) * f];
    };
    const laneRows = Math.floor(rows / d.channels);
    const buf = new Float32Array(N);
    for (let x = 0; x < cols; x += 2) {
      const center = Math.round(v.start + x * v.spp);
      for (let c = 0; c < d.channels; c++) {
        const src = d.ch[c];
        for (let i = 0; i < N; i++) { const s = center - N / 2 + i; buf[i] = (s >= 0 && s < src.length ? src[s] : 0) * win[i]; }
        const mag = fftMag(buf);
        for (let y = 0; y < laneRows; y++) {
          // Log frequency axis (20 Hz .. Nyquist).
          const f = 20 * Math.pow(d.rate / 2 / 20, 1 - y / laneRows);
          const bin = Math.min(N / 2 - 1, Math.round((f / (d.rate / 2)) * (N / 2)));
          const db = 20 * Math.log10(mag[bin] / (N / 4) + 1e-9);
          const [r, gg, b] = colorOf((db + 100) / 100);
          for (const xx of [x, x + 1]) {
            if (xx >= cols) continue;
            const o = ((c * laneRows + y) * cols + xx) * 4;
            img.data[o] = r; img.data[o + 1] = gg; img.data[o + 2] = b; img.data[o + 3] = 255;
          }
        }
      }
    }
    const cv = document.createElement("canvas");
    cv.width = cols; cv.height = rows;
    cv.getContext("2d").putImageData(img, 0, 0);
    specCache = { key, cv };
  }
  g.drawImage(specCache.cv, 0, RUL, W, H - RUL);
  if (d.sel) { g.fillStyle = "rgba(255,255,255,0.18)"; g.fillRect(xOf(d.sel.a), RUL, xOf(d.sel.b) - xOf(d.sel.a), H - RUL); }
}

// --- playback ------------------------------------------------------------------------------
function play(fromSel = true) {
  const d = ws.doc;
  if (!d) return;
  stop();
  const ctx = ac();
  ctx.resume();
  let a = d.cursor, b = d.length;
  if (fromSel && d.sel && d.sel.b - d.sel.a > 1) { a = d.sel.a; b = d.sel.b; }
  if (a >= d.length - 1) a = 0;
  const src = ctx.createBufferSource();
  src.buffer = d.toBuffer(ctx, a, b);
  src.loop = ws.loop;
  const split = ctx.createChannelSplitter(2);
  const anL = ctx.createAnalyser(), anR = ctx.createAnalyser();
  anL.fftSize = anR.fftSize = 1024;
  src.connect(ctx.destination);
  src.connect(split);
  split.connect(anL, 0);
  if (d.channels > 1) split.connect(anR, 1); else split.connect(anR, 0);
  const t0 = ctx.currentTime + 0.02;
  src.start(t0);
  playState = { src, a, b, t0, pos: a, anL, anR };
  ws.playing = true;
  playBtn.replaceChildren(icon("pause"));
  src.onended = () => { if (playState && playState.src === src) stop(true); };
  const tick = () => {
    if (!ws.playing || !playState || playState.src !== src) return;
    let p = (ctx.currentTime - t0) * d.rate;
    if (ws.loop) p = p % (b - a);
    playState.pos = Math.min(b, a + p);
    // Follow the playhead.
    const v = view(), W = canvas.clientWidth;
    if (xOf(playState.pos) > W * 0.92) { v.start = playState.pos - W * 0.1 * v.spp; clampView(); }
    meters(anL, anR);
    timeLabel.textContent = formatTime(playState.pos / d.rate);
    draw();
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}

function stop(ended) {
  if (playState) {
    try { playState.src.stop(); } catch {}
    if (!ended && ws.doc && !ws.doc.sel) ws.doc.cursor = Math.round(playState.pos);
  }
  playState = null;
  ws.playing = false;
  if (playBtn) playBtn.replaceChildren(icon("play"));
  meters();
  draw();
}

function meters(a, b) {
  const lv = (an) => {
    if (!an) return -Infinity;
    const buf = new Float32Array(an.fftSize);
    an.getFloatTimeDomainData(buf);
    let p = 0;
    for (const v of buf) p = Math.max(p, Math.abs(v));
    return p ? 20 * Math.log10(p) : -Infinity;
  };
  for (const [m, an] of [[meterL, a], [meterR, b]]) {
    const v = lv(an);
    m.style.setProperty("--off", (isFinite(v) ? clamp((-v / 60) * 100, 0, 100) : 100) + "%");
  }
}

// --- recording -------------------------------------------------------------------------------
let rec = null;
async function record() {
  if (rec) return stopRecord();
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false } });
  } catch (e) {
    return errorToast(new Error("Microphone access was denied or no microphone is connected."));
  }
  const ctx = ac();
  await ctx.resume();
  const srcNode = ctx.createMediaStreamSource(stream);
  const proc = ctx.createScriptProcessor(4096, 2, 2);
  const chunks = [[], []];
  proc.onaudioprocess = (e) => {
    for (let c = 0; c < 2; c++) chunks[c].push(new Float32Array(e.inputBuffer.getChannelData(Math.min(c, e.inputBuffer.numberOfChannels - 1))));
    const peak = chunks[0][chunks[0].length - 1].reduce((m, v) => Math.max(m, Math.abs(v)), 0);
    meterL.style.setProperty("--off", clamp((-(20 * Math.log10(peak + 1e-9)) / 60) * 100, 0, 100) + "%");
    timeLabel.textContent = "● " + formatTime((chunks[0].length * 4096) / ctx.sampleRate);
  };
  const mute = ctx.createGain();
  mute.gain.value = 0;
  srcNode.connect(proc); proc.connect(mute); mute.connect(ctx.destination);
  rec = { stream, proc, chunks, rate: ctx.sampleRate, srcNode, mute, into: ws.doc && store("audio:recInsert", false) ? ws.doc : null, at: ws.doc ? ws.doc.cursor : 0 };
  recBtn.classList.add("active");
  toast("Recording… press " + keyLabel("Mod+Shift+R") + " or the record button to stop.", { icon: "mic" });
}

function stopRecord() {
  const r = rec;
  rec = null;
  recBtn.classList.remove("active");
  r.proc.disconnect(); r.srcNode.disconnect(); r.mute.disconnect();
  for (const t of r.stream.getTracks()) t.stop();
  const join = (list) => { const n = list.reduce((a, b) => a + b.length, 0); const out = new Float32Array(n); let o = 0; for (const b of list) { out.set(b, o); o += b.length; } return out; };
  const data = [join(r.chunks[0]), join(r.chunks[1])];
  if (r.into && r.into.rate === r.rate) {
    r.into.replace(r.at, r.at, data.slice(0, r.into.channels), "Record");
  } else {
    const d = new AudioDoc(data, r.rate, "Recording " + new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }));
    attach(d);
  }
}

// --- documents ------------------------------------------------------------------------------
function attach(d) {
  ws.docs.push(d);
  d.on((kind) => {
    if (d !== ws.doc) return;
    specCache = null;
    draw();
    refreshPanels();
  });
  setActive(d);
}

function setActive(d) {
  stop();
  ws.doc = d;
  renderTabs();
  refreshPanels();
  fit();
  ctxRef.refresh();
}

async function closeDoc(d) {
  if (d.dirty && !(await confirm(`Save changes to “${d.name}”?`, "Your changes will be lost if you don't save them.", "Don't Save", true))) return;
  ws.docs.splice(ws.docs.indexOf(d), 1);
  if (ws.doc === d) setActive(ws.docs[0] || null);
  else renderTabs();
  if (!ws.docs.length) { ws.doc = null; renderTabs(); refreshPanels(); draw(); ctxRef.refresh(); }
}

function renderTabs() {
  clear(tabs);
  for (const d of ws.docs) {
    const t = el("div.doctab" + (d === ws.doc ? ".active" : ""), { title: d.path || d.name }, el("span", d.name), d.dirty ? el("i.dot") : null,
      el("button.iconbtn", { type: "button", on: { click: (e) => { e.stopPropagation(); closeDoc(d); } } }, icon("close")));
    t.addEventListener("mousedown", (e) => { if (e.button === 0 && d !== ws.doc) setActive(d); });
    tabs.append(t);
  }
  tabs.hidden = !ws.docs.length;
}

ws.open = async (path) => {
  const name = path.split(/[\\/]/).pop();
  const existing = ws.docs.find((d) => d.path === path);
  if (existing) return setActive(existing);
  const note = toast("Opening " + name + "…", { progress: 0.2 });
  try {
    let d;
    if (native && /\.wav$/i.test(name)) {
      // Exact decode (any bit depth, RF64) in Rust.
      const w = await dspBridge.wavDecode(path);
      d = AudioDoc.fromInterleaved(w.samples, w.channels, w.rate, name);
    } else {
      const bytes = await fs.read(path);
      const buf = await ac().decodeAudioData(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
      d = AudioDoc.fromBuffer(buf, name);
    }
    d.path = path;
    note.done("Opened " + name);
    attach(d);
  } catch (e) {
    note.close();
    throw new Error(`Cannot open ${name}: ${e.message || e}`);
  }
};

async function saveAs(format) {
  const d = ws.doc;
  if (!d) return;
  const opts = format ? { format } : await form("Export Audio", [
    { key: "format", label: "Format", type: "select", value: store("audio:fmt", "s24"), options: [{ value: "s16", label: "WAV 16-bit (dithered)" }, { value: "s24", label: "WAV 24-bit" }, { value: "f32", label: "WAV 32-bit float" }, ...(window.AudioEncoder && native ? [{ value: "m4a", label: "M4A (AAC)" }] : [])] },
    { key: "range", label: "Range", type: "select", value: d.sel ? "sel" : "all", options: [{ value: "all", label: "Whole file" }, ...(d.sel ? [{ value: "sel", label: "Selection only" }] : [])] },
  ], "Export…");
  if (!opts) return;
  save("audio:fmt", opts.format);
  const ext = opts.format === "m4a" ? "m4a" : "wav";
  const path = await choose({ mode: "save", title: "Export Audio", name: d.name.replace(/\.[^.]+$/, "") + "." + ext, filters: [{ name: ext.toUpperCase(), ext: [ext] }], purpose: "audio-save" });
  if (!path) return;
  const [a, b] = opts.range === "sel" && d.sel ? [d.sel.a, d.sel.b] : [0, d.length];
  try {
    if (ext === "wav") await fs.write(path, await dspBridge.wavEncode(d.interleaved(a, b), d.rate, d.channels, opts.format));
    else await writeM4a(d, a, b, path);
    if (opts.range !== "sel") { d.savedVersion = d.version; if (ext === "wav") { d.path = path; d.name = path.split(/[\\/]/).pop(); } }
    addRecent(path, "audio");
    renderTabs();
    ctxRef.refresh();
    toast("Saved " + path.split(/[\\/]/).pop(), { icon: "check" });
  } catch (e) { errorToast(e); }
}

async function writeM4a(d, a, b, path) {
  const chunks = [];
  let desc = null;
  const enc = new AudioEncoder({ output: (c, meta) => { if (meta && meta.decoderConfig && meta.decoderConfig.description) desc = new Uint8Array(meta.decoderConfig.description); const x = new Uint8Array(c.byteLength); c.copyTo(x); chunks.push({ x, dur: c.duration }); }, error: (e) => { throw e; } });
  enc.configure({ codec: "mp4a.40.2", sampleRate: d.rate, numberOfChannels: d.channels, bitrate: 256000 });
  for (let i = a; i < b; i += 4096) {
    const n = Math.min(4096, b - i);
    const planar = new Float32Array(n * d.channels);
    for (let c = 0; c < d.channels; c++) planar.set(d.ch[c].subarray(i, i + n), c * n);
    const ad = new AudioData({ format: "f32-planar", sampleRate: d.rate, numberOfFrames: n, numberOfChannels: d.channels, timestamp: Math.round(((i - a) / d.rate) * 1e6), data: planar });
    enc.encode(ad);
    ad.close();
  }
  await enc.flush();
  enc.close();
  const id = await media.muxBegin(path, [{ kind: "aac", sample_rate: d.rate, channels: d.channels, description: [...(desc || [])], timescale: d.rate }]);
  for (const c of chunks) await media.muxSample(id, 0, c.x, Math.round(((c.dur || 21333) / 1e6) * d.rate), 0, true);
  await media.muxFinish(id);
}

// --- editing ---------------------------------------------------------------------------------
function range() {
  const d = ws.doc;
  return d.sel && d.sel.b > d.sel.a ? [d.sel.a, d.sel.b] : [0, d.length];
}

function copy(cut) {
  const d = ws.doc;
  if (!d || !d.sel) return;
  clipboard = { data: d.ch.map((c) => c.slice(d.sel.a, d.sel.b)), rate: d.rate };
  if (cut) { d.replace(d.sel.a, d.sel.b, silence(d.channels, 0), "Cut"); d.cursor = d.sel.a; d.sel = null; }
}

function paste(mix) {
  const d = ws.doc;
  if (!clipboard) return;
  if (!d) { attach(new AudioDoc(clipboard.data.map((c) => c.slice()), clipboard.rate, "Pasted")); return; }
  let data = clipboard.data;
  if (data.length !== d.channels) data = Array.from({ length: d.channels }, (_, c) => data[Math.min(c, data.length - 1)]);
  const at = d.sel ? d.sel.a : d.cursor;
  if (mix) {
    const n = Math.min(data[0].length, d.length - at);
    d.process(at, at + n, (sl) => sl.map((c, k) => c.map((v, i) => v + data[k][i])), "Mix Paste");
  } else {
    d.replace(at, d.sel ? d.sel.b : at, data.map((c) => c.slice()), "Paste");
    d.sel = { a: at, b: at + data[0].length };
  }
}

function del() {
  const d = ws.doc;
  if (!d || !d.sel) return;
  d.replace(d.sel.a, d.sel.b, silence(d.channels, 0), "Delete");
  d.cursor = d.sel.a;
  d.sel = null;
}

function trimToSel() {
  const d = ws.doc;
  if (!d || !d.sel) return;
  const keep = d.ch.map((c) => c.slice(d.sel.a, d.sel.b));
  d.replace(0, d.length, keep, "Crop");
  d.sel = null;
  d.cursor = 0;
  fit();
}

function silenceSel() {
  const d = ws.doc;
  if (!d || !d.sel) return;
  d.process(d.sel.a, d.sel.b, (sl) => sl.map((c) => new Float32Array(c.length)), "Silence");
}

async function insertSilence() {
  const d = ws.doc;
  if (!d) return;
  const v = await form("Insert Silence", [{ key: "s", label: "Duration", value: 1, min: 0.001, max: 3600, step: 0.001, unit: " s" }]);
  if (!v) return;
  d.replace(d.cursor, d.cursor, silence(d.channels, Math.round(v.s * d.rate)), "Insert Silence");
}

// Effects: native Rust DSP where it exists, Web Audio fallbacks otherwise.
async function dsp(op, label, extraFn) {
  const d = ws.doc;
  if (!d) return;
  const [a, b] = range();
  const busy = toast(label + "…", { progress: 0.3 });
  try {
    const inter = d.interleaved(a, b);
    let res;
    try {
      res = await dspBridge.dsp(op, inter, d.channels, d.rate);
    } catch (e) {
      if (native || !webFallback[op.op]) throw e;
      res = { header: {}, samples: planarToInterleaved(await webFallback[op.op](d.ch.map((c) => c.slice(a, b)), d.rate, op)) };
    }
    const planar = interleavedToPlanar(res.samples, d.channels);
    d.replace(a, b, planar, label);
    if (d.sel) d.sel = { a, b: a + planar[0].length };
    busy.done(label + (extraFn ? " — " + extraFn(res.header) : ""));
    return res.header;
  } catch (e) {
    busy.close();
    errorToast(e);
  }
}

// Offline Web Audio implementations for the browser build.
const webFallback = {
  async eq(ch, rate, op) {
    return offline(ch, rate, (ctx, src) => {
      let node = src;
      for (const b of op.bands) { const f = ctx.createBiquadFilter(); f.type = { peak: "peaking", lowshelf: "lowshelf", highshelf: "highshelf", lowpass: "lowpass", highpass: "highpass", notch: "notch", bandpass: "bandpass" }[b.kind] || "peaking"; f.frequency.value = b.freq; f.Q.value = b.q || 0.707; f.gain.value = b.gain || 0; node.connect(f); node = f; }
      return node;
    });
  },
  async compress(ch, rate, op) {
    return offline(ch, rate, (ctx, src) => { const c = ctx.createDynamicsCompressor(); c.threshold.value = op.threshold; c.ratio.value = op.ratio; c.attack.value = op.attack / 1000; c.release.value = op.release / 1000; c.knee.value = op.knee ?? 6; const g = ctx.createGain(); g.gain.value = Math.pow(10, (op.makeup || 0) / 20); src.connect(c); c.connect(g); return g; });
  },
  async limit(ch, rate, op) {
    return offline(ch, rate, (ctx, src) => { const c = ctx.createDynamicsCompressor(); c.threshold.value = op.ceiling; c.ratio.value = 20; c.attack.value = 0.001; c.release.value = (op.release || 80) / 1000; c.knee.value = 0; src.connect(c); return c; });
  },
  async echo(ch, rate, op) {
    return offline(ch, rate, (ctx, src) => { const out = ctx.createGain(), dl = ctx.createDelay(5), fb = ctx.createGain(), wet = ctx.createGain(); dl.delayTime.value = op.delay / 1000; fb.gain.value = op.feedback; wet.gain.value = op.mix; src.connect(out); src.connect(dl); dl.connect(fb); fb.connect(dl); dl.connect(wet); wet.connect(out); return out; }, 2);
  },
};

async function offline(ch, rate, build, tail = 0) {
  const n = ch[0].length + Math.round(tail * rate);
  const ctx = new OfflineAudioContext(ch.length, n, rate);
  const buf = ctx.createBuffer(ch.length, ch[0].length, rate);
  ch.forEach((c, i) => buf.copyToChannel(c, i));
  const src = ctx.createBufferSource();
  src.buffer = buf;
  build(ctx, src).connect(ctx.destination);
  src.start();
  const out = await ctx.startRendering();
  return [...Array(ch.length).keys()].map((c) => out.getChannelData(c).slice(0, ch[0].length + (tail ? Math.round(tail * rate) : 0)));
}

function fade(out, curve = "smooth") {
  const d = ws.doc;
  if (!d) return;
  const [a, b] = d.sel ? [d.sel.a, d.sel.b] : out ? [Math.max(0, d.length - d.rate * 2), d.length] : [0, Math.min(d.length, d.rate * 2)];
  const shape = { linear: (t) => t, smooth: (t) => t * t * (3 - 2 * t), log: (t) => Math.sqrt(t), exp: (t) => t * t * t, power: (t) => Math.sin((t * Math.PI) / 2) }[curve];
  d.process(a, b, (sl) => sl.map((c) => c.map((v, i) => { const t = i / Math.max(1, c.length - 1); return v * shape(out ? 1 - t : t); })), out ? "Fade Out" : "Fade In");
}

async function effectDialog(title, fields, build, note) {
  const v = await form(title, fields, "Apply", note);
  if (!v) return;
  const op = build(v);
  return dsp(op, title.replace("…", ""));
}

const EQ_PRESETS = {
  "Flat": [],
  "Vocal presence": [{ kind: "highpass", freq: 80, q: 0.7 }, { kind: "peak", freq: 250, q: 1, gain: -2 }, { kind: "peak", freq: 3000, q: 1, gain: 3 }, { kind: "highshelf", freq: 10000, q: 0.7, gain: 2 }],
  "Low cut": [{ kind: "highpass", freq: 100, q: 0.7 }],
  "Telephone": [{ kind: "highpass", freq: 400, q: 0.7 }, { kind: "lowpass", freq: 3400, q: 0.7 }],
  "Bass boost": [{ kind: "lowshelf", freq: 120, q: 0.7, gain: 6 }],
  "De-mud": [{ kind: "peak", freq: 300, q: 1.2, gain: -4 }],
};

async function eqDialog() {
  const v = await form("Parametric Equalizer", [
    { key: "preset", label: "Preset", type: "select", value: "Vocal presence", options: Object.keys(EQ_PRESETS) },
    { key: "hp", label: "High-pass", value: 0, min: 0, max: 1000, unit: " Hz" },
    { key: "low", label: "Low shelf (100 Hz)", value: 0, min: -24, max: 24, step: 0.5, unit: " dB" },
    { key: "mid", label: "Bell gain", value: 0, min: -24, max: 24, step: 0.5, unit: " dB" },
    { key: "midf", label: "Bell frequency", value: 1000, min: 30, max: 18000, unit: " Hz" },
    { key: "midq", label: "Bell Q", value: 1, min: 0.1, max: 20, step: 0.1 },
    { key: "high", label: "High shelf (8 kHz)", value: 0, min: -24, max: 24, step: 0.5, unit: " dB" },
  ], "Apply", "The preset is applied first, then the bands below.");
  if (!v) return;
  const bands = [...EQ_PRESETS[v.preset]];
  if (v.hp > 0) bands.push({ kind: "highpass", freq: v.hp, q: 0.707 });
  if (v.low) bands.push({ kind: "lowshelf", freq: 100, q: 0.707, gain: v.low });
  if (v.mid) bands.push({ kind: "peak", freq: v.midf, q: v.midq, gain: v.mid });
  if (v.high) bands.push({ kind: "highshelf", freq: 8000, q: 0.707, gain: v.high });
  if (!bands.length) return;
  return dsp({ op: "eq", bands }, "Parametric Equalizer");
}

async function captureNoise() {
  const d = ws.doc;
  if (!d || !d.sel) return toast("Select a stretch of noise only (no speech/music) first.", { icon: "info" });
  try {
    const r = await dspBridge.dsp({ op: "noise_profile" }, d.interleaved(d.sel.a, d.sel.b), d.channels, d.rate);
    noiseProfile = r.header.profile;
    toast("Noise print captured. Now select the audio to clean and run Noise Reduction.", { icon: "check" });
  } catch (e) { errorToast(e); }
}

async function pitchShift() {
  const v = await form("Pitch Shifter", [{ key: "semi", label: "Semitones", value: 2, min: -24, max: 24, step: 0.5 }, { key: "keep", label: "Keep duration", type: "check", value: true }]);
  if (!v) return;
  const d = ws.doc;
  const ratio = Math.pow(2, v.semi / 12);
  if (!v.keep) return dsp({ op: "resample", to: Math.round(d.rate / ratio) }, "Pitch Shift").then(() => {});
  // Stretch by the ratio, then resample back to the original length (pitch changes, time stays).
  const [a, b] = range();
  const busy = toast("Pitch Shift…", { progress: 0.3 });
  try {
    const st = await dspBridge.dsp({ op: "stretch", factor: ratio }, d.interleaved(a, b), d.channels, d.rate);
    const target = Math.round(d.rate / ratio);
    const rs = await dspBridge.dsp({ op: "resample", to: target }, st.samples, d.channels, d.rate);
    d.replace(a, b, interleavedToPlanar(rs.samples, d.channels), "Pitch Shift");
    busy.done("Pitch shifted " + (v.semi > 0 ? "+" : "") + v.semi + " semitones");
  } catch (e) { busy.close(); errorToast(e); }
}

async function convertChannels(target) {
  const d = ws.doc;
  if (!d || d.channels === target) return;
  const data = target === 1 ? [d.ch[0].map((v, i) => (v + (d.ch[1] ? d.ch[1][i] : v)) / 2)] : [d.ch[0].slice(), d.ch[0].slice()];
  const nd = new AudioDoc(data, d.rate, d.name.replace(/\.[^.]+$/, "") + (target === 1 ? " (mono)" : " (stereo)"));
  attach(nd);
}

async function analyze() {
  const d = ws.doc;
  if (!d) return;
  const [a, b] = range();
  try {
    const r = await dspBridge.dsp({ op: "loudness" }, d.interleaved(a, b), d.channels, d.rate);
    showLoudness(r.header, d.sel ? "Selection" : "Whole file");
  } catch (e) { errorToast(e); }
}

function showLoudness(h, scope) {
  clear(loudBox);
  const f = (v, u) => (v == null ? "—" : v.toFixed(1) + u);
  loudBox.append(el("div.muted", { style: { gridColumn: "1 / -1" } }, scope + (h.approximate ? " (approximate in the browser build)" : " (EBU R128)")),
    el("div.stat", el("b", f(h.integrated, "")), el("span", "Integrated LUFS")),
    el("div.stat", el("b", f(h.range, "")), el("span", "Loudness range LU")),
    el("div.stat", el("b", f(h.true_peak, "")), el("span", "True peak dBTP")),
    el("div.stat", el("b", f(h.sample_peak, "")), el("span", "Sample peak dBFS")),
    el("div.stat", el("b", f(h.short_term_max, "")), el("span", "Max short-term")),
    el("div.stat", el("b", f(h.momentary_max, "")), el("span", "Max momentary")));
}

// --- panels ----------------------------------------------------------------------------------
function refreshPanels() {
  clear(filesList);
  for (const d of ws.docs) filesList.append(el("div.item" + (d === ws.doc ? ".selected" : ""), { on: { click: () => setActive(d) } }, icon("music"), el("span.name", d.name), el("span.muted", formatTime(d.duration))));
  if (!ws.docs.length) filesList.append(el("div.empty", "No files open"));
  clear(historyList);
  const d = ws.doc;
  if (d) {
    historyList.append(el("div.item", icon("music"), el("span.name", "Open")));
    for (const s of d.undoStack) historyList.append(el("div.item", icon("history"), el("span.name", s.label)));
    for (const s of [...d.redoStack].reverse()) historyList.append(el("div.item", { style: { opacity: 0.45 } }, icon("history"), el("span.name", s.label)));
  }
  clear(infoBox);
  if (d) {
    infoBox.append(
      propRow("Sample rate", el("span", d.rate + " Hz")), propRow("Channels", el("span", d.channels === 1 ? "Mono" : d.channels === 2 ? "Stereo" : d.channels)),
      propRow("Duration", el("span", formatTime(d.duration))), propRow("Samples", el("span", d.length.toLocaleString())),
      propRow("Size (32f)", el("span", ((d.length * d.channels * 4) / 1048576).toFixed(1) + " MB")));
  }
  clear(markersList);
  if (d) for (const m of d.markers) {
    const row = el("div.item", { on: { click: () => { d.cursor = m.at; draw(); }, dblclick: async () => { const n = await prompt("Marker name", m.name); if (n) { m.name = n; refreshPanels(); draw(); } } } }, icon("marker"), el("span.name", m.name), el("span.muted", formatTime(m.at / d.rate)));
    contextMenu(row, () => [{ label: "Rename…", action: async () => { const n = await prompt("Marker name", m.name); if (n) { m.name = n; refreshPanels(); draw(); } } }, { label: "Delete", action: () => { d.markers = d.markers.filter((x) => x !== m); refreshPanels(); draw(); } }]);
    markersList.append(row);
  }
  updateSelLabel();
  renderTabs();
  ctxRef && ctxRef.refresh();
}

function updateSelLabel() {
  const d = ws.doc;
  if (!d) { selLabel.textContent = ""; timeLabel.textContent = formatTime(0); return; }
  timeLabel.textContent = formatTime(d.cursor / d.rate);
  selLabel.textContent = d.sel ? `Selection ${formatTime(d.sel.a / d.rate)} – ${formatTime(d.sel.b / d.rate)}  (${formatTime((d.sel.b - d.sel.a) / d.rate)})` : "";
}

// --- pointer ---------------------------------------------------------------------------------
function bind(wrap) {
  let drag = null;
  canvas.addEventListener("pointerdown", (e) => {
    const d = ws.doc;
    if (!d || e.button !== 0) return;
    wrap.focus({ preventScroll: true });
    canvas.setPointerCapture(e.pointerId);
    const r = canvas.getBoundingClientRect();
    const s = clamp(sOf(e.clientX - r.left), 0, d.length);
    if (e.shiftKey && (d.sel || d.cursor)) {
      const anchor = d.sel ? (Math.abs(s - d.sel.a) < Math.abs(s - d.sel.b) ? d.sel.b : d.sel.a) : d.cursor;
      d.sel = { a: Math.min(anchor, s), b: Math.max(anchor, s) };
      drag = { anchor };
    } else if (d.sel && Math.abs(e.clientX - r.left - xOf(d.sel.a)) < 5) drag = { anchor: d.sel.b };
    else if (d.sel && Math.abs(e.clientX - r.left - xOf(d.sel.b)) < 5) drag = { anchor: d.sel.a };
    else { drag = { anchor: s }; d.sel = null; d.cursor = s; if (ws.playing) play(false); }
    updateSelLabel();
    draw();
  });
  canvas.addEventListener("pointermove", (e) => {
    const d = ws.doc;
    if (!d) return;
    const r = canvas.getBoundingClientRect();
    const x = e.clientX - r.left;
    canvas.style.cursor = d.sel && (Math.abs(x - xOf(d.sel.a)) < 5 || Math.abs(x - xOf(d.sel.b)) < 5) ? "ew-resize" : "text";
    if (!drag) return;
    const s = clamp(sOf(x), 0, d.length);
    if (Math.abs(s - drag.anchor) * (1 / view().spp) > 2) d.sel = { a: Math.min(drag.anchor, s), b: Math.max(drag.anchor, s) };
    // Auto-scroll at the edges.
    const v = view();
    if (x > r.width - 10) { v.start += 20 * v.spp; clampView(); }
    if (x < 10) { v.start -= 20 * v.spp; clampView(); }
    updateSelLabel();
    draw();
  });
  canvas.addEventListener("pointerup", () => { drag = null; });
  canvas.addEventListener("dblclick", () => { const d = ws.doc; if (d) { d.sel = { a: Math.round(view().start), b: Math.round(Math.min(d.length, view().start + canvas.clientWidth * view().spp)) }; updateSelLabel(); draw(); } });
  canvas.addEventListener("wheel", (e) => {
    if (!ws.doc) return;
    e.preventDefault();
    const r = canvas.getBoundingClientRect();
    if (e.ctrlKey || e.metaKey || e.altKey) zoomAt(Math.exp(-e.deltaY * 0.003), e.clientX - r.left);
    else { view().start += (e.deltaX || e.deltaY) * view().spp; clampView(); draw(); }
  }, { passive: false });
  overview.addEventListener("pointerdown", (e) => {
    if (!ws.doc) return;
    overview.setPointerCapture(e.pointerId);
    const go = (ev) => { const r = overview.getBoundingClientRect(); const s = ((ev.clientX - r.left) / r.width) * ws.doc.length; view().start = s - (canvas.clientWidth * view().spp) / 2; clampView(); draw(); };
    go(e);
    overview.onpointermove = go;
    overview.onpointerup = () => (overview.onpointermove = null);
  });
  contextMenu(canvas, () => {
    if (!ws.doc) return [item("app.open"), item("audio.record")];
    const I = (id) => item("audio." + id);
    return [I("cut"), I("copy"), I("paste"), I("mixPaste"), I("delete"), "-", I("crop"), I("silence"), I("insertSilence"), "-", I("fadeIn"), I("fadeOut"), I("normalize"), I("amplify"), "-", I("marker"), I("selectAll"), I("deselect")];
  });
  new ResizeObserver(() => { specCache = null; draw(); }).observe(canvas);
}

// --- commands & menus -----------------------------------------------------------------------
function commands() {
  const has = () => !!ws.doc;
  const sel = () => !!(ws.doc && ws.doc.sel);
  const C = (id, label, fn, extra = {}) => ({ id: "audio." + id, label, run: fn, scope: "audio", enabled: has, ...extra });
  registerAll([
    C("new", "New Audio File…", async () => {
      const v = await form("New Audio File", [{ key: "rate", label: "Sample rate", type: "select", value: "48000", options: ["44100", "48000", "96000"] }, { key: "ch", label: "Channels", type: "select", value: "2", options: [{ value: "1", label: "Mono" }, { value: "2", label: "Stereo" }] }, { key: "s", label: "Length", value: 10, min: 0.1, max: 36000, unit: " s" }]);
      if (v) attach(new AudioDoc(silence(+v.ch, Math.round(v.s * +v.rate)), +v.rate, "Untitled"));
    }, { key: "Mod+N", icon: "plus", enabled: undefined, category: "File" }),
    C("save", "Save / Export…", () => saveAs(), { key: "Mod+S", icon: "save", category: "File" }),
    C("close", "Close", () => closeDoc(ws.doc), { key: "Mod+W", category: "File" }),
    C("record", "Record", record, { key: "Mod+Shift+R", icon: "record", enabled: undefined, category: "Transport" }),
    C("undo", "Undo", () => ws.doc.undo(), { key: "Mod+Z", icon: "undo", category: "Edit", enabled: () => ws.doc && ws.doc.undoStack.length > 0 }),
    C("redo", "Redo", () => ws.doc.redo(), { key: "Mod+Shift+Z, Mod+Y", icon: "redo", category: "Edit", enabled: () => ws.doc && ws.doc.redoStack.length > 0 }),
    C("cut", "Cut", () => copy(true), { key: "Mod+X", icon: "cut", category: "Edit", enabled: sel }),
    C("copy", "Copy", () => copy(false), { key: "Mod+C", icon: "copy", category: "Edit", enabled: sel }),
    C("paste", "Paste", () => paste(false), { key: "Mod+V", icon: "paste", category: "Edit", enabled: () => !!clipboard }),
    C("mixPaste", "Mix Paste", () => paste(true), { key: "Mod+Shift+V", category: "Edit", enabled: () => !!clipboard && !!ws.doc }),
    C("delete", "Delete", del, { key: "Delete, Backspace", icon: "trash", category: "Edit", enabled: sel }),
    C("crop", "Crop to Selection", trimToSel, { key: "Mod+T", category: "Edit", enabled: sel }),
    C("silence", "Silence", silenceSel, { category: "Edit", enabled: sel }),
    C("insertSilence", "Insert Silence…", insertSilence, { category: "Edit" }),
    C("selectAll", "Select All", () => { ws.doc.sel = { a: 0, b: ws.doc.length }; updateSelLabel(); draw(); }, { key: "Mod+A", category: "Edit" }),
    C("deselect", "Deselect", () => { ws.doc.sel = null; updateSelLabel(); draw(); }, { key: "Mod+Shift+A, Escape", category: "Edit" }),
    C("marker", "Add Marker", () => { const d = ws.doc; d.markers.push({ at: d.sel ? d.sel.a : d.cursor, name: "Marker " + (d.markers.length + 1) }); d.markers.sort((a, b) => a.at - b.at); refreshPanels(); draw(); }, { key: "M", icon: "marker", category: "Edit" }),

    C("amplify", "Amplify…", () => effectDialog("Amplify…", [{ key: "db", label: "Gain", value: 3, min: -60, max: 40, step: 0.1, unit: " dB" }], (v) => ({ op: "gain", db: v.db })), { category: "Effects" }),
    C("normalize", "Normalize (peak)…", () => effectDialog("Normalize…", [{ key: "peak", label: "Peak", value: -1, min: -40, max: 0, step: 0.1, unit: " dBFS" }], (v) => ({ op: "peak_normalize", peak: v.peak })), { icon: "normalize", category: "Effects" }),
    C("matchLoudness", "Match Loudness…", () => effectDialog("Match Loudness…", [{ key: "target", label: "Target", type: "select", value: "-14", options: [{ value: "-14", label: "-14 LUFS (Spotify, YouTube)" }, { value: "-16", label: "-16 LUFS (Apple, podcasts)" }, { value: "-23", label: "-23 LUFS (EBU R128 broadcast)" }, { value: "-24", label: "-24 LUFS (ATSC A/85)" }] }, { key: "peak", label: "True-peak limit", value: -1, min: -10, max: 0, step: 0.1, unit: " dBTP" }], (v) => ({ op: "normalize", target: +v.target, peak: v.peak })), { category: "Effects" }),
    C("fadeIn", "Fade In", () => fade(false, store("audio:fadeCurve", "smooth")), { icon: "fadeIn", category: "Effects" }),
    C("fadeOut", "Fade Out", () => fade(true, store("audio:fadeCurve", "smooth")), { icon: "fadeOut", category: "Effects" }),
    C("reverse", "Reverse", () => dsp({ op: "reverse" }, "Reverse"), { category: "Effects" }),
    C("invert", "Invert", () => dsp({ op: "invert" }, "Invert"), { category: "Effects" }),
    C("dc", "Remove DC Offset", () => dsp({ op: "dc" }, "DC Offset"), { category: "Effects" }),
    C("eq", "Parametric Equalizer…", eqDialog, { category: "Effects" }),
    C("compress", "Dynamics Compressor…", () => effectDialog("Dynamics Compressor…", [{ key: "threshold", label: "Threshold", value: -20, min: -60, max: 0, unit: " dB" }, { key: "ratio", label: "Ratio", value: 3, min: 1, max: 30, step: 0.1 }, { key: "attack", label: "Attack", value: 10, min: 0.1, max: 500, step: 0.1, unit: " ms" }, { key: "release", label: "Release", value: 150, min: 5, max: 3000, unit: " ms" }, { key: "knee", label: "Knee", value: 6, min: 0, max: 24, unit: " dB" }, { key: "makeup", label: "Make-up gain", value: 0, min: 0, max: 30, step: 0.5, unit: " dB" }], (v) => ({ op: "compress", ...v })), { category: "Effects" }),
    C("limit", "Hard Limiter…", () => effectDialog("Hard Limiter…", [{ key: "ceiling", label: "Ceiling", value: -1, min: -24, max: 0, step: 0.1, unit: " dB" }, { key: "release", label: "Release", value: 80, min: 5, max: 1000, unit: " ms" }], (v) => ({ op: "limit", ...v })), { category: "Effects" }),
    C("gate", "Noise Gate…", () => effectDialog("Noise Gate…", [{ key: "threshold", label: "Threshold", value: -45, min: -90, max: 0, unit: " dB" }, { key: "range", label: "Reduction", value: -60, min: -100, max: 0, unit: " dB" }, { key: "attack", label: "Attack", value: 1, min: 0.1, max: 100, step: 0.1, unit: " ms" }, { key: "hold", label: "Hold", value: 40, min: 0, max: 1000, unit: " ms" }, { key: "release", label: "Release", value: 120, min: 5, max: 2000, unit: " ms" }], (v) => ({ op: "gate", ...v })), { category: "Effects" }),
    C("captureNoise", "Capture Noise Print", captureNoise, { key: "Shift+P", category: "Effects" }),
    C("denoise", "Noise Reduction…", () => noiseProfile ? effectDialog("Noise Reduction…", [{ key: "reduction", label: "Reduce by", value: 12, min: 1, max: 60, unit: " dB" }, { key: "sensitivity", label: "Sensitivity", value: 1.5, min: 0.5, max: 6, step: 0.1 }], (v) => ({ op: "denoise", profile: noiseProfile, ...v })) : toast("Capture a noise print first (Effects ▸ Capture Noise Print).", { icon: "info" }), { key: "Mod+Shift+P", category: "Effects" }),
    C("reverb", "Reverb…", () => effectDialog("Reverb…", [{ key: "room", label: "Room size", value: 0.6, min: 0, max: 1, step: 0.01 }, { key: "damping", label: "Damping", value: 0.4, min: 0, max: 1, step: 0.01 }, { key: "wet", label: "Wet", value: 0.3, min: 0, max: 1, step: 0.01 }, { key: "width", label: "Width", value: 1, min: 0, max: 1, step: 0.01 }], (v) => ({ op: "reverb", ...v })), { category: "Effects" }),
    C("echo", "Echo…", () => effectDialog("Echo…", [{ key: "delay", label: "Delay", value: 350, min: 1, max: 4000, unit: " ms" }, { key: "feedback", label: "Feedback", value: 0.35, min: 0, max: 0.95, step: 0.01 }, { key: "mix", label: "Mix", value: 0.3, min: 0, max: 1, step: 0.01 }], (v) => ({ op: "echo", ...v })), { category: "Effects" }),
    C("stretch", "Stretch (keep pitch)…", () => effectDialog("Stretch…", [{ key: "pct", label: "New length", value: 110, min: 25, max: 400, unit: "%" }], (v) => ({ op: "stretch", factor: v.pct / 100 })), { category: "Effects" }),
    C("pitch", "Pitch Shifter…", pitchShift, { category: "Effects" }),
    C("resample", "Convert Sample Rate…", async () => { const v = await form("Convert Sample Rate", [{ key: "to", label: "New rate", type: "select", value: "48000", options: ["22050", "32000", "44100", "48000", "88200", "96000", "192000"] }]); if (!v) return; const d = ws.doc; const r = await dspBridge.dsp({ op: "resample", to: +v.to }, d.interleaved(), d.channels, d.rate).catch(errorToast); if (r) { const nd = AudioDoc.fromInterleaved(r.samples, d.channels, +v.to, d.name.replace(/\.[^.]+$/, "") + ` (${+v.to / 1000} kHz)`); attach(nd); } }, { category: "Effects" }),
    C("mono", "Convert to Mono", () => convertChannels(1), { category: "Effects" }),
    C("stereo", "Convert to Stereo", () => convertChannels(2), { category: "Effects" }),
    C("analyze", "Measure Loudness", analyze, { key: "Mod+Shift+L", icon: "histogram", category: "Analyze" }),

    C("play", "Play / Stop", () => (ws.playing ? stop() : play()), { key: "Space", icon: "play", category: "Transport" }),
    C("playAll", "Play from Cursor", () => (ws.playing ? stop() : play(false)), { key: "Shift+Space", category: "Transport" }),
    C("loop", "Loop Playback", () => { ws.loop = !ws.loop; }, { key: "Mod+Alt+L", category: "Transport", checked: () => ws.loop }),
    C("home", "Go to Start", () => { ws.doc.cursor = 0; ws.doc.view.start = 0; updateSelLabel(); draw(); }, { key: "Home", category: "Transport" }),
    C("end", "Go to End", () => { ws.doc.cursor = ws.doc.length; updateSelLabel(); draw(); }, { key: "End", category: "Transport" }),
    C("zoomIn", "Zoom In", () => zoomAt(1.6, canvas.clientWidth / 2), { key: "=", category: "View", icon: "zoom" }),
    C("zoomOut", "Zoom Out", () => zoomAt(1 / 1.6, canvas.clientWidth / 2), { key: "-", category: "View", icon: "zoomOut" }),
    C("zoomSel", "Zoom to Selection", () => { const d = ws.doc; if (!d.sel) return; view().spp = (d.sel.b - d.sel.a) / (canvas.clientWidth * 0.9); view().start = d.sel.a - (d.sel.b - d.sel.a) * 0.05; clampView(); draw(); }, { key: "Mod+E", category: "View" }),
    C("zoomFit", "Zoom Out Full", fit, { key: "\\", category: "View" }),
    C("spectral", "Spectral Frequency Display", () => { ws.spectral = !ws.spectral; save("audio:spectral", ws.spectral); specCache = null; draw(); }, { key: "Shift+D", category: "View", checked: () => ws.spectral, enabled: undefined }),
  ]);
}

function menus() {
  const I = (id) => item("audio." + id);
  return withExtensions("audio", [
    { label: "File", items: () => [I("new"), I("record"), "-", I("close"), I("save")] },
    { label: "Edit", items: () => [I("undo"), I("redo"), "-", I("cut"), I("copy"), I("paste"), I("mixPaste"), I("delete"), "-", I("crop"), I("silence"), I("insertSilence"), "-", I("selectAll"), I("deselect"), I("marker")] },
    { label: "Effects", items: () => [{ label: "Amplitude and Compression", submenu: [I("amplify"), I("normalize"), I("matchLoudness"), I("compress"), I("limit"), I("gate"), I("dc")] }, { label: "Fades", submenu: [I("fadeIn"), I("fadeOut"), "-", ...["linear", "smooth", "log", "exp", "power"].map((c) => ({ label: { linear: "Linear", smooth: "S-curve", log: "Logarithmic", exp: "Exponential", power: "Equal power" }[c], checked: store("audio:fadeCurve", "smooth") === c, action: () => save("audio:fadeCurve", c) }))] }, I("eq"), { label: "Noise Reduction", submenu: [I("captureNoise"), I("denoise")] }, { label: "Delay and Reverb", submenu: [I("echo"), I("reverb")] }, { label: "Time and Pitch", submenu: [I("stretch"), I("pitch")] }, "-", I("reverse"), I("invert"), "-", I("resample"), I("mono"), I("stereo")] },
    { label: "Analyze", items: () => [I("analyze")] },
    { label: "View", items: () => [I("zoomIn"), I("zoomOut"), I("zoomSel"), I("zoomFit"), "-", I("spectral"), "-", item("app.theme")] },
    { label: "Transport", items: () => [I("play"), I("playAll"), I("loop"), I("record"), "-", I("home"), I("end")] },
  ]);
}

export default Object.assign(ws, {
  menus,
  fileFilters: () => [{ name: "Audio", ext: ["wav", "mp3", "m4a", "aac", "ogg", "oga", "opus", "flac", "mp4", "mov", "webm"] }],
  docTitle: () => (ws.doc ? ws.doc.name + (ws.doc.dirty ? " — Edited" : "") : ""),
  dirty: () => ws.docs.some((d) => d.dirty),
  activate() { draw(); },
  deactivate() { stop(); },
  api: {
    get doc() { return ws.doc; },
    // Planar Float32 channels of the selection (or the whole file).
    selection: () => (ws.doc ? (() => { const [a, b] = range(); return { rate: ws.doc.rate, channels: ws.doc.ch.map((c) => c.slice(a, b)) }; })() : null),
    replaceSelection(channels, label = "Extension") { const [a, b] = range(); ws.doc.replace(a, b, channels, label); },
    // Insert audio at the cursor (replacing a selection), or open it as a new file.
    insert(channels, rate, label = "Insert", name = "Untitled") {
      const d = ws.doc;
      if (!d || d.rate !== rate) { attach(new AudioDoc(channels, rate, name)); return; }
      let data = channels;
      if (data.length !== d.channels) data = Array.from({ length: d.channels }, (_, c) => data[Math.min(c, data.length - 1)]);
      const at = d.sel ? d.sel.a : d.cursor;
      d.replace(at, d.sel ? d.sel.b : at, data.map((c) => c.slice()), label);
      d.sel = { a: at, b: at + data[0].length };
      refreshPanels();
      draw();
    },
    // Add a marker at a sample position.
    marker(at, name) { const d = ws.doc; if (!d) return; d.markers.push({ at, name }); d.markers.sort((a, b) => a.at - b.at); refreshPanels(); draw(); },
  },
  async mount(root, context) {
    ctxRef = context;
    commands();
    canvas = el("canvas");
    overview = el("canvas");
    const wrap = el("div.wave-editor", { tabindex: 0 }, canvas);
    tabs = el("div.doctabs");
    timeLabel = el("span.tc", { style: { font: "15px var(--mono)", color: "#4fd1ff" } }, "00:00.000");
    selLabel = el("span.muted");
    playBtn = el("button.iconbtn", { type: "button", dataset: { tip: "Play/Stop", key: "Space" }, on: { click: () => run("audio.play") } }, icon("play"));
    recBtn = el("button.iconbtn", { type: "button", dataset: { tip: "Record", key: "Mod+Shift+R" }, style: { color: "var(--danger)" }, on: { click: record } }, icon("record"));
    const transport = el("div.toolbar", timeLabel, el("span.sep"),
      iconButton("toStart", "Go to start (Home)", () => run("audio.home")), playBtn,
      iconButton("stop", "Stop", () => stop()), recBtn,
      iconButton("loop", "Loop", (e) => { ws.loop = !ws.loop; e.currentTarget.classList.toggle("active", ws.loop); }),
      el("span.sep"), iconButton("zoomOut", "Zoom out (-)", () => run("audio.zoomOut")), iconButton("zoom", "Zoom in (=)", () => run("audio.zoomIn")), iconButton("maximize", "Zoom out full (\\)", fit),
      el("span.sep"), segmented([{ value: false, label: "Waveform", icon: "wave" }, { value: true, label: "Spectral", icon: "spectrum" }], ws.spectral, (v) => { ws.spectral = v; save("audio:spectral", v); specCache = null; draw(); }),
      el("span", { style: { flex: 1 } }), selLabel);
    const center = el("div.audio-center", tabs, transport, el("div.wave-overview", overview), el("div.wave-wrap", wrap));
    filesList = el("div.list");
    historyList = el("div.list");
    infoBox = el("div");
    loudBox = el("div.loud", el("div.empty", { style: { gridColumn: "1 / -1" } }, "Analyze ▸ Measure Loudness"));
    markersList = el("div.list");
    meterL = el("i", { style: { "--off": "100%" } });
    meterR = el("i", { style: { "--off": "100%" } });
    const left = dock([{ id: "files", title: "Files", node: filesList }, { id: "markers", title: "Markers", node: markersList }, { id: "history", title: "History", node: historyList }], "audio:left");
    const right = dock([{ id: "loud", title: "Loudness", node: el("div", loudBox, el("div.row", el("button.btn.small", { type: "button", on: { click: analyze } }, icon("histogram"), "Measure"))) }, { id: "info", title: "Properties", node: infoBox }], "audio:right");
    const meter = el("div.big-meter", el("div.meter", meterL), el("div.meter", meterR));
    root.append(split("h", [{ node: left, size: 230, min: 160 }, { node: center, size: "1fr" }, { node: right, size: 270, min: 200 }, { node: meter, size: 46, min: 40 }], "audio:main"));
    bind(wrap);
    wrap.addEventListener("dragover", (e) => e.preventDefault());
    refreshPanels();
    draw();
  },
});
