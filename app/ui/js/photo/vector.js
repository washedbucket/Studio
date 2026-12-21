// Vector layers for the photo editor: Bezier paths
// with fill (solid or gradient) and stroke, the Pen, Direct Selection and
// Convert Anchor tools, compound paths, path <-> selection, and SVG import
// and export.
//
// A vector layer: {type: "vector", vector: {paths: [Path]}}.
// Path: {name, subpaths: [{nodes: [Node], closed}], fill, fillRule, stroke,
//        width, cap, join, dash: [on, off] | null, opacity}
// Node: {x, y, ix, iy, ox, oy, smooth} with absolute handle positions.
// fill is null, "#rrggbb", or {type: "linear"|"radial", from, to, angle}.

import { el, spin, segmented, toggle, colorButton, clamp, toast } from "../ui.js";
import { canvas, ctx } from "./imaging.js";
import { newLayer } from "./doc.js";

export const settings = { fill: true, stroke: true, width: 3, cap: "round", join: "round", newLayer: false };

const node = (x, y) => ({ x, y, ix: x, iy: y, ox: x, oy: y, smooth: false });
const lerp = (a, b, t) => a + (b - a) * t;

export function newPath(props = {}) {
  return { name: "Path", subpaths: [], fill: null, fillRule: "nonzero", stroke: "#000000", width: 3, cap: "round", join: "round", dash: null, opacity: 1, ...props };
}

// --- geometry ----------------------------------------------------------------------------
function segmentPoints(a, b) {
  return [[a.x, a.y], [a.ox, a.oy], [b.ix, b.iy], [b.x, b.y]];
}

function bez(p, t) {
  const u = 1 - t;
  return [u * u * u * p[0][0] + 3 * u * u * t * p[1][0] + 3 * u * t * t * p[2][0] + t * t * t * p[3][0], u * u * u * p[0][1] + 3 * u * u * t * p[1][1] + 3 * u * t * t * p[2][1] + t * t * t * p[3][1]];
}

function segments(sp) {
  const n = sp.nodes.length, out = [];
  for (let i = 0; i < n - 1; i++) out.push([i, i + 1]);
  if (sp.closed && n > 2) out.push([n - 1, 0]);
  return out;
}

export function pathData(path) {
  const p = new Path2D();
  for (const sp of path.subpaths) {
    if (!sp.nodes.length) continue;
    const f = sp.nodes[0];
    p.moveTo(f.x, f.y);
    for (const [i, j] of segments(sp)) {
      const a = sp.nodes[i], b = sp.nodes[j];
      p.bezierCurveTo(a.ox, a.oy, b.ix, b.iy, b.x, b.y);
    }
    if (sp.closed) p.closePath();
  }
  return p;
}

function bounds(path) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const sp of path.subpaths) for (const n of sp.nodes) for (const [x, y] of [[n.x, n.y], [n.ix, n.iy], [n.ox, n.oy]]) { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); }
  return isFinite(x0) ? { x0, y0, x1, y1 } : null;
}

function paint(g, path, f) {
  if (!f) return null;
  if (typeof f === "string") return f;
  const b = bounds(path);
  if (!b) return f.from;
  const cx = (b.x0 + b.x1) / 2, cy = (b.y0 + b.y1) / 2, r = Math.hypot(b.x1 - b.x0, b.y1 - b.y0) / 2;
  let grad;
  if (f.type === "radial") grad = g.createRadialGradient(cx, cy, 0, cx, cy, r);
  else { const a = ((f.angle || 0) * Math.PI) / 180, dx = Math.cos(a) * r, dy = Math.sin(a) * r; grad = g.createLinearGradient(cx - dx, cy - dy, cx + dx, cy + dy); }
  grad.addColorStop(0, f.from);
  grad.addColorStop(1, f.to);
  return grad;
}

export function drawPath(g, path) {
  const p = pathData(path);
  g.save();
  g.globalAlpha *= path.opacity ?? 1;
  const fill = paint(g, path, path.fill);
  if (fill) { g.fillStyle = fill; g.fill(p, path.fillRule || "nonzero"); }
  if (path.stroke && path.width > 0) {
    g.strokeStyle = paint(g, path, path.stroke);
    g.lineWidth = path.width;
    g.lineCap = path.cap || "round";
    g.lineJoin = path.join || "round";
    g.setLineDash(path.dash && path.dash[0] > 0 ? path.dash : []);
    g.stroke(p);
  }
  g.restore();
}

// Render a vector layer's paths: {canvas, x, y} in document space.
export function renderVector(v) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity, pad = 2;
  for (const p of v.paths) {
    const b = bounds(p);
    if (!b) continue;
    x0 = Math.min(x0, b.x0); y0 = Math.min(y0, b.y0); x1 = Math.max(x1, b.x1); y1 = Math.max(y1, b.y1);
    pad = Math.max(pad, (p.stroke ? p.width : 0) / 2 + 2);
  }
  if (!isFinite(x0)) return { canvas: canvas(1, 1), x: 0, y: 0 };
  const x = Math.floor(x0 - pad), y = Math.floor(y0 - pad);
  const w = Math.min(16384, Math.ceil(x1 + pad) - x + 1), h = Math.min(16384, Math.ceil(y1 + pad) - y + 1);
  const c = canvas(Math.max(1, w), Math.max(1, h)), g = ctx(c);
  g.translate(-x, -y);
  for (const p of v.paths) drawPath(g, p);
  return { canvas: c, x, y };
}

// Re-render a vector layer after its paths changed (copy-on-write update).
export function updateVector(doc, id, vector) {
  const r = renderVector(vector);
  doc.update(id, { vector, canvas: r.canvas, x: r.x, y: r.y });
}

// --- hit testing ------------------------------------------------------------------------------
function nearestOnSegment(seg, px, py) {
  let best = { t: 0, d: Infinity, p: null };
  for (let i = 0; i <= 40; i++) {
    const t = i / 40, q = bez(seg, t), d = Math.hypot(q[0] - px, q[1] - py);
    if (d < best.d) best = { t, d, p: q };
  }
  // Refine.
  let step = 1 / 80;
  for (let k = 0; k < 12; k++) {
    for (const t of [best.t - step, best.t + step]) {
      if (t < 0 || t > 1) continue;
      const q = bez(seg, t), d = Math.hypot(q[0] - px, q[1] - py);
      if (d < best.d) best = { t, d, p: q };
    }
    step /= 2;
  }
  return best;
}

