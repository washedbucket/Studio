// Timeline panel: canvas-drawn tracks and clips with tools.

import { el, clear, iconButton, showMenu, contextMenu, formatTime, clamp, prompt, toast, segmented, store, save } from "../ui.js";
import { icon } from "../icons.js";
import { thumb, peaksOf } from "./engine.js";
import { TRANSITIONS, newId } from "./model.js";

const RULER = 26;
const EDGE = 7;

export class Timeline {
  constructor(app) {
    // {seq(), time, seek(t), select(), changed(), openClip(c), tool}
    this.app = app;
    // pixels per second
    this.pps = store("video:pps", 60);
    this.scrollX = 0;
    this.scrollY = 0;
    this.snap = store("video:snap", true);
    this.linkedSel = true;
    this.drag = null;
    this.hover = null;
    this.snapLine = null;

    this.tc = el("span.tc", "00:00:00:00");
    this.heads = el("div.heads");
    this.canvas = el("canvas.tl");
    this.spacer = el("div", { style: { position: "absolute", left: 0, top: 0, width: "1px", height: "1px", pointerEvents: "none" } });
    this.lanes = el("div.lanes", this.canvas, this.spacer);
    const snapBtn = el("button.iconbtn" + (this.snap ? ".active" : ""), { type: "button", dataset: { tip: "Snap", key: "S" }, on: { click: () => this.toggleSnap() } }, icon("magnet"));
    this.snapBtn = snapBtn;
    const linkBtn = el("button.iconbtn.active", { type: "button", dataset: { tip: "Linked selection" }, on: { click: (e) => { this.linkedSel = !this.linkedSel; e.currentTarget.classList.toggle("active", this.linkedSel); } } }, icon("link"));
    const zoom = el("input", { type: "range", min: 1, max: 1000, value: Math.round(Math.log(this.pps) / Math.log(4000) * 1000), style: { width: "120px", accentColor: "var(--accent)" }, on: { input: (e) => this.setZoom(Math.pow(4000, e.target.value / 1000), null) } });
    this.zoomInput = zoom;
    this.bar = el("div.tl-bar", this.tc, snapBtn, linkBtn,
      iconButton("marker", "Add marker (M)", () => this.app.command("video.marker")),
      iconButton("plus", "Add track", (e) => showMenu([{ label: "Add Video Track", action: () => { this.seq.addTrack("video"); this.layout(); } }, { label: "Add Audio Track", action: () => { this.seq.addTrack("audio"); this.layout(); } }], e.clientX, e.clientY)),
      el("span", { style: { flex: 1 } }),
      iconButton("zoomOut", "Zoom out (-)", () => this.setZoom(this.pps / 1.5)), zoom, iconButton("zoom", "Zoom in (=)", () => this.setZoom(this.pps * 1.5)),
      iconButton("maximize", "Zoom to sequence (\\)", () => this.fit()));
    this.node = el("div.timeline", { tabindex: 0 }, this.bar, el("div.tl-body", this.heads, this.lanes));
    this.bind();
    new ResizeObserver(() => this.draw()).observe(this.lanes);
  }

  get seq() { return this.app.seq(); }

  toggleSnap() {
    this.snap = !this.snap;
    save("video:snap", this.snap);
    this.snapBtn.classList.toggle("active", this.snap);
  }

  // --- geometry ---------------------------------------------------------------------
  rows() {
    const seq = this.seq;
    const v = seq.videoTracks().slice().reverse(), a = seq.audioTracks();
    const rows = [];
    let y = RULER;
    for (const t of v) { rows.push({ track: t, y, h: t.height }); y += t.height; }
    // divider between video and audio
    y += 6;
    for (const t of a) { rows.push({ track: t, y, h: t.height }); y += t.height; }
    return { rows, height: y + 40 };
  }

  timeAt(x) { return Math.max(0, (x + this.scrollX) / this.pps); }
  xAt(t) { return t * this.pps - this.scrollX; }

  rowAt(y) {
    const { rows } = this.rows();
    const yy = y + this.scrollY;
    return rows.find((r) => yy >= r.y && yy < r.y + r.h) || null;
  }

