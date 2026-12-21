// Video workspace: Source / Effect Controls / Lumetri /
// Audio Mixer on the top left, Program monitor top right, Project and
// Effects bottom left, tools and the timeline bottom right.

import { el, clear, iconButton, segmented, toggle, spin, propRow, sheet, confirm, prompt, toast, errorToast, store, save, clamp, formatTime, keyLabel, isTyping, form, debounce } from "../ui.js";
import { icon } from "../icons.js";
import { split, dock } from "../dock.js";
import { registerAll, item, run } from "../commands.js";
import { choose, addRecent } from "../files.js";
import { fs, native, adoptFile, audio as audioBridge } from "../bridge.js";
import * as recovery from "../recovery.js";
import { withExtensions } from "../app.js";
import { Sequence, VIDEO_EFFECTS, AUDIO_EFFECTS, TRANSITIONS, newId } from "./model.js";
import * as engine from "./engine.js";
import { Compositor } from "./gl.js";
import { Timeline } from "./timeline.js";
import { projectPanel, effectControls, colorPanel, mixerPanel, effectsPanel } from "./panels.js";
import { exportMp4, exportWav, exportWebm } from "./export.js";
import { graphPanel, newShape as shapeDefaults, applyPreset, SHAPES, PRESETS, TEXT_ANIMS } from "./motion.js";

const ws = {
  id: "video",
  title: "Video",
  seq: null,
  time: 0,
  tool: "select",
  playing: false,
  path: null,
};

let ctxRef, timeline, program, comp, programCanvas, tcLabel, durLabel, miniBar, sourceMon, panels = {}, topLeft, bottomLeft;
let clipboard = null;

const seq = () => ws.seq;

// --- playback ---------------------------------------------------------------------------
// {ctx, sched, t0, c0, rate}
let play = null;
let renderToken = 0;

async function renderAt(t) {
  const token = ++renderToken;
  const layers = await engine.prepare(ws.seq, t);
  if (token !== renderToken) return;
  drawProgram(t, layers);
}

function drawProgram(t, layers) {
  const s = ws.seq.settings;
  const box = programCanvas.parentElement;
  const scale = Math.min(1, (box.clientWidth * devicePixelRatio) / s.width, (box.clientHeight * devicePixelRatio) / s.height);
  const w = Math.max(16, Math.round(s.width * scale)), h = Math.max(16, Math.round(s.height * scale));
  comp.resize(w, h);
  programCanvas.style.aspectRatio = `${s.width} / ${s.height}`;
  engine.composite(comp, ws.seq, t, layers || engine.layersAt(ws.seq, t), w, h);
  panels.color && panels.color.updateScopes(programCanvas);
}

ws.seek = (t, keepPlaying) => {
  t = clamp(t, 0, Math.max(ws.seq.duration, 0));
  if (ws.playing && !keepPlaying) stop();
  ws.time = t;
  updateTime();
  if (!ws.playing) renderAt(t);
};

function updateTime() {
  tcLabel.textContent = formatTime(ws.time, ws.seq.fps);
  durLabel.textContent = formatTime(ws.seq.duration, ws.seq.fps);
  timeline.tc.textContent = formatTime(ws.time, ws.seq.fps);
  const d = Math.max(ws.seq.duration, 1);
  miniBar.querySelector(".ph").style.left = (ws.time / d) * 100 + "%";
  const io = miniBar.querySelector(".inout");
  const a = ws.seq.inPoint, b = ws.seq.outPoint;
  io.hidden = a == null && b == null;
  if (!io.hidden) { io.style.left = ((a ?? 0) / d) * 100 + "%"; io.style.width = (((b ?? d) - (a ?? 0)) / d) * 100 + "%"; }
  if (ws.playing) timeline.ensureVisible(ws.time);
  timeline.draw();
}

async function start(rate = 1) {
  if (ws.playing) stop();
  const s = ws.seq;
  if (ws.time >= s.duration - 1 / s.fps) ws.time = s.inPoint ?? 0;
  for (const m of s.media) if (m.hasAudio !== false && (m.kind === "video" || m.kind === "audio")) engine.loadAudio(m).then(() => timeline.draw());
  const ctx = engine.context();
  await ctx.resume();
  const c0 = ctx.currentTime + 0.06;
  const sched = rate === 1 ? engine.scheduleAudio(s, ctx, ws.time, c0) : null;
  play = { ctx, sched, t0: ws.time, c0, rate };
  ws.playing = true;
  playBtn.replaceChildren(icon("pause"));
  const loop = () => {
    if (!ws.playing) return;
    const t = play.t0 + Math.max(0, ctx.currentTime - play.c0) * play.rate;
    const end = ws.loop && s.outPoint != null ? s.outPoint : s.duration;
    if (t >= end) {
      if (ws.loop) { ws.time = s.inPoint ?? 0; stop(); start(rate); return; }
      ws.time = end;
      stop();
      return;
    }
    ws.time = t;
    syncVideos(t, play.rate);
    drawProgram(t);
    updateTime();
    if (play.sched) {
      const levels = new Map([...play.sched.meters].map(([k, a]) => [k, engine.level(a)]));
      levels.set("master", engine.level(play.sched.masterMeter));
      panels.mixer.show(levels);
    }
    requestAnimationFrame(loop);
  };
  requestAnimationFrame(loop);
}

function syncVideos(t, rate) {
  const layers = engine.layersAt(ws.seq, t);
  const keys = new Set();
  for (const L of layers) {
    const m = ws.seq.mediaOf(L.clip);
    if (!m || m.kind !== "video") continue;
    keys.add(L.clip.id);
    const v = engine.videoFor(m, L.clip.id);
    const want = engine.sourceTime(L.clip, t, m);
    const r = (L.clip.speed || 1) * rate;
    if (L.clip.reverse) { if (Math.abs(v.currentTime - want) > 0.04) v.currentTime = want; continue; }
    if (v.playbackRate !== r) v.playbackRate = Math.min(16, r);
    if (v.paused) { v.currentTime = want; v.play().catch(() => {}); }
    else if (Math.abs(v.currentTime - want) > 0.15) v.currentTime = want;
  }
  engine.releaseStale(keys);
}

function stop() {
  if (!play) return;
  ws.playing = false;
  play.sched && play.sched.stop();
  play = null;
  playBtn.replaceChildren(icon("play"));
  for (const v of document.querySelectorAll("video")) if (!v.paused && v !== sourceMon.video) v.pause();
  panels.mixer.show(new Map());
  renderAt(ws.time);
}

function toggle_() { ws.playing ? stop() : start(1); }

ws.liveAudio = debounce(() => { if (ws.playing && play && play.rate === 1) { const t = ws.time; stop(); ws.time = t; start(1); } }, 120);

// --- edits ---------------------------------------------------------------------------------
ws.selectedClips = () => [...ws.seq.selected].map((id) => ws.seq.clip(id)).filter(Boolean);

function changed(live) {
  timeline.draw();
  if (!live) { timeline.layout(); panels.effects.render(); panels.color.render(); panels.bin.render(); ctxRef.refresh(); }
  panels.graph && panels.graph.render();
  updateTime();
  if (!ws.playing) renderAt(ws.time);
}

function targetTracks() {
  const s = ws.seq;
  return { v: s.videoTracks().find((t) => t.target) || s.videoTracks()[0], a: s.audioTracks().find((t) => t.target) || s.audioTracks()[0] };
}