// What is under (px, py) in document units within `tol`: anchor, handle or segment.
export function hitVector(v, px, py, tol, selected) {
  // Handles of selected nodes first.
  if (selected) for (const key of selected) {
    const [pi, si, ni] = key.split(":").map(Number);
    const n = v.paths[pi] && v.paths[pi].subpaths[si] && v.paths[pi].subpaths[si].nodes[ni];
    if (!n) continue;
    if ((n.ix !== n.x || n.iy !== n.y) && Math.hypot(n.ix - px, n.iy - py) < tol) return { kind: "handle", pi, si, ni, side: "in" };
    if ((n.ox !== n.x || n.oy !== n.y) && Math.hypot(n.ox - px, n.oy - py) < tol) return { kind: "handle", pi, si, ni, side: "out" };
  }
  for (let pi = v.paths.length - 1; pi >= 0; pi--) {
    const path = v.paths[pi];
    for (let si = 0; si < path.subpaths.length; si++) {
      const sp = path.subpaths[si];
      for (let ni = 0; ni < sp.nodes.length; ni++) if (Math.hypot(sp.nodes[ni].x - px, sp.nodes[ni].y - py) < tol) return { kind: "anchor", pi, si, ni };
    }
  }
  for (let pi = v.paths.length - 1; pi >= 0; pi--) {
    const path = v.paths[pi];
    for (let si = 0; si < path.subpaths.length; si++) {
      const sp = path.subpaths[si];
      for (const [i, j] of segments(sp)) {
        const h = nearestOnSegment(segmentPoints(sp.nodes[i], sp.nodes[j]), px, py);
        if (h.d < tol) return { kind: "segment", pi, si, ni: i, nj: j, t: h.t };
      }
      // Inside a filled path selects it too.
      if (path.fill && ctx(canvas(1, 1)).isPointInPath(pathData(path), px, py, path.fillRule || "nonzero")) return { kind: "fill", pi };
    }
  }
  return null;
}

// Insert an anchor on segment i -> j at t without changing the curve.
export function splitSegment(sp, i, j, t) {
  const a = sp.nodes[i], b = sp.nodes[j];
  const p0 = [a.x, a.y], p1 = [a.ox, a.oy], p2 = [b.ix, b.iy], p3 = [b.x, b.y];
  const L = (p, q) => [lerp(p[0], q[0], t), lerp(p[1], q[1], t)];
  const q0 = L(p0, p1), q1 = L(p1, p2), q2 = L(p2, p3), r0 = L(q0, q1), r1 = L(q1, q2), s = L(r0, r1);
  a.ox = q0[0]; a.oy = q0[1];
  b.ix = q2[0]; b.iy = q2[1];
  const n = { x: s[0], y: s[1], ix: r0[0], iy: r0[1], ox: r1[0], oy: r1[1], smooth: true };
  sp.nodes.splice(j === 0 ? sp.nodes.length : j, 0, n);
}

const clone = (v) => structuredClone(v);

// --- shapes as paths -----------------------------------------------------------------------------
const K = 0.5522847498;

export function shapePath(kind, x, y, w, h, opts = {}) {
  const nodes = [];
  if (kind === "ellipse") {
    const cx = x + w / 2, cy = y + h / 2, rx = w / 2, ry = h / 2;
    for (const [px, py, dx, dy] of [[cx, cy - ry, rx, 0], [cx + rx, cy, 0, ry], [cx, cy + ry, -rx, 0], [cx - rx, cy, 0, -ry]]) {
      nodes.push({ x: px, y: py, ix: px - dx * K, iy: py - dy * K, ox: px + dx * K, oy: py + dy * K, smooth: true });
    }
    return { nodes, closed: true };
  }
  if (kind === "rect") {
    const r = Math.min(opts.radius || 0, Math.abs(w) / 2, Math.abs(h) / 2);
    if (r <= 0) return { nodes: [node(x, y), node(x + w, y), node(x + w, y + h), node(x, y + h)], closed: true };
    const k = r * K, sx = Math.sign(w) || 1, sy = Math.sign(h) || 1;
    const pts = [
      [x + r * sx, y, -k * sx, 0, 0, 0], [x + w - r * sx, y, 0, 0, k * sx, 0],
      [x + w, y + r * sy, 0, -k * sy, 0, 0], [x + w, y + h - r * sy, 0, 0, 0, k * sy],
      [x + w - r * sx, y + h, k * sx, 0, 0, 0], [x + r * sx, y + h, 0, 0, -k * sx, 0],
      [x, y + h - r * sy, 0, k * sy, 0, 0], [x, y + r * sy, 0, 0, 0, -k * sy],
    ];
    for (const [px, py, ix, iy, ox, oy] of pts) nodes.push({ x: px, y: py, ix: px + ix, iy: py + iy, ox: px + ox, oy: py + oy, smooth: false });
    return { nodes, closed: true };
  }
  if (kind === "line") return { nodes: [node(x, y), node(x + w, y + h)], closed: false };
  // Polygon or star.
  const n = Math.max(3, opts.sides || 6), star = kind === "star", m = star ? n * 2 : n;
  const cx = x + w / 2, cy = y + h / 2;
  for (let i = 0; i < m; i++) {
    const a = -Math.PI / 2 + (i / m) * Math.PI * 2, r = star && i % 2 ? (opts.inner ?? 0.45) : 1;
    nodes.push(node(cx + (Math.cos(a) * w * r) / 2, cy + (Math.sin(a) * h * r) / 2));
  }
  return { nodes, closed: true };
}

// A raster-parametric shape layer turned into an editable path layer.
export function vectorFromShape(s) {
  const sp = shapePath(s.kind, s.x, s.y, s.w, s.h, { radius: s.radius, sides: s.sides });
  return { paths: [newPath({ name: s.kind, subpaths: [sp], fill: s.kind === "line" ? null : s.fill, stroke: s.stroke || (s.kind === "line" ? s.fill : null), width: s.strokeWidth || (s.kind === "line" ? 2 : 0) })] };
}

// --- transforms ------------------------------------------------------------------------------------
// Apply an affine map (a, b, c, d, e, f: x' = a x + c y + e, y' = b x + d y + f) to every point.
export function transformVector(v, m) {
  const out = clone(v);
  const map = (x, y) => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
  const k = Math.sqrt(Math.abs(m[0] * m[3] - m[1] * m[2]));
  for (const p of out.paths) {
    for (const sp of p.subpaths) for (const n of sp.nodes) {
      [n.x, n.y] = map(n.x, n.y);
      [n.ix, n.iy] = map(n.ix, n.iy);
      [n.ox, n.oy] = map(n.ox, n.oy);
    }
    p.width = (p.width || 0) * k;
    if (p.dash) p.dash = p.dash.map((d) => d * k);
  }
  return out;
}

// --- path <-> selection ----------------------------------------------------------------------------
export function selectionFromVector(v, W, H) {
  const c = canvas(W, H), g = ctx(c);
  g.fillStyle = "#fff";
  for (const p of v.paths) {
    if (p.fill || p.subpaths.some((s) => s.closed)) g.fill(pathData(p), p.fillRule || "nonzero");
    else { g.strokeStyle = "#fff"; g.lineWidth = Math.max(1, p.width); g.lineCap = p.cap; g.stroke(pathData(p)); }
  }
  return c;
}

