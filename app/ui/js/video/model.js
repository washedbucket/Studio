// Video sequence model: media pool, tracks, clips, markers, edit
// operations (trim, ripple, razor, insert/overwrite, link) and undo.
// Times are seconds (floats), snapped to frames by the callers.

import { interpolate } from "./motion.js";

let nextId = 1;
const id = () => nextId++;

export const DEFAULT_COLOR = { exposure: 0, contrast: 0, highlights: 0, shadows: 0, saturation: 100, vibrance: 0, temperature: 0, tint: 0, lift: [0, 0, 0], gamma: [0, 0, 0], gain: [0, 0, 0], vignette: 0, lut: "none" };
export const VIDEO_EFFECTS = {
  blur: { label: "Gaussian Blur", params: [{ key: "amount", label: "Blurriness", min: 0, max: 100, value: 10 }] },
  sharpen: { label: "Sharpen", params: [{ key: "amount", label: "Amount", min: 0, max: 200, value: 50 }] },
  bw: { label: "Black & White", params: [] },
  invert: { label: "Invert", params: [] },
  sepia: { label: "Sepia", params: [{ key: "amount", label: "Amount", min: 0, max: 100, value: 80 }] },
  mosaic: { label: "Mosaic", params: [{ key: "size", label: "Block size", min: 2, max: 200, value: 20 }] },
  crop: { label: "Crop", params: [{ key: "left", label: "Left", min: 0, max: 100, value: 0, unit: "%" }, { key: "right", label: "Right", min: 0, max: 100, value: 0, unit: "%" }, { key: "top", label: "Top", min: 0, max: 100, value: 0, unit: "%" }, { key: "bottom", label: "Bottom", min: 0, max: 100, value: 0, unit: "%" }] },
  wiggle: { label: "Wiggle (camera shake)", params: [{ key: "freq", label: "Frequency", min: 0.1, max: 30, step: 0.1, value: 3, unit: " /s" }, { key: "amount", label: "Position", min: 0, max: 500, value: 20, unit: " px" }, { key: "rotation", label: "Rotation", min: 0, max: 90, step: 0.1, value: 1, unit: "°" }, { key: "scale", label: "Scale", min: 0, max: 50, step: 0.1, value: 0, unit: "%" }, { key: "seed", label: "Seed", min: 1, max: 999, value: 1 }] },
  chroma: { label: "Ultra Key (Chroma)", params: [{ key: "color", label: "Key colour", type: "color", value: "#00ff00" }, { key: "tolerance", label: "Tolerance", min: 0, max: 100, value: 30 }, { key: "softness", label: "Softness", min: 0, max: 100, value: 10 }] },
};
export const AUDIO_EFFECTS = {
  eq: { label: "Parametric EQ", params: [{ key: "low", label: "Low (100 Hz)", min: -24, max: 24, value: 0, unit: " dB" }, { key: "mid", label: "Mid (1 kHz)", min: -24, max: 24, value: 0, unit: " dB" }, { key: "high", label: "High (8 kHz)", min: -24, max: 24, value: 0, unit: " dB" }, { key: "hp", label: "High-pass", min: 10, max: 1000, value: 10, unit: " Hz" }] },
  comp: { label: "Compressor", params: [{ key: "threshold", label: "Threshold", min: -60, max: 0, value: -18, unit: " dB" }, { key: "ratio", label: "Ratio", min: 1, max: 20, value: 3, step: 0.1 }, { key: "attack", label: "Attack", min: 0, max: 1000, value: 10, unit: " ms" }, { key: "release", label: "Release", min: 10, max: 2000, value: 150, unit: " ms" }, { key: "makeup", label: "Make-up", min: 0, max: 24, value: 0, unit: " dB" }] },
  reverb: { label: "Reverb", params: [{ key: "size", label: "Room size", min: 0.1, max: 8, step: 0.1, value: 1.6, unit: " s" }, { key: "mix", label: "Mix", min: 0, max: 100, value: 25, unit: "%" }] },
  delay: { label: "Delay", params: [{ key: "time", label: "Time", min: 10, max: 2000, value: 300, unit: " ms" }, { key: "feedback", label: "Feedback", min: 0, max: 95, value: 35, unit: "%" }, { key: "mix", label: "Mix", min: 0, max: 100, value: 30, unit: "%" }] },
  limiter: { label: "Hard Limiter", params: [{ key: "ceiling", label: "Ceiling", min: -24, max: 0, value: -1, step: 0.1, unit: " dB" }] },
};
export const TRANSITIONS = { dissolve: "Cross Dissolve", dip: "Dip to Black", white: "Dip to White", wipe: "Wipe", slide: "Slide", crossfade: "Constant Power (audio)" };

