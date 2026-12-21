// The Cascade engine's local AI in every workspace: vision-language models
// (describe or ask about a picture, a video frame, a clip or the 3D
// viewport), image to 3D (shapegen) and voice (speech to text, text to
// speech). Models are shared with the Cascade desktop app's workspace.

import { el, clear, sheet, toast, errorToast, store, save, spin, toggle, formatBytes, fadeAway, keyLabel } from "./ui.js";
import { icon } from "./icons.js";
import { register } from "./commands.js";
import { choose } from "./files.js";
import { ai } from "./bridge.js";

let jobs = 0;
const job = (kind) => kind + ":" + Date.now().toString(36) + ":" + ++jobs;

async function status(quiet) {
  try {
    return await ai.status();
  } catch (e) {
    if (!quiet) errorToast(e);
    return null;
  }
}

// --- pictures --------------------------------------------------------------------------
// PNG bytes from ImageData (optionally cropped to {x, y, w, h}).
export async function pngFromImageData(img, box) {
  const c = document.createElement("canvas");
  c.width = img.width;
  c.height = img.height;
  c.getContext("2d").putImageData(img, 0, 0);
  let out = c;
  if (box) {
    out = document.createElement("canvas");
    out.width = box.w;
    out.height = box.h;
    out.getContext("2d").drawImage(c, box.x, box.y, box.w, box.h, 0, 0, box.w, box.h);
  }
  const blob = await new Promise((r) => out.toBlob(r, "image/png"));
  return new Uint8Array(await blob.arrayBuffer());
}

// Bounding box of the non-transparent pixels of a mask, or null.
export function maskBounds(mask) {
  const { width: w, height: h, data } = mask;
  let x0 = w, y0 = h, x1 = -1, y1 = -1;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    if (data[(y * w + x) * 4 + 3] > 8) {
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
    }
  }
  return x1 < 0 ? null : { x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1 };
}

const desktopOnly = () => toast("Local AI runs in the Cascade Studio desktop app.", { icon: "sparkles", error: true });

// --- vision-language: the Ask panel ------------------------------------------------------------
const PRESETS = [
  { label: "Describe", prompt: "Describe this image in detail: subject, setting, colours, lighting and composition." },
  { label: "Caption", prompt: "Write one short caption for this image." },
  { label: "Alt text", prompt: "Write concise alt text for this image for a screen reader (one sentence)." },
  { label: "Tags", prompt: "List 10 short keywords for this image, comma separated, nothing else." },
  { label: "Read text", prompt: "Transcribe all text visible in this image exactly. If there is none, say so." },
  { label: "Critique", prompt: "Give practical feedback to improve this image as a photo or design: composition, exposure, colour and retouching." },
];

let panel = null;