// Trace a selection mask into polygon paths (marching squares, simplified).
export function vectorFromSelection(mask, tolerance = 1.5) {
  const W = mask.width, H = mask.height;
  const scale = Math.max(1, Math.ceil(Math.max(W, H) / 1200));
  const w = Math.ceil(W / scale), h = Math.ceil(H / scale);
  const small = canvas(w, h), sg = ctx(small);
  sg.drawImage(mask, 0, 0, w, h);
  const data = sg.getImageData(0, 0, w, h).data;
  const on = (x, y) => x >= 0 && y >= 0 && x < w && y < h && data[(y * w + x) * 4 + 3] > 127;
  // Edges between inside and outside pixels, chained into loops.
  const edges = new Map();
  const addEdge = (ax, ay, bx, by) => edges.set(ax + "," + ay, [bx, by]);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    if (!on(x, y)) continue;
    if (!on(x, y - 1)) addEdge(x, y, x + 1, y);
    if (!on(x + 1, y)) addEdge(x + 1, y, x + 1, y + 1);
    if (!on(x, y + 1)) addEdge(x + 1, y + 1, x, y + 1);
    if (!on(x - 1, y)) addEdge(x, y + 1, x, y);
  }
  const loops = [];
  while (edges.size && loops.length < 2000) {
    const [startKey] = edges.keys();
    let [x, y] = startKey.split(",").map(Number);
    const pts = [];
    for (let guard = 0; guard < 4e6; guard++) {
      const k = x + "," + y, nx = edges.get(k);
      if (!nx) break;
      edges.delete(k);
      pts.push([x * scale, y * scale]);
      [x, y] = nx;
      if (x + "," + y === startKey) break;
    }
    if (pts.length > 2) loops.push(simplify(pts, tolerance * scale));
  }
  const subpaths = loops.filter((l) => l.length > 2).map((l) => ({ nodes: l.map(([x, y]) => node(x, y)), closed: true }));
  return { paths: [newPath({ name: "Work Path", subpaths, fill: null, stroke: "#000000", width: 2, fillRule: "evenodd" })] };
}

function simplify(pts, eps) {
  // Ramer-Douglas-Peucker on a closed loop.
  const rdp = (a, b, out) => {
    let dmax = 0, idx = -1;
    const [x1, y1] = pts[a], [x2, y2] = pts[b];
    const L = Math.hypot(x2 - x1, y2 - y1) || 1;
    for (let i = a + 1; i < b; i++) { const d = Math.abs((x2 - x1) * (y1 - pts[i][1]) - (x1 - pts[i][0]) * (y2 - y1)) / L; if (d > dmax) { dmax = d; idx = i; } }
    if (dmax > eps && idx > 0) { rdp(a, idx, out); out.push(pts[idx]); rdp(idx, b, out); }
  };
  const mid = Math.floor(pts.length / 2);
  const out = [pts[0]];
  rdp(0, mid, out);
  out.push(pts[mid]);
  rdp(mid, pts.length - 1, out);
  out.push(pts[pts.length - 1]);
  return out;
}

// --- SVG ----------------------------------------------------------------------------------------------
function num(v) {
  return Math.round(v * 1000) / 1000;
}

function dOf(path) {
  const parts = [];
  for (const sp of path.subpaths) {
    if (!sp.nodes.length) continue;
    parts.push(`M${num(sp.nodes[0].x)} ${num(sp.nodes[0].y)}`);
    for (const [i, j] of segments(sp)) {
      const a = sp.nodes[i], b = sp.nodes[j];
      const straight = a.ox === a.x && a.oy === a.y && b.ix === b.x && b.iy === b.y;
      parts.push(straight ? `L${num(b.x)} ${num(b.y)}` : `C${num(a.ox)} ${num(a.oy)} ${num(b.ix)} ${num(b.iy)} ${num(b.x)} ${num(b.y)}`);
    }
    if (sp.closed) parts.push("Z");
  }
  return parts.join("");
}

const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;");

// The document as SVG: vector layers as paths, everything else as embedded PNG images.
export async function exportSvg(doc, composite) {
  const defs = [];
  const body = [];
  let gid = 0;
  const paintAttr = (p, f, key) => {
    if (!f) return `${key}="none"`;
    if (typeof f === "string") return `${key}="${f}"`;
    const id = "g" + ++gid;
    const b = bounds(p) || { x0: 0, y0: 0, x1: 1, y1: 1 };
    if (f.type === "radial") defs.push(`<radialGradient id="${id}" gradientUnits="userSpaceOnUse" cx="${num((b.x0 + b.x1) / 2)}" cy="${num((b.y0 + b.y1) / 2)}" r="${num(Math.hypot(b.x1 - b.x0, b.y1 - b.y0) / 2)}"><stop offset="0" stop-color="${f.from}"/><stop offset="1" stop-color="${f.to}"/></radialGradient>`);
    else {
      const a = ((f.angle || 0) * Math.PI) / 180, r = Math.hypot(b.x1 - b.x0, b.y1 - b.y0) / 2, cx = (b.x0 + b.x1) / 2, cy = (b.y0 + b.y1) / 2;
      defs.push(`<linearGradient id="${id}" gradientUnits="userSpaceOnUse" x1="${num(cx - Math.cos(a) * r)}" y1="${num(cy - Math.sin(a) * r)}" x2="${num(cx + Math.cos(a) * r)}" y2="${num(cy + Math.sin(a) * r)}"><stop offset="0" stop-color="${f.from}"/><stop offset="1" stop-color="${f.to}"/></linearGradient>`);
    }
    return `${key}="url(#${id})"`;
  };
  for (const l of doc.layers) {
    if (!l.visible) continue;
    const style = `opacity="${num(l.opacity)}"` + (l.blend && l.blend !== "source-over" ? ` style="mix-blend-mode:${l.blend.replace("lighter", "plus-lighter")}"` : "");
    if (l.type === "vector" && !l.mask) {
      const paths = l.vector.paths.map((p) => `<path d="${dOf(p)}" ${paintAttr(p, p.fill, "fill")} fill-rule="${p.fillRule || "nonzero"}" ${paintAttr(p, p.stroke, "stroke")} stroke-width="${num(p.width || 0)}" stroke-linecap="${p.cap || "round"}" stroke-linejoin="${p.join || "round"}"${p.dash && p.dash[0] > 0 ? ` stroke-dasharray="${p.dash.join(" ")}"` : ""}${(p.opacity ?? 1) < 1 ? ` opacity="${num(p.opacity)}"` : ""}/>`);
      body.push(`<g id="${esc(l.name)}" ${style}>${paths.join("")}</g>`);
    } else if (l.canvas && l.type !== "adjustment") {
      const c = composite(l);
      if (!c) continue;
      const url = c.c.toDataURL("image/png");
      body.push(`<image id="${esc(l.name)}" x="${c.x}" y="${c.y}" width="${c.c.width}" height="${c.c.height}" href="${url}" ${style}/>`);
    }
  }
  return `<?xml version="1.0" encoding="UTF-8"?>\n<svg xmlns="http://www.w3.org/2000/svg" width="${doc.width}" height="${doc.height}" viewBox="0 0 ${doc.width} ${doc.height}">\n<defs>${defs.join("")}</defs>\n${body.join("\n")}\n</svg>\n`;
}

