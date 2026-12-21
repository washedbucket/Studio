// Design rendering: every node becomes an element styled with CSS, so auto
// layout is real flexbox, text wraps like a browser, and the same styles are
// what "Code" shows and HTML export writes. PNG and SVG exports draw that
// markup through an SVG foreignObject.

import { isContainer } from "./model.js";

function rgba(color, opacity = 1) {
  if (!color) return "transparent";
  let c = color.replace("#", "");
  if (c.length === 3) c = c.split("").map((x) => x + x).join("");
  const r = parseInt(c.slice(0, 2), 16), g = parseInt(c.slice(2, 4), 16), b = parseInt(c.slice(4, 6), 16);
  const a = c.length === 8 ? parseInt(c.slice(6, 8), 16) / 255 : 1;
  const alpha = Math.round(a * opacity * 1000) / 1000;
  return alpha >= 1 ? "#" + c.slice(0, 6) : `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

function paintCss(f) {
  if (!f || f.visible === false) return null;
  if (f.type === "solid") { const c = rgba(f.color, f.opacity ?? 1); return `linear-gradient(${c}, ${c})`; }
  if (f.type === "linear") return `linear-gradient(${f.angle ?? 180}deg, ${rgba(f.from, f.opacity ?? 1)}, ${rgba(f.to, f.opacity ?? 1)})`;
  if (f.type === "radial") return `radial-gradient(circle, ${rgba(f.from, f.opacity ?? 1)}, ${rgba(f.to, f.opacity ?? 1)})`;
  if (f.type === "image" && f.src) return `url("${f.src}") center / ${f.fit || "cover"} no-repeat`;
  return null;
}

const px = (v) => (Math.round(v * 100) / 100) + "px";

// CSS declarations for a node as a {prop: value} map.
// `parent` is the node's parent (or null for top level).
export function styleOf(n, parent) {
  const s = {};
  const inFlow = parent && parent.layout && !n.absolute;
  if (!inFlow) { s.position = "absolute"; s.left = px(n.x); s.top = px(n.y); }
  else s.position = "relative";
  if (isContainer(n) || n.type === "instance") s["box-sizing"] = "border-box";
  // Size: fixed, hug the content or fill the parent's space.
  const sz = n.sizing || {};
  const parentRow = inFlow && parent.layout.dir === "row";
  const fillW = inFlow && sz.w === "fill", fillH = inFlow && sz.h === "fill";
  if (n.type === "text") {
    if (fillW) { if (parentRow) s.flex = "1 1 0"; else s["align-self"] = "stretch"; }
    else if (n.autoWidth) s["white-space"] = "pre";
    else s.width = px(n.w);
  } else if (fillW) { if (parentRow) { s.flex = "1 1 0"; s["min-width"] = "0"; } else s["align-self"] = "stretch"; }
  else if (!(n.layout && sz.w === "hug")) s.width = px(n.w);
  if (n.type !== "text") {
    if (fillH) { if (!parentRow) { s.flex = "1 1 0"; s["min-height"] = "0"; } else s["align-self"] = "stretch"; }
    else if (!(n.layout && sz.h === "hug")) s.height = px(n.type === "line" ? 0 : n.h);
  }
  if (inFlow) s["flex-shrink"] = s.flex ? s["flex-shrink"] : "0";
  // Auto layout.
  if (n.layout && (isContainer(n))) {
    const L = n.layout;
    s.display = "flex";
    s["flex-direction"] = L.dir === "row" ? "row" : "column";
    if (L.wrap) s["flex-wrap"] = "wrap";
    s.gap = px(L.gap || 0);
    const p = L.pad || [0, 0, 0, 0];
    s.padding = p.map(px).join(" ");
    s["align-items"] = { start: "flex-start", center: "center", end: "flex-end", stretch: "stretch", baseline: "baseline" }[L.align] || "flex-start";
    s["justify-content"] = { start: "flex-start", center: "center", end: "flex-end", between: "space-between" }[L.justify] || "flex-start";
  }
  if (n.rotation) s.transform = `rotate(${Math.round(n.rotation * 100) / 100}deg)`;
  if (n.opacity != null && n.opacity < 1) s.opacity = String(Math.round(n.opacity * 1000) / 1000);
  if (n.blend && n.blend !== "normal") s["mix-blend-mode"] = n.blend;
  if (n.visible === false) s.display = "none";
  // Fills and shapes.
  const fills = (n.fills || []).filter((f) => f.visible !== false);
  if (n.type === "text") {
    const f = fills.find((x) => x.type === "solid");
    s.color = f ? rgba(f.color, f.opacity ?? 1) : "#000";
    s["font-family"] = n.font;
    s["font-size"] = px(n.size);
    s["font-weight"] = String(n.weight);
    s["line-height"] = String(n.lineHeight || 1.3);
    if (n.letterSpacing) s["letter-spacing"] = px(n.letterSpacing);
    s["text-align"] = n.align || "left";
    if (n.italic) s["font-style"] = "italic";
    if (n.decoration && n.decoration !== "none") s["text-decoration"] = n.decoration;
    if (n.transformText && n.transformText !== "none") s["text-transform"] = n.transformText;
    s["overflow-wrap"] = "break-word";
  } else if (n.type === "line") {
    const st = (n.strokes || [])[0];
    s["border-top"] = `${px(n.strokeWidth || 1)} solid ${st ? rgba(st.color, st.opacity ?? 1) : "#000"}`;
  } else if (n.type === "image") {
    s.background = n.src ? `url("${n.src}") center / ${n.fit || "cover"} no-repeat` : "repeating-conic-gradient(#d9d9d9 0 25%, #f0f0f0 0 50%) 0 0 / 16px 16px";
  } else if (fills.length) {
    const layers = fills.map(paintCss).filter(Boolean).reverse();
    if (layers.length) s.background = layers.join(", ");
  }
  if (n.type === "ellipse") s["border-radius"] = "50%";
  else if (n.radius) s["border-radius"] = Array.isArray(n.radius) ? n.radius.map(px).join(" ") : px(n.radius);
  // Strokes (inside) and effects.
  const shadows = [];
  const st = (n.strokes || []).filter((x) => x.visible !== false);
  if (n.type !== "line" && n.type !== "text" && st.length && n.strokeWidth > 0) shadows.push(`inset 0 0 0 ${px(n.strokeWidth)} ${rgba(st[0].color, st[0].opacity ?? 1)}`);
  const filters = [];
  for (const e of n.effects || []) {
    if (e.visible === false) continue;
    if (e.type === "drop" && n.type !== "text") shadows.push(`${px(e.x || 0)} ${px(e.y || 0)} ${px(e.blur || 0)} ${px(e.spread || 0)} ${rgba(e.color || "#00000040")}`);
    if (e.type === "drop" && n.type === "text") s["text-shadow"] = `${px(e.x || 0)} ${px(e.y || 0)} ${px(e.blur || 0)} ${rgba(e.color || "#00000040")}`;
    if (e.type === "inner") shadows.push(`inset ${px(e.x || 0)} ${px(e.y || 0)} ${px(e.blur || 0)} ${px(e.spread || 0)} ${rgba(e.color || "#00000040")}`);
    if (e.type === "blur") filters.push(`blur(${px(e.blur || 4)})`);
    if (e.type === "bgblur") s["backdrop-filter"] = `blur(${px(e.blur || 8)})`;
  }
  if (shadows.length) s["box-shadow"] = shadows.join(", ");
  if (filters.length) s.filter = filters.join(" ");
  if ((isContainer(n) && n.clip) || n.type === "instance") s.overflow = "hidden";
  return s;
}

export function cssText(s) {
  return Object.entries(s).map(([k, v]) => `${k}: ${v};`).join(" ");
}

// The master's subtree with an instance's overrides applied.
export function instanceTree(doc, n) {
  const m = doc.find(n.master);
  if (!m) return null;
  const copy = structuredClone(m);
  const apply = (x) => {
    const o = n.overrides && n.overrides[x.id];
    if (o) Object.assign(x, o);
    if (x.children) x.children.forEach(apply);
  };
  copy.children.forEach(apply);
  return copy;
}

// Render nodes into `into`. Elements carry data-id (and data-inst for
// children of instances, so edits go to overrides).
export function renderNodes(doc, list, into, parent = null, inst = null) {
  for (const n of list) into.append(renderNode(doc, n, parent, inst));
}

export function renderNode(doc, n, parent, inst) {
  const e = document.createElement("div");
  e.className = "dn dn-" + n.type;
  e.dataset.id = n.id;
  if (inst) e.dataset.inst = inst;
  let node = n;
  if (n.type === "instance") {
    const tree = instanceTree(doc, n);
    if (tree) {
      node = { ...tree, ...n, type: "instance", layout: tree.layout, fills: n.fills && n.fills.length ? n.fills : tree.fills, radius: n.radius || tree.radius, clip: true };
      e.setAttribute("style", cssText({ ...styleOf({ ...node, layout: tree.layout }, parent), ...(tree.layout ? {} : {}) }));
      for (const c of tree.children) e.append(renderNode(doc, c, tree, n.id));
      return e;
    }
  }
  e.setAttribute("style", cssText(styleOf(node, parent)));
  if (n.type === "text") e.textContent = n.text;
  if (n.children) for (const c of n.children) e.append(renderNode(doc, c, n, inst));
  return e;
}

// --- code export --------------------------------------------------------------------------------
const cls = (n) => (n.name || n.type).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || n.type;

// HTML and CSS for a node subtree (what the Code tab and HTML export show).
export function codeFor(doc, root) {
  const css = [];
  const used = new Map();
  const name = (n) => { let c = cls(n); const k = (used.get(c) || 0) + 1; used.set(c, k); return k > 1 ? `${c}-${k}` : c; };
  const html = (n, parent, depth) => {
    const node = n.type === "instance" ? { ...(instanceTree(doc, n) || n), x: n.x, y: n.y, w: n.w, h: n.h, name: n.name } : n;
    const c = name(node);
    const s = styleOf(node, parent);
    if (!parent) { s.position = "relative"; delete s.left; delete s.top; }
    css.push(`.${c} {\n${Object.entries(s).map(([k, v]) => `  ${k}: ${v};`).join("\n")}\n}`);
    const pad = "  ".repeat(depth);
    if (node.type === "text") return `${pad}<p class="${c}">${String(node.text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/\n/g, "<br>")}</p>`;
    if (node.type === "image" && node.src) return `${pad}<div class="${c}" role="img" aria-label="${(node.name || "").replace(/"/g, "&quot;")}"></div>`;
    const kids = (node.children || []).map((k) => html(k, node, depth + 1)).join("\n");
    return kids ? `${pad}<div class="${c}">\n${kids}\n${pad}</div>` : `${pad}<div class="${c}"></div>`;
  };
  const markup = html(root, null, 0);
  return { html: markup, css: "p { margin: 0; }\n" + css.join("\n\n") };
}

