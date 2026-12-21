// Pixel algorithms for the photo editor. Everything works on ImageData
// (RGBA, straight alpha) or canvases; no DOM beyond canvas creation.

export function canvas(w, h) {
  const c = document.createElement("canvas");
  c.width = Math.max(1, Math.round(w));
  c.height = Math.max(1, Math.round(h));
  return c;
}

export function ctx(c) {
  return c.getContext("2d", { willReadFrequently: true });
}

export function cloneCanvas(src) {
  const c = canvas(src.width, src.height);
  ctx(c).drawImage(src, 0, 0);
  return c;
}

export function pixels(c) {
  return ctx(c).getImageData(0, 0, c.width, c.height);
}

export function fromImageData(img) {
  const c = canvas(img.width, img.height);
  ctx(c).putImageData(img, 0, 0);
  return c;
}

const clamp8 = (v) => (v < 0 ? 0 : v > 255 ? 255 : v);

// --- colour helpers --------------------------------------------------------------
export function luminance(r, g, b) {
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function rgb2hsl(r, g, b) {
  r /= 255, g /= 255, b /= 255;
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
  let h = 0, s = 0;
  const l = (mx + mn) / 2;
  const d = mx - mn;
  if (d) {
    s = l > 0.5 ? d / (2 - mx - mn) : d / (mx + mn);
    h = mx === r ? (g - b) / d + (g < b ? 6 : 0) : mx === g ? (b - r) / d + 2 : (r - g) / d + 4;
    h /= 6;
  }
  return [h, s, l];
}

function hue2rgb(p, q, t) {
  if (t < 0) t += 1;
  if (t > 1) t -= 1;
  if (t < 1 / 6) return p + (q - p) * 6 * t;
  if (t < 1 / 2) return q;
  if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
  return p;
}

function hsl2rgb(h, s, l) {
  if (!s) return [l * 255, l * 255, l * 255];
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s, p = 2 * l - q;
  return [hue2rgb(p, q, h + 1 / 3) * 255, hue2rgb(p, q, h) * 255, hue2rgb(p, q, h - 1 / 3) * 255];
}

// --- adjustments (all return new ImageData) -----------------------------------------
function mapRGB(img, fn) {
  const out = new ImageData(new Uint8ClampedArray(img.data), img.width, img.height);
  const d = out.data;
  for (let i = 0; i < d.length; i += 4) {
    if (!d[i + 3]) continue;
    const r = fn(d[i], d[i + 1], d[i + 2]);
    d[i] = r[0];
    d[i + 1] = r[1];
    d[i + 2] = r[2];
  }
  return out;
}

function applyLut(img, lr, lg = lr, lb = lr) {
  const out = new ImageData(new Uint8ClampedArray(img.data), img.width, img.height);
  const d = out.data;
  for (let i = 0; i < d.length; i += 4) {
    d[i] = lr[d[i]];
    d[i + 1] = lg[d[i + 1]];
    d[i + 2] = lb[d[i + 2]];
  }
  return out;
}

function lut(fn) {
  const t = new Uint8ClampedArray(256);
  for (let i = 0; i < 256; i++) t[i] = clamp8(Math.round(fn(i)));
  return t;
}

// Monotone cubic (Fritsch-Carlson) through points [[x,y]] in 0..255.
export function curveLut(points) {
  const p = [...points].sort((a, b) => a[0] - b[0]);
  if (p.length < 2) return lut((x) => x);
  const n = p.length, dx = [], m = [], t = [];
  for (let i = 0; i < n - 1; i++) {
    dx[i] = p[i + 1][0] - p[i][0] || 1e-6;
    m[i] = (p[i + 1][1] - p[i][1]) / dx[i];
  }
  t[0] = m[0];
  t[n - 1] = m[n - 2];
  for (let i = 1; i < n - 1; i++) t[i] = m[i - 1] * m[i] <= 0 ? 0 : (m[i - 1] + m[i]) / 2;
  for (let i = 0; i < n - 1; i++) {
    if (!m[i]) { t[i] = t[i + 1] = 0; continue; }
    const a = t[i] / m[i], b = t[i + 1] / m[i], s = a * a + b * b;
    if (s > 9) { const k = 3 / Math.sqrt(s); t[i] = k * a * m[i]; t[i + 1] = k * b * m[i]; }
  }
  return lut((x) => {
    if (x <= p[0][0]) return p[0][1];
    if (x >= p[n - 1][0]) return p[n - 1][1];
    let i = 0;
    while (x > p[i + 1][0]) i++;
    const h = dx[i], u = (x - p[i][0]) / h, u2 = u * u, u3 = u2 * u;
    return (2 * u3 - 3 * u2 + 1) * p[i][1] + (u3 - 2 * u2 + u) * h * t[i] + (-2 * u3 + 3 * u2) * p[i + 1][1] + (u3 - u2) * h * t[i + 1];
  });
}

export const ADJUSTMENTS = {
  brightnessContrast: {
    label: "Brightness/Contrast",
    params: [{ key: "brightness", label: "Brightness", min: -150, max: 150, value: 0 }, { key: "contrast", label: "Contrast", min: -100, max: 100, value: 0 }],
    apply: (img, { brightness, contrast }) => {
      const c = contrast >= 0 ? 1 + contrast / 50 : 1 + contrast / 100;
      return applyLut(img, lut((x) => (x - 127.5) * c + 127.5 + brightness));
    },
  },
  levels: {
    label: "Levels",
    params: [
      { key: "channel", label: "Channel", type: "select", options: ["RGB", "Red", "Green", "Blue"], value: "RGB" },
      { key: "inBlack", label: "Input black", min: 0, max: 253, value: 0 },
      { key: "gamma", label: "Gamma", min: 0.1, max: 9.99, step: 0.01, value: 1 },
      { key: "inWhite", label: "Input white", min: 2, max: 255, value: 255 },
      { key: "outBlack", label: "Output black", min: 0, max: 255, value: 0 },
      { key: "outWhite", label: "Output white", min: 0, max: 255, value: 255 },
    ],
    histogram: true,
    apply: (img, p) => {
      const t = lut((x) => {
        const v = Math.min(1, Math.max(0, (x - p.inBlack) / Math.max(1, p.inWhite - p.inBlack)));
        return p.outBlack + Math.pow(v, 1 / p.gamma) * (p.outWhite - p.outBlack);
      });
      const id = lut((x) => x);
      return p.channel === "Red" ? applyLut(img, t, id, id) : p.channel === "Green" ? applyLut(img, id, t, id) : p.channel === "Blue" ? applyLut(img, id, id, t) : applyLut(img, t);
    },
  },
  curves: {
    label: "Curves",
    params: [{ key: "curves", type: "curves", value: { rgb: [[0, 0], [255, 255]], r: [[0, 0], [255, 255]], g: [[0, 0], [255, 255]], b: [[0, 0], [255, 255]] } }],
    apply: (img, { curves }) => {
      const m = curveLut(curves.rgb);
      const r = curveLut(curves.r), g = curveLut(curves.g), b = curveLut(curves.b);
      return applyLut(img, lut((x) => r[m[x]]), lut((x) => g[m[x]]), lut((x) => b[m[x]]));
    },
  },
  exposure: {
    label: "Exposure",
    params: [{ key: "exposure", label: "Exposure", min: -5, max: 5, step: 0.01, value: 0 }, { key: "offset", label: "Offset", min: -0.5, max: 0.5, step: 0.001, value: 0 }, { key: "gamma", label: "Gamma", min: 0.1, max: 9.99, step: 0.01, value: 1 }],
    apply: (img, { exposure, offset, gamma }) => {
      const k = Math.pow(2, exposure);
      return applyLut(img, lut((x) => {
        const lin = Math.pow(x / 255, 2.2) * k + offset;
        return Math.pow(Math.max(0, lin), 1 / 2.2 / gamma) * 255;
      }));
    },
  },
  vibrance: {
    label: "Vibrance",
    params: [{ key: "vibrance", label: "Vibrance", min: -100, max: 100, value: 0 }, { key: "saturation", label: "Saturation", min: -100, max: 100, value: 0 }],
    apply: (img, { vibrance, saturation }) => mapRGB(img, (r, g, b) => {
      const l = luminance(r, g, b);
      const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
      const sat = mx ? (mx - mn) / mx : 0;
      const k = 1 + saturation / 100 + (vibrance / 100) * (1 - sat);
      return [clamp8(l + (r - l) * k), clamp8(l + (g - l) * k), clamp8(l + (b - l) * k)];
    }),
  },
  hueSaturation: {
    label: "Hue/Saturation",
    params: [{ key: "hue", label: "Hue", min: -180, max: 180, value: 0 }, { key: "saturation", label: "Saturation", min: -100, max: 100, value: 0 }, { key: "lightness", label: "Lightness", min: -100, max: 100, value: 0 }, { key: "colorize", label: "Colorize", type: "check", value: false }],
    apply: (img, { hue, saturation, lightness, colorize }) => mapRGB(img, (r, g, b) => {
      let [h, s, l] = rgb2hsl(r, g, b);
      if (colorize) { h = ((hue + 180) / 360); s = Math.max(0, (saturation + 100) / 200); }
      else { h = (h + hue / 360 + 1) % 1; s = Math.max(0, Math.min(1, s * (1 + saturation / 100))); }
      l = lightness >= 0 ? l + (1 - l) * lightness / 100 : l * (1 + lightness / 100);
      return hsl2rgb(h, s, l);
    }),
  },
  colorBalance: {
    label: "Color Balance",
    params: ["shadows", "midtones", "highlights"].flatMap((t) => [
      { key: t + "CR", label: t[0].toUpperCase() + t.slice(1) + " cyan–red", min: -100, max: 100, value: 0 },
      { key: t + "MG", label: "magenta–green", min: -100, max: 100, value: 0 },
      { key: t + "YB", label: "yellow–blue", min: -100, max: 100, value: 0 },
    ]).concat([{ key: "preserve", label: "Preserve luminosity", type: "check", value: true }]),
    apply: (img, p) => mapRGB(img, (r, g, b) => {
      const l = luminance(r, g, b) / 255;
      const w = { shadows: Math.max(0, 1 - l * 3) , midtones: 1 - Math.abs(l - 0.5) * 2, highlights: Math.max(0, l * 3 - 2) };
      let dr = 0, dg = 0, db = 0;
      for (const t of ["shadows", "midtones", "highlights"]) {
        dr += p[t + "CR"] * w[t] * 0.6; dg += p[t + "MG"] * w[t] * 0.6; db += p[t + "YB"] * w[t] * 0.6;
      }
      let nr = clamp8(r + dr), ng = clamp8(g + dg), nb = clamp8(b + db);
      if (p.preserve) {
        const k = luminance(r, g, b) - luminance(nr, ng, nb);
        nr = clamp8(nr + k); ng = clamp8(ng + k); nb = clamp8(nb + k);
      }
      return [nr, ng, nb];
    }),
  },
  blackWhite: {
    label: "Black & White",
    params: [{ key: "reds", label: "Reds", min: -200, max: 300, value: 40 }, { key: "yellows", label: "Yellows", min: -200, max: 300, value: 60 }, { key: "greens", label: "Greens", min: -200, max: 300, value: 40 }, { key: "cyans", label: "Cyans", min: -200, max: 300, value: 60 }, { key: "blues", label: "Blues", min: -200, max: 300, value: 20 }, { key: "magentas", label: "Magentas", min: -200, max: 300, value: 80 }, { key: "tint", label: "Tint", type: "check", value: false }, { key: "tintColor", label: "Tint colour", type: "color", value: "#e1d3b3" }],
    apply: (img, p) => mapRGB(img, (r, g, b) => {
      const mn = Math.min(r, g, b);
      let rr = r - mn, gg = g - mn, bb = b - mn;
      const parts = [];
      const take = (k, v) => parts.push(v * p[k] / 100);
      const ye = Math.min(rr, gg); take("yellows", ye); rr -= ye; gg -= ye;
      const cy = Math.min(gg, bb); take("cyans", cy); gg -= cy; bb -= cy;
      const ma = Math.min(rr, bb); take("magentas", ma); rr -= ma; bb -= ma;
      take("reds", rr); take("greens", gg); take("blues", bb);
      const gray = clamp8(mn + parts.reduce((a, v) => a + v, 0));
      if (!p.tint) return [gray, gray, gray];
      const [tr, tg, tb] = [1, 3, 5].map((i) => parseInt(p.tintColor.slice(i, i + 2), 16));
      return [gray * tr / 255 * 1.1, gray * tg / 255 * 1.1, gray * tb / 255 * 1.1].map(clamp8);
    }),
  },
  photoFilter: {
    label: "Photo Filter",
    params: [{ key: "color", label: "Filter", type: "color", value: "#ec8a00" }, { key: "density", label: "Density", min: 0, max: 100, value: 25 }, { key: "preserve", label: "Preserve luminosity", type: "check", value: true }],
    apply: (img, p) => {
      const [fr, fg, fb] = [1, 3, 5].map((i) => parseInt(p.color.slice(i, i + 2), 16));
      const d = p.density / 100;
      return mapRGB(img, (r, g, b) => {
        let nr = r * (1 - d) + (r * fr / 255) * d, ng = g * (1 - d) + (g * fg / 255) * d, nb = b * (1 - d) + (b * fb / 255) * d;
        if (p.preserve) { const k = luminance(r, g, b) - luminance(nr, ng, nb); nr += k; ng += k; nb += k; }
        return [clamp8(nr), clamp8(ng), clamp8(nb)];
      });
    },
  },
  invert: { label: "Invert", params: [], apply: (img) => applyLut(img, lut((x) => 255 - x)) },
  posterize: { label: "Posterize", params: [{ key: "levels", label: "Levels", min: 2, max: 255, value: 4 }], apply: (img, { levels }) => applyLut(img, lut((x) => Math.round(Math.round((x / 255) * (levels - 1)) * 255 / (levels - 1)))) },
  threshold: { label: "Threshold", params: [{ key: "level", label: "Threshold level", min: 1, max: 255, value: 128 }], histogram: true, apply: (img, { level }) => mapRGB(img, (r, g, b) => { const v = luminance(r, g, b) >= level ? 255 : 0; return [v, v, v]; }) },
  gradientMap: {
    label: "Gradient Map",
    params: [{ key: "from", label: "Shadows", type: "color", value: "#000000" }, { key: "to", label: "Highlights", type: "color", value: "#ffffff" }, { key: "reverse", label: "Reverse", type: "check", value: false }],
    apply: (img, p) => {
      let a = [1, 3, 5].map((i) => parseInt(p.from.slice(i, i + 2), 16)), b = [1, 3, 5].map((i) => parseInt(p.to.slice(i, i + 2), 16));
      if (p.reverse) [a, b] = [b, a];
      return mapRGB(img, (r, g, bb) => { const t = luminance(r, g, bb) / 255; return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t]; });
    },
  },
  shadowsHighlights: {
    label: "Shadows/Highlights",
    params: [{ key: "shadows", label: "Shadows", min: 0, max: 100, value: 35 }, { key: "highlights", label: "Highlights", min: 0, max: 100, value: 0 }, { key: "radius", label: "Radius", min: 1, max: 200, value: 30, unit: " px" }],
    apply: (img, p) => {
      const blurL = gaussianBlur(mapRGB(img, (r, g, b) => { const l = luminance(r, g, b); return [l, l, l]; }), p.radius);
      const out = new ImageData(new Uint8ClampedArray(img.data), img.width, img.height);
      const d = out.data, bl = blurL.data;
      for (let i = 0; i < d.length; i += 4) {
        const l = bl[i] / 255;
        const lift = (p.shadows / 100) * Math.pow(1 - l, 2) * 1.2;
        const drop = (p.highlights / 100) * Math.pow(l, 2) * 0.9;
        const k = 1 + lift - drop;
        d[i] = clamp8(d[i] * k + lift * 30); d[i + 1] = clamp8(d[i + 1] * k + lift * 30); d[i + 2] = clamp8(d[i + 2] * k + lift * 30);
      }
      return out;
    },
  },
  desaturate: { label: "Desaturate", params: [], apply: (img) => mapRGB(img, (r, g, b) => { const l = luminance(r, g, b); return [l, l, l]; }) },
};

