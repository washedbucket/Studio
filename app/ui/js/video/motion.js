// Motion graphics for the video editor: keyframe
// interpolation with easing and Bezier handles, a Graph Editor, shape
// layers with trim paths, per-character text animators, wiggle, and
// one-click animation presets.

import { el, clear, showMenu, contextMenu, clamp, toast } from "../ui.js";

// --- easing -----------------------------------------------------------------------------------
// Interpolation types a keyframe can use for the segment that follows it.
export const EASES = {
  linear: "Linear",
  ease: "Easy Ease",
  in: "Easy Ease In",
  out: "Easy Ease Out",
  hold: "Hold",
  bezier: "Bezier (custom)",
  back: "Overshoot",
  bounce: "Bounce",
  elastic: "Elastic",
};

// Cubic-bezier timing (like CSS): x1, y1, x2, y2 with x in 0..1.
function cubic(x1, y1, x2, y2, u) {
  const bx = (t) => 3 * (1 - t) * (1 - t) * t * x1 + 3 * (1 - t) * t * t * x2 + t * t * t;
  const by = (t) => 3 * (1 - t) * (1 - t) * t * y1 + 3 * (1 - t) * t * t * y2 + t * t * t;
  let lo = 0, hi = 1, t = u;
  for (let i = 0; i < 24; i++) {
    const x = bx(t);
    if (Math.abs(x - u) < 1e-5) break;
    if (x < u) lo = t; else hi = t;
    t = (lo + hi) / 2;
  }
  return by(t);
}

export const BEZ_DEFAULT = [0.33, 0, 0.67, 1];

export function ease(type, u, bez) {
  u = clamp(u, 0, 1);
  switch (type) {
    case "linear": return u;
    case "hold": return u < 1 ? 0 : 1;
    case "in": return cubic(0.33, 0, 1, 1, u);
    case "out": return cubic(0, 0, 0.67, 1, u);
    case "bezier": { const b = bez || BEZ_DEFAULT; return cubic(b[0], b[1], b[2], b[3], u); }
    case "back": { const s = 1.70158 * 1.3; const v = u - 1; return v * v * ((s + 1) * v + s) + 1; }
    case "bounce": {
      const n = 7.5625, d = 2.75;
      if (u < 1 / d) return n * u * u;
      if (u < 2 / d) { u -= 1.5 / d; return n * u * u + 0.75; }
      if (u < 2.5 / d) { u -= 2.25 / d; return n * u * u + 0.9375; }
      u -= 2.625 / d; return n * u * u + 0.984375;
    }
    case "elastic": return u === 0 || u === 1 ? u : Math.pow(2, -10 * u) * Math.sin((u * 10 - 0.75) * ((2 * Math.PI) / 3)) + 1;
    // Easy Ease
    default: return cubic(0.33, 0, 0.67, 1, u);
  }
}

// Value of keyframes [[t, v, ease?, bez?], …] at clip-relative time lt.
export function interpolate(keys, lt) {
  if (lt <= keys[0][0]) return keys[0][1];
  const last = keys[keys.length - 1];
  if (lt >= last[0]) return last[1];
  for (let i = 0; i < keys.length - 1; i++) {
    const a = keys[i], b = keys[i + 1];
    if (lt >= a[0] && lt <= b[0]) {
      const u = (lt - a[0]) / Math.max(1e-6, b[0] - a[0]);
      return a[1] + (b[1] - a[1]) * ease(a[2] || "ease", u, a[3]);
    }
  }
  return last[1];
}

// --- wiggle ----------------------------------------------------------------------------------
function hash(n) {
  const s = Math.sin(n * 127.1 + 311.7) * 43758.5453;
  return s - Math.floor(s);
}

// Smooth 1D noise in -1..1 (like AE's wiggle).
export function noise(x, seed = 0) {
  const i = Math.floor(x), f = x - i, u = f * f * (3 - 2 * f);
  const a = hash(i + seed * 101.3) * 2 - 1, b = hash(i + 1 + seed * 101.3) * 2 - 1;
  return a + (b - a) * u;
}

export function wiggle(params, t) {
  const f = Math.max(0.01, params.freq || 2), s = params.seed || 1;
  return {
    x: noise(t * f, s) * (params.amount || 0),
    y: noise(t * f, s + 7) * (params.amount || 0),
    rotation: noise(t * f, s + 13) * (params.rotation || 0),
    scale: noise(t * f, s + 19) * (params.scale || 0),
  };
}