// Open the Ask AI panel. It stays open while you keep editing (it is not
// modal) and grabs a fresh picture on every question.
// - source: async () => ({ media: [file paths], label, frames })
// - actions: [{ label, icon, run(text) }] extra buttons for the answer
// - prompt / auto: prefill the question and ask at once
export async function askPanel({ title = "Ask AI", source, actions = [], prompt = "", auto = false, presets = PRESETS }) {
  if (!ai.available) return desktopOnly();
  if (panel) panel.close();
  const st = await status();
  if (!st) return;
  const models = st.vision;
  let model = store("ai:vision", "");
  if (!models.some((m) => m.path === model && m.projector)) model = (models.find((m) => m.projector) || {}).path || model;

  const select = el("select.field", { style: { flex: 1, minWidth: 0 } });
  const fillModels = () => {
    clear(select);
    for (const m of models) select.append(el("option", { value: m.path, disabled: !m.projector, selected: m.path === model }, m.id + (m.projector ? "" : " (no vision projector)") + " · " + formatBytes(m.bytes)));
    if (model && !models.some((m) => m.path === model)) select.append(el("option", { value: model, selected: true }, model.split(/[\\/]/).pop()));
    if (!select.options.length) select.append(el("option", { value: "" }, "No vision model found"));
  };
  fillModels();
  select.addEventListener("change", () => { model = select.value; save("ai:vision", model); });
  const browse = el("button.iconbtn", { type: "button", dataset: { tip: "Choose a model file (.gguf with its mmproj file in the same folder)" }, on: { click: async () => {
    const p = await choose({ mode: "open", filters: [{ name: "GGUF models", ext: ["gguf"] }], purpose: "ai-model" });
    if (p) { model = p; save("ai:vision", p); fillModels(); }
  } } }, icon("open"));

  const input = el("textarea.field.ai-input", { rows: 3, placeholder: "Ask about the picture…", value: prompt });
  const out = el("div.ai-output", { tabindex: 0 });
  const info = el("div.ai-info");
  const askBtn = el("button.btn.primary", { type: "button", on: { click: () => ask() } }, icon("sparkles"), "Ask");
  const stopBtn = el("button.btn", { type: "button", hidden: true, on: { click: () => current && ai.cancel(current) } }, "Stop");
  const copyBtn = el("button.btn", { type: "button", disabled: true, on: { click: () => navigator.clipboard.writeText(answer).then(() => toast("Copied", { icon: "check" })) } }, icon("copy"), "Copy");
  const actionBtns = actions.map((a) => el("button.btn", { type: "button", disabled: true, on: { click: () => answer && a.run(answer) } }, a.icon ? icon(a.icon) : null, a.label));
  const chips = el("div.ai-chips", presets.map((p) => el("button.chip", { type: "button", on: { click: () => { input.value = p.prompt; ask(); } } }, p.label)));
  const subject = el("span.ai-subject");
  const close = el("button.iconbtn", { type: "button", dataset: { tip: "Close" }, on: { click: () => node.close() } }, icon("close"));
  const head = el("header", icon("sparkles"), el("b", title), subject, el("span", { style: { flex: 1 } }), close);
  const node = el("div.ai-panel", head,
    el("div.row", select, browse),
    chips, input,
    el("div.row", askBtn, stopBtn, el("span", { style: { flex: 1 } }), el("span.muted.small", keyLabel("Mod+Enter"))),
    out, info,
    el("div.row.wrap", copyBtn, ...actionBtns));

  let answer = "", current = null;
  async function ask() {
    const q = input.value.trim();
    if (!q || current) return;
    if (!model) return errorToast(new Error("Choose a vision-language model first (a .gguf file with its mmproj projector)."));
    let src;
    try {
      src = await source();
    } catch (e) {
      return errorToast(e);
    }
    if (!src || !src.media || !src.media.length) return toast("There is nothing to look at.", { error: true });
    subject.textContent = src.label || "";
    answer = "";
    out.textContent = "";
    out.classList.add("busy");
    info.textContent = "Starting…";
    askBtn.disabled = true;
    stopBtn.hidden = false;
    [copyBtn, ...actionBtns].forEach((b) => (b.disabled = true));
    current = job("vision");
    try {
      const r = await ai.vision({ job: current, model, prompt: q, media: src.media, frames: src.frames }, (e) => {
        if (e.kind === "stage") info.textContent = e.name + "…";
        else if (e.kind === "text") {
          answer += e.text;
          out.textContent = answer;
          out.scrollTop = out.scrollHeight;
          info.textContent = "Writing…";
        }
      });
      answer = r.text;
      out.textContent = answer;
      info.textContent = `${r.tokens} tokens · ${r.seconds.toFixed(1)} s · ${r.images} picture${r.images === 1 ? "" : "s"}${r.stopped ? " · stopped" : ""}`;
    } catch (e) {
      info.textContent = "";
      out.textContent = String((e && e.message) || e);
      out.classList.add("error");
    } finally {
      out.classList.remove("busy");
      current = null;
      askBtn.disabled = false;
      stopBtn.hidden = true;
      [copyBtn, ...actionBtns].forEach((b) => (b.disabled = !answer));
      setTimeout(() => out.classList.remove("error"), 0);
    }
  }
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); ask(); }
    if (e.key === "Escape") { e.preventDefault(); node.close(); }
    e.stopPropagation();
  });

  // Drag by the header; the place is remembered.
  const pos = store("ai:panel", null);
  if (pos) Object.assign(node.style, { left: pos.x + "px", top: pos.y + "px", right: "auto" });
  head.addEventListener("pointerdown", (e) => {
    if (e.target.closest("button")) return;
    const r = node.getBoundingClientRect(), dx = e.clientX - r.left, dy = e.clientY - r.top;
    head.setPointerCapture(e.pointerId);
    const move = (ev) => {
      const x = Math.max(0, Math.min(innerWidth - 80, ev.clientX - dx)), y = Math.max(30, Math.min(innerHeight - 40, ev.clientY - dy));
      Object.assign(node.style, { left: x + "px", top: y + "px", right: "auto" });
    };
    const up = () => {
      head.removeEventListener("pointermove", move);
      head.removeEventListener("pointerup", up);
      const r2 = node.getBoundingClientRect();
      save("ai:panel", { x: Math.round(r2.left), y: Math.round(r2.top) });
    };
    head.addEventListener("pointermove", move);
    head.addEventListener("pointerup", up);
  });

  node.close = () => {
    if (current) ai.cancel(current);
    fadeAway(node, 160);
    if (panel === node) panel = null;
  };
  panel = node;
  document.body.append(node);
  input.focus();
  if (!models.some((m) => m.projector) && !model) {
    out.textContent = "No vision-language model was found in " + st.workspace + "/.cascade/models. Download one in the Cascade app (for example a Qwen2-VL, SmolVLM, InternVL or LLaVA GGUF together with its mmproj file), or choose the files with the folder button.";
  }
  if (auto && input.value.trim()) ask();
}