export function htmlPage(doc, roots) {
  const parts = roots.map((r) => codeFor(doc, r));
  return `<!doctype html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n<meta name="viewport" content="width=device-width, initial-scale=1">\n<title>${doc.name.replace(/</g, "&lt;")}</title>\n<style>\nbody { margin: 0; display: flex; flex-direction: column; align-items: center; gap: 40px; padding: 40px; background: #f0f0f0; font-family: Cascade Sans, system-ui, sans-serif; }\n${parts.map((p) => p.css).join("\n\n")}\n</style>\n</head>\n<body>\n${parts.map((p) => p.html).join("\n")}\n</body>\n</html>\n`;
}

// --- image export ------------------------------------------------------------------------------------
// Markup of one node at the origin, for rasterizing or SVG.
function standalone(doc, n) {
  const host = document.createElement("div");
  const e = renderNode(doc, { ...n, x: 0, y: 0, rotation: 0 }, null, null);
  host.append(e);
  return host.innerHTML;
}

export function svgFor(doc, n) {
  const w = Math.max(1, Math.ceil(n.w)), h = Math.max(1, Math.ceil(n.h));
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}"><foreignObject x="0" y="0" width="${w}" height="${h}"><div xmlns="http://www.w3.org/1999/xhtml" style="position:relative;width:${w}px;height:${h}px;font-family:Cascade Sans, system-ui, sans-serif">${standalone(doc, n).replace(/<br>/g, "<br/>")}</div></foreignObject></svg>`;
}

// PNG/JPEG bytes of a node at a scale.
export async function rasterize(doc, n, scale = 1, type = "image/png") {
  const svg = svgFor(doc, n);
  const img = new Image();
  img.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg);
  await img.decode();
  const c = document.createElement("canvas");
  c.width = Math.max(1, Math.round(n.w * scale));
  c.height = Math.max(1, Math.round(n.h * scale));
  const g = c.getContext("2d");
  if (type === "image/jpeg") { g.fillStyle = "#fff"; g.fillRect(0, 0, c.width, c.height); }
  g.scale(scale, scale);
  g.drawImage(img, 0, 0);
  const blob = await new Promise((r) => c.toBlob(r, type, 0.92));
  return new Uint8Array(await blob.arrayBuffer());
}