// --- shape layers ---------------------------------------------------------------------------
export const SHAPES = { rect: "Rectangle", ellipse: "Ellipse", polygon: "Polygon", star: "Star", line: "Line" };

export function newShape(kind) {
  return { kind, width: 600, height: kind === "line" ? 0 : 400, radius: kind === "rect" ? 24 : 0, points: kind === "star" ? 5 : 6, inner: 45, fill: kind === "line" ? null : "#4f8bff", stroke: kind === "line" ? "#ffffff" : null, strokeWidth: kind === "line" ? 12 : 8, trimStart: 0, trimEnd: 100, x: 50, y: 50 };
}

function shapePath(s, W, H) {
  const k = H / 1080;
  const cx = (s.x / 100) * W, cy = (s.y / 100) * H, w = s.width * k, h = s.height * k;
  const p = new Path2D();
  const pts = [];
  if (s.kind === "rect") {
    const r = Math.min(s.radius * k, w / 2, h / 2);
    p.roundRect(cx - w / 2, cy - h / 2, w, h, r);
    // Perimeter samples for trim paths.
    const x0 = cx - w / 2, y0 = cy - h / 2;
    pts.push([x0, y0], [x0 + w, y0], [x0 + w, y0 + h], [x0, y0 + h], [x0, y0]);
  } else if (s.kind === "ellipse") {
    p.ellipse(cx, cy, w / 2, h / 2, 0, 0, Math.PI * 2);
    for (let i = 0; i <= 96; i++) { const a = -Math.PI / 2 + (i / 96) * Math.PI * 2; pts.push([cx + (Math.cos(a) * w) / 2, cy + (Math.sin(a) * h) / 2]); }
  } else if (s.kind === "line") {
    pts.push([cx - w / 2, cy], [cx + w / 2, cy]);
    p.moveTo(...pts[0]); p.lineTo(...pts[1]);
  } else {
    const n = Math.max(3, Math.round(s.points)), star = s.kind === "star";
    const m = star ? n * 2 : n;
    for (let i = 0; i <= m; i++) {
      const a = -Math.PI / 2 + (i / m) * Math.PI * 2;
      const r = star && i % 2 ? (s.inner / 100) : 1;
      pts.push([cx + (Math.cos(a) * w * r) / 2, cy + (Math.sin(a) * h * r) / 2]);
    }
    pts.forEach((q, i) => (i ? p.lineTo(...q) : p.moveTo(...q)));
    p.closePath();
  }
  return { path: p, pts };
}

// Part of a polyline between fractions a..b of its length (trim paths).
function trimmed(pts, a, b) {
  const seg = [];
  let total = 0;
  for (let i = 1; i < pts.length; i++) { const l = Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]); seg.push(l); total += l; }
  const s0 = a * total, s1 = b * total;
  const p = new Path2D();
  let acc = 0, started = false;
  for (let i = 1; i < pts.length; i++) {
    const l = seg[i - 1], e0 = acc, e1 = acc + l;
    acc = e1;
    if (e1 < s0 || e0 > s1 || l === 0) continue;
    const at = (d) => { const u = (d - e0) / l; return [pts[i - 1][0] + (pts[i][0] - pts[i - 1][0]) * u, pts[i - 1][1] + (pts[i][1] - pts[i - 1][1]) * u]; };
    const from = at(Math.max(s0, e0)), to = at(Math.min(s1, e1));
    if (!started) { p.moveTo(...from); started = true; }
    p.lineTo(...to);
  }
  return p;
}

export function drawShape(g, s, W, H, trim) {
  const { path, pts } = shapePath(s, W, H);
  const k = H / 1080;
  const ts = clamp((trim ? trim.start : s.trimStart) / 100, 0, 1), te = clamp((trim ? trim.end : s.trimEnd) / 100, 0, 1);
  const full = ts <= 0 && te >= 1;
  if (s.fill && full) { g.fillStyle = s.fill; g.fill(path); }
  else if (s.fill && te > ts) {
    // A trimmed fill grows with the outline (like a reveal).
    g.save(); g.globalAlpha = te - ts; g.fillStyle = s.fill; g.fill(path); g.restore();
  }
  if (s.stroke && s.strokeWidth > 0 && te > ts) {
    g.lineWidth = s.strokeWidth * k;
    g.lineJoin = "round"; g.lineCap = "round";
    g.strokeStyle = s.stroke;
    g.stroke(full ? path : trimmed(pts, ts, te));
  }
}

