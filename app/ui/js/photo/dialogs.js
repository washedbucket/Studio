// Photo editor dialogs: adjustments and filters with live preview, new
// document, image/canvas size, export and layer style.

import { renderVector, transformVector } from "./vector.js";
import { el, clear, spin, sheet, toggle, colorButton, segmented, propRow, debounce, hexToRgb, form, store, save } from "../ui.js";
import * as im from "./imaging.js";
import { canvas, ctx, pixels, fromImageData, ADJUSTMENTS, histogram, curveLut } from "./imaging.js";
import { newLayer } from "./doc.js";

// --- parameter widgets ---------------------------------------------------------------
function curvesEditor(value, onChange) {
  let channel = "rgb";
  const size = 256;
  const cv = el("canvas", { width: size, height: size, style: { width: "256px", height: "256px", background: "var(--field)", borderRadius: "6px", border: "1px solid var(--border)", cursor: "crosshair" } });
  const g = cv.getContext("2d");
  let drag = -1;
  const pts = () => value[channel];
  const draw = () => {
    g.clearRect(0, 0, size, size);
    g.strokeStyle = "rgba(127,127,127,0.3)";
    for (let i = 1; i < 4; i++) { g.beginPath(); g.moveTo((i * size) / 4, 0); g.lineTo((i * size) / 4, size); g.moveTo(0, (i * size) / 4); g.lineTo(size, (i * size) / 4); g.stroke(); }
    g.beginPath(); g.moveTo(0, size); g.lineTo(size, 0); g.stroke();
    const lut = curveLut(pts());
    g.strokeStyle = { rgb: "#ddd", r: "#ff5a5a", g: "#4cd964", b: "#4c8dff" }[channel];
    g.lineWidth = 2;
    g.beginPath();
    for (let x = 0; x < 256; x++) { const y = size - (lut[x] / 255) * size; x ? g.lineTo(x, y) : g.moveTo(x, y); }
    g.stroke();
    g.fillStyle = "#fff";
    for (const [x, y] of pts()) { g.beginPath(); g.arc(x, size - y, 4, 0, Math.PI * 2); g.fill(); }
  };
  const at = (e) => { const r = cv.getBoundingClientRect(); return [Math.round(Math.min(255, Math.max(0, ((e.clientX - r.left) / r.width) * 255))), Math.round(Math.min(255, Math.max(0, 255 - ((e.clientY - r.top) / r.height) * 255)))]; };
  cv.addEventListener("pointerdown", (e) => {
    const [x, y] = at(e);
    const p = pts();
    drag = p.findIndex(([px, py]) => Math.hypot(px - x, py - y) < 10);
    if (drag < 0) { p.push([x, y]); p.sort((a, b) => a[0] - b[0]); drag = p.findIndex((q) => q[0] === x && q[1] === y); }
    cv.setPointerCapture(e.pointerId);
    draw();
    onChange();
  });
  cv.addEventListener("pointermove", (e) => {
    if (drag < 0) return;
    const [x, y] = at(e);
    const p = pts();
    const outside = e.clientY < cv.getBoundingClientRect().top - 20 || e.clientY > cv.getBoundingClientRect().bottom + 20;
    if (outside && p.length > 2 && drag > 0 && drag < p.length - 1) { p.splice(drag, 1); drag = -1; }
    else { const lo = drag > 0 ? p[drag - 1][0] + 1 : 0, hi = drag < p.length - 1 ? p[drag + 1][0] - 1 : 255; p[drag] = [Math.min(hi, Math.max(lo, x)), y]; }
    draw();
    onChange();
  });
  cv.addEventListener("pointerup", () => (drag = -1));
  cv.addEventListener("dblclick", (e) => {
    const [x, y] = at(e);
    const p = pts();
    const i = p.findIndex(([px, py]) => Math.hypot(px - x, py - y) < 10);
    if (i > 0 && i < p.length - 1) { p.splice(i, 1); draw(); onChange(); }
  });
  draw();
  const presets = { "Linear": [[0, 0], [255, 255]], "Medium Contrast": [[0, 0], [64, 54], [192, 202], [255, 255]], "Strong Contrast": [[0, 0], [64, 40], [192, 216], [255, 255]], "Lighter": [[0, 0], [128, 160], [255, 255]], "Darker": [[0, 0], [128, 96], [255, 255]], "Negative": [[0, 255], [255, 0]] };
  return el("div",
    el("div", { style: { display: "flex", gap: "8px", marginBottom: "8px" } },
      segmented([{ value: "rgb", label: "RGB" }, { value: "r", label: "Red" }, { value: "g", label: "Green" }, { value: "b", label: "Blue" }], channel, (v) => { channel = v; draw(); }),
      el("select.field", { on: { change: (e) => { if (presets[e.target.value]) { value[channel] = presets[e.target.value].map((p) => [...p]); draw(); onChange(); } e.target.value = ""; } } }, el("option", { value: "" }, "Preset…"), Object.keys(presets).map((k) => el("option", { value: k }, k)))),
    cv, el("div.muted", { style: { marginTop: "4px" } }, "Click to add points, drag out or double-click to remove."));
}