// Auto Tone / Auto Contrast / Auto Color: per-channel or joint 0.1% clipping.
export function autoLevels(img, perChannel) {
  const hist = histogram(img);
  const cut = (h) => {
    const total = h.reduce((a, b) => a + b, 0), clip = total * 0.001;
    let lo = 0, hi = 255, acc = 0;
    while (lo < 255 && (acc += h[lo]) <= clip) lo++;
    acc = 0;
    while (hi > 0 && (acc += h[hi]) <= clip) hi--;
    return [lo, Math.max(lo + 1, hi)];
  };
  const make = ([lo, hi]) => lut((x) => ((x - lo) * 255) / (hi - lo));
  if (perChannel) return applyLut(img, make(cut(hist.r)), make(cut(hist.g)), make(cut(hist.b)));
  return applyLut(img, make(cut(hist.l)));
}

export function equalize(img) {
  const h = histogram(img).l;
  const total = h.reduce((a, b) => a + b, 0) || 1;
  const cdf = [];
  let acc = 0;
  for (let i = 0; i < 256; i++) cdf[i] = (acc += h[i]);
  const t = lut((x) => (cdf[x] / total) * 255);
  return applyLut(img, t);
}

export function histogram(img) {
  const r = new Array(256).fill(0), g = new Array(256).fill(0), b = new Array(256).fill(0), l = new Array(256).fill(0);
  const d = img.data;
  const step = d.length > 16e6 ? 16 : 4;
  for (let i = 0; i < d.length; i += step) {
    if (!d[i + 3]) continue;
    r[d[i]]++; g[d[i + 1]]++; b[d[i + 2]]++;
    l[Math.round(luminance(d[i], d[i + 1], d[i + 2]))]++;
  }
  return { r, g, b, l };
}

