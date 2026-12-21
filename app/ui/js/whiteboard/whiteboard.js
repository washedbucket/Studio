// Whiteboard workspace (after Freeform): an endless board with twelve backgrounds and the tools to think on it:
// sticky notes, text, shapes, pen, marker and highlighter, frames, checklists, links, pictures and arrows between
// any two items. Boards are .cboard files that agents read and edit too (cascade-studio-whiteboard): the panel on
// the right shows the board as the agent sees it, and the plan its arrows draw.

import { el, clear, iconButton, segmented, prompt, toast, errorToast, store, save, isTyping } from "../ui.js";
import { split, dock } from "../dock.js";
import { registerAll, item } from "../commands.js";
import { choose } from "../files.js";
import { board as native, fs } from "../bridge.js";
import { withExtensions } from "../app.js";

const SVG = "http://www.w3.org/2000/svg";
const BACKGROUNDS = ["plain", "dots", "grid", "lines", "graph", "isometric", "hexagons", "music", "cornell", "blueprint", "chalkboard", "paper"];
const COLORS = { yellow: "#ffe27a", orange: "#ffbe7a", pink: "#ffb3c7", purple: "#d4b8ff", blue: "#a9d1ff", green: "#b6e8a8", gray: "#e3e3e6", white: "#ffffff", red: "#ff6b6b", black: "#222226" };
const SHAPES = ["rectangle", "rounded", "ellipse", "diamond", "triangle", "star", "hexagon", "cloud", "arrow"];
const TOOLS = [
  ["select", "pointer", "Select (V)"], ["hand", "hand", "Pan (H)"], ["sticky", "doc", "Sticky note (N)"], ["text", "text", "Text (T)"], ["shape", "shape", "Shape (S)"],
  ["pen", "pen", "Pen (P)"], ["marker", "brush", "Marker"], ["highlighter", "marker", "Highlighter"], ["eraser", "eraser", "Eraser (E)"], ["frame", "frame", "Frame (F)"],
  ["checklist", "list", "Checklist"], ["link", "link", "Link"], ["image", "image", "Picture"], ["arrow", "line", "Arrow (A)"],
];

const ws = { id: "whiteboard", title: "Whiteboard", path: store("whiteboard:path", null), board: null, dirty: false };
let svg, world, bgRect, bgSelect, outlineBox, planBox, toolbar, ctxRef;
let tool = "select", color = "yellow", shape = "rectangle", selected = null, view = { x: 0, y: 0, z: 1 };
const history = [], future = [];

const emptyBoard = (title) => ({ version: 1, title, background: "dots", items: [], arrows: [], next: 0 });
const byId = (id) => ws.board.items.find((i) => i.id === id);
function newId() {
  const b = ws.board;
  do b.next = (b.next || 0) + 1; while (b.items.some((i) => i.id === "i" + b.next) || b.arrows.some((a) => a.id === "i" + b.next));
  return "i" + b.next;
}
function textOf(i) {
  if (["sticky", "text", "shape"].includes(i.kind)) return i.text || "";
  if (i.kind === "frame" || i.kind === "checklist") return i.title || "";
  if (i.kind === "link") return i.title || i.url;
  if (i.kind === "image") return i.caption || "";
  return "";
}

// --- history and files ---------------------------------------------------------------------
function snapshot() {
  history.push(JSON.stringify(ws.board));
  if (history.length > 200) history.shift();
  future.length = 0;
  ws.dirty = true;
  ctxRef && ctxRef.refresh();
}
function undo() { if (history.length) { future.push(JSON.stringify(ws.board)); ws.board = JSON.parse(history.pop()); selected = null; draw(); } }
function redo() { if (future.length) { history.push(JSON.stringify(ws.board)); ws.board = JSON.parse(future.pop()); selected = null; draw(); } }