export function defaults(kind) {
  return {
    transform: { x: 0, y: 0, scale: 100, rotation: 0, opacity: 100, blend: "normal", anchorX: 0, anchorY: 0 },
    color: structuredClone(DEFAULT_COLOR),
    effects: [],
    audio: { gain: 0, pan: 0, fadeIn: 0, fadeOut: 0 },
    keys: {},
    speed: 1,
    reverse: false,
    kind,
  };
}

export class Sequence {
  constructor(settings = {}) {
    this.settings = { width: 1920, height: 1080, fps: 30, sampleRate: 48000, name: "Sequence 1", ...settings };
    this.media = [];
    this.tracks = [];
    this.markers = [];
    this.inPoint = null;
    this.outPoint = null;
    this.undoStack = [];
    this.redoStack = [];
    this.savedAt = 0;
    this.listeners = new Set();
    this.selected = new Set();
    this.master = { volume: 0, effects: [] };
    for (const k of ["video", "video", "video", "audio", "audio", "audio"]) this.addTrack(k, false);
    this.history("New Sequence", true);
  }

  on(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  changed(kind = "edit") { for (const fn of this.listeners) fn(kind); }

  get fps() { return this.settings.fps; }
  frame(t) { return Math.round(t * this.fps) / this.fps; }
  get duration() {
    let d = 0;
    for (const t of this.tracks) for (const c of t.clips) d = Math.max(d, c.start + c.dur);
    return d;
  }

  // --- history ----------------------------------------------------------------------
  snapshot() {
    return JSON.stringify({ tracks: this.tracks, markers: this.markers, inPoint: this.inPoint, outPoint: this.outPoint, settings: this.settings, master: this.master });
  }

  restore(s) {
    const o = JSON.parse(s);
    Object.assign(this, o);
    this.selected = new Set([...this.selected].filter((cid) => this.clip(cid)));
    this.changed("all");
  }

  history(label, initial) {
    const step = { label, state: this.snapshot(), time: Date.now() + (initial ? 0 : 1) };
    if (initial) { this.undoStack = [step]; this.savedAt = step.time; } else this.undoStack.push(step);
    this.redoStack = [];
    if (this.undoStack.length > 200) this.undoStack.splice(1, 1);
    this.changed("history");
  }

  undo() {
    if (this.undoStack.length < 2) return;
    this.redoStack.push(this.undoStack.pop());
    this.restore(this.undoStack[this.undoStack.length - 1].state);
  }

  redo() {
    const s = this.redoStack.pop();
    if (!s) return;
    this.undoStack.push(s);
    this.restore(s.state);
  }

  get dirty() { return this.undoStack[this.undoStack.length - 1].time > this.savedAt; }

  // --- lookups -------------------------------------------------------------------------
  track(tid) { return this.tracks.find((t) => t.id === tid); }
  clip(cid) {
    for (const t of this.tracks) for (const c of t.clips) if (c.id === cid) return c;
    return null;
  }
  trackOf(c) { return this.tracks.find((t) => t.clips.includes(c)); }
  allClips() { return this.tracks.flatMap((t) => t.clips); }
  mediaOf(c) { return this.media.find((m) => m.id === c.mediaId); }
  linked(c) { return c.link ? this.allClips().filter((o) => o.link === c.link) : [c]; }
  videoTracks() { return this.tracks.filter((t) => t.kind === "video"); }
  audioTracks() { return this.tracks.filter((t) => t.kind === "audio"); }

  // Clips under time t on a track (sorted by start).
  at(track, t) { return track.clips.filter((c) => t >= c.start && t < c.start + c.dur); }

  addTrack(kind, record = true) {
    const n = this.tracks.filter((t) => t.kind === kind).length + 1;
    const t = { id: id(), kind, name: (kind === "video" ? "V" : "A") + n, clips: [], hidden: false, locked: false, mute: false, solo: false, volume: 0, pan: 0, effects: [], target: n === 1, height: kind === "video" ? 56 : 52 };
    // Video tracks stack upward, audio downward: keep video tracks first (V1 last among videos is the lowest).
    if (kind === "video") this.tracks.splice(this.tracks.filter((x) => x.kind === "video").length, 0, t);
    else this.tracks.push(t);
    if (record) this.history("Add Track");
    return t;
  }

  removeTrack(tid) {
    const t = this.track(tid);
    if (!t || this.tracks.filter((x) => x.kind === t.kind).length < 2) return;
    this.tracks = this.tracks.filter((x) => x !== t);
    this.history("Delete Track");
  }

  // --- media ----------------------------------------------------------------------------
  addMedia(m) {
    const item = { id: id(), ...m };
    this.media.push(item);
    this.changed("media");
    return item;
  }

  // --- clip edits -----------------------------------------------------------------------
  // Place media on the timeline: returns created clips (video + linked audio).
  place(media, start, vTrack, aTrack, opts = {}) {
    const inP = opts.in ?? 0;
    const still = media.kind === "image" || media.kind === "title" || media.kind === "shape";
    const dur = opts.dur ?? (still ? 5 : media.duration - inP);
    const link = media.hasVideo && media.hasAudio ? id() : null;
    const out = [];
    if ((media.hasVideo || still) && vTrack) {
      const c = { id: id(), mediaId: media.id, name: media.name, start, in: inP, dur, link, ...defaults("video") };
      if (media.kind === "title") c.title = structuredClone(media.title);
      if (media.kind === "shape") c.shape = structuredClone(media.shape);
      vTrack.clips.push(c);
      out.push(c);
    }
    if (media.hasAudio && aTrack) {
      const c = { id: id(), mediaId: media.id, name: media.name, start, in: inP, dur, link, ...defaults("audio") };
      aTrack.clips.push(c);
      out.push(c);
    }
    for (const t of this.tracks) t.clips.sort((a, b) => a.start - b.start);
    return out;
  }

  // Clear the range [a, b) on a track, splitting clips as needed (overwrite).
  clearRange(track, a, b, except = new Set()) {
    const keep = [];
    for (const c of track.clips) {
      if (except.has(c.id)) { keep.push(c); continue; }
      const s = c.start, e = c.start + c.dur;
      if (e <= a || s >= b) { keep.push(c); continue; }
      if (s < a) keep.push({ ...structuredClone(c), dur: a - s, id: c.id });
      if (e > b) keep.push({ ...structuredClone(c), id: s < a ? id() : c.id, start: b, in: c.in + (b - s) * c.speed, dur: e - b, link: s < a ? null : c.link });
    }
    track.clips = keep.sort((x, y) => x.start - y.start);
  }

  // Shift every clip at or after `at` on the tracks by `delta`.
  shift(tracks, at, delta, except = new Set()) {
    for (const t of tracks) for (const c of t.clips) if (c.start >= at - 1e-9 && !except.has(c.id)) c.start = Math.max(0, c.start + delta);
  }

  razor(t, tracks = this.tracks) {
    const made = [];
    const links = new Map();
    for (const tr of tracks) {
      if (tr.locked) continue;
      for (const c of [...tr.clips]) {
        if (t <= c.start + 1e-6 || t >= c.start + c.dur - 1e-6) continue;
        const right = { ...structuredClone(c), id: id(), start: t, in: c.in + (t - c.start) * c.speed, dur: c.start + c.dur - t };
        if (c.link) { if (!links.has(c.link)) links.set(c.link, id()); right.link = links.get(c.link); }
        right.audio = { ...right.audio, fadeIn: 0 };
        c.audio = { ...c.audio, fadeOut: 0 };
        c.dur = t - c.start;
        delete c.transOut; delete right.transIn;
        tr.clips.push(right);
        made.push(right);
      }
      tr.clips.sort((a, b) => a.start - b.start);
    }
    return made;
  }

  remove(ids, ripple) {
    const gaps = [];
    for (const t of this.tracks) {
      if (t.locked) continue;
      for (const c of t.clips) if (ids.has(c.id)) gaps.push({ t, start: c.start, dur: c.dur });
      t.clips = t.clips.filter((c) => !ids.has(c.id));
    }
    if (ripple && gaps.length) {
      const start = Math.min(...gaps.map((g) => g.start));
      const end = Math.max(...gaps.map((g) => g.start + g.dur));
      // Only ripple when nothing on unlocked tracks sits inside the gap.
      const blocked = this.tracks.some((t) => !t.locked && t.clips.some((c) => c.start < end - 1e-6 && c.start + c.dur > start + 1e-6));
      if (!blocked) this.shift(this.tracks.filter((t) => !t.locked), end, -(end - start));
    }
    this.selected = new Set([...this.selected].filter((x) => !ids.has(x)));
  }

  // Close the gap at time t on a track (ripple delete gap).
  closeGap(track, t) {
    const before = track.clips.filter((c) => c.start + c.dur <= t + 1e-6);
    const after = track.clips.filter((c) => c.start >= t - 1e-6);
    if (!after.length) return false;
    const gapStart = before.length ? Math.max(...before.map((c) => c.start + c.dur)) : 0;
    const gapEnd = Math.min(...after.map((c) => c.start));
    if (gapEnd - gapStart < 1e-6) return false;
    this.shift(this.tracks.filter((x) => !x.locked), gapEnd, -(gapEnd - gapStart));
    return true;
  }

  // Snap targets: clip edges, playhead, markers, in/out.
  snapPoints(exclude = new Set(), playhead = 0) {
    const pts = [0, playhead];
    for (const c of this.allClips()) if (!exclude.has(c.id)) pts.push(c.start, c.start + c.dur);
    for (const m of this.markers) pts.push(m.t);
    if (this.inPoint != null) pts.push(this.inPoint);
    if (this.outPoint != null) pts.push(this.outPoint);
    return pts;
  }

  // Value of an animatable property at sequence time t (keyframes are clip-relative).
  value(c, prop, base, t) {
    const k = c.keys && c.keys[prop];
    if (!k || !k.length) return base;
    // Each keyframe's easing shapes the segment after it (Easy Ease by default).
    return interpolate(k, t - c.start);
  }

  setKey(c, prop, t, v) {
    c.keys = c.keys || {};
    const k = (c.keys[prop] = c.keys[prop] || []);
    const lt = Math.max(0, Math.min(c.dur, t - c.start));
    const i = k.findIndex((p) => Math.abs(p[0] - lt) < 0.5 / this.fps);
    if (i >= 0) k[i][1] = v;
    else k.push([lt, v]);
    k.sort((a, b) => a[0] - b[0]);
  }

  toJSON() {
    return { version: 1, settings: this.settings, media: this.media.map(({ el, element, buffer, peaks, thumbs, url, ...m }) => m), tracks: this.tracks, markers: this.markers, inPoint: this.inPoint, outPoint: this.outPoint, master: this.master };
  }

  static fromJSON(o) {
    const s = new Sequence(o.settings);
    s.media = o.media;
    s.tracks = o.tracks;
    s.markers = o.markers || [];
    s.inPoint = o.inPoint ?? null;
    s.outPoint = o.outPoint ?? null;
    s.master = o.master || { volume: 0, effects: [] };
    nextId = Math.max(nextId, ...s.media.map((m) => m.id + 1), ...s.allClips().map((c) => Math.max(c.id, c.link || 0) + 1), ...s.tracks.map((t) => t.id + 1));
    s.history("Open", true);
    return s;
  }
}

export function newId() {
  return id();
}