// --- filters -------------------------------------------------------------------------
// Separable blur via three box passes (≈ Gaussian), alpha-aware.
export function gaussianBlur(img, radius) {
  if (radius < 0.5) return new ImageData(new Uint8ClampedArray(img.data), img.width, img.height);
  const w = img.width, h = img.height;
  const sigma = radius / 2;
  const sizes = boxesForGauss(sigma, 3);
  // Premultiply so transparent pixels do not bleed colour.
  let a = new Float32Array(img.data.length);
  const src = img.data;
  for (let i = 0; i < src.length; i += 4) {
    const al = src[i + 3] / 255;
    a[i] = src[i] * al; a[i + 1] = src[i + 1] * al; a[i + 2] = src[i + 2] * al; a[i + 3] = src[i + 3];
  }
  let b = new Float32Array(a.length);
  for (const s of sizes) {
    const r = (s - 1) / 2;
    boxH(a, b, w, h, r);
    boxV(b, a, w, h, r);
  }
  const out = new ImageData(w, h);
  const d = out.data;
  for (let i = 0; i < d.length; i += 4) {
    const al = a[i + 3];
    const k = al > 0 ? 255 / al : 0;
    d[i] = a[i] * k; d[i + 1] = a[i + 1] * k; d[i + 2] = a[i + 2] * k; d[i + 3] = al;
  }
  return out;
}

