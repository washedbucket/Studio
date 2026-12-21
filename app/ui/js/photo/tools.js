// Photo editor tools. Each tool: {id, name, icon, key, group, cursor,
// options(ws) -> nodes for the options bar, down/move/up(e, p, ws),
// overlay(g, ws, view) for on-canvas UI, onKey(e, ws) for Enter/Escape}.

import { el, spin, segmented, toggle, colorButton, iconButton, hexToRgb, clamp, toast } from "../ui.js";
import { icon } from "../icons.js";
import { canvas, ctx, cloneCanvas, pixels, fromImageData, maskFromPath, combineMasks, selectColor, inpaint, featherMask } from "./imaging.js";
import { newLayer, renderText, renderShape } from "./doc.js";
import { penTool, directTool, convertTool, shapePath, newPath, renderVector } from "./vector.js";

// Shared tool settings (remembered while the app runs).
export const settings = {
  brush: { size: 30, hardness: 80, opacity: 100, flow: 100, spacing: 12, pressureSize: true, pressureOpacity: false, mode: "source-over" },
  eraser: { size: 40, hardness: 70, opacity: 100, flow: 100, spacing: 12, pressureSize: true },
  clone: { size: 40, hardness: 50, opacity: 100, flow: 100, spacing: 10, aligned: true, sampleAll: false },
  heal: { size: 30, hardness: 60, spacing: 8 },
  dodge: { size: 60, hardness: 30, exposure: 40, range: "midtones", burn: false, spacing: 10 },
  select: { mode: "replace", feather: 0, antialias: true, ratio: "free" },
  wand: { tolerance: 32, contiguous: true, sampleAll: false, antialias: true },
  bucket: { tolerance: 32, contiguous: true, sampleAll: false, opacity: 100 },
  gradient: { kind: "linear", toTransparent: false, reverse: false, opacity: 100 },
  text: { font: "Helvetica Neue, Helvetica, Arial, sans-serif", size: 48, bold: false, italic: false, underline: false, align: "left", leading: 1.2, tracking: 0 },
  shape: { kind: "rect", fill: true, stroke: false, strokeWidth: 4, radius: 0, sides: 6, path: true },
  move: { autoSelect: false },
  crop: { ratio: "free" },
  eyedropper: { sample: 1, all: true },
};

const FONTS = ["Helvetica Neue, Helvetica, Arial, sans-serif", "SF Pro Display, system-ui, sans-serif", "Georgia, serif", "Times New Roman, serif", "Menlo, Consolas, monospace", "Avenir Next, Avenir, sans-serif", "Futura, Trebuchet MS, sans-serif", "Gill Sans, Calibri, sans-serif", "Impact, sans-serif", "Courier New, monospace", "Palatino, Book Antiqua, serif", "Verdana, sans-serif"];

const spinOpt = (obj, key, label, min, max, unit = "", step = 1) => el("div", { style: { width: "118px" } }, spin({ value: obj[key], min, max, step, label, unit, onChange: (v) => (obj[key] = v) }).node);
const checkOpt = (obj, key, label) => el("label", { style: { display: "flex", alignItems: "center", gap: "5px" } }, toggle(obj[key], (v) => (obj[key] = v)), label);
const selectOpt = (obj, key, options, width = "auto", onChange) => el("select.field", { style: { width }, on: { change: (e) => { obj[key] = e.target.value; onChange && onChange(e.target.value); } } }, options.map(([v, l]) => el("option", { value: v, selected: obj[key] === v }, l)));

function modeFromEvent(e, base) {
  if (e.shiftKey && e.altKey) return "intersect";
  if (e.shiftKey) return "add";
  if (e.altKey) return "subtract";
  return base;
}

function selectionModes() {
  return segmented([
    { value: "replace", icon: "marquee", tip: "New selection" },
    { value: "add", icon: "plus", tip: "Add to selection (Shift)" },
    { value: "subtract", icon: "minus", tip: "Subtract from selection (Alt)" },
    { value: "intersect", icon: "close", tip: "Intersect (Shift+Alt)" },
  ], settings.select.mode, (v) => (settings.select.mode = v));
}

function applySelection(ws, mask, mode, label) {
  const doc = ws.doc;
  if (settings.select.feather > 0) mask = featherMask(mask, settings.select.feather);
  doc.setSelection(combineMasks(doc.selection, mask, mode), label);
}

// --- brush engine --------------------------------------------------------------------
const dabCache = new Map();
function dabMask(diameter, hardness) {
  const d = Math.max(1, Math.round(diameter));
  const key = d + ":" + hardness;
  let c = dabCache.get(key);
  if (c) return c;
  c = canvas(d, d);
  const g = ctx(c);
  const r = d / 2;
  const grad = g.createRadialGradient(r, r, 0, r, r, r);
  const h = clamp(hardness / 100, 0, 0.999);
  grad.addColorStop(0, "rgba(0,0,0,1)");
  grad.addColorStop(h, "rgba(0,0,0,1)");
  grad.addColorStop(1, "rgba(0,0,0,0)");
  g.fillStyle = grad;
  g.beginPath();
  g.arc(r, r, r, 0, Math.PI * 2);
  g.fill();
  if (dabCache.size > 60) dabCache.clear();
  dabCache.set(key, c);
  return c;
}