async function openBoard(path) {
  try {
    ws.board = path && native ? await native("board_open", { path }) : JSON.parse(store("whiteboard:local", "null") || "null") || emptyBoard("Whiteboard");
    ws.path = path || null;
    save("whiteboard:path", ws.path);
    history.length = future.length = 0;
    ws.dirty = false;
    selected = null;
    draw();
    ctxRef && ctxRef.refresh();
  } catch (e) { errorToast(e); }
}
async function saveBoard(as) {
  if (!native) { save("whiteboard:local", JSON.stringify(ws.board)); ws.dirty = false; toast("Saved in this browser"); return; }
  let path = ws.path;
  if (!path || as) {
    path = await choose({ mode: "save", purpose: "whiteboard", name: (ws.board.title || "Whiteboard") + ".cboard", filters: [{ name: "Whiteboard", ext: ["cboard"] }] });
    if (!path) return;
    if (!path.endsWith(".cboard")) path += ".cboard";
  }
  try {
    await native("board_save", { path, board: ws.board });
    ws.path = path;
    save("whiteboard:path", path);
    ws.dirty = false;
    ctxRef && ctxRef.refresh();
    toast("Saved");
  } catch (e) { errorToast(e); }
}

// --- edits through the board model (plans, kanban) -------------------------------------------
async function applyOps(ops) {
  snapshot();
  if (native) {
    const r = await native("board_apply", { board: ws.board, ops });
    ws.board = r.board;
  } else {
    for (const op of ops) if (op.op === "plan") {
      let prev = null;
      const y = Math.max(0, ...ws.board.items.map((i) => i.y + i.h)) + 80;
      op.steps.forEach((step, n) => {
        const id = newId();
        ws.board.items.push({ id, kind: "sticky", text: step, x: 60 + (n % 4) * 280, y: y + 100 + Math.floor(n / 4) * 200, w: 220, h: 140, color: "yellow", rotation: 0 });
        if (prev) ws.board.arrows.push({ id: newId(), from: prev, to: id, label: "", dashed: false });
        prev = id;
      });
    }
  }
  draw();
}
async function newPlan() {
  const text = await prompt("New plan", "", "One step per line");
  if (!text) return;
  const steps = text.split("\n").map((s) => s.trim()).filter(Boolean);
  if (steps.length) await applyOps([{ op: "plan", title: steps.length > 1 ? "Plan" : steps[0], steps }]).catch(errorToast);
}
async function newKanban() {
  const text = await prompt("Kanban columns", "To do, Doing, Done", "Column names, separated by commas");
  if (text) await applyOps([{ op: "kanban", title: "Board", columns: text.split(",").map((s) => s.trim()).filter(Boolean) }]).catch(errorToast);
}