function histogramView(img) {
  const h = histogram(img);
  const c = el("canvas", { width: 256, height: 80, style: { width: "256px", height: "80px", background: "var(--field)", borderRadius: "6px", border: "1px solid var(--border)" } });
  const g = c.getContext("2d");
  const max = Math.max(...h.l.slice(1, 255)) || 1;
  for (const [ch, col] of [["r", "rgba(255,80,80,0.45)"], ["g", "rgba(80,220,100,0.45)"], ["b", "rgba(80,140,255,0.45)"], ["l", "rgba(220,220,220,0.8)"]]) {
    g.fillStyle = col;
    for (let x = 0; x < 256; x++) { const v = Math.min(80, (h[ch][x] / max) * 80); g.fillRect(x, 80 - v, 1, v); }
  }
  return c;
}

// Renders the parameter controls; returns the node.
export function paramControls(params, values, onChange, img) {
  const box = el("div", { style: { minWidth: "320px" } });
  for (const p of params) {
    if (values[p.key] === undefined) values[p.key] = structuredClone(p.value);
    let ctl;
    if (p.type === "select") ctl = el("select.field", { on: { change: (e) => { values[p.key] = e.target.value; onChange(); } } }, p.options.map((o) => el("option", { selected: o === values[p.key] }, o)));
    else if (p.type === "check") ctl = toggle(values[p.key], (v) => { values[p.key] = v; onChange(); });
    else if (p.type === "color") ctl = colorButton(values[p.key], (v) => { values[p.key] = v; onChange(); });
    else if (p.type === "curves") { box.append(curvesEditor(values[p.key], onChange)); continue; }
    else ctl = spin({ value: values[p.key], min: p.min, max: p.max, step: p.step || 1, unit: p.unit || "", onChange: (v) => { values[p.key] = v; onChange(); } }).node;
    box.append(propRow(p.label, ctl));
  }
  return box;
}

// Run a parameterised image operation with a live preview on the active
// layer. `run(img, values)` returns ImageData.
export async function previewDialog(ws, title, params, run, opts = {}) {
  const doc = ws.doc;
  const layer = doc.active;
  if (!layer || layer.type === "adjustment") return;
  if (layer.type !== "pixel" && !(doc.editingMask && layer.mask)) doc.rasterize(layer.id);
  const target = doc.editingMask && layer.mask ? doc.active.mask : doc.layerOnDoc(doc.active);
  const original = pixels(target);
  const values = store("dlg:" + title, {});
  let previewOn = true;
  const apply = () => {
    if (!previewOn) { doc.live = null; doc.changed("pixels"); return; }
    try {
      const out = fromImageData(run(original, values));
      let shown = out;
      if (doc.selection) {
        shown = im.cloneCanvas(target);
        const g = ctx(shown);
        const s = canvas(doc.width, doc.height), sg = ctx(s);
        sg.drawImage(out, 0, 0);
        sg.globalCompositeOperation = "destination-in";
        sg.drawImage(doc.selection, 0, 0);
        g.globalCompositeOperation = "destination-out";
        g.drawImage(doc.selection, 0, 0);
        g.globalCompositeOperation = "source-over";
        g.drawImage(s, 0, 0);
      }
      doc.live = doc.editingMask && layer.mask ? { id: layer.id, mask: shown } : { id: layer.id, canvas: shown };
      doc.changed("pixels");
    } catch (e) { console.error(e); }
  };
  const later = debounce(apply, opts.slow ? 260 : 60);
  const body = el("div",
    opts.histogram ? histogramView(original) : null,
    paramControls(params, values, later, original),
    el("label", { style: { display: "flex", gap: "6px", alignItems: "center", marginTop: "8px" } }, toggle(true, (v) => { previewOn = v; apply(); }), "Preview"));
  apply();
  const ok = await sheet({ title, body, buttons: [{ label: "Reset", value: "reset", left: true }, { label: "Cancel", value: null }, { label: "OK", value: true, primary: true }],
    validate: (v) => { if (v === "reset") { for (const p of params) values[p.key] = structuredClone(p.value); ws.toast && ws.toast("Reset"); later(); return false; } return true; } });
  doc.live = null;
  if (ok) {
    save("dlg:" + title, values);
    doc.filterActive((img) => run(img, values));
    doc.history(title);
  } else doc.changed("pixels");
}