// A painting stroke: dabs accumulate into `buffer`, `render` builds the live layer.
class Stroke {
  constructor(ws, opts) {
    this.ws = ws;
    this.doc = ws.doc;
    this.opts = opts;
    const l = this.doc.active;
    this.layer = l;
    this.onMask = this.doc.editingMask && l.mask;
    this.base = this.onMask ? l.mask : this.doc.layerOnDoc(l);
    this.buffer = canvas(this.doc.width, this.doc.height);
    this.last = null;
    this.residual = 0;
    this.bbox = null;
  }
  dab(x, y, pressure) {
    const o = this.opts;
    const size = Math.max(1, o.size * (o.pressureSize ? Math.max(0.05, pressure) : 1));
    const mask = dabMask(size, o.hardness);
    const g = ctx(this.buffer);
    g.globalAlpha = clamp((o.flow ?? 100) / 100 * (o.pressureOpacity ? pressure : 1), 0, 1);
    const x0 = x - size / 2, y0 = y - size / 2;
    if (o.paint) o.paint(g, mask, x0, y0, size, x, y);
    else g.drawImage(mask, x0, y0);
    g.globalAlpha = 1;
    const b = { x0: Math.floor(x0), y0: Math.floor(y0), x1: Math.ceil(x0 + size), y1: Math.ceil(y0 + size) };
    this.bbox = this.bbox ? { x0: Math.min(this.bbox.x0, b.x0), y0: Math.min(this.bbox.y0, b.y0), x1: Math.max(this.bbox.x1, b.x1), y1: Math.max(this.bbox.y1, b.y1) } : b;
  }
  to(x, y, pressure = 1) {
    if (!this.last) {
      this.dab(x, y, pressure);
      this.last = { x, y };
      return;
    }
    const step = Math.max(1, (this.opts.size * (this.opts.spacing || 12)) / 100);
    const dx = x - this.last.x, dy = y - this.last.y, dist = Math.hypot(dx, dy);
    let t = step - this.residual;
    while (t <= dist) {
      this.dab(this.last.x + (dx * t) / dist, this.last.y + (dy * t) / dist, pressure);
      t += step;
    }
    this.residual = dist - (t - step);
    this.last = { x, y };
  }
  // Live result of the stroke on a document-size canvas.
  render() {
    const out = cloneCanvas(this.base), g = ctx(out);
    let paint = this.buffer;
    if (this.doc.selection) {
      paint = cloneCanvas(this.buffer);
      const pg = ctx(paint);
      pg.globalCompositeOperation = "destination-in";
      pg.drawImage(this.doc.selection, 0, 0);
    }
    this.opts.composite(g, paint, out);
    return out;
  }
  preview() {
    if (this.onMask) {
      this.doc.live = { id: this.layer.id, mask: this.render() };
      this.doc.changed("pixels");
    } else {
      this.doc.live = { id: this.layer.id, canvas: this.render() };
      this.doc.changed("pixels");
    }
  }
  commit(label) {
    const result = this.render();
    this.doc.live = null;
    if (this.onMask) this.doc.update(this.layer.id, { mask: result });
    else this.doc.setPixels(this.layer.id, result);
    this.doc.history(label);
  }
}

function canPaint(ws) {
  const l = ws.doc.active;
  if (!l) return false;
  if (l.type === "adjustment" && !(ws.doc.editingMask && l.mask)) { toast("Select a pixel layer or the layer mask to paint.", { icon: "info" }); return false; }
  if (l.lockPixels) { toast("The layer is locked.", { icon: "lock" }); return false; }
  if (l.type !== "pixel" && !(ws.doc.editingMask && l.mask)) {
    ws.doc.rasterize(l.id);
  }
  return true;
}

function brushOptions(o, extra = []) {
  return [
    el("span.label", "Size"), spinOpt(o, "size", "", 1, 2000, " px"),
    el("span.label", "Hardness"), spinOpt(o, "hardness", "", 0, 100, "%"),
    ...("opacity" in o ? [el("span.label", "Opacity"), spinOpt(o, "opacity", "", 1, 100, "%")] : []),
    ...("flow" in o ? [el("span.label", "Flow"), spinOpt(o, "flow", "", 1, 100, "%")] : []),
    ...extra,
  ];
}

function paintTool(spec) {
  let stroke = null;
  let lineStart = null;
  return {
    ...spec,
    cursor: "none",
    brushCursor: true,
    down(e, p, ws) {
      if (e.altKey && spec.altPick) return spec.altPick(e, p, ws);
      if (!canPaint(ws)) return;
      stroke = new Stroke(ws, spec.strokeOptions(ws, e));
      if (e.shiftKey && lineStart) {
        stroke.to(lineStart.x, lineStart.y, 1);
        stroke.to(p.x, p.y, 1);
      } else stroke.to(p.x, p.y, e.pressure || 1);
      stroke.preview();
    },
    move(e, p) {
      if (!stroke) return;
      const evs = e.getCoalescedEvents ? e.getCoalescedEvents() : [e];
      for (const ev of evs) {
        const q = stroke.ws.toDoc(ev);
        stroke.to(q.x, q.y, ev.pointerType === "pen" ? ev.pressure : 1);
      }
      stroke.preview();
    },
    async up(e, p, ws) {
      if (!stroke) return;
      lineStart = { x: p.x, y: p.y };
      const s = stroke;
      stroke = null;
      if (spec.finish) await spec.finish(s, ws);
      else s.commit(spec.name);
    },
  };
}

// --- tools ------------------------------------------------------------------------------
export const TOOLS = [];
const add = (t) => (TOOLS.push(t), t);

add({
  id: "move", name: "Move", icon: "move", key: "V", group: "move", cursor: "move",
  options: () => [checkOpt(settings.move, "autoSelect", "Auto-Select Layer"), el("span.sep"), el("span.muted", "Drag to move. Alt-drag duplicates. Arrow keys nudge.")],
  down(e, p, ws) {
    const doc = ws.doc;
    if (settings.move.autoSelect) {
      for (let i = doc.layers.length - 1; i >= 0; i--) {
        const l = doc.layers[i];
        if (!l.visible || !l.canvas) continue;
        const x = Math.floor(p.x - l.x), y = Math.floor(p.y - l.y);
        if (x < 0 || y < 0 || x >= l.canvas.width || y >= l.canvas.height) continue;
        if (ctx(l.canvas).getImageData(x, y, 1, 1).data[3] > 10) { doc.activeId = l.id; doc.changed("layers"); break; }
      }
    }
    const l = doc.active;
    if (!l || l.lockPosition || l.type === "adjustment" || l.type === "fill") return toast(l && l.lockPosition ? "The layer position is locked." : "Nothing to move here.", { icon: "lock" });
    this.drag = { x0: p.x, y0: p.y, lx: l.x, ly: l.y, shape: l.shape && { ...l.shape }, sel: doc.selection };
    if (doc.selection && l.type === "pixel") {
      // Lift the selected pixels into a floating piece.
      const onDoc = doc.layerOnDoc(l);
      const piece = cloneCanvas(onDoc), pg = ctx(piece);
      pg.globalCompositeOperation = "destination-in";
      pg.drawImage(doc.selection, 0, 0);
      const base = cloneCanvas(onDoc);
      if (!e.altKey) { const bg = ctx(base); bg.globalCompositeOperation = "destination-out"; bg.drawImage(doc.selection, 0, 0); }
      this.drag.float = { piece, base };
    }
  },
  move(e, p, ws) {
    const d = this.drag;
    if (!d) return;
    let dx = Math.round(p.x - d.x0), dy = Math.round(p.y - d.y0);
    if (e.shiftKey) Math.abs(dx) > Math.abs(dy) ? (dy = 0) : (dx = 0);
    const doc = ws.doc, l = doc.active;
    d.dx = dx; d.dy = dy;
    if (d.float) {
      const live = cloneCanvas(d.float.base);
      ctx(live).drawImage(d.float.piece, dx, dy);
      doc.live = { id: l.id, canvas: live };
      doc.changed("pixels");
    } else {
      doc.layers[doc.index(l.id)] = { ...l, x: d.lx + dx, y: d.ly + dy };
      doc.changed("pixels");
    }
  },
  up(e, p, ws) {
    const d = this.drag;
    this.drag = null;
    if (!d || (!d.dx && !d.dy)) { ws.doc.live = null; ws.doc.changed("pixels"); return; }
    const doc = ws.doc, l = doc.active;
    if (d.float) {
      const live = doc.live.canvas;
      doc.live = null;
      doc.setPixels(l.id, live);
      const sel = canvas(doc.width, doc.height);
      ctx(sel).drawImage(d.sel, d.dx, d.dy);
      doc.selection = sel;
    } else if (l.shape) {
      doc.layers[doc.index(l.id)] = { ...l, x: d.lx, y: d.ly };
      doc.update(l.id, { shape: { ...d.shape, x: d.shape.x + d.dx, y: d.shape.y + d.dy } });
    } else doc.update(l.id, { x: d.lx + d.dx, y: d.ly + d.dy });
    doc.history("Move");
  },
  nudge(ws, dx, dy) {
    const doc = ws.doc, l = doc.active;
    if (!l || l.lockPosition || l.type === "adjustment" || l.type === "fill") return;
    if (l.shape) doc.update(l.id, { shape: { ...l.shape, x: l.shape.x + dx, y: l.shape.y + dy } });
    else doc.update(l.id, { x: l.x + dx, y: l.y + dy });
    doc.history("Nudge");
  },
});

