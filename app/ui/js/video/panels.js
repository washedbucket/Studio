// Video editor panels: Project bin, Effect Controls, Lumetri Color with
// scopes, Audio Mixer and the Effects browser.

import { el, clear, spin, toggle, segmented, propRow, section, colorButton, iconButton, contextMenu, showMenu, formatTime, clamp, prompt, debounce, toast, errorToast } from "../ui.js";
import { choose } from "../files.js";
import { fs } from "../bridge.js";
import { parseCube } from "./lut.js";
import { icon } from "../icons.js";
import { VIDEO_EFFECTS, AUDIO_EFFECTS, TRANSITIONS, DEFAULT_COLOR } from "./model.js";
import { thumb, level } from "./engine.js";
import { TEXT_ANIMS, SHAPES, PRESETS } from "./motion.js";

// --- Project bin ---------------------------------------------------------------------------
export function projectPanel(app) {
  const items = el("div.items");
  const search = el("input.field", { placeholder: "Search", style: { flex: 1 }, on: { input: () => render() } });
  const node = el("div.bin",
    el("div.toolbar", iconButton("download", "Import media…", () => app.command("video.import"), "Mod+I"), iconButton("title", "New title", () => app.command("video.newTitle")), el("span.sep"), search),
    items);
  let selected = null;
  const render = () => {
    clear(items);
    const seq = app.seq();
    const q = search.value.toLowerCase();
    for (const m of seq.media) {
      if (q && !m.name.toLowerCase().includes(q)) continue;
      const pic = el("div.pic");
      const t = m.kind === "video" || m.kind === "image" ? thumb(m, Math.min(1, (m.duration || 0) / 3), () => render()) : null;
      if (t && t.width) { const c = el("canvas", { width: t.width || 96, height: t.height || 54 }); c.getContext("2d").drawImage(t, 0, 0, c.width, c.height); pic.append(c); }
      else pic.append(icon(m.kind === "audio" ? "music" : (m.kind === "title" || m.kind === "shape") ? "title" : m.kind === "image" ? "image" : "film"));
      if (m.kind !== "image" && m.kind !== "title" && m.kind !== "shape") pic.append(el("span.dur", formatTime(m.duration || 0, app.seq().fps)));
      const card = el("div.clip-card" + (selected === m.id ? ".sel" : ""), { draggable: true, title: m.path || m.name }, pic, el("div.nm", m.name));
      card.addEventListener("click", () => { selected = m.id; render(); app.source(m); });
      card.addEventListener("dblclick", () => app.source(m, true));
      card.addEventListener("dragstart", (e) => { e.dataTransfer.setData("application/x-cascade-media", String(m.id)); e.dataTransfer.effectAllowed = "copy"; });
      contextMenu(card, () => [
        { label: "Open in Source Monitor", action: () => app.source(m, true) },
        { label: "Insert at Playhead", key: ",", action: () => app.insertMedia(m, false) },
        { label: "Overwrite at Playhead", key: ".", action: () => app.insertMedia(m, true) },
        "-",
        { label: "Rename…", action: async () => { const n = await prompt("Rename", m.name); if (n) { m.name = n; render(); } } },
        (m.kind === "title" || m.kind === "shape") ? { label: m.kind === "shape" ? "Edit Shape…" : "Edit Title…", action: () => app.editTitleMedia(m) } : null,
        { label: "Remove from Project", icon: "trash", disabled: seq.allClips().some((c) => c.mediaId === m.id), action: () => { seq.media = seq.media.filter((x) => x !== m); render(); } },
        m.path ? { label: "Copy Path", action: () => navigator.clipboard && navigator.clipboard.writeText(m.path) } : null,
      ].filter(Boolean));
      items.append(card);
    }
    if (!seq.media.length) items.append(el("div.empty", { style: { gridColumn: "1 / -1" } }, "Import media (", el("kbd", "⌘I"), ") or drop files here."));
  };
  return { node, render };
}

