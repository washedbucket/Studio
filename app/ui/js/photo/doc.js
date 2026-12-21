// Photo document: layers (pixel, text, shape, fill, adjustment), masks,
// clipping, layer effects, selection and snapshot-based undo history.
//
// Rule: a committed canvas is never drawn into again. Every pixel change
// creates a new canvas, so a history snapshot only copies layer records.

import { canvas, ctx, cloneCanvas, pixels, fromImageData, ADJUSTMENTS, invertMask } from "./imaging.js";

let nextId = 1;

export const BLEND_MODES = [
  ["source-over", "Normal"], "-",
  ["darken", "Darken"], ["multiply", "Multiply"], ["color-burn", "Color Burn"], "-",
  ["lighten", "Lighten"], ["screen", "Screen"], ["color-dodge", "Color Dodge"], ["lighter", "Linear Dodge (Add)"], "-",
  ["overlay", "Overlay"], ["soft-light", "Soft Light"], ["hard-light", "Hard Light"], "-",
  ["difference", "Difference"], ["exclusion", "Exclusion"], "-",
  ["hue", "Hue"], ["saturation", "Saturation"], ["color", "Color"], ["luminosity", "Luminosity"],
];

export function blendName(op) {
  const m = BLEND_MODES.find((b) => b !== "-" && b[0] === op);
  return m ? m[1] : "Normal";
}

export function newLayer(props = {}) {
  const l = {
    name: "Layer",
    type: "pixel",
    canvas: null,
    x: 0,
    y: 0,
    visible: true,
    opacity: 1,
    blend: "source-over",
    lockPixels: false,
    lockPosition: false,
    lockAlpha: false,
    mask: null,
    maskOn: true,
    clip: false,
    effects: {},
    ...props,
  };
  if (l.id == null) l.id = nextId++;
  else nextId = Math.max(nextId, l.id + 1);
  return l;
}

function copyLayer(l) {
  const c = { ...l };
  for (const k of ["text", "shape", "fill", "adjust", "effects", "vector"]) if (l[k]) c[k] = structuredClone(l[k]);
  return c;
}

export function renderText(t) {
  const style = `${t.italic ? "italic " : ""}${t.bold ? "700 " : "400 "}${t.size}px ${t.font}`;
  const probe = ctx(canvas(1, 1));
  probe.font = style;
  if ("letterSpacing" in probe) probe.letterSpacing = (t.tracking || 0) + "px";
  const lines = String(t.content || " ").split("\n");
  const lh = t.size * (t.leading || 1.2);
  const width = Math.ceil(Math.max(1, ...lines.map((l) => probe.measureText(l).width))) + 4;
  const height = Math.ceil(lh * lines.length + t.size * 0.3);
  const c = canvas(width, height), g = ctx(c);
  g.font = style;
  if ("letterSpacing" in g) g.letterSpacing = (t.tracking || 0) + "px";
  g.fillStyle = t.color;
  g.textBaseline = "alphabetic";
  g.textAlign = t.align || "left";
  const ax = t.align === "center" ? width / 2 : t.align === "right" ? width - 2 : 2;
  lines.forEach((line, i) => g.fillText(line, ax, t.size + i * lh));
  if (t.underline) lines.forEach((line, i) => {
    const w = g.measureText(line).width;
    const x0 = t.align === "center" ? ax - w / 2 : t.align === "right" ? ax - w : ax;
    g.fillRect(x0, t.size + i * lh + t.size * 0.12, w, Math.max(1, t.size / 16));
  });
  return c;
}