ws.insertMedia = (m, overwrite, opts = {}) => {
  const s = ws.seq;
  const { v, a } = targetTracks();
  const at = opts.at ?? ws.time;
  const inP = opts.in ?? 0;
  const dur = opts.dur ?? (m.kind === "image" || (m.kind === "title" || m.kind === "shape") ? 5 : m.duration - inP);
  const vt = opts.vTrack || v, at2 = opts.aTrack || a;
  const tracks = [m.hasVideo || m.kind === "image" || (m.kind === "title" || m.kind === "shape") ? vt : null, m.hasAudio ? at2 : null].filter(Boolean);
  if (tracks.some((t) => t.locked)) return toast("The target track is locked.", { icon: "lock" });
  if (overwrite) for (const t of tracks) s.clearRange(t, at, at + dur);
  else {
    // Insert: split at the point and push everything later on all unlocked tracks.
    s.razor(at, s.tracks.filter((t) => !t.locked));
    s.shift(s.tracks.filter((t) => !t.locked), at, dur);
  }
  const clips = s.place(m, at, vt, at2, { in: inP, dur });
  s.selected = new Set(clips.map((c) => c.id));
  s.history(overwrite ? "Overwrite" : "Insert");
  if (m.hasAudio !== false) engine.loadAudio(m).then(() => timeline.draw());
  changed();
  ws.seek(at + dur);
};

ws.transition = (c, type) => {
  // Q/W: trim the clip under the playhead to the playhead and close the gap.
  const s = ws.seq;
  const track = s.trackOf(c);
  const dur = store("video:transDur", 1);
  if (track.kind === "audio") {
    const prev = track.clips.find((o) => Math.abs(o.start + o.dur - c.start) < 1e-4);
    c.audio.fadeIn = Math.min(c.dur / 2, dur / 2);
    if (prev) prev.audio.fadeOut = Math.min(prev.dur / 2, dur / 2);
    else c.audio.fadeIn = Math.min(c.dur / 2, dur);
  } else c.transIn = { type, dur: Math.min(dur, c.dur) };
  s.history("Apply " + (TRANSITIONS[type] || "Transition"));
  changed();
};

ws.applyEffect = (type) => {
  const clips = ws.selectedClips().filter((c) => ws.seq.trackOf(c).kind === "video");
  if (!clips.length) return toast("Select a video clip first.", { icon: "info" });
  for (const c of clips) c.effects.push({ type, on: true, params: Object.fromEntries(VIDEO_EFFECTS[type].params.map((p) => [p.key, p.value])) });
  ws.seq.history("Add " + VIDEO_EFFECTS[type].label);
  changed();
  ws.showPanel("controls");
};

ws.addTrackEffect = (type) => {
  const c = ws.selectedClips().find((x) => ws.seq.trackOf(x).kind === "audio");
  const track = c ? ws.seq.trackOf(c) : ws.seq.audioTracks().find((t) => t.target) || ws.seq.audioTracks()[0];
  track.effects.push({ type, on: true, params: Object.fromEntries(AUDIO_EFFECTS[type].params.map((p) => [p.key, p.value])) });
  ws.seq.history("Add " + AUDIO_EFFECTS[type].label);
  panels.mixer.render();
  ws.showPanel("mixer");
  toast(`${AUDIO_EFFECTS[type].label} added to ${track.name}.`, { icon: "wave" });
};

ws.setSpeed = (clips, speed) => {
  for (const c of clips) {
    const m = ws.seq.mediaOf(c);
    const srcLen = c.dur * (c.speed || 1);
    c.speed = speed;
    c.dur = srcLen / speed;
    if (m && m.duration) c.dur = Math.min(c.dur, (m.duration - c.in) / speed);
  }
  ws.seq.history("Speed/Duration");
  changed();
};

function deleteSelection(ripple) {
  const s = ws.seq;
  if (!s.selected.size) return;
  s.remove(new Set(s.selected), ripple);
  s.history(ripple ? "Ripple Delete" : "Delete");
  changed();
}

function splitAtPlayhead() {
  const s = ws.seq;
  const sel = ws.selectedClips();
  const tracks = sel.length ? [...new Set(sel.map((c) => s.trackOf(c)))] : s.tracks.filter((t) => !t.locked);
  s.razor(s.frame(ws.time), tracks);
  s.history("Add Edit");
  changed();
}

function rippleTrim(side) {
  const s = ws.seq;
  const t = s.frame(ws.time);
  for (const tr of s.tracks) {
    if (tr.locked) continue;
    const c = s.at(tr, t)[0];
    if (!c) continue;
    if (side === "start") {
      const cut = t - c.start;
      c.in += cut * (c.speed || 1);
      c.dur -= cut;
      for (const o of tr.clips) if (o !== c && o.start >= c.start) o.start -= 0;
      s.shift(s.tracks.filter((x) => !x.locked), c.start + 1e-6, -cut);
      c.start = Math.max(0, c.start);
    } else {
      const cut = c.start + c.dur - t;
      c.dur -= cut;
      s.shift(s.tracks.filter((x) => !x.locked), t + cut - 1e-6, -cut);
    }
  }
  s.history(side === "start" ? "Ripple Trim Start" : "Ripple Trim End");
  changed();
}

function copyClips(cut) {
  const clips = ws.selectedClips();
  if (!clips.length) return;
  const s = ws.seq;
  const base = Math.min(...clips.map((c) => c.start));
  clipboard = clips.map((c) => ({ clip: structuredClone(c), kind: s.trackOf(c).kind, trackIndex: (s.trackOf(c).kind === "video" ? s.videoTracks() : s.audioTracks()).indexOf(s.trackOf(c)), offset: c.start - base }));
  if (cut) deleteSelection(false);
}

function pasteClips(insert) {
  if (!clipboard) return;
  const s = ws.seq;
  const at = s.frame(ws.time);
  const links = new Map();
  const made = [];
  const len = Math.max(...clipboard.map((x) => x.offset + x.clip.dur));
  if (insert) { s.razor(at, s.tracks.filter((t) => !t.locked)); s.shift(s.tracks.filter((t) => !t.locked), at, len); }
  for (const it of clipboard) {
    const list = it.kind === "video" ? s.videoTracks() : s.audioTracks();
    const tr = list[Math.min(it.trackIndex, list.length - 1)];
    const c = { ...structuredClone(it.clip), id: newId(), start: at + it.offset };
    if (c.link) { if (!links.has(c.link)) links.set(c.link, newId()); c.link = links.get(c.link); }
    if (!insert) s.clearRange(tr, c.start, c.start + c.dur);
    tr.clips.push(c);
    tr.clips.sort((a, b) => a.start - b.start);
    made.push(c.id);
  }
  s.selected = new Set(made);
  s.history(insert ? "Paste Insert" : "Paste");
  changed();
  ws.seek(at + len);
}

function linkToggle() {
  const clips = ws.selectedClips();
  if (!clips.length) return;
  const s = ws.seq;
  if (clips.some((c) => c.link)) for (const c of clips) c.link = null;
  else { const l = newId(); for (const c of clips) c.link = l; }
  s.history("Link/Unlink");
  changed();
}

function editPoints() {
  const pts = new Set([0]);
  for (const c of ws.seq.allClips()) { pts.add(c.start); pts.add(c.start + c.dur); }
  return [...pts].sort((a, b) => a - b);
}