// --- keyframe-capable property row --------------------------------------------------------
function keyRow(app, c, prop, label, value, opts, onSet) {
  const seq = app.seq();
  const keyed = !!(c.keys && c.keys[prop] && c.keys[prop].length);
  const cur = keyed ? seq.value(c, prop, value, app.time) : value;
  const s = spin({ value: Math.round(cur * 100) / 100, ...opts, onChange: (v) => {
    if (keyed) seq.setKey(c, prop, app.time, v);
    else onSet(v);
    app.changed(true);
  }, onCommit: () => { seq.history("Change " + label); app.changed(); } });
  const watch = el("button.iconbtn" + (keyed ? ".active" : ""), { type: "button", dataset: { tip: keyed ? "Turn off animation" : "Toggle animation (adds a keyframe at the playhead)" }, on: { click: () => {
    c.keys = c.keys || {};
    if (keyed) delete c.keys[prop];
    else { c.keys[prop] = []; seq.setKey(c, prop, app.time, cur); }
    seq.history("Animate " + label);
    app.changed();
  } } }, icon("history"));
  const addKey = keyed ? el("button.iconbtn", { type: "button", dataset: { tip: "Add/update keyframe" }, on: { click: () => { seq.setKey(c, prop, app.time, s.get()); seq.history("Keyframe"); app.changed(); } } }, "◆") : null;
  const nav = keyed ? [
    el("button.iconbtn", { type: "button", dataset: { tip: "Previous keyframe" }, on: { click: () => { const k = c.keys[prop].map((p) => c.start + p[0]).filter((t) => t < app.time - 1e-4).pop(); if (k != null) app.seek(k); } } }, "◂"),
    el("button.iconbtn", { type: "button", dataset: { tip: "Next keyframe" }, on: { click: () => { const k = c.keys[prop].map((p) => c.start + p[0]).find((t) => t > app.time + 1e-4); if (k != null) app.seek(k); } } }, "▸"),
  ] : [];
  return el("div.prop", el("label", label), el("div.ctl", s.node, ...nav, addKey, watch));
}

function paramsUI(params, values, onChange) {
  const box = el("div");
  for (const p of params) {
    let ctl;
    if (p.type === "color") ctl = colorButton(values[p.key], (v) => { values[p.key] = v; onChange(true); });
    else if (p.type === "check") ctl = toggle(values[p.key], (v) => { values[p.key] = v; onChange(true); });
    else ctl = spin({ value: values[p.key], min: p.min, max: p.max, step: p.step || 1, unit: p.unit || "", onChange: (v) => { values[p.key] = v; onChange(false); }, onCommit: () => onChange(true) }).node;
    box.append(propRow(p.label, ctl));
  }
  return box;
}

