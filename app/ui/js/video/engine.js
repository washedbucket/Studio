// Playback engine: media loading (video elements, decoded audio, peaks,
// thumbnails), the WebAudio mix graph (shared with export), frame-accurate
// seeking and compositing of the program at time t.

import { drawShape, drawTitle, titleAnimated, wiggle } from "./motion.js";
import { media as mediaBridge, fs, native } from "../bridge.js";

// --- media runtime ---------------------------------------------------------------------
// media id -> {url, image, pool: [], buffer, peaks, thumbs, thumbVideo}
const runtime = new Map();

export function rt(m) {
  let r = runtime.get(m.id);
  if (!r) runtime.set(m.id, (r = { pool: [], thumbs: new Map(), pending: new Map() }));
  return r;
}

function waitEvent(el, name, ms = 4000) {
  return new Promise((resolve) => {
    let done = false;
    const fin = (ok) => { if (!done) { done = true; el.removeEventListener(name, on); clearTimeout(t); resolve(ok); } };
    const on = () => fin(true);
    const t = setTimeout(() => fin(false), ms);
    el.addEventListener(name, on, { once: true });
  });
}

// Load a file into the media pool description: {kind, duration, width, height, hasVideo, hasAudio}.
export async function probe(path, name) {
  const ext = name.split(".").pop().toLowerCase();
  const url = await mediaBridge.url(path);
  if (["png", "jpg", "jpeg", "webp", "gif", "bmp", "avif"].includes(ext)) {
    const img = new Image();
    img.src = url;
    await img.decode();
    return { kind: "image", url, width: img.naturalWidth, height: img.naturalHeight, duration: 5, hasVideo: false, hasAudio: false, image: img };
  }
  const isAudio = ["wav", "mp3", "m4a", "aac", "ogg", "oga", "opus", "flac"].includes(ext);
  const el = document.createElement(isAudio ? "audio" : "video");
  el.preload = "auto";
  el.muted = true;
  el.playsInline = true;
  el.crossOrigin = "anonymous";
  el.src = url;
  const ok = await waitEvent(el, "loadedmetadata", 15000);
  if (!ok) throw new Error(`Cannot read ${name}. This system has no decoder for it.`);
  const info = { kind: isAudio ? "audio" : "video", url, duration: el.duration, width: el.videoWidth || 0, height: el.videoHeight || 0, hasVideo: !isAudio && el.videoWidth > 0, hasAudio: isAudio };
  if (!isAudio) {
    // Audio presence: prefer the demuxer's answer (native), else try decoding.
    if (native && /^(mp4|mov|m4v)$/.test(ext)) {
      try {
        const p = await mediaBridge.probe(path);
        info.hasAudio = p.tracks.some((t) => t.kind === "audio");
        const v = p.tracks.find((t) => t.kind === "video");
        if (v) info.fps = Math.round(v.rate * 1000) / 1000;
      } catch {}
    // decided when audio is decoded
    } else info.hasAudio = undefined;
  }
  el.removeAttribute("src");
  el.load();
  return info;
}

let audioCtx = null;
export function context() {
  if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)({ sampleRate: 48000, latencyHint: "interactive" });
  return audioCtx;
}

