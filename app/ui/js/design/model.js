// Design documents: pages of nodes (frames, groups,
// rectangles, ellipses, lines, text, images, components and instances),
// auto layout, prototype links, and snapshot undo history.

let nextId = 1;
export const newId = () => "n" + (nextId++).toString(36);

export const FRAME_PRESETS = [
  ["iPhone 15", 393, 852], ["iPhone 15 Pro Max", 430, 932], ["Android", 412, 917], ["iPad", 820, 1180],
  ["Desktop", 1440, 1024], ["MacBook", 1512, 982], ["Web 1280", 1280, 832],
  ["A4", 595, 842], ["A5", 420, 595], ["A3", 842, 1191], ["Letter", 612, 792], ["Legal", 612, 1008], ["Business card", 252, 144], ["Poster 18×24", 1296, 1728], ["Instagram post", 1080, 1080], ["Instagram story", 1080, 1920], ["Slide 16:9", 1920, 1080],
];

export const FONTS = ["Cascade Sans, system-ui, sans-serif", "SF Pro Display, -apple-system, sans-serif", "Helvetica Neue, Arial, sans-serif", "Georgia, serif", "Times New Roman, serif", "Menlo, monospace", "Avenir Next, sans-serif", "Futura, sans-serif"];

// A node with sensible defaults for its type.
export function makeNode(type, props = {}) {
  const base = { id: newId(), type, name: type[0].toUpperCase() + type.slice(1), x: 0, y: 0, w: 100, h: 100, rotation: 0, opacity: 1, visible: true, locked: false, fills: [], strokes: [], strokeWidth: 1, radius: 0, effects: [], blend: "normal" };
  const byType = {
    frame: { name: "Frame", fills: [{ type: "solid", color: "#ffffff", opacity: 1 }], children: [], clip: true, layout: null, sizing: { w: "fixed", h: "fixed" } },
    group: { name: "Group", children: [] },
    component: { name: "Component", fills: [{ type: "solid", color: "#ffffff", opacity: 1 }], children: [], clip: true, layout: null, sizing: { w: "fixed", h: "fixed" } },
    instance: { name: "Instance", master: null, overrides: {} },
    rect: { name: "Rectangle", fills: [{ type: "solid", color: "#d9d9d9", opacity: 1 }] },
    ellipse: { name: "Ellipse", fills: [{ type: "solid", color: "#d9d9d9", opacity: 1 }] },
    line: { name: "Line", h: 0, strokes: [{ type: "solid", color: "#000000", opacity: 1 }] },
    text: { name: "Text", w: 120, h: 24, text: "Text", font: FONTS[0], size: 16, weight: 400, lineHeight: 1.3, letterSpacing: 0, align: "left", italic: false, decoration: "none", fills: [{ type: "solid", color: "#000000", opacity: 1 }], autoWidth: true },
    image: { name: "Image", src: null, fit: "cover" },
  };
  return { ...base, ...(byType[type] || {}), ...props };
}

export const isContainer = (n) => n && (n.type === "frame" || n.type === "group" || n.type === "component");

export class DesignDoc {
  constructor(name = "Untitled") {
    this.name = name;
    this.path = null;
    const page = { id: newId(), name: "Page 1", children: [], bg: "#1e1e1e" };
    this.pages = [page];
    this.pageId = page.id;
    this.undoStack = [];
    this.redoStack = [];
    this.savedAt = 0;
    this.listeners = new Set();
    this.history("New", true);
  }

