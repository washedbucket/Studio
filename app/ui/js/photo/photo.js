// Photo workspace: tools on the left, options bar on top,
// document tabs over the canvas, Color / Properties / Layers / History /
// Navigator / Info panels on the right.

import { el, clear, iconButton, spin, toggle, segmented, propRow, section, colorButton, pickColor, showMenu, contextMenu, sheet, prompt, confirm, toast, errorToast, store, save, clamp, keyLabel, isTyping, hexToRgb, rgbToHex, rgbToHsv, hsvToRgb, debounce, formatBytes } from "../ui.js";
import { icon } from "../icons.js";
import { split, dock } from "../dock.js";
import { register, registerAll, item, run } from "../commands.js";
import { choose, addRecent } from "../files.js";
import { fs, native } from "../bridge.js";
import * as recovery from "../recovery.js";
import { withExtensions } from "../app.js";
import { Doc, newLayer, BLEND_MODES, blendName, newMask, maskFromSelection, maskAsAlpha, renderText } from "./doc.js";
import { readPsd } from "./psd.js";
import * as im from "./imaging.js";
import { canvas, ctx, cloneCanvas, pixels, fromImageData, ADJUSTMENTS } from "./imaging.js";
import { TOOLS, GROUPS, settings as toolSettings, pick } from "./tools.js";
import * as dlg from "./dialogs.js";
import * as vec from "./vector.js";
import { developPanel } from "./develop.js";

// The three apps built on this workspace show different tools and panels.
const PROFILES = {
  raster: { groups: GROUPS, tool: "brush", panel: "properties" },
  vector: { groups: ["move", "-", "pen", "shape", "text", "-", "eyedropper", "fill", "-", "view"], tool: "pen", panel: "properties" },
  develop: { groups: ["crop", "heal", "clone", "eyedropper", "-", "view"], tool: "crop", panel: "develop" },
};
let profile = "raster";
let develop = null;

const ws = {
  id: "photo",
  title: "Photo",
  docs: [],
  doc: null,
  tool: null,
  colors: store("photo:colors", { fg: "#000000", bg: "#ffffff" }),
  view: { zoom: 1, x: 0, y: 0 },
  showGrid: false,
  showPixelGrid: true,
  showRulers: store("photo:rulers", true),
  snap: true,
  clipboard: null,
};

let root, viewport, view, optionsBar, tabsBar, toolstrip, emptyState, rulerH, rulerV;
let panels = {};
let pointer = null;
let antsEdges = null, antsFor = null;
// free transform state
let ft = null;
let spaceHand = false;
let ctxRef = null;

// --- coordinates & view -----------------------------------------------------------
ws.toDoc = (e) => {
  const r = view.getBoundingClientRect();
  return { x: (e.clientX - r.left - ws.view.x) / ws.view.zoom, y: (e.clientY - r.top - ws.view.y) / ws.view.zoom };
};
const viewApi = { toScreen: (x, y) => ({ x: x * ws.view.zoom + ws.view.x, y: y * ws.view.zoom + ws.view.y }) };

function syncView() {
  if (ws.doc) ws.doc.view = { ...ws.view };
}

ws.fit = () => {
  if (!ws.doc) return;
  const w = viewport.clientWidth - 40, h = viewport.clientHeight - 40;
  const z = Math.min(1, w / ws.doc.width, h / ws.doc.height);
  ws.view.zoom = Math.max(0.01, z);
  center();
};
ws.fill = () => {
  if (!ws.doc) return;
  ws.view.zoom = Math.max(viewport.clientWidth / ws.doc.width, viewport.clientHeight / ws.doc.height);
  center();
};
function center() {
  ws.view.x = Math.round((viewport.clientWidth - ws.doc.width * ws.view.zoom) / 2);
  ws.view.y = Math.round((viewport.clientHeight - ws.doc.height * ws.view.zoom) / 2);
  syncView();
  ws.redraw();
}
ws.zoomTo = (z) => {
  if (!ws.doc) return;
  const r = view.getBoundingClientRect();
  ws.zoomAt(z / ws.view.zoom, r.left + r.width / 2, r.top + r.height / 2);
};
ws.zoomAt = (factor, cx, cy) => {
  const r = view.getBoundingClientRect();
  const z = clamp(ws.view.zoom * factor, 0.01, 64);
  const px = cx - r.left, py = cy - r.top;
  ws.view.x = px - ((px - ws.view.x) * z) / ws.view.zoom;
  ws.view.y = py - ((py - ws.view.y) * z) / ws.view.zoom;
  ws.view.zoom = z;
  syncView();
  ws.redraw();
  status();
};

let frame = 0;
ws.redraw = () => {
  if (!frame) frame = requestAnimationFrame(draw);
};

let checker = null;
function draw() {
  frame = 0;
  const dpr = devicePixelRatio || 1;
  const W = viewport.clientWidth, H = viewport.clientHeight;
  if (view.width !== Math.round(W * dpr) || view.height !== Math.round(H * dpr)) {
    view.width = Math.round(W * dpr);
    view.height = Math.round(H * dpr);
    view.style.width = W + "px";
    view.style.height = H + "px";
  }
  const g = view.getContext("2d");
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, W, H);
  const doc = ws.doc;
  emptyState.hidden = !!doc;
  if (!doc) { drawRulers(); return; }
  const z = ws.view.zoom;
  const x = ws.view.x, y = ws.view.y, w = doc.width * z, h = doc.height * z;
  // Document shadow and transparency checkerboard.
  g.save();
  g.shadowColor = "rgba(0,0,0,0.45)";
  g.shadowBlur = 18;
  g.fillStyle = "#fff";
  g.fillRect(x, y, w, h);
  g.restore();
  if (!checker) {
    const c = canvas(16, 16), cg = ctx(c);
    cg.fillStyle = "#ffffff"; cg.fillRect(0, 0, 16, 16);
    cg.fillStyle = "#cccccc"; cg.fillRect(0, 0, 8, 8); cg.fillRect(8, 8, 8, 8);
    checker = g.createPattern(c, "repeat");
  }
  g.save();
  g.beginPath();
  g.rect(x, y, w, h);
  g.clip();
  g.fillStyle = checker;
  g.fillRect(x, y, w, h);
  g.imageSmoothingEnabled = z < 2;
  g.imageSmoothingQuality = "high";
  g.drawImage(doc.composite(), x, y, w, h);
  if (ft) drawTransformPreview(g);
  // Pixel grid when zoomed in.
  if (ws.showPixelGrid && z >= 10) {
    g.strokeStyle = "rgba(128,128,128,0.35)";
    g.lineWidth = 1;
    g.beginPath();
    const x0 = Math.max(0, Math.floor(-x / z)), x1 = Math.min(doc.width, Math.ceil((W - x) / z));
    const y0 = Math.max(0, Math.floor(-y / z)), y1 = Math.min(doc.height, Math.ceil((H - y) / z));
    for (let i = x0; i <= x1; i++) { g.moveTo(Math.round(x + i * z) + 0.5, y + y0 * z); g.lineTo(Math.round(x + i * z) + 0.5, y + y1 * z); }
    for (let j = y0; j <= y1; j++) { g.moveTo(x + x0 * z, Math.round(y + j * z) + 0.5); g.lineTo(x + x1 * z, Math.round(y + j * z) + 0.5); }
    g.stroke();
  }
  if (ws.showGrid) {
    const step = store("photo:gridStep", 64) * z;
    g.strokeStyle = "rgba(61,139,253,0.35)";
    g.beginPath();
    for (let gx = x; gx <= x + w; gx += step) { g.moveTo(Math.round(gx) + 0.5, y); g.lineTo(Math.round(gx) + 0.5, y + h); }
    for (let gy = y; gy <= y + h; gy += step) { g.moveTo(x, Math.round(gy) + 0.5); g.lineTo(x + w, Math.round(gy) + 0.5); }
    g.stroke();
  }
  g.restore();
  // Guides.
  g.save();
  g.strokeStyle = "#00e5ff";
  g.lineWidth = 1;
  for (const gd of doc.guides) {
    g.beginPath();
    if (gd.axis === "x") { const sx = Math.round(x + gd.pos * z) + 0.5; g.moveTo(sx, 0); g.lineTo(sx, H); }
    else { const sy = Math.round(y + gd.pos * z) + 0.5; g.moveTo(0, sy); g.lineTo(W, sy); }
    g.stroke();
  }
  g.restore();
  drawAnts(g);
  if (ws.tool && ws.tool.overlay) ws.tool.overlay(g, ws, viewApi);
  if (ft) drawTransformHandles(g);
  // Brush cursor.
  if (pointer && ws.tool && ws.tool.brushCursor && !spaceHand) {
    const o = toolSettings[{ brush: "brush", pencil: "brush", eraser: "eraser", clone: "clone", heal: "heal", dodge: "dodge" }[ws.tool.id]];
    const s = viewApi.toScreen(pointer.x, pointer.y);
    const r = Math.max(1.5, (o.size * z) / 2);
    g.save();
    g.lineWidth = 1;
    g.strokeStyle = "rgba(0,0,0,0.8)";
    g.beginPath(); g.arc(s.x, s.y, r, 0, Math.PI * 2); g.stroke();
    g.strokeStyle = "rgba(255,255,255,0.9)";
    g.beginPath(); g.arc(s.x, s.y, r + 1, 0, Math.PI * 2); g.stroke();
    if (r < 4) { g.beginPath(); g.moveTo(s.x - 6, s.y); g.lineTo(s.x + 6, s.y); g.moveTo(s.x, s.y - 6); g.lineTo(s.x, s.y + 6); g.stroke(); }
    g.restore();
  }
  drawRulers();
  if (doc.selection || ft) antsTimer();
}

let antsPhase = 0, antsTick = 0;
function antsTimer() {
  clearTimeout(antsTick);
  antsTick = setTimeout(() => { antsPhase = (antsPhase + 1) % 8; ws.redraw(); }, 140);
}

let stripe = null;
function drawAnts(g) {
  const doc = ws.doc;
  if (!doc.selection || ws.hideEdges) return;
  if (antsFor !== doc.selection) { antsEdges = im.maskEdges(doc.selection); antsFor = doc.selection; }
  const z = ws.view.zoom;
  const W = viewport.clientWidth, H = viewport.clientHeight;
  const tmp = canvas(W, H), tg = ctx(tmp);
  tg.imageSmoothingEnabled = z < 1;
  tg.drawImage(antsEdges, ws.view.x, ws.view.y, doc.width * z, doc.height * z);
  if (z >= 2) {
    // Edge pixels become squares when zoomed in; keep just their outline.
    tg.globalCompositeOperation = "source-in";
  }
  if (!stripe || stripe.phase !== antsPhase) {
    const p = canvas(8, 8), pg = ctx(p);
    pg.fillStyle = "#fff"; pg.fillRect(0, 0, 8, 8);
    pg.fillStyle = "#000";
    for (let i = -8; i < 16; i += 8) { pg.beginPath(); pg.moveTo(i + antsPhase, 0); pg.lineTo(i + antsPhase + 4, 0); pg.lineTo(i + antsPhase - 4, 8); pg.lineTo(i + antsPhase - 8, 8); pg.fill(); }
    stripe = { phase: antsPhase, pattern: tg.createPattern(p, "repeat") };
  }
  tg.globalCompositeOperation = "source-in";
  tg.fillStyle = stripe.pattern;
  tg.fillRect(0, 0, W, H);
  g.drawImage(tmp, 0, 0);
}

function drawRulers() {
  for (const [r, axis] of [[rulerH, "x"], [rulerV, "y"]]) {
    r.hidden = !ws.showRulers || !ws.doc;
    if (r.hidden) continue;
    const dpr = devicePixelRatio || 1;
    const len = axis === "x" ? viewport.clientWidth : viewport.clientHeight;
    const cw = axis === "x" ? len : 18, ch = axis === "x" ? 18 : len;
    if (r.width !== cw * dpr || r.height !== ch * dpr) { r.width = cw * dpr; r.height = ch * dpr; r.style.width = cw + "px"; r.style.height = ch + "px"; }
    const g = r.getContext("2d");
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    const cs = getComputedStyle(document.documentElement);
    g.fillStyle = cs.getPropertyValue("--panel");
    g.fillRect(0, 0, cw, ch);
    g.fillStyle = g.strokeStyle = cs.getPropertyValue("--text-3");
    g.font = "9px " + cs.getPropertyValue("--mono");
    const z = ws.view.zoom, off = axis === "x" ? ws.view.x : ws.view.y;
    const steps = [1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000];
    const step = steps.find((s) => s * z >= 50) || 10000;
    const start = Math.floor(-off / z / step) * step;
    g.beginPath();
    for (let v = start; v * z + off < len; v += step / 5) {
      const p = Math.round(v * z + off) + 0.5;
      const major = Math.abs(v % step) < 1e-6;
      if (axis === "x") { g.moveTo(p, major ? 0 : 12); g.lineTo(p, 18); if (major) g.fillText(String(Math.round(v)), p + 3, 9); }
      else { g.moveTo(major ? 0 : 12, p); g.lineTo(18, p); if (major) { g.save(); g.translate(9, p + 3); g.rotate(-Math.PI / 2); g.fillText(String(Math.round(v)), -g.measureText(String(Math.round(v))).width - 2, 0); g.restore(); } }
    }
    g.stroke();
    if (pointer) {
      g.strokeStyle = "#3d8bfd";
      g.beginPath();
      const p = (axis === "x" ? pointer.x : pointer.y) * z + off;
      if (axis === "x") { g.moveTo(p, 0); g.lineTo(p, 18); } else { g.moveTo(0, p); g.lineTo(18, p); }
      g.stroke();
    }
  }
}

// --- free transform ------------------------------------------------------------------
function startTransform() {
  const doc = ws.doc;
  if (!doc) return;
  if (ft) return commitTransform();
  const l = doc.active;
  if (!l || l.type === "adjustment" || l.type === "fill" || l.lockPosition) return toast("Select a movable layer to transform.", { icon: "info" });
  if (l.type === "vector" && !doc.selection) {
    // Vector layers stay vectors: the transform is applied to the paths.
    ft = { id: l.id, src: l.canvas, base: null, cx: l.x + l.canvas.width / 2, cy: l.y + l.canvas.height / 2, sx: 1, sy: 1, rot: 0, vector: true };
    ft.c0 = [ft.cx, ft.cy];
    doc.live = { id: l.id, canvas: canvas(doc.width, doc.height) };
    doc.changed("pixels");
    ctxRef.status("Free Transform (vector): drag handles to scale, drag outside to rotate. Enter applies, Esc cancels.");
    renderOptions();
    return;
  }
  if (l.type !== "pixel") doc.rasterize(l.id);
  const layer = doc.active;
  let src = layer.canvas, base = null, x = layer.x, y = layer.y;
  if (doc.selection) {
    const onDoc = doc.layerOnDoc(layer);
    const b = im.maskBounds(doc.selection);
    if (!b) return;
    const piece = canvas(b.w, b.h), pg = ctx(piece);
    pg.drawImage(onDoc, -b.x, -b.y);
    pg.globalCompositeOperation = "destination-in";
    pg.drawImage(doc.selection, -b.x, -b.y);
    base = cloneCanvas(onDoc);
    const bg = ctx(base);
    bg.globalCompositeOperation = "destination-out";
    bg.drawImage(doc.selection, 0, 0);
    src = piece; x = b.x; y = b.y;
  } else {
    const b = im.trimBounds(layer.canvas);
    if (!b) return toast("The layer is empty.", { icon: "info" });
    const piece = canvas(b.w, b.h);
    ctx(piece).drawImage(layer.canvas, -b.x, -b.y);
    src = piece; x = layer.x + b.x; y = layer.y + b.y;
  }
  ft = { id: layer.id, src, base, cx: x + src.width / 2, cy: y + src.height / 2, sx: 1, sy: 1, rot: 0 };
  doc.live = { id: layer.id, canvas: base || canvas(doc.width, doc.height) };
  doc.changed("pixels");
  ctxRef.status("Free Transform: drag handles to scale (Shift keeps proportions), drag outside to rotate. Enter applies, Esc cancels.");
  renderOptions();
}