function boxesForGauss(sigma, n) {
  const wIdeal = Math.sqrt((12 * sigma * sigma) / n + 1);
  let wl = Math.floor(wIdeal);
  if (wl % 2 === 0) wl--;
  const wu = wl + 2;
  const m = Math.round((12 * sigma * sigma - n * wl * wl - 4 * n * wl - 3 * n) / (-4 * wl - 4));
  return Array.from({ length: n }, (_, i) => (i < m ? wl : wu));
}

function boxH(src, dst, w, h, r) {
  const iarr = 1 / (r + r + 1);
  for (let y = 0; y < h; y++) {
    for (let c = 0; c < 4; c++) {
      const row = y * w * 4 + c;
      let acc = 0;
      for (let x = -r - 1; x < r; x++) acc += src[row + Math.min(w - 1, Math.max(0, x)) * 4];
      for (let x = 0; x < w; x++) {
        acc += src[row + Math.min(w - 1, x + r) * 4] - src[row + Math.max(0, x - r - 1) * 4];
        dst[row + x * 4] = acc * iarr;
      }
    }
  }
}

function boxV(src, dst, w, h, r) {
  const iarr = 1 / (r + r + 1);
  for (let x = 0; x < w; x++) {
    for (let c = 0; c < 4; c++) {
      const col = x * 4 + c;
      let acc = 0;
      for (let y = -r - 1; y < r; y++) acc += src[col + Math.min(h - 1, Math.max(0, y)) * w * 4];
      for (let y = 0; y < h; y++) {
        acc += src[col + Math.min(h - 1, y + r) * w * 4] - src[col + Math.max(0, y - r - 1) * w * 4];
        dst[col + y * w * 4] = acc * iarr;
      }
    }
  }
}