// --- Effect Controls -----------------------------------------------------------------------
export function effectControls(app) {
  const node = el("div.effect-stack");
  const render = () => {
    clear(node);
    const seq = app.seq();
    const clips = app.selectedClips();
    const c = clips[0];
    if (!c) return node.append(el("div.empty", "Select a clip to edit its motion, opacity, effects and audio."));
    const track = seq.trackOf(c);
    const commit = (live) => { if (!live) { seq.history("Effect"); app.changed(); } else app.changed(true); };
    node.append(el("div.prop-title", icon(track.kind === "audio" ? "music" : c.title ? "title" : "film"), c.name, el("span.muted", { style: { marginLeft: "auto", fontWeight: 400 } }, formatTime(c.dur, seq.fps))));
    if (track.kind === "video") {
      const tf = c.transform;
      node.append(section("Motion", true,
        keyRow(app, c, "x", "Position X", tf.x, { min: -10000, max: 10000, unit: " px" }, (v) => (tf.x = v)),
        keyRow(app, c, "y", "Position Y", tf.y, { min: -10000, max: 10000, unit: " px" }, (v) => (tf.y = v)),
        keyRow(app, c, "scale", "Scale", tf.scale, { min: 0, max: 1000, unit: "%" }, (v) => (tf.scale = v)),
        keyRow(app, c, "rotation", "Rotation", tf.rotation, { min: -3600, max: 3600, unit: "°" }, (v) => (tf.rotation = v)),
        keyRow(app, c, "anchorX", "Anchor X", tf.anchorX || 0, { min: -10000, max: 10000, unit: " px" }, (v) => (tf.anchorX = v)),
        keyRow(app, c, "anchorY", "Anchor Y", tf.anchorY || 0, { min: -10000, max: 10000, unit: " px" }, (v) => (tf.anchorY = v)),
        el("div.row", el("button.btn.small", { type: "button", on: { click: () => { Object.assign(tf, { x: 0, y: 0, scale: 100, rotation: 0, anchorX: 0, anchorY: 0 }); for (const k of ["x", "y", "scale", "rotation", "anchorX", "anchorY"]) if (c.keys) delete c.keys[k]; seq.history("Reset Motion"); app.changed(); } } }, "Reset"),
          el("button.btn.small", { type: "button", on: { click: (e) => showMenu(Object.entries(PRESETS).map(([k, p]) => ({ label: p.label, action: () => app.applyPreset(k) })), e.clientX, e.clientY) } }, icon("sparkles"), "Animate…"),
          el("button.btn.small", { type: "button", on: { click: () => app.showPanel("graph") } }, "Graph Editor"),
          el("button.btn.small", { type: "button", on: { click: () => app.command("video.fillFrame") } }, "Scale to Fill"))));
      node.append(section("Opacity", true,
        keyRow(app, c, "opacity", "Opacity", tf.opacity, { min: 0, max: 100, unit: "%" }, (v) => (tf.opacity = v)),
        propRow("Blend Mode", el("select.field", { on: { change: (e) => { tf.blend = e.target.value; commit(); } } }, [["normal", "Normal"], ["add", "Add"], ["multiply", "Multiply"], ["screen", "Screen"]].map(([v, l]) => el("option", { value: v, selected: tf.blend === v }, l))))));
      if (c.title) {
        const t = c.title;
        const set = (k, v, live) => { t[k] = v; commit(live); };
        node.append(section("Text", true,
          propRow("Text", el("textarea.field", { rows: 3, value: t.text, style: { width: "100%" }, on: { input: (e) => set("text", e.target.value, true), change: () => commit(), keydown: (e) => e.stopPropagation() } })),
          propRow("Font", el("select.field", { on: { change: (e) => set("font", e.target.value) } }, ["Helvetica Neue, Arial, sans-serif", "Georgia, serif", "Futura, Trebuchet MS, sans-serif", "Impact, sans-serif", "Menlo, monospace", "Avenir Next, sans-serif"].map((f) => el("option", { value: f, selected: t.font === f }, f.split(",")[0])))),
          propRow("Size", spin({ value: t.size, min: 6, max: 600, unit: " px", onChange: (v) => set("size", v, true), onCommit: () => commit() }).node),
          propRow("Colour", colorButton(t.color, (v) => set("color", v))),
          propRow("Bold", toggle(t.bold, (v) => set("bold", v))),
          propRow("Italic", toggle(t.italic, (v) => set("italic", v))),
          propRow("Align", segmented([{ value: "left", label: "Left" }, { value: "center", label: "Center" }, { value: "right", label: "Right" }], t.align, (v) => set("align", v))),
          propRow("X", spin({ value: t.x, min: 0, max: 100, unit: "%", onChange: (v) => set("x", v, true), onCommit: () => commit() }).node),
          propRow("Y", spin({ value: t.y, min: 0, max: 100, unit: "%", onChange: (v) => set("y", v, true), onCommit: () => commit() }).node),
          propRow("Background", el("div", { style: { display: "flex", gap: "6px" } }, toggle(!!t.background, (v) => set("background", v ? "rgba(0,0,0,0.55)" : null)), t.background ? colorButton(t.background.startsWith("#") ? t.background : "#000000", (v) => set("background", v)) : null)),
          propRow("Shadow", toggle(!!t.shadow, (v) => set("shadow", v))),
          propRow("Stroke", el("div", { style: { display: "flex", gap: "6px" } }, toggle(!!t.stroke, (v) => set("stroke", v ? "#000000" : null)), t.stroke ? colorButton(t.stroke, (v) => set("stroke", v)) : null))));
        // Text animators, per character, word or line.
        const an = (t.anim = t.anim || { in: "none", out: "none", dur: 1 });
        const sel = (key) => el("select.field", { on: { change: (e) => { an[key] = e.target.value; commit(); } } }, Object.entries(TEXT_ANIMS).map(([k, l]) => el("option", { value: k, selected: (an[key] || "none") === k }, l)));
        node.append(section("Text Animation", true,
          propRow("Animate In", sel("in")),
          propRow("Animate Out", sel("out")),
          propRow("Duration", spin({ value: an.dur || 1, min: 0.1, max: 10, step: 0.05, unit: " s", onChange: (v) => { an.dur = v; commit(true); }, onCommit: () => commit() }).node)));
      }
      if (c.shape) {
        const sh = c.shape;
        const set = (k, v, live) => { sh[k] = v; commit(live); };
        const num = (k, label, min, max, unit = "", step = 1) => propRow(label, spin({ value: sh[k], min, max, step, unit, onChange: (v) => set(k, v, true), onCommit: () => commit() }).node);
        node.append(section("Shape", true,
          propRow("Shape", el("select.field", { on: { change: (e) => { set("kind", e.target.value); render(); } } }, Object.entries(SHAPES).map(([k, l]) => el("option", { value: k, selected: sh.kind === k }, l)))),
          num("width", "Width", 1, 10000, " px"), sh.kind !== "line" ? num("height", "Height", 1, 10000, " px") : null,
          sh.kind === "rect" ? num("radius", "Roundness", 0, 2000, " px") : null,
          sh.kind === "polygon" || sh.kind === "star" ? num("points", "Points", 3, 64) : null,
          sh.kind === "star" ? num("inner", "Inner Radius", 1, 100, "%") : null,
          num("x", "Centre X", -100, 200, "%", 0.1), num("y", "Centre Y", -100, 200, "%", 0.1),
          propRow("Fill", el("div", { style: { display: "flex", gap: "6px" } }, toggle(!!sh.fill, (v) => { set("fill", v ? "#4f8bff" : null); render(); }), sh.fill ? colorButton(sh.fill, (v) => set("fill", v)) : null)),
          propRow("Stroke", el("div", { style: { display: "flex", gap: "6px" } }, toggle(!!sh.stroke, (v) => { set("stroke", v ? "#ffffff" : null); render(); }), sh.stroke ? colorButton(sh.stroke, (v) => set("stroke", v)) : null)),
          sh.stroke ? num("strokeWidth", "Stroke Width", 0, 500, " px", 0.5) : null));
        node.append(section("Trim Paths", true,
          keyRow(app, c, "trimStart", "Start", sh.trimStart ?? 0, { min: 0, max: 100, unit: "%" }, (v) => (sh.trimStart = v)),
          keyRow(app, c, "trimEnd", "End", sh.trimEnd ?? 100, { min: 0, max: 100, unit: "%" }, (v) => (sh.trimEnd = v))));
      }
      node.append(section("Time Remapping", false,
        propRow("Speed", spin({ value: Math.round((c.speed || 1) * 100), min: 5, max: 2000, unit: "%", onCommit: (v) => app.setSpeed(clips, v / 100) }).node),
        propRow("Reverse", toggle(!!c.reverse, (v) => { for (const o of clips) o.reverse = v; commit(); }))));
      // Effects.
      for (const fx of c.effects) {
        const def = VIDEO_EFFECTS[fx.type];
        if (!def) continue;
        const box = el("div.fx" + (fx.on === false ? ".off" : ""),
          el("header", toggle(fx.on !== false, (v) => { fx.on = v; commit(); }), el("span.grow", def.label),
            iconButton("trash", "Remove effect", () => { c.effects = c.effects.filter((x) => x !== fx); commit(); render(); })),
          paramsUI(def.params, fx.params, commit));
        node.append(box);
      }
      node.append(el("div.row", el("button.btn.small", { type: "button", on: { click: (e) => showMenu(Object.entries(VIDEO_EFFECTS).map(([k, d]) => ({ label: d.label, action: () => app.applyEffect(k) })), e.clientX, e.clientY) } }, icon("plus"), "Add Effect"),
        el("button.btn.small", { type: "button", on: { click: () => app.showPanel("color") } }, icon("palette"), "Lumetri Color")));
    } else {
      const a = c.audio;
      node.append(section("Volume", true,
        propRow("Clip Gain", spin({ value: a.gain || 0, min: -60, max: 24, step: 0.1, unit: " dB", onChange: (v) => { a.gain = v; commit(true); }, onCommit: () => commit() }).node),
        keyRow(app, c, "volume", "Level", 0, { min: -60, max: 15, step: 0.1, unit: " dB" }, (v) => (a.gain = v)),
        propRow("Pan", spin({ value: (a.pan || 0) * 100, min: -100, max: 100, unit: "", label: "L/R", onChange: (v) => { a.pan = v / 100; commit(true); }, onCommit: () => commit() }).node),
        propRow("Fade In", spin({ value: a.fadeIn || 0, min: 0, max: c.dur / 2, step: 0.01, unit: " s", onChange: (v) => { a.fadeIn = v; commit(true); }, onCommit: () => commit() }).node),
        propRow("Fade Out", spin({ value: a.fadeOut || 0, min: 0, max: c.dur / 2, step: 0.01, unit: " s", onChange: (v) => { a.fadeOut = v; commit(true); }, onCommit: () => commit() }).node)));
      node.append(section("Clip Audio Tools", true, el("div.row", { style: { flexWrap: "wrap", gap: "4px" } },
        el("button.btn.small", { type: "button", on: { click: () => app.command("video.normalizeClip") } }, icon("normalize"), "Normalize"),
        el("button.btn.small", { type: "button", on: { click: () => app.command("video.editInAudio") } }, icon("wave"), "Edit in Audio workspace"))));
    }
  };
  return { node, render };
}