export function adjustment(ws, kind) {
  const def = ADJUSTMENTS[kind];
  return previewDialog(ws, def.label, def.params, (img, v) => def.apply(img, v), { histogram: def.histogram });
}

// Adjustment layer with editable params (non-destructive).
export function addAdjustmentLayer(ws, kind) {
  const def = ADJUSTMENTS[kind];
  const params = {};
  for (const p of def.params) params[p.key] = structuredClone(p.value);
  const l = newLayer({ name: def.label, type: "adjustment", adjust: { kind, params }, mask: null });
  ws.doc.add(l);
  ws.doc.history("New " + def.label + " Layer");
  ws.showProperties && ws.showProperties();
}

export const FILTERS = {
  "Blur": {
    "Gaussian Blur…": { params: [{ key: "radius", label: "Radius", min: 0.1, max: 250, step: 0.1, value: 4, unit: " px" }], run: (img, v) => im.gaussianBlur(img, v.radius), slow: true },
    "Motion Blur…": { params: [{ key: "angle", label: "Angle", min: -180, max: 180, value: 0, unit: "°" }, { key: "distance", label: "Distance", min: 1, max: 200, value: 12, unit: " px" }], run: (img, v) => im.motionBlur(img, v.angle, v.distance), slow: true },
    "Box Blur…": { params: [{ key: "radius", label: "Radius", min: 1, max: 100, value: 3, unit: " px" }], run: (img, v) => im.gaussianBlur(img, v.radius * 1.4), slow: true },
  },
  "Sharpen": {
    "Unsharp Mask…": { params: [{ key: "amount", label: "Amount", min: 1, max: 500, value: 100, unit: "%" }, { key: "radius", label: "Radius", min: 0.1, max: 100, step: 0.1, value: 1.5, unit: " px" }, { key: "threshold", label: "Threshold", min: 0, max: 255, value: 0 }], run: (img, v) => im.unsharp(img, v.amount, v.radius, v.threshold), slow: true },
    "Sharpen": { run: (img) => im.unsharp(img, 60, 1, 0) },
    "High Pass…": { params: [{ key: "radius", label: "Radius", min: 0.1, max: 250, step: 0.1, value: 10, unit: " px" }], run: (img, v) => im.highPass(img, v.radius), slow: true },
  },
  "Noise": {
    "Add Noise…": { params: [{ key: "amount", label: "Amount", min: 0.1, max: 100, step: 0.1, value: 8, unit: "%" }, { key: "gaussian", label: "Gaussian", type: "check", value: true }, { key: "mono", label: "Monochromatic", type: "check", value: false }], run: (img, v) => im.addNoise(img, v.amount, v.mono, v.gaussian) },
    "Median…": { params: [{ key: "radius", label: "Radius", min: 1, max: 30, value: 2, unit: " px" }], run: (img, v) => im.median(img, v.radius), slow: true },
    "Despeckle": { run: (img) => im.median(img, 1) },
  },
  "Distort": {
    "Twirl…": { params: [{ key: "angle", label: "Angle", min: -999, max: 999, value: 120, unit: "°" }], run: (img, v) => im.twirl(img, v.angle), slow: true },
    "Ripple…": { params: [{ key: "amount", label: "Amount", min: 0, max: 100, value: 8, unit: " px" }, { key: "size", label: "Wavelength", min: 4, max: 400, value: 40, unit: " px" }], run: (img, v) => im.ripple(img, v.amount, v.size), slow: true },
    "Spherize…": { params: [{ key: "amount", label: "Amount", min: -100, max: 100, value: 50, unit: "%" }], run: (img, v) => im.spherize(img, v.amount), slow: true },
  },
  "Stylize": {
    "Emboss…": { params: [{ key: "angle", label: "Angle", min: -180, max: 180, value: 135, unit: "°" }, { key: "height", label: "Height", min: 1, max: 10, value: 3 }], run: (img, v) => im.emboss(img, v.angle, v.height) },
    "Find Edges": { run: (img) => im.findEdges(img) },
    "Pixelate (Mosaic)…": { params: [{ key: "size", label: "Cell size", min: 2, max: 200, value: 12, unit: " px" }], run: (img, v) => im.pixelate(img, v.size) },
    "Posterize…": { params: [{ key: "levels", label: "Levels", min: 2, max: 32, value: 6 }], run: (img, v) => ADJUSTMENTS.posterize.apply(img, v) },
  },
  "Render": {
    "Clouds": { run: (img, v, ws) => im.clouds(img.width, img.height, hexToRgb(ws.colors.fg), hexToRgb(ws.colors.bg)), ws: true },
    "Vignette…": { params: [{ key: "amount", label: "Amount", min: 0, max: 100, value: 45, unit: "%" }, { key: "midpoint", label: "Midpoint", min: 0, max: 95, value: 35, unit: "%" }], run: (img, v) => im.vignette(img, v.amount, v.midpoint) },
  },
};