// --- text animators ------------------------------------------------------------------------
export const TEXT_ANIMS = {
  none: "None",
  typewriter: "Typewriter",
  fade: "Fade In by Character",
  rise: "Rise Up by Word",
  pop: "Pop by Character",
  tracking: "Tracking In",
  blur: "Blur In",
  slide: "Slide In by Line",
};

// Draw a title with its animator at clip-relative time lt (clip length dur).
export function drawTitle(g, title, W, H, lt, dur) {
  const size = (title.size / 1080) * H;
  const font = `${title.italic ? "italic " : ""}${title.bold ? 700 : 500} ${size}px ${title.font}`;
  g.font = font;
  g.textBaseline = "middle";
  const lines = String(title.text).split("\n");
  const lh = size * 1.2;
  const align = title.align || "center";
  const x = (title.x / 100) * W, y0 = (title.y / 100) * H - ((lines.length - 1) * lh) / 2;
  const a = title.anim || {};
  const inD = Math.max(0.05, a.dur || 1), outD = Math.max(0.05, a.outDur || a.dur || 1);
  const pin = a.in && a.in !== "none" ? clamp(lt / inD, 0, 1) : 1;
  const pout = a.out && a.out !== "none" ? clamp((dur - lt) / outD, 0, 1) : 1;
  const tracking = (a.in === "tracking" ? (1 - ease("out", pin)) * size * 0.6 : 0) + (a.out === "tracking" ? (1 - ease("in", pout)) * size * 0.6 : 0);
  // Units for staggering: characters, words or lines.
  const widthOf = (s) => g.measureText(s).width + tracking * Math.max(0, [...s].length - 1);
  const wmax = Math.max(...lines.map(widthOf));
  if (title.background) {
    const pad = size * 0.35;
    const bx = align === "left" ? x : align === "right" ? x - wmax : x - wmax / 2;
    g.save();
    g.globalAlpha = Math.min(pin, pout);
    g.fillStyle = title.background;
    g.fillRect(bx - pad, y0 - lh / 2 - pad / 2, wmax + pad * 2, lh * lines.length + pad);
    g.restore();
  }
  const total = [...lines.join("")].length || 1;
  const words = lines.join(" ").split(/\s+/).filter(Boolean).length || 1;
  let ci = 0, wi = 0;
  lines.forEach((line, li) => {
    const lw = widthOf(line);
    let cx = align === "left" ? x : align === "right" ? x - lw : x - lw / 2;
    const cy = y0 + li * lh;
    const chars = [...line];
    let inWord = false;
    for (let k = 0; k < chars.length; k++) {
      const ch = chars[k];
      const isSpace = /\s/.test(ch);
      if (!isSpace && !inWord) { inWord = true; } else if (isSpace && inWord) { inWord = false; wi++; }
      const cw = g.measureText(ch).width;
      // Per-unit progress for the in and out animators.
      const unit = (type) => (type === "rise" ? wi / words : type === "slide" ? li / lines.length : ci / total);
      const stagger = (type, p) => { const spread = 0.6; const u0 = unit(type) * spread; return clamp((p - u0) / (1 - spread), 0, 1); };
      let alpha = 1, dx = 0, dy = 0, sc = 1, blur = 0;
      for (const [type, p, dir] of [[a.in, pin, 1], [a.out, pout, -1]]) {
        if (!type || type === "none") continue;
        const q = type === "typewriter" ? (unit("char") < p ? 1 : 0) : stagger(type, p);
        const e = ease(type === "pop" ? "back" : "out", q);
        if (type === "typewriter") alpha *= q;
        else if (type === "fade") alpha *= e;
        else if (type === "rise") { alpha *= Math.min(1, q * 2); dy += (1 - e) * size * 0.6 * dir; }
        else if (type === "pop") { alpha *= Math.min(1, q * 3); sc *= Math.max(0, e); }
        else if (type === "tracking") alpha *= Math.min(1, p * 2);
        else if (type === "blur") { alpha *= e; blur += (1 - e) * size * 0.25; }
        else if (type === "slide") { alpha *= e; dx += (1 - e) * -W * 0.15 * dir; }
      }
      if (alpha > 0.002 && !isSpace) {
        g.save();
        g.globalAlpha = alpha;
        if (blur > 0.3) g.filter = `blur(${blur.toFixed(1)}px)`;
        g.translate(cx + cw / 2 + dx, cy + dy);
        if (sc !== 1) g.scale(sc, sc);
        g.textAlign = "center";
        if (title.shadow) { g.shadowColor = "rgba(0,0,0,0.6)"; g.shadowBlur = size * 0.15; g.shadowOffsetY = size * 0.05; }
        if (title.stroke) { g.lineWidth = Math.max(1, size * 0.06); g.strokeStyle = title.stroke; g.strokeText(ch, 0, 0); }
        g.fillStyle = title.color;
        g.fillText(ch, 0, 0);
        g.restore();
      }
      cx += cw + tracking;
      if (!isSpace) ci++;
    }
    wi++;
  });
}