// --- image to 3D -----------------------------------------------------------------------------------
// Turn a picture into a 3D model with a local image-to-3D model and bring it
// into the 3D workspace. `image`: async () => file path or PNG bytes.
export async function imageTo3D({ image, name = "Picture", openIn }) {
  if (!ai.available) return desktopOnly();
  let st = await status();
  if (!st) return;
  const opts = Object.assign({ variant: "hunyuan3d-2mini-fast", steps: 30, guidance: 5, resolution: 256, faces: 40000, seed: 0, texture: true }, store("ai:shape", {}));
  const ready = (id) => st.installed.some((i) => i.id === id && i.ready);
  if (!ready(opts.variant)) opts.variant = (st.installed.find((i) => i.ready) || st.variants[0]).id;

  const list = el("div.ai-variants");
  const bar = el("div.ai-progress", el("i"));
  const stage = el("div.ai-info");
  const renderVariants = () => {
    clear(list);
    for (const v of st.variants) {
      const ok = ready(v.id);
      const busy = st.downloading.includes(v.id);
      const row = el("label.ai-variant" + (opts.variant === v.id ? ".active" : "") + (ok ? "" : ".missing"),
        el("input", { type: "radio", name: "variant", checked: opts.variant === v.id, disabled: !ok, on: { change: () => { opts.variant = v.id; renderVariants(); } } }),
        el("div", { style: { flex: 1, minWidth: 0 } }, el("b", v.name), el("div.muted.small", v.note)),
        el("span.muted.small", formatBytes(v.bytes)),
        ok ? el("span.badge", "Ready") : el("button.btn.small", { type: "button", disabled: busy, on: { click: (e) => { e.preventDefault(); download(v); } } }, busy ? "Downloading…" : "Download"));
      list.append(row);
    }
  };
  async function download(v) {
    st.downloading.push(v.id);
    renderVariants();
    const t = toast("Downloading " + v.name + "…", { progress: 0, icon: "download" });
    try {
      await ai.download(v.id, (e) => e.kind === "download" && e.total && t.progress(e.written / e.total, `Downloading ${v.name}… ${formatBytes(e.written)} of ${formatBytes(e.total)}`));
      t.done(v.name + " is ready");
    } catch (e) {
      t.close();
      errorToast(e);
    }
    st = (await status(true)) || st;
    if (ready(v.id)) opts.variant = v.id;
    renderVariants();
  }
  renderVariants();
  const num = (key, min, max, step, label) => el("div.prop", el("label", label), el("div.ctl", spin({ value: opts[key], min, max, step, onChange: (v) => (opts[key] = v) }).node));
  const body = el("div", { style: { width: "520px" } },
    el("div.note", "Make a 3D model from ", el("b", name), ". Works best with one object on a plain background. Seed 0 picks a new seed each time."),
    list,
    num("steps", 4, 100, 1, "Steps"),
    num("guidance", 1, 15, 0.5, "Guidance"),
    el("div.prop", el("label", "Detail"), el("div.ctl", el("select.field", { on: { change: (e) => (opts.resolution = +e.target.value) } }, [128, 192, 256, 320, 384].map((r) => el("option", { value: r, selected: r === opts.resolution }, r + "³"))))),
    num("faces", 2000, 400000, 1000, "Max faces"),
    num("seed", 0, 2 ** 31, 1, "Seed"),
    stage, bar);

  let running = null;
  const result = await sheet({
    title: "Image to 3D",
    body,
    buttons: [{ label: "Cancel", value: null }, { label: "Generate", value: true, primary: true }],
    validate: async () => {
      if (running) return false;
      if (!ready(opts.variant)) { errorToast(new Error("Download an image-to-3D model first.")); return false; }
      save("ai:shape", opts);
      running = job("shape");
      bar.classList.add("on");
      stage.textContent = "Preparing the picture…";
      try {
        let picture = await image();
        if (typeof picture !== "string") picture = await ai.stage(picture, "png");
        const options = { steps: opts.steps, guidance: opts.guidance, resolution: opts.resolution, faces: opts.faces, seed: opts.seed ? opts.seed : null };
        const r = await ai.shape({ job: running, image: picture, variant: opts.variant, options }, (e) => {
          if (e.kind === "stage") {
            stage.textContent = e.name + (e.progress ? ` · ${e.progress}%` : "…");
            bar.firstChild.style.width = e.progress + "%";
          }
        });
        running = null;
        await (openIn || openInModel)(r.path);
        toast(`3D model made in ${r.report.seconds.toFixed(1)} s · ${r.report.triangles.toLocaleString()} triangles · ${r.report.device}`, { icon: "cube", duration: 5000 });
        return true;
      } catch (e) {
        running = null;
        stage.textContent = "";
        bar.classList.remove("on");
        errorToast(e);
        return false;
      }
    },
  });
  if (!result && running) ai.cancel(running);
}