  clipAt(x, y) {
    const r = this.rowAt(y);
    if (!r) return null;
    const t = this.timeAt(x);
    const c = r.track.clips.find((c) => t >= c.start - EDGE / this.pps && t <= c.start + c.dur + EDGE / this.pps);
    if (!c) return { row: r };
    const x0 = this.xAt(c.start), x1 = this.xAt(c.start + c.dur);
    const zone = x - x0 < EDGE && x1 - x0 > EDGE * 3 ? "left" : x1 - x < EDGE && x1 - x0 > EDGE * 3 ? "right" : "body";
    const top = r.y - this.scrollY;
    let part = zone;
    if (r.track.kind === "audio" && zone === "body") {
      const fadeInX = this.xAt(c.start + (c.audio.fadeIn || 0)), fadeOutX = this.xAt(c.start + c.dur - (c.audio.fadeOut || 0));
      if (y - top < 12 && Math.abs(x - fadeInX) < 7) part = "fadeIn";
      else if (y - top < 12 && Math.abs(x - fadeOutX) < 7) part = "fadeOut";
      else {
        const gy = this.gainY(c, r, this.timeAt(x));
        if (Math.abs(y - gy) < 4) part = "gain";
      }
    }
    return { row: r, clip: c, part };
  }

  gainY(c, r, t) {
    const v = (c.audio.gain || 0) + this.seq.value(c, "volume", 0, t);
    // -24..+6 dB
    const k = clamp((v + 24) / 30, 0, 1);
    return r.y - this.scrollY + 14 + (1 - k) * (r.h - 18);
  }

  setZoom(pps, anchorT = this.app.time) {
    const old = this.pps;
    this.pps = clamp(pps, 2, 4000);
    save("video:pps", this.pps);
    if (anchorT != null) {
      const x = anchorT * old - this.scrollX;
      this.scrollX = Math.max(0, anchorT * this.pps - x);
    }
    this.zoomInput.value = Math.round((Math.log(this.pps) / Math.log(4000)) * 1000);
    this.layout();
  }

  fit() {
    const d = Math.max(5, this.seq.duration);
    this.pps = clamp((this.lanes.clientWidth - 40) / d, 2, 4000);
    this.scrollX = 0;
    this.layout();
  }

  ensureVisible(t) {
    const x = this.xAt(t), w = this.lanes.clientWidth;
    if (x > w - 30) this.scrollX = Math.max(0, t * this.pps - w * 0.25);
    else if (x < 0) this.scrollX = Math.max(0, t * this.pps - 30);
  }

  // --- headers ---------------------------------------------------------------------
  layout() {
    clear(this.heads);
    const seq = this.seq;
    const { rows, height } = this.rows();
    this.heads.append(el("div.ruler-pad"));
    let lastKind = "video";
    for (const r of rows) {
      const t = r.track;
      if (t.kind !== lastKind) { this.heads.append(el("div", { style: { height: "6px", background: "var(--bg-sunken)" } })); lastKind = t.kind; }
      const btn = (ic, on, cls, tip, fn) => el("button.iconbtn" + (on ? "." + cls : ""), { type: "button", dataset: { tip }, on: { click: () => { fn(); seq.history(tip); this.layout(); this.app.changed(); } } }, icon(ic));
      const h = el("div.head", { style: { height: r.h + "px" } },
        el("button.iconbtn" + (t.target ? ".active" : ""), { type: "button", dataset: { tip: "Target track for insert/overwrite" }, style: { fontSize: "10px", fontWeight: 700, width: "26px" }, on: { click: () => { for (const o of seq.tracks) if (o.kind === t.kind) o.target = o === t; this.layout(); } } }, t.name),
        el("span.name", ""),
        t.kind === "video" ? btn(t.hidden ? "eyeOff" : "eye", t.hidden, "on-m", "Toggle track output", () => (t.hidden = !t.hidden)) : btn(t.mute ? "mute" : "speaker", t.mute, "on-m", "Mute", () => (t.mute = !t.mute)),
        t.kind === "audio" ? btn("solo", t.solo, "on-s", "Solo", () => (t.solo = !t.solo)) : null,
        btn(t.locked ? "lock" : "unlock", t.locked, "on-l", "Lock track", () => (t.locked = !t.locked)));
      contextMenu(h, () => [
        { label: "Rename…", action: async () => { const n = await prompt("Rename Track", t.name); if (n) { t.name = n; seq.history("Rename Track"); this.layout(); } } },
        { label: "Add Video Track", action: () => { seq.addTrack("video"); this.layout(); } },
        { label: "Add Audio Track", action: () => { seq.addTrack("audio"); this.layout(); } },
        { label: "Delete Track", disabled: seq.tracks.filter((x) => x.kind === t.kind).length < 2, action: () => { seq.removeTrack(t.id); this.layout(); this.app.changed(); } },
        "-",
        { label: "Track Height", submenu: [["Small", 36], ["Medium", 56], ["Large", 90], ["Extra Large", 140]].map(([l, v]) => ({ label: l, checked: t.height === v, action: () => { t.height = v; this.layout(); } })) },
      ]);
      this.heads.append(h);
    }
    const contentW = Math.max(this.lanes.clientWidth, (seq.duration + 30) * this.pps);
    this.spacer.style.width = contentW + "px";
    this.spacer.style.height = height + "px";
    this.draw();
  }