function addMarker() {
  const s = ws.seq;
  const t = s.frame(ws.time);
  const existing = s.markers.find((m) => Math.abs(m.t - t) < 0.5 / s.fps);
  if (existing) { s.markers = s.markers.filter((m) => m !== existing); s.history("Remove Marker"); }
  else { s.markers.push({ t, name: "Marker " + (s.markers.length + 1), color: "#34c759" }); s.markers.sort((a, b) => a.t - b.t); s.history("Add Marker"); }
  timeline.draw();
}

async function speedDialog() {
  const clips = ws.selectedClips();
  if (!clips.length) return;
  const v = await form("Clip Speed / Duration", [{ key: "speed", label: "Speed", value: Math.round((clips[0].speed || 1) * 100), min: 5, max: 2000, unit: "%" }, { key: "reverse", label: "Reverse speed", type: "check", value: !!clips[0].reverse }]);
  if (!v) return;
  for (const c of clips) c.reverse = v.reverse;
  ws.setSpeed(clips, v.speed / 100);
}

async function normalizeClip() {
  const c = ws.selectedClips().find((x) => ws.seq.trackOf(x).kind === "audio");
  if (!c) return toast("Select an audio clip.", { icon: "info" });
  const m = ws.seq.mediaOf(c);
  const buf = await engine.loadAudio(m);
  if (!buf) return toast("No audio in this clip.", { error: true });
  const sr = buf.sampleRate, a = Math.floor(c.in * sr), b = Math.min(buf.length, Math.floor((c.in + c.dur * (c.speed || 1)) * sr));
  const ch = buf.numberOfChannels;
  const inter = new Float32Array((b - a) * ch);
  for (let k = 0; k < ch; k++) { const d = buf.getChannelData(k); for (let i = a; i < b; i++) inter[(i - a) * ch + k] = d[i]; }
  const target = store("video:lufs", -16);
  const r = await audioBridge.dsp({ op: "loudness" }, inter, ch, sr);
  if (r.header.integrated == null) return toast("The clip is silent.", { icon: "info" });
  c.audio.gain = clamp(target - r.header.integrated, -40, 30);
  ws.seq.history("Normalize Clip");
  changed();
  toast(`Clip gain ${c.audio.gain >= 0 ? "+" : ""}${c.audio.gain.toFixed(1)} dB → ${target} LUFS${r.header.approximate ? " (approximate)" : ""}`, { icon: "normalize" });
}

function newTitle(lower, text) {
  const s = ws.seq;
  const title = lower
    ? { text: "Name Surname\nTitle", font: "Helvetica Neue, Arial, sans-serif", size: 56, color: "#ffffff", bold: true, italic: false, align: "left", x: 8, y: 82, background: "rgba(0,0,0,0.55)", shadow: false, stroke: null }
    : { text: "Title", font: "Helvetica Neue, Arial, sans-serif", size: 120, color: "#ffffff", bold: true, italic: false, align: "center", x: 50, y: 50, background: null, shadow: true, stroke: null };
  if (text) title.text = text;
  const m = s.addMedia({ kind: "title", name: lower ? "Lower Third" : "Title", hasVideo: false, hasAudio: false, duration: 5, title });
  const { v } = targetTracks();
  const top = s.videoTracks().find((t) => !t.clips.some((c) => c.start < ws.time + 5 && c.start + c.dur > ws.time)) || v;
  s.clearRange(top, ws.time, ws.time + 5);
  const clips = s.place(m, s.frame(ws.time), top, null, { dur: 5 });
  s.selected = new Set(clips.map((c) => c.id));
  s.history("New Title");
  changed();
  ws.showPanel("controls");
}

// A shape layer at the playhead on a free video track.
function newShape(kind) {
  const s = ws.seq;
  const m = s.addMedia({ kind: "shape", name: SHAPES[kind] || "Shape", hasVideo: false, hasAudio: false, duration: 5, shape: shapeDefaults(kind) });
  const { v } = targetTracks();
  const top = s.videoTracks().find((t) => !t.clips.some((c) => c.start < ws.time + 5 && c.start + c.dur > ws.time)) || v;
  s.clearRange(top, ws.time, ws.time + 5);
  const clips = s.place(m, s.frame(ws.time), top, null, { dur: 5 });
  s.selected = new Set(clips.map((c) => c.id));
  s.history("New Shape");
  changed();
  ws.showPanel("controls");
}

function videoSelection() {
  return ws.selectedClips().filter((c) => ws.seq.trackOf(c).kind === "video");
}

ws.applyPreset = (id) => {
  const clips = videoSelection();
  if (!clips.length) return toast("Select a video, title or shape clip first.", { icon: "info" });
  for (const c of clips) applyPreset(ws.seq, c, id);
  ws.seq.history(PRESETS[id].label);
  changed();
  toast(PRESETS[id].label + " applied · edit it in the Graph Editor", { icon: "sparkles" });
};

ws.textAnimation = (id) => {
  const clips = videoSelection().filter((c) => c.title);
  if (!clips.length) return toast("Select a title clip first.", { icon: "info" });
  for (const c of clips) c.title.anim = { ...(c.title.anim || { dur: 1 }), in: id, out: c.title.anim && c.title.anim.out ? c.title.anim.out : "none" };
  ws.seq.history("Text Animation");
  changed();
};

// --- import & project files -------------------------------------------------------------------
const MEDIA_EXT = ["mp4", "mov", "m4v", "webm", "mkv", "wav", "mp3", "m4a", "aac", "ogg", "opus", "flac", "png", "jpg", "jpeg", "webp", "gif", "bmp"];

async function importMedia(paths) {
  if (!paths) paths = await choose({ mode: "open", multiple: true, filters: [{ name: "Media", ext: MEDIA_EXT }], purpose: "video-import" });
  if (!paths || !paths.length) return [];
  const added = [];
  const note = toast(`Importing ${paths.length} file${paths.length > 1 ? "s" : ""}…`, { progress: 0 });
  for (let i = 0; i < paths.length; i++) {
    const p = paths[i];
    const name = p.split(/[\\/]/).pop();
    try {
      const info = await engine.probe(p, name);
      const m = ws.seq.addMedia({ path: p, name, ...info });
      added.push(m);
      // Containers whose audio tracks we cannot list are decoded now to find out.
      if (m.hasAudio === undefined) await engine.loadAudio(m);
      else if (m.kind !== "image") engine.loadAudio(m).then(() => { panels.bin.render(); timeline.draw(); });
    } catch (e) {
      errorToast(e);
    }
    note.progress((i + 1) / paths.length);
  }
  note.done(`Imported ${added.length} file${added.length === 1 ? "" : "s"}`);
  panels.bin.render();
  return added;
}

ws.open = async (path) => {
  if (path.endsWith(".cascadevid")) return openProject(path);
  const [m] = await importMedia([path]);
  if (m && !ws.seq.allClips().length) {
    // First clip: match the sequence to it.
    if (m.width && m.height) Object.assign(ws.seq.settings, { width: m.width, height: m.height });
    if (m.fps) ws.seq.settings.fps = [23.976, 24, 25, 29.97, 30, 50, 59.94, 60].reduce((a, b) => (Math.abs(b - m.fps) < Math.abs(a - m.fps) ? b : a));
    ws.time = 0;
    ws.insertMedia(m, true, { at: 0 });
    timeline.fit();
  }
};