// --- text to 3D ------------------------------------------------------------------------------------
const SHAPE_IDEAS = ["A wooden chair with four legs and a slatted back", "A desk lamp with a round base and a conical shade", "A cartoon cat sitting", "A coffee mug with a handle", "A small house with a pitched roof, door and windows", "A low-poly tree"];

// Describe an object in words: a local language model writes a modelling
// recipe and the engine builds it. "Refine" changes the last result.
export async function textTo3D({ openIn } = {}) {
  if (!ai.available) return desktopOnly();
  const st = await status();
  if (!st) return;
  const models = st.vision;
  let model = store("ai:text", "");
  if (!model || !models.some((m) => m.path === model)) model = (models.find((m) => !m.projector) || models[0] || {}).path || model;
  const last = store("ai:recipe", null);
  const select = el("select.field", { style: { flex: 1, minWidth: 0 } });
  const fill = () => {
    clear(select);
    for (const m of models) select.append(el("option", { value: m.path, selected: m.path === model }, m.id + " · " + formatBytes(m.bytes)));
    if (model && !models.some((m) => m.path === model)) select.append(el("option", { value: model, selected: true }, model.split(/[\\/]/).pop()));
    if (!select.options.length) select.append(el("option", { value: "" }, "No language model found"));
  };
  fill();
  select.addEventListener("change", () => { model = select.value; save("ai:text", model); });
  const browse = el("button.iconbtn", { type: "button", dataset: { tip: "Choose a model file (.gguf)" }, on: { click: async () => {
    const p = await choose({ mode: "open", filters: [{ name: "GGUF models", ext: ["gguf"] }], purpose: "ai-model" });
    if (p) { model = p; save("ai:text", p); fill(); }
  } } }, icon("open"));
  const input = el("textarea.field.ai-input", { rows: 3, style: { width: "100%", boxSizing: "border-box", margin: "8px 0" }, placeholder: "Describe the object: what it is, its parts, size, colours…" });
  input.addEventListener("keydown", (e) => e.stopPropagation());
  let refine = false;
  const refineRow = last ? el("label.row", { style: { gap: "8px", alignItems: "center" } }, toggle(false, (v) => { refine = v; input.placeholder = v ? "What to change: taller, add a handle, make it blue…" : "Describe the object: what it is, its parts, size, colours…"; }), "Change the last model (", el("b", last.title), ") instead of starting over") : null;
  const chips = el("div.ai-chips", SHAPE_IDEAS.map((t) => el("button.chip", { type: "button", on: { click: () => { input.value = t; input.focus(); } } }, t.split(" ").slice(0, 3).join(" ") + "…")));
  const out = el("pre.ai-output.ai-recipe");
  const stage = el("div.ai-info");
  const bar = el("div.ai-progress", el("i"));
  const body = el("div", { style: { width: "560px" } },
    el("div.note", "A language model on this computer designs the object as parts (boxes, cylinders, lathes, extrusions, sculpted blobs) and the engine builds it. Larger instruct models give better results."),
    el("div.row", select, browse), chips, input, refineRow, stage, bar, out);
  if (!models.length && !model) out.textContent = "No language model was found in " + st.workspace + "/.cascade/models. Download one in the Cascade app (for example a Qwen or Llama instruct GGUF), or choose a file with the folder button.";
  let running = null;
  const result = await sheet({
    title: "Text to 3D",
    body,
    buttons: [{ label: "Cancel", value: null }, { label: "Generate", value: true, primary: true }],
    validate: async () => {
      if (running) return false;
      const prompt = input.value.trim();
      if (!prompt) { input.focus(); return false; }
      if (!model) { errorToast(new Error("Choose a language model first.")); return false; }
      running = job("text3d");
      out.textContent = "";
      bar.classList.add("on", "indeterminate");
      try {
        const r = await ai.textShape({ job: running, model, prompt, previous: refine && last ? last.recipe : null }, (e) => {
          if (e.kind === "stage") stage.textContent = e.name + "…";
          else if (e.kind === "text") { out.textContent += e.text; out.scrollTop = out.scrollHeight; }
        });
        running = null;
        save("ai:recipe", { title: r.title, recipe: r.recipe });
        await (openIn || openInModel)(r.path);
        toast(`${r.title}: ${r.parts} parts · ${r.triangles.toLocaleString()} triangles · ${r.size.map((x) => x.toFixed(2)).join(" × ")} m`, { icon: "cube", duration: 5000 });
        return true;
      } catch (e) {
        running = null;
        stage.textContent = "";
        errorToast(e);
        return false;
      } finally {
        bar.classList.remove("on", "indeterminate");
      }
    },
  });
  if (!result && running) ai.cancel(running);
}