function transformCorners() {
  const w = ft.src.width * ft.sx / 2, h = ft.src.height * ft.sy / 2;
  const c = Math.cos(ft.rot), s = Math.sin(ft.rot);
  return [[-w, -h], [w, -h], [w, h], [-w, h], [0, -h], [w, 0], [0, h], [-w, 0]].map(([px, py]) => ({ x: ft.cx + px * c - py * s, y: ft.cy + px * s + py * c }));
}

function drawTransformPreview(g) {
  const z = ws.view.zoom;
  g.save();
  g.translate(ws.view.x + ft.cx * z, ws.view.y + ft.cy * z);
  g.rotate(ft.rot);
  g.scale(ft.sx * z, ft.sy * z);
  g.imageSmoothingEnabled = true;
  g.drawImage(ft.src, -ft.src.width / 2, -ft.src.height / 2);
  g.restore();
}

function drawTransformHandles(g) {
  const pts = transformCorners().map((p) => viewApi.toScreen(p.x, p.y));
  g.save();
  g.strokeStyle = "#3d8bfd";
  g.lineWidth = 1;
  g.beginPath();
  pts.slice(0, 4).forEach((p, i) => (i ? g.lineTo(p.x, p.y) : g.moveTo(p.x, p.y)));
  g.closePath();
  g.stroke();
  g.fillStyle = "#fff";
  for (const p of pts) { g.fillRect(p.x - 4, p.y - 4, 8, 8); g.strokeRect(p.x - 4, p.y - 4, 8, 8); }
  const c = viewApi.toScreen(ft.cx, ft.cy);
  g.beginPath(); g.arc(c.x, c.y, 4, 0, Math.PI * 2); g.stroke();
  g.restore();
}

function transformDown(e, p) {
  const pts = transformCorners();
  const z = ws.view.zoom;
  const hit = pts.findIndex((q) => Math.hypot(q.x - p.x, q.y - p.y) * z < 8);
  const local = (q) => { const dx = q.x - ft.cx, dy = q.y - ft.cy, c = Math.cos(-ft.rot), s = Math.sin(-ft.rot); return { x: dx * c - dy * s, y: dx * s + dy * c }; };
  const lp = local(p);
  const inside = Math.abs(lp.x) <= (ft.src.width * Math.abs(ft.sx)) / 2 && Math.abs(lp.y) <= (ft.src.height * Math.abs(ft.sy)) / 2;
  ft.drag = { kind: hit >= 0 ? "scale" : inside ? "move" : "rotate", handle: hit, p0: p, start: { ...ft }, a0: Math.atan2(p.y - ft.cy, p.x - ft.cx) };
}

function transformMove(e, p) {
  const d = ft.drag;
  if (!d) return;
  const s = d.start;
  if (d.kind === "move") { ft.cx = s.cx + p.x - d.p0.x; ft.cy = s.cy + p.y - d.p0.y; }
  else if (d.kind === "rotate") {
    let a = s.rot + Math.atan2(p.y - s.cy, p.x - s.cx) - d.a0;
    if (e.shiftKey) a = Math.round(a / (Math.PI / 12)) * (Math.PI / 12);
    ft.rot = a;
  } else {
    const c = Math.cos(-s.rot), sn = Math.sin(-s.rot);
    const lx = (p.x - s.cx) * c - (p.y - s.cy) * sn, ly = (p.x - s.cx) * sn + (p.y - s.cy) * c;
    const hx = [-1, 1, 1, -1, 0, 1, 0, -1][d.handle], hy = [-1, -1, 1, 1, -1, 0, 1, 0][d.handle];
    let nsx = hx ? (lx * hx * 2) / s.src.width : s.sx;
    let nsy = hy ? (ly * hy * 2) / s.src.height : s.sy;
    if (e.shiftKey === false && hx && hy) { const k = Math.max(Math.abs(nsx / s.sx), Math.abs(nsy / s.sy)); nsx = s.sx * k * Math.sign(nsx || 1); nsy = s.sy * k * Math.sign(nsy || 1); }
    if (e.altKey) { ft.sx = nsx; ft.sy = nsy; }
    else {
      // Keep the opposite edge fixed.
      ft.sx = hx ? (nsx + s.sx) / 2 : s.sx;
      ft.sy = hy ? (nsy + s.sy) / 2 : s.sy;
      const shiftLocalX = hx ? ((ft.sx - s.sx) * s.src.width / 2) * hx : 0, shiftLocalY = hy ? ((ft.sy - s.sy) * s.src.height / 2) * hy : 0;
      const cc = Math.cos(s.rot), ss = Math.sin(s.rot);
      ft.cx = s.cx + shiftLocalX * cc - shiftLocalY * ss;
      ft.cy = s.cy + shiftLocalX * ss + shiftLocalY * cc;
    }
  }
  ws.redraw();
}

function commitTransform() {
  if (!ft) return;
  const doc = ws.doc;
  if (ft.vector) {
    // x' = T(c) R S T(-c0) x
    const c = Math.cos(ft.rot), s = Math.sin(ft.rot);
    const a = c * ft.sx, b = s * ft.sx, cc = -s * ft.sy, d = c * ft.sy;
    const m = [a, b, cc, d, ft.cx - (a * ft.c0[0] + cc * ft.c0[1]), ft.cy - (b * ft.c0[0] + d * ft.c0[1])];
    const l = doc.layer(ft.id);
    doc.live = null;
    ft = null;
    if (l) { vec.updateVector(doc, l.id, vec.transformVector(l.vector, m)); doc.history("Free Transform"); }
    ctxRef.status("");
    renderOptions();
    return;
  }
  const out = ft.base ? cloneCanvas(ft.base) : canvas(doc.width, doc.height);
  const g = ctx(out);
  g.imageSmoothingEnabled = true;
  g.imageSmoothingQuality = "high";
  g.translate(ft.cx, ft.cy);
  g.rotate(ft.rot);
  g.scale(ft.sx, ft.sy);
  g.drawImage(ft.src, -ft.src.width / 2, -ft.src.height / 2);
  doc.live = null;
  const id = ft.id;
  const hadSel = !!ft.base;
  ft = null;
  doc.setPixels(id, out);
  if (hadSel) doc.selection = null;
  doc.history("Free Transform");
  ctxRef.status("");
  renderOptions();
}

function cancelTransform() {
  if (!ft) return;
  ft = null;
  ws.doc.live = null;
  ws.doc.changed("pixels");
  ctxRef.status("");
  renderOptions();
}

// --- text editing overlay ---------------------------------------------------------
ws.editText = (layer, fresh) => {
  const doc = ws.doc;
  const area = el("textarea", { spellcheck: false, style: { position: "absolute", zIndex: 5, background: "transparent", color: "transparent", caretColor: layer.text.color, border: "1px dashed #3d8bfd", outline: "none", resize: "none", overflow: "hidden", padding: "0", margin: "0", whiteSpace: "pre", font: `${layer.text.italic ? "italic " : ""}${layer.text.bold ? 700 : 400} ${layer.text.size * ws.view.zoom}px ${layer.text.font}`, lineHeight: layer.text.leading, textAlign: layer.text.align, userSelect: "text" } });
  area.value = layer.text.content;
  const place = () => {
    const l = doc.layer(layer.id);
    if (!l) return;
    const s = viewApi.toScreen(l.x, l.y);
    Object.assign(area.style, { left: s.x + "px", top: s.y + "px", width: Math.max(40, l.canvas.width * ws.view.zoom + 20) + "px", height: Math.max(20, l.canvas.height * ws.view.zoom + 4) + "px" });
  };
  const update = () => {
    doc.layers[doc.index(layer.id)] = { ...doc.layer(layer.id), text: { ...doc.layer(layer.id).text, content: area.value }, canvas: renderText({ ...layer.text, content: area.value || " " }), name: (area.value.split("\n")[0] || "Text").slice(0, 40) };
    doc.changed("all");
    place();
  };
  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    area.remove();
    if (!area.value.trim()) { if (fresh) doc.remove(layer.id); else doc.changed("all"); if (!fresh) doc.history("Edit Text"); return; }
    doc.history(fresh ? "New Text" : "Edit Text");
  };
  area.addEventListener("input", update);
  area.addEventListener("keydown", (e) => {
    e.stopPropagation();
    if (e.key === "Escape" || (e.key === "Enter" && (e.metaKey || e.ctrlKey))) { e.preventDefault(); finish(); }
  });
  area.addEventListener("blur", finish);
  viewport.append(area);
  place();
  setTimeout(() => area.focus(), 0);
};

// --- documents -------------------------------------------------------------------------
function attach(doc) {
  ws.docs.push(doc);
  doc.on((kind) => {
    if (doc !== ws.doc) return;
    if (kind === "select") antsFor = null;
    ws.redraw();
    if (kind !== "view") refreshPanels(kind);
  });
  setActive(doc);
  ws.fit();
  scheduleRecovery();
}

function setActive(doc) {
  if (ft) cancelTransform();
  ws.doc = doc;
  if (doc) ws.view = { ...(doc.view && doc.view.zoom ? doc.view : ws.view) };
  antsFor = null;
  if (doc && ws.tool && ws.tool.activate) ws.tool.activate(ws);
  renderTabs();
  refreshPanels("all");
  renderOptions();
  ws.redraw();
  ctxRef.refresh();
  status();
}

async function closeDoc(doc, force) {
  if (!force && doc.dirty && !(await confirm(`Save changes to “${doc.name}” before closing?`, "Your changes will be lost if you don't save them.", "Don't Save", true))) return false;
  const i = ws.docs.indexOf(doc);
  ws.docs.splice(i, 1);
  recovery.drop("photo:" + doc.recoveryKey);
  if (ws.doc === doc) setActive(ws.docs[Math.min(i, ws.docs.length - 1)] || null);
  else renderTabs();
  return true;
}

function renderTabs() {
  clear(tabsBar);
  for (const d of ws.docs) {
    const t = el("div.doctab" + (d === ws.doc ? ".active" : ""), { title: d.path || d.name },
      el("span", d.name + (d.editingMask ? " (Mask)" : "")), d.dirty ? el("i.dot") : null,
      el("button.iconbtn", { type: "button", dataset: { tip: "Close" }, on: { click: (e) => { e.stopPropagation(); closeDoc(d); } } }, icon("close")));
    t.addEventListener("mousedown", (e) => { if (e.button === 1) { e.preventDefault(); closeDoc(d); } else if (e.button === 0 && d !== ws.doc) setActive(d); });
    contextMenu(t, () => [
      { label: "Close", action: () => closeDoc(d) },
      { label: "Close Others", action: async () => { for (const o of [...ws.docs]) if (o !== d) await closeDoc(o); } },
      "-",
      { label: "Duplicate", action: () => duplicateDoc(d) },
      d.path ? { label: "Copy Path", action: () => navigator.clipboard && navigator.clipboard.writeText(d.path) } : null,
    ].filter(Boolean));
    tabsBar.append(t);
  }
  tabsBar.hidden = !ws.docs.length;
}

function duplicateDoc(d) {
  const c = new Doc(d.width, d.height, d.name + " copy");
  c.restore(d.snapshot());
  c.history("Duplicate", true);
  attach(c);
}

async function loadImage(bytes, type) {
  const blob = new Blob([bytes], type ? { type } : {});
  if (window.createImageBitmap) {
    try { return await createImageBitmap(blob); } catch {}
  }
  const url = URL.createObjectURL(blob);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    return img;
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}

const MIME = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp", gif: "image/gif", bmp: "image/bmp", avif: "image/avif", svg: "image/svg+xml" };

ws.open = async (path) => {
  const existing = ws.docs.find((d) => d.path === path);
  if (existing) return setActive(existing);
  const bytes = await fs.read(path);
  const name = path.split(/[\\/]/).pop();
  const ext = name.split(".").pop().toLowerCase();
  let doc;
  if (ext === "cascadeimg") doc = await readProject(bytes, name);
  else if (ext === "svg") doc = docFromSvg(bytes, name);
  else if (ext === "psd") doc = readPsd(bytes, name);
  else {
    const img = await loadImage(bytes, MIME[ext]);
    doc = Doc.fromImage(img, name);
  }
  doc.path = path;
  attach(doc);
};

async function placeImage() {
  if (!ws.doc) return;
  const path = await choose({ mode: "open", filters: [{ name: "Images", ext: Object.keys(MIME) }], purpose: "photo-place" });
  if (!path) return;
  if (path.toLowerCase().endsWith(".svg")) {
    const s = vec.importSvg(new TextDecoder().decode(await fs.read(path)));
    const dx = (ws.doc.width - s.width) / 2, dy = (ws.doc.height - s.height) / 2;
    const v = vec.transformVector(s.vector, [1, 0, 0, 1, dx, dy]);
    const r = vec.renderVector(v);
    ws.doc.add(newLayer({ name: path.split(/[\\/]/).pop().replace(/\.[^.]+$/, ""), type: "vector", vector: v, canvas: r.canvas, x: r.x, y: r.y }));
    ws.doc.history("Place");
    return;
  }
  const img = await loadImage(await fs.read(path), MIME[path.split(".").pop().toLowerCase()]);
  const c = canvas(img.width, img.height);
  ctx(c).drawImage(img, 0, 0);
  const l = newLayer({ name: path.split(/[\\/]/).pop().replace(/\.[^.]+$/, ""), canvas: c, x: Math.round((ws.doc.width - c.width) / 2), y: Math.round((ws.doc.height - c.height) / 2) });
  ws.doc.add(l);
  ws.doc.history("Place");
}

// Project file: "CASCIMG1" + u32 header length + JSON + PNG blobs.
async function canvasPng(c) {
  return new Uint8Array(await (await new Promise((r) => c.toBlob(r, "image/png"))).arrayBuffer());
}

async function writeProject(doc) {
  const blobs = [];
  const add = async (c) => { if (!c) return null; const b = await canvasPng(c); blobs.push(b); return blobs.length - 1; };
  const layers = [];
  for (const l of doc.layers) {
    const { canvas: c, mask, ...meta } = l;
    layers.push({ ...meta, canvas: l.type === "pixel" ? await add(c) : null, mask: await add(mask) });
  }
  const header = { version: 1, width: doc.width, height: doc.height, activeId: doc.activeId, guides: doc.guides, layers, selection: await add(doc.selection), sizes: blobs.map((b) => b.length) };
  const json = new TextEncoder().encode(JSON.stringify(header));
  const total = 12 + json.length + blobs.reduce((a, b) => a + b.length, 0);
  const out = new Uint8Array(total);
  out.set(new TextEncoder().encode("CASCIMG1"), 0);
  new DataView(out.buffer).setUint32(8, json.length, true);
  out.set(json, 12);
  let o = 12 + json.length;
  for (const b of blobs) { out.set(b, o); o += b.length; }
  return out;
}