async function openProject(path) {
  if (ws.seq.dirty && !(await confirm("Discard the current sequence?", "The open sequence has unsaved changes.", "Discard", true))) return;
  const o = JSON.parse(new TextDecoder().decode(await fs.read(path)));
  const s = Sequence.fromJSON(o);
  const missing = [];
  for (const m of s.media) {
    if ((m.kind === "title" || m.kind === "shape")) continue;
    try { Object.assign(m, await engine.probe(m.path, m.name)); }
    catch { missing.push(m.name); m.offline = true; }
    if (!m.offline && m.kind !== "image") engine.loadAudio(m).then(() => timeline.draw());
  }
  setSeq(s);
  ws.path = path;
  if (missing.length) toast("Media offline: " + missing.join(", "), { error: true });
  addRecent(path, "video");
}

async function saveProject(as) {
  let path = ws.path && !as ? ws.path : null;
  if (!path) {
    path = await choose({ mode: "save", title: "Save Project", name: ws.seq.settings.name + ".cascadevid", filters: [{ name: "Cascade Video Project", ext: ["cascadevid"] }], purpose: "video-save" });
    if (!path) return;
  }
  try {
    await fs.write(path, new TextEncoder().encode(JSON.stringify(ws.seq.toJSON())));
    ws.path = path;
    ws.seq.savedAt = ws.seq.undoStack[ws.seq.undoStack.length - 1].time;
    recovery.drop("video:current");
    addRecent(path, "video");
    ctxRef.refresh();
    toast("Saved " + path.split(/[\\/]/).pop(), { icon: "check" });
  } catch (e) { errorToast(e); }
}

async function sequenceSettings() {
  const s = ws.seq.settings;
  const v = await form("Sequence Settings", [
    { key: "name", label: "Name", type: "text", value: s.name },
    { key: "preset", label: "Preset", type: "select", value: `${s.width}x${s.height}`, options: [{ value: "3840x2160", label: "4K UHD 3840×2160" }, { value: "2560x1440", label: "QHD 2560×1440" }, { value: "1920x1080", label: "Full HD 1920×1080" }, { value: "1280x720", label: "HD 1280×720" }, { value: "1080x1920", label: "Vertical 1080×1920" }, { value: "1080x1080", label: "Square 1080×1080" }, { value: `${s.width}x${s.height}`, label: `Current ${s.width}×${s.height}` }] },
    { key: "fps", label: "Frame rate", type: "select", value: String(s.fps), options: ["23.976", "24", "25", "29.97", "30", "50", "59.94", "60"] },
  ]);
  if (!v) return;
  const [w, h] = v.preset.split("x").map(Number);
  Object.assign(s, { name: v.name, width: w, height: h, fps: +v.fps });
  ws.seq.history("Sequence Settings");
  changed();
}

async function exportDialog() {
  const s = ws.seq;
  if (!s.duration) return toast("The timeline is empty.", { icon: "info" });
  const last = store("video:export", { preset: "match", quality: "high", audio: true, range: "all" });
  const v = await form("Export Media", [
    { key: "format", label: "Format", type: "select", value: native ? "mp4" : "webm", options: native ? [{ value: "mp4", label: "H.264 MP4" }, { value: "wav", label: "Audio only (WAV)" }, { value: "png", label: "Current frame (PNG)" }] : [{ value: "webm", label: "WebM (real-time, browser)" }, { value: "wav", label: "Audio only (WAV)" }, { value: "png", label: "Current frame (PNG)" }] },
    { key: "preset", label: "Size", type: "select", value: last.preset, options: [{ value: "match", label: `Match sequence (${s.settings.width}×${s.settings.height})` }, { value: "2160", label: "4K (2160p)" }, { value: "1080", label: "1080p" }, { value: "720", label: "720p" }, { value: "480", label: "480p" }] },
    { key: "quality", label: "Quality", type: "select", value: last.quality, options: [{ value: "max", label: "Maximum" }, { value: "high", label: "High" }, { value: "medium", label: "Medium" }, { value: "small", label: "Small file" }] },
    { key: "range", label: "Range", type: "select", value: s.inPoint != null || s.outPoint != null ? "inout" : "all", options: [{ value: "all", label: "Entire sequence" }, { value: "inout", label: "In to Out" }] },
    { key: "audio", label: "Include audio", type: "check", value: last.audio },
  ], "Export…");
  if (!v) return;
  save("video:export", { preset: v.preset, quality: v.quality, audio: v.audio, range: v.range });
  let W = s.settings.width, H = s.settings.height;
  if (v.preset !== "match") { const target = +v.preset; const k = target / Math.min(W, H); W = Math.round((W * k) / 2) * 2; H = Math.round((H * k) / 2) * 2; }
  const from = v.range === "inout" ? s.inPoint ?? 0 : 0;
  const to = v.range === "inout" ? s.outPoint ?? s.duration : s.duration;
  const bpp = { max: 0.3, high: 0.16, medium: 0.09, small: 0.05 }[v.quality];
  const ext = { mp4: "mp4", webm: "webm", wav: "wav", png: "png" }[v.format];
  const path = await choose({ mode: "save", title: "Export", name: s.settings.name + "." + ext, filters: [{ name: ext.toUpperCase(), ext: [ext] }], purpose: "video-export" });
  if (!path) return;
  stop();
  const abort = { aborted: false };
  const note = toast("Exporting…", { progress: 0 });
  const t0 = performance.now();
  try {
    let info;
    if (v.format === "png") {
      const c = document.createElement("canvas");
      c.width = s.settings.width; c.height = s.settings.height;
      const cp = new Compositor(c);
      engine.composite(cp, s, ws.time, await engine.prepare(s, ws.time), c.width, c.height);
      const blob = await new Promise((r) => c.toBlob(r, "image/png"));
      await fs.write(path, new Uint8Array(await blob.arrayBuffer()));
      info = { path };
    } else if (v.format === "wav") {
      await exportWav(s, path, from, to, (p, t) => note.progress(p, t));
      info = { path };
    } else {
      const opts = { path, width: W, height: H, fps: s.fps, bitrate: Math.round(W * H * s.fps * bpp), quality: { max: 14, high: 20, medium: 26, small: 32 }[v.quality], from, to, audio: v.audio, signal: abort };
      info = v.format === "mp4" ? await exportMp4(s, opts, (p, t) => note.progress(p, t)) : await exportWebm(s, opts, (p, t) => note.progress(p, t));
    }
    note.done(`Exported ${path.split(/[\\/]/).pop()} in ${((performance.now() - t0) / 1000).toFixed(1)} s`);
    if (info.encoder) toast(`Video: ${info.encoder}. Audio: ${info.audio}.`, { icon: "info", duration: 6000 });
  } catch (e) {
    note.close();
    errorToast(e);
  }
  renderAt(ws.time);
}