async function openInModel(path) {
  const ws = await window.Cascade.activate("model");
  if (!ws || !ws.api) throw new Error("The 3D workspace is not available.");
  await ws.api.importFile(path);
}

// --- models ----------------------------------------------------------------------------------------
export async function manageModels() {
  if (!ai.available) return desktopOnly();
  let st = await status();
  if (!st) return;
  const box = el("div", { style: { width: "560px" } });
  const render = () => {
    clear(box);
    box.append(el("div.note", "Models are kept in ", el("code", st.workspace), " and shared with the Cascade app."));
    box.append(el("h4.ai-h", "Vision-language (describe and ask about pictures, frames and clips)"));
    if (!st.vision.length) box.append(el("div.muted.small", "None found. Download a vision model with its mmproj file in the Cascade app, or put both .gguf files in .cascade/models."));
    for (const m of st.vision) box.append(el("div.ai-variant", el("div", { style: { flex: 1, minWidth: 0 } }, el("b", m.id), el("div.muted.small", m.projector ? "Projector: " + m.projector.split(/[\\/]/).pop() : "No mmproj projector next to it, so it reads text only")), el("span.muted.small", formatBytes(m.bytes)), el("span.badge" + (m.projector ? "" : ".off"), m.projector ? "Vision" : "Text")));
    box.append(el("h4.ai-h", "Image to 3D"));
    for (const v of st.variants) {
      const ok = st.installed.some((i) => i.id === v.id && i.ready);
      const busy = st.downloading.includes(v.id);
      box.append(el("div.ai-variant", el("div", { style: { flex: 1, minWidth: 0 } }, el("b", v.name), el("div.muted.small", v.note)), el("span.muted.small", formatBytes(v.bytes)),
        ok ? el("button.btn.small", { type: "button", on: { click: async () => { st = await ai.remove(v.id).catch(errorToast) || st; render(); } } }, "Remove")
          : el("button.btn.small", { type: "button", disabled: busy, on: { click: async () => {
            st.downloading.push(v.id);
            render();
            const t = toast("Downloading " + v.name + "…", { progress: 0, icon: "download" });
            try {
              await ai.download(v.id, (e) => e.kind === "download" && e.total && t.progress(e.written / e.total, `Downloading ${v.name}… ${formatBytes(e.written)} of ${formatBytes(e.total)}`));
              t.done(v.name + " is ready");
            } catch (e) { t.close(); errorToast(e); }
            st = (await status(true)) || st;
            render();
          } } }, busy ? "Downloading…" : "Download")));
    }
    box.append(el("h4.ai-h", "Voice"), el("div.muted.small", "Speech to text and text to speech use the engines chosen in the Cascade app's voice settings (the system voices by default)."));
  };
  render();
  await sheet({ title: "AI Models", body: box, buttons: [{ label: "Unload Vision Model", value: "unload", left: true }, { label: "Done", value: true, primary: true }] }).then((v) => v === "unload" && ai.unload().then(() => toast("Vision model unloaded", { icon: "check" })));
}