async function readProject(bytes, name) {
  if (new TextDecoder().decode(bytes.subarray(0, 8)) !== "CASCIMG1") throw new Error(name + " is not a Cascade image project.");
  const n = new DataView(bytes.buffer, bytes.byteOffset).getUint32(8, true);
  const header = JSON.parse(new TextDecoder().decode(bytes.subarray(12, 12 + n)));
  const blobs = [];
  let o = 12 + n;
  for (const size of header.sizes) { blobs.push(bytes.subarray(o, o + size)); o += size; }
  const toCanvas = async (i) => {
    if (i == null) return null;
    const img = await loadImage(blobs[i], "image/png");
    const c = canvas(img.width, img.height);
    ctx(c).drawImage(img, 0, 0);
    return c;
  };
  const doc = new Doc(header.width, header.height, name);
  for (const m of header.layers) {
    const l = newLayer({ ...m, id: undefined, canvas: await toCanvas(m.canvas), mask: await toCanvas(m.mask) });
    if (m.type === "text") l.canvas = renderText(m.text);
    if (m.type === "shape") { const { renderShape } = await import("./doc.js"); l.canvas = renderShape(m.shape); }
    if (m.type === "vector") { const r = vec.renderVector(m.vector); l.canvas = r.canvas; l.x = r.x; l.y = r.y; }
    if (m.id === header.activeId) doc.activeId = l.id;
    doc.layers.push(l);
  }
  if (!doc.activeId && doc.layers.length) doc.activeId = doc.layers[doc.layers.length - 1].id;
  doc.guides = header.guides || [];
  doc.selection = await toCanvas(header.selection);
  doc.history("Open", true);
  return doc;
}

async function saveDoc(as) {
  const doc = ws.doc;
  if (!doc) return;
  let path = doc.path && doc.path.endsWith(".cascadeimg") && !as ? doc.path : null;
  if (!path) {
    path = await choose({ mode: "save", title: "Save Project", folder: folderOf(doc.path), name: doc.name.replace(/\.[^.]+$/, "") + ".cascadeimg", filters: [{ name: "Cascade Image Project", ext: ["cascadeimg"] }], purpose: "photo-save" });
    if (!path) return;
  }
  try {
    await fs.write(path, await writeProject(doc));
    doc.path = path;
    doc.name = path.split(/[\\/]/).pop();
    doc.savedAt = doc.undoStack[doc.undoStack.length - 1].time;
    addRecent(path, "image");
    recovery.drop("photo:" + doc.recoveryKey);
    renderTabs();
    ctxRef.refresh();
    toast("Saved " + doc.name, { icon: "check" });
  } catch (err) { errorToast(err); }
}

function folderOf(path) {
  if (!path) return null;
  const i = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  return i > 0 ? path.slice(0, i) : null;
}

async function exportDoc(quick) {
  const doc = ws.doc;
  if (!doc) return;
  const opts = quick ? { format: "png", quality: 92, scale: 100 } : await dlg.exportAs(ws);
  if (!opts) return;
  const ext = { png: "png", jpeg: "jpg", webp: "webp" }[opts.format];
  const path = await choose({ mode: "save", title: "Export", folder: folderOf(doc.path), name: doc.name.replace(/\.[^.]+$/, "") + "." + ext, filters: [{ name: opts.format.toUpperCase(), ext: [ext] }], purpose: "photo-export" });
  if (!path) return;
  let c = doc.flattened(opts.format === "jpeg" ? "#ffffff" : null);
  if (opts.scale !== 100) c = im.resize(c, (doc.width * opts.scale) / 100, (doc.height * opts.scale) / 100, "lanczos");
  const blob = await new Promise((r) => c.toBlob(r, "image/" + opts.format, opts.quality / 100));
  if (!blob) return toast("This system cannot encode " + opts.format.toUpperCase() + ".", { error: true });
  try {
    await fs.write(path, new Uint8Array(await blob.arrayBuffer()));
    toast(`Exported ${path.split(/[\\/]/).pop()} (${formatBytes(blob.size)})`, { icon: "export" });
  } catch (err) { errorToast(err); }
}

let recoveryTimer = 0;
function scheduleRecovery() {
  clearInterval(recoveryTimer);
  recoveryTimer = setInterval(async () => {
    if (!recovery.enabled()) return;
    for (const d of ws.docs) {
      if (!d.dirty || d.recoveredVersion === d.version) continue;
      d.recoveryKey = d.recoveryKey || Math.random().toString(36).slice(2);
      d.recoveredVersion = d.version;
      recovery.keep("photo:" + d.recoveryKey, { name: d.name, path: d.path, data: await writeProject(d) });
    }
  }, 60000);
}

async function offerRecovery() {
  const items = await recovery.list("photo:");
  if (!items.length) return;
  const ok = await confirm("Recover unsaved images?", `${items.length} image${items.length > 1 ? "s were" : " was"} not saved when Cascade Studio closed: ${items.map((i) => i.name).join(", ")}.`, "Recover");
  for (const it of items) {
    if (ok) {
      try {
        const d = await readProject(it.data, it.name + " (recovered)");
        d.path = it.path;
        d.savedAt = 0;
        attach(d);
      } catch (e) { console.error(e); }
    }
    recovery.drop(it.key);
  }
}

// --- edit operations ------------------------------------------------------------------
ws.setColors = (fg, bg) => {
  if (fg) ws.colors.fg = fg;
  if (bg) ws.colors.bg = bg;
  save("photo:colors", ws.colors);
  renderColors();
};

ws.cropTo = (x, y, w, h) => {
  const doc = ws.doc;
  doc.commit("Crop", () => {
    doc.layers = doc.layers.map((l) => ({ ...l, x: l.x - x, y: l.y - y, mask: l.mask ? cropCanvas(l.mask, x, y, w, h) : null, shape: l.shape ? { ...l.shape, x: l.shape.x - x, y: l.shape.y - y } : l.shape }));
    doc.width = w;
    doc.height = h;
    doc.selection = null;
    doc.guides = [];
  });
  ws.fit();
};

function cropCanvas(c, x, y, w, h, fill) {
  const out = canvas(w, h), g = ctx(out);
  if (fill) { g.fillStyle = fill; g.fillRect(0, 0, w, h); }
  g.drawImage(c, -x, -y);
  return out;
}

ws.resizeCanvas = (w, h, dx, dy, color) => {
  const doc = ws.doc;
  doc.commit("Canvas Size", () => {
    doc.layers = doc.layers.map((l, i) => {
      const n = { ...l, x: l.x + dx, y: l.y + dy };
      if (l.mask) n.mask = cropCanvas(l.mask, -dx, -dy, w, h, "#fff");
      if (l.shape) n.shape = { ...l.shape, x: l.shape.x + dx, y: l.shape.y + dy };
      if (i === 0 && color !== "transparent" && l.type === "pixel") {
        const c = canvas(w, h), g = ctx(c);
        g.fillStyle = color; g.fillRect(0, 0, w, h);
        g.drawImage(l.canvas, l.x + dx, l.y + dy);
        n.canvas = c; n.x = 0; n.y = 0;
      }
      return n;
    });
    doc.width = w;
    doc.height = h;
    doc.selection = null;
  });
  ws.fit();
};

function rotateCanvas(deg) {
  const doc = ws.doc;
  const swap = deg % 180 !== 0;
  const W = swap ? doc.height : doc.width, H = swap ? doc.width : doc.height;
  const rot = (c) => {
    const out = canvas(W, H), g = ctx(out);
    g.translate(W / 2, H / 2);
    g.rotate((deg * Math.PI) / 180);
    g.drawImage(c, -doc.width / 2, -doc.height / 2);
    return out;
  };
  const flip = (c, h) => { const out = canvas(doc.width, doc.height), g = ctx(out); g.translate(h ? doc.width : 0, h ? 0 : doc.height); g.scale(h ? -1 : 1, h ? 1 : -1); g.drawImage(c, 0, 0); return out; };
  doc.commit(deg === "h" ? "Flip Canvas Horizontal" : deg === "v" ? "Flip Canvas Vertical" : "Rotate Canvas", () => {
    doc.layers = doc.layers.map((l) => {
      if (l.type === "adjustment" || l.type === "fill") return { ...l, mask: l.mask && (typeof deg === "string" ? flip(l.mask, deg === "h") : rot(l.mask)) };
      const onDoc = doc.layerOnDoc(l);
      return { ...l, type: "pixel", text: null, shape: null, x: 0, y: 0, canvas: typeof deg === "string" ? flip(onDoc, deg === "h") : rot(onDoc), mask: l.mask && (typeof deg === "string" ? flip(l.mask, deg === "h") : rot(l.mask)) };
    });
    if (typeof deg !== "string") { doc.width = W; doc.height = H; }
    doc.selection = null;
  });
  ws.fit();
}

function flipLayer(horizontal) {
  const doc = ws.doc, l = doc.active;
  if (!l || !l.canvas) return;
  if (l.type !== "pixel") doc.rasterize(l.id);
  const src = doc.active.canvas;
  const out = canvas(src.width, src.height), g = ctx(out);
  g.translate(horizontal ? src.width : 0, horizontal ? 0 : src.height);
  g.scale(horizontal ? -1 : 1, horizontal ? 1 : -1);
  g.drawImage(src, 0, 0);
  doc.update(l.id, { canvas: out });
  doc.history(horizontal ? "Flip Horizontal" : "Flip Vertical");
}

function selectionOrAll() {
  return ws.doc.selection;
}

async function copy(merged, cut, internal) {
  const doc = ws.doc;
  if (!doc) return;
  const src = merged ? doc.composite() : doc.layerOnDoc(doc.active);
  const sel = selectionOrAll();
  const b = sel ? im.maskBounds(sel) : { x: 0, y: 0, w: doc.width, h: doc.height };
  if (!b) return;
  const out = canvas(b.w, b.h), g = ctx(out);
  g.drawImage(src, -b.x, -b.y);
  if (sel) { g.globalCompositeOperation = "destination-in"; g.drawImage(sel, -b.x, -b.y); }
  ws.clipboard = { canvas: out, x: b.x, y: b.y };
  // Also offer it to other apps; never wait on the system clipboard.
  if (!internal && navigator.clipboard && window.ClipboardItem) {
    out.toBlob((blob) => { try { navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]).catch(() => {}); } catch {} }, "image/png");
  }
  if (cut && !merged) clearSelection("Cut");
}

async function paste(inPlace, internal) {
  let c = null, x = 0, y = 0;
  try {
    if (!internal && navigator.clipboard && navigator.clipboard.read) {
      for (const it of await navigator.clipboard.read()) {
        const type = it.types.find((t) => t.startsWith("image/"));
        if (type) {
          const img = await loadImage(await (await it.getType(type)).arrayBuffer(), type);
          // Our own copy comes back from the system clipboard: keep its position.
          if (ws.clipboard && img.width === ws.clipboard.canvas.width && img.height === ws.clipboard.canvas.height) break;
          c = canvas(img.width, img.height); ctx(c).drawImage(img, 0, 0);
          break;
        }
      }
    }
  } catch {}
  if (!c && ws.clipboard) { c = ws.clipboard.canvas; x = ws.clipboard.x; y = ws.clipboard.y; }
  if (!c) return toast("The clipboard has no image.", { icon: "info" });
  if (!ws.doc) { attach(Doc.blank(c.width, c.height, "transparent", "Pasted")); }
  const doc = ws.doc;
  if (!inPlace || !ws.clipboard || c !== ws.clipboard.canvas) { x = Math.round((doc.width - c.width) / 2); y = Math.round((doc.height - c.height) / 2); }
  doc.add(newLayer({ name: "Pasted Layer", canvas: cloneCanvas(c), x, y }));
  doc.history("Paste");
}

function clearSelection(label = "Clear") {
  const doc = ws.doc;
  if (!doc) return;
  doc.filterActive((img) => {
    const out = new ImageData(img.width, img.height);
    if (!doc.selection) return out;
    return out;
  });
  doc.history(label);
}

async function fillDialog() {
  const doc = ws.doc;
  if (!doc) return;
  const v = await dlg.form("Fill", [{ key: "with", label: "Contents", type: "select", value: "fg", options: [{ value: "fg", label: "Foreground Color" }, { value: "bg", label: "Background Color" }, { value: "black", label: "Black" }, { value: "white", label: "White" }, { value: "gray", label: "50% Gray" }] }, { key: "opacity", label: "Opacity", value: 100, min: 1, max: 100 }]);
  if (!v) return;
  const color = { fg: ws.colors.fg, bg: ws.colors.bg, black: "#000", white: "#fff", gray: "#808080" }[v.with];
  doc.filterActive((img) => {
    const c = fromImageData(img), g = ctx(c);
    g.globalAlpha = v.opacity / 100;
    if (doc.active.lockAlpha) g.globalCompositeOperation = "source-atop";
    g.fillStyle = color;
    g.fillRect(0, 0, img.width, img.height);
    return pixels(c);
  });
  doc.history("Fill");
}

async function strokeSelection() {
  const doc = ws.doc;
  if (!doc || !doc.selection) return toast("Make a selection first.", { icon: "info" });
  const v = await dlg.form("Stroke", [{ key: "width", label: "Width", value: 4, min: 1, max: 250 }, { key: "color", label: "Colour", type: "color", value: ws.colors.fg }]);
  if (!v) return;
  const edges = im.maskEdges(doc.selection);
  const grown = im.growMask(edges, v.width / 2);
  doc.filterActive((img) => {
    const c = fromImageData(img), g = ctx(c);
    const s = cloneCanvas(grown), sg = ctx(s);
    sg.globalCompositeOperation = "source-in";
    sg.fillStyle = v.color;
    sg.fillRect(0, 0, s.width, s.height);
    g.drawImage(s, 0, 0);
    return pixels(c);
  });
  doc.history("Stroke");
}

function loadSelectionFromLayer(id) {
  const doc = ws.doc, l = doc.layer(id);
  if (!l) return;
  const c = canvas(doc.width, doc.height), g = ctx(c);
  if (l.type === "fill" || l.type === "adjustment") { g.fillStyle = "#fff"; g.fillRect(0, 0, doc.width, doc.height); }
  else g.drawImage(l.canvas, l.x, l.y);
  g.globalCompositeOperation = "source-in";
  g.fillStyle = "#fff";
  g.fillRect(0, 0, doc.width, doc.height);
  doc.setSelection(c, "Load Selection");
}

async function colorRange() {
  const doc = ws.doc;
  if (!doc) return;
  const v = await dlg.form("Color Range", [{ key: "color", label: "Sampled colour", type: "color", value: ws.colors.fg }, { key: "fuzz", label: "Fuzziness", value: 40, min: 0, max: 200 }], "Select", "Selects every pixel close to the colour (the foreground colour by default).");
  if (!v) return;
  const [r0, g0, b0] = hexToRgb(v.color);
  const img = pixels(doc.composite());
  const out = new ImageData(doc.width, doc.height);
  for (let i = 0; i < img.data.length; i += 4) {
    const d = Math.hypot(img.data[i] - r0, img.data[i + 1] - g0, img.data[i + 2] - b0);
    out.data[i] = out.data[i + 1] = out.data[i + 2] = 255;
    out.data[i + 3] = clamp(255 - (d / Math.max(1, v.fuzz)) * 128, 0, 255);
  }
  doc.setSelection(fromImageData(out), "Color Range");
}

async function modifySelection(kind) {
  const doc = ws.doc;
  if (!doc || !doc.selection) return toast("Make a selection first.", { icon: "info" });
  const label = { feather: "Feather Selection", grow: "Expand Selection", shrink: "Contract Selection", border: "Border Selection", smooth: "Smooth Selection" }[kind];
  const v = await dlg.form(label, [{ key: "r", label: "Radius", value: kind === "feather" ? 8 : 4, min: 1, max: 250, unit: " px" }]);
  if (!v) return;
  let m = doc.selection;
  if (kind === "feather") m = im.featherMask(m, v.r);
  else if (kind === "grow") m = im.growMask(m, v.r);
  else if (kind === "shrink") m = im.growMask(m, -v.r);
  else if (kind === "smooth") m = im.growMask(im.growMask(m, v.r), -v.r);
  else { const outer = im.growMask(m, v.r / 2), inner = im.growMask(m, -v.r / 2); m = im.combineMasks(outer, inner, "subtract"); }
  doc.setSelection(m, label);
}