export function runFilter(ws, group, name) {
  const f = FILTERS[group][name];
  if (!f.params) {
    ws.doc.filterActive((img) => f.run(img, {}, ws));
    ws.doc.history(name.replace("…", ""));
    ws.lastFilter = () => runFilter(ws, group, name);
    return;
  }
  ws.lastFilter = () => runFilter(ws, group, name);
  return previewDialog(ws, name.replace("…", ""), f.params, (img, v) => f.run(img, v, ws), { slow: f.slow });
}

// --- document dialogs -----------------------------------------------------------------
const PRESETS = [
  ["Custom", 0, 0], ["1920 × 1080 (Full HD)", 1920, 1080], ["3840 × 2160 (4K UHD)", 3840, 2160], ["1080 × 1080 (Square post)", 1080, 1080], ["1080 × 1920 (Story)", 1080, 1920],
  ["1280 × 720 (HD)", 1280, 720], ["A4 @ 300 ppi", 2480, 3508], ["Letter @ 300 ppi", 2550, 3300], ["800 × 600", 800, 600], ["512 × 512 (Icon)", 512, 512],
];

export async function newDocument() {
  const last = store("newdoc", { width: 1920, height: 1080, bg: "#ffffff", name: "Untitled" });
  const v = { ...last };
  const w = spin({ value: v.width, min: 1, max: 30000, unit: " px", onChange: (x) => (v.width = x) });
  const h = spin({ value: v.height, min: 1, max: 30000, unit: " px", onChange: (x) => (v.height = x) });
  const name = el("input.field", { value: v.name, style: { width: "100%" }, on: { input: (e) => (v.name = e.target.value) } });
  const preset = el("select.field", { on: { change: (e) => { const p = PRESETS[+e.target.value]; if (p[1]) { v.width = p[1]; v.height = p[2]; w.set(p[1]); h.set(p[2]); } } } }, PRESETS.map((p, i) => el("option", { value: i }, p[0])));
  const bg = segmented([{ value: "#ffffff", label: "White" }, { value: "#000000", label: "Black" }, { value: "transparent", label: "Transparent" }], v.bg, (x) => (v.bg = x));
  const ok = await sheet({ title: "New Document", body: el("div", { style: { width: "380px" } }, propRow("Name", name), propRow("Preset", preset), propRow("Width", w.node), propRow("Height", h.node), propRow("Background", bg)), buttons: [{ label: "Cancel", value: null }, { label: "Create", value: true, primary: true }] });
  if (!ok) return null;
  save("newdoc", v);
  return v;
}