// --- source monitor ---------------------------------------------------------------------------
function sourceMonitor() {
  const video = el("video", { muted: false, playsInline: true, style: { maxWidth: "100%", maxHeight: "100%", background: "#000" } });
  const img = el("img", { style: { maxWidth: "100%", maxHeight: "100%" }, hidden: true });
  const tc = el("span.tc", "00:00:00:00");
  const name = el("span", "No source");
  let current = null, inP = null, outP = null;
  const mini = el("div.mini", el("div.inout", { hidden: true }), el("div.ph"));
  const upd = () => {
    if (!current) return;
    const d = current.duration || 1;
    tc.textContent = formatTime(video.currentTime || 0, ws.seq.fps);
    mini.querySelector(".ph").style.left = ((video.currentTime || 0) / d) * 100 + "%";
    const io = mini.querySelector(".inout");
    io.hidden = inP == null && outP == null;
    if (!io.hidden) { io.style.left = ((inP ?? 0) / d) * 100 + "%"; io.style.width = (((outP ?? d) - (inP ?? 0)) / d) * 100 + "%"; }
  };
  video.addEventListener("timeupdate", upd);
  mini.addEventListener("pointerdown", (e) => {
    if (!current || current.kind !== "video" && current.kind !== "audio") return;
    mini.setPointerCapture(e.pointerId);
    const go = (ev) => { const r = mini.getBoundingClientRect(); video.currentTime = clamp((ev.clientX - r.left) / r.width, 0, 1) * (current.duration || 0); upd(); };
    go(e);
    mini.onpointermove = go;
    mini.onpointerup = () => (mini.onpointermove = null);
  });
  const doInsert = (overwrite) => {
    if (!current) return;
    const a = inP ?? 0, b = outP ?? current.duration ?? 5;
    ws.insertMedia(current, overwrite, { in: a, dur: Math.max(1 / ws.seq.fps, b - a) });
  };
  const node = el("div.monitor",
    el("div.title", name),
    el("div.screen", video, img),
    mini,
    el("div.transport", tc,
      iconButton("markIn", "Mark In (I)", () => { inP = video.currentTime; upd(); }),
      iconButton("markOut", "Mark Out (O)", () => { outP = video.currentTime; upd(); }),
      iconButton("stepBack", "Step back", () => { video.currentTime = Math.max(0, video.currentTime - 1 / ws.seq.fps); }),
      iconButton("play", "Play/Pause", () => (video.paused ? video.play() : video.pause())),
      iconButton("stepFwd", "Step forward", () => { video.currentTime += 1 / ws.seq.fps; }),
      el("span", { style: { flex: 1 } }),
      el("button.btn.small", { type: "button", dataset: { tip: "Insert into the timeline (,)" }, on: { click: () => doInsert(false) } }, "Insert"),
      el("button.btn.small", { type: "button", dataset: { tip: "Overwrite on the timeline (.)" }, on: { click: () => doInsert(true) } }, "Overwrite")));
  node.addEventListener("dragstart", (e) => { if (current) e.dataTransfer.setData("application/x-cascade-media", String(current.id)); });
  return {
    node, video,
    load(m) {
      current = m;
      inP = outP = null;
      name.textContent = m.name;
      if (m.kind === "image") { video.hidden = true; img.hidden = false; img.src = m.url; }
      else if ((m.kind === "title" || m.kind === "shape")) { video.hidden = true; img.hidden = true; }
      else { img.hidden = true; video.hidden = false; video.src = m.url; }
      upd();
    },
    insert: doInsert,
    get active() { return document.activeElement && node.contains(document.activeElement); },
  };
}

ws.source = (m, show) => {
  sourceMon.load(m);
  if (show) ws.showPanel("source");
};

ws.showPanel = (id) => {
  if (["source", "controls", "graph", "color", "mixer"].includes(id)) topLeft.show(id);
  else bottomLeft.show(id);
};

// --- commands & menus --------------------------------------------------------------------------
let playBtn;