function addMask(fromSelection, hide) {
  const doc = ws.doc, l = doc.active;
  if (!l) return;
  if (l.mask) return toast("The layer already has a mask.", { icon: "info" });
  const mask = fromSelection && doc.selection ? maskFromSelection(hide ? im.invertMask(doc.selection, doc.width, doc.height) : doc.selection, doc.width, doc.height) : newMask(doc.width, doc.height, !hide);
  doc.update(l.id, { mask, maskOn: true });
  if (fromSelection) doc.selection = null;
  doc.editingMask = true;
  doc.history("Add Layer Mask");
}

function applyMask() {
  const doc = ws.doc, l = doc.active;
  if (!l || !l.mask) return;
  if (l.type !== "pixel") doc.rasterize(l.id);
  const onDoc = doc.layerOnDoc(doc.active), g = ctx(onDoc);
  g.globalCompositeOperation = "destination-in";
  g.drawImage(maskAsAlpha(l.mask), 0, 0);
  doc.update(l.id, { canvas: onDoc, x: 0, y: 0, mask: null });
  doc.editingMask = false;
  doc.history("Apply Layer Mask");
}

function mergeDown() {
  const doc = ws.doc;
  const i = doc.index(doc.activeId);
  if (i <= 0) return;
  const top = doc.layers[i], bottom = doc.layers[i - 1];
  if (bottom.type === "adjustment") return toast("Cannot merge into an adjustment layer.", { icon: "info" });
  doc.commit("Merge Down", () => {
    const tmp = new Doc(doc.width, doc.height);
    tmp.layers = [{ ...bottom, blend: "source-over", opacity: 1 }, top];
    const merged = tmp.composite({ fresh: true });
    doc.layers.splice(i - 1, 2, { ...bottom, type: "pixel", text: null, shape: null, fill: null, canvas: merged, x: 0, y: 0, mask: null, effects: {} });
    doc.activeId = bottom.id;
  });
}

function mergeVisible(flatten) {
  const doc = ws.doc;
  doc.commit(flatten ? "Flatten Image" : "Merge Visible", () => {
    const merged = flatten ? doc.flattened("#ffffff") : doc.composite({ fresh: true });
    const keep = flatten ? [] : doc.layers.filter((l) => !l.visible);
    const l = newLayer({ name: flatten ? "Background" : "Merged", canvas: merged });
    doc.layers = [...keep, l];
    doc.activeId = l.id;
  });
}

function newLayerCmd(kind = "pixel") {
  const doc = ws.doc;
  if (!doc) return;
  const n = doc.layers.length + 1;
  if (kind === "fill") doc.add(newLayer({ name: "Color Fill " + n, type: "fill", fill: { color: ws.colors.fg } }));
  else doc.add(newLayer({ name: "Layer " + n, canvas: canvas(doc.width, doc.height) }));
  doc.history("New Layer");
}

function duplicateLayer() {
  const doc = ws.doc, l = doc.active;
  if (!l) return;
  const c = newLayer({ ...structuredClone({ ...l, canvas: null, mask: null }), id: undefined, name: l.name + " copy", canvas: l.canvas, mask: l.mask });
  delete c.idx;
  doc.add(c);
  doc.history("Duplicate Layer");
}

function deleteLayer() {
  const doc = ws.doc;
  if (!doc || doc.layers.length < 2) return;
  if (doc.editingMask && doc.active.mask) { doc.update(doc.activeId, { mask: null }); doc.editingMask = false; doc.history("Delete Layer Mask"); return; }
  doc.remove(doc.activeId);
  doc.history("Delete Layer");
}

function arrange(where) {
  const doc = ws.doc;
  const i = doc.index(doc.activeId);
  const to = { front: doc.layers.length - 1, back: 0, forward: i + 1, backward: i - 1 }[where];
  if (to === i || to < 0 || to >= doc.layers.length) return;
  doc.move(doc.activeId, to);
  doc.history("Arrange");
}

async function renameLayer(id) {
  const doc = ws.doc, l = doc.layer(id);
  const name = await prompt("Rename Layer", l.name);
  if (name && name !== l.name) { doc.update(id, { name }); doc.history("Rename Layer"); }
}

function autoAdjust(kind) {
  const doc = ws.doc;
  doc.filterActive((img) => (kind === "equalize" ? im.equalize(img) : im.autoLevels(img, kind === "color")));
  doc.history({ tone: "Auto Tone", contrast: "Auto Contrast", color: "Auto Color", equalize: "Equalize" }[kind]);
}

function trim() {
  const doc = ws.doc;
  const b = im.trimBounds(doc.composite());
  if (!b) return;
  ws.cropTo(b.x, b.y, b.w, b.h);
}

// --- panels ---------------------------------------------------------------------------
function layerThumb(l) {
  const c = el("canvas.thumb", { width: 40, height: 30 });
  const g = c.getContext("2d");
  const doc = ws.doc;
  const k = Math.min(40 / doc.width, 30 / doc.height);
  const w = doc.width * k, h = doc.height * k, x = (40 - w) / 2, y = (30 - h) / 2;
  g.fillStyle = "#ddd"; g.fillRect(x, y, w, h);
  g.fillStyle = "#fff";
  for (let i = 0; i < w; i += 4) for (let j = 0; j < h; j += 4) if (((i + j) / 4) % 2 === 0) g.fillRect(x + i, y + j, 4, 4);
  if (l.type === "fill") { g.fillStyle = l.fill.color; g.fillRect(x, y, w, h); }
  else if (l.type === "adjustment") { g.fillStyle = "#777"; g.fillRect(x, y, w, h); }
  else if (l.canvas) g.drawImage(l.canvas, x + l.x * k, y + l.y * k, l.canvas.width * k, l.canvas.height * k);
  return c;
}

function maskThumb(l) {
  const c = el("canvas.thumb.mask", { width: 30, height: 30 });
  const g = c.getContext("2d");
  g.drawImage(l.mask, 0, 0, 30, 30);
  return c;
}

let dragLayer = null;
function renderLayers() {
  const box = panels.layers;
  clear(box.list);
  const doc = ws.doc;
  box.blend.disabled = !doc;
  box.opacity.node.style.pointerEvents = doc ? "" : "none";
  if (!doc) return box.list.append(el("div.empty", "No document"));
  const a = doc.active;
  box.blend.value = a ? a.blend : "source-over";
  box.opacity.set(a ? Math.round(a.opacity * 100) : 100);
  [...box.locks.children].forEach((b) => b.classList.toggle("active", !!(a && a[b.dataset.k])));
  for (let i = doc.layers.length - 1; i >= 0; i--) {
    const l = doc.layers[i];
    const eye = el("button.iconbtn", { type: "button", dataset: { tip: "Show/hide (Alt-click: solo)" }, on: { click: (e) => {
      e.stopPropagation();
      if (e.altKey) { const solo = doc.layers.every((o) => o === l || !o.visible); doc.layers = doc.layers.map((o) => ({ ...o, visible: solo ? true : o === l })); doc.changed("all"); }
      else doc.update(l.id, { visible: !l.visible });
      doc.history("Visibility");
    } } }, icon(l.visible ? "eye" : "eyeOff"));
    const kindIcon = { text: "text", shape: "shape", adjustment: "adjust", fill: "bucket", vector: "pen" }[l.type];
    const row = el("div.layer" + (l.id === doc.activeId ? ".active" : "") + (l.clip ? ".clip" : ""), { draggable: true },
      eye,
      l.clip ? el("span.cliparrow", "↳") : null,
      el("div.thumbs", { class: doc.editingMask && l.id === doc.activeId ? "maskedit" : "" },
        el("span.t-layer", { on: { mousedown: (e) => { if (e.metaKey || e.ctrlKey) { e.stopPropagation(); loadSelectionFromLayer(l.id); } else { doc.activeId = l.id; doc.editingMask = false; doc.changed("layers"); } } } }, l.type === "adjustment" ? el("span.adj", icon("adjust")) : layerThumb(l)),
        l.mask ? el("span.t-mask", { class: l.maskOn ? "" : "off", on: { mousedown: (e) => { e.stopPropagation(); if (e.shiftKey) { doc.update(l.id, { maskOn: !l.maskOn }); doc.history("Toggle Mask"); return; } doc.activeId = l.id; doc.editingMask = true; doc.changed("layers"); } } }, maskThumb(l)) : null),
      el("span.lname", l.name),
      kindIcon && l.type !== "adjustment" ? el("span.kind", icon(kindIcon)) : null,
      Object.values(l.effects || {}).some((f) => f && f.on) ? el("span.kind", { dataset: { tip: "Layer style" } }, icon("fx")) : null,
      l.lockPixels || l.lockPosition || l.lockAlpha ? el("span.kind", icon("lock")) : null);
    row.addEventListener("click", () => { if (doc.activeId !== l.id) { doc.activeId = l.id; doc.editingMask = false; doc.changed("layers"); } });
    row.addEventListener("dblclick", (e) => { if (e.target.closest(".lname")) renameLayer(l.id); else if (l.type === "adjustment") ws.showProperties(); else dlg.layerStyle(ws); });
    row.addEventListener("dragstart", (e) => { dragLayer = l.id; e.dataTransfer.effectAllowed = "move"; e.dataTransfer.setData("text/plain", "layer"); });
    row.addEventListener("dragover", (e) => { if (dragLayer) { e.preventDefault(); row.classList.add("dropto"); } });
    row.addEventListener("dragleave", () => row.classList.remove("dropto"));
    row.addEventListener("drop", (e) => { e.preventDefault(); row.classList.remove("dropto"); if (dragLayer && dragLayer !== l.id) { doc.move(dragLayer, doc.index(l.id)); doc.history("Reorder Layers"); } dragLayer = null; });
    contextMenu(row, () => {
      doc.activeId = l.id;
      doc.changed("layers");
      return [
        { label: "Layer Properties…", action: () => renameLayer(l.id) },
        { label: "Blending Options…", icon: "fx", action: () => dlg.layerStyle(ws), disabled: l.type === "adjustment" },
        "-",
        item("photo.layer.duplicate"), item("photo.layer.delete"),
        "-",
        { label: "Select Pixels", action: () => loadSelectionFromLayer(l.id) },
        l.mask ? { label: l.maskOn ? "Disable Layer Mask" : "Enable Layer Mask", action: () => { doc.update(l.id, { maskOn: !l.maskOn }); doc.history("Toggle Mask"); } } : { label: "Add Layer Mask", icon: "mask", action: () => addMask(true) },
        l.mask ? item("photo.mask.apply") : null,
        l.mask ? { label: "Delete Layer Mask", action: () => { doc.update(l.id, { mask: null }); doc.editingMask = false; doc.history("Delete Layer Mask"); } } : null,
        { label: l.clip ? "Release Clipping Mask" : "Create Clipping Mask", key: "Mod+Alt+G", action: () => { doc.update(l.id, { clip: !l.clip }); doc.history("Clipping Mask"); } },
        "-",
        l.type !== "pixel" && l.type !== "adjustment" ? { label: "Rasterize Layer", action: () => { doc.rasterize(l.id); doc.history("Rasterize"); } } : null,
        item("photo.layer.mergeDown"), item("photo.layer.mergeVisible"), item("photo.layer.flatten"),
        "-",
        { label: "Lock All", checked: l.lockPixels && l.lockPosition, action: () => { const v = !(l.lockPixels && l.lockPosition); doc.update(l.id, { lockPixels: v, lockPosition: v, lockAlpha: false }); doc.history("Lock"); } },
      ].filter(Boolean);
    });
    box.list.append(row);
  }
}

function renderHistory() {
  const box = panels.history;
  clear(box);
  const doc = ws.doc;
  if (!doc) return box.append(el("div.empty", "No document"));
  const all = [...doc.undoStack, ...[...doc.redoStack].reverse()];
  all.forEach((s, i) => {
    const current = i === doc.undoStack.length - 1;
    const row = el("div.item" + (current ? ".selected" : ""), { style: { opacity: i >= doc.undoStack.length ? 0.45 : 1 }, on: { click: () => doc.jump(i) } }, icon(i === 0 ? "image" : "history"), el("span.name", s.label));
    box.append(row);
  });
  const cur = box.querySelector(".selected");
  cur && cur.scrollIntoView({ block: "nearest" });
}

let colorUi = null;
function renderColors() {
  if (!colorUi) return;
  colorUi.fg.style.background = ws.colors.fg;
  colorUi.bg.style.background = ws.colors.bg;
  colorUi.update();
}