  // --- drawing ----------------------------------------------------------------------
  draw() {
    if (this.frame) return;
    this.frame = requestAnimationFrame(() => { this.frame = 0; this.paint(); });
  }

  paint() {
    const seq = this.seq;
    const W = this.lanes.clientWidth, H = this.lanes.clientHeight;
    const dpr = devicePixelRatio || 1;
    if (this.canvas.width !== Math.round(W * dpr) || this.canvas.height !== Math.round(H * dpr)) {
      this.canvas.width = Math.round(W * dpr);
      this.canvas.height = Math.round(H * dpr);
      this.canvas.style.width = W + "px";
      this.canvas.style.height = H + "px";
    }
    const g = this.canvas.getContext("2d");
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    const cs = getComputedStyle(document.documentElement);
    const C = (n) => cs.getPropertyValue(n).trim();
    g.fillStyle = C("--bg-sunken");
    g.fillRect(0, 0, W, H);
    const { rows } = this.rows();
    const fps = seq.fps;
    // Track backgrounds.
    for (const r of rows) {
      const y = r.y - this.scrollY;
      if (y + r.h < RULER || y > H) continue;
      g.fillStyle = r.track.kind === "video" ? "rgba(90,120,180,0.06)" : "rgba(80,160,120,0.06)";
      g.fillRect(0, y, W, r.h - 1);
      g.fillStyle = C("--border-soft");
      g.fillRect(0, y + r.h - 1, W, 1);
    }
    g.save();
    g.beginPath();
    g.rect(0, RULER, W, H - RULER);
    g.clip();
    // Clips.
    const t0 = this.timeAt(0), t1 = this.timeAt(W);
    for (const r of rows) {
      const y = r.y - this.scrollY;
      if (y + r.h < RULER || y > H) continue;
      for (const c of r.track.clips) {
        if (c.start + c.dur < t0 || c.start > t1) continue;
        this.paintClip(g, c, r, y);
      }
    }
    // Snap line.
    if (this.snapLine != null) {
      const x = this.xAt(this.snapLine);
      g.strokeStyle = "#ffd60a";
      g.setLineDash([3, 3]);
      g.beginPath(); g.moveTo(x + 0.5, RULER); g.lineTo(x + 0.5, H); g.stroke();
      g.setLineDash([]);
    }
    // Marquee.
    if (this.drag && this.drag.kind === "marquee") {
      const d = this.drag;
      g.fillStyle = "rgba(61,139,253,0.15)";
      g.strokeStyle = "rgba(61,139,253,0.8)";
      const x = Math.min(d.x0, d.x1), yy = Math.min(d.y0, d.y1);
      g.fillRect(x, yy, Math.abs(d.x1 - d.x0), Math.abs(d.y1 - d.y0));
      g.strokeRect(x + 0.5, yy + 0.5, Math.abs(d.x1 - d.x0), Math.abs(d.y1 - d.y0));
    }
    g.restore();
    // Ruler.
    g.fillStyle = C("--panel");
    g.fillRect(0, 0, W, RULER);
    g.fillStyle = C("--border");
    g.fillRect(0, RULER - 1, W, 1);
    if (seq.inPoint != null || seq.outPoint != null) {
      const a = this.xAt(seq.inPoint ?? 0), b = this.xAt(seq.outPoint ?? seq.duration);
      g.fillStyle = "rgba(79,209,255,0.25)";
      g.fillRect(a, 0, b - a, RULER - 1);
      g.fillStyle = "rgba(79,209,255,0.06)";
      g.fillRect(a, RULER, b - a, H);
    }
    const steps = [1 / fps, 2 / fps, 5 / fps, 10 / fps, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 1800, 3600];
    const step = steps.find((s) => s * this.pps >= 70) || 3600;
    g.fillStyle = C("--text-3");
    g.strokeStyle = C("--text-3");
    g.font = "10px " + C("--mono");
    g.beginPath();
    for (let t = Math.floor(t0 / step) * step; t <= t1; t += step) {
      const x = Math.round(this.xAt(t)) + 0.5;
      g.moveTo(x, 10); g.lineTo(x, RULER);
      g.fillText(formatTime(t, fps), x + 3, 10);
      for (let k = 1; k < 5; k++) { const xx = Math.round(this.xAt(t + (step * k) / 5)) + 0.5; g.moveTo(xx, RULER - 5); g.lineTo(xx, RULER); }
    }
    g.stroke();
    // Markers.
    for (const m of seq.markers) {
      const x = this.xAt(m.t);
      g.fillStyle = m.color || "#34c759";
      g.beginPath(); g.moveTo(x - 5, 12); g.lineTo(x + 5, 12); g.lineTo(x + 5, 20); g.lineTo(x, 25); g.lineTo(x - 5, 20); g.fill();
    }
    // Playhead.
    const px = Math.round(this.xAt(this.app.time)) + 0.5;
    g.strokeStyle = "#4fd1ff";
    g.lineWidth = 1;
    g.beginPath(); g.moveTo(px, RULER); g.lineTo(px, H); g.stroke();
    g.fillStyle = "#4fd1ff";
    g.beginPath(); g.moveTo(px - 6, 0); g.lineTo(px + 6, 0); g.lineTo(px + 6, 12); g.lineTo(px, RULER - 4); g.lineTo(px - 6, 12); g.fill();
    // Hover cursor feedback.
    const tool = this.app.tool;
    let cursor = { razor: "crosshair", hand: "grab", zoom: "zoom-in", slip: "ew-resize", trackSelect: "e-resize" }[tool] || "default";
    if (this.hover && this.hover.clip && tool !== "razor" && tool !== "hand") {
      const p = this.hover.part;
      if (p === "left" || p === "right") cursor = tool === "ripple" ? "col-resize" : "ew-resize";
      else if (p === "gain") cursor = "ns-resize";
      else if (p === "fadeIn" || p === "fadeOut") cursor = "ew-resize";
    }
    this.lanes.style.cursor = cursor;
    if (tool === "razor" && this.hover && this.hover.clip) {
      const x = this.xAt(this.hover.t);
      const r = this.hover.row;
      g.strokeStyle = "#ff453a";
      g.beginPath(); g.moveTo(x + 0.5, r.y - this.scrollY); g.lineTo(x + 0.5, r.y - this.scrollY + r.h); g.stroke();
    }
  }