function commands() {
  const C = (id, label, run, extra = {}) => ({ id: "video." + id, label, run, scope: "video", ...extra });
  const hasSel = () => ws.seq && ws.seq.selected.size > 0;
  registerAll([
    C("newSequence", "New Sequence…", async () => { if (ws.seq.dirty && !(await confirm("Start a new sequence?", "Unsaved changes will be lost.", "New", true))) return; setSeq(new Sequence()); ws.path = null; sequenceSettings(); }, { category: "File", icon: "plus", key: "Mod+N" }),
    C("import", "Import…", () => importMedia(), { key: "Mod+I", icon: "download", category: "File" }),
    C("save", "Save Project", () => saveProject(false), { key: "Mod+S", icon: "save", category: "File" }),
    C("saveAs", "Save Project As…", () => saveProject(true), { key: "Mod+Shift+S", category: "File" }),
    C("export", "Export Media…", exportDialog, { key: "Mod+M", icon: "export", category: "File" }),
    C("settings", "Sequence Settings…", sequenceSettings, { category: "Sequence" }),

    C("undo", "Undo", () => ws.seq.undo(), { key: "Mod+Z", icon: "undo", category: "Edit", enabled: () => ws.seq.undoStack.length > 1 }),
    C("redo", "Redo", () => ws.seq.redo(), { key: "Mod+Shift+Z, Mod+Y", icon: "redo", category: "Edit", enabled: () => ws.seq.redoStack.length > 0 }),
    C("cut", "Cut", () => copyClips(true), { key: "Mod+X", icon: "cut", category: "Edit", enabled: hasSel }),
    C("copy", "Copy", () => copyClips(false), { key: "Mod+C", icon: "copy", category: "Edit", enabled: hasSel }),
    C("paste", "Paste", () => pasteClips(false), { key: "Mod+V", icon: "paste", category: "Edit", enabled: () => !!clipboard }),
    C("pasteInsert", "Paste Insert", () => pasteClips(true), { key: "Mod+Shift+V", category: "Edit", enabled: () => !!clipboard }),
    C("delete", "Clear", () => deleteSelection(false), { key: "Delete, Backspace", icon: "trash", category: "Edit", enabled: hasSel }),
    C("rippleDelete", "Ripple Delete", () => deleteSelection(true), { key: "Shift+Delete, Shift+Backspace", category: "Edit", enabled: hasSel }),
    C("selectAll", "Select All", () => { ws.seq.selected = new Set(ws.seq.allClips().map((c) => c.id)); changed(true); }, { key: "Mod+A", category: "Edit" }),
    C("deselect", "Deselect All", () => { ws.seq.selected.clear(); changed(true); }, { key: "Mod+Shift+A", category: "Edit" }),

    C("split", "Add Edit (Split at Playhead)", splitAtPlayhead, { key: "Mod+K", icon: "razor", category: "Sequence" }),
    C("splitAll", "Add Edit to All Tracks", () => { ws.seq.razor(ws.seq.frame(ws.time)); ws.seq.history("Add Edit"); changed(); }, { key: "Mod+Shift+K", category: "Sequence" }),
    C("rippleStart", "Ripple Trim Previous Edit to Playhead", () => rippleTrim("start"), { key: "Q", category: "Sequence" }),
    C("rippleEnd", "Ripple Trim Next Edit to Playhead", () => rippleTrim("end"), { key: "W", category: "Sequence" }),
    C("link", "Link / Unlink", linkToggle, { key: "Mod+L", icon: "link", category: "Clip", enabled: hasSel }),
    C("speed", "Speed/Duration…", speedDialog, { key: "Mod+R", category: "Clip", enabled: hasSel }),
    C("transition", "Apply Video Transition", () => { const c = ws.selectedClips().find((x) => ws.seq.trackOf(x).kind === "video"); if (c) ws.transition(c, store("video:defTrans", "dissolve")); }, { key: "Mod+D", icon: "transition", category: "Sequence", enabled: hasSel }),
    C("audioTransition", "Apply Audio Transition", () => { const c = ws.selectedClips().find((x) => ws.seq.trackOf(x).kind === "audio"); if (c) ws.transition(c, "crossfade"); }, { key: "Mod+Shift+D", category: "Sequence", enabled: hasSel }),
    C("normalizeClip", "Normalize Clip Loudness", normalizeClip, { category: "Clip" }),
    C("editInAudio", "Edit Clip in Audio Workspace", async () => { const c = ws.selectedClips()[0]; const m = c && ws.seq.mediaOf(c); if (!m || !m.path) return; const a = await ctxRef.switchTo("audio"); a && a.open(m.path); }, { category: "Clip" }),
    C("fillFrame", "Scale to Frame Fill", () => { for (const c of ws.selectedClips()) { const m = ws.seq.mediaOf(c); if (!m || !m.width) continue; const s = ws.seq.settings; const fit = Math.min(s.width / m.width, s.height / m.height), fill = Math.max(s.width / m.width, s.height / m.height); c.transform.scale = (fill / fit) * 100; } ws.seq.history("Scale to Fill"); changed(); }, { category: "Clip" }),
    C("autoColor", "Auto Color", () => { for (const c of ws.selectedClips()) Object.assign(c.color, { contrast: 12, saturation: 108, vibrance: 10 }); ws.seq.history("Auto Color"); changed(); }, { category: "Color" }),
    C("newTitle", "New Title", () => newTitle(false), { key: "Mod+T", icon: "title", category: "Graphics" }),
    C("lowerThird", "New Lower Third", () => newTitle(true), { category: "Graphics" }),
    ...Object.entries(SHAPES).map(([k, l]) => C("shape." + k, "New " + l + " Shape", () => newShape(k), { icon: "shape", category: "Graphics" })),
    ...Object.entries(PRESETS).map(([k, p]) => C("preset." + k, p.label, () => ws.applyPreset(k), { icon: "sparkles", category: "Animation", enabled: hasSel })),
    C("graph", "Graph Editor", () => ws.showPanel("graph"), { key: "Shift+F3", category: "Animation" }),
    C("easyEase", "Easy Ease", () => panels.graph.setEase("ease"), { key: "F9", category: "Animation", enabled: hasSel }),
    C("easeIn", "Easy Ease In", () => panels.graph.setEase("in"), { key: "Shift+F9", category: "Animation", enabled: hasSel }),
    C("easeOut", "Easy Ease Out", () => panels.graph.setEase("out"), { key: "Mod+Shift+F9", category: "Animation", enabled: hasSel }),
    C("linearKey", "Linear Keyframes", () => panels.graph.setEase("linear"), { category: "Animation", enabled: hasSel }),
    C("holdKey", "Toggle Hold Keyframes", () => panels.graph.setEase("hold"), { key: "Mod+Alt+H", category: "Animation", enabled: hasSel }),
    C("reveal", "Reveal in Project", () => { const c = ws.selectedClips()[0]; if (c) { ws.showPanel("project"); ws.source(ws.seq.mediaOf(c)); } }, { category: "Clip" }),
    C("addVideoTrack", "Add Video Track", () => { ws.seq.addTrack("video"); timeline.layout(); }, { category: "Sequence" }),
    C("addAudioTrack", "Add Audio Track", () => { ws.seq.addTrack("audio"); timeline.layout(); panels.mixer.render(); }, { category: "Sequence" }),

    C("play", "Play / Stop", toggle_, { key: "Space", icon: "play", category: "Playback" }),
    C("shuttleL", "Play Forward / Faster", () => start(play && play.rate >= 1 ? Math.min(8, play.rate * 2) : 1), { key: "L", category: "Playback" }),
    C("shuttleK", "Stop", () => stop(), { key: "K", category: "Playback" }),
    C("shuttleJ", "Step Back Repeatedly", () => { stop(); ws.seek(ws.time - 1); }, { key: "J", category: "Playback" }),
    C("frameBack", "Step Back One Frame", () => ws.seek(ws.time - 1 / ws.seq.fps), { key: "ArrowLeft", category: "Playback" }),
    C("frameFwd", "Step Forward One Frame", () => ws.seek(ws.time + 1 / ws.seq.fps), { key: "ArrowRight", category: "Playback" }),
    C("back5", "Step Back Five Frames", () => ws.seek(ws.time - 5 / ws.seq.fps), { key: "Shift+ArrowLeft", category: "Playback" }),
    C("fwd5", "Step Forward Five Frames", () => ws.seek(ws.time + 5 / ws.seq.fps), { key: "Shift+ArrowRight", category: "Playback" }),
    C("prevEdit", "Go to Previous Edit", () => { const p = editPoints().filter((t) => t < ws.time - 1e-4).pop(); ws.seek(p ?? 0); }, { key: "ArrowUp", category: "Playback" }),
    C("nextEdit", "Go to Next Edit", () => { const p = editPoints().find((t) => t > ws.time + 1e-4); if (p != null) ws.seek(p); }, { key: "ArrowDown", category: "Playback" }),
    C("home", "Go to Start", () => ws.seek(0), { key: "Home", category: "Playback" }),
    C("end", "Go to End", () => ws.seek(ws.seq.duration), { key: "End", category: "Playback" }),
    C("loop", "Loop Playback", () => { ws.loop = !ws.loop; }, { category: "Playback", checked: () => !!ws.loop }),
    C("markIn", "Mark In", () => { ws.seq.inPoint = ws.seq.frame(ws.time); ws.seq.history("Mark In"); updateTime(); }, { key: "I", icon: "markIn", category: "Markers" }),
    C("markOut", "Mark Out", () => { ws.seq.outPoint = ws.seq.frame(ws.time); ws.seq.history("Mark Out"); updateTime(); }, { key: "O", icon: "markOut", category: "Markers" }),
    C("clearInOut", "Clear In and Out", () => { ws.seq.inPoint = ws.seq.outPoint = null; ws.seq.history("Clear In/Out"); updateTime(); }, { key: "Mod+Shift+X", category: "Markers" }),
    C("marker", "Add/Remove Marker", addMarker, { key: "M", icon: "marker", category: "Markers" }),
    C("nextMarker", "Go to Next Marker", () => { const m = ws.seq.markers.find((x) => x.t > ws.time + 1e-4); if (m) ws.seek(m.t); }, { key: "Shift+M", category: "Markers" }),
    C("insertSource", "Insert from Source", () => sourceMon.insert(false), { key: ",", category: "Edit" }),
    C("overwriteSource", "Overwrite from Source", () => sourceMon.insert(true), { key: ".", category: "Edit" }),

    C("zoomIn", "Zoom In Timeline", () => timeline.setZoom(timeline.pps * 1.5), { key: "=", category: "View" }),
    C("zoomOut", "Zoom Out Timeline", () => timeline.setZoom(timeline.pps / 1.5), { key: "-", category: "View" }),
    C("zoomFit", "Zoom to Sequence", () => timeline.fit(), { key: "\\", category: "View" }),
    C("snap", "Snap in Timeline", () => timeline.toggleSnap(), { key: "S", category: "View", checked: () => timeline.snap }),

    ...[["select", "Selection Tool", "V", "pointer"], ["trackSelect", "Track Select Forward Tool", "A", "trackSelect"], ["ripple", "Ripple Edit Tool", "B", "ripple"], ["razor", "Razor Tool", "C", "razor"], ["slip", "Slip Tool", "Y", "slip"], ["hand", "Hand Tool", "H", "hand"], ["zoom", "Zoom Tool", "Z", "zoom"]].map(([id, label, key, ic]) => C("tool." + id, label, () => setTool(id), { key, icon: ic, category: "Tools" })),
  ]);
}

