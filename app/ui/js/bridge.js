// Calls into the Rust shell. Outside Tauri (a plain browser, used for UI
// development and tests) a small in-memory file system stands in, and media
// commands report that they are unavailable so callers use web fallbacks.

const tauri = window.__TAURI__;
export const native = !!(tauri && tauri.core);

function enc(v) {
  return encodeURIComponent(String(v));
}

async function call(cmd, args, options) {
  if (!native) return mock(cmd, args, options);
  return tauri.core.invoke(cmd, args, options);
}

// Binary call: `body` is a Uint8Array/ArrayBuffer, `headers` plain values.
async function callRaw(cmd, body, headers = {}) {
  const h = {};
  for (const [k, v] of Object.entries(headers)) h[k] = enc(typeof v === "object" ? JSON.stringify(v) : v);
  return call(cmd, body instanceof ArrayBuffer ? new Uint8Array(body) : body, { headers: h });
}

// Split a packed reply: u32 header length, JSON header, raw bytes.
export function unpack(buf) {
  const u8 = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  const n = new DataView(u8.buffer, u8.byteOffset, 4).getUint32(0, true);
  const header = JSON.parse(new TextDecoder().decode(u8.subarray(4, 4 + n)));
  return { header, data: u8.subarray(4 + n) };
}

function bytes(v) {
  if (v instanceof Uint8Array) return v;
  if (v instanceof ArrayBuffer) return new Uint8Array(v);
  if (Array.isArray(v)) return new Uint8Array(v);
  return new Uint8Array(v.buffer || v);
}

export const fs = {
  places: () => call("fs_places"),
  home: () => call("fs_home"),
  list: (path) => call("fs_list", { path }),
  read: async (path) => bytes(await call("fs_read", { path })),
  write: (path, data) => callRaw("fs_write", bytes(data), { path }),
  mkdir: (path) => call("fs_mkdir", { path }),
  rename: (from, to) => call("fs_rename", { from, to }),
};

export const media = {
  available: native,
  // URL a <video>/<audio>/<img> element can stream.
  async url(path) {
    if (!native) return mockUrl(path);
    const token = await call("media_serve", { path });
    const base = !window.lwlaf && /windows/i.test(navigator.userAgent) ? "http://studio-media.localhost/" : "studio-media://localhost/";
    return base + token;
  },
  probe: (path) => call("media_probe", { path }),
  async samples(path, track, from, count) {
    return unpack(await call("media_samples", { path, track, from, count }));
  },
  seek: (path, track, seconds) => call("media_seek", { path, track, seconds }),
  muxBegin: (path, tracks) => call("mux_begin", { path, tracks }),
  muxSample: (id, track, data, duration, composition, key) => callRaw("mux_sample", data, { id, track, duration, composition: Math.round(composition), key: key ? 1 : 0 }),
  muxFinish: (id, cancel = false) => call("mux_finish", { id, cancel }),
  h264Begin: (width, height, qp) => call("h264_begin", { width, height, qp }),
  h264Frame: async (id, rgba) => bytes(await callRaw("h264_frame", rgba, { id })),
  h264End: (id) => call("h264_end", { id }),
};

export const audio = {
  // Run a DSP op on interleaved Float32 audio; resolves {header, samples}.
  async dsp(op, samples, channels, rate) {
    if (!native) return mockDsp(op, samples, channels, rate);
    const reply = unpack(await callRaw("audio_dsp", new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength), { op, channels, rate }));
    const d = reply.data;
    const out = new Float32Array(d.byteLength / 4);
    new Uint8Array(out.buffer).set(d);
    return { header: reply.header, samples: out };
  },
  async wavDecode(path) {
    const reply = unpack(await call("wav_decode", { path }));
    const f = new Float32Array(reply.data.byteLength / 4);
    new Uint8Array(f.buffer).set(reply.data);
    return { samples: f, channels: reply.header.channels, rate: reply.header.rate };
  },
  async wavEncode(samples, rate, channels, format = "s24") {
    if (!native) return mockWav(samples, rate, channels);
    return bytes(await callRaw("wav_encode", new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength), { rate, channels, format }));
  },
};

export const model = {
  available: native,
  async call(name, args = null) {
    if (native) return bytes(await call("model", { name, args }));
    throw new Error("The 3D modeling core runs in the desktop app.");
  },
};