  paintClip(g, c, r, y) {
    const seq = this.seq;
    const m = seq.mediaOf(c);
    const x0 = this.xAt(c.start), x1 = this.xAt(c.start + c.dur);
    const w = Math.max(1, x1 - x0), h = r.h - 3;
    const sel = seq.selected.has(c.id);
    const base = c.label || (c.title ? "#7a4fa8" : r.track.kind === "audio" ? "#2f7d5a" : m && m.kind === "image" ? "#2f7d86" : "#3a5f9e");
    g.save();
    g.beginPath();
    if (g.roundRect) g.roundRect(x0 + 0.5, y + 1, w - 1, h, 4); else g.rect(x0 + 0.5, y + 1, w - 1, h);
    g.fillStyle = base;
    g.globalAlpha = r.track.locked ? 0.45 : 0.92;
    g.fill();
    g.globalAlpha = 1;
    g.clip();
    // Body content: thumbnails or waveform.
    if (r.track.kind === "video" && m && h > 30) {
      const th = h - 14;
      const step = th * 1.6;
      for (let x = Math.max(x0, -step); x < Math.min(x1, this.lanes.clientWidth); x += step) {
        const tt = c.in + ((x - x0) / this.pps) * (c.speed || 1);
        const pic = c.title ? null : thumb(m, tt, () => this.draw());
        if (pic && pic.width) { g.globalAlpha = 0.85; g.drawImage(pic, x, y + 14, step, th); g.globalAlpha = 1; }
      }
    }
    if (r.track.kind === "audio" && m) {
      const pk = peaksOf(m);
      const mid = y + 13 + (h - 14) / 2, amp = (h - 16) / 2;
      g.fillStyle = "rgba(190,255,220,0.75)";
      if (pk) {
        const xs = Math.max(x0, 0), xe = Math.min(x1, this.lanes.clientWidth);
        const gain = Math.pow(10, (c.audio.gain || 0) / 20);
        for (let x = Math.floor(xs); x < xe; x++) {
          const ta = c.in + ((x - x0) / this.pps) * (c.speed || 1), tb = c.in + ((x + 1 - x0) / this.pps) * (c.speed || 1);
          let lo = 0, hi = 0;
          for (let i = Math.floor(ta * pk.rate); i <= Math.ceil(tb * pk.rate) && i * 2 + 1 < pk.data.length; i++) {
            if (i < 0) continue;
            lo = Math.min(lo, pk.data[i * 2]); hi = Math.max(hi, pk.data[i * 2 + 1]);
          }
          g.fillRect(x, mid - hi * amp * gain, 1, Math.max(1, (hi - lo) * amp * gain));
        }
      } else {
        g.fillStyle = "rgba(255,255,255,0.35)";
        g.fillText("Loading waveform…", x0 + 6, mid + 4);
      }
      // Fades.
      g.fillStyle = "rgba(0,0,0,0.35)";
      if (c.audio.fadeIn > 0) { g.beginPath(); g.moveTo(x0, y + 13); g.lineTo(this.xAt(c.start + c.audio.fadeIn), y + 13); g.lineTo(x0, y + h); g.fill(); }
      if (c.audio.fadeOut > 0) { g.beginPath(); g.moveTo(x1, y + 13); g.lineTo(this.xAt(c.start + c.dur - c.audio.fadeOut), y + 13); g.lineTo(x1, y + h); g.fill(); }
      // Volume rubber band.
      g.strokeStyle = "#ffd60a";
      g.lineWidth = 1.25;
      g.beginPath();
      const xs = Math.max(x0, 0), xe = Math.min(x1, this.lanes.clientWidth);
      for (let x = xs; x <= xe; x += 3) { const yy = this.gainY(c, r, this.timeAt(x)); x === xs ? g.moveTo(x, yy) : g.lineTo(x, yy); }
      g.stroke();
      for (const [kt] of (c.keys && c.keys.volume) || []) { const kx = this.xAt(c.start + kt); g.fillStyle = "#ffd60a"; g.fillRect(kx - 3, this.gainY(c, r, c.start + kt) - 3, 6, 6); }
      // Fade handles.
      g.fillStyle = "#fff";
      g.fillRect(this.xAt(c.start + (c.audio.fadeIn || 0)) - 3, y + 2, 6, 6);
      g.fillRect(this.xAt(c.start + c.dur - (c.audio.fadeOut || 0)) - 3, y + 2, 6, 6);
    }
    if (r.track.kind === "video") {
      // Keyframes of every animated property (one diamond per time).
      const times = new Set();
      for (const [prop, ks] of Object.entries(c.keys || {})) if (prop !== "volume" && prop !== "pan") for (const [kt] of ks || []) times.add(Math.round(kt * 1000) / 1000);
      for (const kt of times) { const kx = this.xAt(c.start + kt); g.fillStyle = sel ? "#ffd60a" : "#fff"; g.save(); g.translate(kx, y + h - 5); g.rotate(Math.PI / 4); g.fillRect(-3, -3, 6, 6); g.restore(); }
    }
    // Label strip.
    g.fillStyle = "rgba(0,0,0,0.28)";
    g.fillRect(x0, y + 1, w, 13);
    g.fillStyle = "#fff";
    g.font = "600 10.5px " + getComputedStyle(document.body).fontFamily;
    const label = (c.link ? "" : "") + (c.title ? "T  " + c.title.text.split("\n")[0] : c.name) + (c.speed && c.speed !== 1 ? `  ${Math.round(c.speed * 100)}%` : "") + (c.reverse ? "  ◀" : "") + (c.effects.length ? "  fx" : "");
    g.fillText(label, Math.max(x0, 0) + 5, y + 11);
    g.restore();
    // Transition box.
    if (c.transIn) {
      const tx0 = this.xAt(c.start - c.transIn.dur / 2), tx1 = this.xAt(c.start + c.transIn.dur / 2);
      g.fillStyle = "rgba(255,255,255,0.22)";
      g.strokeStyle = "rgba(255,255,255,0.75)";
      g.fillRect(tx0, y + 14, tx1 - tx0, h - 14);
      g.strokeRect(tx0 + 0.5, y + 14.5, tx1 - tx0 - 1, h - 15);
      g.beginPath(); g.moveTo(tx0, y + h); g.lineTo(tx1, y + 14); g.stroke();
    }
    if (sel) {
      g.strokeStyle = "#fff";
      g.lineWidth = 2;
      g.strokeRect(x0 + 1, y + 2, w - 2, h - 2);
      g.lineWidth = 1;
    }
  }