export function titleAnimated(title) {
  const a = title && title.anim;
  return !!(a && ((a.in && a.in !== "none") || (a.out && a.out !== "none")));
}

// --- presets ---------------------------------------------------------------------------------
// One-click animations, written as ordinary keyframes on the clip so they
// can be edited in Effect Controls and the Graph Editor afterwards.
export const PRESETS = {
  fadeIn: { label: "Fade In", apply: (k, c) => { k("opacity", [[0, 0, "ease"], [0.6, c.transform.opacity]]); } },
  fadeOut: { label: "Fade Out", apply: (k, c) => { k("opacity", [[c.dur - 0.6, c.transform.opacity, "ease"], [c.dur, 0]]); } },
  zoomIn: { label: "Zoom In (Ken Burns)", apply: (k, c) => { k("scale", [[0, c.transform.scale, "linear"], [c.dur, c.transform.scale * 1.18]]); } },
  zoomOut: { label: "Zoom Out (Ken Burns)", apply: (k, c) => { k("scale", [[0, c.transform.scale * 1.18, "linear"], [c.dur, c.transform.scale]]); } },
  slideLeft: { label: "Slide In from Left", apply: (k, c, s) => { k("x", [[0, c.transform.x - s.width, "out"], [0.7, c.transform.x]]); } },
  slideRight: { label: "Slide In from Right", apply: (k, c, s) => { k("x", [[0, c.transform.x + s.width, "out"], [0.7, c.transform.x]]); } },
  slideTop: { label: "Slide In from Top", apply: (k, c, s) => { k("y", [[0, c.transform.y - s.height, "out"], [0.7, c.transform.y]]); } },
  slideBottom: { label: "Slide In from Bottom", apply: (k, c, s) => { k("y", [[0, c.transform.y + s.height, "out"], [0.7, c.transform.y]]); } },
  slideOutLeft: { label: "Slide Out to Left", apply: (k, c, s) => { k("x", [[c.dur - 0.7, c.transform.x, "in"], [c.dur, c.transform.x - s.width]]); } },
  popIn: { label: "Pop In", apply: (k, c) => { k("scale", [[0, 0, "back"], [0.5, c.transform.scale]]); k("opacity", [[0, 0, "linear"], [0.15, c.transform.opacity]]); } },
  spinIn: { label: "Spin In", apply: (k, c) => { k("rotation", [[0, c.transform.rotation - 180, "out"], [0.8, c.transform.rotation]]); k("scale", [[0, 0, "out"], [0.8, c.transform.scale]]); } },
  dropIn: { label: "Drop In (Bounce)", apply: (k, c, s) => { k("y", [[0, c.transform.y - s.height * 0.8, "bounce"], [1.1, c.transform.y]]); } },
  elasticIn: { label: "Elastic Scale In", apply: (k, c) => { k("scale", [[0, 0, "elastic"], [1.2, c.transform.scale]]); } },
  drawOn: { label: "Draw On (shapes: trim path)", apply: (k, c) => { k("trimEnd", [[0, 0, "ease"], [1.2, 100]]); } },
};

