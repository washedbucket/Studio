// Design workspace: an infinite canvas of frames with
// auto layout, components and instances, smart guides, a layers panel,
// Design / Prototype / Code inspectors, prototype presentation, exports
// (PNG, JPEG, SVG, HTML) and the local AI: generate a design from words,
// rewrite text and review a frame.

import { el, clear, iconButton, segmented, toggle, spin, propRow, section, colorButton, showMenu, contextMenu, toast, errorToast, store, save, clamp, isTyping, prompt, sheet, debounce, keyLabel } from "../ui.js";
import { icon } from "../icons.js";
import { split, dock } from "../dock.js";
import { registerAll, item, run } from "../commands.js";
import { choose, addRecent } from "../files.js";
import { fs, ai } from "../bridge.js";
import { designApp } from "./stitch.js";
import { withExtensions } from "../app.js";
import { DesignDoc, makeNode, isContainer, cloneTree, FRAME_PRESETS, FONTS, AI_SCHEMA, fromAI, jsonIn, newId } from "./model.js";
import { renderNode, codeFor, htmlPage, svgFor, rasterize } from "./render.js";
import { printHtml } from "../office/common.js";

const ws = { id: "design", title: "Design", doc: null, sel: new Set(), tool: "move", enter: null, inspector: "design" };
const view = Object.assign({ x: 120, y: 80, z: 0.5 }, store("design:view", {}));
const saveView = debounce(() => save("design:view", view), 400);
let ctxRef, viewport, world, overlay, layersBox, pagesBox, assetsBox, inspector, toolbar, hoverId = null, drag = null, guides = [], marquee = null, clipboard = null;

const doc = () => ws.doc;
const selected = () => [...ws.sel].map((id) => doc().find(id)).filter(Boolean);

// --- coordinates ------------------------------------------------------------------------------
function vpRect() { return viewport.getBoundingClientRect(); }

function toWorld(cx, cy) {
  const r = vpRect();
  return { x: (cx - r.left - view.x) / view.z, y: (cy - r.top - view.y) / view.z };
}

function elOf(id) { return world.querySelector(`[data-id="${CSS.escape(id)}"]:not([data-inst])`) || world.querySelector(`[data-id="${CSS.escape(id)}"]`); }

// A node's box in world coordinates (from the rendered layout).
function absRect(id) {
  const e = elOf(id);
  if (!e) return null;
  const r = e.getBoundingClientRect(), v = vpRect();
  return { x: (r.left - v.left - view.x) / view.z, y: (r.top - v.top - view.y) / view.z, w: r.width / view.z, h: r.height / view.z };
}

function applyView() {
  world.style.transform = `translate(${view.x}px, ${view.y}px) scale(${view.z})`;
  saveView();
  drawOverlay();
  status();
}

// --- render ----------------------------------------------------------------------------------------
let frame = 0;
function render() {
  cancelAnimationFrame(frame);
  frame = 0;
  if (!doc()) return;
  clear(world);
  world.style.setProperty("--bg", doc().page.bg);
  viewport.style.background = doc().page.bg;
  for (const n of doc().page.children) world.append(renderNode(doc(), n, null, null));
  // Hug and auto-width sizes come from the browser's layout.
  for (const [n] of doc().walk()) {
    if (n.type === "text" || (n.layout && n.sizing && (n.sizing.w !== "fixed" || n.sizing.h !== "fixed")) || (n.sizing && (n.sizing.w === "fill" || n.sizing.h === "fill"))) {
      const e = elOf(n.id);
      if (e && e.offsetWidth) { n.w = e.offsetWidth; n.h = e.offsetHeight; }
    }
  }
  drawOverlay();
  renderLayers();
  renderInspector();
  ctxRef && ctxRef.refresh();
}
const renderSoon = () => { if (!frame) frame = requestAnimationFrame(render); };

function changed(label) {
  if (label) doc().history(label);
  render();
}

// --- overlay -------------------------------------------------------------------------------------------
function drawOverlay() {
  if (!overlay || !doc()) return;
  const dpr = devicePixelRatio || 1;
  const W = overlay.clientWidth, H = overlay.clientHeight;
  if (overlay.width !== Math.round(W * dpr) || overlay.height !== Math.round(H * dpr)) { overlay.width = Math.round(W * dpr); overlay.height = Math.round(H * dpr); }
  const g = overlay.getContext("2d");
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, W, H);
  const S = (x, y) => ({ x: view.x + x * view.z, y: view.y + y * view.z });
  const accent = "#0d99ff";
  // Frame names above top-level frames.
  g.font = "11px Cascade Sans, -apple-system, sans-serif";
  g.textBaseline = "bottom";
  overlay.labels = [];
  for (const n of doc().page.children) {
    if (!(n.type === "frame" || n.type === "component") || n.visible === false) continue;
    const p = S(n.x, n.y);
    const label = (n.type === "component" ? "❖ " : "") + n.name;
    g.fillStyle = ws.sel.has(n.id) ? accent : n.type === "component" ? "#9747ff" : "rgba(200,200,205,0.85)";
    g.fillText(label, p.x, p.y - 4);
    overlay.labels.push({ id: n.id, x: p.x, y: p.y - 18, w: g.measureText(label).width, h: 16 });
  }
  // Prototype connections.
  if (ws.inspector === "prototype") {
    for (const [n] of doc().walk()) {
      if (!n.link || !n.link.to) continue;
      const a = absRect(n.id), b = absRect(n.link.to);
      if (!a || !b) continue;
      const p = S(a.x + a.w, a.y + a.h / 2), q = S(b.x, b.y + Math.min(40, b.h / 2));
      g.strokeStyle = "#0d99ff"; g.lineWidth = 2;
      g.beginPath(); g.moveTo(p.x, p.y); g.bezierCurveTo(p.x + 80, p.y, q.x - 80, q.y, q.x - 6, q.y); g.stroke();
      g.fillStyle = "#0d99ff"; g.beginPath(); g.moveTo(q.x, q.y); g.lineTo(q.x - 8, q.y - 5); g.lineTo(q.x - 8, q.y + 5); g.fill();
      g.beginPath(); g.arc(p.x, p.y, 3.5, 0, Math.PI * 2); g.fill();
    }
  }
  // Hover.
  if (hoverId && !ws.sel.has(hoverId) && !drag) {
    const r = absRect(hoverId);
    if (r) { const p = S(r.x, r.y); g.strokeStyle = accent; g.lineWidth = 1.5; g.strokeRect(p.x, p.y, r.w * view.z, r.h * view.z); }
  }
  // Selection.
  const rects = [...ws.sel].map(absRect).filter(Boolean);
  for (const r of rects) { const p = S(r.x, r.y); g.strokeStyle = accent; g.lineWidth = 1; g.strokeRect(p.x + 0.5, p.y + 0.5, r.w * view.z, r.h * view.z); }
  const box = bbox(rects);
  overlay.handles = [];
  if (box) {
    const p = S(box.x, box.y), w = box.w * view.z, h = box.h * view.z;
    if (rects.length > 1) { g.strokeStyle = accent; g.strokeRect(p.x + 0.5, p.y + 0.5, w, h); }
    if (!drag || drag.kind !== "move") {
      const hs = [[0, 0], [0.5, 0], [1, 0], [1, 0.5], [1, 1], [0.5, 1], [0, 1], [0, 0.5]];
      for (const [u, v] of hs) {
        const hx = p.x + u * w, hy = p.y + v * h;
        g.fillStyle = "#fff"; g.strokeStyle = accent; g.lineWidth = 1;
        g.fillRect(hx - 4, hy - 4, 8, 8); g.strokeRect(hx - 3.5, hy - 3.5, 7, 7);
        overlay.handles.push({ u, v, x: hx, y: hy });
      }
      // Size badge.
      const txt = `${Math.round(box.w)} × ${Math.round(box.h)}`;
      g.font = "10px Cascade Sans, -apple-system, sans-serif";
      const tw = g.measureText(txt).width + 10;
      g.fillStyle = accent;
      g.beginPath(); g.roundRect(p.x + w / 2 - tw / 2, p.y + h + 8, tw, 16, 3); g.fill();
      g.fillStyle = "#fff"; g.textAlign = "center"; g.textBaseline = "middle";
      g.fillText(txt, p.x + w / 2, p.y + h + 16.5);
      g.textAlign = "left";
    }
  }
  // Smart guides.
  g.strokeStyle = "#f24822"; g.lineWidth = 1;
  for (const gd of guides) {
    const a = S(gd.x1, gd.y1), b = S(gd.x2, gd.y2);
    g.beginPath(); g.moveTo(Math.round(a.x) + 0.5, Math.round(a.y) + 0.5); g.lineTo(Math.round(b.x) + 0.5, Math.round(b.y) + 0.5); g.stroke();
  }
  if (marquee) {
    const a = S(marquee.x0, marquee.y0), b = S(marquee.x1, marquee.y1);
    g.fillStyle = "rgba(13,153,255,0.08)"; g.strokeStyle = accent;
    g.fillRect(Math.min(a.x, b.x), Math.min(a.y, b.y), Math.abs(b.x - a.x), Math.abs(b.y - a.y));
    g.strokeRect(Math.min(a.x, b.x) + 0.5, Math.min(a.y, b.y) + 0.5, Math.abs(b.x - a.x), Math.abs(b.y - a.y));
  }
  if (drag && drag.kind === "create") {
    const a = S(Math.min(drag.x0, drag.x1), Math.min(drag.y0, drag.y1));
    g.strokeStyle = accent; g.strokeRect(a.x + 0.5, a.y + 0.5, Math.abs(drag.x1 - drag.x0) * view.z, Math.abs(drag.y1 - drag.y0) * view.z);
  }
}