// --- voice -----------------------------------------------------------------------------------------
// 16-bit PCM mono WAV at 16 kHz (what speech recognisers expect).
export async function speechWav(channels, rate) {
  const len = channels[0].length;
  const target = 16000;
  const ctx = new OfflineAudioContext(1, Math.max(1, Math.ceil((len * target) / rate)), target);
  const buf = ctx.createBuffer(channels.length, len, rate);
  channels.forEach((c, i) => buf.copyToChannel(c, i));
  const src = ctx.createBufferSource();
  src.buffer = buf;
  src.connect(ctx.destination);
  src.start();
  const mono = (await ctx.startRendering()).getChannelData(0);
  const out = new DataView(new ArrayBuffer(44 + mono.length * 2));
  const str = (o, s) => [...s].forEach((ch, i) => out.setUint8(o + i, ch.charCodeAt(0)));
  str(0, "RIFF"); out.setUint32(4, 36 + mono.length * 2, true); str(8, "WAVE"); str(12, "fmt ");
  out.setUint32(16, 16, true); out.setUint16(20, 1, true); out.setUint16(22, 1, true); out.setUint32(24, target, true);
  out.setUint32(28, target * 2, true); out.setUint16(32, 2, true); out.setUint16(34, 16, true); str(36, "data"); out.setUint32(40, mono.length * 2, true);
  for (let i = 0; i < mono.length; i++) out.setInt16(44 + i * 2, Math.max(-1, Math.min(1, mono[i])) * 32767, true);
  return new Uint8Array(out.buffer);
}

// Transcribe planar audio and show the text; actions get the text.
export async function transcribe(channels, rate, actions = []) {
  if (!ai.available) return desktopOnly();
  if (!channels || !channels[0] || !channels[0].length) return toast("There is no audio to transcribe.", { error: true });
  const t = toast("Transcribing…", { progress: 0, icon: "sparkles" });
  let text;
  try {
    text = await ai.transcribe(await speechWav(channels, rate));
    t.close();
  } catch (e) {
    t.close();
    return errorToast(e);
  }
  if (!text) return toast("No speech was recognised.", { icon: "warning" });
  const area = el("textarea.field", { rows: 8, style: { width: "520px", resize: "vertical" }, value: text });
  const buttons = [{ label: "Copy", value: "copy", left: true }, ...actions.map((a, i) => ({ label: a.label, value: "a" + i })), { label: "Done", value: true, primary: true }];
  const v = await sheet({ title: "Transcript", body: area, buttons });
  if (v === "copy") navigator.clipboard.writeText(area.value).then(() => toast("Copied", { icon: "check" }));
  else if (typeof v === "string" && v[0] === "a") actions[+v.slice(1)].run(area.value);
}

// Text to speech; resolves to {channels, rate} or null.
export async function speechDialog(rate = 48000) {
  if (!ai.available) { desktopOnly(); return null; }
  let info = { voices: [], settings: {} };
  try { info = await ai.voices(); } catch (e) { errorToast(e); return null; }
  const prefs = Object.assign({ voice: info.settings.voice || "", rate: 0, text: "" }, store("ai:speech", {}));
  const area = el("textarea.field", { rows: 6, style: { width: "100%", resize: "vertical" }, placeholder: "Type what the voice should say…", value: prefs.text });
  const voice = el("select.field", { style: { flex: 1 } }, el("option", { value: "" }, "Default voice"), info.voices.map((v) => el("option", { value: v, selected: v === prefs.voice }, v)));
  const body = el("div", { style: { width: "480px" } }, area,
    el("div.prop", el("label", "Voice"), el("div.ctl", voice)),
    el("div.prop", el("label", "Speed"), el("div.ctl", spin({ value: prefs.rate, min: -10, max: 10, step: 1, onChange: (v) => (prefs.rate = v) }).node)));
  let result = null;
  const ok = await sheet({
    title: "Generate Speech",
    body,
    buttons: [{ label: "Cancel", value: null }, { label: "Generate", value: true, primary: true }],
    validate: async () => {
      const text = area.value.trim();
      if (!text) return false;
      Object.assign(prefs, { text, voice: voice.value });
      save("ai:speech", prefs);
      try {
        const data = await ai.speak(text, voice.value || null, prefs.rate);
        const ctx = new OfflineAudioContext(1, 1, rate);
        const buf = await ctx.decodeAudioData(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength));
        result = { channels: Array.from({ length: buf.numberOfChannels }, (_, i) => buf.getChannelData(i).slice()), rate: buf.sampleRate, text };
        return true;
      } catch (e) {
        errorToast(e);
        return false;
      }
    },
  });
  return ok ? result : null;
}