// SVG import: paths, basic shapes, groups, transforms and fill/stroke styles.
function parseTransform(s) {
  let m = [1, 0, 0, 1, 0, 0];
  const mul = (a, b) => [a[0] * b[0] + a[2] * b[1], a[1] * b[0] + a[3] * b[1], a[0] * b[2] + a[2] * b[3], a[1] * b[2] + a[3] * b[3], a[0] * b[4] + a[2] * b[5] + a[4], a[1] * b[4] + a[3] * b[5] + a[5]];
  for (const [, fn, args] of (s || "").matchAll(/(\w+)\s*\(([^)]*)\)/g)) {
    const v = args.split(/[\s,]+/).filter(Boolean).map(Number);
    let t = [1, 0, 0, 1, 0, 0];
    if (fn === "matrix" && v.length === 6) t = v;
    else if (fn === "translate") t = [1, 0, 0, 1, v[0] || 0, v[1] || 0];
    else if (fn === "scale") t = [v[0] ?? 1, 0, 0, v[1] ?? v[0] ?? 1, 0, 0];
    else if (fn === "rotate") {
      const a = ((v[0] || 0) * Math.PI) / 180, c = Math.cos(a), sn = Math.sin(a);
      t = [c, sn, -sn, c, 0, 0];
      if (v.length >= 3) t = mul(mul([1, 0, 0, 1, v[1], v[2]], t), [1, 0, 0, 1, -v[1], -v[2]]);
    } else if (fn === "skewX") t = [1, 0, Math.tan(((v[0] || 0) * Math.PI) / 180), 1, 0, 0];
    else if (fn === "skewY") t = [1, Math.tan(((v[0] || 0) * Math.PI) / 180), 0, 1, 0, 0];
    m = mul(m, t);
  }
  return m;
}

// Arc segment to cubic Beziers (SVG implementation notes, F.6).
function arcToCubic(x1, y1, rx, ry, phi, large, sweep, x2, y2) {
  const out = [];
  if (rx === 0 || ry === 0) return [[x1, y1, x2, y2, x2, y2]];
  const sinp = Math.sin(phi), cosp = Math.cos(phi);
  const dx = (x1 - x2) / 2, dy = (y1 - y2) / 2;
  const x1p = cosp * dx + sinp * dy, y1p = -sinp * dx + cosp * dy;
  rx = Math.abs(rx); ry = Math.abs(ry);
  const lam = (x1p * x1p) / (rx * rx) + (y1p * y1p) / (ry * ry);
  if (lam > 1) { rx *= Math.sqrt(lam); ry *= Math.sqrt(lam); }
  const sign = large === sweep ? -1 : 1;
  const sq = Math.max(0, (rx * rx * ry * ry - rx * rx * y1p * y1p - ry * ry * x1p * x1p) / (rx * rx * y1p * y1p + ry * ry * x1p * x1p));
  const coef = sign * Math.sqrt(sq);
  const cxp = (coef * rx * y1p) / ry, cyp = (-coef * ry * x1p) / rx;
  const cx = cosp * cxp - sinp * cyp + (x1 + x2) / 2, cy = sinp * cxp + cosp * cyp + (y1 + y2) / 2;
  const ang = (ux, uy, vx, vy) => { const a = Math.atan2(ux * vy - uy * vx, ux * vx + uy * vy); return a; };
  let t1 = ang(1, 0, (x1p - cxp) / rx, (y1p - cyp) / ry);
  let dt = ang((x1p - cxp) / rx, (y1p - cyp) / ry, (-x1p - cxp) / rx, (-y1p - cyp) / ry);
  if (!sweep && dt > 0) dt -= 2 * Math.PI;
  if (sweep && dt < 0) dt += 2 * Math.PI;
  const segs = Math.ceil(Math.abs(dt) / (Math.PI / 2));
  const d = dt / segs, k = (4 / 3) * Math.tan(d / 4);
  const pt = (t) => [cx + rx * Math.cos(t) * cosp - ry * Math.sin(t) * sinp, cy + rx * Math.cos(t) * sinp + ry * Math.sin(t) * cosp];
  const der = (t) => [-rx * Math.sin(t) * cosp - ry * Math.cos(t) * sinp, -rx * Math.sin(t) * sinp + ry * Math.cos(t) * cosp];
  for (let i = 0; i < segs; i++) {
    const a = t1 + i * d, b = a + d;
    const p0 = pt(a), p3 = pt(b), d0 = der(a), d3 = der(b);
    out.push([p0[0] + k * d0[0], p0[1] + k * d0[1], p3[0] - k * d3[0], p3[1] - k * d3[1], p3[0], p3[1]]);
  }
  return out;
}

// SVG path data -> subpaths of nodes.
export function parsePathData(d) {
  const tokens = d.match(/[a-zA-Z]|[-+]?(?:\d*\.\d+|\d+\.?)(?:[eE][-+]?\d+)?/g) || [];
  const subpaths = [];
  let i = 0, cmd = "", x = 0, y = 0, sx = 0, sy = 0, sp = null, lastCtrl = null, lastQ = null;
  const numAt = () => parseFloat(tokens[i++]);
  const isNum = () => i < tokens.length && !/^[a-zA-Z]$/.test(tokens[i]);
  const start = (nx, ny) => { sp = { nodes: [node(nx, ny)], closed: false }; subpaths.push(sp); sx = nx; sy = ny; };
  const last = () => sp.nodes[sp.nodes.length - 1];
  const curve = (c1x, c1y, c2x, c2y, ex, ey) => {
    if (!sp) start(x, y);
    const l = last();
    l.ox = c1x; l.oy = c1y;
    const n = node(ex, ey);
    n.ix = c2x; n.iy = c2y;
    sp.nodes.push(n);
  };
  const line = (ex, ey) => { if (!sp) start(x, y); sp.nodes.push(node(ex, ey)); };
  let guard = 0;
  while (i < tokens.length && guard++ < 1e6) {
    if (/^[a-zA-Z]$/.test(tokens[i])) cmd = tokens[i++];
    const rel = cmd === cmd.toLowerCase(), C = cmd.toUpperCase();
    const ox = rel ? x : 0, oy = rel ? y : 0;
    if (C === "Z") {
      if (sp) {
        const f = sp.nodes[0], l = last();
        if (sp.nodes.length > 1 && Math.hypot(f.x - l.x, f.y - l.y) < 1e-6) { f.ix = l.ix; f.iy = l.iy; sp.nodes.pop(); }
        sp.closed = true;
      }
      x = sx; y = sy; sp = null; lastCtrl = lastQ = null;
      continue;
    }
    if (!isNum()) { i++; continue; }
    if (C === "M") { x = ox + numAt(); y = oy + numAt(); start(x, y); cmd = rel ? "l" : "L"; lastCtrl = lastQ = null; continue; }
    if (C === "L") { x = ox + numAt(); y = oy + numAt(); line(x, y); lastCtrl = lastQ = null; }
    else if (C === "H") { x = ox + numAt(); line(x, y); lastCtrl = lastQ = null; }
    else if (C === "V") { y = (rel ? y : 0) + numAt(); line(x, y); lastCtrl = lastQ = null; }
    else if (C === "C") { const a = ox + numAt(), b = oy + numAt(), c = ox + numAt(), dd = oy + numAt(); x = ox + numAt(); y = oy + numAt(); curve(a, b, c, dd, x, y); lastCtrl = [c, dd]; lastQ = null; }
    else if (C === "S") { const r = lastCtrl ? [2 * x - lastCtrl[0], 2 * y - lastCtrl[1]] : [x, y]; const c = ox + numAt(), dd = oy + numAt(); const nx = ox + numAt(), ny = oy + numAt(); curve(r[0], r[1], c, dd, nx, ny); x = nx; y = ny; lastCtrl = [c, dd]; lastQ = null; }
    else if (C === "Q" || C === "T") {
      let qx, qy;
      if (C === "Q") { qx = ox + numAt(); qy = oy + numAt(); } else { qx = lastQ ? 2 * x - lastQ[0] : x; qy = lastQ ? 2 * y - lastQ[1] : y; }
      const nx = ox + numAt(), ny = oy + numAt();
      curve(x + (2 / 3) * (qx - x), y + (2 / 3) * (qy - y), nx + (2 / 3) * (qx - nx), ny + (2 / 3) * (qy - ny), nx, ny);
      x = nx; y = ny; lastQ = [qx, qy]; lastCtrl = null;
    } else if (C === "A") {
      const rx = numAt(), ry = numAt(), rot = numAt(), large = numAt(), sweep = numAt();
      const nx = ox + numAt(), ny = oy + numAt();
      for (const c of arcToCubic(x, y, rx, ry, (rot * Math.PI) / 180, !!large, !!sweep, nx, ny)) curve(...c);
      x = nx; y = ny; lastCtrl = lastQ = null;
    } else i++;
  }
  return subpaths.filter((s) => s.nodes.length > 1);
}