// Decode a media file's audio (for playback, waveform and export).
export async function loadAudio(m) {
  const r = rt(m);
  if (r.buffer || r.audioFailed) return r.buffer;
  if (r.audioPromise) return r.audioPromise;
  r.audioPromise = (async () => {
    try {
      const bytes = native ? await fs.read(m.path) : new Uint8Array(await (await fetch(m.url)).arrayBuffer());
      const buf = await context().decodeAudioData(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
      r.buffer = buf;
      r.peaks = peaks(buf);
      if (m.hasAudio === undefined) m.hasAudio = true;
      return buf;
    } catch (e) {
      r.audioFailed = true;
      if (m.hasAudio === undefined) m.hasAudio = false;
      return null;
    }
  })();
  return r.audioPromise;
}

// Min/max per 256 samples (mono).
function peaks(buf) {
  const n = Math.ceil(buf.length / 256);
  const out = new Float32Array(n * 2);
  const chans = [...Array(buf.numberOfChannels).keys()].map((c) => buf.getChannelData(c));
  for (let i = 0; i < n; i++) {
    let lo = 0, hi = 0;
    const end = Math.min(buf.length, (i + 1) * 256);
    for (let s = i * 256; s < end; s++) {
      let v = 0;
      for (const ch of chans) v += ch[s];
      v /= chans.length;
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
    out[i * 2] = lo;
    out[i * 2 + 1] = hi;
  }
  return { data: out, rate: buf.sampleRate / 256 };
}

// A video element for a clip (pooled per media).
export function videoFor(m, key) {
  const r = rt(m);
  let v = r.pool.find((x) => x.key === key);
  if (v) return v.el;
  v = r.pool.find((x) => !x.key || x.stale);
  if (!v) {
    if (r.pool.length >= 4) v = r.pool[0];
    else {
      const el = document.createElement("video");
      el.preload = "auto";
      el.muted = true;
      el.playsInline = true;
      el.crossOrigin = "anonymous";
      el.src = m.url;
      v = { el };
      r.pool.push(v);
    }
  }
  v.key = key;
  v.stale = false;
  return v.el;
}

export function releaseStale(activeKeys) {
  for (const r of runtime.values()) for (const v of r.pool) if (v.key && !activeKeys.has(v.key)) { v.stale = true; if (!v.el.paused) v.el.pause(); }
}

// Seek a video element precisely and wait until the frame is decoded.
export async function seekVideo(el, t) {
  if (el.readyState < 1) await waitEvent(el, "loadedmetadata", 8000);
  t = Math.max(0, Math.min((el.duration || t) - 0.001, t));
  if (Math.abs(el.currentTime - t) < 0.0005 && el.readyState >= 2) return;
  el.currentTime = t;
  await waitEvent(el, "seeked", 3000);
  if (el.readyState < 2) await waitEvent(el, "loadeddata", 2000);
}

// Thumbnail canvas near time t (generated lazily).
export function thumb(m, t, onReady) {
  const r = rt(m);
  if (m.kind === "image") return m.image || r.image;
  if (!m.hasVideo) return null;
  const step = Math.max(1, Math.round((m.duration || 1) / 60));
  const key = Math.min(Math.floor(t / step) * step, Math.max(0, Math.floor((m.duration || 0) - 0.1)));
  if (r.thumbs.has(key)) return r.thumbs.get(key);
  if (!r.pending.has(key)) {
    r.pending.set(key, true);
    r.thumbQueue = (r.thumbQueue || Promise.resolve()).then(async () => {
      if (!r.thumbVideo) {
        r.thumbVideo = document.createElement("video");
        r.thumbVideo.muted = true;
        r.thumbVideo.preload = "auto";
        r.thumbVideo.crossOrigin = "anonymous";
        r.thumbVideo.src = m.url;
      }
      await seekVideo(r.thumbVideo, key + 0.05);
      const c = document.createElement("canvas");
      const h = 54, w = Math.max(1, Math.round((h * (m.width || 16)) / (m.height || 9)));
      c.width = w; c.height = h;
      try { c.getContext("2d").drawImage(r.thumbVideo, 0, 0, w, h); } catch {}
      r.thumbs.set(key, c);
      onReady && onReady();
    });
  }
  // Nearest existing thumbnail meanwhile.
  let best = null, bd = Infinity;
  for (const [k, c] of r.thumbs) if (Math.abs(k - key) < bd) { bd = Math.abs(k - key); best = c; }
  return best;
}

export function peaksOf(m) {
  return rt(m).peaks || null;
}

export function bufferOf(m) {
  return rt(m).buffer || null;
}

export function imageOf(m) {
  const r = rt(m);
  if (m.image) return m.image;
  if (!r.image) {
    r.image = new Image();
    r.image.src = m.url;
  }
  return r.image;
}

// --- titles ----------------------------------------------------------------------------
const titleCache = new Map();
// One canvas per animated clip, redrawn each frame (titles with animators, shapes).
const liveCanvases = new Map();
function liveCanvas(id, W, H) {
  let c = liveCanvases.get(id);
  if (!c) { c = document.createElement("canvas"); liveCanvases.set(id, c); }
  if (c.width !== W || c.height !== H) { c.width = W; c.height = H; }
  const g = c.getContext("2d");
  g.setTransform(1, 0, 0, 1, 0, 0);
  g.clearRect(0, 0, W, H);
  return { c, g };
}

export function titleCanvas(title, W, H) {
  const key = JSON.stringify(title) + W + "x" + H;
  let c = titleCache.get(key);
  if (c) return c;
  c = document.createElement("canvas");
  c.width = W;
  c.height = H;
  const g = c.getContext("2d");
  const size = (title.size / 1080) * H;
  g.font = `${title.italic ? "italic " : ""}${title.bold ? 700 : 500} ${size}px ${title.font}`;
  g.textAlign = title.align || "center";
  g.textBaseline = "middle";
  const lines = String(title.text).split("\n");
  const lh = size * 1.2;
  const x = (title.x / 100) * W, y0 = (title.y / 100) * H - ((lines.length - 1) * lh) / 2;
  if (title.background) {
    const wmax = Math.max(...lines.map((l) => g.measureText(l).width));
    const pad = size * 0.35;
    const bx = title.align === "left" ? x : title.align === "right" ? x - wmax : x - wmax / 2;
    g.fillStyle = title.background;
    g.fillRect(bx - pad, y0 - lh / 2 - pad / 2, wmax + pad * 2, lh * lines.length + pad);
  }
  if (title.shadow) { g.shadowColor = "rgba(0,0,0,0.6)"; g.shadowBlur = size * 0.15; g.shadowOffsetY = size * 0.05; }
  if (title.stroke) { g.lineWidth = Math.max(1, size * 0.06); g.strokeStyle = title.stroke; lines.forEach((l, i) => g.strokeText(l, x, y0 + i * lh)); }
  g.fillStyle = title.color;
  lines.forEach((l, i) => g.fillText(l, x, y0 + i * lh));
  if (titleCache.size > 40) titleCache.clear();
  titleCache.set(key, c);
  return c;
}

// --- audio graph (playback and export share it) -----------------------------------------
function db(v) {
  return Math.pow(10, v / 20);
}

function impulse(ctx, seconds) {
  const len = Math.max(1, Math.floor(ctx.sampleRate * seconds));
  const b = ctx.createBuffer(2, len, ctx.sampleRate);
  for (let c = 0; c < 2; c++) {
    const d = b.getChannelData(c);
    let seed = c + 1;
    for (let i = 0; i < len; i++) {
      seed = (seed * 16807) % 2147483647;
      d[i] = ((seed / 2147483647) * 2 - 1) * Math.pow(1 - i / len, 3);
    }
  }
  return b;
}

// Build an effect chain; returns {input, output}.
export function effectChain(ctx, effects) {
  const input = ctx.createGain();
  let node = input;
  for (const fx of effects || []) {
    if (fx.on === false) continue;
    const p = fx.params;
    if (fx.type === "eq") {
      const hp = ctx.createBiquadFilter(); hp.type = "highpass"; hp.frequency.value = p.hp; hp.Q.value = 0.707;
      const lo = ctx.createBiquadFilter(); lo.type = "lowshelf"; lo.frequency.value = 100; lo.gain.value = p.low;
      const mid = ctx.createBiquadFilter(); mid.type = "peaking"; mid.frequency.value = 1000; mid.Q.value = 0.9; mid.gain.value = p.mid;
      const hi = ctx.createBiquadFilter(); hi.type = "highshelf"; hi.frequency.value = 8000; hi.gain.value = p.high;
      node.connect(hp); hp.connect(lo); lo.connect(mid); mid.connect(hi); node = hi;
    } else if (fx.type === "comp" || fx.type === "limiter") {
      const c = ctx.createDynamicsCompressor();
      if (fx.type === "comp") {
        c.threshold.value = p.threshold; c.ratio.value = p.ratio; c.attack.value = p.attack / 1000; c.release.value = p.release / 1000; c.knee.value = 6;
      } else {
        c.threshold.value = p.ceiling; c.ratio.value = 20; c.attack.value = 0.001; c.release.value = 0.05; c.knee.value = 0;
      }
      const mk = ctx.createGain(); mk.gain.value = db(fx.type === "comp" ? p.makeup : 0);
      node.connect(c); c.connect(mk); node = mk;
    } else if (fx.type === "reverb" || fx.type === "delay") {
      const dry = ctx.createGain(), wet = ctx.createGain(), sum = ctx.createGain();
      dry.gain.value = 1 - p.mix / 100;
      wet.gain.value = p.mix / 100;
      node.connect(dry); dry.connect(sum);
      if (fx.type === "reverb") {
        const conv = ctx.createConvolver();
        conv.buffer = impulse(ctx, p.size);
        node.connect(conv); conv.connect(wet);
      } else {
        const d = ctx.createDelay(2.5); d.delayTime.value = p.time / 1000;
        const fb = ctx.createGain(); fb.gain.value = p.feedback / 100;
        node.connect(d); d.connect(fb); fb.connect(d); d.connect(wet);
      }
      wet.connect(sum);
      node = sum;
    }
  }
  return { input, output: node };
}

// Schedule the sequence's audio into `ctx` from sequence time `from`
// starting at context time `when`. Returns {nodes, meters, stop()}.
export function scheduleAudio(seq, ctx, from, when, until = Infinity, opts = {}) {
  const sources = [];
  const master = ctx.createGain();
  master.gain.value = db(seq.master.volume || 0);
  const masterFx = effectChain(ctx, seq.master.effects);
  masterFx.output.connect(master);
  const masterMeter = ctx.createAnalyser ? ctx.createAnalyser() : null;
  if (masterMeter) { masterMeter.fftSize = 2048; master.connect(masterMeter); }
  master.connect(opts.destination || ctx.destination);
  const meters = new Map();
  const solo = seq.audioTracks().some((t) => t.solo);
  for (const track of seq.audioTracks()) {
    const silent = track.mute || (solo && !track.solo);
    const chain = effectChain(ctx, track.effects);
    const vol = ctx.createGain();
    vol.gain.value = silent ? 0 : db(track.volume || 0);
    const pan = ctx.createStereoPanner();
    pan.pan.value = track.pan || 0;
    chain.output.connect(vol); vol.connect(pan); pan.connect(masterFx.input);
    if (ctx.createAnalyser && !opts.offline) {
      const an = ctx.createAnalyser();
      an.fftSize = 1024;
      pan.connect(an);
      meters.set(track.id, an);
    }
    for (const c of track.clips) {
      const m = seq.mediaOf(c);
      const buf = m && bufferOf(m);
      const end = c.start + c.dur;
      if (!buf || end <= from || c.start >= until) continue;
      const src = ctx.createBufferSource();
      src.buffer = buf;
      src.playbackRate.value = c.speed || 1;
      const g = ctx.createGain();
      const p = ctx.createStereoPanner();
      p.pan.value = c.audio.pan || 0;
      src.connect(g); g.connect(p); p.connect(chain.input);
      const startSeq = Math.max(from, c.start);
      const offset = c.in + (startSeq - c.start) * (c.speed || 1);
      const at = when + (startSeq - from);
      const dur = (Math.min(end, until) - startSeq);
      // Gain automation: clip gain, keyframed volume, fades.
      const base = db(c.audio.gain || 0);
      const gain = g.gain;
      const steps = Math.max(2, Math.ceil(dur * 30));
      const curve = new Float32Array(steps);
      for (let i = 0; i < steps; i++) {
        const tt = startSeq + (dur * i) / (steps - 1);
        let v = base * db(seq.value(c, "volume", 0, tt));
        const lt = tt - c.start;
        if (c.audio.fadeIn > 0 && lt < c.audio.fadeIn) v *= Math.sin((lt / c.audio.fadeIn) * Math.PI / 2);
        if (c.audio.fadeOut > 0 && c.dur - lt < c.audio.fadeOut) v *= Math.sin(((c.dur - lt) / c.audio.fadeOut) * Math.PI / 2);
        curve[i] = Math.max(0, v);
      }
      try { gain.setValueCurveAtTime(curve, Math.max(at, ctx.currentTime), dur); } catch { gain.value = base; }
      if (c.keys && c.keys.pan && c.keys.pan.length) p.pan.value = Math.max(-1, Math.min(1, seq.value(c, "pan", c.audio.pan || 0, startSeq)));
      src.start(Math.max(at, ctx.currentTime), offset, dur * (c.speed || 1));
      sources.push(src);
    }
  }
  return {
    meters,
    masterMeter,
    stop() {
      for (const s of sources) { try { s.stop(); } catch {} }
      master.disconnect();
    },
  };
}

export function level(analyser) {
  if (!analyser) return -Infinity;
  const buf = new Float32Array(analyser.fftSize);
  analyser.getFloatTimeDomainData(buf);
  let peak = 0;
  for (const v of buf) peak = Math.max(peak, Math.abs(v));
  return peak > 0 ? 20 * Math.log10(peak) : -Infinity;
}

// --- frame assembly ------------------------------------------------------------------------
// Work out what to draw at sequence time t: [{media, clip, source time, opacity,
// transition}] bottom to top.
export function layersAt(seq, t) {
  const out = [];
  const vtracks = seq.videoTracks();
  for (const track of vtracks) {
    if (track.hidden) continue;
    const clips = track.clips;
    for (let i = 0; i < clips.length; i++) {
      const c = clips[i];
      const tr = c.transIn;
      const half = tr ? tr.dur / 2 : 0;
      const prev = clips.find((o) => Math.abs(o.start + o.dur - c.start) < 1e-4);
      const inWindow = tr && t >= c.start - half && t < c.start + half;
      if (inWindow) {
        const p = (t - (c.start - half)) / Math.max(1e-6, tr.dur);
        if (prev) out.push({ clip: prev, track, p: 1 - p, role: "out", type: tr.type });
        out.push({ clip: c, track, p, role: "in", type: tr.type, solo: !prev });
        continue;
      }
      if (t >= c.start && t < c.start + c.dur) {
        // Skip if the next clip's transition already drew this one.
        const next = clips.find((o) => Math.abs(c.start + c.dur - o.start) < 1e-4 && o.transIn);
        if (next && t >= next.start - next.transIn.dur / 2) continue;
        out.push({ clip: c, track, p: 1, role: "full" });
      }
    }
  }
  return out;
}

export function sourceTime(c, t, m) {
  let s = c.in + (t - c.start) * (c.speed || 1);
  if (c.reverse) s = c.in + (c.dur - (t - c.start)) * (c.speed || 1);
  return Math.max(0, Math.min((m && m.duration ? m.duration : s + 1) - 0.001, s));
}

// Prepare (seek) all sources needed at t. Paused-mode precision path.
export async function prepare(seq, t) {
  const layers = layersAt(seq, t);
  const keys = new Set();
  const jobs = [];
  for (const L of layers) {
    const m = seq.mediaOf(L.clip);
    if (!m || m.kind !== "video") continue;
    const key = L.clip.id;
    keys.add(key);
    const el = videoFor(m, key);
    jobs.push(seekVideo(el, sourceTime(L.clip, t, m)));
  }
  releaseStale(keys);
  await Promise.all(jobs);
  return layers;
}

// Draw layers at t into the compositor.
export function composite(comp, seq, t, layers, W, H) {
  comp.begin([0, 0, 0]);
  for (const L of layers) {
    const c = L.clip;
    const m = seq.mediaOf(c);
    let source, sw, sh;
    if (c.shape) {
      const { c: cv, g } = liveCanvas(c.id, W, H);
      drawShape(g, c.shape, W, H, { start: seq.value(c, "trimStart", c.shape.trimStart ?? 0, t), end: seq.value(c, "trimEnd", c.shape.trimEnd ?? 100, t) });
      source = cv; sw = W; sh = H;
    } else if ((c.title || (m && m.kind === "title")) && titleAnimated(c.title || m.title)) {
      const { c: cv, g } = liveCanvas(c.id, W, H);
      drawTitle(g, c.title || m.title, W, H, t - c.start, c.dur);
      source = cv; sw = W; sh = H;
    } else if (c.title || (m && m.kind === "title")) {
      source = titleCanvas(c.title || m.title, W, H);
      sw = W; sh = H;
    } else if (!m) continue;
    else if (m.kind === "image") {
      source = imageOf(m);
      if (!source.complete || !source.naturalWidth) continue;
      sw = source.naturalWidth; sh = source.naturalHeight;
    } else if (m.kind === "video") {
      source = videoFor(m, c.id);
      if (source.readyState < 2) continue;
      sw = source.videoWidth; sh = source.videoHeight;
    } else continue;
    const tf = c.transform;
    let opacity = seq.value(c, "opacity", tf.opacity, t);
    let slide = 0, wipe = 0;
    if (L.type === "dissolve" || L.type === "crossfade") opacity *= L.p;
    if (L.type === "wipe" && L.role === "in") wipe = 1 - L.p;
    if (L.type === "slide" && L.role === "in") slide = 1 - L.p;
    if ((L.type === "dip" || L.type === "white") && L.role === "out" && L.p < 0.5) continue;
    if ((L.type === "dip" || L.type === "white") && L.role === "in" && L.p < 0.5 && !L.solo) continue;
    const wig = (c.effects || []).find((e) => e.type === "wiggle" && e.on !== false);
    const w = wig ? wiggle(wig.params, t - c.start) : { x: 0, y: 0, rotation: 0, scale: 0 };
    comp.draw({
      source, sw, sh, seqW: W, seqH: H,
      x: (seq.value(c, "x", tf.x, t) + w.x) * (W / seq.settings.width),
      y: (seq.value(c, "y", tf.y, t) + w.y) * (H / seq.settings.height),
      scale: seq.value(c, "scale", tf.scale, t) * (1 + w.scale / 100),
      rotation: seq.value(c, "rotation", tf.rotation, t) + w.rotation,
      anchorX: seq.value(c, "anchorX", tf.anchorX || 0, t) * (W / seq.settings.width),
      anchorY: seq.value(c, "anchorY", tf.anchorY || 0, t) * (H / seq.settings.height),
      opacity, blend: tf.blend, color: c.color, effects: c.effects, slide, wipe,
    });
    if (L.type === "dip" || L.type === "white") {
      const k = L.role === "out" ? (L.p - 0.5) * 2 : L.solo ? L.p : (L.p - 0.5) * 2;
      comp.fade(L.type === "white" ? [1, 1, 1] : [0, 0, 0], 1 - Math.max(0, Math.min(1, k)));
    }
  }
}