const TOOLBAR = [["select", "pointer", "Selection (V)"], ["trackSelect", "trackSelect", "Track Select Forward (A)"], ["ripple", "ripple", "Ripple Edit (B)"], ["razor", "razor", "Razor (C)"], ["slip", "slip", "Slip (Y)"], ["hand", "hand", "Hand (H)"], ["zoom", "zoom", "Zoom (Z)"]];
let toolstrip;
function setTool(id) {
  ws.tool = id;
  [...toolstrip.children].forEach((b) => b.classList.toggle("active", b.dataset.tool === id));
  timeline.draw();
}

function menus() {
  const I = (id) => item("video." + id);
  return withExtensions("video", [
    { label: "File", items: () => [I("newSequence"), I("import"), "-", I("save"), I("saveAs"), "-", I("export")] },
    { label: "Edit", items: () => [I("undo"), I("redo"), "-", I("cut"), I("copy"), I("paste"), I("pasteInsert"), I("delete"), I("rippleDelete"), "-", I("selectAll"), I("deselect")] },
    { label: "Clip", items: () => [I("speed"), I("link"), I("fillFrame"), "-", I("normalizeClip"), I("editInAudio"), "-", { label: "Video Effects", submenu: Object.entries(VIDEO_EFFECTS).map(([k, d]) => ({ label: d.label, action: () => ws.applyEffect(k) })) }, { label: "Audio Effects (track)", submenu: Object.entries(AUDIO_EFFECTS).map(([k, d]) => ({ label: d.label, action: () => ws.addTrackEffect(k) })) }] },
    { label: "Sequence", items: () => [I("settings"), "-", I("split"), I("splitAll"), I("rippleStart"), I("rippleEnd"), "-", I("transition"), I("audioTransition"), { label: "Default Transition", submenu: Object.entries(TRANSITIONS).filter(([k]) => k !== "crossfade").map(([k, l]) => ({ label: l, checked: store("video:defTrans", "dissolve") === k, action: () => save("video:defTrans", k) })) }, "-", I("addVideoTrack"), I("addAudioTrack")] },
    { label: "Markers", items: () => [I("markIn"), I("markOut"), I("clearInOut"), "-", I("marker"), I("nextMarker")] },
    { label: "Graphics", items: () => [I("newTitle"), I("lowerThird"), { label: "New Shape", submenu: () => Object.keys(SHAPES).map((k) => I("shape." + k)) }, "-", { label: "Text Animation", submenu: () => Object.entries(TEXT_ANIMS).filter(([k]) => k !== "none").map(([k, l]) => ({ label: l, action: () => ws.textAnimation(k) })) }] },
    { label: "Animation", items: () => [I("graph"), "-", I("easyEase"), I("easeIn"), I("easeOut"), I("linearKey"), I("holdKey"), "-", { label: "Presets", submenu: () => Object.keys(PRESETS).map((k) => I("preset." + k)) }, { label: "Wiggle (camera shake)", action: () => ws.applyEffect("wiggle") }] },
    { label: "Playback", items: () => [I("play"), I("shuttleL"), I("shuttleK"), "-", I("frameBack"), I("frameFwd"), I("prevEdit"), I("nextEdit"), I("home"), I("end"), "-", I("loop")] },
    { label: "View", items: () => [I("zoomIn"), I("zoomOut"), I("zoomFit"), I("snap"), "-", item("app.theme")] },
  ]);
}

// --- setup ---------------------------------------------------------------------------------------
function setSeq(s) {
  stop();
  ws.seq = s;
  ws.time = 0;
  s.on((kind) => {
    if (kind === "all") { timeline.layout(); panels.mixer.render(); panels.effects.render(); panels.color.render(); updateTime(); renderAt(ws.time); }
    if (kind === "history" || kind === "all") ctxRef.refresh();
    if (kind === "media") panels.bin.render();
    scheduleRecovery();
  });
  timeline.layout();
  panels.bin.render();
  panels.mixer.render();
  panels.effects.render();
  panels.color.render();
  updateTime();
  renderAt(0);
}

const scheduleRecovery = debounce(() => {
  if (recovery.enabled() && ws.seq.dirty) recovery.keep("video:current", { name: ws.seq.settings.name, path: ws.path, data: JSON.stringify(ws.seq.toJSON()) });
}, 5000);

async function offerRecovery() {
  const [it] = await recovery.list("video:");
  if (!it) return;
  if (await confirm("Recover the unsaved sequence?", `“${it.name}” was not saved when Cascade Studio closed.`, "Recover")) {
    const s = Sequence.fromJSON(JSON.parse(it.data));
    for (const m of s.media) if (m.kind !== "title" && m.kind !== "shape") try { Object.assign(m, await engine.probe(m.path, m.name)); if (m.kind !== "image") engine.loadAudio(m); } catch { m.offline = true; }
    setSeq(s);
    s.savedAt = 0;
    ws.path = it.path;
  }
  recovery.drop(it.key);
}