function convolve(img, kernel, size, opts = {}) {
  const w = img.width, h = img.height, half = size >> 1;
  const s = img.data;
  const out = new ImageData(w, h);
  const d = out.data;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let r = 0, g = 0, b = 0;
      for (let ky = 0; ky < size; ky++) {
        const yy = Math.min(h - 1, Math.max(0, y + ky - half));
        for (let kx = 0; kx < size; kx++) {
          const xx = Math.min(w - 1, Math.max(0, x + kx - half));
          const k = kernel[ky * size + kx];
          const i = (yy * w + xx) * 4;
          r += s[i] * k; g += s[i + 1] * k; b += s[i + 2] * k;
        }
      }
      const o = (y * w + x) * 4;
      const bias = opts.bias || 0;
      d[o] = r + bias; d[o + 1] = g + bias; d[o + 2] = b + bias; d[o + 3] = s[o + 3];
    }
  }
  return out;
}

export function unsharp(img, amount, radius, threshold) {
  const blur = gaussianBlur(img, radius);
  const out = new ImageData(new Uint8ClampedArray(img.data), img.width, img.height);
  const d = out.data, b = blur.data, s = img.data;
  const k = amount / 100;
  for (let i = 0; i < d.length; i += 4) {
    for (let c = 0; c < 3; c++) {
      const diff = s[i + c] - b[i + c];
      if (Math.abs(diff) >= threshold) d[i + c] = s[i + c] + diff * k;
    }
  }
  return out;
}

export function motionBlur(img, angle, distance) {
  const w = img.width, h = img.height, s = img.data;
  const out = new ImageData(w, h), d = out.data;
  const dx = Math.cos((angle * Math.PI) / 180), dy = -Math.sin((angle * Math.PI) / 180);
  const n = Math.max(1, Math.round(distance));
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let r = 0, g = 0, b = 0, a = 0;
    for (let k = -n; k <= n; k++) {
      const xx = Math.min(w - 1, Math.max(0, Math.round(x + dx * k))), yy = Math.min(h - 1, Math.max(0, Math.round(y + dy * k)));
      const i = (yy * w + xx) * 4;
      r += s[i]; g += s[i + 1]; b += s[i + 2]; a += s[i + 3];
    }
    const o = (y * w + x) * 4, c = 2 * n + 1;
    d[o] = r / c; d[o + 1] = g / c; d[o + 2] = b / c; d[o + 3] = a / c;
  }
  return out;
}

export function addNoise(img, amount, mono, gaussian) {
  const out = new ImageData(new Uint8ClampedArray(img.data), img.width, img.height);
  const d = out.data;
  const rnd = gaussian ? () => (Math.random() + Math.random() + Math.random() - 1.5) * 1.15 : () => Math.random() * 2 - 1;
  for (let i = 0; i < d.length; i += 4) {
    if (mono) {
      const n = rnd() * amount * 2.55;
      d[i] += n; d[i + 1] += n; d[i + 2] += n;
    } else {
      d[i] += rnd() * amount * 2.55; d[i + 1] += rnd() * amount * 2.55; d[i + 2] += rnd() * amount * 2.55;
    }
  }
  return out;
}

export function median(img, radius) {
  const w = img.width, h = img.height, s = img.data;
  const out = new ImageData(new Uint8ClampedArray(s), w, h), d = out.data;
  const r = Math.max(1, Math.round(radius));
  const hist = [new Uint16Array(256), new Uint16Array(256), new Uint16Array(256)];
  for (let y = 0; y < h; y++) {
    hist.forEach((hh) => hh.fill(0));
    let count = 0;
    const add = (x, sign) => {
      if (x < 0 || x >= w) return;
      for (let yy = Math.max(0, y - r); yy <= Math.min(h - 1, y + r); yy++) {
        const i = (yy * w + x) * 4;
        hist[0][s[i]] += sign; hist[1][s[i + 1]] += sign; hist[2][s[i + 2]] += sign;
        count += sign;
      }
    };
    for (let x = -r; x < r; x++) add(x, 1);
    for (let x = 0; x < w; x++) {
      add(x + r, 1);
      add(x - r - 1, -1);
      const half = count / 2;
      for (let c = 0; c < 3; c++) {
        let acc = 0, v = 0;
        while (v < 255 && (acc += hist[c][v]) < half) v++;
        d[(y * w + x) * 4 + c] = v;
      }
    }
  }
  return out;
}

export function emboss(img, angle, height) {
  const a = (angle * Math.PI) / 180, dx = Math.cos(a), dy = -Math.sin(a);
  const k = [-dx - dy, -dy, dx - dy, -dx, 0, dx, -dx + dy, dy, dx + dy].map((v) => v * height / 2);
  const gray = mapRGB(img, (r, g, b) => { const l = luminance(r, g, b); return [l, l, l]; });
  return convolve(gray, k, 3, { bias: 128 });
}

export function findEdges(img) {
  const w = img.width, h = img.height, s = img.data;
  const out = new ImageData(w, h), d = out.data;
  const L = (x, y) => { const i = (Math.min(h - 1, Math.max(0, y)) * w + Math.min(w - 1, Math.max(0, x))) * 4; return [s[i], s[i + 1], s[i + 2]]; };
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const o = (y * w + x) * 4;
    for (let c = 0; c < 3; c++) {
      const gx = -L(x - 1, y - 1)[c] - 2 * L(x - 1, y)[c] - L(x - 1, y + 1)[c] + L(x + 1, y - 1)[c] + 2 * L(x + 1, y)[c] + L(x + 1, y + 1)[c];
      const gy = -L(x - 1, y - 1)[c] - 2 * L(x, y - 1)[c] - L(x + 1, y - 1)[c] + L(x - 1, y + 1)[c] + 2 * L(x, y + 1)[c] + L(x + 1, y + 1)[c];
      d[o + c] = 255 - Math.min(255, Math.hypot(gx, gy) / 2);
    }
    d[o + 3] = s[o + 3];
  }
  return out;
}