function marquee(id, name, iconName, ellipse) {
  return add({
    id, name, icon: iconName, key: "M", group: "marquee", cursor: "crosshair",
    options: () => [selectionModes(), el("span.sep"), el("span.label", "Feather"), spinOpt(settings.select, "feather", "", 0, 250, " px"), el("span.label", "Style"),
      selectOpt(settings.select, "ratio", [["free", "Normal"], ["1:1", "1:1"], ["4:3", "4:3"], ["16:9", "16:9"], ["3:2", "3:2"]])],
    down(e, p, ws) {
      this.d = { x0: p.x, y0: p.y, mode: modeFromEvent(e, settings.select.mode), x1: p.x, y1: p.y };
    },
    move(e, p) {
      if (!this.d) return;
      let w = p.x - this.d.x0, h = p.y - this.d.y0;
      const r = settings.select.ratio;
      if (e.shiftKey && this.d.mode === "replace" || r === "1:1") { const s = Math.max(Math.abs(w), Math.abs(h)); w = Math.sign(w || 1) * s; h = Math.sign(h || 1) * s; }
      else if (r !== "free") { const [a, b] = r.split(":").map(Number); h = Math.sign(h || 1) * Math.abs(w) * b / a; }
      if (e.altKey && this.d.mode === "replace") { this.d.cx = true; }
      this.d.x1 = this.d.x0 + w; this.d.y1 = this.d.y0 + h;
    },
    up(e, p, ws) {
      const d = this.d;
      this.d = null;
      if (!d) return;
      let x = Math.min(d.x0, d.x1), y = Math.min(d.y0, d.y1), w = Math.abs(d.x1 - d.x0), h = Math.abs(d.y1 - d.y0);
      if (w < 2 || h < 2) { if (d.mode === "replace" && ws.doc.selection) ws.doc.setSelection(null, "Deselect"); return; }
      [x, y, w, h] = [Math.round(x), Math.round(y), Math.round(w), Math.round(h)];
      const mask = maskFromPath(ws.doc.width, ws.doc.height, (g) => (ellipse ? g.ellipse(x + w / 2, y + h / 2, w / 2, h / 2, 0, 0, Math.PI * 2) : g.rect(x, y, w, h)));
      applySelection(ws, mask, d.mode, ellipse ? "Elliptical Marquee" : "Rectangular Marquee");
    },
    overlay(g, ws, v) {
      const d = this.d;
      if (!d) return;
      const a = v.toScreen(Math.min(d.x0, d.x1), Math.min(d.y0, d.y1)), b = v.toScreen(Math.max(d.x0, d.x1), Math.max(d.y0, d.y1));
      g.save();
      g.setLineDash([4, 4]);
      g.strokeStyle = "#fff";
      g.beginPath();
      ellipse ? g.ellipse((a.x + b.x) / 2, (a.y + b.y) / 2, (b.x - a.x) / 2, (b.y - a.y) / 2, 0, 0, Math.PI * 2) : g.rect(a.x, a.y, b.x - a.x, b.y - a.y);
      g.stroke();
      g.strokeStyle = "#000";
      g.lineDashOffset = 4;
      g.stroke();
      g.restore();
    },
  });
}
marquee("marquee", "Rectangular Marquee", "marquee", false);
marquee("ellipse", "Elliptical Marquee", "ellipseSel", true);

add({
  id: "lasso", name: "Lasso", icon: "lasso", key: "L", group: "lasso", cursor: "crosshair",
  options: () => [selectionModes(), el("span.sep"), el("span.label", "Feather"), spinOpt(settings.select, "feather", "", 0, 250, " px")],
  down(e, p) { this.pts = [[p.x, p.y]]; this.mode = modeFromEvent(e, settings.select.mode); },
  move(e, p) { if (this.pts) this.pts.push([p.x, p.y]); },
  up(e, p, ws) {
    const pts = this.pts;
    this.pts = null;
    if (!pts || pts.length < 3) return;
    applySelection(ws, maskFromPath(ws.doc.width, ws.doc.height, (g) => pts.forEach(([x, y], i) => (i ? g.lineTo(x, y) : g.moveTo(x, y)))), this.mode, "Lasso");
  },
  overlay(g, ws, v) {
    if (!this.pts) return;
    g.save();
    g.strokeStyle = "#fff";
    g.setLineDash([4, 4]);
    g.beginPath();
    this.pts.forEach(([x, y], i) => { const s = v.toScreen(x, y); i ? g.lineTo(s.x, s.y) : g.moveTo(s.x, s.y); });
    g.stroke();
    g.restore();
  },
});