export default Object.assign(ws, {
  menus,
  fileFilters: () => [{ name: "Video & Audio", ext: [...MEDIA_EXT, "cascadevid"] }],
  docTitle: () => (ws.seq ? ws.seq.settings.name + (ws.seq.dirty ? " — Edited" : "") : ""),
  dirty: () => ws.seq && ws.seq.dirty,
  activate() { timeline.layout(); renderAt(ws.time); },
  // Video (cutting: source monitor and project bin first) or Motion (effect controls, graph editor, effects).
  setProfile(profile) {
    if (!topLeft) return;
    const motion = profile === "motion";
    if (ws.root) ws.root.dataset.profile = motion ? "motion" : "edit";
    topLeft.show(motion ? "controls" : "source");
    bottomLeft.show(motion ? "effects" : "project");
    if (motion && panels.graph) panels.graph.render();
  },
  deactivate() { stop(); },
  api: {
    get seq() { return ws.seq; },
    get time() { return ws.time; },
    // PNG of the program frame at the playhead, at sequence size.
    async frameImage() {
      const s = ws.seq;
      const c = document.createElement("canvas");
      c.width = s.settings.width; c.height = s.settings.height;
      engine.composite(new Compositor(c), s, ws.time, await engine.prepare(s, ws.time), c.width, c.height);
      const blob = await new Promise((r) => c.toBlob(r, "image/png"));
      return new Uint8Array(await blob.arrayBuffer());
    },
    // Media items (with file paths) of the selected clips.
    selectedMedia: () => [...new Set(ws.selectedClips().map((c) => ws.seq.mediaOf(c)).filter((m) => m && m.path))],
    // Add a title (or lower third) with this text at the playhead.
    addTitle: (text, lower = false) => newTitle(lower, text),
  },
  async mount(root, context) {
    ctxRef = context;
    commands();
    programCanvas = el("canvas");
    comp = new Compositor(programCanvas);
    tcLabel = el("span.tc", "00:00:00:00");
    durLabel = el("span.tc.dur", "00:00:00:00");
    miniBar = el("div.mini", el("div.inout", { hidden: true }), el("div.ph"));
    miniBar.addEventListener("pointerdown", (e) => {
      miniBar.setPointerCapture(e.pointerId);
      const go = (ev) => { const r = miniBar.getBoundingClientRect(); ws.seek(clamp((ev.clientX - r.left) / r.width, 0, 1) * ws.seq.duration); };
      go(e);
      miniBar.onpointermove = go;
      miniBar.onpointerup = () => (miniBar.onpointermove = null);
    });
    playBtn = el("button.iconbtn", { type: "button", dataset: { tip: "Play/Stop", key: "Space" }, on: { click: toggle_ } }, icon("play"));
    program = el("div.monitor",
      el("div.title", "Program"),
      el("div.screen", programCanvas),
      miniBar,
      el("div.transport", tcLabel,
        iconButton("markIn", "Mark In (I)", () => run("video.markIn")), iconButton("markOut", "Mark Out (O)", () => run("video.markOut")),
        iconButton("toStart", "Go to In", () => ws.seek(ws.seq.inPoint ?? 0)),
        iconButton("stepBack", "Step back (←)", () => run("video.frameBack")), playBtn, iconButton("stepFwd", "Step forward (→)", () => run("video.frameFwd")),
        iconButton("toEnd", "Go to Out", () => ws.seek(ws.seq.outPoint ?? ws.seq.duration)),
        iconButton("loop", "Loop", (e) => { ws.loop = !ws.loop; e.currentTarget.classList.toggle("active", ws.loop); }),
        iconButton("export", "Export frame / media", () => run("video.export")),
        durLabel));
    new ResizeObserver(() => !ws.playing && ws.seq && renderAt(ws.time)).observe(program);

    timeline = new Timeline({
      seq: () => ws.seq,
      get time() { return ws.time; },
      get tool() { return ws.tool; },
      seek: (t) => ws.seek(t),
      select: () => { panels.effects.render(); panels.color.render(); panels.graph && panels.graph.render(); timeline.draw(); },
      changed,
      openClip: (c) => { const m = ws.seq.mediaOf(c); if (c.title || c.shape) ws.showPanel("controls"); else if (m) ws.source(m, true); },
      command: (id) => run(id),
      item: (id) => item(id),
      transition: ws.transition,
      selectedClips: ws.selectedClips,
      status: (t) => ctxRef.status(t),
    });
    // Drops from the bin / effects browser / desktop.
    timeline.lanes.addEventListener("dragover", (e) => { const types = [...e.dataTransfer.types]; if (types.includes("application/x-cascade-media") || types.includes("application/x-cascade-effect") || types.includes("Files")) { e.preventDefault(); e.dataTransfer.dropEffect = "copy"; } });
    timeline.lanes.addEventListener("drop", async (e) => {
      e.preventDefault();
      e.stopPropagation();
      const r = timeline.lanes.getBoundingClientRect();
      const x = e.clientX - r.left, y = e.clientY - r.top;
      const at = ws.seq.frame(timeline.timeAt(x));
      const row = timeline.rowAt(y);
      const fx = e.dataTransfer.getData("application/x-cascade-effect");
      if (fx) {
        const it = JSON.parse(fx);
        const hit = timeline.clipAt(x, y);
        if (hit && hit.clip) { ws.seq.selected = new Set([hit.clip.id]); }
        if (it.kind === "vfx") ws.applyEffect(it.key);
        else if (it.kind === "vtr" || it.kind === "atr") hit && hit.clip && ws.transition(hit.clip, it.key);
        else if (it.kind === "afx") ws.addTrackEffect(it.key);
        return;
      }
      let ms = [];
      const mid = e.dataTransfer.getData("application/x-cascade-media");
      if (mid) ms = [ws.seq.media.find((m) => m.id === +mid)];
      else if (e.dataTransfer.files.length) {
        const paths = [];
        for (const f of e.dataTransfer.files) paths.push(f.path || (await adoptFile(f)));
        ms = await importMedia(paths);
      }
      let t = at;
      for (const m of ms.filter(Boolean)) {
        const vTrack = row && row.track.kind === "video" ? row.track : undefined;
        const aTrack = row && row.track.kind === "audio" ? row.track : undefined;
        ws.insertMedia(m, !(e.ctrlKey || e.metaKey), { at: t, vTrack, aTrack });
        t += m.kind === "image" || (m.kind === "title" || m.kind === "shape") ? 5 : m.duration;
      }
    });

    // Desktop drops in the app (paths from the shell).
    timeline.lanes.dataset.drop = "";
    timeline.lanes.addEventListener("cascade-drop", async (e) => {
      e.preventDefault();
      const r = timeline.lanes.getBoundingClientRect();
      const row = timeline.rowAt(e.detail.y - r.top);
      let t = ws.seq.frame(timeline.timeAt(e.detail.x - r.left));
      for (const m of (await importMedia(e.detail.paths)).filter(Boolean)) {
        ws.insertMedia(m, true, { at: t, vTrack: row && row.track.kind === "video" ? row.track : undefined, aTrack: row && row.track.kind === "audio" ? row.track : undefined });
        t += m.kind === "image" || (m.kind === "title" || m.kind === "shape") ? 5 : m.duration;
      }
    });

    toolstrip = el("div.toolstrip", TOOLBAR.map(([id, ic, tip]) => el("button.iconbtn", { type: "button", dataset: { tool: id, tip }, on: { click: () => setTool(id) } }, icon(ic))));
    sourceMon = sourceMonitor();
    // What the panels see of the workspace.
    const api = {
      seq: () => ws.seq,
      get time() { return ws.time; },
      seek: (t) => ws.seek(t),
      changed,
      selectedClips: ws.selectedClips,
      command: (id) => run(id),
      source: ws.source,
      insertMedia: ws.insertMedia,
      editTitleMedia: () => ws.showPanel("controls"),
      applyEffect: ws.applyEffect,
      addTrackEffect: ws.addTrackEffect,
      showPanel: ws.showPanel,
      setSpeed: ws.setSpeed,
      transition: ws.transition,
      applyPreset: (k) => ws.applyPreset(k),
      textAnimation: (k) => ws.textAnimation(k),
      newShape: (k) => newShape(k),
      liveAudio: () => ws.liveAudio(),
      colorClipboard: null,
    };
    panels.bin = projectPanel(api);
    panels.effects = effectControls(api);
    panels.color = colorPanel(api);
    panels.mixer = mixerPanel(api);
    panels.browser = effectsPanel(api);
    panels.graph = graphPanel(api);
    topLeft = dock([
      { id: "source", title: "Source", node: sourceMon.node },
      { id: "controls", title: "Effect Controls", node: panels.effects.node, onShow: () => panels.effects.render() },
      { id: "graph", title: "Graph Editor", node: panels.graph.node, onShow: () => panels.graph.render() },
      { id: "color", title: "Lumetri Color", node: panels.color.node, onShow: () => { panels.color.render(); renderAt(ws.time); } },
      { id: "mixer", title: "Audio Mixer", node: panels.mixer.node, onShow: () => panels.mixer.render() },
    ], "video:tl");
    bottomLeft = dock([{ id: "project", title: "Project", node: panels.bin.node }, { id: "effects", title: "Effects", node: panels.browser.node }], "video:bl");
    const top = split("h", [{ node: topLeft, size: 520, min: 280 }, { node: program, size: "1fr" }], "video:top");
    const bottom = split("h", [{ node: bottomLeft, size: 380, min: 220 }, { node: toolstrip, size: 40, min: 40 }, { node: timeline.node, size: "1fr" }], "video:bottom");
    root.append(split("v", [{ node: top, size: 430, min: 200 }, { node: bottom, size: "1fr" }], "video:main"));
    setSeq(new Sequence());
    setTool("select");
    offerRecovery();
  },
});