export function renderShape(s) {
  const pad = Math.ceil((s.strokeWidth || 0) / 2) + 2;
  const w = Math.max(1, Math.abs(s.w)), h = Math.max(1, Math.abs(s.h));
  const c = canvas(w + pad * 2, h + pad * 2), g = ctx(c);
  g.beginPath();
  if (s.kind === "ellipse") g.ellipse(pad + w / 2, pad + h / 2, w / 2, h / 2, 0, 0, Math.PI * 2);
  else if (s.kind === "line") { g.moveTo(pad + (s.w < 0 ? w : 0), pad + (s.h < 0 ? h : 0)); g.lineTo(pad + (s.w < 0 ? 0 : w), pad + (s.h < 0 ? 0 : h)); }
  else if (s.kind === "polygon") {
    const n = s.sides || 6;
    for (let i = 0; i < n; i++) { const a = -Math.PI / 2 + (i / n) * Math.PI * 2; g.lineTo(pad + w / 2 + Math.cos(a) * w / 2, pad + h / 2 + Math.sin(a) * h / 2); }
    g.closePath();
  } else if (g.roundRect) g.roundRect(pad, pad, w, h, s.radius || 0);
  else g.rect(pad, pad, w, h);
  if (s.fill && s.kind !== "line") { g.fillStyle = s.fill; g.fill(); }
  if (s.strokeWidth > 0 || s.kind === "line") { g.strokeStyle = s.stroke || s.fill; g.lineWidth = Math.max(1, s.strokeWidth || 2); g.lineCap = "round"; g.stroke(); }
  c.pad = pad;
  return c;
}

export class Doc {
  constructor(width, height, name = "Untitled") {
    this.width = width;
    this.height = height;
    this.name = name;
    this.path = null;
    this.layers = [];
    this.activeId = null;
    // mask canvas or null
    this.selection = null;
    this.lastSelection = null;
    this.undoStack = [];
    this.redoStack = [];
    this.savedAt = 0;
    this.version = 0;
    this.listeners = new Set();
    // {id, canvas} while a stroke is drawn
    this.live = null;
    this.compositeCache = null;
    this.guides = [];
    this.view = { zoom: 1, x: 0, y: 0, fitted: false };
    this.editingMask = false;
  }

  static blank(width, height, fill = "#ffffff", name) {
    const d = new Doc(width, height, name);
    const c = canvas(width, height);
    if (fill && fill !== "transparent") { const g = ctx(c); g.fillStyle = fill; g.fillRect(0, 0, width, height); }
    const l = newLayer({ name: fill === "transparent" ? "Layer 1" : "Background", canvas: c, lockPosition: fill !== "transparent" });
    d.layers.push(l);
    d.activeId = l.id;
    d.history("New Document", true);
    return d;
  }

  static fromImage(img, name) {
    const w = img.naturalWidth || img.width, h = img.naturalHeight || img.height;
    const d = new Doc(w, h, name);
    const c = canvas(w, h);
    ctx(c).drawImage(img, 0, 0);
    const l = newLayer({ name: "Background", canvas: c });
    d.layers.push(l);
    d.activeId = l.id;
    d.history("Open", true);
    return d;
  }