// --- drawing ---------------------------------------------------------------------------------
const node = (tag, attrs = {}) => { const n = document.createElementNS(SVG, tag); for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v); return n; };
function shapePath(kind, w, h) {
  const cx = w / 2, cy = h / 2;
  switch (kind) {
    case "ellipse": return `M${cx},0 A${cx},${cy} 0 1,1 ${cx - 0.01},0 Z`;
    case "diamond": return `M${cx},0 L${w},${cy} L${cx},${h} L0,${cy} Z`;
    case "triangle": return `M${cx},0 L${w},${h} L0,${h} Z`;
    case "hexagon": return `M${w * 0.25},0 L${w * 0.75},0 L${w},${cy} L${w * 0.75},${h} L${w * 0.25},${h} L0,${cy} Z`;
    case "star": { let d = ""; for (let k = 0; k < 10; k++) { const r = k % 2 ? 0.45 : 1, a = -Math.PI / 2 + (k * Math.PI) / 5; d += (k ? "L" : "M") + (cx + Math.cos(a) * cx * r) + "," + (cy + Math.sin(a) * cy * r); } return d + "Z"; }
    case "arrow": return `M0,${h * 0.3} L${w * 0.6},${h * 0.3} L${w * 0.6},0 L${w},${cy} L${w * 0.6},${h} L${w * 0.6},${h * 0.7} L0,${h * 0.7} Z`;
    case "cloud": return `M${w * 0.25},${h * 0.8} a${w * 0.2},${h * 0.25} 0 0,1 0,-${h * 0.45} a${w * 0.25},${h * 0.3} 0 0,1 ${w * 0.45},-${h * 0.15} a${w * 0.2},${h * 0.25} 0 0,1 ${w * 0.25},${h * 0.35} a${w * 0.15},${h * 0.2} 0 0,1 -${w * 0.05},${h * 0.25} Z`;
    case "rounded": return `M12,0 H${w - 12} Q${w},0 ${w},12 V${h - 12} Q${w},${h} ${w - 12},${h} H12 Q0,${h} 0,${h - 12} V12 Q0,0 12,0 Z`;
    default: return `M0,0 H${w} V${h} H0 Z`;
  }
}
function textBox(i, content, size = 16, centered = false) {
  const f = node("foreignObject", { x: 0, y: 0, width: i.w, height: i.h });
  const div = el(centered ? "div.wb-text.wb-center" : "div.wb-text", { style: { fontSize: size + "px" } }, content);
  f.append(div);
  return f;
}
function drawItem(i) {
  const g = node("g", { transform: `translate(${i.x},${i.y}) rotate(${i.rotation || 0} ${i.w / 2} ${i.h / 2})`, "data-id": i.id, class: "wb-item" + (selected === i.id ? " selected" : "") });
  const fill = COLORS[i.color] || i.color || "#fff";
  switch (i.kind) {
    case "sticky": g.append(node("rect", { width: i.w, height: i.h, rx: 6, fill, class: "wb-sticky" }), textBox(i, i.text, 17)); break;
    case "text": g.append(textBox(i, i.text, i.size || 18)); break;
    case "shape": g.append(node("path", { d: shapePath(i.shape, i.w, i.h), fill: COLORS[i.color] ? fill : "#fff", stroke: "#555", "stroke-width": 2 }), textBox(i, i.text, 15, true)); break;
    case "stroke": {
      const width = i.width || 3, pts = i.points.map((p) => p.join(",")).join(" ");
      g.append(node("polyline", { points: pts, fill: "none", stroke: COLORS[i.color] || i.color || "#222", "stroke-width": width, "stroke-linecap": "round", "stroke-linejoin": "round", opacity: i.tool === "highlighter" ? 0.35 : 1 }));
      break;
    }
    case "frame": g.append(node("rect", { width: i.w, height: i.h, rx: 10, fill: "rgba(127,127,127,0.06)", stroke: "#8a8a92", "stroke-dasharray": "6 4" })); { const t = node("text", { x: 12, y: 26, class: "wb-frame-title" }); t.textContent = i.title; g.append(t); } break;
    case "checklist": g.append(node("rect", { width: i.w, height: i.h, rx: 8, fill: "#fff", stroke: "#ccc" }), textBox(i, el("div", el("b", i.title), ...i.items.map((c, n) => el("label.wb-check", el("input", { type: "checkbox", checked: c.done, on: { change: (e) => { snapshot(); c.done = e.target.checked; refreshSide(); } }, dataset: { n } }), c.text))))); break;
    case "link": g.append(node("rect", { width: i.w, height: i.h, rx: 8, fill: "#eef4ff", stroke: "#9bb8ef" }), textBox(i, el("div", "🔗 ", el("b", i.title || i.url), el("div.note", i.url)))); break;
    case "image": { const im = node("image", { width: i.w, height: i.h, preserveAspectRatio: "xMidYMid meet" }); loadImage(i, im); g.append(im); break; }
  }
  if (selected === i.id) g.append(node("rect", { x: -3, y: -3, width: i.w + 6, height: i.h + 6, class: "wb-outline" }), node("rect", { x: i.w - 6, y: i.h - 6, width: 12, height: 12, class: "wb-handle", "data-handle": i.id }));
  return g;
}
const imageCache = new Map();
async function loadImage(i, im) {
  if (!imageCache.has(i.path)) imageCache.set(i.path, fs.read(i.path).then((bytes) => URL.createObjectURL(new Blob([bytes]))).catch(() => ""));
  im.setAttribute("href", await imageCache.get(i.path));
}
function center(i) { return [i.x + i.w / 2, i.y + i.h / 2]; }
function edgePoint(i, toward) {
  const [cx, cy] = center(i), dx = toward[0] - cx, dy = toward[1] - cy;
  const s = Math.min(Math.abs((i.w / 2) / (dx || 1e-6)), Math.abs((i.h / 2) / (dy || 1e-6)));
  return [cx + dx * s, cy + dy * s];
}
function draw() {
  if (!world) return;
  clear(world);
  bgRect.setAttribute("class", "wb-bg bg-" + ws.board.background);
  if (bgSelect) bgSelect.value = ws.board.background;
  world.setAttribute("transform", `translate(${view.x},${view.y}) scale(${view.z})`);
  for (const p of svg.querySelectorAll("pattern")) p.setAttribute("patternTransform", `translate(${view.x},${view.y}) scale(${view.z})`);
  const frames = ws.board.items.filter((i) => i.kind === "frame");
  for (const i of [...frames, ...ws.board.items.filter((i) => i.kind !== "frame")]) world.append(drawItem(i));
  for (const a of ws.board.arrows) {
    const f = byId(a.from), t = byId(a.to);
    if (!f || !t) continue;
    const [x1, y1] = edgePoint(f, center(t)), [x2, y2] = edgePoint(t, center(f));
    const line = node("line", { x1, y1, x2, y2, class: "wb-arrow" + (selected === a.id ? " selected" : ""), "marker-end": "url(#wbHead)", "data-arrow": a.id });
    if (a.dashed) line.setAttribute("stroke-dasharray", "8 6");
    world.append(line);
    if (a.label) { const t2 = node("text", { x: (x1 + x2) / 2, y: (y1 + y2) / 2 - 6, class: "wb-label" }); t2.textContent = a.label; world.append(t2); }
  }
  refreshSide();
}
async function refreshSide() {
  if (!outlineBox) return;
  if (native) {
    try {
      const r = await native("board_outline", { board: ws.board });
      outlineBox.textContent = r.outline;
      planBox.textContent = r.plan_text;
    } catch (e) { outlineBox.textContent = String(e); }
  } else {
    outlineBox.textContent = ws.board.items.map((i) => `- [${i.id}] ${i.kind}: ${textOf(i)}`).join("\n");
    planBox.textContent = "The plan view needs the desktop app.";
  }
}