// --- Lumetri Color -------------------------------------------------------------------------
function wheel(label, value, onChange) {
  const size = 92;
  const c = el("canvas", { width: size * 2, height: size * 2 });
  const g = c.getContext("2d");
  const draw = () => {
    g.clearRect(0, 0, size * 2, size * 2);
    const R = size - 4;
    for (let a = 0; a < 360; a += 2) {
      g.beginPath();
      g.moveTo(size, size);
      g.arc(size, size, R, ((a - 1) * Math.PI) / 180, ((a + 2) * Math.PI) / 180);
      g.closePath();
      g.fillStyle = `hsl(${a},70%,50%)`;
      g.fill();
    }
    const rg = g.createRadialGradient(size, size, 0, size, size, R);
    rg.addColorStop(0, "rgba(128,128,128,1)");
    rg.addColorStop(1, "rgba(128,128,128,0)");
    g.fillStyle = rg;
    g.beginPath(); g.arc(size, size, R, 0, Math.PI * 2); g.fill();
    // Puck from the rgb offset (projected on the colour plane).
    const [r, gg, b] = value;
    const px = (r - (gg + b) / 2) * 1.0, py = ((gg - b) * Math.sqrt(3)) / 2;
    g.strokeStyle = "#fff";
    g.lineWidth = 3;
    g.beginPath(); g.arc(size + px * R * 2.5, size - py * R * 2.5, 9, 0, Math.PI * 2); g.stroke();
  };
  const set = (e, commit) => {
    const rect = c.getBoundingClientRect();
    let dx = ((e.clientX - rect.left) / rect.width) * 2 - 1, dy = -(((e.clientY - rect.top) / rect.height) * 2 - 1);
    const d = Math.hypot(dx, dy);
    if (d > 1) { dx /= d; dy /= d; }
    // full radius = ±0.4 offset
    const k = 0.4;
    const ang = Math.atan2(dy, dx), mag = Math.min(1, Math.hypot(dx, dy)) * k;
    // Hue angle -> rgb offsets (sum zero keeps luminance roughly steady).
    const off = [Math.cos(ang), Math.cos(ang - (2 * Math.PI) / 3), Math.cos(ang + (2 * Math.PI) / 3)].map((v) => (v * mag) / 1.5);
    const master = (value[0] + value[1] + value[2]) / 3;
    value[0] = off[0] + master; value[1] = off[1] + master; value[2] = off[2] + master;
    draw();
    onChange(commit);
  };
  c.addEventListener("pointerdown", (e) => { c.setPointerCapture(e.pointerId); set(e); c.onpointermove = (ev) => set(ev); c.onpointerup = (ev) => { c.onpointermove = null; set(ev, true); }; });
  c.addEventListener("dblclick", () => { value[0] = value[1] = value[2] = 0; draw(); onChange(true); });
  const master = spin({ value: 0, min: -100, max: 100, label: "", onChange: (v) => { const m = (value[0] + value[1] + value[2]) / 3; for (let i = 0; i < 3; i++) value[i] += v / 200 - m; draw(); onChange(false); }, onCommit: () => onChange(true) });
  master.set(Math.round(((value[0] + value[1] + value[2]) / 3) * 200));
  draw();
  return el("div.wheel", c, el("div", { style: { width: "92px" } }, master.node), label);
}