export async function imageSize(ws) {
  const doc = ws.doc;
  const v = { width: doc.width, height: doc.height, keep: true, method: "lanczos" };
  const ratio = doc.width / doc.height;
  let wS, hS;
  wS = spin({ value: v.width, min: 1, max: 30000, unit: " px", onChange: (x) => { v.width = x; if (v.keep) { v.height = Math.max(1, Math.round(x / ratio)); hS.set(v.height); } } });
  hS = spin({ value: v.height, min: 1, max: 30000, unit: " px", onChange: (x) => { v.height = x; if (v.keep) { v.width = Math.max(1, Math.round(x * ratio)); wS.set(v.width); } } });
  const pct = el("select.field", { on: { change: (e) => { const k = +e.target.value / 100; if (k) { v.width = Math.round(doc.width * k); v.height = Math.round(doc.height * k); wS.set(v.width); hS.set(v.height); } e.target.value = ""; } } }, el("option", { value: "" }, "Scale…"), [25, 50, 75, 150, 200, 300, 400].map((p) => el("option", { value: p }, p + "%")));
  const ok = await sheet({ title: "Image Size", body: el("div", { style: { width: "360px" } }, el("div.note", `Current: ${doc.width} × ${doc.height} px`), propRow("Width", wS.node), propRow("Height", hS.node), propRow("", pct), propRow("Keep ratio", toggle(true, (x) => (v.keep = x))),
    propRow("Resample", el("select.field", { on: { change: (e) => (v.method = e.target.value) } }, [["lanczos", "Lanczos (best)"], ["bicubic", "Bicubic"], ["bilinear", "Bilinear"], ["nearest", "Nearest Neighbor (hard edges)"]].map(([a, b]) => el("option", { value: a }, b))))),
    buttons: [{ label: "Cancel", value: null }, { label: "OK", value: true, primary: true }] });
  if (!ok || (v.width === doc.width && v.height === doc.height)) return;
  const sx = v.width / doc.width, sy = v.height / doc.height;
  doc.commit("Image Size", () => {
    doc.layers = doc.layers.map((l) => {
      const n = { ...l };
      if (l.canvas && l.type === "pixel") { n.canvas = im.resize(l.canvas, l.canvas.width * sx, l.canvas.height * sy, v.method); n.x = Math.round(l.x * sx); n.y = Math.round(l.y * sy); }
      if (l.mask) n.mask = im.resize(l.mask, v.width, v.height, "bilinear");
      return n;
    });
    doc.width = v.width;
    doc.height = v.height;
    for (const l of doc.layers) {
      if (l.type === "text") doc.update(l.id, { x: Math.round(l.x * sx), y: Math.round(l.y * sy), text: { ...l.text, size: Math.max(1, Math.round(l.text.size * sy)) } });
      if (l.type === "vector") { const r = renderVector(transformVector(l.vector, [sx, 0, 0, sy, 0, 0])); doc.update(l.id, { vector: transformVector(l.vector, [sx, 0, 0, sy, 0, 0]), canvas: r.canvas, x: r.x, y: r.y }); }
      if (l.type === "shape") doc.update(l.id, { shape: { ...l.shape, x: l.shape.x * sx, y: l.shape.y * sy, w: l.shape.w * sx, h: l.shape.h * sy, strokeWidth: l.shape.strokeWidth * sy } });
    }
    doc.selection = null;
  });
  ws.fit();
}

export async function canvasSize(ws) {
  const doc = ws.doc;
  const v = { width: doc.width, height: doc.height, anchor: 4, color: "transparent" };
  const grid = el("div", { style: { display: "grid", gridTemplateColumns: "repeat(3, 26px)", gap: "3px" } });
  const draw = () => { clear(grid); for (let i = 0; i < 9; i++) grid.append(el("button.btn.small", { type: "button", style: { width: "26px", height: "26px", padding: 0, background: i === v.anchor ? "var(--accent)" : "" }, on: { click: () => { v.anchor = i; draw(); } } }, i === v.anchor ? "●" : "")); };
  draw();
  const ok = await sheet({ title: "Canvas Size", body: el("div", { style: { width: "360px" } }, el("div.note", `Current: ${doc.width} × ${doc.height} px`),
    propRow("Width", spin({ value: v.width, min: 1, max: 30000, unit: " px", onChange: (x) => (v.width = x) }).node),
    propRow("Height", spin({ value: v.height, min: 1, max: 30000, unit: " px", onChange: (x) => (v.height = x) }).node),
    propRow("Anchor", grid),
    propRow("Extension", segmented([{ value: "transparent", label: "Transparent" }, { value: "#ffffff", label: "White" }, { value: "#000000", label: "Black" }], v.color, (x) => (v.color = x)))),
    buttons: [{ label: "Cancel", value: null }, { label: "OK", value: true, primary: true }] });
  if (!ok) return;
  const ax = v.anchor % 3, ay = Math.floor(v.anchor / 3);
  const dx = Math.round(((v.width - doc.width) * ax) / 2), dy = Math.round(((v.height - doc.height) * ay) / 2);
  ws.resizeCanvas(v.width, v.height, dx, dy, v.color);
}