function channel(onEvent) {
  const ch = new tauri.core.Channel();
  ch.onmessage = (e) => onEvent && onEvent(e);
  return ch;
}

const needsDesktop = () => Promise.reject(new Error("Local AI runs in the Cascade Studio desktop app."));

// The Cascade engine's local AI: vision-language, image to 3D and voice.
export const ai = {
  available: native,
  status: () => (native ? call("ai_status") : needsDesktop()),
  // Store picture bytes for the models; resolves to a file path.
  stage: (data, ext = "png") => (native ? callRaw("ai_stage", bytes(data), { ext }) : needsDesktop()),
  vision: ({ job, model, prompt, media, frames, maxTokens, system }, onEvent) =>
    native ? call("ai_vision", { job, model, prompt, media, frames, max_tokens: maxTokens, system, on: channel(onEvent) }) : needsDesktop(),
  shape: ({ job, image, variant, options }, onEvent) => (native ? call("ai_shape", { job, image, variant, options, on: channel(onEvent) }) : needsDesktop()),
  generate: ({ job, model, prompt, system, maxTokens, temperature }, onEvent) => (native ? call("ai_generate", { job, model, prompt, system, max_tokens: maxTokens, temperature, on: channel(onEvent) }) : needsDesktop()),
  textShape: ({ job, model, prompt, previous }, onEvent) => (native ? call("ai_text_shape", { job, model, prompt, previous, on: channel(onEvent) }) : needsDesktop()),
  photos3d: ({ paths, route, detail }) => (native ? call("ai_photos_3d", { paths, route: route || null, detail: detail || null }) : needsDesktop()),
  download: (id, onEvent) => (native ? call("ai_shape_download", { id, on: channel(onEvent) }) : needsDesktop()),
  remove: (id) => (native ? call("ai_shape_remove", { id }) : needsDesktop()),
  cancel: (job) => (native ? call("ai_cancel", { job }) : Promise.resolve(false)),
  unload: () => (native ? call("ai_unload") : Promise.resolve()),
  speak: async (script, voice, rate) => (native ? bytes(await call("ai_speak", { script, voice, rate })) : needsDesktop()),
  voices: () => (native ? call("ai_voices") : needsDesktop()),
  transcribe: (wav) => (native ? callRaw("ai_transcribe", bytes(wav), {}) : needsDesktop()),
};

// Notes vaults (Markdown folders). In a plain browser a localStorage vault stands in.
// The whiteboard's native commands (open, save, apply edits, outline for agents).
export const board = native ? (cmd, args = {}) => call(cmd, args) : null;

export async function notesCall(cmd, args = {}) {
  if (native) return call(cmd, args);
  const { notesLocal } = await import("./notes/local.js");
  return notesLocal(cmd, args);
}

// Whether content encryption at rest is unlocked, and the current content key generation.
export const launch = () => (native ? call("launch_args") : Promise.resolve({ app: null, files: [] }));
export const encryption = { status: () => (native ? call("encryption_status") : Promise.resolve({ unlocked: false, generation: null, keys_in_ring: 0, roots: [] })) };

// Files dropped from the desktop in the app window (the system webview does
// not give dropped files a path). handler({kind: "over"|"drop"|"leave", paths, x, y}).
export function onFileDrop(handler) {
  if (!native || !tauri.webview) return false;
  tauri.webview.getCurrentWebview().onDragDropEvent((e) => {
    const p = e.payload || {};
    const d = devicePixelRatio || 1;
    const x = p.position ? p.position.x / d : 0, y = p.position ? p.position.y / d : 0;
    if (p.type === "drop") handler({ kind: "drop", paths: p.paths || [], x, y });
    else if (p.type === "over" || p.type === "enter") handler({ kind: "over", paths: p.paths || [], x, y });
    else handler({ kind: "leave" });
  });
  return true;
}

export const win = {
  minimize: () => native && tauri.window.getCurrentWindow().minimize(),
  toggleMaximize: () => native && tauri.window.getCurrentWindow().toggleMaximize(),
  close: () => (native ? tauri.window.getCurrentWindow().close() : window.close()),
  drag: () => native && tauri.window.getCurrentWindow().startDragging(),
  async fullscreen() {
    if (native) {
      const w = tauri.window.getCurrentWindow();
      return w.setFullscreen(!(await w.isFullscreen()));
    }
    return document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen();
  },
};