export function colorPanel(app) {
  const node = el("div");
  const scopes = el("div.scopes", el("canvas.waveform", { width: 256, height: 128 }), el("canvas.vector", { width: 128, height: 128 }));
  const render = () => {
    clear(node);
    const c = app.selectedClips().find((x) => app.seq().trackOf(x).kind === "video");
    node.append(scopes);
    if (!c) return node.append(el("div.empty", "Select a video clip to grade it."));
    const col = c.color;
    const commit = (final) => { if (final) app.seq().history("Color"); app.changed(!final); };
    const s = (key, label, min, max, step = 1, unit = "") => propRow(label, spin({ value: col[key], min, max, step, unit, onChange: (v) => { col[key] = v; commit(false); }, onCommit: () => commit(true) }).node);
    node.append(section("Basic Correction", true,
      s("temperature", "Temperature", -100, 100), s("tint", "Tint", -100, 100),
      s("exposure", "Exposure", -5, 5, 0.01), s("contrast", "Contrast", -100, 100),
      s("highlights", "Highlights", -100, 100), s("shadows", "Shadows", -100, 100),
      s("saturation", "Saturation", 0, 200, 1, "%"), s("vibrance", "Vibrance", -100, 100),
      el("div.row", el("button.btn.small", { type: "button", on: { click: () => { Object.assign(col, structuredClone(DEFAULT_COLOR)); commit(true); render(); } } }, "Reset"),
        el("button.btn.small", { type: "button", on: { click: () => app.command("video.autoColor") } }, "Auto"),
        el("button.btn.small", { type: "button", on: { click: () => { app.colorClipboard = structuredClone(col); toast("Grade copied"); } } }, "Copy Grade"),
        el("button.btn.small", { type: "button", on: { click: () => { if (app.colorClipboard) { for (const o of app.selectedClips()) o.color = structuredClone(app.colorClipboard); commit(true); render(); } } } }, "Paste Grade"))));
    const loadLut = async () => {
      const path = await choose({ mode: "open", filters: [{ name: "Cube LUT", ext: ["cube"] }], purpose: "video-lut" });
      if (!path) return;
      try {
        col.lut = parseCube(new TextDecoder().decode(await fs.read(path)), path.split(/[\\/]/).pop());
        commit(true);
        render();
      } catch (e) { errorToast(e); }
    };
    node.append(section("LUT", true, el("div.row",
      el("button.btn.small", { type: "button", on: { click: loadLut } }, col.lut && col.lut.data ? col.lut.name : "Load .cube…"),
      col.lut && col.lut.data ? el("button.btn.small", { type: "button", on: { click: () => { col.lut = "none"; commit(true); render(); } } }, "Remove") : null)));
    node.append(section("Color Wheels (Lift / Gamma / Gain)", true, el("div.wheels",
      wheel("Shadows (Lift)", col.lift, commit), wheel("Midtones (Gamma)", col.gamma, commit), wheel("Highlights (Gain)", col.gain, commit))));
    node.append(section("Vignette", false, s("vignette", "Amount", -100, 100)));
  };
  // Waveform + vectorscope from the program frame.
  const updateScopes = (source) => {
    if (!source || !node.isConnected || !scopes.isConnected) return;
    const w = 160, h = 90;
    const tmp = updateScopes.tmp || (updateScopes.tmp = document.createElement("canvas"));
    tmp.width = w; tmp.height = h;
    const tg = tmp.getContext("2d", { willReadFrequently: true });
    try { tg.drawImage(source, 0, 0, w, h); } catch { return; }
    const d = tg.getImageData(0, 0, w, h).data;
    const wf = scopes.children[0].getContext("2d"), vs = scopes.children[1].getContext("2d");
    wf.fillStyle = "#000"; wf.fillRect(0, 0, 256, 128);
    vs.fillStyle = "#000"; vs.fillRect(0, 0, 128, 128);
    wf.globalCompositeOperation = "lighter";
    vs.globalCompositeOperation = "lighter";
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      const r = d[i], g = d[i + 1], b = d[i + 2];
      const X = (x / w) * 256;
      wf.fillStyle = "rgba(255,60,60,0.08)"; wf.fillRect(X, 127 - r / 2, 1.6, 1);
      wf.fillStyle = "rgba(60,255,90,0.08)"; wf.fillRect(X, 127 - g / 2, 1.6, 1);
      wf.fillStyle = "rgba(70,120,255,0.08)"; wf.fillRect(X, 127 - b / 2, 1.6, 1);
      const cb = -0.1146 * r - 0.3854 * g + 0.5 * b, cr = 0.5 * r - 0.4542 * g - 0.0458 * b;
      vs.fillStyle = `rgba(${r},${g},${b},0.35)`;
      vs.fillRect(64 + cb / 2.2, 64 - cr / 2.2, 1.2, 1.2);
    }
    wf.globalCompositeOperation = vs.globalCompositeOperation = "source-over";
    vs.strokeStyle = "rgba(255,255,255,0.25)";
    vs.beginPath(); vs.arc(64, 64, 58, 0, Math.PI * 2); vs.moveTo(64, 0); vs.lineTo(64, 128); vs.moveTo(0, 64); vs.lineTo(128, 64); vs.stroke();
    wf.strokeStyle = "rgba(255,255,255,0.18)";
    for (const v of [0, 64, 128, 192, 255]) { wf.beginPath(); wf.moveTo(0, 127 - v / 2 + 0.5); wf.lineTo(256, 127 - v / 2 + 0.5); wf.stroke(); }
  };
  return { node, render, updateScopes: debounce(updateScopes, 120) };
}