export function pixelate(img, size) {
  const w = img.width, h = img.height, s = img.data;
  const out = new ImageData(w, h), d = out.data;
  size = Math.max(2, Math.round(size));
  for (let by = 0; by < h; by += size) for (let bx = 0; bx < w; bx += size) {
    let r = 0, g = 0, b = 0, a = 0, n = 0;
    for (let y = by; y < Math.min(h, by + size); y++) for (let x = bx; x < Math.min(w, bx + size); x++) {
      const i = (y * w + x) * 4; r += s[i]; g += s[i + 1]; b += s[i + 2]; a += s[i + 3]; n++;
    }
    for (let y = by; y < Math.min(h, by + size); y++) for (let x = bx; x < Math.min(w, bx + size); x++) {
      const i = (y * w + x) * 4; d[i] = r / n; d[i + 1] = g / n; d[i + 2] = b / n; d[i + 3] = a / n;
    }
  }
  return out;
}

export function highPass(img, radius) {
  const b = gaussianBlur(img, radius);
  const out = new ImageData(new Uint8ClampedArray(img.data), img.width, img.height);
  const d = out.data, s = img.data, bd = b.data;
  for (let i = 0; i < d.length; i += 4) for (let c = 0; c < 3; c++) d[i + c] = 128 + s[i + c] - bd[i + c];
  return out;
}

// Sample with bilinear interpolation (edge clamp).
function sampler(img) {
  const w = img.width, h = img.height, s = img.data;
  return (x, y, out, o) => {
    x = Math.min(w - 1, Math.max(0, x)); y = Math.min(h - 1, Math.max(0, y));
    const x0 = Math.floor(x), y0 = Math.floor(y), x1 = Math.min(w - 1, x0 + 1), y1 = Math.min(h - 1, y0 + 1);
    const fx = x - x0, fy = y - y0;
    for (let c = 0; c < 4; c++) {
      const a = s[(y0 * w + x0) * 4 + c], b = s[(y0 * w + x1) * 4 + c], cc = s[(y1 * w + x0) * 4 + c], dd = s[(y1 * w + x1) * 4 + c];
      out[o + c] = (a * (1 - fx) + b * fx) * (1 - fy) + (cc * (1 - fx) + dd * fx) * fy;
    }
  };
}

function distort(img, fn) {
  const w = img.width, h = img.height;
  const out = new ImageData(w, h);
  const sample = sampler(img);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const [sx, sy] = fn(x, y);
    sample(sx, sy, out.data, (y * w + x) * 4);
  }
  return out;
}

export function twirl(img, angle) {
  const cx = img.width / 2, cy = img.height / 2, R = Math.min(cx, cy);
  return distort(img, (x, y) => {
    const dx = x - cx, dy = y - cy, r = Math.hypot(dx, dy);
    if (r >= R) return [x, y];
    const a = Math.atan2(dy, dx) + ((angle * Math.PI) / 180) * (1 - r / R);
    return [cx + r * Math.cos(a), cy + r * Math.sin(a)];
  });
}

export function ripple(img, amount, size) {
  const wl = Math.max(4, size);
  return distort(img, (x, y) => [x + Math.sin((y / wl) * Math.PI * 2) * amount, y + Math.sin((x / wl) * Math.PI * 2) * amount]);
}

export function spherize(img, amount) {
  const cx = img.width / 2, cy = img.height / 2, R = Math.min(cx, cy);
  const k = amount / 100;
  return distort(img, (x, y) => {
    const dx = (x - cx) / R, dy = (y - cy) / R, r = Math.hypot(dx, dy);
    if (r >= 1 || !r) return [x, y];
    const nr = k >= 0 ? Math.pow(r, 1 + k) : Math.pow(r, 1 / (1 - k));
    return [cx + (dx / r) * nr * R, cy + (dy / r) * nr * R];
  });
}

export function vignette(img, amount, midpoint) {
  const w = img.width, h = img.height;
  const out = new ImageData(new Uint8ClampedArray(img.data), w, h), d = out.data;
  const cx = w / 2, cy = h / 2, R = Math.hypot(cx, cy);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const t = Math.hypot(x - cx, y - cy) / R;
    const f = 1 - (amount / 100) * Math.pow(Math.max(0, (t - midpoint / 100) / (1 - midpoint / 100)), 2);
    const i = (y * w + x) * 4;
    d[i] *= f; d[i + 1] *= f; d[i + 2] *= f;
  }
  return out;
}