// --- browser stand-in ---------------------------------------------------------
// path -> Uint8Array
const memory = new Map();
const dirs = new Set(["/", "/Users", "/Users/you", "/Users/you/Desktop", "/Users/you/Documents", "/Users/you/Downloads", "/Users/you/Pictures", "/Users/you/Movies", "/Users/you/Music"]);
const urls = new Map();

// Folders and files are kept in localStorage, one entry per file, so a file too large for it does not stop the others.
const FILE = "cascade-studio:file:", DIRS = "cascade-studio:dirs";
function restore() {
  try {
    for (const d of JSON.parse(localStorage.getItem(DIRS)) || []) dirs.add(d);
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key.startsWith(FILE)) memory.set(key.slice(FILE.length), Uint8Array.from(atob(localStorage.getItem(key)), (c) => c.charCodeAt(0)));
    }
  } catch (e) {
    console.warn("browser storage cannot be read", e);
  }
}
// False when browser storage cannot take it (about 5 MB in all); the file then lasts until the page closes.
function keep(path) {
  const data = memory.get(path);
  try {
    if (!data) localStorage.removeItem(FILE + path);
    else {
      let s = "";
      for (let i = 0; i < data.length; i += 32768) s += String.fromCharCode(...data.subarray(i, i + 32768));
      localStorage.setItem(FILE + path, btoa(s));
    }
    return true;
  } catch (e) {
    // An older copy must not come back in place of the newer file.
    try { localStorage.removeItem(FILE + path); } catch (_) {}
    return false;
  }
}
function keepDirs() {
  try { localStorage.setItem(DIRS, JSON.stringify([...dirs])); } catch (e) { console.warn("browser storage is full", e); }
}
restore();

// Put a browser File into the stand-in file system (used by "Upload…").
export async function adoptFile(file, folder = "/Users/you/Downloads") {
  const path = folder.replace(/\/$/, "") + "/" + file.name;
  memory.set(path, new Uint8Array(await file.arrayBuffer()));
  urls.delete(path);
  if (!keep(path)) console.warn(path + " is too large for browser storage");
  return path;
}

function parent(p) {
  if (p === "/") return null;
  const i = p.lastIndexOf("/");
  return i <= 0 ? "/" : p.slice(0, i);
}

function mockUrl(path) {
  if (!urls.has(path)) {
    const data = memory.get(path);
    if (!data) throw new Error("no such file " + path);
    urls.set(path, URL.createObjectURL(new Blob([data])));
  }
  return urls.get(path);
}