// --- Audio Mixer -----------------------------------------------------------------------------
export function mixerPanel(app) {
  const node = el("div.mixer");
  const meters = new Map();
  const render = () => {
    clear(node);
    meters.clear();
    const seq = app.seq();
    const strip = (name, obj, isMaster) => {
      const meter = el("div.meter", el("i", { style: { "--off": "100%" } }), el("i", { style: { "--off": "100%" } }));
      const dbLabel = el("span.db", (obj.volume || 0).toFixed(1) + " dB");
      const fader = el("input.fader", { type: "range", min: -60, max: 12, step: 0.1, value: obj.volume || 0, on: {
        input: (e) => { obj.volume = +e.target.value; dbLabel.textContent = obj.volume.toFixed(1) + " dB"; app.liveAudio(); },
        change: () => seq.history("Volume"),
        dblclick: (e) => { obj.volume = 0; e.target.value = 0; dbLabel.textContent = "0.0 dB"; seq.history("Volume"); app.liveAudio(); },
      } });
      const s = el("div.strip",
        el("div.nm", name),
        isMaster ? null : el("div", { style: { width: "64px" } }, spin({ value: Math.round((obj.pan || 0) * 100), min: -100, max: 100, label: "Pan", onChange: (v) => { obj.pan = v / 100; app.liveAudio(); }, onCommit: () => seq.history("Pan") }).node),
        el("div.btns",
          isMaster ? null : el("button.btn.small" + (obj.mute ? ".primary" : ""), { type: "button", on: { click: () => { obj.mute = !obj.mute; seq.history("Mute"); render(); app.liveAudio(); app.changed(); } } }, "M"),
          isMaster ? null : el("button.btn.small" + (obj.solo ? ".primary" : ""), { type: "button", on: { click: () => { obj.solo = !obj.solo; seq.history("Solo"); render(); app.liveAudio(); app.changed(); } } }, "S"),
          el("button.btn.small" + (obj.effects.length ? ".primary" : ""), { type: "button", dataset: { tip: "Track effects" }, on: { click: (e) => trackEffects(app, obj, name, e.currentTarget, render) } }, "fx")),
        el("div.faderbox", fader, meter), dbLabel);
      meters.set(isMaster ? "master" : obj.id, meter);
      return s;
    };
    for (const t of seq.audioTracks()) node.append(strip(t.name, t));
    node.append(el("div", { style: { width: "1px", background: "var(--border)", margin: "0 4px" } }), strip("Master", seq.master, true));
  };
  const show = (levels) => {
    for (const [k, m] of meters) {
      const v = levels.get(k);
      const off = v == null || !isFinite(v) ? 100 : clamp(((-v) / 60) * 100, 0, 100);
      for (const i of m.children) i.style.setProperty("--off", off + "%");
    }
  };
  return { node, render, show };
}