export function clouds(w, h, c1, c2, scale = 1) {
  const out = new ImageData(w, h), d = out.data;
  const perm = new Uint8Array(512);
  const p = [...Array(256).keys()].sort(() => Math.random() - 0.5);
  for (let i = 0; i < 512; i++) perm[i] = p[i & 255];
  const fade = (t) => t * t * t * (t * (t * 6 - 15) + 10);
  const grad = (h2, x, y) => ((h2 & 1) ? -x : x) + ((h2 & 2) ? -y : y);
  const noise = (x, y) => {
    const X = Math.floor(x) & 255, Y = Math.floor(y) & 255;
    x -= Math.floor(x); y -= Math.floor(y);
    const u = fade(x), v = fade(y), A = perm[X] + Y, B = perm[X + 1] + Y;
    const l1 = grad(perm[A], x, y) * (1 - u) + grad(perm[B], x - 1, y) * u;
    const l2 = grad(perm[A + 1], x, y - 1) * (1 - u) + grad(perm[B + 1], x - 1, y - 1) * u;
    return l1 * (1 - v) + l2 * v;
  };
  const base = 256 / scale;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let v = 0, amp = 1, f = 1 / base, total = 0;
    for (let o = 0; o < 7; o++) { v += noise(x * f, y * f) * amp; total += amp; amp /= 2; f *= 2; }
    const t = Math.min(1, Math.max(0, v / total * 0.9 + 0.5));
    const i = (y * w + x) * 4;
    d[i] = c1[0] + (c2[0] - c1[0]) * t; d[i + 1] = c1[1] + (c2[1] - c1[1]) * t; d[i + 2] = c1[2] + (c2[2] - c1[2]) * t; d[i + 3] = 255;
  }
  return out;
}

// --- resampling -----------------------------------------------------------------------
// Lanczos-3 (or bicubic / bilinear / nearest) resize of a canvas.
export function resize(src, nw, nh, method = "lanczos") {
  nw = Math.max(1, Math.round(nw)); nh = Math.max(1, Math.round(nh));
  if (method === "nearest" || method === "bilinear") {
    const c = canvas(nw, nh), g = ctx(c);
    g.imageSmoothingEnabled = method !== "nearest";
    g.imageSmoothingQuality = "high";
    g.drawImage(src, 0, 0, nw, nh);
    return c;
  }
  const img = pixels(src);
  const kernel = method === "bicubic"
    ? { r: 2, f: (x) => { x = Math.abs(x); const a = -0.5; return x <= 1 ? (a + 2) * x ** 3 - (a + 3) * x ** 2 + 1 : x < 2 ? a * x ** 3 - 5 * a * x ** 2 + 8 * a * x - 4 * a : 0; } }
    : { r: 3, f: (x) => { if (!x) return 1; if (Math.abs(x) >= 3) return 0; const px = Math.PI * x; return (3 * Math.sin(px) * Math.sin(px / 3)) / (px * px); } };
  const tmp = resample1d(img.data, img.width, img.height, nw, true, kernel);
  const outData = resample1d(tmp, nw, img.height, nh, false, kernel);
  const out = new ImageData(nw, nh);
  for (let i = 0; i < outData.length; i += 4) {
    const a = outData[i + 3];
    const k = a > 0 ? 255 / a : 0;
    out.data[i] = outData[i] * k; out.data[i + 1] = outData[i + 1] * k; out.data[i + 2] = outData[i + 2] * k; out.data[i + 3] = a;
  }
  return fromImageData(out);
}

function resample1d(src, w, h, n, horizontal, kernel) {
  const len = horizontal ? w : h, other = horizontal ? h : w;
  const scale = n / len, support = kernel.r * Math.max(1, 1 / scale);
  const out = new Float32Array((horizontal ? n * h : w * n) * 4);
  const premul = src instanceof Uint8ClampedArray;
  for (let i = 0; i < n; i++) {
    const center = (i + 0.5) / scale - 0.5;
    const lo = Math.max(0, Math.ceil(center - support)), hi = Math.min(len - 1, Math.floor(center + support));
    const weights = [];
    let total = 0;
    for (let j = lo; j <= hi; j++) { const wgt = kernel.f((j - center) * Math.min(1, scale)); weights.push(wgt); total += wgt; }
    for (let o = 0; o < other; o++) {
      let r = 0, g = 0, b = 0, a = 0;
      for (let j = lo; j <= hi; j++) {
        const wgt = weights[j - lo] / total;
        const si = (horizontal ? o * w + j : j * w + o) * 4;
        const al = src[si + 3];
        const m = premul ? al / 255 : 1;
        r += src[si] * m * wgt; g += src[si + 1] * m * wgt; b += src[si + 2] * m * wgt; a += al * wgt;
      }
      const di = (horizontal ? o * n + i : i * w + o) * 4;
      out[di] = r; out[di + 1] = g; out[di + 2] = b; out[di + 3] = Math.max(0, Math.min(255, a));
    }
  }
  return out;
}

// --- selection masks (alpha in a canvas; 255 = selected) ------------------------------
export function maskFromPath(w, h, drawPath, antialias = true) {
  const c = canvas(w, h), g = ctx(c);
  g.imageSmoothingEnabled = antialias;
  g.fillStyle = "#fff";
  g.beginPath();
  drawPath(g);
  g.fill("evenodd");
  return c;
}

// Combine masks: mode "replace" | "add" | "subtract" | "intersect".
export function combineMasks(base, mask, mode) {
  if (!base || mode === "replace") return mask;
  const c = cloneCanvas(base), g = ctx(c);
  g.globalCompositeOperation = mode === "add" ? "source-over" : mode === "subtract" ? "destination-out" : "destination-in";
  g.drawImage(mask, 0, 0);
  return c;
}

export function invertMask(mask, w, h) {
  const c = canvas(w, h), g = ctx(c);
  g.fillStyle = "#fff";
  g.fillRect(0, 0, w, h);
  if (mask) { g.globalCompositeOperation = "destination-out"; g.drawImage(mask, 0, 0); }
  return c;
}