add({
  id: "polylasso", name: "Polygonal Lasso", icon: "polyLasso", key: "L", group: "lasso", cursor: "crosshair",
  options: () => [selectionModes(), el("span.sep"), el("span.muted", "Click points; double-click or Enter closes, Esc cancels.")],
  down(e, p, ws) {
    if (!this.pts) { this.pts = []; this.mode = modeFromEvent(e, settings.select.mode); }
    const first = this.pts[0];
    if (first && this.pts.length > 2 && Math.hypot((first[0] - p.x) * ws.view.zoom, (first[1] - p.y) * ws.view.zoom) < 8) return this.close(ws);
    this.pts.push([p.x, p.y]);
    if (e.detail === 2) this.close(ws);
  },
  hover(p) { this.cursorPt = p; },
  close(ws) {
    const pts = this.pts;
    this.pts = null;
    if (pts && pts.length > 2) applySelection(ws, maskFromPath(ws.doc.width, ws.doc.height, (g) => pts.forEach(([x, y], i) => (i ? g.lineTo(x, y) : g.moveTo(x, y)))), this.mode, "Polygonal Lasso");
    ws.redraw();
  },
  onKey(e, ws) {
    if (!this.pts) return false;
    if (e.key === "Enter") { this.close(ws); return true; }
    if (e.key === "Escape") { this.pts = null; ws.redraw(); return true; }
    if (e.key === "Backspace") { this.pts.pop(); ws.redraw(); return true; }
    return false;
  },
  overlay(g, ws, v) {
    if (!this.pts) return;
    g.save();
    g.strokeStyle = "#fff";
    g.setLineDash([4, 4]);
    g.beginPath();
    this.pts.forEach(([x, y], i) => { const s = v.toScreen(x, y); i ? g.lineTo(s.x, s.y) : g.moveTo(s.x, s.y); });
    if (this.cursorPt) { const s = v.toScreen(this.cursorPt.x, this.cursorPt.y); g.lineTo(s.x, s.y); }
    g.stroke();
    g.restore();
  },
});

add({
  id: "wand", name: "Magic Wand", icon: "wand", key: "W", group: "wand", cursor: "crosshair",
  options: () => [selectionModes(), el("span.sep"), el("span.label", "Tolerance"), spinOpt(settings.wand, "tolerance", "", 0, 255), checkOpt(settings.wand, "contiguous", "Contiguous"), checkOpt(settings.wand, "sampleAll", "Sample All Layers"), checkOpt(settings.wand, "antialias", "Anti-alias")],
  down(e, p, ws) {
    const doc = ws.doc;
    const x = Math.floor(p.x), y = Math.floor(p.y);
    if (x < 0 || y < 0 || x >= doc.width || y >= doc.height) return;
    const src = settings.wand.sampleAll ? doc.composite() : doc.layerOnDoc(doc.active);
    const mask = selectColor(pixels(src), x, y, settings.wand.tolerance, settings.wand.contiguous, settings.wand.antialias);
    applySelection(ws, mask, modeFromEvent(e, settings.select.mode), "Magic Wand");
  },
});

add({
  id: "crop", name: "Crop", icon: "crop", key: "C", group: "crop", cursor: "crosshair",
  options: (ws) => [el("span.label", "Ratio"), selectOpt(settings.crop, "ratio", [["free", "Free"], ["1:1", "1:1 (Square)"], ["4:5", "4:5"], ["4:3", "4:3"], ["3:2", "3:2"], ["16:9", "16:9"], ["9:16", "9:16"]]), el("span.sep"),
    el("button.btn.small", { type: "button", on: { click: () => ws.tool.commit && ws.tool.commit(ws) } }, icon("check"), "Apply"), el("button.btn.small", { type: "button", on: { click: () => { ws.tool.rect = null; ws.redraw(); } } }, "Cancel"),
    el("span.muted", "Drag the edges, Enter applies.")],
  activate(ws) { this.rect = { x: 0, y: 0, w: ws.doc.width, h: ws.doc.height }; this.fresh = true; },
  down(e, p, ws) {
    const r = this.fresh ? null : this.rect;
    this.fresh = false;
    const z = ws.view.zoom, hit = 8 / z;
    if (r) {
      const near = (a, b) => Math.abs(a - b) < hit;
      const edge = { l: near(p.x, r.x), r: near(p.x, r.x + r.w), t: near(p.y, r.y), b: near(p.y, r.y + r.h) };
      const inside = p.x > r.x && p.x < r.x + r.w && p.y > r.y && p.y < r.y + r.h;
      if (edge.l || edge.r || edge.t || edge.b) { this.d = { kind: "edge", edge, r0: { ...r }, p0: p }; return; }
      if (inside) { this.d = { kind: "move", r0: { ...r }, p0: p }; return; }
    }
    this.d = { kind: "new", p0: p };
    this.rect = { x: p.x, y: p.y, w: 0, h: 0 };
  },
  move(e, p, ws) {
    const d = this.d;
    if (!d) return;
    const dx = p.x - d.p0.x, dy = p.y - d.p0.y;
    if (d.kind === "move") this.rect = { ...d.r0, x: d.r0.x + dx, y: d.r0.y + dy };
    else if (d.kind === "new") this.rect = { x: Math.min(d.p0.x, p.x), y: Math.min(d.p0.y, p.y), w: Math.abs(dx), h: Math.abs(dy) };
    else {
      const r = { ...d.r0 };
      if (d.edge.l) { r.x += dx; r.w -= dx; }
      if (d.edge.r) r.w += dx;
      if (d.edge.t) { r.y += dy; r.h -= dy; }
      if (d.edge.b) r.h += dy;
      if (r.w < 0) { r.x += r.w; r.w = -r.w; }
      if (r.h < 0) { r.y += r.h; r.h = -r.h; }
      this.rect = r;
    }
    const ratio = settings.crop.ratio;
    if (ratio !== "free" && this.rect.w) { const [a, b] = ratio.split(":").map(Number); this.rect.h = (this.rect.w * b) / a; }
  },
  up() { this.d = null; },
  onKey(e, ws) {
    if (e.key === "Enter") { this.commit(ws); return true; }
    if (e.key === "Escape") { this.rect = null; ws.redraw(); return true; }
    return false;
  },
  commit(ws) {
    const r = this.rect;
    if (!r || r.w < 1 || r.h < 1) return;
    ws.cropTo(Math.round(r.x), Math.round(r.y), Math.round(r.w), Math.round(r.h));
    this.activate(ws);
  },
  overlay(g, ws, v) {
    const r = this.rect;
    if (!r) return;
    const a = v.toScreen(r.x, r.y), b = v.toScreen(r.x + r.w, r.y + r.h);
    g.save();
    g.fillStyle = "rgba(0,0,0,0.55)";
    g.beginPath();
    g.rect(0, 0, g.canvas.width, g.canvas.height);
    g.rect(a.x, a.y, b.x - a.x, b.y - a.y);
    g.fill("evenodd");
    g.strokeStyle = "#fff";
    g.lineWidth = 1;
    g.strokeRect(a.x + 0.5, a.y + 0.5, b.x - a.x, b.y - a.y);
    g.globalAlpha = 0.45;
    for (let k = 1; k < 3; k++) {
      g.beginPath();
      g.moveTo(a.x + ((b.x - a.x) * k) / 3, a.y); g.lineTo(a.x + ((b.x - a.x) * k) / 3, b.y);
      g.moveTo(a.x, a.y + ((b.y - a.y) * k) / 3); g.lineTo(b.x, a.y + ((b.y - a.y) * k) / 3);
      g.stroke();
    }
    g.globalAlpha = 1;
    g.fillStyle = "#fff";
    for (const [x, y] of [[a.x, a.y], [b.x, a.y], [a.x, b.y], [b.x, b.y], [(a.x + b.x) / 2, a.y], [(a.x + b.x) / 2, b.y], [a.x, (a.y + b.y) / 2], [b.x, (a.y + b.y) / 2]]) g.fillRect(x - 4, y - 4, 8, 8);
    g.restore();
  },
});