function trackEffects(app, track, name, anchor, rerender) {
  const seq = app.seq();
  const render = () => {
    clear(box);
    box.append(el("div.prop-title", icon("fx"), name + " effects"));
    for (const fx of track.effects) {
      const def = AUDIO_EFFECTS[fx.type];
      box.append(el("div.fx" + (fx.on === false ? ".off" : ""), el("header", toggle(fx.on !== false, (v) => { fx.on = v; seq.history("Effect"); app.liveAudio(); }), el("span.grow", def.label), iconButton("trash", "Remove", () => { track.effects = track.effects.filter((x) => x !== fx); seq.history("Remove Effect"); render(); app.liveAudio(); rerender(); })),
        paramsUI(def.params, fx.params, (final) => { if (final) seq.history("Effect"); app.liveAudio(); })));
    }
    box.append(el("div.row", el("button.btn.small", { type: "button", on: { click: (e) => showMenu(Object.entries(AUDIO_EFFECTS).map(([k, d]) => ({ label: d.label, action: () => { track.effects.push({ type: k, on: true, params: Object.fromEntries(d.params.map((p) => [p.key, p.value])) }); seq.history("Add Effect"); render(); app.liveAudio(); rerender(); } })), e.clientX, e.clientY) } }, icon("plus"), "Add Effect")));
  };
  const box = el("div.effect-stack", { style: { width: "300px", maxHeight: "60vh", overflow: "auto" } });
  render();
  import("../ui.js").then(({ popover }) => popover(anchor, box));
}