// Apply a preset: keyframes are merged into the clip's existing ones.
export function applyPreset(seq, c, id) {
  const p = PRESETS[id];
  if (!p) return false;
  c.keys = c.keys || {};
  const k = (prop, list) => {
    const cur = (c.keys[prop] || []).filter((q) => !list.some((n) => Math.abs(n[0] - q[0]) < 1 / seq.fps));
    c.keys[prop] = [...cur, ...list.map((n) => [clamp(n[0], 0, c.dur), n[1], n[2] || "ease"])].sort((a, b) => a[0] - b[0]);
  };
  p.apply(k, c, seq.settings);
  return true;
}

// --- Graph Editor --------------------------------------------------------------------------------
export const PROP_LABELS = { x: "Position X", y: "Position Y", scale: "Scale", rotation: "Rotation", opacity: "Opacity", anchorX: "Anchor X", anchorY: "Anchor Y", trimStart: "Trim Start", trimEnd: "Trim End", volume: "Level", pan: "Pan" };
const PROP_COLORS = { x: "#ff5a6e", y: "#7dd651", scale: "#4f8bff", rotation: "#ffb340", opacity: "#c78bff", anchorX: "#ff8ac2", anchorY: "#5ee0d0", trimStart: "#ffd60a", trimEnd: "#ffd60a", volume: "#ffd60a", pan: "#64d2ff" };