add({
  id: "eyedropper", name: "Eyedropper", icon: "eyedropper", key: "I", group: "eyedropper", cursor: "crosshair",
  options: () => [el("span.label", "Sample Size"), selectOpt(settings.eyedropper, "sample", [["1", "Point"], ["3", "3×3 Average"], ["5", "5×5 Average"], ["11", "11×11 Average"]]), checkOpt(settings.eyedropper, "all", "All Layers")],
  down(e, p, ws) { pick(ws, p, e.altKey); },
  move(e, p, ws) { pick(ws, p, e.altKey); },
});

export function pick(ws, p, toBackground) {
  const doc = ws.doc;
  const n = +settings.eyedropper.sample || 1;
  const src = settings.eyedropper.all ? doc.composite() : doc.layerOnDoc(doc.active);
  const x = Math.floor(p.x - n / 2 + 0.5), y = Math.floor(p.y - n / 2 + 0.5);
  if (p.x < 0 || p.y < 0 || p.x >= doc.width || p.y >= doc.height) return;
  const d = ctx(src).getImageData(Math.max(0, x), Math.max(0, y), n, n).data;
  let r = 0, g = 0, b = 0, c = 0;
  for (let i = 0; i < d.length; i += 4) if (d[i + 3]) { r += d[i]; g += d[i + 1]; b += d[i + 2]; c++; }
  if (!c) return;
  const hex = "#" + [r, g, b].map((v) => Math.round(v / c).toString(16).padStart(2, "0")).join("");
  toBackground ? ws.setColors(null, hex) : ws.setColors(hex, null);
}

const healTool = paintTool({
  id: "heal", name: "Spot Healing Brush", icon: "heal", key: "J", group: "heal",
  options: () => [el("span.label", "Size"), spinOpt(settings.heal, "size", "", 1, 500, " px"), el("span.label", "Hardness"), spinOpt(settings.heal, "hardness", "", 0, 100, "%"), el("span.muted", "Paint over blemishes; the area is filled from its surroundings.")],
  strokeOptions: () => ({ ...settings.heal, flow: 100, composite: (g, paint) => { g.globalAlpha = 0.35; g.fillStyle = "#ff3366"; const t = cloneCanvas(paint); const tg = ctx(t); tg.globalCompositeOperation = "source-in"; tg.fillStyle = "#ff3366"; tg.fillRect(0, 0, t.width, t.height); g.drawImage(t, 0, 0); g.globalAlpha = 1; } }),
  async finish(s, ws) {
    const doc = s.doc;
    const b = s.bbox;
    if (!b) return;
    const pad = Math.ceil(s.opts.size);
    const x0 = clamp(b.x0 - pad, 0, doc.width), y0 = clamp(b.y0 - pad, 0, doc.height), x1 = clamp(b.x1 + pad, 0, doc.width), y1 = clamp(b.y1 + pad, 0, doc.height);
    if (x1 <= x0 || y1 <= y0) { doc.live = null; doc.changed(); return; }
    const region = ctx(s.base).getImageData(x0, y0, x1 - x0, y1 - y0);
    const mc = canvas(x1 - x0, y1 - y0);
    ctx(mc).drawImage(s.buffer, -x0, -y0);
    const healed = inpaint(region, mc, Math.min(900, 120 + (x1 - x0)));
    const out = cloneCanvas(s.base);
    ctx(out).putImageData(healed, x0, y0);
    doc.live = null;
    doc.setPixels(s.layer.id, out);
    doc.history("Spot Healing");
  },
});
add(healTool);

const cloneState = { source: null, offset: null };
add(paintTool({
  id: "clone", name: "Clone Stamp", icon: "stamp", key: "S", group: "clone",
  options: () => [...brushOptions(settings.clone, [checkOpt(settings.clone, "aligned", "Aligned"), checkOpt(settings.clone, "sampleAll", "Sample All Layers")]), el("span.muted", "Alt-click sets the source.")],
  altPick(e, p, ws) {
    cloneState.source = { x: p.x, y: p.y };
    cloneState.offset = null;
    toast("Clone source set.", { icon: "stamp" });
  },
  strokeOptions(ws) {
    if (!cloneState.source) { toast("Alt-click to set a clone source first.", { icon: "info" }); }
    const src = settings.clone.sampleAll ? cloneCanvas(ws.doc.composite()) : ws.doc.layerOnDoc(ws.doc.active);
    let offset = null;
    return {
      ...settings.clone,
      paint(g, mask, x0, y0, size, x, y) {
        if (!cloneState.source) return;
        if (!offset) offset = settings.clone.aligned && cloneState.offset ? cloneState.offset : { x: cloneState.source.x - x, y: cloneState.source.y - y };
        cloneState.offset = offset;
        const t = canvas(Math.ceil(size), Math.ceil(size)), tg = ctx(t);
        tg.drawImage(src, -(x0 + offset.x), -(y0 + offset.y));
        tg.globalCompositeOperation = "destination-in";
        tg.drawImage(mask, 0, 0);
        g.drawImage(t, x0, y0);
      },
      composite(g, paint) { g.globalAlpha = settings.clone.opacity / 100; g.drawImage(paint, 0, 0); g.globalAlpha = 1; },
    };
  },
}));