function bbox(rects) {
  if (!rects.length) return null;
  const x0 = Math.min(...rects.map((r) => r.x)), y0 = Math.min(...rects.map((r) => r.y));
  const x1 = Math.max(...rects.map((r) => r.x + r.w)), y1 = Math.max(...rects.map((r) => r.y + r.h));
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

// --- picking --------------------------------------------------------------------------------------------
// Pick: children of top-level frames are picked directly; groups as a whole unless entered.
function pickFrom(target, deep) {
  const e = target && target.closest && target.closest(".dn");
  if (!e) return null;
  const id = e.dataset.inst || e.dataset.id;
  const chain = doc().ancestors(id);
  if (!chain.length) return null;
  if (deep) return chain[chain.length - 1].id;
  if (ws.enter) {
    const i = chain.findIndex((n) => n.id === ws.enter);
    if (i >= 0 && i + 1 < chain.length) return chain[i + 1].id;
  }
  const top = chain[0];
  if (chain.length > 1 && (top.type === "frame" || top.type === "component")) return chain[1].id;
  return top.id;
}

function parentNode(id) {
  const p = doc().parentOf(id);
  return p && p.type ? p : null;
}

function containerAt(cx, cy, exclude = new Set()) {
  for (const e of document.elementsFromPoint(cx, cy)) {
    if (!world.contains(e) || !e.classList.contains("dn") || e.dataset.inst) continue;
    const n = doc().find(e.dataset.id);
    if (!n || exclude.has(n.id) || !(n.type === "frame" || n.type === "component")) continue;
    // Not inside something being moved.
    if (doc().ancestors(n.id).some((a) => exclude.has(a.id))) continue;
    return n;
  }
  return null;
}

// --- pointer ----------------------------------------------------------------------------------------------
function select(ids, add) {
  if (!add) ws.sel.clear();
  for (const id of ids) { if (add && ws.sel.has(id)) ws.sel.delete(id); else ws.sel.add(id); }
  drawOverlay();
  renderLayers();
  renderInspector();
}

function snapMove(box, movingIds) {
  // Snap the moving box to siblings and the parent (edges and centres).
  const tol = 6 / view.z;
  const first = [...movingIds][0];
  const parent = parentNode(first);
  const others = (parent ? parent.children : doc().page.children).filter((n) => !movingIds.has(n.id) && n.visible !== false).map((n) => absRect(n.id)).filter(Boolean);
  if (parent) { const r = absRect(parent.id); if (r) others.push(r); }
  let dx = 0, dy = 0, bx = tol, by = tol;
  const xs = [box.x, box.x + box.w / 2, box.x + box.w], ys = [box.y, box.y + box.h / 2, box.y + box.h];
  const gx = [], gy = [];
  for (const o of others) {
    for (const ox of [o.x, o.x + o.w / 2, o.x + o.w]) for (const x of xs) { const d = ox - x; if (Math.abs(d) < bx) { bx = Math.abs(d); dx = d; } }
    for (const oy of [o.y, o.y + o.h / 2, o.y + o.h]) for (const y of ys) { const d = oy - y; if (Math.abs(d) < by) { by = Math.abs(d); dy = d; } }
  }
  const nb = { x: box.x + dx, y: box.y + dy, w: box.w, h: box.h };
  if (bx < tol) for (const o of others) for (const ox of [o.x, o.x + o.w / 2, o.x + o.w]) for (const x of [nb.x, nb.x + nb.w / 2, nb.x + nb.w]) if (Math.abs(ox - x) < 0.01) gx.push({ x1: x, y1: Math.min(o.y, nb.y), x2: x, y2: Math.max(o.y + o.h, nb.y + nb.h) });
  if (by < tol) for (const o of others) for (const oy of [o.y, o.y + o.h / 2, o.y + o.h]) for (const y of [nb.y, nb.y + nb.h / 2, nb.y + nb.h]) if (Math.abs(oy - y) < 0.01) gy.push({ x1: Math.min(o.x, nb.x), y1: y, x2: Math.max(o.x + o.w, nb.x + nb.w), y2: y });
  return { dx, dy, guides: [...gx, ...gy] };
}

function bind() {
  viewport.addEventListener("pointerdown", (e) => {
    if (!doc() || e.target.closest(".dn[contenteditable=true]")) return;
    viewport.focus({ preventScroll: true });
    const w = toWorld(e.clientX, e.clientY);
    const vr = vpRect(), sx = e.clientX - vr.left, sy = e.clientY - vr.top;
    viewport.setPointerCapture(e.pointerId);
    if (e.button === 1 || ws.tool === "hand" || spaceDown) { drag = { kind: "pan", cx: e.clientX, cy: e.clientY, vx: view.x, vy: view.y }; viewport.style.cursor = "grabbing"; return; }
    if (e.button !== 0) return;
    if (["frame", "rect", "ellipse", "line", "text"].includes(ws.tool)) {
      drag = { kind: "create", x0: w.x, y0: w.y, x1: w.x, y1: w.y, cx: e.clientX, cy: e.clientY };
      return;
    }
    // Resize handles.
    const h = (overlay.handles || []).find((q) => Math.abs(q.x - sx) < 6 && Math.abs(q.y - sy) < 6);
    if (h && ws.sel.size === 1) {
      const n = selected()[0];
      const r = absRect(n.id);
      drag = { kind: "resize", id: n.id, h, r, start: structuredClone(n), w0: w };
      return;
    }
    // Frame labels select the frame.
    const lab = (overlay.labels || []).find((l) => sx >= l.x && sx <= l.x + l.w && sy >= l.y && sy <= l.y + l.h);
    let id = lab ? lab.id : pickFrom(e.target, e.metaKey || e.ctrlKey);
    if (!id) {
      ws.enter = null;
      if (!e.shiftKey) ws.sel.clear();
      marquee = { x0: w.x, y0: w.y, x1: w.x, y1: w.y };
      drag = { kind: "marquee" };
      select([], true);
      return;
    }
    const n = doc().find(id);
    if (n.locked) { if (!e.shiftKey) select([]); return; }
    if (e.shiftKey) select([id], true);
    else if (!ws.sel.has(id)) select([id]);
    // Alt-drag duplicates.
    if (e.altKey) {
      const copies = selected().map((s) => { const c = cloneTree(s); const p = parentNode(s.id) || doc().page; doc().insert(p, [c], p.children.indexOf(s) + 1); return c; });
      ws.sel = new Set(copies.map((c) => c.id));
      render();
    }
    const items = selected().map((s) => ({ id: s.id, x: s.x, y: s.y, flow: !!(parentNode(s.id) && parentNode(s.id).layout && !s.absolute) }));
    drag = { kind: "move", w0: w, items, box: bbox(items.map((i) => absRect(i.id)).filter(Boolean)), moved: false, cx: e.clientX, cy: e.clientY };
  });
  viewport.addEventListener("pointermove", (e) => {
    if (!doc()) return;
    const w = toWorld(e.clientX, e.clientY);
    if (!drag) {
      const id = pickFrom(e.target, e.metaKey || e.ctrlKey);
      if (id !== hoverId) { hoverId = id; drawOverlay(); }
      const vr = vpRect();
      const h = ws.sel.size === 1 && (overlay.handles || []).find((q) => Math.abs(q.x - (e.clientX - vr.left)) < 6 && Math.abs(q.y - (e.clientY - vr.top)) < 6);
      viewport.style.cursor = spaceDown || ws.tool === "hand" ? "grab" : h ? (h.u === 0.5 ? "ns-resize" : h.v === 0.5 ? "ew-resize" : (h.u === h.v ? "nwse-resize" : "nesw-resize")) : ws.tool === "move" ? "default" : ws.tool === "text" ? "text" : "crosshair";
      return;
    }
    if (drag.kind === "pan") { view.x = drag.vx + e.clientX - drag.cx; view.y = drag.vy + e.clientY - drag.cy; applyView(); return; }
    if (drag.kind === "create") { drag.x1 = w.x; drag.y1 = w.y; if (e.shiftKey) { const s = Math.max(Math.abs(w.x - drag.x0), Math.abs(w.y - drag.y0)); drag.x1 = drag.x0 + Math.sign(w.x - drag.x0 || 1) * s; drag.y1 = drag.y0 + Math.sign(w.y - drag.y0 || 1) * s; } drawOverlay(); return; }
    if (drag.kind === "marquee") {
      marquee.x1 = w.x; marquee.y1 = w.y;
      const m = { x: Math.min(marquee.x0, marquee.x1), y: Math.min(marquee.y0, marquee.y1), w: Math.abs(marquee.x1 - marquee.x0), h: Math.abs(marquee.y1 - marquee.y0) };
      const pool = ws.enter ? (doc().find(ws.enter) || doc().page).children : doc().page.children;
      ws.sel = new Set(pool.filter((n) => { const r = absRect(n.id); return r && r.x < m.x + m.w && r.x + r.w > m.x && r.y < m.y + m.h && r.y + r.h > m.y; }).map((n) => n.id));
      drawOverlay();
      return;
    }
    if (drag.kind === "move") {
      let dx = w.x - drag.w0.x, dy = w.y - drag.w0.y;
      if (!drag.moved && Math.hypot(e.clientX - drag.cx, e.clientY - drag.cy) < 3) return;
      drag.moved = true;
      if (e.shiftKey) { if (Math.abs(dx) > Math.abs(dy)) dy = 0; else dx = 0; }
      guides = [];
      if (drag.items.every((i) => !i.flow) && drag.box) {
        const sn = snapMove({ ...drag.box, x: drag.box.x + dx, y: drag.box.y + dy }, new Set(drag.items.map((i) => i.id)));
        dx += sn.dx; dy += sn.dy; guides = sn.guides;
      }
      for (const it of drag.items) {
        const n = doc().find(it.id);
        if (it.flow) continue;
        n.x = Math.round(it.x + dx); n.y = Math.round(it.y + dy);
      }
      // Auto-layout children reorder along the layout axis.
      const flow = drag.items.find((i) => i.flow);
      if (flow) {
        const p = parentNode(flow.id), n = doc().find(flow.id);
        const row = p.layout.dir === "row";
        const pos = row ? w.x : w.y;
        const others = p.children.filter((c) => c !== n);
        let idx = others.findIndex((c) => { const r = absRect(c.id); return r && pos < (row ? r.x + r.w / 2 : r.y + r.h / 2); });
        if (idx < 0) idx = others.length;
        if (p.children.indexOf(n) !== idx) { p.children = [...others.slice(0, idx), n, ...others.slice(idx)]; }
      }
      render();
      return;
    }
    if (drag.kind === "resize") {
      const n = doc().find(drag.id), s = drag.start, r = drag.r, h = drag.h;
      let dx = w.x - drag.w0.x, dy = w.y - drag.w0.y;
      let x0 = r.x, y0 = r.y, x1 = r.x + r.w, y1 = r.y + r.h;
      if (h.u === 0) x0 += dx; if (h.u === 1) x1 += dx;
      if (h.v === 0) y0 += dy; if (h.v === 1) y1 += dy;
      if (e.shiftKey && h.u !== 0.5 && h.v !== 0.5) { const k = Math.max((x1 - x0) / r.w, (y1 - y0) / r.h); if (h.u === 0) x0 = x1 - r.w * k; else x1 = x0 + r.w * k; if (h.v === 0) y0 = y1 - r.h * k; else y1 = y0 + r.h * k; }
      if (e.altKey) { const cx = r.x + r.w / 2, cy = r.y + r.h / 2; if (h.u !== 0.5) { const hw = Math.abs((h.u === 0 ? x0 : x1) - cx); x0 = cx - hw; x1 = cx + hw; } if (h.v !== 0.5) { const hh = Math.abs((h.v === 0 ? y0 : y1) - cy); y0 = cy - hh; y1 = cy + hh; } }
      n.w = Math.max(1, Math.round(Math.abs(x1 - x0)));
      n.h = Math.max(n.type === "line" ? 0 : 1, Math.round(Math.abs(y1 - y0)));
      n.x = Math.round(s.x + Math.min(x0, x1) - r.x);
      n.y = Math.round(s.y + Math.min(y0, y1) - r.y);
      if (h.u !== 0.5 && n.sizing) n.sizing = { ...n.sizing, w: "fixed" };
      if (h.v !== 0.5 && n.sizing) n.sizing = { ...n.sizing, h: "fixed" };
      if (n.type === "text" && h.u !== 0.5) n.autoWidth = false;
      render();
    }
  });
  viewport.addEventListener("pointerup", (e) => {
    const d = drag;
    drag = null;
    guides = [];
    viewport.style.cursor = "";
    if (!d || !doc()) return;
    if (d.kind === "marquee") { marquee = null; select([...ws.sel]); return; }
    if (d.kind === "create") return createFromDrag(d, e);
    if (d.kind === "move" && d.moved) {
      // Drop into another frame (or out to the canvas).
      const ids = new Set(d.items.map((i) => i.id));
      if (d.items.every((i) => !i.flow) || e.altKey === false) {
        const target = containerAt(e.clientX, e.clientY, ids);
        for (const it of d.items) {
          const n = doc().find(it.id), cur = parentNode(it.id);
          if ((target && cur && target.id === cur.id) || (!target && !cur)) continue;
          if (it.flow && target && cur && target.id === cur.id) continue;
          const abs = absRect(it.id);
          const tr = target ? absRect(target.id) : { x: 0, y: 0 };
          doc().remove([it.id]);
          const p = target || doc().page;
          n.x = Math.round(abs.x - tr.x); n.y = Math.round(abs.y - tr.y);
          doc().insert(p, [n]);
        }
      }
      changed("Move");
      return;
    }
    if (d.kind === "resize") changed("Resize");
    drawOverlay();
  });
  viewport.addEventListener("dblclick", (e) => {
    if (!doc()) return;
    const id = pickFrom(e.target, false);
    const n = id && doc().find(id);
    if (!n) return;
    const e2 = e.target.closest(".dn");
    const deepId = e2 && (e2.dataset.id);
    if (n.type === "text") return editText(n);
    // Inside an instance: edit a text override.
    if (n.type === "instance" && e2 && e2.dataset.inst) {
      const inner = doc().find(deepId);
      if (inner && inner.type === "text") return editOverride(n, inner, e2);
    }
    if (n.children && n.children.length) {
      ws.enter = n.id;
      const inner = pickFrom(e.target, false);
      if (inner) { select([inner]); const m = doc().find(inner); if (m && m.type === "text") editText(m); }
    }
  });
  viewport.addEventListener("pointerleave", () => { hoverId = null; drawOverlay(); });
  viewport.addEventListener("wheel", (e) => {
    e.preventDefault();
    if (e.ctrlKey || e.metaKey) {
      const r = vpRect(), mx = e.clientX - r.left, my = e.clientY - r.top;
      const k = Math.exp(-e.deltaY * (e.deltaMode ? 0.05 : 0.01));
      const z = clamp(view.z * k, 0.02, 64);
      view.x = mx - ((mx - view.x) * z) / view.z;
      view.y = my - ((my - view.y) * z) / view.z;
      view.z = z;
    } else { view.x -= e.shiftKey ? e.deltaY : e.deltaX; view.y -= e.shiftKey ? 0 : e.deltaY; }
    applyView();
  }, { passive: false });
  contextMenu(viewport, (e) => {
    if (!doc()) return null;
    const id = pickFrom(e.target, false);
    if (id && !ws.sel.has(id)) select([id]);
    const I = (x) => item("design." + x);
    if (!ws.sel.size) return [I("paste"), I("selectAll"), "-", I("zoomFit"), I("present")];
    return [I("copy"), I("paste"), I("duplicate"), I("delete"), "-", I("group"), I("ungroup"), I("frameSel"), I("autoLayout"), "-", I("component"), I("detach"), "-", I("front"), I("forward"), I("backward"), I("back"), "-", I("hide"), I("lock"), "-", I("ai.rewrite")];
  });
  addEventListener("keydown", (e) => { if (e.code === "Space" && !isTyping(e) && ws.root && ws.root.classList.contains("active")) spaceDown = true; });
  addEventListener("keyup", (e) => { if (e.code === "Space") spaceDown = false; });
  new ResizeObserver(() => drawOverlay()).observe(viewport);
}
let spaceDown = false;

function createFromDrag(d, e) {
  const tool = ws.tool;
  let x = Math.min(d.x0, d.x1), y = Math.min(d.y0, d.y1), w = Math.abs(d.x1 - d.x0), h = Math.abs(d.y1 - d.y0);
  const click = w < 2 && h < 2;
  const defaults = { frame: [390, 844], rect: [100, 100], ellipse: [100, 100], line: [120, 0], text: [0, 0] }[tool];
  if (click) { w = defaults[0]; h = defaults[1]; }
  if (tool === "line") { w = Math.max(1, Math.hypot(d.x1 - d.x0, d.y1 - d.y0) || 120); h = 0; }
  const parent = tool === "frame" && click ? null : containerAt(d.cx, d.cy);
  const pr = parent ? absRect(parent.id) : { x: 0, y: 0 };
  const n = makeNode(tool, { x: Math.round(x - pr.x), y: Math.round(y - pr.y), w: Math.round(w), h: Math.round(h) });
  if (tool === "line" && !click) n.rotation = (Math.atan2(d.y1 - d.y0, d.x1 - d.x0) * 180) / Math.PI;
  if (tool === "frame") { n.name = "Frame " + (doc().frames().length + 1); if (click) { n.x = Math.round(x); n.y = Math.round(y); } }
  if (tool === "text") { n.text = ""; if (!click) { n.autoWidth = false; n.w = Math.round(w); } }
  doc().insert(parent || doc().page, [n]);
  ws.sel = new Set([n.id]);
  setTool("move");
  render();
  if (tool === "text") editText(n, true);
  else changed("Add " + n.name);
}

// --- text editing ------------------------------------------------------------------------------------
function editText(n, fresh) {
  const e = elOf(n.id);
  if (!e) return;
  e.contentEditable = "true";
  e.style.outline = "1.5px solid #0d99ff";
  e.style.minWidth = "4px";
  e.focus();
  const range = document.createRange();
  range.selectNodeContents(e);
  const s = getSelection(); s.removeAllRanges(); s.addRange(range);
  const finish = () => {
    e.removeEventListener("blur", finish);
    const text = e.innerText.replace(/\n$/, "");
    e.contentEditable = "false";
    if (!text.trim() && fresh) { doc().remove([n.id]); ws.sel.clear(); render(); return; }
    n.text = text;
    n.name = text.split("\n")[0].slice(0, 40) || "Text";
    changed(fresh ? "Add Text" : "Edit Text");
  };
  e.addEventListener("blur", finish);
  e.addEventListener("keydown", (ev) => { ev.stopPropagation(); if (ev.key === "Escape" || (ev.key === "Enter" && (ev.metaKey || ev.ctrlKey))) { ev.preventDefault(); e.blur(); } });
}

function editOverride(instance, inner, e) {
  e.contentEditable = "true";
  e.focus();
  const finish = () => {
    e.removeEventListener("blur", finish);
    e.contentEditable = "false";
    instance.overrides = instance.overrides || {};
    instance.overrides[inner.id] = { ...(instance.overrides[inner.id] || {}), text: e.innerText.replace(/\n$/, "") };
    changed("Override Text");
  };
  e.addEventListener("blur", finish);
  e.addEventListener("keydown", (ev) => { ev.stopPropagation(); if (ev.key === "Escape") e.blur(); });
}

// --- layers, pages, assets ---------------------------------------------------------------------------
const TYPE_ICON = { frame: "frame", group: "layers", component: "component", instance: "instance", rect: "rect", ellipse: "ellipse", line: "line", text: "text", image: "image" };
const collapsed = new Set();
let dragRow = null;

function renderLayers() {
  if (!layersBox || !doc()) return;
  clear(layersBox);
  const rows = [];
  const walk = (list, depth, parent) => {
    for (const n of [...list].reverse()) {
      const kids = n.children && n.children.length;
      const row = el("div.d-layer" + (ws.sel.has(n.id) ? ".sel" : "") + (n.visible === false ? ".hidden" : ""), { draggable: true, style: { paddingLeft: 6 + depth * 14 + "px" } },
        el("button.twisty", { type: "button", style: { visibility: kids ? "visible" : "hidden" }, on: { click: (e) => { e.stopPropagation(); collapsed.has(n.id) ? collapsed.delete(n.id) : collapsed.add(n.id); renderLayers(); } } }, collapsed.has(n.id) ? "▸" : "▾"),
        icon(TYPE_ICON[n.type] || "rect"), el("span.name", n.name),
        el("button.iconbtn.small", { type: "button", dataset: { tip: "Lock" }, on: { click: (e) => { e.stopPropagation(); n.locked = !n.locked; changed("Lock"); } } }, icon(n.locked ? "lock" : "unlock")),
        el("button.iconbtn.small", { type: "button", dataset: { tip: "Show/hide" }, on: { click: (e) => { e.stopPropagation(); n.visible = n.visible === false; changed("Visibility"); } } }, icon(n.visible === false ? "eyeOff" : "eye")));
      row.addEventListener("click", (e) => select([n.id], e.shiftKey || e.metaKey || e.ctrlKey));
      row.addEventListener("dblclick", async () => { const v = await prompt("Rename", n.name); if (v) { n.name = v; changed("Rename"); } });
      row.addEventListener("dragstart", () => (dragRow = n.id));
      row.addEventListener("dragover", (e) => e.preventDefault());
      row.addEventListener("drop", (e) => {
        e.preventDefault();
        if (!dragRow || dragRow === n.id || doc().ancestors(n.id).some((a) => a.id === dragRow)) return;
        const moving = doc().find(dragRow);
        doc().remove([dragRow]);
        // Onto a container's row with Alt: put inside; otherwise above it.
        if (e.altKey && isContainer(n)) n.children.push(moving);
        else { const p = parentNode(n.id) || doc().page; p.children.splice(p.children.indexOf(n) + 1, 0, moving); }
        dragRow = null;
        changed("Reorder");
      });
      rows.push(row);
      if (kids && !collapsed.has(n.id)) walk(n.children, depth + 1, n);
    }
  };
  walk(doc().page.children, 0, null);
  if (!rows.length) rows.push(el("div.empty", "Press F and click to add a frame, or use AI ▸ Generate Design."));
  layersBox.append(...rows);
  renderPages();
  renderAssets();
}

function renderPages() {
  clear(pagesBox);
  pagesBox.append(el("div.d-head", "Pages", iconButton("plus", "Add page", () => { const p = { id: newId(), name: "Page " + (doc().pages.length + 1), children: [], bg: "#1e1e1e" }; doc().pages.push(p); doc().pageId = p.id; ws.sel.clear(); changed("Add Page"); })));
  for (const p of doc().pages) {
    const row = el("div.d-page" + (p.id === doc().pageId ? ".sel" : ""), p.name);
    row.addEventListener("click", () => { doc().pageId = p.id; ws.sel.clear(); ws.enter = null; render(); });
    contextMenu(row, () => [{ label: "Rename…", action: async () => { const v = await prompt("Rename page", p.name); if (v) { p.name = v; changed("Rename Page"); } } }, { label: "Delete", disabled: doc().pages.length < 2, action: () => { doc().pages = doc().pages.filter((x) => x !== p); doc().pageId = doc().pages[0].id; changed("Delete Page"); } }]);
    pagesBox.append(row);
  }
}

function renderAssets() {
  clear(assetsBox);
  const comps = doc().components();
  if (!comps.length) return assetsBox.append(el("div.empty", "Select a frame and press ⌥⌘K to make a component."));
  for (const c of comps) {
    const row = el("div.d-layer", icon("component"), el("span.name", c.name), el("span.muted.small", "Click to place"));
    row.addEventListener("click", () => placeInstance(c));
    assetsBox.append(row);
  }
}

function placeInstance(master) {
  const r = vpRect();
  const c = toWorld(r.left + r.width / 2, r.top + r.height / 2);
  const n = makeNode("instance", { name: master.name, master: master.id, x: Math.round(c.x - master.w / 2), y: Math.round(c.y - master.h / 2), w: master.w, h: master.h, fills: [], radius: master.radius });
  doc().insert(doc().page, [n]);
  ws.sel = new Set([n.id]);
  changed("Add Instance");
}

// --- inspector ------------------------------------------------------------------------------------------
const num = (value, label, onCommit, opts = {}) => spin({ value: Math.round(value * 100) / 100, label, min: -1e6, max: 1e6, ...opts, onCommit }).node;

function renderInspector() {
  if (!inspector || !doc()) return;
  clear(inspector.design); clear(inspector.prototype); clear(inspector.code);
  const sel = selected();
  designTab(sel);
  prototypeTab(sel);
  codeTab(sel);
}

function fillRows(n, key, label) {
  const list = n[key] || (n[key] = []);
  const box = el("div");
  list.forEach((f, i) => {
    const type = el("select.field", { style: { width: "78px" }, on: { change: (e) => { const t = e.target.value; list[i] = t === "solid" ? { type: t, color: f.color || f.from || "#d9d9d9", opacity: f.opacity ?? 1 } : t === "image" ? { type: t, src: f.src || null, fit: "cover", opacity: 1 } : { type: t, from: f.color || f.from || "#d9d9d9", to: f.to || "#ffffff", angle: 180, opacity: 1 }; changed(label); } } },
      ["solid", "linear", "radial", ...(key === "fills" ? ["image"] : [])].map((t) => el("option", { value: t, selected: f.type === t }, t[0].toUpperCase() + t.slice(1))));
    const ctl = [];
    if (f.type === "solid") ctl.push(colorButton(f.color, (c) => { f.color = c; changed(label); }));
    else if (f.type === "image") ctl.push(el("button.btn.small", { type: "button", on: { click: async () => { const src = await pickImage(); if (src) { f.src = src; changed("Image Fill"); } } } }, f.src ? "Replace…" : "Choose…"));
    else ctl.push(colorButton(f.from, (c) => { f.from = c; changed(label); }), colorButton(f.to, (c) => { f.to = c; changed(label); }), f.type === "linear" ? el("div", { style: { width: "64px" } }, num(f.angle ?? 180, "°", (v) => { f.angle = v; changed(label); })) : null);
    ctl.push(el("div", { style: { width: "64px" } }, num(Math.round((f.opacity ?? 1) * 100), "%", (v) => { f.opacity = clamp(v, 0, 100) / 100; changed(label); })),
      iconButton(f.visible === false ? "eyeOff" : "eye", "Show/hide", () => { f.visible = f.visible === false; changed(label); }),
      iconButton("minus", "Remove", () => { list.splice(i, 1); changed(label); }));
    box.append(el("div.d-fill", type, ...ctl));
  });
  return section(label + "s", true, box, el("div.row", el("button.btn.small", { type: "button", on: { click: () => { list.push({ type: "solid", color: key === "fills" ? "#d9d9d9" : "#000000", opacity: 1 }); if (key === "strokes" && !n.strokeWidth) n.strokeWidth = 1; changed("Add " + label); } } }, icon("plus"), "Add " + label.toLowerCase())),
    key === "strokes" && list.length ? propRow("Weight", num(n.strokeWidth || 1, "", (v) => { n.strokeWidth = Math.max(0, v); changed("Stroke Weight"); }, { min: 0, unit: " px" })) : null);
}

function designTab(sel) {
  const box = inspector.design;
  if (!sel.length) {
    box.append(section("Page", true, propRow("Background", colorButton(doc().page.bg, (c) => { doc().page.bg = c; changed("Page Colour"); }))),
      section("New frame", true, el("div.d-presets", FRAME_PRESETS.map(([name, w, h]) => el("button.btn.small", { type: "button", on: { click: () => addFrame(name, w, h) } }, `${name} ${w}×${h}`)))));
    return;
  }
  // Alignment (to the selection, or to the parent for one node).
  const al = (k) => () => align(sel, k);
  box.append(el("div.d-align", iconButton("chevronLeft", "Align left", al("left")), iconButton("minus", "Align horizontal centres", al("hcenter")), iconButton("chevronRight", "Align right", al("right")), iconButton("chevronUp", "Align top", al("top")), iconButton("minus", "Align vertical centres", al("vcenter")), iconButton("chevronDown", "Align bottom", al("bottom")),
    sel.length > 2 ? iconButton("more", "Distribute horizontally", al("dh")) : null, sel.length > 2 ? iconButton("more", "Distribute vertically", al("dv")) : null));
  if (sel.length > 1) {
    box.append(propRow("Opacity", num(Math.round((sel[0].opacity ?? 1) * 100), "%", (v) => { for (const n of sel) n.opacity = clamp(v, 0, 100) / 100; changed("Opacity"); })));
    return;
  }
  const n = sel[0];
  const set = (label, fn) => (v) => { fn(v); changed(label); };
  box.append(el("div.d-title", icon(TYPE_ICON[n.type]), el("b", n.name), el("span.muted", n.type)));
  if (n.type === "instance") {
    const m = doc().find(n.master);
    box.append(section("Instance", true, el("div.row.muted", "Of ", el("b", m ? m.name : "a missing component")),
      el("div.row", el("button.btn.small", { type: "button", on: { click: () => run("design.detach") } }, "Detach"), el("button.btn.small", { type: "button", on: { click: () => { n.overrides = {}; changed("Reset Overrides"); } } }, "Reset overrides"), m ? el("button.btn.small", { type: "button", on: { click: () => select([m.id]) } }, "Go to main") : null)));
  }
  if (n.type === "component") box.append(el("div.row", el("button.btn.small", { type: "button", on: { click: () => placeInstance(n) } }, icon("instance"), "Create instance")));
  box.append(section("Layout", true,
    el("div.d-grid", num(n.x, "X", set("Move", (v) => (n.x = v))), num(n.y, "Y", set("Move", (v) => (n.y = v))), num(n.w, "W", set("Resize", (v) => { n.w = Math.max(1, v); if (n.sizing) n.sizing.w = "fixed"; if (n.type === "text") n.autoWidth = false; })), num(n.h, "H", set("Resize", (v) => { n.h = Math.max(0, v); if (n.sizing) n.sizing.h = "fixed"; })),
      num(n.rotation || 0, "↻", set("Rotate", (v) => (n.rotation = v)), { unit: "°" }), n.type !== "text" && n.type !== "line" ? num(Array.isArray(n.radius) ? n.radius[0] : n.radius || 0, "◜", set("Corner Radius", (v) => (n.radius = Math.max(0, v))), { min: 0 }) : el("span")),
    parentNode(n.id) && parentNode(n.id).layout ? propRow("Position", segmented([{ value: false, label: "Auto" }, { value: true, label: "Absolute" }], !!n.absolute, set("Absolute Position", (v) => (n.absolute = v)))) : null,
    n.sizing && parentNode(n.id) && parentNode(n.id).layout ? propRow("Width", segmented([{ value: "fixed", label: "Fixed" }, { value: "hug", label: "Hug" }, { value: "fill", label: "Fill" }], n.sizing.w, set("Sizing", (v) => (n.sizing = { ...n.sizing, w: v })))) : null,
    n.sizing && (n.layout || (parentNode(n.id) && parentNode(n.id).layout)) ? propRow("Height", segmented([{ value: "fixed", label: "Fixed" }, { value: "hug", label: "Hug" }, { value: "fill", label: "Fill" }], n.sizing.h, set("Sizing", (v) => (n.sizing = { ...n.sizing, h: v })))) : null,
    isContainer(n) ? propRow("Clip content", toggle(!!n.clip, set("Clip", (v) => (n.clip = v)))) : null));
  if (isContainer(n) && n.type !== "group") {
    const L = n.layout;
    box.append(section("Auto layout", true, L ? el("div",
      propRow("Direction", segmented([{ value: "column", label: "↓ Vertical" }, { value: "row", label: "→ Horizontal" }], L.dir, set("Auto Layout", (v) => (L.dir = v)))),
      el("div.d-grid", num(L.gap, "Gap", set("Gap", (v) => (L.gap = Math.max(0, v)))), num(L.pad[0], "Pad T", set("Padding", (v) => (L.pad[0] = v))), num(L.pad[1], "Pad R", set("Padding", (v) => (L.pad[1] = v))), num(L.pad[2], "Pad B", set("Padding", (v) => (L.pad[2] = v))), num(L.pad[3], "Pad L", set("Padding", (v) => (L.pad[3] = v)))),
      propRow("Align", el("select.field", { on: { change: (e) => set("Align", (v) => (L.align = v))(e.target.value) } }, ["start", "center", "end", "stretch"].map((v) => el("option", { value: v, selected: L.align === v }, v)))),
      propRow("Distribute", el("select.field", { on: { change: (e) => set("Justify", (v) => (L.justify = v))(e.target.value) } }, ["start", "center", "end", "between"].map((v) => el("option", { value: v, selected: L.justify === v }, v === "between" ? "space between" : v)))),
      propRow("Wrap", toggle(!!L.wrap, set("Wrap", (v) => (L.wrap = v)))),
      el("div.row", el("button.btn.small", { type: "button", on: { click: () => run("design.removeLayout") } }, "Remove auto layout"))) : el("div.row", el("button.btn.small", { type: "button", on: { click: () => run("design.autoLayout") } }, icon("autolayout"), "Add auto layout (⇧A)"))));
  }
  if (n.type === "text") {
    box.append(section("Text", true,
      propRow("Font", el("select.field", { on: { change: (e) => set("Font", (v) => (n.font = v))(e.target.value) } }, FONTS.map((f) => el("option", { value: f, selected: n.font === f }, f.split(",")[0])))),
      el("div.d-grid", num(n.size, "Size", set("Font Size", (v) => (n.size = Math.max(1, v))), { min: 1 }), num(n.weight, "Weight", set("Weight", (v) => (n.weight = clamp(Math.round(v / 100) * 100, 100, 900))), { step: 100, min: 100, max: 900 }), num(n.lineHeight, "Line", set("Line Height", (v) => (n.lineHeight = v)), { step: 0.05, min: 0.5, max: 4 }), num(n.letterSpacing || 0, "Track", set("Letter Spacing", (v) => (n.letterSpacing = v)), { step: 0.1 })),
      propRow("Align", segmented([{ value: "left", label: "Left" }, { value: "center", label: "Center" }, { value: "right", label: "Right" }, { value: "justify", label: "Justify" }], n.align, set("Text Align", (v) => (n.align = v)))),
      propRow("Size mode", segmented([{ value: true, label: "Auto width" }, { value: false, label: "Fixed width" }], !!n.autoWidth, set("Text Size Mode", (v) => (n.autoWidth = v)))),
      propRow("Style", el("div", { style: { display: "flex", gap: "4px" } }, el("button.btn.small" + (n.italic ? ".active" : ""), { type: "button", on: { click: () => { n.italic = !n.italic; changed("Italic"); } } }, el("i", "I")), el("button.btn.small" + (n.decoration === "underline" ? ".active" : ""), { type: "button", on: { click: () => { n.decoration = n.decoration === "underline" ? "none" : "underline"; changed("Underline"); } } }, el("u", "U")), el("button.btn.small" + (n.transformText === "uppercase" ? ".active" : ""), { type: "button", on: { click: () => { n.transformText = n.transformText === "uppercase" ? "none" : "uppercase"; changed("Case"); } } }, "AA")))));
  }
  box.append(propRow("Opacity", num(Math.round((n.opacity ?? 1) * 100), "%", set("Opacity", (v) => (n.opacity = clamp(v, 0, 100) / 100)), { min: 0, max: 100 })));
  if (n.type !== "image") box.append(fillRows(n, "fills", "Fill"));
  if (n.type !== "text") box.append(fillRows(n, "strokes", "Stroke"));
  // Effects.
  const fx = n.effects || (n.effects = []);
  const effBox = el("div");
  fx.forEach((f, i) => {
    effBox.append(el("div.d-fx",
      el("select.field", { on: { change: (e) => { f.type = e.target.value; changed("Effect"); } } }, [["drop", "Drop shadow"], ["inner", "Inner shadow"], ["blur", "Layer blur"], ["bgblur", "Background blur"]].map(([v, l]) => el("option", { value: v, selected: f.type === v }, l))),
      f.type === "drop" || f.type === "inner" ? el("div.d-grid", num(f.x || 0, "X", set("Effect", (v) => (f.x = v))), num(f.y || 0, "Y", set("Effect", (v) => (f.y = v))), num(f.blur || 0, "Blur", set("Effect", (v) => (f.blur = Math.max(0, v)))), num(f.spread || 0, "Spread", set("Effect", (v) => (f.spread = v)))) : el("div.d-grid", num(f.blur || 4, "Blur", set("Effect", (v) => (f.blur = Math.max(0, v))))),
      f.type === "drop" || f.type === "inner" ? colorButton((f.color || "#00000040").slice(0, 7), (c) => { f.color = c + (f.color && f.color.length === 9 ? f.color.slice(7) : "40"); changed("Effect"); }) : null,
      iconButton("minus", "Remove", () => { fx.splice(i, 1); changed("Remove Effect"); })));
  });
  box.append(section("Effects", fx.length > 0, effBox, el("div.row", el("button.btn.small", { type: "button", on: { click: () => { fx.push({ type: "drop", x: 0, y: 4, blur: 12, spread: 0, color: "#00000033" }); changed("Add Effect"); } } }, icon("plus"), "Add effect"))));
  // Export.
  const ex = Object.assign({ format: "png", scale: 2 }, store("design:export", {}));
  box.append(section("Export", false,
    el("div.row", segmented([{ value: 1, label: "1x" }, { value: 2, label: "2x" }, { value: 3, label: "3x" }], ex.scale, (v) => save("design:export", { ...ex, scale: v })),
      el("select.field", { on: { change: (e) => save("design:export", { ...ex, format: e.target.value }) } }, ["png", "jpg", "svg", "html"].map((f) => el("option", { value: f, selected: ex.format === f }, f.toUpperCase())))),
    el("div.row", el("button.btn.small.primary", { type: "button", on: { click: () => exportNodes([n]) } }, icon("export"), "Export " + n.name))));
}

function prototypeTab(sel) {
  const box = inspector.prototype;
  const frames = doc().frames();
  box.append(el("div.note", "Link layers to frames, then press ▶ Present (⌥⌘⏎). Click a linked layer in the presentation to follow it."));
  if (sel.length !== 1) { box.append(el("div.empty", "Select a layer to add an interaction.")); drawOverlay(); return; }
  const n = sel[0];
  const link = n.link || {};
  box.append(section("Interaction", true,
    propRow("On click", el("select.field", { on: { change: (e) => { n.link = e.target.value ? { ...link, to: e.target.value, anim: link.anim || "dissolve" } : null; changed("Interaction"); } } }, el("option", { value: "" }, "None"), el("option", { value: "back", selected: link.to === "back" }, "Back"), ...frames.filter((f) => f.id !== n.id).map((f) => el("option", { value: f.id, selected: link.to === f.id }, "Navigate to " + f.name)))),
    link.to ? propRow("Animation", el("select.field", { on: { change: (e) => { n.link = { ...link, anim: e.target.value }; changed("Animation"); } } }, [["instant", "Instant"], ["dissolve", "Dissolve"], ["slide-left", "Slide in ←"], ["slide-right", "Slide in →"], ["slide-up", "Slide in ↑"], ["push", "Push"]].map(([v, l]) => el("option", { value: v, selected: link.anim === v }, l)))) : null));
  if (isContainer(n) && !parentNode(n.id)) box.append(el("div.row", el("button.btn.small", { type: "button", on: { click: () => { doc().page.start = n.id; changed("Flow Start"); } } }, doc().page.start === n.id ? "✓ Flow starting point" : "Set as flow starting point")));
  drawOverlay();
}

function codeTab(sel) {
  const box = inspector.code;
  if (sel.length !== 1) return box.append(el("div.empty", "Select a layer to see its HTML and CSS."));
  const { html, css } = codeFor(doc(), sel[0]);
  const block = (title, text) => el("div.d-code", el("div.d-head", title, iconButton("copy", "Copy", () => navigator.clipboard.writeText(text).then(() => toast("Copied " + title, { icon: "check" })))), el("pre", text));
  box.append(block("CSS", css), block("HTML", html));
}

// --- edits ---------------------------------------------------------------------------------------------
function align(sel, k) {
  const rects = sel.map((n) => ({ n, r: absRect(n.id) })).filter((x) => x.r);
  let ref = bbox(rects.map((x) => x.r));
  if (rects.length === 1) { const p = parentNode(sel[0].id); if (!p) return; ref = absRect(p.id); }
  if (k === "dh" || k === "dv") {
    const h = k === "dh";
    const sorted = [...rects].sort((a, b) => (h ? a.r.x - b.r.x : a.r.y - b.r.y));
    const total = sorted.reduce((s, x) => s + (h ? x.r.w : x.r.h), 0);
    const span = h ? ref.w : ref.h;
    const gap = (span - total) / (sorted.length - 1);
    let at = h ? ref.x : ref.y;
    for (const x of sorted) { const d = at - (h ? x.r.x : x.r.y); if (h) x.n.x += d; else x.n.y += d; at += (h ? x.r.w : x.r.h) + gap; }
  } else for (const { n, r } of rects) {
    if (k === "left") n.x += ref.x - r.x;
    if (k === "right") n.x += ref.x + ref.w - (r.x + r.w);
    if (k === "hcenter") n.x += ref.x + ref.w / 2 - (r.x + r.w / 2);
    if (k === "top") n.y += ref.y - r.y;
    if (k === "bottom") n.y += ref.y + ref.h - (r.y + r.h);
    if (k === "vcenter") n.y += ref.y + ref.h / 2 - (r.y + r.h / 2);
    n.x = Math.round(n.x); n.y = Math.round(n.y);
  }
  changed("Align");
}

// Prints frames one per page at their own size; the print dialog saves them as a PDF (Layout's export).
function exportPdf(frames) {
  if (!frames.length) return toast("Add a frame or page first");
  const parts = frames.map((f) => ({ f, code: codeFor(doc(), f) }));
  const first = frames[0];
  const pages = parts.map(({ f, code }) => `<section style="width:${Math.ceil(f.w)}px;height:${Math.ceil(f.h)}px;overflow:hidden;page-break-after:always;position:relative">${code.html}</section>`).join("");
  printHtml(`<!doctype html><html><head><meta charset="utf-8"><title>${doc().name.replace(/</g, "&lt;")}</title><style>@page{size:${Math.ceil(first.w)}px ${Math.ceil(first.h)}px;margin:0}body{margin:0;font-family:Cascade Sans,system-ui,sans-serif}*{-webkit-print-color-adjust:exact;print-color-adjust:exact}${parts.map((p) => p.code.css).join(String.fromCharCode(10))}</style></head><body>${pages}</body></html>`);
}

function addFrame(name, w, h) {
  const right = Math.max(0, ...doc().page.children.map((n) => n.x + n.w));
  const n = makeNode("frame", { name, w, h, x: doc().page.children.length ? Math.round(right + 100) : 0, y: 0 });
  doc().insert(doc().page, [n]);
  ws.sel = new Set([n.id]);
  changed("Add Frame");
  zoomTo([n]);
}

// Wrap the selection in a new group or frame (keeping positions).
function wrap(kind) {
  const sel = selected();
  if (!sel.length) return;
  const parent = parentNode(sel[0].id) || doc().page;
  if (sel.some((n) => (parentNode(n.id) || doc().page) !== parent)) return toast("Select layers with the same parent.", { icon: "info" });
  const rects = sel.map((n) => absRect(n.id));
  const b = bbox(rects);
  const pr = parent.type ? absRect(parent.id) : { x: 0, y: 0 };
  const index = Math.max(...sel.map((n) => parent.children.indexOf(n)));
  const g = makeNode(kind, { x: Math.round(b.x - pr.x), y: Math.round(b.y - pr.y), w: Math.round(b.w), h: Math.round(b.h), fills: kind === "frame" ? [] : [], clip: false });
  if (kind === "frame") g.name = "Frame";
  const order = sel.sort((a, c) => parent.children.indexOf(a) - parent.children.indexOf(c));
  order.forEach((n, i) => { n.x = Math.round(rects[sel.indexOf(n)].x - b.x); n.y = Math.round(rects[sel.indexOf(n)].y - b.y); });
  doc().remove(order.map((n) => n.id));
  g.children = order;
  parent.children.splice(Math.min(index, parent.children.length), 0, g);
  ws.sel = new Set([g.id]);
  changed(kind === "group" ? "Group" : "Frame Selection");
}

function ungroup() {
  const out = [];
  for (const g of selected()) {
    if (!(g.type === "group" || g.type === "frame") || !g.children) continue;
    const parent = parentNode(g.id) || doc().page;
    const i = parent.children.indexOf(g);
    const kids = g.children.map((c) => ({ ...c, x: c.x + g.x, y: c.y + g.y }));
    parent.children.splice(i, 1, ...kids);
    out.push(...kids.map((k) => k.id));
  }
  if (out.length) { ws.sel = new Set(out); changed("Ungroup"); }
}

function autoLayout() {
  const sel = selected();
  let n = sel.length === 1 && isContainer(sel[0]) ? sel[0] : null;
  if (!n) { wrap("frame"); n = selected()[0]; if (!n) return; }
  if (n.type === "group") n.type = "frame";
  const kids = n.children || [];
  // Guess the direction from how the children are spread.
  const xs = kids.map((k) => k.x), ys = kids.map((k) => k.y);
  const row = kids.length > 1 && Math.max(...xs) - Math.min(...xs) > Math.max(...ys) - Math.min(...ys);
  kids.sort((a, b) => (row ? a.x - b.x : a.y - b.y));
  n.layout = { dir: row ? "row" : "column", gap: 10, pad: [10, 10, 10, 10], align: "start", justify: "start", wrap: false };
  n.sizing = { w: "hug", h: "hug" };
  changed("Add Auto Layout");
}

function makeComponent() {
  const sel = selected();
  if (!sel.length) return;
  let n = sel.length === 1 && (sel[0].type === "frame" || sel[0].type === "group") ? sel[0] : null;
  if (!n) { wrap("frame"); n = selected()[0]; }
  n.type = "component";
  if (!n.fills) n.fills = [];
  if (n.clip == null) n.clip = true;
  if (!n.sizing) n.sizing = { w: "fixed", h: "fixed" };
  changed("Create Component");
  toast(n.name + " is a component · place copies from Assets", { icon: "component" });
}

function detach() {
  for (const n of selected()) {
    if (n.type !== "instance") continue;
    const m = doc().find(n.master);
    if (!m) continue;
    const copy = cloneTree(m);
    const apply = (x, orig) => { const o = n.overrides && n.overrides[orig.id]; if (o) Object.assign(x, o); (x.children || []).forEach((c, i) => apply(c, orig.children[i])); };
    copy.children.forEach((c, i) => apply(c, m.children[i]));
    Object.assign(copy, { type: "frame", name: n.name, x: n.x, y: n.y, w: n.w, h: n.h });
    const p = parentNode(n.id) || doc().page;
    p.children.splice(p.children.indexOf(n), 1, copy);
    ws.sel = new Set([copy.id]);
  }
  changed("Detach Instance");
}

function arrange(where) {
  for (const n of selected()) {
    const p = parentNode(n.id) || doc().page;
    const list = p.children, i = list.indexOf(n);
    list.splice(i, 1);
    const j = where === "front" ? list.length : where === "back" ? 0 : where === "forward" ? Math.min(list.length, i + 1) : Math.max(0, i - 1);
    list.splice(j, 0, n);
  }
  changed("Arrange");
}

function deleteSel() {
  if (!ws.sel.size) return;
  doc().remove([...ws.sel]);
  ws.sel.clear();
  changed("Delete");
}

function copySel(cut) {
  if (!ws.sel.size) return;
  clipboard = selected().map((n) => structuredClone(n));
  if (cut) deleteSel();
}

function paste() {
  if (!clipboard) return;
  const target = ws.sel.size === 1 && isContainer(selected()[0]) ? selected()[0] : (ws.sel.size ? parentNode([...ws.sel][0]) : null) || doc().page;
  const nodes = clipboard.map((n) => { const c = cloneTree(n); c.x += 20; c.y += 20; return c; });
  doc().insert(target, nodes);
  ws.sel = new Set(nodes.map((n) => n.id));
  changed("Paste");
}

function duplicate() { copySel(false); paste(); }

async function pickImage() {
  const path = await choose({ mode: "open", filters: [{ name: "Images", ext: ["png", "jpg", "jpeg", "webp", "gif", "svg"] }], purpose: "design-image" });
  if (!path) return null;
  const bytes = await fs.read(path);
  const ext = path.split(".").pop().toLowerCase();
  const mime = { jpg: "image/jpeg", jpeg: "image/jpeg", svg: "image/svg+xml", webp: "image/webp", gif: "image/gif" }[ext] || "image/png";
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return `data:${mime};base64,${btoa(bin)}`;
}

async function placeImage() {
  const src = await pickImage();
  if (!src) return;
  const img = new Image();
  img.src = src;
  await img.decode().catch(() => {});
  const k = Math.min(1, 800 / Math.max(img.naturalWidth || 400, img.naturalHeight || 300));
  const r = vpRect(), c = toWorld(r.left + r.width / 2, r.top + r.height / 2);
  const target = ws.sel.size === 1 && isContainer(selected()[0]) ? selected()[0] : null;
  const w = Math.round((img.naturalWidth || 400) * k), h = Math.round((img.naturalHeight || 300) * k);
  const pr = target ? absRect(target.id) : { x: 0, y: 0 };
  const n = makeNode("image", { src, w, h, x: Math.round(c.x - w / 2 - pr.x), y: Math.round(c.y - h / 2 - pr.y) });
  doc().insert(target || doc().page, [n]);
  ws.sel = new Set([n.id]);
  changed("Place Image");
}

// --- view --------------------------------------------------------------------------------------------
function zoomTo(nodes) {
  const rects = (nodes || doc().page.children).map((n) => absRect(n.id)).filter(Boolean);
  const b = bbox(rects);
  if (!b) return;
  const r = vpRect();
  view.z = clamp(Math.min((r.width - 120) / b.w, (r.height - 120) / b.h), 0.02, 8);
  view.x = r.width / 2 - (b.x + b.w / 2) * view.z;
  view.y = r.height / 2 - (b.y + b.h / 2) * view.z;
  applyView();
}

function zoomBy(k) {
  const r = vpRect(), mx = r.width / 2, my = r.height / 2;
  const z = clamp(view.z * k, 0.02, 64);
  view.x = mx - ((mx - view.x) * z) / view.z;
  view.y = my - ((my - view.y) * z) / view.z;
  view.z = z;
  applyView();
}

// --- present (prototype) ---------------------------------------------------------------------------
function present() {
  const frames = doc().frames();
  if (!frames.length) return toast("Add a frame first.", { icon: "info" });
  let cur = doc().find(doc().page.start) || (selected()[0] && doc().ancestors(selected()[0].id)[0]) || frames[0];
  if (!frames.includes(cur)) cur = frames[0];
  const back = [];
  const stage = el("div.d-present-stage");
  const node = el("div.d-present", stage, el("div.d-present-bar", el("span", "Esc to close · ← → frames"), el("b.d-present-name")));
  const show = (f, anim) => {
    const old = stage.firstChild;
    const holder = el("div.d-present-frame");
    const e = renderNode(doc(), { ...f, x: 0, y: 0, rotation: 0 }, null, null);
    holder.append(e);
    const k = Math.min((innerWidth - 80) / f.w, (innerHeight - 80) / f.h, 2);
    holder.style.width = f.w + "px"; holder.style.height = f.h + "px";
    holder.style.transform = `scale(${k})`;
    stage.append(holder);
    node.querySelector(".d-present-name").textContent = f.name;
    if (old && anim && anim !== "instant") {
      holder.classList.add("in-" + anim);
      old.classList.add("out-" + anim);
      setTimeout(() => old.remove(), 360);
    } else if (old) old.remove();
    cur = f;
  };
  stage.addEventListener("click", (e) => {
    let t = e.target.closest(".dn");
    while (t && stage.contains(t)) {
      const n = doc().find(t.dataset.inst && !t.dataset.id ? t.dataset.inst : t.dataset.id) || doc().find(t.dataset.inst);
      if (n && n.link && n.link.to) {
        if (n.link.to === "back") { const p = back.pop(); if (p) show(p, "dissolve"); }
        else { const f = doc().find(n.link.to); if (f) { back.push(cur); show(f, n.link.anim); } }
        return;
      }
      t = t.parentElement && t.parentElement.closest(".dn");
    }
  });
  const key = (e) => {
    if (e.key === "Escape") { e.preventDefault(); close(); }
    if (e.key === "ArrowRight" || e.key === "ArrowLeft") { const i = frames.indexOf(cur); const f = frames[(i + (e.key === "ArrowRight" ? 1 : frames.length - 1)) % frames.length]; show(f, "dissolve"); }
  };
  const close = () => { node.remove(); removeEventListener("keydown", key, true); };
  addEventListener("keydown", key, true);
  document.body.append(node);
  show(cur);
}

// --- files ---------------------------------------------------------------------------------------------
async function saveDoc(as) {
  let path = !as && doc().path;
  if (!path) path = await choose({ mode: "save", title: "Save Design", name: doc().name.replace(/\.[^.]+$/, "") + ".cascadedesign", filters: [{ name: "Cascade Design", ext: ["cascadedesign"] }], purpose: "design-save" });
  if (!path) return;
  await fs.write(path, new TextEncoder().encode(JSON.stringify(doc().toJSON())));
  doc().path = path;
  doc().name = path.split(/[\\/]/).pop();
  doc().savedAt = doc().undoStack[doc().undoStack.length - 1].time;
  addRecent(path, "design");
  ctxRef.refresh();
  toast("Saved " + doc().name, { icon: "check" });
}

ws.open = async (path) => {
  const text = new TextDecoder().decode(await fs.read(path));
  const d = DesignDoc.fromJSON(JSON.parse(text));
  d.path = path;
  d.name = path.split(/[\\/]/).pop();
  setDoc(d);
  addRecent(path, "design");
  requestAnimationFrame(() => zoomTo());
};

async function openDoc() {
  const path = await choose({ mode: "open", filters: [{ name: "Cascade Design", ext: ["cascadedesign"] }], purpose: "design-open" });
  if (path) await ws.open(path);
}

async function exportNodes(nodes) {
  const ex = Object.assign({ format: "png", scale: 2 }, store("design:export", {}));
  for (const n of nodes) {
    const ext = ex.format;
    const path = await choose({ mode: "save", title: "Export " + n.name, name: n.name.replace(/[\\/:*?"<>|]+/g, "-") + (ext === "html" ? ".html" : `${ex.scale > 1 && ext !== "svg" ? "@" + ex.scale + "x" : ""}.${ext}`), filters: [{ name: ext.toUpperCase(), ext: [ext] }], purpose: "design-export" });
    if (!path) return;
    let data;
    if (ext === "svg") data = new TextEncoder().encode(svgFor(doc(), n));
    else if (ext === "html") data = new TextEncoder().encode(htmlPage(doc(), [n]));
    else data = await rasterize(doc(), n, ex.scale, ext === "jpg" ? "image/jpeg" : "image/png");
    await fs.write(path, data);
    toast("Exported " + path.split(/[\\/]/).pop(), { icon: "export" });
  }
}

// --- AI ----------------------------------------------------------------------------------------------
async function textModel() {
  const st = await ai.status();
  let model = store("ai:text", "");
  if (!model || !st.vision.some((m) => m.path === model)) model = (st.vision.find((m) => !m.projector) || st.vision[0] || {}).path || model;
  return { model, models: st.vision, workspace: st.workspace };
}

async function generateDesign() {
  if (!ai.available) return toast("Local AI runs in the Cascade Studio desktop app.", { icon: "info" });
  const { model: m0, models, workspace } = await textModel();
  let model = m0;
  const select = el("select.field", { style: { flex: 1 }, on: { change: (e) => { model = e.target.value; save("ai:text", model); } } }, models.map((m) => el("option", { value: m.path, selected: m.path === model }, m.id)));
  const device = el("select.field", FRAME_PRESETS.map(([n, w, h], i) => el("option", { value: i, selected: n === "iPhone 15" }, `${n} ${w}×${h}`)));
  const input = el("textarea.field", { rows: 4, style: { width: "100%", boxSizing: "border-box" }, placeholder: "A sign-in screen for a travel app with email and password fields, a primary button and social logins…" });
  input.addEventListener("keydown", (e) => e.stopPropagation());
  const chips = el("div.ai-chips", ["Login screen", "Settings page", "Pricing page with 3 plans", "Music player", "Dashboard with stats cards", "Onboarding screen"].map((t) => el("button.chip", { type: "button", on: { click: () => { input.value = t; } } }, t)));
  const out = el("pre.ai-output.ai-recipe");
  const stage = el("div.ai-info");
  const body = el("div", { style: { width: "560px" } }, el("div.note", "A language model on this computer lays out the screen as frames with auto layout, text and shapes. Larger instruct models give better designs."), el("div.row", select), propRow("Size", device), chips, input, stage, out);
  if (!models.length) out.textContent = "No language model found in " + workspace + "/.cascade/models.";
  let job = null;
  const r = await sheet({ title: "Generate Design", body, buttons: [{ label: "Cancel", value: null }, { label: "Generate", value: true, primary: true }], validate: async () => {
    if (job) return false;
    const want = input.value.trim();
    if (!want || !model) return false;
    const [name, w, h] = FRAME_PRESETS[+device.value];
    let prompt = `Design: ${want}\nThe root frame is ${w} x ${h} pixels (${name}).`;
    for (let attempt = 0; attempt < 2; attempt++) {
      job = "design:" + Date.now();
      out.textContent = "";
      try {
        const text = await ai.generate({ job, model, prompt, system: AI_SCHEMA, maxTokens: 4096, temperature: 0.5 }, (e) => { if (e.kind === "stage") stage.textContent = e.name + "…"; else if (e.kind === "text") { out.textContent += e.text; out.scrollTop = out.scrollHeight; } });
        const j = jsonIn(text);
        const n = j && fromAI(j);
        if (!n) { prompt += "\n\nYour last answer was not valid JSON. Answer with only the JSON object."; continue; }
        n.w = w; n.h = h; n.sizing = { w: "fixed", h: "fixed" }; n.clip = true;
        if (!n.fills.length) n.fills = [{ type: "solid", color: "#ffffff", opacity: 1 }];
        n.name = want.slice(0, 40);
        const right = Math.max(0, ...doc().page.children.map((x) => x.x + x.w));
        n.x = doc().page.children.length ? Math.round(right + 100) : 0; n.y = 0;
        doc().insert(doc().page, [n]);
        ws.sel = new Set([n.id]);
        changed("Generate Design");
        zoomTo([n]);
        job = null;
        return true;
      } catch (e) { errorToast(e); job = null; return false; }
    }
    job = null;
    errorToast(new Error("The model did not return a usable design; try again or use a larger model."));
    return false;
  } });
  if (!r && job) ai.cancel(job);
}

const REWRITES = [["Shorter", "Make it shorter and punchier."], ["Longer", "Expand it with a bit more detail."], ["Friendlier", "Make the tone warm and friendly."], ["More formal", "Make the tone professional and formal."], ["Fix grammar", "Fix spelling and grammar only."], ["Türkçe", "Translate it into Turkish."], ["English", "Translate it into English."]];

async function rewriteText(instruction) {
  const texts = selected().filter((n) => n.type === "text");
  if (!texts.length) return toast("Select one or more text layers.", { icon: "info" });
  if (!ai.available) return toast("Local AI runs in the Cascade Studio desktop app.", { icon: "info" });
  if (!instruction) { instruction = await prompt("Rewrite text", "", "How should the text change?"); if (!instruction) return; }
  const { model } = await textModel();
  const t = toast("Rewriting " + texts.length + " text layer" + (texts.length > 1 ? "s" : "") + "…", { progress: 0, icon: "sparkles" });
  try {
    for (const [i, n] of texts.entries()) {
      const out = await ai.generate({ job: "rewrite:" + n.id, model, system: "You edit short user-interface text. Answer with only the new text: no quotes, no explanation.", prompt: `Text: ${n.text}\nInstruction: ${instruction}`, maxTokens: 300, temperature: 0.4 }, () => {});
      if (out) { n.text = out.replace(/^["“]|["”]$/g, "").trim(); n.name = n.text.split("\n")[0].slice(0, 40); }
      t.progress((i + 1) / texts.length);
    }
    t.done("Rewrote " + texts.length + " text layer" + (texts.length > 1 ? "s" : ""));
    changed("AI Rewrite");
  } catch (e) { t.close(); errorToast(e); }
}

async function reviewDesign() {
  const sel = selected();
  const f = sel.length ? doc().ancestors(sel[0].id)[0] : doc().frames()[0];
  if (!f) return toast("Select a frame to review.", { icon: "info" });
  const { askPanel } = await import("../ai.js");
  askPanel({ title: "Review Design", source: async () => ({ media: [await ai.stage(await rasterize(doc(), f, 1))], label: f.name }), auto: true, prompt: "Review this user-interface design: hierarchy, spacing, contrast, consistency and usability. Give the five most useful, concrete improvements.",
    presets: [{ label: "UX review", prompt: "Review this user-interface design: hierarchy, spacing, contrast, consistency and usability. Give the five most useful, concrete improvements." }, { label: "Accessibility", prompt: "Check this design for accessibility: contrast, text size, touch targets and clarity. List concrete fixes." }, { label: "Describe", prompt: "Describe this screen and its purpose in two sentences." }, { label: "Copy ideas", prompt: "Suggest better headline and button copy for this screen." }] });
}

// --- tools, commands, menus ------------------------------------------------------------------------------
const TOOLS = [["move", "pointer", "Move (V)", "V"], ["frame", "frame", "Frame (F)", "F"], ["rect", "rect", "Rectangle (R)", "R"], ["ellipse", "ellipse", "Ellipse (O)", "O"], ["line", "line", "Line (L)", "L"], ["text", "text", "Text (T)", "T"], ["hand", "hand", "Hand (H)", "H"]];

function setTool(id) {
  ws.tool = id;
  if (toolbar) [...toolbar.querySelectorAll("[data-tool]")].forEach((b) => b.classList.toggle("active", b.dataset.tool === id));
  viewport.style.cursor = id === "hand" ? "grab" : id === "move" ? "default" : id === "text" ? "text" : "crosshair";
}

function status() {
  if (!ctxRef || !doc()) return;
  ctxRef.statusRight(`${Math.round(view.z * 100)}%   ${doc().page.name}   ${ws.sel.size ? ws.sel.size + " selected" : ""}`);
}

function commands() {
  const has = () => !!doc();
  const sel = () => ws.sel.size > 0;
  const C = (id, label, fn, extra = {}) => ({ id: "design." + id, label, run: () => { try { return fn(); } catch (e) { errorToast(e); } }, scope: "design", enabled: has, ...extra });
  registerAll([
    C("new", "New Design", () => { setDoc(new DesignDoc()); }, { key: "Mod+N", icon: "plus", category: "File" }),
    C("open", "Open Design…", openDoc, { key: "Mod+O", icon: "open", category: "File" }),
    C("save", "Save", () => saveDoc(false), { key: "Mod+S", icon: "save", category: "File" }),
    C("saveAs", "Save As…", () => saveDoc(true), { key: "Mod+Shift+S", category: "File" }),
    C("placeImage", "Place Image…", placeImage, { key: "Mod+Shift+K", icon: "image", category: "File" }),
    C("export", "Export Selection…", () => exportNodes(selected().length ? selected() : doc().frames()), { key: "Mod+Shift+E", icon: "export", category: "File" }),
    C("exportPdf", "Export Frames as PDF…", () => exportPdf(selected().length ? selected() : doc().frames()), { key: "Mod+Alt+P", category: "File" }),
    C("exportHtml", "Export All Frames as HTML…", async () => { const path = await choose({ mode: "save", title: "Export HTML", name: doc().name.replace(/\.[^.]+$/, "") + ".html", filters: [{ name: "HTML", ext: ["html"] }], purpose: "design-export" }); if (path) { await fs.write(path, new TextEncoder().encode(htmlPage(doc(), doc().frames()))); toast("Exported " + path.split(/[\\/]/).pop(), { icon: "export" }); } }, { category: "File" }),
    C("undo", "Undo", () => { doc().undo(); ws.sel = new Set([...ws.sel].filter((id) => doc().find(id))); }, { key: "Mod+Z", icon: "undo", category: "Edit" }),
    C("redo", "Redo", () => doc().redo(), { key: "Mod+Shift+Z, Mod+Y", icon: "redo", category: "Edit" }),
    C("copy", "Copy", () => copySel(false), { key: "Mod+C", icon: "copy", category: "Edit", enabled: sel }),
    C("cut", "Cut", () => copySel(true), { key: "Mod+X", icon: "cut", category: "Edit", enabled: sel }),
    C("paste", "Paste", paste, { key: "Mod+V", icon: "paste", category: "Edit", enabled: () => !!clipboard }),
    C("duplicate", "Duplicate", duplicate, { key: "Mod+D", category: "Edit", enabled: sel }),
    C("delete", "Delete", deleteSel, { key: "Delete, Backspace", icon: "trash", category: "Edit", enabled: sel }),
    C("selectAll", "Select All", () => select((ws.enter ? doc().find(ws.enter) || doc().page : doc().page).children.map((n) => n.id)), { key: "Mod+A", category: "Edit" }),
    C("deselect", "Deselect / Select Parent", () => { const s = selected()[0]; const p = s && parentNode(s.id); if (p) { ws.enter = parentNode(p.id) ? parentNode(p.id).id : null; select([p.id]); } else { ws.enter = null; select([]); } }, { key: "Escape", category: "Edit", palette: false }),
    C("group", "Group Selection", () => wrap("group"), { key: "Mod+G", category: "Object", enabled: sel }),
    C("ungroup", "Ungroup", ungroup, { key: "Mod+Shift+G", category: "Object", enabled: sel }),
    C("frameSel", "Frame Selection", () => wrap("frame"), { key: "Mod+Alt+G", icon: "frame", category: "Object", enabled: sel }),
    C("autoLayout", "Add Auto Layout", autoLayout, { key: "Shift+A", icon: "autolayout", category: "Object", enabled: sel }),
    C("removeLayout", "Remove Auto Layout", () => { for (const n of selected()) if (n.layout) { const kids = n.children; for (const k of kids) { const r = absRect(k.id), pr = absRect(n.id); k.x = Math.round(r.x - pr.x); k.y = Math.round(r.y - pr.y); } n.layout = null; n.sizing = { w: "fixed", h: "fixed" }; } changed("Remove Auto Layout"); }, { category: "Object", enabled: sel }),
    C("component", "Create Component", makeComponent, { key: "Mod+Alt+K", icon: "component", category: "Object", enabled: sel }),
    C("detach", "Detach Instance", detach, { key: "Mod+Alt+B", category: "Object", enabled: () => selected().some((n) => n.type === "instance") }),
    C("front", "Bring to Front", () => arrange("front"), { key: "Mod+Alt+]", category: "Object", enabled: sel }),
    C("forward", "Bring Forward", () => arrange("forward"), { key: "Mod+]", category: "Object", enabled: sel }),
    C("backward", "Send Backward", () => arrange("backward"), { key: "Mod+[", category: "Object", enabled: sel }),
    C("back", "Send to Back", () => arrange("back"), { key: "Mod+Alt+[", category: "Object", enabled: sel }),
    C("hide", "Show/Hide Selection", () => { for (const n of selected()) n.visible = n.visible === false; changed("Visibility"); }, { key: "Mod+Shift+H", category: "Object", enabled: sel }),
    C("lock", "Lock/Unlock Selection", () => { for (const n of selected()) n.locked = !n.locked; changed("Lock"); }, { key: "Mod+Shift+L", category: "Object", enabled: sel }),
    C("zoomIn", "Zoom In", () => zoomBy(1.25), { key: "Mod+=", category: "View" }),
    C("zoomOut", "Zoom Out", () => zoomBy(0.8), { key: "Mod+-", category: "View" }),
    C("zoomFit", "Zoom to Fit", () => zoomTo(), { key: "Shift+1", category: "View" }),
    C("zoomSel", "Zoom to Selection", () => zoomTo(selected()), { key: "Shift+2", category: "View", enabled: sel }),
    C("zoom100", "Zoom to 100%", () => { const r = vpRect(); const c = toWorld(r.left + r.width / 2, r.top + r.height / 2); view.z = 1; view.x = r.width / 2 - c.x; view.y = r.height / 2 - c.y; applyView(); }, { key: "Shift+0", category: "View" }),
    C("present", "Present Prototype", present, { key: "Mod+Alt+Enter", icon: "play", category: "View" }),
    ...TOOLS.map(([id, ic, label, key]) => C("tool." + id, label.replace(/ \(.\)$/, "") + " Tool", () => setTool(id), { key, icon: ic, category: "Tools" })),
    C("ai.generate", "Generate Design…", generateDesign, { key: "Mod+Alt+I", icon: "sparkles", category: "AI" }),
    C("ai.app", "Design an App…", () => designApp({ ai, doc, changed, zoomTo, absRect, view, viewport, textModel, select: (ids) => { ws.sel = new Set(ids); changed(); } }), { key: "Mod+Alt+Shift+I", icon: "sparkles", category: "AI" }),
    C("ai.rewrite", "Rewrite Text with AI…", () => rewriteText(null), { icon: "sparkles", category: "AI", enabled: () => selected().some((n) => n.type === "text") }),
    ...REWRITES.map(([l, ins]) => C("ai.rewrite." + l.replace(/\W/g, ""), "Rewrite Text: " + l, () => rewriteText(ins), { category: "AI", enabled: () => selected().some((n) => n.type === "text") })),
    C("ai.review", "Review Design with AI", reviewDesign, { icon: "sparkles", category: "AI" }),
  ]);
}

function menus() {
  const I = (id) => item("design." + id);
  return withExtensions("design", [
    { label: "File", items: () => [I("new"), I("open"), I("save"), I("saveAs"), "-", I("placeImage"), "-", I("export"), I("exportHtml"), I("exportPdf")] },
    { label: "Edit", items: () => [I("undo"), I("redo"), "-", I("cut"), I("copy"), I("paste"), I("duplicate"), I("delete"), "-", I("selectAll")] },
    { label: "Object", items: () => [I("group"), I("ungroup"), I("frameSel"), "-", I("autoLayout"), I("removeLayout"), "-", I("component"), I("detach"), "-", I("front"), I("forward"), I("backward"), I("back"), "-", I("hide"), I("lock")] },
    { label: "AI", items: () => [I("ai.app"), I("ai.generate"), "-", I("ai.rewrite"), { label: "Rewrite Text", submenu: () => REWRITES.map(([l]) => I("ai.rewrite." + l.replace(/\W/g, ""))) }, "-", I("ai.review"), "-", item("ai.models")] },
    { label: "View", items: () => [I("zoomIn"), I("zoomOut"), I("zoomFit"), I("zoomSel"), I("zoom100"), "-", I("present"), "-", item("app.theme")] },
  ]);
}

function setDoc(d) {
  ws.doc = d;
  ws.sel.clear();
  ws.enter = null;
  d.on((kind) => { if (kind === "all") render(); if (kind === "history") ctxRef && ctxRef.refresh(); });
  render();
}

export default Object.assign(ws, {
  menus,
  // Layout is Design with print pages: an empty document starts with an A4 page.
  setProfile(profile) {
    if (ws.root) ws.root.dataset.profile = profile || "design";
    if (profile === "layout" && ws.doc && !ws.doc.page.children.length) addFrame("Page 1", 595, 842);
  },
  fileFilters: () => [{ name: "Cascade Design", ext: ["cascadedesign"] }],
  docTitle: () => (ws.doc ? ws.doc.name.replace(/\.cascadedesign$/, "") + (ws.doc.dirty ? " — Edited" : "") : ""),
  dirty: () => !!(ws.doc && ws.doc.dirty),
  activate() { render(); applyView(); },
  api: {
    get doc() { return ws.doc; },
    selected,
    select: (ids) => select(ids),
    addFrame,
    generateDesign,
    render,
    rasterize: (n, s) => rasterize(ws.doc, n, s),
  },
  async mount(root, context) {
    ctxRef = context;
    world = el("div.d-world");
    overlay = el("canvas.d-overlay");
    viewport = el("div.d-viewport", { tabindex: 0 }, world, overlay);
    toolbar = el("div.d-toolbar",
      ...TOOLS.map(([id, ic, tip]) => el("button.iconbtn", { type: "button", dataset: { tool: id, tip }, on: { click: () => setTool(id) } }, icon(ic))),
      el("span.sep"),
      iconButton("image", "Place image (⇧⌘K)", () => run("design.placeImage")),
      iconButton("component", "Create component (⌥⌘K)", () => run("design.component")),
      iconButton("autolayout", "Auto layout (⇧A)", () => run("design.autoLayout")),
      el("span.grow"),
      window.CASCADE_AI === false ? null : el("button.btn.small", { type: "button", on: { click: () => run("design.ai.app") } }, icon("sparkles"), "Design an App"),
      window.CASCADE_AI === false ? null : el("button.btn.small", { type: "button", on: { click: () => run("design.ai.generate") } }, icon("sparkles"), "Generate"),
      el("button.btn.small.primary", { type: "button", on: { click: present } }, icon("play"), "Present"));
    layersBox = el("div.d-layers");
    pagesBox = el("div.d-pages");
    assetsBox = el("div.d-layers");
    inspector = { design: el("div.d-inspector"), prototype: el("div.d-inspector"), code: el("div.d-inspector") };
    const left = split("v", [{ node: pagesBox, size: 130, min: 60 }, { node: dock([{ id: "layers", title: "Layers", node: layersBox }, { id: "assets", title: "Assets", node: assetsBox }], "design:left"), size: "1fr" }], "design:leftsplit");
    const right = dock([
      { id: "design", title: "Design", node: inspector.design, onShow: () => { ws.inspector = "design"; drawOverlay(); } },
      { id: "prototype", title: "Prototype", node: inspector.prototype, onShow: () => { ws.inspector = "prototype"; drawOverlay(); } },
      { id: "code", title: "Code", node: inspector.code, onShow: () => { ws.inspector = "code"; drawOverlay(); } },
    ], "design:right");
    root.append(el("div.d-root", toolbar, split("h", [{ node: left, size: 240, min: 160 }, { node: viewport, size: "1fr" }, { node: right, size: 280, min: 220 }], "design:main")));
    commands();
    bind();
    setDoc(new DesignDoc());
    setTool("move");
    applyView();
  },
});