async function mock(cmd, args = {}, options) {
  const fail = (m) => {
    throw new Error(m);
  };
  switch (cmd) {
    case "fs_home":
      return "/Users/you";
    case "fs_places":
      return [
        { name: "Home", path: "/Users/you", icon: "home" },
        { name: "Desktop", path: "/Users/you/Desktop", icon: "desktop" },
        { name: "Documents", path: "/Users/you/Documents", icon: "doc" },
        { name: "Downloads", path: "/Users/you/Downloads", icon: "download" },
        { name: "Pictures", path: "/Users/you/Pictures", icon: "image" },
        { name: "Movies", path: "/Users/you/Movies", icon: "film" },
        { name: "Music", path: "/Users/you/Music", icon: "music" },
        { name: "Computer", path: "/", icon: "drive" },
      ];
    case "fs_list": {
      const p = args.path.replace(/\/$/, "") || "/";
      if (!dirs.has(p)) fail("cannot open " + p);
      const entries = [];
      const pre = p === "/" ? "/" : p + "/";
      for (const d of dirs) if (d !== p && d.startsWith(pre) && !d.slice(pre.length).includes("/")) entries.push({ name: d.slice(pre.length), path: d, dir: true, size: 0, modified: Date.now() / 1000, hidden: false });
      for (const [f, data] of memory) if (f.startsWith(pre) && !f.slice(pre.length).includes("/")) entries.push({ name: f.slice(pre.length), path: f, dir: false, size: data.length, modified: Date.now() / 1000, hidden: false });
      entries.sort((a, b) => b.dir - a.dir || a.name.localeCompare(b.name));
      return { path: p, parent: parent(p), entries };
    }
    case "fs_read":
      return memory.get(args.path) || fail("cannot read " + args.path);
    case "fs_write": {
      const path = decodeURIComponent(options.headers.path);
      if (!dirs.has(parent(path))) fail("the folder does not exist");
      memory.set(path, new Uint8Array(args));
      urls.delete(path);
      // Offer the file as a download too, so work leaves the browser.
      const a = document.createElement("a");
      a.href = URL.createObjectURL(new Blob([args]));
      a.download = path.split("/").pop();
      if (!window.__CASCADE_TEST__) a.click();
      if (!keep(path)) fail("Browser storage is full: " + path + " is only downloaded and lasts until this page closes");
      return null;
    }
    case "fs_mkdir":
      if (dirs.has(args.path)) fail(args.path + " already exists");
      dirs.add(args.path);
      keepDirs();
      return null;
    case "fs_rename":
      if (memory.has(args.from)) {
        memory.set(args.to, memory.get(args.from));
        // Keep the old copy stored unless the new name could be stored.
        if (keep(args.to)) {
          memory.delete(args.from);
          keep(args.from);
        } else memory.delete(args.from);
      } else if (dirs.has(args.from)) {
        dirs.delete(args.from);
        dirs.add(args.to);
        const inside = args.from + "/";
        for (const d of [...dirs]) if (d.startsWith(inside)) (dirs.delete(d), dirs.add(args.to + d.slice(args.from.length)));
        for (const f of [...memory.keys()]) if (f.startsWith(inside)) {
          const to = args.to + f.slice(args.from.length);
          memory.set(to, memory.get(f));
          memory.delete(f);
          if (keep(to)) keep(f);
        }
        keepDirs();
      }
      return null;
    default:
      fail("This needs the desktop app (" + cmd + ").");
  }
}

// Minimal web versions of a few DSP ops so the audio editor works in a browser.
async function mockDsp(op, samples, channels, rate) {
  const out = new Float32Array(samples);
  const name = op.op;
  if (name === "gain") {
    const g = Math.pow(10, (op.db || 0) / 20);
    for (let i = 0; i < out.length; i++) out[i] *= g;
  } else if (name === "peak_normalize" || name === "normalize") {
    let peak = 0;
    for (const v of out) peak = Math.max(peak, Math.abs(v));
    const g = peak > 0 ? Math.pow(10, (op.peak ?? -1) / 20) / peak : 1;
    for (let i = 0; i < out.length; i++) out[i] *= g;
  } else if (name === "reverse") {
    const f = out.length / channels;
    for (let i = 0; i < f / 2; i++) for (let c = 0; c < channels; c++) {
      const a = i * channels + c, b = (f - 1 - i) * channels + c;
      [out[a], out[b]] = [out[b], out[a]];
    }
  } else if (name === "invert") {
    for (let i = 0; i < out.length; i++) out[i] = -out[i];
  } else if (name === "loudness") {
    let sum = 0, peak = 0;
    for (const v of samples) { sum += v * v; peak = Math.max(peak, Math.abs(v)); }
    const rms = Math.sqrt(sum / Math.max(1, samples.length));
    return { header: { integrated: rms > 0 ? 20 * Math.log10(rms) - 0.691 + 3 : null, range: null, true_peak: peak > 0 ? 20 * Math.log10(peak) : null, sample_peak: peak > 0 ? 20 * Math.log10(peak) : null, approximate: true }, samples: new Float32Array(0) };
  } else {
    throw new Error("“" + name + "” runs in the desktop app.");
  }
  return { header: {}, samples: out };
}

function mockWav(samples, rate, channels) {
  const n = samples.length;
  const buf = new ArrayBuffer(44 + n * 2);
  const v = new DataView(buf);
  const s = (o, t) => [...t].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  s(0, "RIFF"); v.setUint32(4, 36 + n * 2, true); s(8, "WAVEfmt "); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, channels, true);
  v.setUint32(24, rate, true); v.setUint32(28, rate * channels * 2, true); v.setUint16(32, channels * 2, true); v.setUint16(34, 16, true); s(36, "data"); v.setUint32(40, n * 2, true);
  for (let i = 0; i < n; i++) v.setInt16(44 + i * 2, Math.max(-32768, Math.min(32767, Math.round(samples[i] * 32767))), true);
  return new Uint8Array(buf);
}