// --- commands and menus for every workspace -------------------------------------------------------
// Called once by the shell after window.Cascade exists.
export function installAI() {
  const S = window.Cascade;
  const cmd = (scope, id, label, run, extra = {}) => register({ id: scope + ".ai." + id, label, scope, category: "AI", icon: "sparkles", ...extra, run: async () => { try { await run(); } catch (e) { errorToast(e); } } });
  const ws = (id) => S.workspace(id);
  const need = (cond, msg) => { if (!cond) throw new Error(msg); };
  register({ id: "ai.models", label: "AI Models…", category: "AI", icon: "sparkles", run: manageModels });

  // Photo
  const photoDoc = () => { const a = ws("photo").api; need(a.doc, "Open an image first."); return a; };
  const photoPicture = async (selectionOnly) => {
    const a = photoDoc();
    const img = a.compositeImageData();
    const sel = a.selectionImageData();
    const box = sel ? maskBounds(sel) : null;
    need(!selectionOnly || box, "Make a selection first.");
    return { bytes: await pngFromImageData(img, box), label: box ? "Selection" : a.doc.name };
  };
  const photoSource = (selectionOnly) => async () => { const p = await photoPicture(selectionOnly); return { media: [await ai.stage(p.bytes)], label: p.label }; };
  const photoActions = [];
  cmd("photo", "describe", "Describe Image", () => { photoDoc(); askPanel({ title: "Describe Image", source: photoSource(false), prompt: PRESETS[0].prompt, auto: true, actions: photoActions }); });
  cmd("photo", "ask", "Ask About Image…", () => { photoDoc(); askPanel({ source: photoSource(false), actions: photoActions }); }, { key: "Mod+Alt+K" });
  cmd("photo", "askSelection", "Ask About Selection…", () => { photoDoc(); askPanel({ title: "Ask About Selection", source: photoSource(true), actions: photoActions }); });
  cmd("photo", "text3d", "Text to 3D Model…", () => textTo3D());
  cmd("photo", "to3d", "Image to 3D Model…", () => { const a = photoDoc(); imageTo3D({ name: a.doc.name, image: async () => (await photoPicture(false)).bytes }); });
  S.menu("photo", "AI", { cmd: "photo.ai.describe" });
  S.menu("photo", "AI", { cmd: "photo.ai.ask" });
  S.menu("photo", "AI", { cmd: "photo.ai.askSelection" });
  S.menu("photo", "AI", "-");
  S.menu("photo", "AI", { cmd: "photo.ai.to3d" });
  S.menu("photo", "AI", { cmd: "photo.ai.text3d" });
  S.menu("photo", "AI", "-");
  S.menu("photo", "AI", { cmd: "ai.models" });

  // Video
  const video = () => { const a = ws("video").api; need(a.seq, "Open or create a sequence first."); return a; };
  const frameSource = async () => { const a = video(); return { media: [await ai.stage(await a.frameImage())], label: "Frame " + a.time.toFixed(2) + " s" }; };
  const clipSource = async () => {
    const m = video().selectedMedia()[0];
    need(m, "Select a clip on the timeline first.");
    return { media: [m.path], label: m.name, frames: 8 };
  };
  const titleActions = [
    { label: "Add as Title", icon: "title", run: (t) => video().addTitle(t, false) },
    { label: "Add as Lower Third", run: (t) => video().addTitle(t, true) },
  ];
  cmd("video", "describeFrame", "Describe Frame", () => { video(); askPanel({ title: "Describe Frame", source: frameSource, prompt: PRESETS[0].prompt, auto: true, actions: titleActions }); });
  cmd("video", "askFrame", "Ask About Frame…", () => { video(); askPanel({ title: "Ask About Frame", source: frameSource, actions: titleActions }); }, { key: "Mod+Alt+K" });
  cmd("video", "describeClip", "Describe Selected Clip", () => {
    video();
    askPanel({ title: "Describe Clip", source: clipSource, auto: true, actions: titleActions, prompt: "These are frames from one video clip in order. Describe what happens in the clip.",
      presets: [{ label: "What happens", prompt: "These are frames from one video clip in order. Describe what happens in the clip." }, { label: "Title ideas", prompt: "Suggest 5 short titles for this video clip, one per line." }, { label: "Shot type", prompt: "Name the shot type, camera movement and lighting of this clip." }, { label: "Read text", prompt: "Transcribe all text visible in these frames." }] });
  });
  cmd("video", "transcribeClip", "Transcribe Clip Audio", async () => {
    const m = video().selectedMedia().find((x) => x.hasAudio !== false);
    need(m, "Select a clip with audio first.");
    const { fs } = await import("./bridge.js");
    const data = await fs.read(m.path);
    const buf = await new OfflineAudioContext(1, 1, 48000).decodeAudioData(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength));
    await transcribe(Array.from({ length: buf.numberOfChannels }, (_, i) => buf.getChannelData(i)), buf.sampleRate, titleActions);
  });
  cmd("video", "to3d", "Frame to 3D Model…", () => { const a = video(); imageTo3D({ name: "the frame at " + a.time.toFixed(2) + " s", image: () => a.frameImage() }); });
  for (const c of ["describeFrame", "askFrame", "describeClip", "transcribeClip", "-", "to3d", "-"]) S.menu("video", "AI", c === "-" ? "-" : { cmd: "video.ai." + c });
  S.menu("video", "AI", { cmd: "ai.models" });

  // Audio
  const audio = () => { const a = ws("audio").api; need(a.doc, "Open or record audio first."); return a; };
  cmd("audio", "transcribe", "Transcribe Selection", async () => {
    const a = audio();
    const sel = a.selection();
    const at = a.doc.sel ? a.doc.sel.a : 0;
    await transcribe(sel.channels, sel.rate, [{ label: "Add as Marker", run: (t) => a.marker(at, t.length > 60 ? t.slice(0, 57) + "…" : t) }]);
  });
  cmd("audio", "speak", "Generate Speech…", async () => {
    const a = ws("audio").api;
    const r = await speechDialog(a.doc ? a.doc.rate : 48000);
    if (r) a.insert(r.channels, r.rate, "Generate Speech", r.text.slice(0, 24) || "Speech");
  });
  S.menu("audio", "AI", { cmd: "audio.ai.transcribe" });
  S.menu("audio", "AI", { cmd: "audio.ai.speak" });
  S.menu("audio", "AI", "-");
  S.menu("audio", "AI", { cmd: "ai.models" });

  // 3D
  const viewSource = async () => ({ media: [await ai.stage(await ws("model").api.snapshot())], label: "Viewport" });
  cmd("model", "imageTo3D", "Image to 3D…", async () => {
    const path = await choose({ mode: "open", filters: [{ name: "Images", ext: ["png", "jpg", "jpeg", "webp", "bmp"] }], purpose: "ai-shape" });
    if (path) imageTo3D({ name: path.split(/[\\/]/).pop(), image: async () => path, openIn: (p) => ws("model").api.importFile(p) });
  });
  cmd("model", "photosTo3D", "Photos to 3D…", async () => {
    const picked = await choose({ mode: "open", multiple: true, filters: [{ name: "Photos", ext: ["jpg", "jpeg", "png", "webp", "tif", "tiff", "bmp"] }], purpose: "ai-photos3d" });
    const paths = Array.isArray(picked) ? picked : picked ? [picked] : [];
    if (paths.length < 3) { if (paths.length) toast("Pick at least 3 photos; 20 to 60 taken while walking around the object work best.", { icon: "info" }); return; }
    toast(`Reconstructing from ${paths.length} photos…`, { icon: "cube", duration: 4000 });
    try {
      const r = await ai.photos3d({ paths });
      await ws("model").api.importFile(r.glb);
      toast(`${r.posed} of ${r.images} photos placed · ${r.points.toLocaleString()} points · ${r.triangles.toLocaleString()} triangles (${r.route === "colmap" ? "COLMAP" : "built-in"})${r.notes.length ? " · " + r.notes[0] : ""}`, { icon: "cube", duration: 7000 });
    } catch (e) { errorToast(e); }
  });
  cmd("model", "describe", "Describe Viewport", () => askPanel({ title: "Describe Viewport", source: viewSource, prompt: "Describe this 3D model: what it is, its shape, proportions and style.", auto: true }));
  cmd("model", "ask", "Ask About Viewport…", () => askPanel({ title: "Ask About Viewport", source: viewSource,
    presets: [{ label: "What is it", prompt: "What object is this 3D model?" }, { label: "Topology", prompt: "Comment on this 3D model's shape and topology and suggest modelling improvements." }, { label: "Materials", prompt: "Suggest materials and colours for this 3D model." }] }), { key: "Mod+Alt+K" });
  cmd("model", "textTo3D", "Text to 3D…", () => textTo3D({ openIn: (p) => ws("model").api.importFile(p) }), { key: "Mod+Alt+T" });
  for (const c of ["textTo3D", "imageTo3D", "photosTo3D", "-", "describe", "ask", "-"]) S.menu("model", "AI", c === "-" ? "-" : { cmd: "model.ai." + c });
  S.menu("model", "AI", { cmd: "ai.models" });
}