  on(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  changed(kind = "edit") { for (const fn of this.listeners) fn(kind); }

  get page() { return this.pages.find((p) => p.id === this.pageId) || this.pages[0]; }

  // --- history --------------------------------------------------------------------------
  snapshot() { return JSON.stringify({ pages: this.pages, pageId: this.pageId }); }
  restore(s) { const o = JSON.parse(s); this.pages = o.pages; this.pageId = o.pageId; this.changed("all"); }
  history(label, initial) {
    const step = { label, state: this.snapshot(), time: Date.now() + (initial ? 0 : 1) };
    if (initial) { this.undoStack = [step]; this.savedAt = step.time; } else this.undoStack.push(step);
    this.redoStack = [];
    if (this.undoStack.length > 300) this.undoStack.splice(1, 1);
    this.changed("history");
  }
  undo() { if (this.undoStack.length < 2) return; this.redoStack.push(this.undoStack.pop()); this.restore(this.undoStack[this.undoStack.length - 1].state); }
  redo() { const s = this.redoStack.pop(); if (!s) return; this.undoStack.push(s); this.restore(s.state); }
  get dirty() { return this.undoStack[this.undoStack.length - 1].time > this.savedAt; }

  *walk(list = this.page.children, parent = null) {
    // --- tree ----------------------------------------------------------------------------------
    for (const n of list) {
      yield [n, parent];
      if (n.children) yield* this.walk(n.children, n);
    }
  }

  *walkAll() {
    for (const p of this.pages) yield* this.walk(p.children, null);
  }

  find(id) {
    for (const [n] of this.walkAll()) if (n.id === id) return n;
    return null;
  }

  parentOf(id) {
    for (const p of this.pages) for (const [n, parent] of this.walk(p.children, null)) if (n.id === id) return parent || p;
    return null;
  }

  // The chain from the page's top level down to the node.
  ancestors(id) {
    const chain = [];
    let cur = this.find(id);
    while (cur) {
      chain.unshift(cur);
      const p = this.parentOf(cur.id);
      cur = p && p.type ? p : null;
    }
    return chain;
  }

  listOf(parent) { return parent.children; }

  remove(ids) {
    const set = new Set(ids);
    const prune = (list) => list.filter((n) => !set.has(n.id)).map((n) => (n.children ? Object.assign(n, { children: prune(n.children) }) : n));
    for (const p of this.pages) p.children = prune(p.children);
  }

  // Insert nodes into a parent (page or container) at an index (default: on top).
  insert(parent, nodes, index = parent.children.length) {
    parent.children.splice(index, 0, ...nodes);
  }

  components() {
    const out = [];
    for (const [n] of this.walkAll()) if (n.type === "component") out.push(n);
    return out;
  }

  // Top-level frames of the current page (prototype targets).
  frames() {
    return this.page.children.filter((n) => n.type === "frame" || n.type === "component");
  }

  toJSON() { return { format: "cascadedesign", version: 1, name: this.name, pages: this.pages, pageId: this.pageId }; }

  static fromJSON(o) {
    const d = new DesignDoc(o.name || "Untitled");
    d.pages = o.pages;
    d.pageId = o.pageId || o.pages[0].id;
    let max = 0;
    for (const [n] of d.walkAll()) { const k = parseInt(String(n.id).slice(1), 36); if (k > max) max = k; }
    for (const p of d.pages) { const k = parseInt(String(p.id).slice(1), 36); if (k > max) max = k; }
    nextId = Math.max(nextId, max + 1);
    d.history("Open", true);
    return d;
  }
}

// Deep copy with fresh ids (paste, duplicate, detach).
export function cloneTree(n) {
  const c = structuredClone(n);
  const map = new Map();
  const re = (x) => { const old = x.id; x.id = newId(); map.set(old, x.id); if (x.children) x.children.forEach(re); };
  re(c);
  return c;
}

// --- AI design schema ------------------------------------------------------------------------------
export const AI_SCHEMA = `You design user interfaces as JSON for a design editor. Answer with one JSON object and nothing else.
A node is {"type": "frame" | "rect" | "ellipse" | "text" | "line", "name": "…", and fields}.
Common fields: "w", "h" (pixels), "fill": "#rrggbb", "radius": px, "stroke": "#rrggbb", "strokeWidth": px, "opacity": 0-1, "shadow": true.
A frame holds "children": [nodes] and lays them out with "layout": {"dir": "row" | "column", "gap": px, "pad": px or [top, right, bottom, left], "align": "start" | "center" | "end" | "stretch", "justify": "start" | "center" | "end" | "between"}. Give frames with layout "w" or "fill": true to stretch to the parent's width; omit "h" to fit the content.
Text: {"type": "text", "text": "…", "size": px, "weight": 400-800, "color": "#rrggbb", "align": "left" | "center" | "right", "fill": true to take the full width}.
Use real copy (no lorem ipsum), a clear hierarchy, 8 px spacing steps, rounded cards, and accessible contrast. The root is a frame with the requested device size.`;

const hex = (c, d) => (typeof c === "string" && /^#[0-9a-f]{3,8}$/i.test(c.trim()) ? c.trim() : d);
const numOr = (v, d) => (typeof v === "number" && isFinite(v) ? v : d);

// Turn the compact AI JSON into editor nodes.
export function fromAI(j, depth = 0) {
  if (!j || typeof j !== "object" || depth > 12) return null;
  const type = ["frame", "rect", "ellipse", "text", "line", "group"].includes(j.type) ? j.type : j.children ? "frame" : "rect";
  const n = makeNode(type === "group" ? "frame" : type, { name: String(j.name || (type === "text" ? String(j.text || "Text").slice(0, 30) : type)).slice(0, 60) });
  if (type === "text") {
    n.text = String(j.text ?? "Text");
    n.size = numOr(j.size, 16);
    n.weight = numOr(j.weight, 400);
    n.align = ["left", "center", "right"].includes(j.align) ? j.align : "left";
    n.fills = [{ type: "solid", color: hex(j.color || j.fill, "#111111"), opacity: 1 }];
    n.lineHeight = numOr(j.lineHeight, 1.3);
    n.autoWidth = !j.fill && !j.w;
    n.w = numOr(j.w, 200);
    n.h = Math.round(n.size * n.lineHeight);
    if (j.fill === true) n.sizing = { w: "fill", h: "hug" };
    return n;
  }
  n.w = numOr(j.w, type === "frame" ? 360 : 100);
  n.h = numOr(j.h, type === "frame" ? 200 : type === "line" ? 0 : 100);
  n.radius = numOr(j.radius, 0);
  n.opacity = numOr(j.opacity, 1);
  const fill = hex(j.fill, type === "frame" ? null : "#d9d9d9");
  n.fills = fill ? [{ type: "solid", color: fill, opacity: 1 }] : [];
  if (j.stroke) { n.strokes = [{ type: "solid", color: hex(j.stroke, "#000000"), opacity: 1 }]; n.strokeWidth = numOr(j.strokeWidth, 1); }
  if (type === "line") { n.strokes = [{ type: "solid", color: hex(j.stroke || j.fill, "#cccccc"), opacity: 1 }]; n.strokeWidth = numOr(j.strokeWidth, 1); }
  if (j.shadow) n.effects = [{ type: "drop", x: 0, y: 4, blur: 16, spread: 0, color: "#00000026" }];
  if (type === "frame") {
    n.clip = false;
    const L = j.layout;
    if (L || Array.isArray(j.children)) {
      const pad = Array.isArray(L && L.pad) ? L.pad.map((v) => numOr(v, 0)) : [numOr(L && L.pad, 0), numOr(L && L.pad, 0), numOr(L && L.pad, 0), numOr(L && L.pad, 0)];
      n.layout = { dir: L && L.dir === "row" ? "row" : "column", gap: numOr(L && L.gap, 8), pad: pad.length === 2 ? [pad[0], pad[1], pad[0], pad[1]] : pad.length === 4 ? pad : [pad[0], pad[0], pad[0], pad[0]], align: (L && L.align) || "start", justify: (L && L.justify) || "start", wrap: false };
    }
    n.sizing = { w: j.fill === true ? "fill" : j.w ? "fixed" : depth === 0 ? "fixed" : "hug", h: j.h ? "fixed" : depth === 0 ? "fixed" : "hug" };
    n.children = (Array.isArray(j.children) ? j.children : []).map((c) => fromAI(c, depth + 1)).filter(Boolean).slice(0, 200);
  }
  return n;
}

// The JSON object in a model's answer (inside a code fence or the outermost braces).
export function jsonIn(text) {
  const t = text.replace(/```(?:json)?/g, "");
  const a = t.indexOf("{"), b = t.lastIndexOf("}");
  if (a < 0 || b <= a) return null;
  try { return JSON.parse(t.slice(a, b + 1)); } catch { return null; }
}