// Graph Editor for the selected clip: value curves of the
// animated properties, draggable keyframes and Bezier handles, easing menu,
// F9 Easy Ease.
export function graphPanel(app) {
  const canvas = el("canvas.graph-canvas");
  const select = el("select.field", { style: { minWidth: "140px" }, on: { change: () => { prop = select.value; selKeys.clear(); draw(); } } });
  const info = el("span.muted.small", { style: { marginLeft: "auto" } });
  const easeBtn = (label, type, tip) => el("button.btn.small", { type: "button", dataset: { tip }, on: { click: () => setEase(type) } }, label);
  const bar = el("div.toolbar.graph-bar", select,
    easeBtn("Easy Ease", "ease", "F9"), easeBtn("Ease In", "in", "Shift+F9"), easeBtn("Ease Out", "out", "Ctrl+Shift+F9"), easeBtn("Linear", "linear", "Linear"), easeBtn("Hold", "hold", "Hold (no change until the next keyframe)"),
    el("button.btn.small", { type: "button", on: { click: (e) => showMenu(Object.entries(EASES).map(([t, l]) => ({ label: l, action: () => setEase(t) })), e.clientX, e.clientY) } }, "More…"),
    info);
  const node = el("div.graph", bar, el("div.graph-wrap", canvas));
  let prop = "all";
  // "prop:index"
  const selKeys = new Set();
  // {x0, x1, v0, v1} for the drawn property
  let view = null;
  let dragging = null;

  const clip = () => app.selectedClips()[0];
  const props = (c) => Object.keys(c.keys || {}).filter((p) => c.keys[p] && c.keys[p].length);

  function setEase(type) {
    const c = clip();
    if (!c) return;
    const seq = app.seq();
    let n = 0;
    const targets = selKeys.size ? [...selKeys].map((s) => s.split(":")) : props(c).flatMap((p) => c.keys[p].map((k, i) => [p, i]).filter(([, i]) => Math.abs(c.start + c.keys[p][i][0] - app.time) < 1 / seq.fps));
    for (const [p, i] of targets) {
      const k = c.keys[p] && c.keys[p][+i];
      if (!k) continue;
      k[2] = type;
      if (type === "bezier" && !k[3]) k[3] = [...BEZ_DEFAULT];
      n++;
    }
    if (!n) return toast("Select keyframes in the Graph Editor, or put the playhead on a keyframe.", { icon: "info" });
    seq.history("Keyframe Interpolation");
    app.changed();
    draw();
  }

  function layout(c) {
    const W = canvas.clientWidth, H = canvas.clientHeight;
    const shown = prop === "all" ? props(c) : [prop];
    const ranges = {};
    for (const p of shown) {
      const ks = c.keys[p] || [];
      let lo = Math.min(...ks.map((k) => k[1])), hi = Math.max(...ks.map((k) => k[1]));
      // Include overshoot of eased curves.
      for (let i = 0; i <= 120; i++) { const v = interpolate(ks, (i / 120) * c.dur); lo = Math.min(lo, v); hi = Math.max(hi, v); }
      if (hi - lo < 1e-6) { lo -= 1; hi += 1; }
      const pad = (hi - lo) * 0.12;
      ranges[p] = [lo - pad, hi + pad];
    }
    const L = 46, R = 12, T = 12, B = 22;
    const tx = (t) => L + (t / Math.max(1e-6, c.dur)) * (W - L - R);
    const ty = (p, v) => { const [a, b] = ranges[p]; return T + (1 - (v - a) / (b - a)) * (H - T - B); };
    const fromX = (x) => clamp(((x - L) / (W - L - R)) * c.dur, 0, c.dur);
    const fromY = (p, y) => { const [a, b] = ranges[p]; return a + (1 - (y - T) / (H - T - B)) * (b - a); };
    return { W, H, L, R, T, B, tx, ty, fromX, fromY, shown, ranges };
  }

  function handles(c, p, i, Lo) {
    const ks = c.keys[p], a = ks[i], b = ks[i + 1];
    if (!b || a[2] !== "bezier") return null;
    const bz = a[3] || BEZ_DEFAULT;
    const h1 = [Lo.tx(a[0] + (b[0] - a[0]) * bz[0]), Lo.ty(p, a[1] + (b[1] - a[1]) * bz[1])];
    const h2 = [Lo.tx(a[0] + (b[0] - a[0]) * bz[2]), Lo.ty(p, a[1] + (b[1] - a[1]) * bz[3])];
    return { h1, h2, a: [Lo.tx(a[0]), Lo.ty(p, a[1])], b: [Lo.tx(b[0]), Lo.ty(p, b[1])] };
  }

  function draw() {
    const dpr = devicePixelRatio || 1;
    const W = canvas.clientWidth, H = canvas.clientHeight;
    if (!W || !H) return;
    if (canvas.width !== Math.round(W * dpr) || canvas.height !== Math.round(H * dpr)) { canvas.width = Math.round(W * dpr); canvas.height = Math.round(H * dpr); }
    const g = canvas.getContext("2d");
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, W, H);
    const c = clip();
    const seq = app.seq();
    const ps = c ? props(c) : [];
    // Property list.
    const want = ["all", ...ps];
    if ([...select.options].map((o) => o.value).join() !== want.join()) {
      clear(select);
      select.append(el("option", { value: "all" }, "All animated properties"), ...ps.map((p) => el("option", { value: p }, PROP_LABELS[p] || p)));
    }
    if (!want.includes(prop)) prop = "all";
    select.value = prop;
    if (!c || !ps.length) {
      g.fillStyle = "rgba(160,160,170,0.8)"; g.font = "12px -apple-system, Cascade Sans, sans-serif"; g.textAlign = "center";
      g.fillText(c ? "No animated properties. Turn on the stopwatch in Effect Controls, or apply an animation preset." : "Select a clip to see its animation curves.", W / 2, H / 2);
      info.textContent = "";
      view = null;
      return;
    }
    const Lo = layout(c);
    view = Lo;
    // Grid: seconds and value lines.
    g.strokeStyle = "rgba(255,255,255,0.06)"; g.lineWidth = 1;
    g.fillStyle = "rgba(170,170,180,0.8)"; g.font = "10px -apple-system, Cascade Sans, sans-serif";
    // Time labels at least ~70 px apart, in seconds from the clip start.
    const pxPerSec = (W - Lo.L - Lo.R) / Math.max(1e-6, c.dur);
    const step = [0.1, 0.25, 0.5, 1, 2, 5, 10, 30, 60].find((s) => s * pxPerSec >= 70) || 120;
    g.textAlign = "center";
    for (let t = 0; t <= c.dur + 1e-6; t += step) { const x = Lo.tx(t); g.beginPath(); g.moveTo(x, Lo.T); g.lineTo(x, H - Lo.B); g.stroke(); g.fillText((Math.round(t * 100) / 100) + "s", x, H - 7); }
    if (prop !== "all") {
      const [a, b] = Lo.ranges[prop];
      g.textAlign = "right";
      for (let i = 0; i <= 4; i++) { const v = a + ((b - a) * i) / 4, y = Lo.ty(prop, v); g.beginPath(); g.moveTo(Lo.L, y); g.lineTo(W - Lo.R, y); g.stroke(); g.fillText(Math.abs(v) >= 100 ? v.toFixed(0) : v.toFixed(1), Lo.L - 4, y + 3); }
    }
    // Curves.
    for (const p of Lo.shown) {
      const ks = c.keys[p];
      g.strokeStyle = PROP_COLORS[p] || "#ddd"; g.lineWidth = 1.75;
      g.beginPath();
      const n = Math.max(60, Math.round(W / 2));
      for (let i = 0; i <= n; i++) { const t = (i / n) * c.dur, x = Lo.tx(t), y = Lo.ty(p, interpolate(ks, t)); i ? g.lineTo(x, y) : g.moveTo(x, y); }
      g.stroke();
      ks.forEach((k, i) => {
        const hd = handles(c, p, i, Lo);
        if (hd && prop !== "all") {
          g.strokeStyle = "rgba(255,255,255,0.55)"; g.lineWidth = 1;
          g.beginPath(); g.moveTo(...hd.a); g.lineTo(...hd.h1); g.moveTo(...hd.b); g.lineTo(...hd.h2); g.stroke();
          g.fillStyle = "#fff";
          for (const h of [hd.h1, hd.h2]) { g.beginPath(); g.arc(h[0], h[1], 3.5, 0, Math.PI * 2); g.fill(); }
        }
        const x = Lo.tx(k[0]), y = Lo.ty(p, k[1]);
        const sel = selKeys.has(p + ":" + i);
        g.save(); g.translate(x, y);
        if (k[2] === "hold") { g.fillStyle = sel ? "#ffd60a" : "#e8e8ec"; g.fillRect(-4, -4, 8, 8); }
        else if (k[2] === "linear") { g.rotate(Math.PI / 4); g.fillStyle = sel ? "#ffd60a" : "#e8e8ec"; g.fillRect(-4, -4, 8, 8); }
        else { g.fillStyle = sel ? "#ffd60a" : "#e8e8ec"; g.beginPath(); g.arc(0, 0, 4.5, 0, Math.PI * 2); g.fill(); }
        g.restore();
      });
    }
    // Playhead.
    const lt = app.time - c.start;
    if (lt >= 0 && lt <= c.dur) { const x = Lo.tx(lt); g.strokeStyle = "#4f8bff"; g.lineWidth = 1.5; g.beginPath(); g.moveTo(x, 0); g.lineTo(x, H); g.stroke(); }
    const n = [...selKeys].length;
    info.textContent = n ? `${n} keyframe${n > 1 ? "s" : ""} selected` : prop === "all" ? "Choose a property to edit values and handles" : "";
  }

  function hit(x, y) {
    const c = clip();
    if (!c || !view) return null;
    for (const p of view.shown) {
      const ks = c.keys[p];
      for (let i = 0; i < ks.length; i++) {
        if (prop !== "all") {
          const hd = handles(c, p, i, view);
          if (hd) for (const [w, h] of [[1, hd.h1], [2, hd.h2]]) if (Math.hypot(h[0] - x, h[1] - y) < 7) return { kind: "handle", p, i, which: w };
        }
        if (Math.hypot(view.tx(ks[i][0]) - x, view.ty(p, ks[i][1]) - y) < 7) return { kind: "key", p, i };
      }
    }
    return null;
  }

  canvas.addEventListener("pointerdown", (e) => {
    const r = canvas.getBoundingClientRect(), x = e.clientX - r.left, y = e.clientY - r.top;
    const c = clip();
    if (!c || !view) return;
    const h = hit(x, y);
    if (e.button !== 0) return;
    canvas.setPointerCapture(e.pointerId);
    if (!h) {
      // Empty space: move the playhead.
      selKeys.clear();
      app.seek(c.start + view.fromX(x));
      dragging = { kind: "scrub" };
      draw();
      return;
    }
    if (h.kind === "key") {
      const id = h.p + ":" + h.i;
      if (e.shiftKey) selKeys.has(id) ? selKeys.delete(id) : selKeys.add(id);
      else if (!selKeys.has(id)) { selKeys.clear(); selKeys.add(id); }
    }
    dragging = { ...h, x0: x, y0: y, moved: false, orig: structuredClone(c.keys) };
    draw();
  });
  canvas.addEventListener("pointermove", (e) => {
    const r = canvas.getBoundingClientRect(), x = e.clientX - r.left, y = e.clientY - r.top;
    const c = clip();
    if (!dragging || !c || !view) {
      canvas.style.cursor = hit(x, y) ? "pointer" : "";
      return;
    }
    if (dragging.kind === "scrub") { app.seek(c.start + view.fromX(x)); return; }
    dragging.moved = true;
    const seq = app.seq();
    if (dragging.kind === "handle") {
      const ks = c.keys[dragging.p], a = ks[dragging.i], b = ks[dragging.i + 1];
      const bz = a[3] || (a[3] = [...BEZ_DEFAULT]);
      const u = clamp((view.fromX(x) - a[0]) / Math.max(1e-6, b[0] - a[0]), 0, 1);
      const dv = b[1] - a[1];
      const v = Math.abs(dv) < 1e-9 ? 0 : (view.fromY(dragging.p, y) - a[1]) / dv;
      if (dragging.which === 1) { bz[0] = u; bz[1] = clamp(v, -2, 3); } else { bz[2] = u; bz[3] = clamp(v, -2, 3); }
    } else {
      // Move the selected keyframes in time (and value, for a single property view).
      const dt = view.fromX(x) - view.fromX(dragging.x0);
      for (const id of selKeys) {
        const [p, i] = id.split(":");
        const o = dragging.orig[p][+i], k = c.keys[p][+i];
        if (!o || !k) continue;
        k[0] = clamp(Math.round((o[0] + dt) * seq.fps) / seq.fps, 0, c.dur);
        if (prop !== "all" && !e.shiftKey) k[1] = o[1] + (view.fromY(p, y) - view.fromY(p, dragging.y0));
      }
    }
    app.changed(true);
    draw();
  });
  canvas.addEventListener("pointerup", () => {
    const c = clip();
    if (dragging && dragging.moved && c) {
      // Keep keyframes in time order (selection follows them).
      for (const p of Object.keys(c.keys)) {
        const tagged = c.keys[p].map((k, i) => ({ k, sel: selKeys.has(p + ":" + i) }));
        tagged.sort((a, b) => a.k[0] - b.k[0]);
        c.keys[p] = tagged.map((t) => t.k);
        for (const id of [...selKeys]) if (id.startsWith(p + ":")) selKeys.delete(id);
        tagged.forEach((t, i) => t.sel && selKeys.add(p + ":" + i));
      }
      app.seq().history("Move Keyframes");
      app.changed();
    }
    dragging = null;
    draw();
  });
  canvas.addEventListener("dblclick", (e) => {
    // Double-click on a curve adds a keyframe there.
    const c = clip();
    if (!c || !view || prop === "all") return;
    const r = canvas.getBoundingClientRect(), x = e.clientX - r.left;
    const t = view.fromX(x);
    const seq = app.seq();
    seq.setKey(c, prop, c.start + t, interpolate(c.keys[prop], t));
    seq.history("Add Keyframe");
    app.changed();
    draw();
  });
  contextMenu(canvas, (e) => {
    const r = canvas.getBoundingClientRect();
    const h = hit(e.clientX - r.left, e.clientY - r.top);
    const c = clip();
    if (!h || h.kind !== "key" || !c) return [{ label: "Select All Keyframes", action: () => { for (const p of props(c || { keys: {} })) c.keys[p].forEach((_, i) => selKeys.add(p + ":" + i)); draw(); } }];
    const id = h.p + ":" + h.i;
    if (!selKeys.has(id)) { selKeys.clear(); selKeys.add(id); draw(); }
    return [
      { header: "Keyframe Interpolation" },
      ...Object.entries(EASES).map(([t, l]) => ({ label: l, checked: (c.keys[h.p][h.i][2] || "ease") === t, action: () => setEase(t) })),
      "-",
      { label: "Delete Keyframe", icon: "trash", action: () => {
        for (const s of [...selKeys].sort().reverse()) { const [p, i] = s.split(":"); c.keys[p].splice(+i, 1); if (!c.keys[p].length) delete c.keys[p]; }
        selKeys.clear();
        app.seq().history("Delete Keyframe");
        app.changed();
        draw();
      } },
    ];
  });
  new ResizeObserver(() => draw()).observe(canvas);
  return { node, render: draw, setEase };
}