function brushComposite(ws, o) {
  return (g, paint, out) => {
    const tinted = cloneCanvas(paint), tg = ctx(tinted);
    tg.globalCompositeOperation = "source-in";
    tg.fillStyle = ws.doc.editingMask ? (ws.colors.fg === "#ffffff" ? "#fff" : grayOf(ws.colors.fg)) : ws.colors.fg;
    tg.fillRect(0, 0, tinted.width, tinted.height);
    g.globalAlpha = o.opacity / 100;
    g.globalCompositeOperation = ws.doc.active.lockAlpha ? "source-atop" : o.mode || "source-over";
    g.drawImage(tinted, 0, 0);
    g.globalAlpha = 1;
    g.globalCompositeOperation = "source-over";
  };
}

function grayOf(hex) {
  const [r, g, b] = hexToRgb(hex);
  const v = Math.round(0.2126 * r + 0.7152 * g + 0.0722 * b).toString(16).padStart(2, "0");
  return "#" + v + v + v;
}

add(paintTool({
  id: "brush", name: "Brush", icon: "brush", key: "B", group: "brush",
  options: () => brushOptions(settings.brush, [el("span.label", "Mode"), selectOpt(settings.brush, "mode", [["source-over", "Normal"], ["multiply", "Multiply"], ["screen", "Screen"], ["overlay", "Overlay"], ["soft-light", "Soft Light"], ["color", "Color"], ["luminosity", "Luminosity"], ["darken", "Darken"], ["lighten", "Lighten"]]), checkOpt(settings.brush, "pressureSize", "Pressure → Size"), checkOpt(settings.brush, "pressureOpacity", "Pressure → Opacity")]),
  altPick: (e, p, ws) => pick(ws, p),
  strokeOptions: (ws) => ({ ...settings.brush, composite: brushComposite(ws, settings.brush) }),
}));

add(paintTool({
  id: "pencil", name: "Pencil", icon: "pencil", key: "B", group: "brush",
  options: () => [el("span.label", "Size"), spinOpt(settings.brush, "size", "", 1, 500, " px"), el("span.label", "Opacity"), spinOpt(settings.brush, "opacity", "", 1, 100, "%")],
  altPick: (e, p, ws) => pick(ws, p),
  strokeOptions: (ws) => ({ ...settings.brush, hardness: 100, flow: 100, spacing: 5, pressureSize: false, composite: brushComposite(ws, settings.brush),
    paint(g, mask, x0, y0, size) { g.fillRect(Math.round(x0), Math.round(y0), Math.max(1, Math.round(size)), Math.max(1, Math.round(size))); } }),
}));

add(paintTool({
  id: "eraser", name: "Eraser", icon: "eraser", key: "E", group: "eraser",
  options: () => brushOptions(settings.eraser, [checkOpt(settings.eraser, "pressureSize", "Pressure → Size")]),
  strokeOptions: (ws) => ({
    ...settings.eraser,
    composite(g, paint) {
      g.globalAlpha = settings.eraser.opacity / 100;
      if (ws.doc.editingMask) {
        const t = cloneCanvas(paint), tg = ctx(t);
        tg.globalCompositeOperation = "source-in";
        tg.fillStyle = ws.colors.bg;
        tg.fillRect(0, 0, t.width, t.height);
        g.drawImage(t, 0, 0);
      } else {
        g.globalCompositeOperation = "destination-out";
        g.drawImage(paint, 0, 0);
      }
      g.globalAlpha = 1;
      g.globalCompositeOperation = "source-over";
    },
  }),
}));

add(paintTool({
  id: "dodge", name: "Dodge / Burn", icon: "dodge", key: "O", group: "dodge",
  options: () => [el("span.label", "Size"), spinOpt(settings.dodge, "size", "", 1, 1000, " px"), el("span.label", "Range"), selectOpt(settings.dodge, "range", [["shadows", "Shadows"], ["midtones", "Midtones"], ["highlights", "Highlights"]]), el("span.label", "Exposure"), spinOpt(settings.dodge, "exposure", "", 1, 100, "%"), checkOpt(settings.dodge, "burn", "Burn (darken)")],
  strokeOptions(ws, e) {
    const burn = settings.dodge.burn !== e.altKey;
    const layerC = ws.doc.layerOnDoc(ws.doc.active);
    const img = pixels(layerC), d = img.data;
    const k = settings.dodge.exposure / 100;
    for (let i = 0; i < d.length; i += 4) {
      const l = (d[i] + d[i + 1] + d[i + 2]) / 765;
      const w = settings.dodge.range === "shadows" ? 1 - l : settings.dodge.range === "highlights" ? l : 1 - Math.abs(l - 0.5) * 2;
      const f = burn ? 1 - k * w * 0.6 : 1 + k * w * 0.6;
      d[i] *= f; d[i + 1] *= f; d[i + 2] *= f;
    }
    const toned = fromImageData(img);
    return {
      ...settings.dodge, flow: 100,
      composite(g, paint) {
        const t = cloneCanvas(toned), tg = ctx(t);
        tg.globalCompositeOperation = "destination-in";
        tg.drawImage(paint, 0, 0);
        g.drawImage(t, 0, 0);
      },
    };
  },
}));