// --- input -------------------------------------------------------------------------------------
function toWorld(e) { const r = svg.getBoundingClientRect(); return [(e.clientX - r.left - view.x) / view.z, (e.clientY - r.top - view.y) / view.z]; }
function hit(e) { const g = e.target.closest && e.target.closest("[data-id]"); return g ? g.dataset.id : null; }
function setTool(t) { tool = t; for (const b of toolbar.querySelectorAll("button[data-tool]")) b.classList.toggle("active", b.dataset.tool === t); svg.dataset.tool = t; }

async function place(kind, x, y) {
  const id = newId();
  const base = { id, x, y, rotation: 0, color: kind === "sticky" ? color : "" };
  let it;
  if (kind === "sticky") it = { ...base, kind, text: "", w: 220, h: 140 };
  else if (kind === "text") it = { ...base, kind, text: "Text", size: 22, w: 320, h: 44 };
  else if (kind === "shape") it = { ...base, kind, shape, text: "", w: 180, h: 120, color };
  else if (kind === "frame") it = { ...base, kind, title: "Frame", w: 900, h: 600 };
  else if (kind === "checklist") { const t = await prompt("Checklist", "", "One item per line"); if (!t) return; const items = t.split("\n").filter((s) => s.trim()).map((s) => ({ text: s.trim(), done: false })); it = { ...base, kind, title: "Checklist", items, w: 280, h: 60 + items.length * 28 }; }
  else if (kind === "link") { const url = await prompt("Link", "https://", "Address"); if (!url) return; it = { ...base, kind, url, title: "", w: 280, h: 80 }; }
  else if (kind === "image") { const p = await choose({ purpose: "whiteboard-image", filters: [{ name: "Pictures", ext: ["png", "jpg", "jpeg", "webp", "gif"] }] }); if (!p) return; it = { ...base, kind, path: Array.isArray(p) ? p[0] : p, caption: "", w: 360, h: 260 }; }
  if (!it) return;
  snapshot();
  ws.board.items.push(it);
  selected = id;
  setTool("select");
  draw();
  if (["sticky", "text", "shape"].includes(kind)) editText(id);
}
async function editText(id) {
  const i = byId(id);
  if (!i || i.kind === "stroke") return;
  const t = await prompt("Text", textOf(i), "");
  if (t == null) return;
  snapshot();
  if (["sticky", "text", "shape"].includes(i.kind)) i.text = t; else if (i.kind === "link" || i.kind === "image") i[i.kind === "link" ? "title" : "caption"] = t; else i.title = t;
  draw();
}
function remove(id) {
  snapshot();
  ws.board.items = ws.board.items.filter((i) => i.id !== id);
  ws.board.arrows = ws.board.arrows.filter((a) => a.id !== id && a.from !== id && a.to !== id);
  selected = null;
  draw();
}