  // --- interaction ------------------------------------------------------------------
  snapTime(t, exclude) {
    if (!this.snap) { this.snapLine = null; return t; }
    const pts = this.seq.snapPoints(exclude, this.app.time);
    let best = t, bd = 8 / this.pps;
    for (const p of pts) if (Math.abs(p - t) < bd) { bd = Math.abs(p - t); best = p; }
    this.snapLine = best !== t ? best : null;
    return best;
  }

  selectClip(c, add) {
    const seq = this.seq;
    const group = this.linkedSel ? seq.linked(c) : [c];
    if (!add) seq.selected.clear();
    const all = group.every((x) => seq.selected.has(x.id));
    for (const x of group) (add && all ? seq.selected.delete(x.id) : seq.selected.add(x.id));
    this.app.select();
  }

  bind() {
    const L = this.lanes;
    L.addEventListener("scroll", () => {
      this.scrollY = L.scrollTop;
      this.scrollX = L.scrollLeft;
      this.heads.scrollTop = L.scrollTop;
      this.draw();
    });
    // Keep the scroll position as the source of truth for scrollX.
    const syncScroll = () => { if (Math.abs(L.scrollLeft - this.scrollX) > 1) L.scrollLeft = this.scrollX; };
    const origDraw = this.draw.bind(this);
    this.draw = () => { syncScroll(); origDraw(); };

    L.addEventListener("pointerdown", (e) => {
      if (e.button !== 0 && e.button !== 1) return;
      this.node.focus({ preventScroll: true });
      const r = L.getBoundingClientRect();
      const x = e.clientX - r.left, y = e.clientY - r.top;
      const seq = this.seq;
      L.setPointerCapture(e.pointerId);
      const tool = e.button === 1 ? "hand" : this.app.tool;
      if (y < RULER) {
        this.drag = { kind: "scrub" };
        this.app.seek(this.snapTime(this.timeAt(x), new Set()));
        return;
      }
      if (tool === "hand") { this.drag = { kind: "pan", x, y, sx: this.scrollX, sy: this.scrollY }; return; }
      if (tool === "zoom") { this.setZoom(this.pps * (e.altKey ? 1 / 1.6 : 1.6), this.timeAt(x)); return; }
      const hit = this.clipAt(x, y);
      if (tool === "razor") {
        if (hit && hit.clip && !hit.row.track.locked) {
          let t = seq.frame(this.snapTime(this.timeAt(x), new Set([hit.clip.id])));
          const tracks = e.shiftKey ? seq.tracks : [...new Set(seq.linked(hit.clip).map((c) => seq.trackOf(c)))];
          seq.razor(t, tracks);
          seq.history("Razor");
          this.app.changed();
        }
        return;
      }
      if (tool === "trackSelect") {
        const t = this.timeAt(x);
        seq.selected.clear();
        for (const tr of e.shiftKey && hit ? [hit.row.track] : seq.tracks) for (const c of tr.clips) if (c.start + c.dur > t) seq.selected.add(c.id);
        this.app.select();
        return;
      }
      if (!hit || !hit.clip) {
        if (!e.shiftKey) { seq.selected.clear(); this.app.select(); }
        this.drag = { kind: "marquee", x0: x, y0: y, x1: x, y1: y, add: e.shiftKey };
        return;
      }
      const c = hit.clip;
      if (hit.row.track.locked) return;
      if (!seq.selected.has(c.id) || e.shiftKey) this.selectClip(c, e.shiftKey);
      if (e.altKey && hit.part === "body" && tool === "select") {
        // Alt-drag duplicates the selection.
        const copies = [];
        for (const cid of [...seq.selected]) {
          const o = seq.clip(cid);
          const tr = seq.trackOf(o);
          const dup = { ...structuredClone(o), id: newId() };
          tr.clips.push(dup);
          copies.push(dup.id);
        }
        seq.selected = new Set(copies);
      }
      const t = this.timeAt(x);
      const group = [...seq.selected].map((cid) => seq.clip(cid)).filter(Boolean);
      const linkedTrim = e.altKey ? [c] : this.linkedSel ? seq.linked(c) : [c];
      if (tool === "slip") {
        this.drag = { kind: "slip", t0: t, clips: linkedTrim.map((o) => ({ c: o, in: o.in })) };
      } else if (hit.part === "left" || hit.part === "right") {
        this.drag = { kind: "trim", side: hit.part, ripple: tool === "ripple", t0: t, clips: linkedTrim.map((o) => ({ c: o, start: o.start, in: o.in, dur: o.dur })), after: tool === "ripple" ? seq.allClips().filter((o) => o.start >= c.start + c.dur - 1e-6 && !linkedTrim.includes(o)).map((o) => ({ c: o, start: o.start })) : [] };
      } else if (hit.part === "gain") {
        if (e.ctrlKey || e.metaKey) { seq.setKey(c, "volume", t, seq.value(c, "volume", 0, t)); }
        this.drag = { kind: "gain", c, y0: y, g0: c.audio.gain || 0, keyed: !!(c.keys && c.keys.volume && c.keys.volume.length), t };
      } else if (hit.part === "fadeIn" || hit.part === "fadeOut") {
        this.drag = { kind: hit.part, c };
      } else {
        this.drag = { kind: "move", t0: t, row: hit.row, items: group.map((o) => ({ c: o, start: o.start, track: seq.trackOf(o) })), anchor: c };
      }
    });

    L.addEventListener("pointermove", (e) => {
      const r = L.getBoundingClientRect();
      const x = e.clientX - r.left, y = e.clientY - r.top;
      const seq = this.seq;
      const d = this.drag;
      if (!d) {
        const h = this.clipAt(x, y);
        this.hover = h ? { ...h, t: seq.frame(this.timeAt(x)) } : null;
        this.draw();
        return;
      }
      const t = this.timeAt(x);
      if (d.kind === "scrub") { this.app.seek(seq.frame(this.snapTime(t, new Set()))); return; }
      if (d.kind === "pan") { this.scrollX = Math.max(0, d.sx - (x - d.x)); L.scrollTop = d.sy - (y - d.y); this.draw(); return; }
      if (d.kind === "marquee") {
        d.x1 = x; d.y1 = y;
        const ta = this.timeAt(Math.min(d.x0, x)), tb = this.timeAt(Math.max(d.x0, x));
        const ya = Math.min(d.y0, y) + this.scrollY, yb = Math.max(d.y0, y) + this.scrollY;
        if (!d.add) seq.selected.clear();
        for (const row of this.rows().rows) if (row.y + row.h > ya && row.y < yb) for (const c of row.track.clips) if (c.start < tb && c.start + c.dur > ta) seq.selected.add(c.id);
        this.app.select();
        this.draw();
        return;
      }
      if (d.kind === "move") {
        const ids = new Set(d.items.map((i) => i.c.id));
        let delta = t - d.t0;
        // Snap the anchor clip's edges.
        const a = d.items.find((i) => i.c === d.anchor);
        const s0 = a.start + delta, s1 = s0 + d.anchor.dur;
        const ss0 = this.snapTime(s0, ids), snapped0 = this.snapLine != null;
        if (snapped0) delta = ss0 - a.start;
        else { const ss1 = this.snapTime(s1, ids); if (this.snapLine != null) delta = ss1 - d.anchor.dur - a.start; }
        delta = seq.frame(delta);
        const minStart = Math.min(...d.items.map((i) => i.start));
        if (minStart + delta < 0) delta = -minStart;
        // Vertical: move between tracks of the same kind.
        const row = this.rowAt(y);
        let shift = 0;
        if (row && row.track.kind === d.row.track.kind) {
          const list = row.track.kind === "video" ? seq.videoTracks() : seq.audioTracks();
          shift = list.indexOf(row.track) - list.indexOf(d.row.track);
        }
        for (const it of d.items) {
          it.c.start = it.start + delta;
          const list = it.track.kind === "video" ? seq.videoTracks() : seq.audioTracks();
          const kindShift = it.track.kind === d.row.track.kind ? shift : 0;
          const target = list[clamp(list.indexOf(it.track) + kindShift, 0, list.length - 1)];
          const cur = seq.trackOf(it.c);
          if (target !== cur && !target.locked) { cur.clips = cur.clips.filter((o) => o !== it.c); target.clips.push(it.c); }
        }
        d.moved = true;
        this.app.changed(true);
        return;
      }
      if (d.kind === "trim") {
        const ids = new Set(d.clips.map((i) => i.c.id));
        let delta = seq.frame(this.snapTime(d.side === "left" ? d.clips[0].start + (t - d.t0) : d.clips[0].start + d.clips[0].dur + (t - d.t0), ids) - (d.side === "left" ? d.clips[0].start : d.clips[0].start + d.clips[0].dur));
        for (const it of d.clips) {
          const m = seq.mediaOf(it.c);
          const sp = it.c.speed || 1;
          const limited = m && (m.kind === "video" || m.kind === "audio");
          if (d.side === "left") {
            let dd = delta;
            if (limited) dd = Math.max(dd, -it.in / sp);
            dd = Math.min(dd, it.dur - 1 / seq.fps);
            it.c.start = it.start + dd; it.c.in = it.in + dd * sp; it.c.dur = it.dur - dd;
          } else {
            let dd = delta;
            if (limited) dd = Math.min(dd, (m.duration - it.in) / sp - it.dur);
            dd = Math.max(dd, -it.dur + 1 / seq.fps);
            it.c.dur = it.dur + dd;
            if (d.ripple) for (const a of d.after) a.c.start = a.start + dd;
          }
        }
        d.moved = true;
        this.app.changed(true);
        return;
      }
      if (d.kind === "slip") {
        const delta = t - d.t0;
        for (const it of d.clips) {
          const m = seq.mediaOf(it.c);
          const max = m && m.duration ? m.duration - it.c.dur * (it.c.speed || 1) : Infinity;
          it.c.in = clamp(it.in - delta, 0, Math.max(0, max));
        }
        d.moved = true;
        this.app.changed(true);
        return;
      }
      if (d.kind === "gain") {
        const dv = -(y - d.y0) * 0.12;
        if (d.keyed) seq.setKey(d.c, "volume", d.t, clamp(seq.value(d.c, "volume", 0, d.t) + dv - (d.lastDv || 0), -60, 15));
        else d.c.audio.gain = clamp(d.g0 + dv, -60, 15);
        d.lastDv = dv;
        d.moved = true;
        this.app.status(`Volume ${(d.c.audio.gain + (d.keyed ? seq.value(d.c, "volume", 0, d.t) : 0)).toFixed(1)} dB`);
        this.app.changed(true);
        return;
      }
      if (d.kind === "fadeIn" || d.kind === "fadeOut") {
        const c = d.c;
        const v = d.kind === "fadeIn" ? t - c.start : c.start + c.dur - t;
        c.audio[d.kind] = seq.frame(clamp(v, 0, c.dur / 2));
        d.moved = true;
        this.app.changed(true);
      }
    });

    L.addEventListener("pointerup", () => {
      const d = this.drag;
      this.drag = null;
      this.snapLine = null;
      if (!d) return;
      const seq = this.seq;
      const label = { move: "Move Clips", trim: d.ripple ? "Ripple Trim" : "Trim", slip: "Slip", gain: "Clip Volume", fadeIn: "Fade In", fadeOut: "Fade Out" }[d.kind];
      if (d.kind === "move" && d.moved) {
        // Overwrite whatever the moved clips now cover.
        const ids = new Set(d.items.map((i) => i.c.id));
        for (const it of d.items) { const tr = seq.trackOf(it.c); seq.clearRange(tr, it.c.start, it.c.start + it.c.dur, ids); }
        for (const tr of seq.tracks) tr.clips.sort((a, b) => a.start - b.start);
      }
      if (label && d.moved) { seq.history(label); this.app.changed(); }
      this.layout();
    });

    L.addEventListener("pointerleave", () => { this.hover = null; this.draw(); });

    L.addEventListener("dblclick", (e) => {
      const r = L.getBoundingClientRect();
      const hit = this.clipAt(e.clientX - r.left, e.clientY - r.top);
      if (hit && hit.clip) this.app.openClip(hit.clip);
    });

    L.addEventListener("wheel", (e) => {
      if (e.ctrlKey || e.metaKey || e.altKey) {
        e.preventDefault();
        const r = L.getBoundingClientRect();
        this.setZoom(this.pps * Math.exp(-e.deltaY * 0.003), this.timeAt(e.clientX - r.left));
      } else if (e.shiftKey) {
        e.preventDefault();
        this.scrollX = Math.max(0, this.scrollX + e.deltaY);
        this.draw();
      }
    }, { passive: false });

    contextMenu(L, (e) => {
      const r = L.getBoundingClientRect();
      const x = e.clientX - r.left, y = e.clientY - r.top;
      const hit = this.clipAt(x, y);
      const seq = this.seq;
      const C = (id) => this.app.item(id);
      if (y < RULER) return [C("video.markIn"), C("video.markOut"), C("video.clearInOut"), "-", C("video.marker"), { label: "Clear All Markers", action: () => { seq.markers = []; seq.history("Clear Markers"); this.draw(); } }];
      if (!hit || !hit.clip) {
        const t = this.timeAt(x);
        return [{ label: "Ripple Delete", action: () => { if (hit && seq.closeGap(hit.row.track, t)) { seq.history("Ripple Delete Gap"); this.app.changed(); } } }, "-", C("video.paste"), C("video.selectAll")];
      }
      const c = hit.clip;
      if (!seq.selected.has(c.id)) this.selectClip(c, false);
      return [
        C("video.cut"), C("video.copy"), C("video.paste"), C("video.delete"), C("video.rippleDelete"), "-",
        C("video.split"), { label: c.link ? "Unlink" : "Link", key: "Mod+L", action: () => this.app.command("video.link") },
        C("video.speed"), { label: c.reverse ? "Play Forward" : "Reverse Clip", action: () => { for (const o of this.app.selectedClips()) o.reverse = !o.reverse; seq.history("Reverse"); this.app.changed(); } }, "-",
        hit.row.track.kind === "video" ? { label: "Apply Transition", submenu: Object.entries(TRANSITIONS).filter(([k]) => k !== "crossfade").map(([k, l]) => ({ label: l, action: () => this.app.transition(c, k) })) } : { label: "Apply Crossfade", action: () => this.app.transition(c, "crossfade") },
        c.transIn ? { label: "Remove Transition", action: () => { delete c.transIn; seq.history("Remove Transition"); this.app.changed(); } } : null,
        "-",
        { label: "Rename…", action: async () => { const n = await prompt("Rename Clip", c.name); if (n) { c.name = n; seq.history("Rename Clip"); this.draw(); } } },
        { label: "Label Colour", submenu: ["#3a5f9e", "#2f7d5a", "#7a4fa8", "#b35a2a", "#a33a5a", "#2f7d86"].map((col) => ({ label: col, action: () => { c.label = col; this.draw(); } })) },
        C("video.reveal"),
      ].filter(Boolean);
    });
  }
}