add({
  id: "gradient", name: "Gradient", icon: "gradient", key: "G", group: "fill", cursor: "crosshair",
  options: () => [segmented([{ value: "linear", label: "Linear" }, { value: "radial", label: "Radial" }, { value: "angle", label: "Angle" }, { value: "reflected", label: "Reflected" }], settings.gradient.kind, (v) => (settings.gradient.kind = v)),
    el("span.sep"), checkOpt(settings.gradient, "toTransparent", "Foreground to Transparent"), checkOpt(settings.gradient, "reverse", "Reverse"), el("span.label", "Opacity"), spinOpt(settings.gradient, "opacity", "", 1, 100, "%")],
  down(e, p) { this.d = { a: p, b: p }; },
  move(e, p) {
    if (!this.d) return;
    let b = p;
    if (e.shiftKey) { const a = this.d.a, ang = Math.round(Math.atan2(p.y - a.y, p.x - a.x) / (Math.PI / 4)) * (Math.PI / 4), r = Math.hypot(p.x - a.x, p.y - a.y); b = { x: a.x + Math.cos(ang) * r, y: a.y + Math.sin(ang) * r }; }
    this.d.b = b;
  },
  up(e, p, ws) {
    const d = this.d;
    this.d = null;
    if (!d || Math.hypot(d.b.x - d.a.x, d.b.y - d.a.y) < 2 || !canPaint(ws)) return;
    const doc = ws.doc;
    const o = settings.gradient;
    let c1 = ws.colors.fg, c2 = o.toTransparent ? ws.colors.fg + "00" : ws.colors.bg;
    if (o.reverse) [c1, c2] = [c2, c1];
    const gc = canvas(doc.width, doc.height), g = ctx(gc);
    const { a, b } = d;
    const r = Math.hypot(b.x - a.x, b.y - a.y);
    let grad;
    if (o.kind === "radial") grad = g.createRadialGradient(a.x, a.y, 0, a.x, a.y, r);
    else if (o.kind === "angle" && g.createConicGradient) grad = g.createConicGradient(Math.atan2(b.y - a.y, b.x - a.x), a.x, a.y);
    else if (o.kind === "reflected") { grad = g.createLinearGradient(2 * a.x - b.x, 2 * a.y - b.y, b.x, b.y); grad.addColorStop(0, c2); grad.addColorStop(0.5, c1); grad.addColorStop(1, c2); }
    else grad = g.createLinearGradient(a.x, a.y, b.x, b.y);
    if (o.kind !== "reflected") { grad.addColorStop(0, c1); grad.addColorStop(1, c2); }
    g.fillStyle = grad;
    g.fillRect(0, 0, doc.width, doc.height);
    if (doc.selection) { g.globalCompositeOperation = "destination-in"; g.drawImage(doc.selection, 0, 0); }
    const target = doc.editingMask && doc.active.mask ? doc.active.mask : doc.layerOnDoc(doc.active);
    const out = cloneCanvas(target), og = ctx(out);
    og.globalAlpha = o.opacity / 100;
    if (doc.active.lockAlpha) og.globalCompositeOperation = "source-atop";
    og.drawImage(gc, 0, 0);
    if (doc.editingMask && doc.active.mask) doc.update(doc.active.id, { mask: out });
    else doc.setPixels(doc.active.id, out);
    doc.history("Gradient");
  },
  overlay(g, ws, v) {
    if (!this.d) return;
    const a = v.toScreen(this.d.a.x, this.d.a.y), b = v.toScreen(this.d.b.x, this.d.b.y);
    g.save();
    g.strokeStyle = "#fff";
    g.lineWidth = 1.5;
    g.beginPath(); g.moveTo(a.x, a.y); g.lineTo(b.x, b.y); g.stroke();
    g.fillStyle = "#fff";
    for (const q of [a, b]) { g.beginPath(); g.arc(q.x, q.y, 4, 0, Math.PI * 2); g.fill(); }
    g.restore();
  },
});

add({
  id: "bucket", name: "Paint Bucket", icon: "bucket", key: "G", group: "fill", cursor: "crosshair",
  options: () => [el("span.label", "Tolerance"), spinOpt(settings.bucket, "tolerance", "", 0, 255), el("span.label", "Opacity"), spinOpt(settings.bucket, "opacity", "", 1, 100, "%"), checkOpt(settings.bucket, "contiguous", "Contiguous"), checkOpt(settings.bucket, "sampleAll", "All Layers")],
  down(e, p, ws) {
    const doc = ws.doc;
    const x = Math.floor(p.x), y = Math.floor(p.y);
    if (x < 0 || y < 0 || x >= doc.width || y >= doc.height || !canPaint(ws)) return;
    const layerC = doc.layerOnDoc(doc.active);
    const src = settings.bucket.sampleAll ? doc.composite() : layerC;
    const region = selectColor(pixels(src), x, y, settings.bucket.tolerance, settings.bucket.contiguous, true);
    const fill = cloneCanvas(region), fg = ctx(fill);
    fg.globalCompositeOperation = "source-in";
    fg.fillStyle = ws.colors.fg;
    fg.fillRect(0, 0, doc.width, doc.height);
    if (doc.selection) { fg.globalCompositeOperation = "destination-in"; fg.drawImage(doc.selection, 0, 0); }
    const out = cloneCanvas(layerC), og = ctx(out);
    og.globalAlpha = settings.bucket.opacity / 100;
    if (doc.active.lockAlpha) og.globalCompositeOperation = "source-atop";
    og.drawImage(fill, 0, 0);
    doc.setPixels(doc.active.id, out);
    doc.history("Paint Bucket");
  },
});

add({
  id: "text", name: "Type", icon: "text", key: "T", group: "text", cursor: "text",
  options: (ws) => {
    const t = settings.text;
    const sync = () => {
      const l = ws.doc && ws.doc.active;
      if (l && l.type === "text") { ws.doc.update(l.id, { text: { ...l.text, ...pickText(t) } }); ws.doc.history("Edit Text"); }
    };
    return [
      el("select.field", { style: { width: "170px" }, on: { change: (e) => { t.font = e.target.value; sync(); } } }, FONTS.map((f) => el("option", { value: f, selected: t.font === f }, f.split(",")[0]))),
      el("div", { style: { width: "92px" } }, spin({ value: t.size, min: 1, max: 1000, unit: " pt", onChange: (v) => (t.size = v), onCommit: sync }).node),
      el("button.iconbtn", { type: "button", dataset: { tip: "Bold" }, style: { fontWeight: 800 }, on: { click: () => { t.bold = !t.bold; sync(); } } }, "B"),
      el("button.iconbtn", { type: "button", dataset: { tip: "Italic" }, style: { fontStyle: "italic", fontWeight: 600 }, on: { click: () => { t.italic = !t.italic; sync(); } } }, "I"),
      el("button.iconbtn", { type: "button", dataset: { tip: "Underline" }, style: { textDecoration: "underline" }, on: { click: () => { t.underline = !t.underline; sync(); } } }, "U"),
      segmented([{ value: "left", label: "Left" }, { value: "center", label: "Center" }, { value: "right", label: "Right" }], t.align, (v) => { t.align = v; sync(); }),
      el("span.label", "Leading"), el("div", { style: { width: "80px" } }, spin({ value: t.leading, min: 0.5, max: 4, step: 0.05, onChange: (v) => (t.leading = v), onCommit: sync }).node),
      el("span.label", "Tracking"), el("div", { style: { width: "80px" } }, spin({ value: t.tracking, min: -50, max: 200, onChange: (v) => (t.tracking = v), onCommit: sync }).node),
      colorButton(ws.colors.fg, (c) => { ws.setColors(c, null); sync(); }),
    ];
  },
  down(e, p, ws) {
    const doc = ws.doc;
    const hitText = [...doc.layers].reverse().find((l) => l.type === "text" && l.visible && p.x >= l.x && p.y >= l.y && p.x <= l.x + l.canvas.width && p.y <= l.y + l.canvas.height);
    if (hitText) { doc.activeId = hitText.id; doc.changed("layers"); return ws.editText(hitText); }
    const text = { content: "", color: ws.colors.fg, ...pickText(settings.text) };
    const l = newLayer({ name: "Text", type: "text", text, x: Math.round(p.x), y: Math.round(p.y - settings.text.size), canvas: renderText({ ...text, content: " " }) });
    doc.add(l);
    ws.editText(l, true);
  },
});