function attachInput() {
  let drag = null;
  svg.addEventListener("pointerdown", (e) => {
    try { svg.setPointerCapture(e.pointerId); } catch {}
    const [x, y] = toWorld(e), id = hit(e);
    if (e.button === 1 || tool === "hand") { drag = { pan: true, sx: e.clientX, sy: e.clientY, vx: view.x, vy: view.y }; return; }
    if (["pen", "marker", "highlighter"].includes(tool)) { drag = { stroke: [[x, y]] }; return; }
    if (tool === "eraser") { if (id && byId(id).kind === "stroke") remove(id); drag = { erase: true }; return; }
    if (tool === "arrow") { if (id) drag = { arrowFrom: id }; return; }
    if (["sticky", "text", "shape", "frame", "checklist", "link", "image"].includes(tool)) { place(tool, x, y); return; }
    const handle = e.target.dataset && e.target.dataset.handle;
    const arrow = e.target.dataset && e.target.dataset.arrow;
    if (arrow) { selected = arrow; draw(); return; }
    if (handle) { snapshot(); drag = { resize: byId(handle), x, y }; return; }
    selected = id;
    if (id) { snapshot(); const i = byId(id); const inside = i.kind === "frame" ? ws.board.items.filter((o) => o !== i && o.x >= i.x && o.y >= i.y && o.x + o.w <= i.x + i.w && o.y + o.h <= i.y + i.h) : []; drag = { move: [i, ...inside].map((o) => ({ o, ox: o.x, oy: o.y })), x, y }; }
    else drag = { pan: true, sx: e.clientX, sy: e.clientY, vx: view.x, vy: view.y };
    draw();
  });
  svg.addEventListener("pointermove", (e) => {
    if (!drag) return;
    const [x, y] = toWorld(e);
    if (drag.pan) { view.x = drag.vx + e.clientX - drag.sx; view.y = drag.vy + e.clientY - drag.sy; draw(); }
    else if (drag.move) { for (const m of drag.move) { m.o.x = Math.round(m.ox + x - drag.x); m.o.y = Math.round(m.oy + y - drag.y); } draw(); }
    else if (drag.resize) { drag.resize.w = Math.max(30, Math.round(x - drag.resize.x)); drag.resize.h = Math.max(24, Math.round(y - drag.resize.y)); draw(); }
    else if (drag.stroke) {
      drag.stroke.push([x, y]);
      const pts = drag.stroke.map((p) => p.join(",")).join(" ");
      if (!drag.preview) { drag.preview = node("polyline", { fill: "none", stroke: COLORS[color] || color, "stroke-width": tool === "pen" ? 3 : tool === "marker" ? 8 : 18, "stroke-linecap": "round", opacity: tool === "highlighter" ? 0.35 : 1 }); world.append(drag.preview); }
      drag.preview.setAttribute("points", pts);
    } else if (drag.erase) { const id = hit(e); if (id && byId(id) && byId(id).kind === "stroke") remove(id); }
  });
  svg.addEventListener("pointerup", (e) => {
    if (drag && drag.stroke && drag.stroke.length > 1) {
      const xs = drag.stroke.map((p) => p[0]), ys = drag.stroke.map((p) => p[1]);
      const x0 = Math.min(...xs), y0 = Math.min(...ys);
      snapshot();
      ws.board.items.push({ id: newId(), kind: "stroke", tool, x: x0, y: y0, w: Math.max(1, Math.max(...xs) - x0), h: Math.max(1, Math.max(...ys) - y0), color: COLORS[color] ? color : "black", rotation: 0, width: tool === "pen" ? 3 : tool === "marker" ? 8 : 18, points: drag.stroke.map(([px, py]) => [Math.round((px - x0) * 10) / 10, Math.round((py - y0) * 10) / 10]) });
      draw();
    } else if (drag && drag.arrowFrom) {
      const to = hit(e);
      if (to && to !== drag.arrowFrom) { snapshot(); ws.board.arrows.push({ id: newId(), from: drag.arrowFrom, to, label: "", dashed: false }); draw(); }
    }
    drag = null;
  });
  svg.addEventListener("dblclick", (e) => { const id = hit(e); if (id) editText(id); else place("sticky", ...toWorld(e)); });
  svg.addEventListener("wheel", (e) => {
    e.preventDefault();
    if (e.ctrlKey || e.metaKey) {
      const r = svg.getBoundingClientRect(), mx = e.clientX - r.left, my = e.clientY - r.top, z = Math.min(4, Math.max(0.1, view.z * Math.exp(-e.deltaY * 0.01)));
      view.x = mx - ((mx - view.x) * z) / view.z; view.y = my - ((my - view.y) * z) / view.z; view.z = z;
    } else { view.x -= e.deltaX; view.y -= e.deltaY; }
    draw();
  }, { passive: false });
  window.addEventListener("keydown", (e) => {
    if (!ws.root || !ws.root.classList.contains("active") || isTyping(e)) return;
    if ((e.key === "Delete" || e.key === "Backspace") && selected) { e.preventDefault(); remove(selected); }
    const keys = { v: "select", h: "hand", n: "sticky", t: "text", s: "shape", p: "pen", e: "eraser", f: "frame", a: "arrow" };
    if (!e.metaKey && !e.ctrlKey && keys[e.key]) setTool(keys[e.key]);
  });
}
function fit() {
  const items = ws.board.items;
  if (!items.length) { view = { x: 0, y: 0, z: 1 }; draw(); return; }
  const x0 = Math.min(...items.map((i) => i.x)), y0 = Math.min(...items.map((i) => i.y)), x1 = Math.max(...items.map((i) => i.x + i.w)), y1 = Math.max(...items.map((i) => i.y + i.h));
  const r = svg.getBoundingClientRect(), z = Math.min(2, Math.min(r.width / (x1 - x0 + 120), r.height / (y1 - y0 + 120)));
  view = { z, x: (r.width - (x1 - x0) * z) / 2 - x0 * z, y: (r.height - (y1 - y0) * z) / 2 - y0 * z };
  draw();
}