function styleOf(el_, inherited) {
  const s = { ...inherited };
  const attrs = {};
  for (const a of el_.attributes || []) attrs[a.name] = a.value;
  for (const part of (attrs.style || "").split(";")) { const [k, v] = part.split(":").map((x) => x && x.trim()); if (k && v) attrs[k] = v; }
  for (const k of ["fill", "stroke", "stroke-width", "fill-rule", "opacity", "fill-opacity", "stroke-opacity", "stroke-linecap", "stroke-linejoin", "stroke-dasharray", "display", "visibility"]) if (attrs[k] != null) s[k] = attrs[k];
  if (attrs.opacity != null) s.opacityMul = (inherited.opacityMul ?? 1) * parseFloat(attrs.opacity);
  return s;
}

function color(v, gradients) {
  if (!v || v === "none" || v === "transparent") return null;
  const m = /url\(#([^)]+)\)/.exec(v);
  if (m) return gradients[m[1]] || null;
  const probe = ctx(canvas(1, 1));
  probe.fillStyle = "#000";
  probe.fillStyle = v === "currentColor" ? "#000" : v;
  return probe.fillStyle;
}

// Parse an SVG file into {width, height, vector}.
export function importSvg(text) {
  const docEl = new DOMParser().parseFromString(text, "image/svg+xml").documentElement;
  if (!docEl || docEl.nodeName.toLowerCase() !== "svg") throw new Error("This is not an SVG file.");
  const vb = (docEl.getAttribute("viewBox") || "").split(/[\s,]+/).map(Number);
  const len = (v, d) => { const n = parseFloat(v); return isFinite(n) && n > 0 ? n * (String(v).endsWith("mm") ? 3.7795 : String(v).endsWith("pt") ? 1.3333 : 1) : d; };
  const W = Math.round(len(docEl.getAttribute("width"), vb[2] || 1024)), H = Math.round(len(docEl.getAttribute("height"), vb[3] || 1024));
  let root = [1, 0, 0, 1, 0, 0];
  if (vb.length === 4 && vb[2] > 0 && vb[3] > 0) { const s = Math.min(W / vb[2], H / vb[3]); root = [s, 0, 0, s, -vb[0] * s + (W - vb[2] * s) / 2, -vb[1] * s + (H - vb[3] * s) / 2]; }
  const gradients = {};
  for (const g of docEl.querySelectorAll("linearGradient, radialGradient")) {
    const stops = [...g.querySelectorAll("stop")];
    const sc = (s) => color(s.getAttribute("stop-color") || (/stop-color:\s*([^;]+)/.exec(s.getAttribute("style") || "") || [])[1] || "#000", {});
    if (stops.length) gradients[g.id] = { type: g.nodeName.startsWith("radial") ? "radial" : "linear", from: sc(stops[0]), to: sc(stops[stops.length - 1]), angle: 0 };
  }
  const paths = [];
  const mulM = (a, b) => [a[0] * b[0] + a[2] * b[1], a[1] * b[0] + a[3] * b[1], a[0] * b[2] + a[2] * b[3], a[1] * b[2] + a[3] * b[3], a[0] * b[4] + a[2] * b[5] + a[4], a[1] * b[4] + a[3] * b[5] + a[5]];
  const walk = (e, m, st, depth) => {
    if (depth > 64 || paths.length > 20000) return;
    const tag = e.nodeName.toLowerCase();
    if (["defs", "clippath", "mask", "symbol", "lineargradient", "radialgradient", "style", "title", "desc", "metadata", "pattern", "filter"].includes(tag)) return;
    const style = styleOf(e, st);
    if (style.display === "none" || style.visibility === "hidden") return;
    const mm = mulM(m, parseTransform(e.getAttribute && e.getAttribute("transform")));
    const a = (k) => parseFloat(e.getAttribute(k) || "0");
    let subpaths = null;
    if (tag === "path") subpaths = parsePathData(e.getAttribute("d") || "");
    else if (tag === "rect") subpaths = [shapePath("rect", a("x"), a("y"), a("width"), a("height"), { radius: Math.max(a("rx"), a("ry")) })];
    else if (tag === "circle") subpaths = [shapePath("ellipse", a("cx") - a("r"), a("cy") - a("r"), a("r") * 2, a("r") * 2)];
    else if (tag === "ellipse") subpaths = [shapePath("ellipse", a("cx") - a("rx"), a("cy") - a("ry"), a("rx") * 2, a("ry") * 2)];
    else if (tag === "line") subpaths = [{ nodes: [node(a("x1"), a("y1")), node(a("x2"), a("y2"))], closed: false }];
    else if (tag === "polyline" || tag === "polygon") {
      const v = (e.getAttribute("points") || "").split(/[\s,]+/).filter(Boolean).map(Number);
      const nodes = [];
      for (let i = 0; i + 1 < v.length; i += 2) nodes.push(node(v[i], v[i + 1]));
      subpaths = [{ nodes, closed: tag === "polygon" }];
    }
    if (subpaths && subpaths.length) {
      const fill = color(style.fill ?? "#000", gradients), stroke = color(style.stroke, gradients);
      const k = Math.sqrt(Math.abs(mm[0] * mm[3] - mm[1] * mm[2]));
      const p = newPath({ name: e.id || tag, subpaths, fill, stroke, width: stroke ? parseFloat(style["stroke-width"] || "1") : 0, fillRule: style["fill-rule"] === "evenodd" ? "evenodd" : "nonzero", cap: style["stroke-linecap"] || "butt", join: style["stroke-linejoin"] || "miter", opacity: (style.opacityMul ?? 1) * parseFloat(style["fill-opacity"] || "1"), dash: style["stroke-dasharray"] && style["stroke-dasharray"] !== "none" ? style["stroke-dasharray"].split(/[\s,]+/).map(Number).slice(0, 2) : null });
      const t = transformVector({ paths: [p] }, mm).paths[0];
      t.width = (p.width || 0) * k;
      paths.push(t);
    }
    for (const c of e.children || []) walk(c, mm, style, depth + 1);
  };
  walk(docEl, root, { fill: "#000" }, 0);
  if (!paths.length) throw new Error("The SVG has no shapes that can be edited.");
  return { width: W, height: H, vector: { paths } };
}

// --- tools ----------------------------------------------------------------------------------------------
// Selected nodes as "path:subpath:node" keys (shared by the tools).
export const selection = new Set();

function activeVector(ws) {
  const l = ws.doc && ws.doc.active;
  return l && l.type === "vector" ? l : null;
}

function screenTol(ws) {
  return 7 / ws.view.zoom;
}

function styleOptions(ws, apply) {
  const s = settings;
  return [
    el("label", { style: { display: "flex", alignItems: "center", gap: "5px" } }, toggle(s.fill, (v) => { s.fill = v; apply && apply(); }), "Fill"),
    colorButton(ws.colors.fg, (c) => { ws.setColors(c, null); apply && apply(); }),
    el("label", { style: { display: "flex", alignItems: "center", gap: "5px" } }, toggle(s.stroke, (v) => { s.stroke = v; apply && apply(); }), "Stroke"),
    colorButton(ws.colors.bg, (c) => { ws.setColors(null, c); apply && apply(); }),
    el("div", { style: { width: "96px" } }, spin({ value: s.width, min: 0, max: 500, step: 0.5, unit: " px", onChange: (v) => (s.width = v), onCommit: () => apply && apply() }).node),
    segmented([{ value: "butt", label: "Butt" }, { value: "round", label: "Round" }, { value: "square", label: "Square" }], s.cap, (v) => { s.cap = v; apply && apply(); }),
  ];
}

function drawEditOverlay(g, ws, v, layer, opts = {}) {
  if (!layer) return;
  g.save();
  g.lineWidth = 1;
  for (let pi = 0; pi < layer.vector.paths.length; pi++) {
    const path = layer.vector.paths[pi];
    g.strokeStyle = "#3d8bfd";
    g.beginPath();
    for (const sp of path.subpaths) {
      if (!sp.nodes.length) continue;
      const f = v.toScreen(sp.nodes[0].x, sp.nodes[0].y);
      g.moveTo(f.x, f.y);
      for (const [i, j] of segments(sp)) {
        const a = sp.nodes[i], b = sp.nodes[j], c1 = v.toScreen(a.ox, a.oy), c2 = v.toScreen(b.ix, b.iy), e = v.toScreen(b.x, b.y);
        g.bezierCurveTo(c1.x, c1.y, c2.x, c2.y, e.x, e.y);
      }
      if (sp.closed) g.closePath();
    }
    g.stroke();
    path.subpaths.forEach((sp, si) => sp.nodes.forEach((n, ni) => {
      const key = pi + ":" + si + ":" + ni, sel = selection.has(key);
      const near = [...selection].some((k) => { const [a, b, c] = k.split(":").map(Number); return a === pi && b === si && Math.abs(c - ni) <= 1; });
      const s = v.toScreen(n.x, n.y);
      if ((sel || near || opts.allHandles) && (n.ix !== n.x || n.iy !== n.y || n.ox !== n.x || n.oy !== n.y)) {
        for (const [hx, hy] of [[n.ix, n.iy], [n.ox, n.oy]]) {
          if (hx === n.x && hy === n.y) continue;
          const h = v.toScreen(hx, hy);
          g.strokeStyle = "#3d8bfd"; g.beginPath(); g.moveTo(s.x, s.y); g.lineTo(h.x, h.y); g.stroke();
          g.fillStyle = "#fff"; g.beginPath(); g.arc(h.x, h.y, 3.5, 0, Math.PI * 2); g.fill(); g.stroke();
        }
      }
      g.fillStyle = sel ? "#3d8bfd" : "#fff";
      g.strokeStyle = "#3d8bfd";
      g.fillRect(s.x - 3.5, s.y - 3.5, 7, 7);
      g.strokeRect(s.x - 3.5, s.y - 3.5, 7, 7);
    }));
  }
  g.restore();
}

function commitEdit(ws, label) {
  ws.doc.history(label);
}

// Pen (P): click for corners, drag for smooth points, click the first point to close.
export const penTool = {
  id: "pen", name: "Pen", icon: "pen", key: "P", group: "pen", cursor: "crosshair",
  options: (ws) => [...styleOptions(ws), el("label", { style: { display: "flex", alignItems: "center", gap: "5px" } }, toggle(settings.newLayer, (v) => (settings.newLayer = v)), "New layer per path"), el("span.muted", "Click: corner · Drag: curve · Click first point: close · Enter: finish · On a path: add or delete points")],
  // {layerId, pi}
  drawing: null,
  down(e, p, ws) {
    const doc = ws.doc;
    const tol = screenTol(ws);
    let layer = activeVector(ws);
    if (this.drawing) {
      layer = doc.layer(this.drawing.layerId);
      const v = clone(layer.vector);
      const sp = v.paths[this.drawing.pi].subpaths[0];
      const f = sp.nodes[0];
      if (sp.nodes.length > 1 && Math.hypot(f.x - p.x, f.y - p.y) < tol) {
        sp.closed = true;
        updateVector(doc, layer.id, v);
        this.drag = { close: true };
        return;
      }
      sp.nodes.push(node(p.x, p.y));
      updateVector(doc, layer.id, v);
      this.drag = { layerId: layer.id, pi: this.drawing.pi, ni: sp.nodes.length - 1 };
      return;
    }
    // Not drawing: add or delete points on the active vector layer's paths.
    if (layer) {
      const h = hitVector(layer.vector, p.x, p.y, tol);
      if (h && h.kind === "anchor") {
        const v = clone(layer.vector), sp = v.paths[h.pi].subpaths[h.si];
        sp.nodes.splice(h.ni, 1);
        if (sp.nodes.length < 2) v.paths[h.pi].subpaths.splice(h.si, 1);
        if (!v.paths[h.pi].subpaths.length) v.paths.splice(h.pi, 1);
        selection.clear();
        updateVector(doc, layer.id, v);
        commitEdit(ws, "Delete Anchor Point");
        return;
      }
      if (h && h.kind === "segment") {
        const v = clone(layer.vector);
        splitSegment(v.paths[h.pi].subpaths[h.si], h.ni, h.nj, h.t);
        updateVector(doc, layer.id, v);
        commitEdit(ws, "Add Anchor Point");
        return;
      }
    }
    // Start a new path.
    const path = newPath({ name: "Path", subpaths: [{ nodes: [node(p.x, p.y)], closed: false }], fill: settings.fill ? ws.colors.fg : null, stroke: settings.stroke ? ws.colors.bg : null, width: settings.stroke ? settings.width : 0, cap: settings.cap, join: settings.join });
    if (!layer || settings.newLayer) {
      const r = renderVector({ paths: [path] });
      layer = newLayer({ name: "Vector", type: "vector", vector: { paths: [path] }, canvas: r.canvas, x: r.x, y: r.y });
      doc.add(layer);
      this.drawing = { layerId: layer.id, pi: 0 };
    } else {
      const v = clone(layer.vector);
      v.paths.push(path);
      updateVector(doc, layer.id, v);
      this.drawing = { layerId: layer.id, pi: v.paths.length - 1 };
    }
    this.drag = { layerId: this.drawing.layerId, pi: this.drawing.pi, ni: 0 };
  },
  move(e, p, ws) {
    this.hoverP = p;
    const d = this.drag;
    if (!d || d.close || d.layerId == null) return;
    const layer = ws.doc.layer(d.layerId);
    if (!layer) return;
    const v = clone(layer.vector);
    const n = v.paths[d.pi].subpaths[0].nodes[d.ni];
    // Drag out symmetric handles (Alt: only the outgoing one).
    n.ox = p.x; n.oy = p.y;
    if (!e.altKey) { n.ix = 2 * n.x - p.x; n.iy = 2 * n.y - p.y; }
    n.smooth = !e.altKey;
    updateVector(ws.doc, layer.id, v);
  },
  hover(p) { this.hoverP = p; },
  up(e, p, ws) {
    const d = this.drag;
    this.drag = null;
    if (d && d.close) this.finish(ws, true);
  },
  finish(ws, keep = true) {
    const dr = this.drawing;
    this.drawing = null;
    if (!dr || !ws.doc) return;
    const layer = ws.doc.layer(dr.layerId);
    if (!layer) return;
    const path = layer.vector.paths[dr.pi];
    if (!keep || !path || path.subpaths[0].nodes.length < 2) {
      const v = clone(layer.vector);
      v.paths.splice(dr.pi, 1);
      if (!v.paths.length) { ws.doc.remove(layer.id); ws.doc.changed("all"); return; }
      updateVector(ws.doc, layer.id, v);
      return;
    }
    commitEdit(ws, "Pen");
  },
  onKey(e, ws) {
    if (!this.drawing) return false;
    if (e.key === "Enter") { this.finish(ws, true); return true; }
    if (e.key === "Escape") { this.finish(ws, true); return true; }
    if (e.key === "Backspace" || e.key === "Delete") {
      const layer = ws.doc.layer(this.drawing.layerId);
      const v = clone(layer.vector);
      const sp = v.paths[this.drawing.pi].subpaths[0];
      if (sp.nodes.length > 1) { sp.nodes.pop(); updateVector(ws.doc, layer.id, v); } else this.finish(ws, false);
      return true;
    }
    return false;
  },
  deactivate(ws) { this.finish(ws, true); },
  overlay(g, ws, v) {
    const layer = this.drawing ? ws.doc.layer(this.drawing.layerId) : activeVector(ws);
    drawEditOverlay(g, ws, v, layer);
    if (this.drawing && this.hoverP && !this.drag) {
      const sp = layer && layer.vector.paths[this.drawing.pi] && layer.vector.paths[this.drawing.pi].subpaths[0];
      if (!sp) return;
      const l = sp.nodes[sp.nodes.length - 1];
      const a = v.toScreen(l.x, l.y), c = v.toScreen(l.ox, l.oy), b = v.toScreen(this.hoverP.x, this.hoverP.y);
      g.save(); g.strokeStyle = "rgba(61,139,253,0.8)"; g.setLineDash([4, 3]); g.beginPath(); g.moveTo(a.x, a.y); g.bezierCurveTo(c.x, c.y, b.x, b.y, b.x, b.y); g.stroke(); g.restore();
      const f = v.toScreen(sp.nodes[0].x, sp.nodes[0].y);
      if (sp.nodes.length > 1 && Math.hypot(f.x - b.x, f.y - b.y) < 8) { g.save(); g.strokeStyle = "#3d8bfd"; g.beginPath(); g.arc(f.x, f.y, 7, 0, Math.PI * 2); g.stroke(); g.restore(); }
    }
  },
};

// Direct Selection (A): pick and drag anchors, handles and whole paths.
export const directTool = {
  id: "direct", name: "Direct Selection", icon: "pointer", key: "A", group: "pen", cursor: "default",
  options: (ws) => [el("span.muted", "Click a point · Shift adds · drag handles (Alt breaks the curve) · Delete removes points · double-click toggles smooth/corner"), el("span.sep"), el("button.btn.small", { type: "button", on: { click: () => { const l = activeVector(ws); if (!l) return; selection.clear(); l.vector.paths.forEach((p, pi) => p.subpaths.forEach((sp, si) => sp.nodes.forEach((_, ni) => selection.add(pi + ":" + si + ":" + ni)))); ws.redraw(); } } }, "Select All Points")],
  down(e, p, ws) {
    const doc = ws.doc;
    const tol = screenTol(ws);
    let layer = activeVector(ws);
    let h = layer && hitVector(layer.vector, p.x, p.y, tol, selection);
    if (!h) {
      // Other vector layers, top first.
      for (let i = doc.layers.length - 1; i >= 0; i--) {
        const l = doc.layers[i];
        if (l.type !== "vector" || !l.visible || l === layer) continue;
        const hh = hitVector(l.vector, p.x, p.y, tol);
        if (hh) { doc.activeId = l.id; doc.changed("layers"); layer = l; h = hh; selection.clear(); break; }
      }
    }
    if (!h) { if (!e.shiftKey) selection.clear(); this.drag = { box: { a: p, b: p } }; return; }
    const keyOf = (pi, si, ni) => pi + ":" + si + ":" + ni;
    if (h.kind === "anchor") {
      const k = keyOf(h.pi, h.si, h.ni);
      if (e.shiftKey) { selection.has(k) ? selection.delete(k) : selection.add(k); }
      else if (!selection.has(k)) { selection.clear(); selection.add(k); }
    } else if (h.kind === "segment" || h.kind === "fill") {
      if (!e.shiftKey) selection.clear();
      layer.vector.paths[h.pi].subpaths.forEach((sp, si) => sp.nodes.forEach((_, ni) => selection.add(keyOf(h.pi, si, ni))));
    }
    this.drag = { layerId: layer.id, hit: h, p0: p, orig: clone(layer.vector), moved: false };
  },
  move(e, p, ws) {
    const d = this.drag;
    if (!d) return;
    if (d.box) { d.box.b = p; return; }
    const layer = ws.doc.layer(d.layerId);
    if (!layer) return;
    const dx = p.x - d.p0.x, dy = p.y - d.p0.y;
    if (!d.moved && Math.hypot(dx, dy) * ws.view.zoom < 2) return;
    d.moved = true;
    const v = clone(d.orig);
    if (d.hit.kind === "handle") {
      const n = v.paths[d.hit.pi].subpaths[d.hit.si].nodes[d.hit.ni];
      const side = d.hit.side;
      if (side === "in") { n.ix = p.x; n.iy = p.y; } else { n.ox = p.x; n.oy = p.y; }
      if (n.smooth && !e.altKey) {
        // Keep the other handle opposite (and its own length).
        const [hx, hy] = side === "in" ? [n.ix, n.iy] : [n.ox, n.oy];
        const [qx, qy] = side === "in" ? [n.ox, n.oy] : [n.ix, n.iy];
        const L = Math.hypot(qx - n.x, qy - n.y), a = Math.atan2(n.y - hy, n.x - hx);
        if (side === "in") { n.ox = n.x + Math.cos(a) * L; n.oy = n.y + Math.sin(a) * L; } else { n.ix = n.x + Math.cos(a) * L; n.iy = n.y + Math.sin(a) * L; }
      } else if (e.altKey) n.smooth = false;
    } else {
      for (const k of selection) {
        const [pi, si, ni] = k.split(":").map(Number);
        const n = v.paths[pi] && v.paths[pi].subpaths[si] && v.paths[pi].subpaths[si].nodes[ni];
        if (!n) continue;
        for (const [kx, ky] of [["x", "y"], ["ix", "iy"], ["ox", "oy"]]) { n[kx] += dx; n[ky] += dy; }
      }
    }
    updateVector(ws.doc, layer.id, v);
  },
  up(e, p, ws) {
    const d = this.drag;
    this.drag = null;
    if (!d) return;
    if (d.box) {
      const l = activeVector(ws);
      if (!l) return;
      const x0 = Math.min(d.box.a.x, d.box.b.x), x1 = Math.max(d.box.a.x, d.box.b.x), y0 = Math.min(d.box.a.y, d.box.b.y), y1 = Math.max(d.box.a.y, d.box.b.y);
      l.vector.paths.forEach((pa, pi) => pa.subpaths.forEach((sp, si) => sp.nodes.forEach((n, ni) => { if (n.x >= x0 && n.x <= x1 && n.y >= y0 && n.y <= y1) selection.add(pi + ":" + si + ":" + ni); })));
      return;
    }
    if (d.moved) commitEdit(ws, d.hit.kind === "handle" ? "Move Handle" : "Move Points");
  },
  onKey(e, ws) {
    const l = activeVector(ws);
    if (!l || !selection.size) return false;
    if (e.key === "Delete" || e.key === "Backspace") { deleteSelected(ws); return true; }
    if (e.key.startsWith("Arrow")) {
      const s = e.shiftKey ? 10 : 1, dx = e.key === "ArrowLeft" ? -s : e.key === "ArrowRight" ? s : 0, dy = e.key === "ArrowUp" ? -s : e.key === "ArrowDown" ? s : 0;
      const v = clone(l.vector);
      for (const k of selection) { const [pi, si, ni] = k.split(":").map(Number); const n = v.paths[pi].subpaths[si].nodes[ni]; for (const [kx, ky] of [["x", "y"], ["ix", "iy"], ["ox", "oy"]]) { n[kx] += dx; n[ky] += dy; } }
      updateVector(ws.doc, l.id, v);
      commitEdit(ws, "Nudge Points");
      return true;
    }
    if (e.key === "Escape") { selection.clear(); ws.redraw(); return true; }
    return false;
  },
  dbl(p, ws) { convertAt(p, ws); },
  overlay(g, ws, v) {
    drawEditOverlay(g, ws, v, activeVector(ws));
    const d = this.drag;
    if (d && d.box) {
      const a = v.toScreen(d.box.a.x, d.box.a.y), b = v.toScreen(d.box.b.x, d.box.b.y);
      g.save(); g.strokeStyle = "#3d8bfd"; g.setLineDash([4, 3]); g.strokeRect(Math.min(a.x, b.x) + 0.5, Math.min(a.y, b.y) + 0.5, Math.abs(b.x - a.x), Math.abs(b.y - a.y)); g.restore();
    }
  },
};

function convertAt(p, ws) {
  const l = activeVector(ws);
  if (!l) return false;
  const h = hitVector(l.vector, p.x, p.y, screenTol(ws));
  if (!h || h.kind !== "anchor") return false;
  const v = clone(l.vector);
  const sp = v.paths[h.pi].subpaths[h.si], n = sp.nodes[h.ni];
  const curved = n.ix !== n.x || n.iy !== n.y || n.ox !== n.x || n.oy !== n.y;
  if (curved) { n.ix = n.ox = n.x; n.iy = n.oy = n.y; n.smooth = false; }
  else {
    // Smooth: handles along the line between the neighbours.
    const N = sp.nodes.length, prev = sp.nodes[(h.ni - 1 + N) % N], next = sp.nodes[(h.ni + 1) % N];
    const dx = (next.x - prev.x) / 6, dy = (next.y - prev.y) / 6;
    n.ix = n.x - dx; n.iy = n.y - dy; n.ox = n.x + dx; n.oy = n.y + dy; n.smooth = true;
  }
  updateVector(ws.doc, l.id, v);
  commitEdit(ws, "Convert Anchor Point");
  return true;
}

// Convert Anchor (Shift+C): click toggles a point between corner and smooth.
export const convertTool = {
  id: "convert", name: "Convert Anchor Point", icon: "pen", key: "Shift+C", group: "pen", cursor: "crosshair",
  options: () => [el("span.muted", "Click a point to switch between a sharp corner and a smooth curve.")],
  down(e, p, ws) { convertAt(p, ws); },
  overlay(g, ws, v) { drawEditOverlay(g, ws, v, activeVector(ws), { allHandles: true }); },
};

export function deleteSelected(ws) {
  const l = activeVector(ws);
  if (!l || !selection.size) return;
  const v = clone(l.vector);
  const keys = [...selection].map((k) => k.split(":").map(Number)).sort((a, b) => b[0] - a[0] || b[1] - a[1] || b[2] - a[2]);
  for (const [pi, si, ni] of keys) {
    const sp = v.paths[pi] && v.paths[pi].subpaths[si];
    if (sp) sp.nodes.splice(ni, 1);
  }
  for (const p of v.paths) p.subpaths = p.subpaths.filter((s) => s.nodes.length > 1);
  v.paths = v.paths.filter((p) => p.subpaths.length);
  selection.clear();
  if (!v.paths.length) { ws.doc.remove(l.id); ws.doc.history("Delete Path"); return; }
  updateVector(ws.doc, l.id, v);
  ws.doc.history("Delete Points");
}

// Paths whose points are selected (or every path when none are).
export function selectedPaths(layer) {
  const set = new Set([...selection].map((k) => +k.split(":")[0]));
  return set.size ? [...set].filter((i) => layer.vector.paths[i]) : layer.vector.paths.map((_, i) => i);
}

export { clamp, toast };