function pickText(t) {
  return { font: t.font, size: t.size, bold: t.bold, italic: t.italic, underline: t.underline, align: t.align, leading: t.leading, tracking: t.tracking };
}

add({
  id: "shape", name: "Shape", icon: "shape", key: "U", group: "shape", cursor: "crosshair",
  options: (ws) => {
    const s = settings.shape;
    return [segmented([{ value: "rect", label: "Rectangle" }, { value: "ellipse", label: "Ellipse" }, { value: "polygon", label: "Polygon" }, { value: "star", label: "Star" }, { value: "line", label: "Line" }], s.kind, (v) => (s.kind = v)),
      checkOpt(s, "path", "Editable path"), el("span.sep"),
      el("span.sep"), checkOpt(s, "fill", "Fill"), checkOpt(s, "stroke", "Stroke"), el("span.label", "Width"), spinOpt(s, "strokeWidth", "", 0, 200, " px"), el("span.label", "Radius"), spinOpt(s, "radius", "", 0, 1000, " px"), el("span.label", "Sides"), spinOpt(s, "sides", "", 3, 64)];
  },
  down(e, p) { this.d = { a: p, b: p }; },
  move(e, p) {
    if (!this.d) return;
    let b = p;
    if (e.shiftKey) { const a = this.d.a, s = Math.max(Math.abs(p.x - a.x), Math.abs(p.y - a.y)); b = { x: a.x + Math.sign(p.x - a.x || 1) * s, y: a.y + Math.sign(p.y - a.y || 1) * s }; }
    this.d.b = b;
  },
  up(e, p, ws) {
    const d = this.d;
    this.d = null;
    if (!d || (Math.abs(d.b.x - d.a.x) < 2 && Math.abs(d.b.y - d.a.y) < 2)) return;
    const s = settings.shape;
    if (s.path || s.kind === "star") {
      // the shape becomes an editable Bezier path.
      const sp = shapePath(s.kind, d.a.x, d.a.y, d.b.x - d.a.x, d.b.y - d.a.y, { radius: s.radius, sides: s.sides });
      const line = s.kind === "line";
      const path = newPath({ name: s.kind, subpaths: [sp], fill: s.fill && !line ? ws.colors.fg : null, stroke: s.stroke || line ? (s.fill && !line ? ws.colors.bg : ws.colors.fg) : null, width: s.stroke || line ? s.strokeWidth : 0 });
      const r = renderVector({ paths: [path] });
      ws.doc.add(newLayer({ name: { rect: "Rectangle", ellipse: "Ellipse", polygon: "Polygon", star: "Star", line: "Line" }[s.kind], type: "vector", vector: { paths: [path] }, canvas: r.canvas, x: r.x, y: r.y }));
      ws.doc.history("New Shape");
      return;
    }
    const shape = { kind: s.kind, x: d.a.x, y: d.a.y, w: d.b.x - d.a.x, h: d.b.y - d.a.y, fill: s.fill ? ws.colors.fg : null, stroke: s.stroke || s.kind === "line" ? (s.fill && s.kind !== "line" ? ws.colors.bg : ws.colors.fg) : null, strokeWidth: s.stroke || s.kind === "line" ? s.strokeWidth : 0, radius: s.radius, sides: s.sides };
    const c = renderShape(shape);
    const l = newLayer({ name: { rect: "Rectangle", ellipse: "Ellipse", polygon: "Polygon", line: "Line" }[s.kind], type: "shape", shape, canvas: c, x: Math.min(shape.x, shape.x + shape.w) - c.pad, y: Math.min(shape.y, shape.y + shape.h) - c.pad });
    ws.doc.add(l);
    ws.doc.history("New Shape");
  },
  overlay(g, ws, v) {
    if (!this.d) return;
    const a = v.toScreen(this.d.a.x, this.d.a.y), b = v.toScreen(this.d.b.x, this.d.b.y);
    g.save();
    g.strokeStyle = "#3d8bfd";
    g.lineWidth = 1.5;
    g.beginPath();
    const k = settings.shape.kind;
    if (k === "ellipse") g.ellipse((a.x + b.x) / 2, (a.y + b.y) / 2, Math.abs(b.x - a.x) / 2, Math.abs(b.y - a.y) / 2, 0, 0, Math.PI * 2);
    else if (k === "line") { g.moveTo(a.x, a.y); g.lineTo(b.x, b.y); }
    else g.rect(a.x, a.y, b.x - a.x, b.y - a.y);
    g.stroke();
    g.restore();
  },
});

add({
  id: "hand", name: "Hand", icon: "hand", key: "H", group: "view", cursor: "grab",
  options: (ws) => [el("button.btn.small", { type: "button", on: { click: () => ws.zoomTo(1) } }, "100%"), el("button.btn.small", { type: "button", on: { click: () => ws.fit() } }, "Fit Screen"), el("button.btn.small", { type: "button", on: { click: () => ws.fill() } }, "Fill Screen")],
  down(e, p, ws) { this.d = { x: e.clientX, y: e.clientY, vx: ws.view.x, vy: ws.view.y }; },
  move(e, p, ws) { if (!this.d) return; ws.view.x = this.d.vx + (e.clientX - this.d.x); ws.view.y = this.d.vy + (e.clientY - this.d.y); ws.redraw(); },
  up() { this.d = null; },
});

add({
  id: "zoom", name: "Zoom", icon: "zoom", key: "Z", group: "view", cursor: "zoom-in",
  options: (ws) => [el("span.muted", "Click to zoom in, Alt-click to zoom out."), el("button.btn.small", { type: "button", on: { click: () => ws.zoomTo(1) } }, "100%"), el("button.btn.small", { type: "button", on: { click: () => ws.fit() } }, "Fit Screen")],
  down(e, p, ws) { ws.zoomAt(e.altKey ? 1 / 1.5 : 1.5, e.clientX, e.clientY); },
});

add(penTool);
add({ ...convertTool, key: "P" });
add(directTool);

export const GROUPS = ["move", "marquee", "lasso", "wand", "crop", "eyedropper", "-", "heal", "brush", "clone", "eraser", "fill", "dodge", "-", "pen", "text", "shape", "-", "view"];