const CSS = `<style id="whiteboardCss">
.wb-top{display:flex;gap:4px;align-items:center;padding:6px 8px;border-bottom:1px solid var(--line,#0002);flex-wrap:wrap}
.wb-top button.active{background:var(--accent-soft,#2f7cf633)}
.wb-swatch{width:18px;height:18px;border-radius:50%;border:1px solid #0003;cursor:pointer}
.wb-swatch.active{outline:2px solid var(--accent,#2f7cf6);outline-offset:1px}
.wb-canvas{width:100%;height:100%;display:block;touch-action:none;user-select:none}
.wb-canvas[data-tool=hand]{cursor:grab}.wb-canvas[data-tool=pen],.wb-canvas[data-tool=marker],.wb-canvas[data-tool=highlighter]{cursor:crosshair}
.wb-text{width:100%;height:100%;box-sizing:border-box;padding:10px 12px;overflow:hidden;color:#222;white-space:pre-wrap;word-break:break-word;font-family:inherit}
.wb-center{display:flex;align-items:center;justify-content:center;text-align:center}
.wb-sticky{filter:drop-shadow(0 2px 3px #0002)}
.wb-outline{fill:none;stroke:var(--accent,#2f7cf6);stroke-width:2;stroke-dasharray:4 3}
.wb-handle{fill:#fff;stroke:var(--accent,#2f7cf6);stroke-width:2;cursor:nwse-resize}
.wb-arrow{stroke:#666;stroke-width:2.5}.wb-arrow.selected{stroke:var(--accent,#2f7cf6)}
.wb-label{font-size:13px;fill:#555;text-anchor:middle}.wb-frame-title{font-size:16px;font-weight:600;fill:#666}
.wb-check{display:block;font-size:14px;margin-top:4px}
.wb-side{padding:10px;font-size:12px;white-space:pre-wrap;overflow:auto;height:100%;box-sizing:border-box;font-family:ui-monospace,monospace}
.bg-plain{fill:#fbfbfa}.bg-dots{fill:url(#wb-dots)}.bg-grid{fill:url(#wb-grid)}.bg-lines{fill:url(#wb-lines)}.bg-graph{fill:url(#wb-graph)}.bg-isometric{fill:url(#wb-iso)}
.bg-hexagons{fill:url(#wb-hex)}.bg-music{fill:url(#wb-music)}.bg-cornell{fill:url(#wb-cornell)}.bg-blueprint{fill:url(#wb-blueprint)}.bg-chalkboard{fill:url(#wb-chalk)}.bg-paper{fill:url(#wb-paper)}
</style>`;
const DEFS = `<defs>
<marker id="wbHead" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z" fill="#666"/></marker>
<pattern id="wb-dots" width="24" height="24" patternUnits="userSpaceOnUse"><rect width="24" height="24" fill="#fbfbfa"/><circle cx="2" cy="2" r="1.3" fill="#c9c9cf"/></pattern>
<pattern id="wb-grid" width="32" height="32" patternUnits="userSpaceOnUse"><rect width="32" height="32" fill="#fbfbfa"/><path d="M32 0H0V32" fill="none" stroke="#e1e1e6"/></pattern>
<pattern id="wb-lines" width="40" height="32" patternUnits="userSpaceOnUse"><rect width="40" height="32" fill="#fffdf6"/><path d="M0 31.5H40" stroke="#bcd3ef"/></pattern>
<pattern id="wb-graph" width="100" height="100" patternUnits="userSpaceOnUse"><rect width="100" height="100" fill="#fbfefb"/><path d="M20 0V100M40 0V100M60 0V100M80 0V100M0 20H100M0 40H100M0 60H100M0 80H100" stroke="#d8eadb"/><path d="M100 0H0V100" fill="none" stroke="#a9cdb0"/></pattern>
<pattern id="wb-iso" width="40" height="69.28" patternUnits="userSpaceOnUse"><rect width="40" height="69.28" fill="#fbfbfa"/><path d="M0 0L40 69.28M40 0L0 69.28M0 34.64H40" stroke="#e3e3e8"/></pattern>
<pattern id="wb-hex" width="56" height="97" patternUnits="userSpaceOnUse"><rect width="56" height="97" fill="#fbfbfa"/><path d="M28 0L56 16V48L28 64L0 48V16Z M28 64V97" fill="none" stroke="#e1e1e6"/></pattern>
<pattern id="wb-music" width="400" height="120" patternUnits="userSpaceOnUse"><rect width="400" height="120" fill="#fffdf8"/><path d="M0 30H400M0 40H400M0 50H400M0 60H400M0 70H400" stroke="#c7c7c7"/></pattern>
<pattern id="wb-cornell" width="1200" height="32" patternUnits="userSpaceOnUse"><rect width="1200" height="32" fill="#fffdf6"/><path d="M0 31.5H1200" stroke="#bcd3ef"/><path d="M300 0V32" stroke="#f0a0a0" stroke-width="2"/></pattern>
<pattern id="wb-blueprint" width="40" height="40" patternUnits="userSpaceOnUse"><rect width="40" height="40" fill="#1d4f8f"/><path d="M40 0H0V40" fill="none" stroke="#3f72b3"/></pattern>
<pattern id="wb-chalk" width="60" height="60" patternUnits="userSpaceOnUse"><rect width="60" height="60" fill="#2f4a3a"/><circle cx="13" cy="21" r="0.8" fill="#4a6857"/><circle cx="41" cy="47" r="0.7" fill="#4a6857"/></pattern>
<pattern id="wb-paper" width="80" height="80" patternUnits="userSpaceOnUse"><rect width="80" height="80" fill="#f6f0e3"/><circle cx="20" cy="30" r="0.7" fill="#e5dcc6"/><circle cx="60" cy="65" r="0.6" fill="#e5dcc6"/></pattern>
</defs>`;