// --- Effects browser ---------------------------------------------------------------------------
export function effectsPanel(app) {
  const list = el("div.list");
  const search = el("input.field", { placeholder: "Search effects", style: { width: "100%" }, on: { input: () => render() } });
  const groups = [
    ["Video Effects", Object.entries(VIDEO_EFFECTS).map(([k, d]) => ({ label: d.label, kind: "vfx", key: k }))],
    ["Video Transitions", Object.entries(TRANSITIONS).filter(([k]) => k !== "crossfade").map(([k, l]) => ({ label: l, kind: "vtr", key: k }))],
    ["Audio Effects", Object.entries(AUDIO_EFFECTS).map(([k, d]) => ({ label: d.label, kind: "afx", key: k }))],
    ["Audio Transitions", [{ label: "Constant Power", kind: "atr", key: "crossfade" }]],
    ["Titles", [{ label: "Basic Title", kind: "title", key: "title" }, { label: "Lower Third", kind: "title", key: "lower" }]],
    ["Shapes", Object.entries(SHAPES).map(([k, l]) => ({ label: l, kind: "shape", key: k }))],
    ["Animation Presets", Object.entries(PRESETS).map(([k, p]) => ({ label: p.label, kind: "preset", key: k }))],
    ["Text Animations", Object.entries(TEXT_ANIMS).filter(([k]) => k !== "none").map(([k, l]) => ({ label: l, kind: "textanim", key: k }))],
  ];
  const apply = (it) => {
    if (it.kind === "vfx") app.applyEffect(it.key);
    else if (it.kind === "vtr" || it.kind === "atr") { const c = app.selectedClips()[0]; c ? app.transition(c, it.key) : toast("Select the clip that the transition leads into.", { icon: "info" }); }
    else if (it.kind === "afx") app.addTrackEffect(it.key);
    else if (it.kind === "shape") app.newShape(it.key);
    else if (it.kind === "preset") app.applyPreset(it.key);
    else if (it.kind === "textanim") app.textAnimation(it.key);
    else app.command(it.key === "lower" ? "video.lowerThird" : "video.newTitle");
  };
  const render = () => {
    clear(list);
    const q = search.value.toLowerCase();
    for (const [g, items] of groups) {
      const shown = items.filter((i) => !q || i.label.toLowerCase().includes(q));
      if (!shown.length) continue;
      list.append(el("div.mhead", { style: { padding: "8px 8px 2px", color: "var(--text-3)", fontSize: "11px", fontWeight: 600 } }, g));
      for (const it of shown) {
        const row = el("div.item", { draggable: true, title: "Double-click to apply to the selection" }, icon({ vfx: "fx", vtr: "transition", afx: "wave", atr: "transition", title: "title", shape: "shape", preset: "sparkles", textanim: "text" }[it.kind]), el("span.name", it.label));
        row.addEventListener("dblclick", () => apply(it));
        row.addEventListener("dragstart", (e) => e.dataTransfer.setData("application/x-cascade-effect", JSON.stringify(it)));
        contextMenu(row, () => [{ label: "Apply to Selection", action: () => apply(it) }]);
        list.append(row);
      }
    }
  };
  render();
  return { node: el("div", el("div", { style: { padding: "6px 8px" } }, search), list), render };
}

export { level };