export function featherMask(mask, radius) {
  return fromImageData(gaussianBlur(pixels(mask), radius));
}

// Expand (r>0) or contract (r<0) a mask by thresholding a blur.
export function growMask(mask, r) {
  const img = gaussianBlur(pixels(mask), Math.abs(r));
  const d = img.data;
  const th = r > 0 ? 8 : 247;
  for (let i = 3; i < d.length; i += 4) { const on = d[i] > th; d[i - 3] = d[i - 2] = d[i - 1] = 255; d[i] = on ? 255 : 0; }
  return fromImageData(img);
}

export function maskBounds(mask) {
  if (!mask) return null;
  const { data, width, height } = pixels(mask);
  let x0 = width, y0 = height, x1 = -1, y1 = -1;
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) if (data[(y * width + x) * 4 + 3] > 0) {
    if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
  }
  return x1 < 0 ? null : { x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1 };
}

// Flood/global colour selection; returns a mask canvas.
export function selectColor(img, sx, sy, tolerance, contiguous, antialias = true) {
  const { width: w, height: h, data: d } = img;
  const mask = new Uint8ClampedArray(w * h);
  const i0 = (sy * w + sx) * 4;
  const r0 = d[i0], g0 = d[i0 + 1], b0 = d[i0 + 2], a0 = d[i0 + 3];
  const tol = tolerance * 1.0;
  const near = (i) => Math.max(Math.abs(d[i] - r0), Math.abs(d[i + 1] - g0), Math.abs(d[i + 2] - b0), Math.abs(d[i + 3] - a0)) <= tol;
  if (contiguous) {
    const stack = [sx, sy];
    while (stack.length) {
      const y = stack.pop(), x = stack.pop();
      let xl = x;
      while (xl >= 0 && !mask[y * w + xl] && near((y * w + xl) * 4)) xl--;
      xl++;
      let xr = x;
      while (xr < w && !mask[y * w + xr] && near((y * w + xr) * 4)) xr++;
      for (let xx = xl; xx < xr; xx++) {
        mask[y * w + xx] = 255;
        if (y > 0 && !mask[(y - 1) * w + xx] && near(((y - 1) * w + xx) * 4)) stack.push(xx, y - 1);
        if (y < h - 1 && !mask[(y + 1) * w + xx] && near(((y + 1) * w + xx) * 4)) stack.push(xx, y + 1);
      }
    }
  } else {
    for (let p = 0; p < w * h; p++) if (near(p * 4)) mask[p] = 255;
  }
  const out = new ImageData(w, h);
  for (let p = 0; p < w * h; p++) { out.data[p * 4] = out.data[p * 4 + 1] = out.data[p * 4 + 2] = 255; out.data[p * 4 + 3] = mask[p]; }
  const c = fromImageData(out);
  return antialias ? fromImageData(gaussianBlur(out, 0.8)) : c;
}

// Outline pixels of a mask, for marching ants.
export function maskEdges(mask) {
  const { width: w, height: h, data: d } = pixels(mask);
  const out = new ImageData(w, h);
  const on = (x, y) => x >= 0 && y >= 0 && x < w && y < h && d[(y * w + x) * 4 + 3] >= 128;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    if (on(x, y) && (!on(x - 1, y) || !on(x + 1, y) || !on(x, y - 1) || !on(x, y + 1))) {
      const i = (y * w + x) * 4;
      out.data[i] = out.data[i + 1] = out.data[i + 2] = out.data[i + 3] = 255;
    }
  }
  return fromImageData(out);
}

// Inpaint masked pixels by harmonic diffusion from their surroundings (spot healing).
export function inpaint(img, mask, iterations = 400) {
  const w = img.width, h = img.height;
  const out = new ImageData(new Uint8ClampedArray(img.data), w, h), d = out.data;
  const m = pixels(mask).data;
  const idx = [];
  for (let p = 0; p < w * h; p++) if (m[p * 4 + 3] > 20) idx.push(p);
  if (!idx.length) return out;
  // Initialise with the mean of the border so diffusion converges quickly.
  const f = new Float32Array(d.length);
  for (let i = 0; i < d.length; i++) f[i] = d[i];
  for (let it = 0; it < iterations; it++) {
    // Add back a little grain from the surrounding texture.
    for (const p of idx) {
      const x = p % w, y = (p / w) | 0;
      for (let c = 0; c < 3; c++) {
        let s = 0, n = 0;
        if (x > 0) { s += f[(p - 1) * 4 + c]; n++; }
        if (x < w - 1) { s += f[(p + 1) * 4 + c]; n++; }
        if (y > 0) { s += f[(p - w) * 4 + c]; n++; }
        if (y < h - 1) { s += f[(p + w) * 4 + c]; n++; }
        f[p * 4 + c] = s / n;
      }
    }
  }
  for (const p of idx) {
    const k = m[p * 4 + 3] / 255;
    const grain = (Math.random() - 0.5) * 6;
    for (let c = 0; c < 3; c++) d[p * 4 + c] = d[p * 4 + c] * (1 - k) + (f[p * 4 + c] + grain) * k;
  }
  return out;
}

export function trimBounds(c) {
  const { data, width, height } = pixels(c);
  let x0 = width, y0 = height, x1 = -1, y1 = -1;
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) if (data[(y * width + x) * 4 + 3]) {
    if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
  }
  return x1 < 0 ? null : { x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1 };
}
