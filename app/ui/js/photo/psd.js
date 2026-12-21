// Reads Photoshop .psd files: 8-bit RGB or greyscale layers with blend modes, opacity, clipping, masks and
// group visibility. Text and adjustment layers arrive as their stored pixels.

import { Doc, newLayer } from "./doc.js";
import { canvas, ctx } from "./imaging.js";

const BLEND = {
  norm: "source-over", dark: "darken", "mul ": "multiply", idiv: "color-burn", lite: "lighten", scrn: "screen",
  "div ": "color-dodge", lddg: "lighter", over: "overlay", sLit: "soft-light", hLit: "hard-light",
  diff: "difference", smud: "exclusion", "hue ": "hue", "sat ": "saturation", colr: "color", "lum ": "luminosity",
};

const MAX_SIDE = 30000, MAX_PIXELS = 1 << 28;

class Reader {
  constructor(bytes) {
    this.b = bytes;
    this.v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    this.at = 0;
  }
  need(n) { if (n < 0 || this.at + n > this.b.length) throw new Error("The PSD file is truncated."); }
  u8() { this.need(1); return this.b[this.at++]; }
  u16() { this.need(2); const x = this.v.getUint16(this.at); this.at += 2; return x; }
  i16() { this.need(2); const x = this.v.getInt16(this.at); this.at += 2; return x; }
  u32() { this.need(4); const x = this.v.getUint32(this.at); this.at += 4; return x; }
  i32() { this.need(4); const x = this.v.getInt32(this.at); this.at += 4; return x; }
  take(n) { this.need(n); const s = this.b.subarray(this.at, this.at + n); this.at += n; return s; }
  skip(n) { this.need(n); this.at += n; }
  str(n) { return String.fromCharCode(...this.take(n)); }
}

function unpackBits(src, out, from, length) {
  let i = 0, o = from;
  const end = from + length;
  while (i < src.length && o < end) {
    const n = src[i++];
    if (n < 128) {
      const run = Math.min(n + 1, end - o);
      out.set(src.subarray(i, i + run), o);
      i += n + 1;
      o += run;
    } else if (n > 128) {
      const run = Math.min(257 - n, end - o);
      out.fill(src[i++], o, o + run);
      o += run;
    }
  }
}

// One channel's pixels; `rows` are the RLE row lengths when they were read ahead (the merged image).
function plane(r, w, h, method, rows) {
  const out = new Uint8Array(w * h);
  if (method === 0) out.set(r.take(w * h));
  else if (method === 1) {
    const lengths = rows || Array.from({ length: h }, () => r.u16());
    for (let y = 0; y < h; y++) unpackBits(r.take(lengths[y]), out, y * w, w);
  } else throw new Error("This PSD uses ZIP-compressed channels, which are not read yet.");
  return out;
}

function rgbaCanvas(w, h, planes, grey) {
  const img = new ImageData(w, h), d = img.data;
  const red = planes[0], green = grey ? red : planes[1], blue = grey ? red : planes[2], alpha = planes[-1];
  for (let i = 0, p = 0; i < w * h; i++, p += 4) {
    d[p] = red ? red[i] : 0;
    d[p + 1] = green ? green[i] : 0;
    d[p + 2] = blue ? blue[i] : 0;
    d[p + 3] = alpha ? alpha[i] : 255;
  }
  const c = canvas(w, h);
  ctx(c).putImageData(img, 0, 0);
  return c;
}

function checkSize(w, h) {
  if (w < 0 || h < 0 || w > MAX_SIDE || h > MAX_SIDE || w * h > MAX_PIXELS) throw new Error("The PSD has an image that is too large.");
}

function readRecord(r) {
  const top = r.i32(), left = r.i32(), bottom = r.i32(), right = r.i32();
  checkSize(right - left, bottom - top);
  const channels = Array.from({ length: r.u16() }, () => ({ id: r.i16(), length: r.u32() }));
  r.skip(4);
  const blend = r.str(4), opacity = r.u8() / 255, clip = r.u8() === 1, flags = r.u8();
  r.skip(1);
  const extra = r.u32(), end = r.at + extra;
  let mask = null;
  const maskLength = r.u32(), maskEnd = r.at + maskLength;
  if (maskLength >= 18) {
    mask = { top: r.i32(), left: r.i32(), bottom: r.i32(), right: r.i32(), fill: r.u8(), off: !!(r.u8() & 2) };
    checkSize(mask.right - mask.left, mask.bottom - mask.top);
  }
  r.at = maskEnd;
  // colour mode data
  r.skip(r.u32());
  const nameLength = r.u8();
  let name = new TextDecoder("latin1").decode(r.take(nameLength));
  r.skip((4 - ((nameLength + 1) % 4)) % 4);
  let section = 0;
  while (r.at + 12 <= end) {
    r.skip(4);
    const key = r.str(4), length = r.u32(), next = r.at + length + (length & 1);
    if (key === "luni" && length >= 4) name = Array.from({ length: Math.min(r.u32(), (length - 4) / 2) }, () => String.fromCharCode(r.u16())).join("").replace(/\0+$/, "");
    if (key === "lsct" && length >= 4) section = r.u32();
    r.at = next;
  }
  r.at = end;
  return { top, left, width: right - left, height: bottom - top, channels, blend, opacity, clip, hidden: !!(flags & 2), name, mask, section };
}