function buildColorPanel() {
  let target = "fg";
  let [h, s, v] = rgbToHsv(...hexToRgb(ws.colors.fg));
  const sq = el("canvas", { width: 220, height: 130, style: { width: "100%", height: "130px", borderRadius: "6px", cursor: "crosshair", display: "block" } });
  const hue = el("canvas", { width: 220, height: 10, style: { width: "100%", height: "10px", borderRadius: "5px", marginTop: "6px", cursor: "ew-resize", display: "block" } });
  const hexIn = el("input.field", { style: { width: "80px", fontFamily: "var(--mono)" } });
  const draw = () => {
    const g = sq.getContext("2d");
    const [r, gg, b] = hsvToRgb(h, 1, 1);
    g.fillStyle = rgbToHex(r, gg, b); g.fillRect(0, 0, 220, 130);
    let gr = g.createLinearGradient(0, 0, 220, 0); gr.addColorStop(0, "#fff"); gr.addColorStop(1, "rgba(255,255,255,0)"); g.fillStyle = gr; g.fillRect(0, 0, 220, 130);
    gr = g.createLinearGradient(0, 0, 0, 130); gr.addColorStop(0, "rgba(0,0,0,0)"); gr.addColorStop(1, "#000"); g.fillStyle = gr; g.fillRect(0, 0, 220, 130);
    g.strokeStyle = v > 0.5 ? "#000" : "#fff"; g.beginPath(); g.arc(s * 220, (1 - v) * 130, 5, 0, Math.PI * 2); g.stroke();
    const hg = hue.getContext("2d");
    const hgr = hg.createLinearGradient(0, 0, 220, 0);
    for (let i = 0; i <= 6; i++) hgr.addColorStop(i / 6, `hsl(${i * 60},100%,50%)`);
    hg.fillStyle = hgr; hg.fillRect(0, 0, 220, 10);
    hg.fillStyle = "#fff"; hg.fillRect((h / 360) * 220 - 1, 0, 3, 10);
  };
  const emit = () => { const c = rgbToHex(...hsvToRgb(h, s, v)); hexIn.value = c; ws.setColors(target === "fg" ? c : null, target === "bg" ? c : null); };
  const drag = (cv, fn) => cv.addEventListener("pointerdown", (e) => {
    cv.setPointerCapture(e.pointerId);
    const go = (ev) => { const r = cv.getBoundingClientRect(); fn(clamp((ev.clientX - r.left) / r.width, 0, 1), clamp((ev.clientY - r.top) / r.height, 0, 1)); draw(); emit(); };
    go(e);
    cv.onpointermove = go;
    cv.onpointerup = () => (cv.onpointermove = null);
  });
  drag(sq, (x, y) => ((s = x), (v = 1 - y)));
  drag(hue, (x) => (h = x * 359.9));
  hexIn.addEventListener("change", () => { if (/^#?[0-9a-f]{6}$/i.test(hexIn.value)) { const c = hexIn.value.startsWith("#") ? hexIn.value : "#" + hexIn.value; [h, s, v] = rgbToHsv(...hexToRgb(c)); draw(); emit(); } });
  const fg = el("button.swatch.big", { type: "button", dataset: { tip: "Foreground" }, on: { click: () => { target = "fg"; sync(); } } });
  const bg = el("button.swatch.big", { type: "button", dataset: { tip: "Background" }, on: { click: () => { target = "bg"; sync(); } } });
  const sync = () => { const c = ws.colors[target]; [h, s, v] = rgbToHsv(...hexToRgb(c)); hexIn.value = c; fg.classList.toggle("on", target === "fg"); bg.classList.toggle("on", target === "bg"); draw(); };
  const swatches = el("div.swatches");
  const SW = ["#000000", "#ffffff", "#808080", "#ff3b30", "#ff9500", "#ffcc00", "#34c759", "#00c7be", "#30b0c7", "#007aff", "#5856d6", "#af52de", "#ff2d55", "#a2845e", "#1c1c1e", "#f2f2f7"];
  const custom = store("photo:swatches", []);
  const renderSw = () => {
    clear(swatches);
    for (const c of [...SW, ...custom]) swatches.append(el("button.sw", { type: "button", style: { background: c }, title: c, on: { click: () => { ws.setColors(target === "fg" ? c : null, target === "bg" ? c : null); sync(); } } }));
    swatches.append(el("button.sw.add", { type: "button", dataset: { tip: "Add current colour" }, on: { click: () => { custom.push(ws.colors[target]); save("photo:swatches", custom); renderSw(); } } }, "+"));
  };
  renderSw();
  colorUi = { fg, bg, update: () => { fg.style.background = ws.colors.fg; bg.style.background = ws.colors.bg; sync(); } };
  colorUi.update();
  return el("div.colorpanel", el("div", { style: { display: "flex", gap: "8px", alignItems: "center", marginBottom: "8px" } }, fg, bg,
    iconButton("swap", "Swap colours (X)", () => run("photo.colors.swap")), el("span", { style: { flex: 1 } }), hexIn), sq, hue, swatches);
}

function renderNavigator() {
  const c = panels.navigator;
  const doc = ws.doc;
  const g = c.getContext("2d");
  const W = c.clientWidth || 260, H = 170;
  c.width = W; c.height = H;
  g.clearRect(0, 0, W, H);
  if (!doc) return;
  const k = Math.min((W - 10) / doc.width, (H - 10) / doc.height);
  const x = (W - doc.width * k) / 2, y = (H - doc.height * k) / 2;
  g.drawImage(doc.composite(), x, y, doc.width * k, doc.height * k);
  g.strokeStyle = "#ff3b30";
  g.lineWidth = 2;
  const z = ws.view.zoom;
  g.strokeRect(x + (-ws.view.x / z) * k, y + (-ws.view.y / z) * k, (viewport.clientWidth / z) * k, (viewport.clientHeight / z) * k);
  c.onpointerdown = (e) => {
    c.setPointerCapture(e.pointerId);
    const go = (ev) => {
      const r = c.getBoundingClientRect();
      const dx = (ev.clientX - r.left - x) / k, dy = (ev.clientY - r.top - y) / k;
      ws.view.x = viewport.clientWidth / 2 - dx * z;
      ws.view.y = viewport.clientHeight / 2 - dy * z;
      ws.redraw();
      renderNavigator();
    };
    go(e);
    c.onpointermove = go;
    c.onpointerup = () => (c.onpointermove = null);
  };
}

function renderInfo() {
  const box = panels.info;
  clear(box.values);
  const doc = ws.doc;
  if (!doc) return;
  let rgb = "—";
  if (pointer && pointer.x >= 0 && pointer.y >= 0 && pointer.x < doc.width && pointer.y < doc.height) {
    const d = ctx(doc.composite()).getImageData(Math.floor(pointer.x), Math.floor(pointer.y), 1, 1).data;
    rgb = `R ${d[0]}  G ${d[1]}  B ${d[2]}  A ${d[3]}`;
  }
  box.values.append(
    el("div.row", el("label", "Pointer"), el("span", pointer ? `${Math.floor(pointer.x)}, ${Math.floor(pointer.y)} px` : "—")),
    el("div.row", el("label", "Colour"), el("span", { style: { fontFamily: "var(--mono)" } }, rgb)),
    el("div.row", el("label", "Document"), el("span", `${doc.width} × ${doc.height} px`)),
    el("div.row", el("label", "Selection"), el("span", doc.selection ? (() => { const b = im.maskBounds(doc.selection); return b ? `${b.w} × ${b.h} at ${b.x}, ${b.y}` : "empty"; })() : "none")));
}
const renderInfoSoon = debounce(renderInfo, 40);

function renderHistogram() {
  const c = panels.histogram;
  const doc = ws.doc;
  const g = c.getContext("2d");
  const W = c.width = c.clientWidth || 260, H = c.height = 90;
  g.clearRect(0, 0, W, H);
  if (!doc) return;
  const small = im.resize(doc.composite(), Math.min(400, doc.width), Math.min(400, doc.width) * doc.height / doc.width, "bilinear");
  const h = im.histogram(pixels(small));
  const max = Math.max(...h.l.slice(1, 255)) || 1;
  for (const [ch, col] of [["r", "rgba(255,80,80,0.5)"], ["g", "rgba(80,220,100,0.5)"], ["b", "rgba(80,140,255,0.5)"]]) {
    g.fillStyle = col;
    for (let x = 0; x < 256; x++) { const v = Math.min(H, (h[ch][x] / max) * H); g.fillRect((x / 256) * W, H - v, W / 256 + 0.5, v); }
  }
}

ws.showProperties = () => { panels.mid && panels.mid.show("properties"); renderProperties(); };

function renderProperties() {
  const box = panels.properties;
  clear(box);
  const doc = ws.doc;
  if (!doc) return box.append(el("div.empty", "No document"));
  const l = doc.active;
  if (!l) return;
  box.append(el("div.prop-title", icon({ text: "text", shape: "shape", adjustment: "adjust", fill: "bucket", vector: "pen" }[l.type] || "layers"), l.name));
  if (l.type === "adjustment") {
    const def = ADJUSTMENTS[l.adjust.kind];
    const params = structuredClone(l.adjust.params);
    const commit = debounce(() => { doc.update(l.id, { adjust: { ...l.adjust, params: structuredClone(params) } }); doc.history("Edit " + def.label); }, 250);
    const live = () => { doc.layers[doc.index(l.id)] = { ...doc.layer(l.id), adjust: { ...l.adjust, params: structuredClone(params) } }; doc.changed("all"); commit(); };
    box.append(dlg.paramControls(def.params, params, live));
    if (["levels", "curves", "brightnessContrast", "exposure"].includes(l.adjust.kind)) box.append(el("div.row", el("button.btn.small", { type: "button", on: { click: () => { for (const p of def.params) params[p.key] = structuredClone(p.value); doc.update(l.id, { adjust: { ...l.adjust, params } }); doc.history("Reset"); renderProperties(); } } }, "Reset")));
  } else if (l.type === "text") {
    const t = l.text;
    const set = (k, v) => { doc.update(l.id, { text: { ...doc.layer(l.id).text, [k]: v } }); doc.history("Edit Text"); };
    box.append(
      propRow("Text", el("textarea.field", { rows: 3, style: { width: "100%" }, value: t.content, on: { change: (e) => set("content", e.target.value), keydown: (e) => e.stopPropagation() } })),
      propRow("Size", spin({ value: t.size, min: 1, max: 1000, unit: " pt", onCommit: (v) => set("size", v) }).node),
      propRow("Colour", colorButton(t.color, (c) => set("color", c))),
      propRow("Align", segmented([{ value: "left", label: "Left" }, { value: "center", label: "Center" }, { value: "right", label: "Right" }], t.align, (v) => set("align", v))),
      propRow("Bold", toggle(t.bold, (v) => set("bold", v))), propRow("Italic", toggle(t.italic, (v) => set("italic", v))),
      propRow("Leading", spin({ value: t.leading, min: 0.5, max: 4, step: 0.05, onCommit: (v) => set("leading", v) }).node),
      propRow("Tracking", spin({ value: t.tracking || 0, min: -50, max: 200, onCommit: (v) => set("tracking", v) }).node));
  } else if (l.type === "shape") {
    const s = l.shape;
    const set = (k, v) => { doc.update(l.id, { shape: { ...doc.layer(l.id).shape, [k]: v } }); doc.history("Edit Shape"); };
    box.append(
      propRow("X", spin({ value: Math.round(s.x), min: -30000, max: 30000, unit: " px", onCommit: (v) => set("x", v) }).node),
      propRow("Y", spin({ value: Math.round(s.y), min: -30000, max: 30000, unit: " px", onCommit: (v) => set("y", v) }).node),
      propRow("Width", spin({ value: Math.round(s.w), min: -30000, max: 30000, unit: " px", onCommit: (v) => set("w", v) }).node),
      propRow("Height", spin({ value: Math.round(s.h), min: -30000, max: 30000, unit: " px", onCommit: (v) => set("h", v) }).node),
      propRow("Fill", el("div", { style: { display: "flex", gap: "6px" } }, toggle(!!s.fill, (v) => set("fill", v ? ws.colors.fg : null)), s.fill ? colorButton(s.fill, (c) => set("fill", c)) : null)),
      propRow("Stroke", el("div", { style: { display: "flex", gap: "6px" } }, toggle(s.strokeWidth > 0, (v) => { set("strokeWidth", v ? 4 : 0); if (v && !s.stroke) set("stroke", ws.colors.bg); }), s.stroke ? colorButton(s.stroke, (c) => set("stroke", c)) : null)),
      propRow("Stroke width", spin({ value: s.strokeWidth, min: 0, max: 200, unit: " px", onCommit: (v) => set("strokeWidth", v) }).node),
      s.kind === "rect" ? propRow("Corner radius", spin({ value: s.radius || 0, min: 0, max: 2000, unit: " px", onCommit: (v) => set("radius", v) }).node) : null,
      s.kind === "polygon" ? propRow("Sides", spin({ value: s.sides || 6, min: 3, max: 64, onCommit: (v) => set("sides", v) }).node) : null);
  } else if (l.type === "vector") {
    box.append(vectorProperties(l));
  } else if (l.type === "fill") {
    box.append(propRow("Colour", colorButton(l.fill.color, (c) => { doc.update(l.id, { fill: { color: c } }); doc.history("Fill Colour"); })));
  } else {
    box.append(
      propRow("X", spin({ value: l.x, min: -30000, max: 30000, unit: " px", onCommit: (v) => { doc.update(l.id, { x: Math.round(v) }); doc.history("Move"); } }).node),
      propRow("Y", spin({ value: l.y, min: -30000, max: 30000, unit: " px", onCommit: (v) => { doc.update(l.id, { y: Math.round(v) }); doc.history("Move"); } }).node),
      l.canvas ? el("div.row.muted", `${l.canvas.width} × ${l.canvas.height} px`) : null);
  }
  if (l.mask) box.append(section("Mask", true,
    propRow("Enabled", toggle(l.maskOn, (v) => { doc.update(l.id, { maskOn: v }); doc.history("Toggle Mask"); })),
    propRow("Density", spin({ value: 100, min: 0, max: 100, unit: "%", onCommit: (v) => {
      const m = cloneCanvas(l.mask), g = ctx(m);
      g.globalAlpha = 1 - v / 100; g.fillStyle = "#fff"; g.fillRect(0, 0, m.width, m.height);
      doc.update(l.id, { mask: m }); doc.history("Mask Density");
    } }).node),
    propRow("Feather", spin({ value: 0, min: 0, max: 250, unit: " px", onCommit: (v) => { if (v > 0) { doc.update(l.id, { mask: im.featherMask(l.mask, v) }); doc.history("Mask Feather"); } } }).node),
    el("div.row", el("button.btn.small", { type: "button", on: { click: () => { doc.update(l.id, { mask: fromImageData(im.ADJUSTMENTS.invert.apply(pixels(l.mask), {})) }); doc.history("Invert Mask"); } } }, "Invert"), el("button.btn.small", { type: "button", on: { click: applyMask } }, "Apply"))));
}

function adjustmentsPanel() {
  const grid = el("div.adjgrid");
  for (const [k, d] of Object.entries(ADJUSTMENTS)) grid.append(el("button.btn.small", { type: "button", dataset: { tip: "New " + d.label + " adjustment layer" }, on: { click: () => ws.doc && dlg.addAdjustmentLayer(ws, k) } }, d.label));
  return el("div", el("div.note", { style: { padding: "8px" } }, "Adds a non-destructive adjustment layer above the active layer."), grid);
}

const refreshPanels = debounce((kind) => {
  renderLayers();
  renderHistory();
  renderProperties();
  renderTabs();
  if (kind !== "layers") { renderNavigator(); renderHistogram(); }
  renderInfo();
  status();
  ctxRef && ctxRef.refresh();
}, 30);

// --- vector paths -------------------------------------------------------------------------
const isVector = () => !!(ws.doc && ws.doc.active && ws.doc.active.type === "vector");

function docFromSvg(bytes, name) {
  const s = vec.importSvg(new TextDecoder().decode(bytes));
  const doc = new Doc(s.width, s.height, name);
  const bg = canvas(s.width, s.height), g = ctx(bg);
  g.fillStyle = "#ffffff";
  g.fillRect(0, 0, s.width, s.height);
  doc.layers.push(newLayer({ name: "Background", canvas: bg }));
  const r = vec.renderVector(s.vector);
  const l = newLayer({ name: name.replace(/\.[^.]+$/, ""), type: "vector", vector: s.vector, canvas: r.canvas, x: r.x, y: r.y });
  doc.layers.push(l);
  doc.activeId = l.id;
  doc.history("Open", true);
  return doc;
}

// Change paths of the active vector layer (the selected ones, or all).
function editPaths(label, fn) {
  const l = ws.doc && ws.doc.active;
  if (!l || l.type !== "vector") return;
  const v = structuredClone(l.vector);
  for (const i of vec.selectedPaths(l)) fn(v.paths[i]);
  vec.updateVector(ws.doc, l.id, v);
  ws.doc.history(label);
  renderProperties();
}

function pathToSelection() {
  const l = ws.doc.active;
  ws.doc.setSelection(vec.selectionFromVector(l.vector, ws.doc.width, ws.doc.height), "Path to Selection");
}

function pathFromSelection() {
  const v = vec.vectorFromSelection(ws.doc.selection);
  if (!v.paths[0].subpaths.length) return toast("The selection is empty.", { icon: "info" });
  const r = vec.renderVector(v);
  ws.doc.add(newLayer({ name: "Work Path", type: "vector", vector: v, canvas: r.canvas, x: r.x, y: r.y }));
  ws.doc.history("Make Work Path");
  toast(`Work path with ${v.paths[0].subpaths.length} outline${v.paths[0].subpaths.length > 1 ? "s" : ""}`, { icon: "pen" });
}

function shapeToPath() {
  const l = ws.doc.active;
  const v = vec.vectorFromShape(l.shape);
  const r = vec.renderVector(v);
  ws.doc.update(l.id, { type: "vector", shape: null, vector: v, canvas: r.canvas, x: r.x, y: r.y });
  ws.doc.history("Convert to Path");
}

function makeCompound() {
  const l = ws.doc.active;
  const ids = vec.selectedPaths(l);
  if (ids.length < 2 && l.vector.paths.length >= 2 && vec.selection.size) return toast("Select points on two or more paths (Direct Selection, Shift-click).", { icon: "info" });
  const use = ids.length >= 2 ? ids : l.vector.paths.map((_, i) => i);
  if (use.length < 2) return toast("A compound path needs two or more paths.", { icon: "info" });
  const v = structuredClone(l.vector);
  const first = v.paths[use[0]];
  for (const i of use.slice(1)) first.subpaths.push(...v.paths[i].subpaths);
  first.fillRule = "evenodd";
  v.paths = v.paths.filter((_, i) => !use.slice(1).includes(i));
  vec.selection.clear();
  vec.updateVector(ws.doc, l.id, v);
  ws.doc.history("Make Compound Path");
}

function releaseCompound() {
  const l = ws.doc.active;
  const v = structuredClone(l.vector);
  v.paths = v.paths.flatMap((p) => (p.subpaths.length > 1 ? p.subpaths.map((sp, k) => ({ ...structuredClone(p), name: p.name + " " + (k + 1), subpaths: [sp], fillRule: "nonzero" })) : [p]));
  vec.selection.clear();
  vec.updateVector(ws.doc, l.id, v);
  ws.doc.history("Release Compound Path");
}

async function exportSvgCmd() {
  const doc = ws.doc;
  const path = await choose({ mode: "save", title: "Export as SVG", folder: folderOf(doc.path), name: doc.name.replace(/\.[^.]+$/, "") + ".svg", filters: [{ name: "SVG", ext: ["svg"] }], purpose: "photo-export" });
  if (!path) return;
  const text = await vec.exportSvg(doc, (l) => {
    const c = doc.layerOnDoc ? doc.layerOnDoc(l) : null;
    if (!c) return null;
    const b = im.trimBounds(c);
    if (!b) return null;
    const piece = canvas(b.w, b.h);
    ctx(piece).drawImage(c, -b.x, -b.y);
    return { c: piece, x: b.x, y: b.y };
  });
  await fs.write(path, new TextEncoder().encode(text));
  toast("Exported " + path.split(/[\\/]/).pop(), { icon: "export" });
}

function vectorProperties(l) {
  const ids = vec.selectedPaths(l);
  const p = l.vector.paths[ids[0]];
  if (!p) return el("div.empty", "No paths");
  const set = (label, fn) => editPaths(label, fn);
  const fillKind = !p.fill ? "none" : typeof p.fill === "string" ? "solid" : p.fill.type;
  const solid = typeof p.fill === "string" ? p.fill : p.fill ? p.fill.from : ws.colors.fg;
  const box = el("div",
    el("div.row.muted", `${l.vector.paths.length} path${l.vector.paths.length > 1 ? "s" : ""}` + (vec.selection.size ? ` · editing ${ids.length}` : " · editing all") + ` · ${l.vector.paths.reduce((a, q) => a + q.subpaths.reduce((b, s) => b + s.nodes.length, 0), 0)} points`),
    section("Fill", true,
      propRow("Type", segmented([{ value: "none", label: "None" }, { value: "solid", label: "Solid" }, { value: "linear", label: "Linear" }, { value: "radial", label: "Radial" }], fillKind, (k) => set("Fill", (q) => { q.fill = k === "none" ? null : k === "solid" ? solid : { type: k, from: solid, to: ws.colors.bg, angle: 0 }; }))),
      fillKind === "solid" ? propRow("Colour", colorButton(p.fill, (c) => set("Fill Colour", (q) => (q.fill = c)))) : null,
      fillKind === "linear" || fillKind === "radial" ? propRow("From", colorButton(p.fill.from, (c) => set("Gradient", (q) => q.fill && typeof q.fill === "object" && (q.fill.from = c)))) : null,
      fillKind === "linear" || fillKind === "radial" ? propRow("To", colorButton(p.fill.to, (c) => set("Gradient", (q) => q.fill && typeof q.fill === "object" && (q.fill.to = c)))) : null,
      fillKind === "linear" ? propRow("Angle", spin({ value: p.fill.angle || 0, min: -360, max: 360, unit: "°", onCommit: (v) => set("Gradient Angle", (q) => q.fill && typeof q.fill === "object" && (q.fill.angle = v)) }).node) : null,
      propRow("Even-odd (holes)", toggle(p.fillRule === "evenodd", (v) => set("Fill Rule", (q) => (q.fillRule = v ? "evenodd" : "nonzero"))))),
    section("Stroke", true,
      propRow("Stroke", el("div", { style: { display: "flex", gap: "6px" } }, toggle(!!p.stroke && p.width > 0, (v) => set("Stroke", (q) => { q.stroke = v ? q.stroke || ws.colors.bg : null; if (v && !q.width) q.width = 3; })), p.stroke ? colorButton(typeof p.stroke === "string" ? p.stroke : p.stroke.from, (c) => set("Stroke Colour", (q) => (q.stroke = c))) : null)),
      propRow("Width", spin({ value: p.width || 0, min: 0, max: 1000, step: 0.5, unit: " px", onCommit: (v) => set("Stroke Width", (q) => (q.width = v)) }).node),
      propRow("Cap", segmented([{ value: "butt", label: "Butt" }, { value: "round", label: "Round" }, { value: "square", label: "Square" }], p.cap || "round", (v) => set("Stroke Cap", (q) => (q.cap = v)))),
      propRow("Join", segmented([{ value: "miter", label: "Miter" }, { value: "round", label: "Round" }, { value: "bevel", label: "Bevel" }], p.join || "round", (v) => set("Stroke Join", (q) => (q.join = v)))),
      propRow("Dashes", spin({ value: p.dash ? p.dash[0] : 0, min: 0, max: 500, unit: " px", onCommit: (v) => set("Dashes", (q) => (q.dash = v > 0 ? [v, q.dash ? q.dash[1] : v] : null)) }).node),
      propRow("Gaps", spin({ value: p.dash ? p.dash[1] : 0, min: 0, max: 500, unit: " px", onCommit: (v) => set("Dashes", (q) => (q.dash = q.dash ? [q.dash[0], v] : null)) }).node)),
    propRow("Path opacity", spin({ value: Math.round((p.opacity ?? 1) * 100), min: 0, max: 100, unit: "%", onCommit: (v) => set("Path Opacity", (q) => (q.opacity = v / 100)) }).node),
    el("div.row", { style: { flexWrap: "wrap", gap: "4px" } },
      el("button.btn.small", { type: "button", on: { click: pathToSelection } }, "Make Selection"),
      el("button.btn.small", { type: "button", on: { click: makeCompound } }, "Compound"),
      el("button.btn.small", { type: "button", on: { click: releaseCompound } }, "Release"),
      el("button.btn.small", { type: "button", on: { click: () => run("photo.layer.rasterize") } }, "Rasterize")));
  return box;
}

// --- tools UI ---
function setTool(id) {
  if (ft) commitTransform();
  const t = TOOLS.find((x) => x.id === id);
  if (!t) return;
  if (ws.tool && ws.tool.deactivate) ws.tool.deactivate(ws);
  ws.tool = t;
  if (t.activate && ws.doc) t.activate(ws);
  save("photo:tool", id);
  const groupPick = store("photo:groupPick", {});
  groupPick[t.group] = id;
  save("photo:groupPick", groupPick);
  renderToolstrip();
  renderOptions();
  viewport.style.cursor = t.cursor || "default";
  ws.redraw();
}

function renderToolstrip() {
  clear(toolstrip);
  const groupPick = store("photo:groupPick", {});
  for (const gname of (PROFILES[profile] || PROFILES.raster).groups) {
    if (gname === "-") { toolstrip.append(el("div.sep")); continue; }
    const members = TOOLS.filter((t) => t.group === gname);
    const shown = members.find((t) => t.id === (ws.tool && ws.tool.group === gname ? ws.tool.id : groupPick[gname])) || members[0];
    const b = el("button.iconbtn" + (ws.tool && ws.tool.group === gname ? ".active" : ""), { type: "button", dataset: { tip: shown.name, key: shown.key } }, icon(shown.icon), members.length > 1 ? el("i.more") : null);
    b.addEventListener("click", () => setTool(shown.id));
    const menu = () => showMenu(members.map((t) => ({ label: t.name, icon: t.icon, key: t.key, checked: ws.tool && ws.tool.id === t.id, action: () => setTool(t.id) })), b.getBoundingClientRect().right + 2, b.getBoundingClientRect().top);
    b.addEventListener("contextmenu", (e) => { e.preventDefault(); if (members.length > 1) menu(); });
    let hold;
    b.addEventListener("pointerdown", () => { if (members.length > 1) hold = setTimeout(menu, 450); });
    b.addEventListener("pointerup", () => clearTimeout(hold));
    toolstrip.append(b);
  }
  const fgSw = el("button.fg", { type: "button", style: { background: ws.colors.fg }, dataset: { tip: "Foreground colour" }, on: { click: (e) => pickColor(e.currentTarget, ws.colors.fg, (c) => ws.setColors(c, null)) } });
  const bgSw = el("button.bg2", { type: "button", style: { background: ws.colors.bg }, dataset: { tip: "Background colour" }, on: { click: (e) => pickColor(e.currentTarget, ws.colors.bg, (c) => ws.setColors(null, c)) } });
  toolstrip.append(el("div.colors", fgSw, bgSw),
    el("div", { style: { display: "flex", gap: "2px" } }, iconButton("swap", "Swap (X)", () => run("photo.colors.swap")), el("button.iconbtn", { type: "button", dataset: { tip: "Default colours (D)" }, style: { fontSize: "10px" }, on: { click: () => run("photo.colors.default") } }, "◩")),
    el("div.sep"),
    el("button.iconbtn" + (ws.doc && ws.doc.editingMask ? ".active" : ""), { type: "button", dataset: { tip: "Edit layer mask", key: "Q" }, on: { click: () => run("photo.mask.toggleEdit") } }, icon("mask")));
}

function renderOptions() {
  clear(optionsBar);
  if (ft) {
    optionsBar.append(el("span.label", "Free Transform"),
      el("div", { style: { width: "110px" } }, spin({ value: Math.round(ft.sx * 100), min: -5000, max: 5000, unit: "%", label: "W", onChange: (v) => { ft.sx = v / 100; ws.redraw(); } }).node),
      el("div", { style: { width: "110px" } }, spin({ value: Math.round(ft.sy * 100), min: -5000, max: 5000, unit: "%", label: "H", onChange: (v) => { ft.sy = v / 100; ws.redraw(); } }).node),
      el("div", { style: { width: "110px" } }, spin({ value: Math.round((ft.rot * 180) / Math.PI), min: -360, max: 360, unit: "°", label: "∠", onChange: (v) => { ft.rot = (v * Math.PI) / 180; ws.redraw(); } }).node),
      el("span.sep"),
      el("button.btn.small", { type: "button", on: { click: cancelTransform } }, "Cancel"),
      el("button.btn.small.primary", { type: "button", on: { click: commitTransform } }, icon("check"), "Apply"));
    return;
  }
  if (!ws.tool) return;
  optionsBar.append(el("span.tooltitle", icon(ws.tool.icon), ws.tool.name), el("span.sep"), ...(ws.tool.options ? ws.tool.options(ws) : []));
}

function status() {
  if (!ctxRef) return;
  const d = ws.doc;
  ctxRef.statusRight(d ? `${Math.round(ws.view.zoom * 100)}%   ${d.width} × ${d.height} px   ${d.layers.length} layer${d.layers.length > 1 ? "s" : ""}` : "");
}

// --- pointer & keys -----------------------------------------------------------------------
function bindViewport() {
  let active = null;
  viewport.addEventListener("pointerdown", (e) => {
    if (!ws.doc || e.target !== view) return;
    viewport.focus({ preventScroll: true });
    const p = ws.toDoc(e);
    if (e.button === 1 || spaceHand) {
      const h = TOOLS.find((t) => t.id === "hand");
      active = h;
      h.down(e, p, ws);
    } else if (e.button === 0) {
      if (ft) { transformDown(e, p); active = { move: (ev, q) => transformMove(ev, q), up: () => (ft && (ft.drag = null)) }; }
      else if (ws.tool) {
        // Guides: drag a guide that is under the pointer.
        const z = ws.view.zoom;
        const gi = ws.doc.guides.findIndex((g) => Math.abs((g.axis === "x" ? p.x : p.y) - g.pos) * z < 4);
        if (gi >= 0 && ws.tool.id === "move") {
          const gd = ws.doc.guides[gi];
          active = { move: (ev, q) => { gd.pos = Math.round(gd.axis === "x" ? q.x : q.y); ws.redraw(); }, up: (ev, q) => { if ((gd.axis === "x" ? q.x : q.y) < 0) ws.doc.guides.splice(ws.doc.guides.indexOf(gd), 1); ws.redraw(); } };
        } else {
          active = ws.tool;
          ws.tool.down && ws.tool.down(e, p, ws);
        }
      }
    } else return;
    view.setPointerCapture(e.pointerId);
    ws.redraw();
  });
  viewport.addEventListener("pointermove", (e) => {
    if (!ws.doc) return;
    const p = ws.toDoc(e);
    pointer = p;
    if (active && active.move) active.move(e, p, ws);
    else if (ws.tool && ws.tool.hover) ws.tool.hover(p, ws);
    ws.redraw();
    renderInfoSoon();
  });
  viewport.addEventListener("pointerup", (e) => {
    if (!active) return;
    const a = active;
    active = null;
    const p = ws.toDoc(e);
    if (a.up) a.up(e, p, ws);
    ws.redraw();
  });
  viewport.addEventListener("pointerleave", () => { pointer = null; ws.redraw(); });
  viewport.addEventListener("dblclick", (e) => {
    if (e.target === emptyState || emptyState.contains(e.target)) return run("photo.new");
    if (ws.doc && ws.tool && ws.tool.dbl) { ws.tool.dbl(ws.toDoc(e), ws); ws.redraw(); }
  });
  viewport.addEventListener("wheel", (e) => {
    if (!ws.doc) return;
    e.preventDefault();
    if (e.ctrlKey || e.metaKey || e.altKey) ws.zoomAt(Math.exp(-e.deltaY * (e.deltaMode ? 0.05 : 0.0025)), e.clientX, e.clientY);
    else { ws.view.x -= e.shiftKey ? e.deltaY : e.deltaX; ws.view.y -= e.shiftKey ? 0 : e.deltaY; syncView(); ws.redraw(); }
    renderNavigatorSoon();
  }, { passive: false });
  contextMenu(viewport, (e) => {
    if (!ws.doc) return [item("photo.new"), item("app.open")];
    const doc = ws.doc;
    if (ft) return [{ label: "Apply Transform", key: "Enter", action: commitTransform }, { label: "Cancel", key: "Escape", action: cancelTransform }, "-", { label: "Flip Horizontal", action: () => { ft.sx = -ft.sx; ws.redraw(); } }, { label: "Flip Vertical", action: () => { ft.sy = -ft.sy; ws.redraw(); } }, { label: "Rotate 90° CW", action: () => { ft.rot += Math.PI / 2; ws.redraw(); } }];
    if (doc.selection) return [item("photo.select.none"), item("photo.select.inverse"), "-", { label: "Feather…", action: () => modifySelection("feather") }, { label: "Expand…", action: () => modifySelection("grow") }, { label: "Contract…", action: () => modifySelection("shrink") }, "-", item("photo.layer.viaCopy"), item("photo.layer.viaCut"), "-", item("photo.edit.fill"), item("photo.edit.stroke"), item("photo.edit.transform"), "-", { label: "Make Layer Mask", icon: "mask", action: () => addMask(true) }];
    return [item("photo.edit.undo"), item("photo.edit.redo"), "-", item("photo.edit.paste"), item("photo.select.all"), "-", item("photo.layer.new"), item("photo.layer.duplicate"), item("photo.edit.transform"), "-", item("photo.view.fit"), item("photo.view.actual"), "-", { label: "Pick Colour Here", icon: "eyedropper", action: () => pick(ws, ws.toDoc(e)) }];
  });
  viewport.addEventListener("keydown", (e) => {
    if (isTyping(e)) return;
    if (ft) {
      if (e.key === "Enter") { e.preventDefault(); commitTransform(); return; }
      if (e.key === "Escape") { e.preventDefault(); cancelTransform(); return; }
    }
    if (ws.tool && ws.tool.onKey && ws.tool.onKey(e, ws)) { e.preventDefault(); e.stopPropagation(); return; }
    if (e.key.startsWith("Arrow") && ws.tool && ws.tool.id === "move" && !e.metaKey && !e.ctrlKey) {
      e.preventDefault();
      const s = e.shiftKey ? 10 : 1;
      ws.tool.nudge(ws, e.key === "ArrowLeft" ? -s : e.key === "ArrowRight" ? s : 0, e.key === "ArrowUp" ? -s : e.key === "ArrowDown" ? s : 0);
    }
  });
  addEventListener("keydown", (e) => {
    if (e.code === "Space" && !isTyping(e) && !spaceHand && root.classList.contains("active")) { spaceHand = true; viewport.style.cursor = "grab"; }
  });
  addEventListener("keyup", (e) => {
    if (e.code === "Space" && spaceHand) { spaceHand = false; viewport.style.cursor = (ws.tool && ws.tool.cursor) || "default"; }
  });
  // Drag guides out of the rulers.
  for (const [r, axis] of [[rulerH, "y"], [rulerV, "x"]]) r.addEventListener("pointerdown", (e) => {
    if (!ws.doc) return;
    const gd = { axis, pos: 0 };
    ws.doc.guides.push(gd);
    r.setPointerCapture(e.pointerId);
    r.onpointermove = (ev) => { const q = ws.toDoc(ev); gd.pos = Math.round(axis === "x" ? q.x : q.y); ws.redraw(); };
    r.onpointerup = () => { r.onpointermove = null; };
  });
  new ResizeObserver(() => { ws.redraw(); renderNavigatorSoon(); }).observe(viewport);
}
const renderNavigatorSoon = debounce(() => renderNavigator(), 60);

// --- commands & menus -------------------------------------------------------------------
const has = () => !!ws.doc;
const hasSel = () => !!(ws.doc && ws.doc.selection);

function commands() {
  const C = (id, label, run, extra = {}) => ({ id: "photo." + id, label, run, scope: "photo", enabled: extra.always ? undefined : has, ...extra });
  registerAll([
    C("new", "New…", async () => { const v = await dlg.newDocument(); if (v) attach(Doc.blank(v.width, v.height, v.bg, v.name || "Untitled")); }, { key: "Mod+N", icon: "plus", always: true, category: "File" }),
    C("place", "Place Image…", placeImage, { key: "Mod+Shift+O", icon: "image", category: "File" }),
    C("save", "Save", () => saveDoc(false), { key: "Mod+S", icon: "save", category: "File" }),
    C("saveAs", "Save As…", () => saveDoc(true), { key: "Mod+Shift+S", category: "File" }),
    C("export", "Export As…", () => exportDoc(false), { key: "Mod+Alt+Shift+W", icon: "export", category: "File" }),
    C("quickExport", "Quick Export as PNG", () => exportDoc(true), { key: "Mod+Shift+E", category: "File" }),
    C("close", "Close", () => closeDoc(ws.doc), { key: "Mod+W", category: "File" }),
    C("revert", "Revert", () => ws.doc.jump(0), { category: "File" }),

    C("edit.undo", "Undo", () => ws.doc.undo(), { key: "Mod+Z", icon: "undo", category: "Edit", enabled: () => ws.doc && ws.doc.undoStack.length > 1 }),
    C("edit.redo", "Redo", () => ws.doc.redo(), { key: "Mod+Shift+Z, Mod+Y", icon: "redo", category: "Edit", enabled: () => ws.doc && ws.doc.redoStack.length > 0 }),
    C("edit.cut", "Cut", () => copy(false, true), { key: "Mod+X", icon: "cut", category: "Edit" }),
    C("edit.copy", "Copy", () => copy(false), { key: "Mod+C", icon: "copy", category: "Edit" }),
    C("edit.copyMerged", "Copy Merged", () => copy(true), { key: "Mod+Shift+C", category: "Edit" }),
    C("edit.paste", "Paste", () => paste(false), { key: "Mod+V", icon: "paste", category: "Edit", always: true }),
    C("edit.pasteInPlace", "Paste in Place", () => paste(true), { key: "Mod+Shift+V", category: "Edit" }),
    C("edit.clear", "Clear", () => clearSelection(), { key: "Delete, Backspace", category: "Edit" }),
    C("edit.fill", "Fill…", fillDialog, { key: "Shift+F5", icon: "bucket", category: "Edit" }),
    C("edit.fillFg", "Fill with Foreground", () => { ws.doc.filterActive((img) => { const c = fromImageData(img), g = ctx(c); if (ws.doc.active.lockAlpha) g.globalCompositeOperation = "source-atop"; g.fillStyle = ws.colors.fg; g.fillRect(0, 0, c.width, c.height); return pixels(c); }); ws.doc.history("Fill"); }, { key: "Alt+Backspace", category: "Edit" }),
    C("edit.stroke", "Stroke…", strokeSelection, { category: "Edit" }),
    C("edit.transform", "Free Transform", startTransform, { key: "Mod+T", icon: "resize", category: "Edit" }),
    C("edit.flipH", "Flip Layer Horizontal", () => flipLayer(true), { icon: "flipH", category: "Edit" }),
    C("edit.flipV", "Flip Layer Vertical", () => flipLayer(false), { icon: "flipV", category: "Edit" }),

    C("image.size", "Image Size…", () => dlg.imageSize(ws), { key: "Mod+Alt+I", category: "Image" }),
    C("image.canvas", "Canvas Size…", () => dlg.canvasSize(ws), { key: "Mod+Alt+C", category: "Image" }),
    C("image.rotCW", "Rotate 90° Clockwise", () => rotateCanvas(90), { icon: "rotate", category: "Image" }),
    C("image.rotCCW", "Rotate 90° Counter-Clockwise", () => rotateCanvas(-90), { category: "Image" }),
    C("image.rot180", "Rotate 180°", () => rotateCanvas(180), { category: "Image" }),
    C("image.flipH", "Flip Canvas Horizontal", () => rotateCanvas("h"), { category: "Image" }),
    C("image.flipV", "Flip Canvas Vertical", () => rotateCanvas("v"), { category: "Image" }),
    C("image.cropSel", "Crop to Selection", () => { const b = im.maskBounds(ws.doc.selection); if (b) ws.cropTo(b.x, b.y, b.w, b.h); }, { category: "Image", enabled: hasSel }),
    C("image.trim", "Trim Transparent Pixels", trim, { category: "Image" }),
    C("image.duplicate", "Duplicate", () => duplicateDoc(ws.doc), { category: "Image" }),
    C("image.autoTone", "Auto Tone", () => autoAdjust("tone"), { key: "Mod+Shift+L", category: "Image" }),
    C("image.autoContrast", "Auto Contrast", () => autoAdjust("contrast"), { key: "Mod+Alt+Shift+L", category: "Image" }),
    C("image.autoColor", "Auto Color", () => autoAdjust("color"), { key: "Mod+Shift+B", category: "Image" }),
    C("image.equalize", "Equalize", () => autoAdjust("equalize"), { category: "Image" }),
    ...Object.entries(ADJUSTMENTS).map(([k, d]) => C("adjust." + k, d.label + (d.params.length ? "…" : ""), () => (d.params.length ? dlg.adjustment(ws, k) : (ws.doc.filterActive((img) => d.apply(img, {})), ws.doc.history(d.label))), { category: "Adjustments", key: { levels: "Mod+L", curves: "Mod+M", hueSaturation: "Mod+U", colorBalance: "Mod+B", invert: "Mod+I", desaturate: "Mod+Shift+U", blackWhite: "Mod+Alt+Shift+B" }[k] })),

    C("layer.new", "New Layer", () => newLayerCmd(), { key: "Mod+Shift+N", icon: "plus", category: "Layer" }),
    C("layer.newFill", "New Color Fill Layer", () => newLayerCmd("fill"), { category: "Layer" }),
    C("layer.duplicate", "Duplicate Layer", duplicateLayer, { key: "Mod+J", icon: "copy", category: "Layer" }),
    C("layer.viaCopy", "Layer via Copy", () => { copy(false, false, true).then(() => paste(true, true)); }, { category: "Layer", enabled: hasSel }),
    C("layer.viaCut", "Layer via Cut", () => { copy(false, true, true).then(() => paste(true, true)); }, { key: "Mod+Shift+J", category: "Layer", enabled: hasSel }),
    C("layer.delete", "Delete Layer", deleteLayer, { icon: "trash", category: "Layer" }),
    C("layer.style", "Layer Style…", () => dlg.layerStyle(ws), { icon: "fx", category: "Layer" }),
    C("exportSvg", "Export as SVG…", exportSvgCmd, { category: "File" }),
    C("path.toSelection", "Make Selection from Path", pathToSelection, { key: "Mod+Enter", category: "Path", enabled: isVector }),
    C("path.fromSelection", "Make Path from Selection", pathFromSelection, { category: "Path", enabled: hasSel }),
    C("path.fromShape", "Convert Shape to Path", shapeToPath, { category: "Path", enabled: () => !!(ws.doc && ws.doc.active && ws.doc.active.type === "shape") }),
    C("path.compound", "Make Compound Path", makeCompound, { key: "Mod+8", category: "Path", enabled: isVector }),
    C("path.release", "Release Compound Path", releaseCompound, { key: "Mod+Alt+Shift+8", category: "Path", enabled: isVector }),
    C("path.fillRule", "Toggle Even-Odd Fill (holes)", () => editPaths("Fill Rule", (p) => (p.fillRule = p.fillRule === "evenodd" ? "nonzero" : "evenodd")), { category: "Path", enabled: isVector }),
    C("path.deletePoints", "Delete Selected Points", () => vec.deleteSelected(ws), { category: "Path", enabled: () => isVector() && vec.selection.size > 0 }),
    C("path.fill", "Fill Paths with Foreground", () => editPaths("Fill Path", (p) => (p.fill = ws.colors.fg)), { category: "Path", enabled: isVector }),
    C("path.stroke", "Stroke Paths with Background", () => editPaths("Stroke Path", (p) => { p.stroke = ws.colors.bg; if (!p.width) p.width = 3; }), { category: "Path", enabled: isVector }),
    C("layer.rasterize", "Rasterize", () => { ws.doc.rasterize(ws.doc.activeId); ws.doc.history("Rasterize"); }, { category: "Layer" }),
    C("layer.clip", "Create/Release Clipping Mask", () => { const l = ws.doc.active; ws.doc.update(l.id, { clip: !l.clip }); ws.doc.history("Clipping Mask"); }, { key: "Mod+Alt+G", category: "Layer" }),
    C("layer.front", "Bring to Front", () => arrange("front"), { key: "Mod+Shift+]", category: "Layer" }),
    C("layer.forward", "Bring Forward", () => arrange("forward"), { key: "Mod+]", category: "Layer" }),
    C("layer.backward", "Send Backward", () => arrange("backward"), { key: "Mod+[", category: "Layer" }),
    C("layer.back", "Send to Back", () => arrange("back"), { key: "Mod+Shift+[", category: "Layer" }),
    C("layer.mergeDown", "Merge Down", mergeDown, { key: "Mod+E", category: "Layer" }),
    C("layer.mergeVisible", "Merge Visible", () => mergeVisible(false), { key: "Mod+Shift+E", category: "Layer" }),
    C("layer.flatten", "Flatten Image", () => mergeVisible(true), { category: "Layer" }),
    C("mask.reveal", "Add Layer Mask: Reveal All", () => addMask(false, false), { category: "Layer" }),
    C("mask.hide", "Add Layer Mask: Hide All", () => addMask(false, true), { category: "Layer" }),
    C("mask.revealSel", "Add Layer Mask: Reveal Selection", () => addMask(true, false), { category: "Layer", enabled: hasSel }),
    C("mask.hideSel", "Add Layer Mask: Hide Selection", () => addMask(true, true), { category: "Layer", enabled: hasSel }),
    C("mask.apply", "Apply Layer Mask", applyMask, { category: "Layer", enabled: () => ws.doc && ws.doc.active && !!ws.doc.active.mask }),
    C("mask.toggleEdit", "Edit Layer Mask", () => { const d = ws.doc; if (!d.active.mask) addMask(false); else { d.editingMask = !d.editingMask; d.changed("layers"); renderToolstrip(); } }, { key: "Q", category: "Layer" }),
    ...Object.keys(ADJUSTMENTS).map((k) => C("adjLayer." + k, "New Adjustment Layer: " + ADJUSTMENTS[k].label, () => dlg.addAdjustmentLayer(ws, k), { category: "Layer" })),

    C("select.all", "All", () => ws.doc.selectAll(), { key: "Mod+A", category: "Select" }),
    C("select.none", "Deselect", () => ws.doc.setSelection(null, "Deselect"), { key: "Mod+D", category: "Select", enabled: hasSel }),
    C("select.reselect", "Reselect", () => ws.doc.lastSelection && ws.doc.setSelection(ws.doc.lastSelection, "Reselect"), { key: "Mod+Shift+D", category: "Select" }),
    C("select.inverse", "Inverse", () => ws.doc.invertSelection(), { key: "Mod+Shift+I", category: "Select" }),
    C("select.colorRange", "Color Range…", colorRange, { category: "Select" }),
    C("select.feather", "Feather…", () => modifySelection("feather"), { key: "Shift+F6", category: "Select", enabled: hasSel }),
    C("select.grow", "Expand…", () => modifySelection("grow"), { category: "Select", enabled: hasSel }),
    C("select.shrink", "Contract…", () => modifySelection("shrink"), { category: "Select", enabled: hasSel }),
    C("select.border", "Border…", () => modifySelection("border"), { category: "Select", enabled: hasSel }),
    C("select.smooth", "Smooth…", () => modifySelection("smooth"), { category: "Select", enabled: hasSel }),
    C("select.layer", "Load Layer Transparency", () => loadSelectionFromLayer(ws.doc.activeId), { category: "Select" }),
    C("select.toggleEdges", "Show Selection Edges", () => { ws.hideEdges = !ws.hideEdges; ws.redraw(); }, { key: "Mod+H", category: "View", checked: () => !ws.hideEdges }),

    ...Object.entries(dlg.FILTERS).flatMap(([group, list]) => Object.keys(list).map((name) => C("filter." + group + "." + name.replace(/[^A-Za-z]/g, ""), name, () => dlg.runFilter(ws, group, name), { category: "Filter: " + group }))),
    C("filter.last", "Last Filter", () => ws.lastFilter && ws.lastFilter(), { key: "Mod+Alt+F", category: "Filter", enabled: () => !!(ws.doc && ws.lastFilter) }),

    C("view.zoomIn", "Zoom In", () => ws.zoomTo(ws.view.zoom * 1.5), { key: "Mod+=, Mod++", icon: "zoom", category: "View" }),
    C("view.zoomOut", "Zoom Out", () => ws.zoomTo(ws.view.zoom / 1.5), { key: "Mod+-", icon: "zoomOut", category: "View" }),
    C("view.fit", "Fit on Screen", () => ws.fit(), { key: "Mod+0", icon: "maximize", category: "View" }),
    C("view.actual", "100%", () => ws.zoomTo(1), { key: "Mod+1, Mod+Alt+0", category: "View" }),
    C("view.rulers", "Rulers", () => { ws.showRulers = !ws.showRulers; save("photo:rulers", ws.showRulers); ws.redraw(); }, { key: "Mod+R", category: "View", checked: () => ws.showRulers }),
    C("view.grid", "Grid", () => { ws.showGrid = !ws.showGrid; ws.redraw(); }, { key: "Mod+'", category: "View", checked: () => ws.showGrid }),
    C("view.pixelGrid", "Pixel Grid", () => { ws.showPixelGrid = !ws.showPixelGrid; ws.redraw(); }, { category: "View", checked: () => ws.showPixelGrid }),
    C("view.clearGuides", "Clear Guides", () => { ws.doc.guides = []; ws.redraw(); }, { category: "View" }),
    C("view.newGuide", "New Guide…", async () => { const v = await dlg.form("New Guide", [{ key: "axis", label: "Orientation", type: "select", value: "x", options: [{ value: "x", label: "Vertical" }, { value: "y", label: "Horizontal" }] }, { key: "pos", label: "Position", value: 0, min: -30000, max: 30000, unit: " px" }]); if (v) { ws.doc.guides.push({ axis: v.axis, pos: v.pos }); ws.redraw(); } }, { category: "View" }),

    C("colors.swap", "Swap Colors", () => ws.setColors(ws.colors.bg, ws.colors.fg), { key: "X", always: true, category: "Color" }),
    C("colors.default", "Default Colors", () => ws.setColors("#000000", "#ffffff"), { key: "D", always: true, category: "Color" }),
    C("brush.smaller", "Decrease Brush Size", () => brushSize(-1), { key: "[", category: "Tool" }),
    C("brush.bigger", "Increase Brush Size", () => brushSize(1), { key: "]", category: "Tool" }),
    C("brush.softer", "Decrease Brush Hardness", () => brushHard(-25), { key: "Shift+[", category: "Tool" }),
    C("brush.harder", "Increase Brush Hardness", () => brushHard(25), { key: "Shift+]", category: "Tool" }),
    C("deselectEsc", "Cancel", () => { if (ws.doc && ws.doc.selection && !(ws.tool && ws.tool.onKey && ws.tool.onKey({ key: "Escape" }, ws))) ws.doc.setSelection(null, "Deselect"); }, { key: "Escape", palette: false }),
  ]);
  // Tool shortcuts: pressing a key repeatedly cycles through its group (Shift+key).
  const byKey = {};
  for (const t of TOOLS) (byKey[t.key] = byKey[t.key] || []).push(t);
  for (const [k, list] of Object.entries(byKey)) {
    const cycle = () => { const i = list.findIndex((t) => ws.tool && t.id === ws.tool.id); setTool(list[i >= 0 ? (i + 1) % list.length : 0].id); };
    register({ id: "photo.tool." + k, label: "Tool: " + list.map((t) => t.name).join(" / "), key: k, scope: "photo", category: "Tool", run: () => {
      if (ws.tool && list.includes(ws.tool)) return;
      const remembered = store("photo:groupPick", {})[list[0].group];
      setTool((list.find((t) => t.id === remembered) || list[0]).id);
    } });
    register({ id: "photo.toolcycle." + k, label: "Cycle " + list[0].name + " tools", key: "Shift+" + k, scope: "photo", palette: false, run: cycle });
  }
}

function brushSize(dir) {
  const key = { brush: "brush", pencil: "brush", eraser: "eraser", clone: "clone", heal: "heal", dodge: "dodge" }[ws.tool && ws.tool.id];
  if (!key) return;
  const o = toolSettings[key];
  const step = o.size < 10 ? 1 : o.size < 50 ? 5 : o.size < 100 ? 10 : 25;
  o.size = clamp(o.size + dir * step, 1, 2000);
  renderOptions();
  ws.redraw();
}

function brushHard(d) {
  const key = { brush: "brush", eraser: "eraser", clone: "clone", heal: "heal", dodge: "dodge" }[ws.tool && ws.tool.id];
  if (!key) return;
  toolSettings[key].hardness = clamp(toolSettings[key].hardness + d, 0, 100);
  renderOptions();
}

function menus() {
  const I = (id, extra) => item("photo." + id, extra);
  const filterMenu = Object.entries(dlg.FILTERS).map(([group, list]) => ({ label: group, submenu: Object.keys(list).map((name) => I("filter." + group + "." + name.replace(/[^A-Za-z]/g, ""))) }));
  const adjMenu = () => [
    I("adjust.brightnessContrast"), I("adjust.levels"), I("adjust.curves"), I("adjust.exposure"), "-",
    I("adjust.vibrance"), I("adjust.hueSaturation"), I("adjust.colorBalance"), I("adjust.blackWhite"), I("adjust.photoFilter"), "-",
    I("adjust.invert"), I("adjust.posterize"), I("adjust.threshold"), I("adjust.gradientMap"), "-",
    I("adjust.shadowsHighlights"), I("adjust.desaturate"), I("image.equalize"),
  ];
  return withExtensions("photo", [
    { label: "File", items: () => [I("new"), I("place"), "-", I("close"), I("save"), I("saveAs"), I("revert"), "-", I("export"), I("quickExport"), I("exportSvg")] },
    { label: "Edit", items: () => [I("edit.undo"), I("edit.redo"), "-", I("edit.cut"), I("edit.copy"), I("edit.copyMerged"), I("edit.paste"), I("edit.pasteInPlace"), I("edit.clear"), "-", I("edit.fill"), I("edit.stroke"), "-", I("edit.transform"), { label: "Transform", submenu: [I("edit.flipH"), I("edit.flipV")] }] },
    { label: "Image", items: () => [{ label: "Adjustments", submenu: adjMenu }, "-", I("image.autoTone"), I("image.autoContrast"), I("image.autoColor"), "-", I("image.size"), I("image.canvas"), { label: "Image Rotation", submenu: [I("image.rot180"), I("image.rotCW"), I("image.rotCCW"), "-", I("image.flipH"), I("image.flipV")] }, I("image.cropSel"), I("image.trim"), "-", I("image.duplicate")] },
    { label: "Layer", items: () => [I("layer.new"), I("layer.newFill"), { label: "New Adjustment Layer", submenu: Object.keys(ADJUSTMENTS).map((k) => I("adjLayer." + k, { label: ADJUSTMENTS[k].label })) }, I("layer.duplicate"), I("layer.delete"), "-", I("layer.viaCopy"), I("layer.viaCut"), "-", I("layer.style"), { label: "Layer Mask", submenu: [I("mask.reveal"), I("mask.hide"), I("mask.revealSel"), I("mask.hideSel"), "-", I("mask.apply"), I("mask.toggleEdit")] }, I("layer.clip"), "-", { label: "Arrange", submenu: [I("layer.front"), I("layer.forward"), I("layer.backward"), I("layer.back")] }, I("layer.rasterize"), "-", I("layer.mergeDown"), I("layer.mergeVisible"), I("layer.flatten")] },
    { label: "Path", items: () => [item("photo.tool.P", { label: "Pen Tool" }), item("photo.tool.A", { label: "Direct Selection Tool" }), "-", I("path.toSelection"), I("path.fromSelection"), I("path.fromShape"), "-", I("path.compound"), I("path.release"), I("path.fillRule"), "-", I("path.deletePoints"), I("path.fill"), I("path.stroke")] },
    { label: "Select", items: () => [I("select.all"), I("select.none"), I("select.reselect"), I("select.inverse"), "-", I("select.colorRange"), I("select.layer"), "-", { label: "Modify", submenu: [I("select.border"), I("select.smooth"), I("select.grow"), I("select.shrink"), I("select.feather")] }] },
    { label: "Filter", items: () => [I("filter.last"), "-", ...filterMenu] },
    { label: "View", items: () => [I("view.zoomIn"), I("view.zoomOut"), I("view.fit"), I("view.actual"), "-", I("view.rulers"), I("view.grid"), I("view.pixelGrid"), I("select.toggleEdges"), "-", I("view.newGuide"), I("view.clearGuides"), "-", item("app.theme")] },
  ]);
}

// --- mount ----------------------------------------------------------------------------------
export default Object.assign(ws, {
  menus,
  fileFilters: () => [{ name: "Images", ext: ["png", "jpg", "jpeg", "webp", "gif", "bmp", "avif", "svg", "psd", "cascadeimg"] }],
  docTitle: () => (ws.doc ? ws.doc.name + (ws.doc.dirty ? " — Edited" : "") : ""),
  dirty: () => ws.docs.some((d) => d.dirty),
  windowItems: () => [{ label: "Panels", submenu: [{ label: "Show/Hide Panels", key: "Tab", action: () => run("photo.panels") }] }],
  activate() { ws.redraw(); },
  // Switches between the Photo, Vector and Develop apps.
  setProfile(next) {
    const p = PROFILES[next] ? next : "raster";
    if (!toolstrip) return;
    const changed = p !== profile;
    profile = p;
    root.dataset.profile = p;
    if (changed || !ws.tool) setTool(PROFILES[p].tool);
    renderToolstrip();
    if (panels.mid && panels.mid.show) panels.mid.show(PROFILES[p].panel);
    if (develop) develop.refresh();
  },
  deactivate() {},
  api: {
    // Pixels of the active layer on a document-size canvas.
    activeLayerImageData: () => (ws.doc ? pixels(ws.doc.layerOnDoc(ws.doc.active)) : null),
    compositeImageData: () => (ws.doc ? pixels(ws.doc.composite()) : null),
    selectionImageData: () => (ws.doc && ws.doc.selection ? pixels(ws.doc.selection) : null),
    replaceActiveLayer(img, label = "Extension") { ws.doc.setPixels(ws.doc.activeId, fromImageData(img)); ws.doc.history(label); },
    addLayer(img, name = "Layer") { ws.doc.add(newLayer({ name, canvas: fromImageData(img) })); ws.doc.history("New Layer"); },
    setSelection(img) { ws.doc.setSelection(img ? fromImageData(img) : null, "Selection"); },
    get doc() { return ws.doc; },
  },
  async mount(r, context) {
    root = r;
    ctxRef = context;
    commands();
    register({ id: "photo.panels", label: "Show/Hide Panels", key: "Tab", scope: "photo", category: "Window", run: () => { body.toggle(2); body.toggle(0); } });

    view = el("canvas.view");
    emptyState = el("div.empty-doc", el("div.big", icon("photo")), el("h2", "No image open"),
      el("div.actions", el("button.btn.primary", { type: "button", on: { click: () => run("photo.new") } }, icon("plus"), "New…"), el("button.btn", { type: "button", on: { click: () => run("app.open") } }, icon("open"), "Open…")),
      el("p.muted", "Or drop images here. ", el("kbd", keyLabel("Mod+N")), " new, ", el("kbd", keyLabel("Mod+O")), " open."));
    rulerH = el("canvas.ruler.h");
    rulerV = el("canvas.ruler.v");
    viewport = el("div.viewport.photo-view", { tabindex: 0 }, view, emptyState);
    const stage = el("div.photo-stage", rulerH, rulerV, viewport);
    tabsBar = el("div.doctabs");
    optionsBar = el("div.toolbar.options");
    toolstrip = el("div.toolstrip");

    // Right column panels.
    const layersList = el("div.layers-list");
    const blend = el("select.field", { style: { flex: 1 }, on: { change: (e) => { ws.doc.update(ws.doc.activeId, { blend: e.target.value }); ws.doc.history("Blend Mode"); } } }, BLEND_MODES.map((b) => (b === "-" ? el("option", { disabled: true }, "──────") : el("option", { value: b[0] }, b[1]))));
    const opacity = spin({ value: 100, min: 0, max: 100, unit: "%", label: "Opacity", onChange: (v) => { const d = ws.doc; d.layers[d.index(d.activeId)] = { ...d.active, opacity: v / 100 }; d.changed("pixels"); }, onCommit: (v) => { ws.doc.update(ws.doc.activeId, { opacity: v / 100 }); ws.doc.history("Opacity"); } });
    const lockBtn = (k, ic, tip) => el("button.iconbtn", { type: "button", dataset: { k, tip }, on: { click: () => { const l = ws.doc && ws.doc.active; if (!l) return; ws.doc.update(l.id, { [k]: !l[k] }); ws.doc.history("Lock"); } } }, icon(ic));
    const locks = el("div.locks", el("span.muted", "Lock"), lockBtn("lockAlpha", "grid", "Lock transparent pixels"), lockBtn("lockPixels", "brush", "Lock image pixels"), lockBtn("lockPosition", "move", "Lock position"));
    const layersFooter = el("div.layers-foot",
      iconButton("link", "Clipping mask", () => run("photo.layer.clip"), "Mod+Alt+G"),
      iconButton("fx", "Layer style", () => run("photo.layer.style")),
      iconButton("mask", "Add layer mask", () => ws.doc && addMask(!!ws.doc.selection)),
      el("button.iconbtn", { type: "button", dataset: { tip: "New adjustment layer" }, on: { click: (e) => showMenu(Object.keys(ADJUSTMENTS).map((k) => ({ label: ADJUSTMENTS[k].label, action: () => ws.doc && dlg.addAdjustmentLayer(ws, k) })), e.clientX, e.clientY) } }, icon("adjust")),
      iconButton("plus", "New layer", () => run("photo.layer.new"), "Mod+Shift+N"),
      iconButton("trash", "Delete layer", () => run("photo.layer.delete")));
    panels.layers = { list: layersList, blend, opacity, locks };
    const layersPanel = el("div.layers-panel", el("div.layers-head", blend, el("div", { style: { width: "120px" } }, opacity.node)), locks, layersList, layersFooter);
    panels.history = el("div.list");
    panels.properties = el("div.props");
    panels.navigator = el("canvas.navigator");
    panels.histogram = el("canvas.histogram");
    panels.info = { values: el("div") };
    const infoPanel = el("div", panels.histogram, panels.info.values);

    const top = dock([{ id: "color", title: "Color", node: buildColorPanel() }, { id: "navigator", title: "Navigator", node: panels.navigator, onShow: () => renderNavigator() }, { id: "info", title: "Info", node: infoPanel, onShow: () => { renderHistogram(); renderInfo(); } }], "photo:top");
    develop = developPanel(ws);
    panels.mid = dock([{ id: "properties", title: "Properties", node: panels.properties }, { id: "adjustments", title: "Adjustments", node: adjustmentsPanel() }, { id: "develop", title: "Develop", node: develop, onShow: () => develop.refresh() }], "photo:mid");
    const bottom = dock([{ id: "layers", title: "Layers", node: layersPanel }, { id: "history", title: "History", node: panels.history }], "photo:bottom");
    const right = split("v", [{ node: top, size: 250, min: 120 }, { node: panels.mid, size: 220, min: 80 }, { node: bottom, size: "1fr" }], "photo:right");
    const center = el("div.photo-center", optionsBar, tabsBar, stage);
    const body = split("h", [{ node: toolstrip, size: 44, min: 44 }, { node: center, size: "1fr" }, { node: right, size: 290, min: 220 }], "photo:main");
    r.append(body);
    bindViewport();
    setTool(store("photo:tool", "brush"));
    renderTabs();
    refreshPanels("all");
    offerRecovery();
  },
});