export default Object.assign(ws, {
  menus: () => withExtensions("whiteboard", [
    { label: "File", items: () => [item("whiteboard.new"), item("whiteboard.open"), item("whiteboard.save"), item("whiteboard.saveAs")] },
    { label: "Edit", items: () => [item("whiteboard.undo"), item("whiteboard.redo")] },
    { label: "Insert", items: () => [item("whiteboard.plan"), item("whiteboard.kanban")] },
    { label: "View", items: () => [item("whiteboard.fit")] },
  ]),
  open: (path) => openBoard(path),
  docTitle: () => (ws.board ? ws.board.title + (ws.dirty ? " •" : "") : ""),
  async mount(root, context) {
    ctxRef = context;
    if (!document.getElementById("whiteboardCss")) document.head.insertAdjacentHTML("beforeend", CSS);
    registerAll([
      { id: "whiteboard.new", label: "New Board", scope: "whiteboard", category: "File", key: "Mod+N", run: async () => { const t = await prompt("New board", "Whiteboard", "Title"); if (t) { ws.path = null; ws.board = emptyBoard(t); history.length = 0; draw(); } } },
      { id: "whiteboard.open", label: "Open…", scope: "whiteboard", category: "File", key: "Mod+O", run: async () => { const p = await choose({ purpose: "whiteboard", filters: [{ name: "Whiteboard", ext: ["cboard"] }] }); if (p) openBoard(Array.isArray(p) ? p[0] : p); } },
      { id: "whiteboard.save", label: "Save", scope: "whiteboard", category: "File", key: "Mod+S", run: () => saveBoard(false) },
      { id: "whiteboard.saveAs", label: "Save As…", scope: "whiteboard", category: "File", key: "Mod+Shift+S", run: () => saveBoard(true) },
      { id: "whiteboard.undo", label: "Undo", scope: "whiteboard", category: "Edit", key: "Mod+Z", run: undo },
      { id: "whiteboard.redo", label: "Redo", scope: "whiteboard", category: "Edit", key: "Mod+Shift+Z", run: redo },
      { id: "whiteboard.plan", label: "Plan from Steps…", scope: "whiteboard", category: "Insert", run: newPlan },
      { id: "whiteboard.kanban", label: "Kanban Columns…", scope: "whiteboard", category: "Insert", run: newKanban },
      { id: "whiteboard.fit", label: "Fit Board", scope: "whiteboard", category: "View", key: "Mod+0", run: fit },
    ]);
    toolbar = el("div.wb-top", ...TOOLS.map(([id, ic, tip]) => { const b = iconButton(ic, tip, () => setTool(id)); b.dataset.tool = id; return b; }));
    const shapes = el("select.field", { on: { change: (e) => { shape = e.target.value; setTool("shape"); } } }, ...SHAPES.map((s) => el("option", { value: s }, s)));
    const swatches = el("span", { style: { display: "flex", gap: "4px" } }, ...Object.entries(COLORS).map(([name, hex]) => {
      const s = el("span.wb-swatch", { title: name, style: { background: hex }, on: { click: () => { color = name; for (const o of swatches.children) o.classList.toggle("active", o === s); if (selected && byId(selected)) { snapshot(); byId(selected).color = name; draw(); } } } });
      if (name === color) s.classList.add("active");
      return s;
    }));
    const bg = el("select.field", { title: "Background", on: { change: (e) => { snapshot(); ws.board.background = e.target.value; draw(); } } }, ...BACKGROUNDS.map((b) => el("option", { value: b }, b)));
    bgSelect = bg;
    toolbar.append(shapes, swatches, bg, iconButton("zoom", "Fit board", fit));
    const host = el("div", { style: { position: "relative", flex: 1, minHeight: 0 } });
    host.innerHTML = `<svg class="wb-canvas" xmlns="${SVG}">${DEFS}<rect class="wb-bg" x="0" y="0" width="100%" height="100%"/><g class="wb-world"></g></svg>`;
    svg = host.querySelector("svg"); world = host.querySelector(".wb-world"); bgRect = host.querySelector(".wb-bg");
    outlineBox = el("div.wb-side"); planBox = el("div.wb-side");
    const plan = el("div", { style: { display: "flex", flexDirection: "column", height: "100%" } }, el("div", { style: { display: "flex", gap: "6px", padding: "8px" } }, el("button.btn", { on: { click: newPlan } }, "New plan…"), el("button.btn", { on: { click: newKanban } }, "Kanban…")), planBox);
    root.append(split("h", [{ node: el("div", { style: { display: "flex", flexDirection: "column", height: "100%" } }, toolbar, host), size: "1fr" }, { node: dock([{ id: "plan", title: "Plan", node: plan }, { id: "agent", title: "For agents", node: outlineBox }], "whiteboard:right"), size: 300, min: 220 }], "whiteboard:main"));
    attachInput();
    setTool("select");
    await openBoard(ws.path);
  },
});