  on(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  changed(kind = "pixels") {
    this.version++;
    if (kind !== "view" && kind !== "select") this.compositeCache = null;
    for (const fn of this.listeners) fn(kind);
  }

  get active() { return this.layers.find((l) => l.id === this.activeId) || this.layers[this.layers.length - 1]; }
  layer(id) { return this.layers.find((l) => l.id === id); }
  index(id) { return this.layers.findIndex((l) => l.id === id); }
  get dirty() { return this.undoStack.length && this.undoStack[this.undoStack.length - 1].time > this.savedAt; }

  // --- history ---------------------------------------------------------------------
  snapshot() {
    return { width: this.width, height: this.height, layers: this.layers.map(copyLayer), activeId: this.activeId, selection: this.selection };
  }

  restore(s) {
    this.width = s.width;
    this.height = s.height;
    this.layers = s.layers.map(copyLayer);
    this.activeId = s.activeId;
    this.selection = s.selection;
    this.changed("all");
  }

  // Record the current state as a history step (call after a change).
  history(label, initial = false) {
    const step = { label, state: this.snapshot(), time: Date.now() + (initial ? 0 : 1) };
    if (initial) { this.undoStack = [step]; this.savedAt = step.time; }
    else this.undoStack.push(step);
    this.redoStack = [];
    if (this.undoStack.length > 60) this.undoStack.splice(1, 1);
    this.changed("history");
  }

  // Apply `fn` then record a step.
  commit(label, fn) {
    const r = fn();
    this.history(label);
    this.changed("all");
    return r;
  }

  undo() {
    if (this.undoStack.length < 2) return false;
    this.redoStack.push(this.undoStack.pop());
    this.restore(this.undoStack[this.undoStack.length - 1].state);
    this.changed("history");
    return true;
  }

  redo() {
    const s = this.redoStack.pop();
    if (!s) return false;
    this.undoStack.push(s);
    this.restore(s.state);
    this.changed("history");
    return true;
  }

  jump(i) {
    while (this.undoStack.length - 1 > i) this.redoStack.push(this.undoStack.pop());
    while (this.undoStack.length - 1 < i && this.redoStack.length) this.undoStack.push(this.redoStack.pop());
    this.restore(this.undoStack[this.undoStack.length - 1].state);
    this.changed("history");
  }

  // --- layer edits (copy-on-write) -----------------------------------------------------
  update(id, props) {
    const i = this.index(id);
    if (i < 0) return;
    const old = this.layers[i];
    this.layers[i] = { ...copyLayer(old), ...props };
    // Moving a vector layer moves its paths (the canvas offset follows them).
    if (old.type === "vector" && !props.vector && (props.x != null || props.y != null)) {
      const dx = (props.x ?? old.x) - old.x, dy = (props.y ?? old.y) - old.y;
      for (const p of this.layers[i].vector.paths) for (const sp of p.subpaths) for (const n of sp.nodes) { n.x += dx; n.y += dy; n.ix += dx; n.iy += dy; n.ox += dx; n.oy += dy; }
    }
    if (props.text) this.layers[i].canvas = renderText(this.layers[i].text);
    if (props.shape) {
      const c = renderShape(this.layers[i].shape);
      this.layers[i].canvas = c;
      this.layers[i].x = Math.min(this.layers[i].shape.x, this.layers[i].shape.x + this.layers[i].shape.w) - c.pad;
      this.layers[i].y = Math.min(this.layers[i].shape.y, this.layers[i].shape.y + this.layers[i].shape.h) - c.pad;
    }
    this.changed("all");
  }

  add(layer, above = this.activeId) {
    const i = this.index(above);
    this.layers.splice(i < 0 ? this.layers.length : i + 1, 0, layer);
    this.activeId = layer.id;
    this.changed("all");
    return layer;
  }

  remove(id) {
    if (this.layers.length <= 1) return;
    const i = this.index(id);
    this.layers.splice(i, 1);
    this.activeId = (this.layers[Math.max(0, i - 1)] || this.layers[0]).id;
    this.changed("all");
  }

  move(id, toIndex) {
    const i = this.index(id);
    const [l] = this.layers.splice(i, 1);
    this.layers.splice(Math.max(0, Math.min(this.layers.length, toIndex)), 0, l);
    this.changed("all");
  }

  // Layer pixels placed on a document-size canvas.
  layerOnDoc(l) {
    const c = canvas(this.width, this.height);
    if (l.canvas) ctx(c).drawImage(l.canvas, l.x, l.y);
    return c;
  }

  // Replace a pixel layer's pixels with a document-size canvas (resets offset).
  setPixels(id, c, keepOffset = false) {
    const l = this.layer(id);
    this.update(id, { canvas: c, ...(keepOffset ? {} : { x: 0, y: 0 }), ...(l.type !== "pixel" ? { type: "pixel", text: null, shape: null } : {}) });
  }

  rasterize(id) {
    const l = this.layer(id);
    if (!l || l.type === "pixel") return;
    if (l.type === "fill") {
      const c = canvas(this.width, this.height), g = ctx(c);
      g.fillStyle = l.fill.color;
      g.fillRect(0, 0, this.width, this.height);
      this.update(id, { type: "pixel", canvas: c, fill: null, x: 0, y: 0 });
    } else if (l.type !== "adjustment") this.update(id, { type: "pixel", text: null, shape: null, vector: null });
  }

  // Apply an ImageData operation to the active pixel layer (inside the selection).
  filterActive(fn) {
    const l = this.active;
    if (!l || l.type === "adjustment") return false;
    if (l.type !== "pixel") this.rasterize(l.id);
    const layer = this.active;
    if (layer.lockPixels) return false;
    const target = this.editingMask && layer.mask ? layer.mask : this.layerOnDoc(layer);
    const result = fromImageData(fn(pixels(target)));
    let finalC = result;
    if (this.selection) {
      finalC = cloneCanvas(target);
      const g = ctx(finalC);
      const sel = canvas(this.width, this.height), sg = ctx(sel);
      sg.drawImage(result, 0, 0);
      sg.globalCompositeOperation = "destination-in";
      sg.drawImage(this.selection, 0, 0);
      g.globalCompositeOperation = "destination-out";
      g.drawImage(this.selection, 0, 0);
      g.globalCompositeOperation = "source-over";
      g.drawImage(sel, 0, 0);
    }
    if (this.editingMask && layer.mask) this.update(layer.id, { mask: finalC });
    else this.setPixels(layer.id, finalC);
    return true;
  }

  // --- compositing ----------------------------------------------------------------------
  composite(options = {}) {
    if (this.compositeCache && !options.fresh && !this.live) return this.compositeCache;
    const out = canvas(this.width, this.height), g = ctx(out);
    // base layer canvas for clipping groups
    let below = null;
    for (let i = 0; i < this.layers.length; i++) {
      const l = this.layers[i];
      if (!l.visible) { if (!l.clip) below = null; continue; }
      if (l.type === "adjustment") {
        this.applyAdjustment(out, this.live && this.live.id === l.id && this.live.mask ? { ...l, mask: this.live.mask } : l);
        continue;
      }
      const live = this.live && this.live.id === l.id ? this.live : null;
      const src = live && live.canvas;
      const view = live && live.mask ? { ...l, mask: live.mask } : l;
      let layerC = this.renderLayer(view, src);
      if (l.clip && below) {
        const t = cloneCanvas(layerC), tg = ctx(t);
        tg.globalCompositeOperation = "destination-in";
        tg.drawImage(below, 0, 0);
        layerC = t;
      } else if (!l.clip) below = this.renderLayer(view, src, true);
      g.globalAlpha = l.opacity;
      g.globalCompositeOperation = l.blend;
      g.drawImage(layerC, 0, 0);
      g.globalAlpha = 1;
      g.globalCompositeOperation = "source-over";
    }
    if (!this.live) this.compositeCache = out;
    return out;
  }

  // A layer with mask and effects on a document-size canvas.
  renderLayer(l, override, shapeOnly = false) {
    const c = canvas(this.width, this.height), g = ctx(c);
    if (l.type === "fill") {
      g.fillStyle = l.fill.color;
      g.fillRect(0, 0, this.width, this.height);
    } else if (override) g.drawImage(override, 0, 0);
    else if (l.canvas) g.drawImage(l.canvas, l.x, l.y);
    if (l.mask && l.maskOn) {
      g.globalCompositeOperation = "destination-in";
      g.drawImage(maskAsAlpha(l.mask), 0, 0);
      g.globalCompositeOperation = "source-over";
    }
    if (shapeOnly) return c;
    const fx = l.effects || {};
    if (!fx.shadow && !fx.stroke && !fx.glow) return c;
    const out = canvas(this.width, this.height), o = ctx(out);
    if (fx.shadow && fx.shadow.on) {
      const s = fx.shadow;
      o.save();
      o.shadowColor = hexA(s.color, s.opacity / 100);
      o.shadowBlur = s.size;
      const a = (s.angle * Math.PI) / 180;
      o.shadowOffsetX = Math.cos(a) * s.distance + 10000;
      o.shadowOffsetY = -Math.sin(a) * s.distance;
      o.drawImage(c, -10000, 0);
      o.restore();
    }
    if (fx.glow && fx.glow.on) {
      o.save();
      o.shadowColor = hexA(fx.glow.color, fx.glow.opacity / 100);
      o.shadowBlur = fx.glow.size;
      o.shadowOffsetX = 10000;
      for (let k = 0; k < 2; k++) o.drawImage(c, -10000, 0);
      o.restore();
    }
    if (fx.stroke && fx.stroke.on) {
      const st = fx.stroke;
      const sil = canvas(this.width, this.height), sg = ctx(sil);
      sg.drawImage(c, 0, 0);
      sg.globalCompositeOperation = "source-in";
      sg.fillStyle = st.color;
      sg.fillRect(0, 0, this.width, this.height);
      const n = Math.max(12, Math.ceil(st.size * 3));
      for (let k = 0; k < n; k++) {
        const a = (k / n) * Math.PI * 2;
        o.drawImage(sil, Math.cos(a) * st.size, Math.sin(a) * st.size);
      }
    }
    o.drawImage(c, 0, 0);
    return out;
  }

  applyAdjustment(target, l) {
    const def = ADJUSTMENTS[l.adjust.kind];
    if (!def) return;
    const g = ctx(target);
    const img = g.getImageData(0, 0, this.width, this.height);
    const adjusted = fromImageData(def.apply(img, l.adjust.params));
    // Keep the original alpha (adjustments change colour only).
    const ac = ctx(adjusted);
    ac.globalCompositeOperation = "destination-in";
    ac.drawImage(target, 0, 0);
    if (l.mask && l.maskOn) {
      ac.globalCompositeOperation = "destination-in";
      ac.drawImage(maskAsAlpha(l.mask), 0, 0);
    }
    g.globalAlpha = l.opacity;
    g.globalCompositeOperation = l.blend;
    g.drawImage(adjusted, 0, 0);
    g.globalAlpha = 1;
    g.globalCompositeOperation = "source-over";
  }

  // Flattened pixels of everything (for export and "sample all layers").
  flattened(background) {
    const c = canvas(this.width, this.height), g = ctx(c);
    if (background) { g.fillStyle = background; g.fillRect(0, 0, this.width, this.height); }
    g.drawImage(this.composite(), 0, 0);
    return c;
  }

  // --- selection helpers ----------------------------------------------------------------
  setSelection(mask, label = "Selection") {
    if (this.selection) this.lastSelection = this.selection;
    this.selection = mask;
    this.history(label);
    this.changed("select");
  }

  selectAll() {
    const c = canvas(this.width, this.height), g = ctx(c);
    g.fillStyle = "#fff";
    g.fillRect(0, 0, this.width, this.height);
    this.setSelection(c, "Select All");
  }

  invertSelection() {
    this.setSelection(invertMask(this.selection, this.width, this.height), "Inverse");
  }
}

// Masks are greyscale (white = visible). Convert to an alpha mask for compositing.
const alphaCache = new WeakMap();
export function maskAsAlpha(mask) {
  let a = alphaCache.get(mask);
  if (a) return a;
  const img = pixels(mask), d = img.data;
  for (let i = 0; i < d.length; i += 4) { const v = (d[i] * d[i + 3]) / 255; d[i] = d[i + 1] = d[i + 2] = 255; d[i + 3] = v; }
  a = fromImageData(img);
  alphaCache.set(mask, a);
  return a;
}

export function newMask(w, h, white = true) {
  const c = canvas(w, h), g = ctx(c);
  g.fillStyle = white ? "#fff" : "#000";
  g.fillRect(0, 0, w, h);
  return c;
}

// Greyscale mask from a selection (alpha) mask.
export function maskFromSelection(sel, w, h) {
  const c = newMask(w, h, false), g = ctx(c);
  const white = canvas(w, h), wg = ctx(white);
  wg.drawImage(sel, 0, 0);
  wg.globalCompositeOperation = "source-in";
  wg.fillStyle = "#fff";
  wg.fillRect(0, 0, w, h);
  g.drawImage(white, 0, 0);
  return c;
}

function hexA(hex, a) {
  const n = parseInt(hex.slice(1, 7), 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
}
