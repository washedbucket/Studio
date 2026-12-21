// Audio document: planar Float32 channels, range-replace edits with compact
// undo (only the changed range is kept), markers and a peak pyramid for
// fast waveform drawing.

export class AudioDoc {
  constructor(channels, rate, name = "Untitled") {
    // Float32Array[]
    this.ch = channels;
    this.rate = rate;
    this.name = name;
    this.path = null;
    this.undoStack = [];
    this.redoStack = [];
    this.savedVersion = 0;
    this.version = 0;
    this.markers = [];
    // {a, b} sample indices, a < b
    this.sel = null;
    this.cursor = 0;
    this.view = null;
    this.listeners = new Set();
    this.buildPeaks();
  }

  static fromBuffer(buf, name) {
    const ch = [];
    for (let c = 0; c < buf.numberOfChannels; c++) ch.push(new Float32Array(buf.getChannelData(c)));
    return new AudioDoc(ch, buf.sampleRate, name);
  }

  static fromInterleaved(data, channels, rate, name) {
    const n = Math.floor(data.length / channels);
    const ch = Array.from({ length: channels }, () => new Float32Array(n));
    for (let i = 0; i < n; i++) for (let c = 0; c < channels; c++) ch[c][i] = data[i * channels + c];
    return new AudioDoc(ch, rate, name);
  }

  get length() { return this.ch[0].length; }
  get channels() { return this.ch.length; }
  get duration() { return this.length / this.rate; }
  get dirty() { return this.version !== this.savedVersion; }

  on(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  changed(kind = "edit") { for (const fn of this.listeners) fn(kind); }

  interleaved(a = 0, b = this.length) {
    const n = b - a, C = this.channels;
    const out = new Float32Array(n * C);
    for (let c = 0; c < C; c++) { const d = this.ch[c]; for (let i = 0; i < n; i++) out[i * C + c] = d[a + i]; }
    return out;
  }

  toBuffer(ctx, a = 0, b = this.length) {
    const buf = ctx.createBuffer(this.channels, Math.max(1, b - a), this.rate);
    for (let c = 0; c < this.channels; c++) buf.copyToChannel(this.ch[c].subarray(a, b), c);
    return buf;
  }

  // Replace samples [a, b) with `insert` (planar arrays, same channel count).
  replace(a, b, insert, label, record = true) {
    const old = this.ch.map((d) => d.slice(a, b));
    const newLen = insert[0].length;
    this.ch = this.ch.map((d, c) => {
      const out = new Float32Array(d.length - (b - a) + newLen);
      out.set(d.subarray(0, a), 0);
      out.set(insert[c], a);
      out.set(d.subarray(b), a + newLen);
      return out;
    });
    // Shift markers after the edit.
    const delta = newLen - (b - a);
    for (const m of this.markers) if (m.at >= b) m.at += delta; else if (m.at > a) m.at = Math.min(m.at, a + newLen);
    if (record) {
      this.undoStack.push({ label, a, old, newLen, version: this.version + 1 });
      if (this.undoStack.length > 100) this.undoStack.shift();
      this.redoStack = [];
    }
    this.version++;
    this.buildPeaks();
    this.changed("edit");
  }

  // Apply a function to a range in place (with undo). fn(planarSlice) -> planar result (any length).
  process(a, b, fn, label) {
    const slice = this.ch.map((d) => d.slice(a, b));
    const result = fn(slice);
    this.replace(a, b, result, label);
    return result[0].length;
  }

  undo() {
    const s = this.undoStack.pop();
    if (!s) return false;
    const current = this.ch.map((d) => d.slice(s.a, s.a + s.newLen));
    this.replace(s.a, s.a + s.newLen, s.old, s.label, false);
    this.redoStack.push({ ...s, redo: current, oldLen: s.old[0].length });
    this.version = s.version - 1;
    this.changed("history");
    return true;
  }

  redo() {
    const s = this.redoStack.pop();
    if (!s) return false;
    this.replace(s.a, s.a + s.oldLen, s.redo, s.label, false);
    this.undoStack.push({ label: s.label, a: s.a, old: s.old, newLen: s.newLen, version: s.version });
    this.version = s.version;
    this.changed("history");
    return true;
  }

  // Two-level min/max pyramid per channel (256 and 4096 samples).
  buildPeaks() {
    this.peaks = this.ch.map((d) => {
      const lv = (src, step, isRaw) => {
        const n = Math.ceil((isRaw ? src.length : src.length / 2) / step);
        const out = new Float32Array(n * 2);
        for (let i = 0; i < n; i++) {
          let lo = Infinity, hi = -Infinity;
          if (isRaw) {
            const e = Math.min(src.length, (i + 1) * step);
            for (let s = i * step; s < e; s++) { const v = src[s]; if (v < lo) lo = v; if (v > hi) hi = v; }
          } else {
            const e = Math.min(src.length / 2, (i + 1) * step);
            for (let s = i * step; s < e; s++) { if (src[s * 2] < lo) lo = src[s * 2]; if (src[s * 2 + 1] > hi) hi = src[s * 2 + 1]; }
          }
          out[i * 2] = lo === Infinity ? 0 : lo;
          out[i * 2 + 1] = hi === -Infinity ? 0 : hi;
        }
        return out;
      };
      const l0 = lv(d, 256, true);
      return { l0, l1: lv(l0, 16, false) };
    });
  }

  // min/max of channel c over samples [a, b).
  range(c, a, b) {
    const d = this.ch[c], p = this.peaks[c];
    a = Math.max(0, Math.floor(a));
    b = Math.min(d.length, Math.ceil(b));
    if (b <= a) return [0, 0];
    let lo = Infinity, hi = -Infinity;
    const span = b - a;
    if (span < 512) {
      for (let s = a; s < b; s++) { const v = d[s]; if (v < lo) lo = v; if (v > hi) hi = v; }
    } else if (span < 8192) {
      for (let i = Math.floor(a / 256); i < Math.ceil(b / 256); i++) { if (p.l0[i * 2] < lo) lo = p.l0[i * 2]; if (p.l0[i * 2 + 1] > hi) hi = p.l0[i * 2 + 1]; }
    } else {
      for (let i = Math.floor(a / 4096); i < Math.ceil(b / 4096); i++) { if (p.l1[i * 2] < lo) lo = p.l1[i * 2]; if (p.l1[i * 2 + 1] > hi) hi = p.l1[i * 2 + 1]; }
    }
    return [lo === Infinity ? 0 : lo, hi === -Infinity ? 0 : hi];
  }
}

export function silence(channels, n) {
  return Array.from({ length: channels }, () => new Float32Array(Math.max(0, n)));
}

export function planarToInterleaved(planar) {
  const C = planar.length, n = planar[0].length;
  const out = new Float32Array(n * C);
  for (let c = 0; c < C; c++) for (let i = 0; i < n; i++) out[i * C + c] = planar[c][i];
  return out;
}

export function interleavedToPlanar(data, C) {
  const n = Math.floor(data.length / C);
  const out = Array.from({ length: C }, () => new Float32Array(n));
  for (let i = 0; i < n; i++) for (let c = 0; c < C; c++) out[c][i] = data[i * C + c];
  return out;
}