export async function exportAs(ws) {
  const doc = ws.doc;
  const v = store("export", { format: "png", quality: 90, scale: 100 });
  const sizeNote = el("div.note");
  const upd = () => (sizeNote.textContent = `${Math.round((doc.width * v.scale) / 100)} × ${Math.round((doc.height * v.scale) / 100)} px`);
  upd();
  const ok = await sheet({ title: "Export As", body: el("div", { style: { width: "360px" } },
    propRow("Format", segmented([{ value: "png", label: "PNG" }, { value: "jpeg", label: "JPEG" }, { value: "webp", label: "WebP" }], v.format, (x) => (v.format = x))),
    propRow("Quality", spin({ value: v.quality, min: 1, max: 100, unit: "%", onChange: (x) => (v.quality = x) }).node),
    propRow("Scale", spin({ value: v.scale, min: 1, max: 800, unit: "%", onChange: (x) => { v.scale = x; upd(); } }).node), sizeNote),
    buttons: [{ label: "Cancel", value: null }, { label: "Export…", value: true, primary: true }] });
  if (!ok) return null;
  save("export", v);
  return v;
}

export async function layerStyle(ws) {
  const doc = ws.doc, l = doc.active;
  if (!l || l.type === "adjustment") return;
  const fx = structuredClone(l.effects || {});
  fx.shadow = { on: false, color: "#000000", opacity: 60, angle: 120, distance: 8, size: 12, ...(fx.shadow || {}) };
  fx.stroke = { on: false, color: "#ffffff", size: 3, ...(fx.stroke || {}) };
  fx.glow = { on: false, color: "#ffe680", opacity: 75, size: 18, ...(fx.glow || {}) };
  const apply = debounce(() => { doc.layers[doc.index(l.id)] = { ...doc.layer(l.id), effects: structuredClone(fx) }; doc.changed("all"); }, 40);
  const part = (title, key, params) => el("div", { style: { marginBottom: "10px" } }, el("div", { style: { display: "flex", gap: "8px", alignItems: "center", fontWeight: 600, margin: "6px 0" } }, toggle(fx[key].on, (x) => { fx[key].on = x; apply(); }), title), paramControls(params, fx[key], apply));
  const body = el("div", { style: { width: "380px" } },
    part("Drop Shadow", "shadow", [{ key: "color", label: "Colour", type: "color" }, { key: "opacity", label: "Opacity", min: 0, max: 100, unit: "%" }, { key: "angle", label: "Angle", min: -180, max: 180, unit: "°" }, { key: "distance", label: "Distance", min: 0, max: 500, unit: " px" }, { key: "size", label: "Size", min: 0, max: 250, unit: " px" }]),
    part("Stroke", "stroke", [{ key: "color", label: "Colour", type: "color" }, { key: "size", label: "Size", min: 1, max: 100, unit: " px" }]),
    part("Outer Glow", "glow", [{ key: "color", label: "Colour", type: "color" }, { key: "opacity", label: "Opacity", min: 0, max: 100, unit: "%" }, { key: "size", label: "Size", min: 1, max: 250, unit: " px" }]));
  const before = l.effects;
  const ok = await sheet({ title: "Layer Style", body, buttons: [{ label: "Cancel", value: null }, { label: "OK", value: true, primary: true }] });
  doc.layers[doc.index(l.id)] = { ...doc.layer(l.id), effects: before };
  if (ok) { doc.update(l.id, { effects: fx }); doc.history("Layer Style"); }
  else doc.changed("all");
}

export { form };