export function readPsd(bytes, fileName) {
  const r = new Reader(bytes);
  if (r.str(4) !== "8BPS") throw new Error("This is not a PSD file.");
  if (r.u16() !== 1) throw new Error("Large document (.psb) files are not read yet.");
  r.skip(6);
  const channelCount = r.u16(), height = r.u32(), width = r.u32(), depth = r.u16(), mode = r.u16();
  checkSize(width, height);
  if (depth !== 8 || (mode !== 3 && mode !== 1)) throw new Error("Only 8-bit RGB and greyscale PSD files are read.");
  const grey = mode === 1;
  // image resources
  r.skip(r.u32());
  r.skip(r.u32());
  const maskSectionLength = r.u32(), maskSectionEnd = r.at + maskSectionLength;
  const records = [];
  if (maskSectionLength >= 6 && r.u32() >= 2) {
    const count = Math.abs(r.i16());
    for (let i = 0; i < count; i++) records.push(readRecord(r));
    for (const rec of records) {
      rec.planes = {};
      for (const ch of rec.channels) {
        const next = r.at + ch.length;
        const isMask = ch.id === -2;
        const w = isMask && rec.mask ? rec.mask.right - rec.mask.left : rec.width;
        const h = isMask && rec.mask ? rec.mask.bottom - rec.mask.top : rec.height;
        if (ch.id >= -2 && ch.length >= 2 && w > 0 && h > 0) rec.planes[ch.id] = plane(r, w, h, r.u16());
        r.at = next;
      }
    }
  }

  const doc = new Doc(width, height, fileName);
  // Records run bottom to top; a group is a closing divider (3), its layers, then the folder record (1 or 2).
  const open = [];
  for (const rec of records) {
    if (rec.section === 3) { open.push(doc.layers.length); continue; }
    if (rec.section === 1 || rec.section === 2) {
      for (const l of doc.layers.slice(open.pop() ?? doc.layers.length)) {
        l.visible = l.visible && !rec.hidden;
        l.opacity *= rec.opacity;
        l.name = `${rec.name} / ${l.name}`;
      }
      continue;
    }
    const empty = rec.width <= 0 || rec.height <= 0;
    const layer = newLayer({
      name: rec.name || "Layer",
      canvas: empty ? canvas(1, 1) : rgbaCanvas(rec.width, rec.height, rec.planes, grey),
      x: rec.left, y: rec.top,
      visible: !rec.hidden, opacity: rec.opacity, clip: rec.clip,
      blend: BLEND[rec.blend] || "source-over",
    });
    const m = rec.mask, values = rec.planes[-2];
    if (m && values) {
      const mask = canvas(width, height), g = ctx(mask);
      g.fillStyle = `rgb(${m.fill},${m.fill},${m.fill})`;
      g.fillRect(0, 0, width, height);
      g.putImageData(new ImageData(Uint8ClampedArray.from({ length: values.length * 4 }, (_, i) => (i % 4 === 3 ? 255 : values[i >> 2])), m.right - m.left, m.bottom - m.top), m.left, m.top);
      layer.mask = mask;
      layer.maskOn = !m.off;
    }
    doc.layers.push(layer);
  }

  if (!doc.layers.length) {
    // A flat file keeps only the merged image: planar, with all RLE row lengths first.
    r.at = maskSectionEnd;
    const method = r.u16();
    const rows = method === 1 ? Array.from({ length: height * channelCount }, () => r.u16()) : null;
    const planes = {};
    const colours = grey ? 1 : 3;
    for (let c = 0; c < Math.min(channelCount, colours + 1); c++) planes[c === colours ? -1 : c] = plane(r, width, height, method, rows && rows.slice(c * height, (c + 1) * height));
    doc.layers.push(newLayer({ name: "Background", canvas: rgbaCanvas(width, height, planes, grey) }));
  }
  doc.activeId = doc.layers[doc.layers.length - 1].id;
  doc.history("Open", true);
  return doc;
}
