// Slides (after PowerPoint): a deck of 16:9 slides made of text boxes, pictures and shapes that are moved and
// resized on the slide, with layouts, themes, speaker notes, a slide sorter and full-screen presenting with fades.
// Opens and saves PowerPoint (.pptx), keeps its own .cascadeslides, and prints or saves as PDF one slide per page.

import { el, clear, iconButton, sheet, confirm, toast, errorToast, store, save, propRow } from "../ui.js";
import { split, dock } from "../dock.js";
import { registerAll, item, run } from "../commands.js";
import { fs } from "../bridge.js";
import { withExtensions } from "../app.js";
import { xml, zip, unzip, text, parseXml, openFile, saveFile, printHtml, baseName, extOf, toBase64 } from "./common.js";

const W = 1280, H = 720, EMU = 9525;
const ws = { id: "slides", title: "Slides", path: null, name: "Presentation", dirty: false };
let ctxRef, listBox, stageWrap, stage, propsBox, notesInput, deck, index = 0, picked = null, undo = [];
const FILTERS = [{ name: "Presentations", ext: ["pptx", "cascadeslides"] }];

const THEMES = {
  Light: { bg: "#ffffff", text: "#1d1d1f", accent: "#1a73e8", font: "Cascade Sans, system-ui, sans-serif" },
  Dark: { bg: "#16181d", text: "#f2f3f5", accent: "#7aa7ff", font: "Cascade Sans, system-ui, sans-serif" },
  Ocean: { bg: "#0f3b5f", text: "#ffffff", accent: "#5ec2f2", font: "Avenir Next, Cascade Sans, sans-serif" },
  Sand: { bg: "#f6efe4", text: "#3b2f22", accent: "#c0672b", font: "Georgia, serif" },
  Forest: { bg: "#123524", text: "#eef6ef", accent: "#8bd17c", font: "Cascade Sans, system-ui, sans-serif" },
  Mono: { bg: "#ffffff", text: "#111111", accent: "#111111", font: "Helvetica Neue, Arial, sans-serif" },
};

const CSS = `<style id="slidesCss">
.sl-list{display:grid;gap:10px;padding:10px;overflow:auto;height:100%;align-content:start}
.sl-thumb{position:relative;border:2px solid transparent;border-radius:8px;cursor:pointer;overflow:hidden;aspect-ratio:16/9;background:#fff}
.sl-thumb.on{border-color:var(--accent)}.sl-thumb .n{position:absolute;left:4px;top:2px;font:600 10px var(--font);color:#888;z-index:2}
.sl-thumb .mini{position:absolute;left:0;top:0;width:${W}px;height:${H}px;transform-origin:0 0;pointer-events:none}
.sl-center{display:flex;flex-direction:column;height:100%;min-width:0}
.sl-bar{display:flex;flex-wrap:wrap;gap:4px;align-items:center;padding:6px 10px;border-bottom:1px solid var(--border-soft);background:var(--panel)}
.sl-stagewrap{flex:1;display:grid;place-items:center;overflow:hidden;background:var(--bg);position:relative}
.sl-stage{position:absolute;width:${W}px;height:${H}px;transform-origin:0 0;box-shadow:0 4px 24px rgba(0,0,0,.3);overflow:hidden}
.sl-item{position:absolute;box-sizing:border-box;outline:none}
.sl-item.sel{outline:2px solid #1a73e8}
.sl-item .h{position:absolute;width:12px;height:12px;background:#fff;border:2px solid #1a73e8;border-radius:3px;right:-7px;bottom:-7px;cursor:nwse-resize}
.sl-text{width:100%;height:100%;overflow:hidden;white-space:pre-wrap;word-break:break-word}
.sl-notes{height:90px;border:0;border-top:1px solid var(--border-soft);background:var(--panel);color:var(--text);padding:8px 12px;resize:none;font:13px var(--font)}
.sl-present{position:fixed;inset:0;background:#000;z-index:200;display:grid;place-items:center;cursor:none}
.sl-present .sl-stage{box-shadow:none;transition:opacity .35s ease}
</style>`;

// --- model ----------------------------------------------------------------------------------
// The first deck is built before `deck` is set, so its slides use the default theme.
const theme = () => THEMES[deck?.theme] || THEMES.Light;
const slide = () => deck.slides[index];
const id = () => Math.random().toString(36).slice(2, 10);
const textItem = (x, y, w, h, html, style = {}) => ({ id: id(), type: "text", x, y, w, h, html, style: { size: 28, ...style } });

function layout(kind) {
  const t = theme();
  switch (kind) {
    case "title": return [textItem(100, 230, 1080, 140, "Title", { size: 64, bold: true, align: "center" }), textItem(100, 390, 1080, 80, "Subtitle", { size: 30, align: "center", color: t.accent })];
    case "section": return [textItem(100, 290, 1080, 140, "Section", { size: 56, bold: true })];
    case "two": return [textItem(80, 50, 1120, 100, "Title", { size: 44, bold: true }), textItem(80, 180, 540, 480, "• Point one\n• Point two", { size: 26 }), textItem(660, 180, 540, 480, "• Point one\n• Point two", { size: 26 })];
    case "blank": return [];
    default: return [textItem(80, 50, 1120, 100, "Title", { size: 44, bold: true }), textItem(80, 180, 1120, 480, "• First point\n• Second point\n• Third point", { size: 28 })];
  }
}
const newSlide = (kind = "content") => ({ id: id(), items: layout(kind), notes: "", bg: null });
const newDeck = () => ({ theme: "Light", slides: [newSlide("title"), newSlide("content")] });

function snapshot() { undo.push(JSON.stringify(deck)); if (undo.length > 80) undo.shift(); }
function changed(redraw = true) { ws.dirty = true; if (redraw) { drawList(); drawStage(); drawProps(); } ctxRef && ctxRef.refresh(); }

// --- drawing --------------------------------------------------------------------------------
const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
function itemHtml(it, editable) {
  const t = theme(), s = it.style || {};
  const box = `left:${it.x}px;top:${it.y}px;width:${it.w}px;height:${it.h}px;`;
  if (it.type === "image") return `<div class="sl-item" data-id="${it.id}" style="${box}"><img src="${esc(it.src)}" style="width:100%;height:100%;object-fit:${s.fit || "contain"};border-radius:${s.radius || 0}px" draggable="false"></div>`;
  if (it.type === "shape") return `<div class="sl-item" data-id="${it.id}" style="${box}background:${s.fill || t.accent};border-radius:${s.shape === "ellipse" ? "50%" : (s.radius || 0) + "px"};opacity:${s.opacity ?? 1}"></div>`;
  const css = `font-size:${s.size || 28}px;color:${s.color || t.text};text-align:${s.align || "left"};font-weight:${s.bold ? 700 : 400};font-style:${s.italic ? "italic" : "normal"};font-family:${t.font};line-height:1.25;${s.fill ? "background:" + s.fill + ";" : ""}`;
  return `<div class="sl-item" data-id="${it.id}" style="${box}"><div class="sl-text" ${editable ? 'contenteditable="false"' : ""} style="${css}">${esc(it.html)}</div></div>`;
}
function slideHtml(sl, editable) {
  return sl.items.map((it) => itemHtml(it, editable)).join("");
}
const bgOf = (sl) => sl.bg || theme().bg;

function drawList() {
  clear(listBox);
  deck.slides.forEach((sl, i) => {
    const mini = el("div.mini", { style: { background: bgOf(sl) } });
    mini.innerHTML = slideHtml(sl, false);
    const th = el("div.sl-thumb" + (i === index ? ".on" : ""), { draggable: true, on: {
      click: () => { index = i; picked = null; drawAll(); },
      dragstart: (e) => e.dataTransfer.setData("text/slide", i),
      dragover: (e) => e.preventDefault(),
      drop: (e) => { const from = +e.dataTransfer.getData("text/slide"); if (Number.isNaN(from) || from === i) return; snapshot(); const [m] = deck.slides.splice(from, 1); deck.slides.splice(i, 0, m); index = i; changed(); },
    } }, el("span.n", String(i + 1)), mini);
    listBox.append(th);
    requestAnimationFrame(() => { mini.style.transform = `scale(${th.clientWidth / W})`; });
  });
}

function fit() {
  const r = stageWrap.getBoundingClientRect();
  const s = Math.min((r.width - 40) / W, (r.height - 40) / H);
  stage.style.transform = `scale(${s})`;
  stage.style.left = (r.width - W * s) / 2 + "px";
  stage.style.top = (r.height - H * s) / 2 + "px";
  stage.dataset.scale = s;
}

function drawStage() {
  const sl = slide();
  if (!sl) return;
  stage.style.background = bgOf(sl);
  stage.innerHTML = slideHtml(sl, true);
  if (picked) { const n = stage.querySelector(`[data-id="${picked}"]`); if (n) { n.classList.add("sel"); n.append(el("div.h")); } }
  notesInput.value = sl.notes || "";
  fit();
}

function drawProps() {
  clear(propsBox);
  const it = picked && slide().items.find((x) => x.id === picked);
  if (!it) {
    const themeSel = el("select.field", { on: { change: (e) => { snapshot(); deck.theme = e.target.value; changed(); } } }, Object.keys(THEMES).map((k) => el("option", { value: k, selected: k === deck.theme }, k)));
    const bg = el("input", { type: "color", value: bgOf(slide()), on: { change: (e) => { snapshot(); slide().bg = e.target.value; changed(); } } });
    propsBox.append(el("div.section-title", "Deck"), propRow("Theme", themeSel), propRow("Slide background", bg, el("button.btn.small", { type: "button", on: { click: () => { slide().bg = null; changed(); } } }, "Theme")));
    return;
  }
  const num = (label, key, obj = it) => { const i = el("input.field", { type: "number", value: Math.round(obj[key] ?? 0), style: { width: "72px" }, on: { change: (e) => { snapshot(); obj[key] = +e.target.value; changed(); } } }); i.addEventListener("keydown", (e) => e.stopPropagation()); return propRow(label, i); };
  propsBox.append(el("div.section-title", it.type[0].toUpperCase() + it.type.slice(1)), num("X", "x"), num("Y", "y"), num("Width", "w"), num("Height", "h"));
  const s = (it.style = it.style || {});
  if (it.type === "text") {
    propsBox.append(num("Size", "size", s),
      propRow("Colour", el("input", { type: "color", value: s.color || theme().text, on: { change: (e) => { snapshot(); s.color = e.target.value; changed(); } } })),
      propRow("Align", el("select.field", { on: { change: (e) => { snapshot(); s.align = e.target.value; changed(); } } }, ["left", "center", "right"].map((a) => el("option", { value: a, selected: (s.align || "left") === a }, a)))),
      propRow("Style", el("button.btn.small", { type: "button", on: { click: () => { snapshot(); s.bold = !s.bold; changed(); } } }, "Bold"), el("button.btn.small", { type: "button", on: { click: () => { snapshot(); s.italic = !s.italic; changed(); } } }, "Italic")),
      propRow("Fill", el("input", { type: "color", value: s.fill || "#ffffff", on: { change: (e) => { snapshot(); s.fill = e.target.value; changed(); } } }), el("button.btn.small", { type: "button", on: { click: () => { s.fill = null; changed(); } } }, "None")));
  } else if (it.type === "shape") {
    propsBox.append(propRow("Fill", el("input", { type: "color", value: s.fill || theme().accent, on: { change: (e) => { snapshot(); s.fill = e.target.value; changed(); } } })), num("Corner", "radius", s));
  } else {
    propsBox.append(num("Corner", "radius", s), propRow("Fit", el("select.field", { on: { change: (e) => { snapshot(); s.fit = e.target.value; changed(); } } }, ["contain", "cover"].map((a) => el("option", { value: a, selected: (s.fit || "contain") === a }, a)))));
  }
  propsBox.append(el("div.row", { style: { marginTop: "8px", gap: "6px" } },
    el("button.btn.small", { type: "button", on: { click: () => order(1) } }, "Bring forward"), el("button.btn.small", { type: "button", on: { click: () => order(-1) } }, "Send back"), el("button.btn.small", { type: "button", on: { click: removeItem } }, "Delete")));
}

function drawAll() { drawList(); drawStage(); drawProps(); ctxRef && ctxRef.refresh(); }

// --- editing on the stage -------------------------------------------------------------------
function order(d) {
  const items = slide().items, i = items.findIndex((x) => x.id === picked);
  const j = Math.max(0, Math.min(items.length - 1, i + d));
  if (i < 0 || i === j) return;
  snapshot();
  [items[i], items[j]] = [items[j], items[i]];
  changed();
}
function removeItem() {
  if (!picked) return;
  snapshot();
  slide().items = slide().items.filter((x) => x.id !== picked);
  picked = null;
  changed();
}

function bindStage() {
  let drag = null;
  stage.addEventListener("mousedown", (e) => {
    const n = e.target.closest(".sl-item");
    const editingText = e.target.closest('.sl-text[contenteditable="true"]');
    if (editingText) return;
    if (!n) { picked = null; drawStage(); drawProps(); return; }
    const it = slide().items.find((x) => x.id === n.dataset.id);
    if (picked !== it.id) { picked = it.id; drawStage(); drawProps(); }
    const s = +stage.dataset.scale;
    snapshot();
    drag = { it, resize: !!e.target.closest(".h"), x0: e.clientX, y0: e.clientY, a: { ...it }, s };
    e.preventDefault();
  });
  window.addEventListener("mousemove", (e) => {
    if (!drag) return;
    const dx = (e.clientX - drag.x0) / drag.s, dy = (e.clientY - drag.y0) / drag.s;
    const snap = (v) => (e.altKey ? v : Math.round(v / 10) * 10);
    if (drag.resize) { drag.it.w = Math.max(20, snap(drag.a.w + dx)); drag.it.h = Math.max(20, snap(drag.a.h + dy)); }
    else { drag.it.x = snap(drag.a.x + dx); drag.it.y = snap(drag.a.y + dy); }
    const n = stage.querySelector(`[data-id="${drag.it.id}"]`);
    if (n) Object.assign(n.style, { left: drag.it.x + "px", top: drag.it.y + "px", width: drag.it.w + "px", height: drag.it.h + "px" });
  });
  window.addEventListener("mouseup", () => {
    if (!drag) return;
    const moved = drag.it.x !== drag.a.x || drag.it.y !== drag.a.y || drag.it.w !== drag.a.w || drag.it.h !== drag.a.h;
    if (!moved) undo.pop();
    drag = null;
    if (moved) changed();
  });
  stage.addEventListener("dblclick", (e) => {
    const n = e.target.closest(".sl-item");
    const it = n && slide().items.find((x) => x.id === n.dataset.id);
    if (!it || it.type !== "text") return;
    const t = n.querySelector(".sl-text");
    t.contentEditable = "true";
    t.focus();
    document.getSelection().selectAllChildren(t);
    const done = () => { t.removeEventListener("blur", done); if (t.innerText !== it.html) { snapshot(); it.html = t.innerText.replace(/\n$/, ""); changed(); } else drawStage(); };
    t.addEventListener("blur", done);
    t.addEventListener("keydown", (ev) => { ev.stopPropagation(); if (ev.key === "Escape") t.blur(); });
  });
}

function addText() { snapshot(); const it = textItem(200, 300, 880, 100, "Text", { size: 32 }); slide().items.push(it); picked = it.id; changed(); }
function addShape(shape) { snapshot(); const it = { id: id(), type: "shape", x: 540, y: 260, w: 200, h: 200, style: { shape } }; slide().items.push(it); picked = it.id; changed(); }
async function addPicture() {
  const path = await openFile([{ name: "Pictures", ext: ["png", "jpg", "jpeg", "gif", "webp", "svg"] }], "slides-image");
  if (!path) return;
  const bytes = await fs.read(path);
  const mime = { jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", svg: "image/svg+xml" }[extOf(path)] || "image/png";
  const src = `data:${mime};base64,${toBase64(bytes)}`;
  const img = new Image();
  await new Promise((r) => { img.onload = img.onerror = r; img.src = src; });
  const s = Math.min(1, 800 / (img.naturalWidth || 800), 500 / (img.naturalHeight || 500));
  const w = Math.round((img.naturalWidth || 800) * s), h = Math.round((img.naturalHeight || 450) * s);
  snapshot();
  const it = { id: id(), type: "image", x: (W - w) / 2, y: (H - h) / 2, w, h, src, style: {} };
  slide().items.push(it); picked = it.id; changed();
}

async function addSlide() {
  const kind = await sheet({ title: "New Slide", body: el("div.note", "Pick a layout."), buttons: [{ label: "Title", value: "title" }, { label: "Title and Content", value: "content", primary: true }, { label: "Two Columns", value: "two" }, { label: "Section", value: "section" }, { label: "Blank", value: "blank" }] });
  if (!kind) return;
  snapshot();
  deck.slides.splice(index + 1, 0, newSlide(kind));
  index++; picked = null; changed();
}

// --- presenting -----------------------------------------------------------------------------
function present(from = index) {
  let i = from;
  const view = el("div.sl-present");
  const st = el("div.sl-stage");
  view.append(st);
  document.body.append(view);
  const show = () => {
    st.style.opacity = 0;
    setTimeout(() => {
      st.style.background = bgOf(deck.slides[i]);
      st.innerHTML = slideHtml(deck.slides[i], false);
      const s = Math.min(innerWidth / W, innerHeight / H);
      st.style.transform = `scale(${s})`; st.style.left = (innerWidth - W * s) / 2 + "px"; st.style.top = (innerHeight - H * s) / 2 + "px";
      st.style.opacity = 1;
    }, document.documentElement.classList.contains("no-motion") ? 0 : 180);
  };
  const end = () => { document.removeEventListener("keydown", key, true); view.remove(); if (document.fullscreenElement) document.exitFullscreen().catch(() => {}); };
  const key = (e) => {
    e.stopPropagation(); e.preventDefault();
    if (["ArrowRight", "ArrowDown", " ", "PageDown", "Enter"].includes(e.key)) { if (i < deck.slides.length - 1) { i++; show(); } else end(); }
    else if (["ArrowLeft", "ArrowUp", "PageUp", "Backspace"].includes(e.key)) { if (i > 0) { i--; show(); } }
    else if (e.key === "Home") { i = 0; show(); } else if (e.key === "End") { i = deck.slides.length - 1; show(); }
    else if (e.key === "Escape") end();
  };
  document.addEventListener("keydown", key, true);
  view.addEventListener("click", () => key({ key: "ArrowRight", stopPropagation() {}, preventDefault() {} }));
  view.requestFullscreen && view.requestFullscreen().catch(() => {});
  show();
}

// --- PowerPoint (.pptx) -------------------------------------------------------------------------
const hex = (c) => String(c || "").replace("#", "").toUpperCase().slice(0, 6);

async function toPptx() {
  const media = [];
  const t = theme();
  const slideXml = (sl, n) => {
    const rels = [`<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>`];
    let shapes = "", sid = 2;
    for (const it of sl.items) {
      const off = `<a:xfrm><a:off x="${Math.round(it.x * EMU)}" y="${Math.round(it.y * EMU)}"/><a:ext cx="${Math.round(it.w * EMU)}" cy="${Math.round(it.h * EMU)}"/></a:xfrm>`;
      const s = it.style || {};
      if (it.type === "text") {
        const paras = String(it.html).split("\n").map((line) => `<a:p><a:pPr algn="${{ center: "ctr", right: "r" }[s.align] || "l"}"/><a:r><a:rPr lang="en-US" sz="${Math.round((s.size || 28) * 75)}" b="${s.bold ? 1 : 0}" i="${s.italic ? 1 : 0}"><a:solidFill><a:srgbClr val="${hex(s.color || t.text)}"/></a:solidFill></a:rPr><a:t>${xml(line)}</a:t></a:r></a:p>`).join("");
        shapes += `<p:sp><p:nvSpPr><p:cNvPr id="${sid}" name="Text ${sid++}"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr><p:spPr>${off}<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>${s.fill ? `<a:solidFill><a:srgbClr val="${hex(s.fill)}"/></a:solidFill>` : "<a:noFill/>"}</p:spPr><p:txBody><a:bodyPr wrap="square" lIns="0" rIns="0"><a:normAutofit/></a:bodyPr><a:lstStyle/>${paras}</p:txBody></p:sp>`;
      } else if (it.type === "shape") {
        shapes += `<p:sp><p:nvSpPr><p:cNvPr id="${sid}" name="Shape ${sid++}"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr>${off}<a:prstGeom prst="${s.shape === "ellipse" ? "ellipse" : s.radius ? "roundRect" : "rect"}"><a:avLst/></a:prstGeom><a:solidFill><a:srgbClr val="${hex(s.fill || t.accent)}"/></a:solidFill><a:ln><a:noFill/></a:ln></p:spPr></p:sp>`;
      } else if (it.type === "image") {
        const m = /^data:image\/(png|jpeg|gif);base64,(.+)$/.exec(it.src || "");
        if (!m) continue;
        const ext = m[1] === "jpeg" ? "jpg" : m[1], name = `image${media.length + 1}.${ext}`, rid = `rId${rels.length + 1}`;
        media.push({ name: "ppt/media/" + name, data: Uint8Array.from(atob(m[2]), (c) => c.charCodeAt(0)) });
        rels.push(`<Relationship Id="${rid}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/${name}"/>`);
        shapes += `<p:pic><p:nvPicPr><p:cNvPr id="${sid}" name="Picture ${sid++}"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr><p:blipFill><a:blip r:embed="${rid}"/><a:stretch><a:fillRect/></a:stretch></p:blipFill><p:spPr>${off}<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr></p:pic>`;
      }
    }
    const xmlText = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld><p:bg><p:bgPr><a:solidFill><a:srgbClr val="${hex(bgOf(sl))}"/></a:solidFill><a:effectLst/></p:bgPr></p:bg><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>${shapes}</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>`;
    return [{ name: `ppt/slides/slide${n}.xml`, data: xmlText }, { name: `ppt/slides/_rels/slide${n}.xml.rels`, data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${rels.join("")}</Relationships>` }];
  };
  const slides = deck.slides.flatMap((sl, i) => slideXml(sl, i + 1));
  const n = deck.slides.length;
  const NS = 'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"';
  const emptyTree = `<p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/></p:spTree></p:cSld>`;
  const themeXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="Cascade"><a:themeElements><a:clrScheme name="Cascade"><a:dk1><a:srgbClr val="000000"/></a:dk1><a:lt1><a:srgbClr val="FFFFFF"/></a:lt1><a:dk2><a:srgbClr val="1F2328"/></a:dk2><a:lt2><a:srgbClr val="EEEEEE"/></a:lt2>${["4E79A7", "F28E2B", "E15759", "76B7B2", "59A14F", "EDC948"].map((c, i) => `<a:accent${i + 1}><a:srgbClr val="${c}"/></a:accent${i + 1}>`).join("")}<a:hlink><a:srgbClr val="0563C1"/></a:hlink><a:folHlink><a:srgbClr val="954F72"/></a:folHlink></a:clrScheme><a:fontScheme name="Cascade"><a:majorFont><a:latin typeface="Calibri"/><a:ea typeface=""/><a:cs typeface=""/></a:majorFont><a:minorFont><a:latin typeface="Calibri"/><a:ea typeface=""/><a:cs typeface=""/></a:minorFont></a:fontScheme><a:fmtScheme name="Cascade"><a:fillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:fillStyleLst><a:lnStyleLst><a:ln w="6350"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln w="12700"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln w="19050"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln></a:lnStyleLst><a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst><a:bgFillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:bgFillStyleLst></a:fmtScheme></a:themeElements></a:theme>`;
  const files = [
    { name: "[Content_Types].xml", data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="png" ContentType="image/png"/><Default Extension="jpg" ContentType="image/jpeg"/><Default Extension="gif" ContentType="image/gif"/><Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/><Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"/><Override PartName="/ppt/slideLayouts/slideLayout1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml"/><Override PartName="/ppt/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>${deck.slides.map((_, i) => `<Override PartName="/ppt/slides/slide${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>`).join("")}</Types>` },
    { name: "_rels/.rels", data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/></Relationships>` },
    { name: "ppt/presentation.xml", data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:presentation ${NS}><p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rIdMaster"/></p:sldMasterIdLst><p:sldIdLst>${deck.slides.map((_, i) => `<p:sldId id="${256 + i}" r:id="rId${i + 1}"/>`).join("")}</p:sldIdLst><p:sldSz cx="${W * EMU}" cy="${H * EMU}"/><p:notesSz cx="6858000" cy="9144000"/></p:presentation>` },
    { name: "ppt/_rels/presentation.xml.rels", data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${deck.slides.map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide${i + 1}.xml"/>`).join("")}<Relationship Id="rIdMaster" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="slideMasters/slideMaster1.xml"/><Relationship Id="rIdTheme" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="theme/theme1.xml"/></Relationships>` },
    { name: "ppt/slideMasters/slideMaster1.xml", data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:sldMaster ${NS}>${emptyTree}<p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/><p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst></p:sldMaster>` },
    { name: "ppt/slideMasters/_rels/slideMaster1.xml.rels", data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="../theme/theme1.xml"/></Relationships>` },
    { name: "ppt/slideLayouts/slideLayout1.xml", data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:sldLayout ${NS} type="blank">${emptyTree}<p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sldLayout>` },
    { name: "ppt/slideLayouts/_rels/slideLayout1.xml.rels", data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="../slideMasters/slideMaster1.xml"/></Relationships>` },
    { name: "ppt/theme/theme1.xml", data: themeXml },
    ...slides,
    ...media,
  ];
  if (!n) throw new Error("the deck has no slides");
  return zip(files);
}

async function fromPptx(bytes) {
  const files = await unzip(bytes);
  const pres = parseXml(text(files.get("ppt/presentation.xml")));
  const rels = parseXml(text(files.get("ppt/_rels/presentation.xml.rels")));
  const target = {};
  for (const r of rels.getElementsByTagName("Relationship")) target[r.getAttribute("Id")] = r.getAttribute("Target");
  const size = pres.getElementsByTagName("p:sldSz")[0];
  const sx = size ? W / (+size.getAttribute("cx") / EMU) : 1, sy = size ? H / (+size.getAttribute("cy") / EMU) : 1;
  const out = { theme: "Light", slides: [] };
  for (const sid of pres.getElementsByTagName("p:sldId")) {
    const rid = sid.getAttribute("r:id");
    const path = "ppt/" + String(target[rid] || "").replace(/^\/?ppt\//, "");
    const doc = files.get(path);
    if (!doc) continue;
    const x = parseXml(text(doc));
    const srels = parseXml(text(files.get(path.replace(/slides\/(slide\d+\.xml)$/, "slides/_rels/$1.rels"))) || "<r/>");
    const smap = {};
    for (const r of srels.getElementsByTagName("Relationship")) smap[r.getAttribute("Id")] = r.getAttribute("Target");
    const sl = { id: id(), items: [], notes: "", bg: null };
    const bg = x.getElementsByTagName("p:bg")[0];
    const bgc = bg && bg.getElementsByTagName("a:srgbClr")[0];
    if (bgc) sl.bg = "#" + bgc.getAttribute("val");
    const geom = (node) => { const off = node.getElementsByTagName("a:off")[0], ext = node.getElementsByTagName("a:ext")[0]; return off && ext ? { x: Math.round(+off.getAttribute("x") / EMU * sx), y: Math.round(+off.getAttribute("y") / EMU * sy), w: Math.round(+ext.getAttribute("cx") / EMU * sx), h: Math.round(+ext.getAttribute("cy") / EMU * sy) } : { x: 80, y: 80 + sl.items.length * 120, w: 1120, h: 100 }; };
    for (const sp of x.getElementsByTagName("p:sp")) {
      const body = sp.getElementsByTagName("p:txBody")[0];
      const g = geom(sp);
      if (body) {
        const paras = [...body.getElementsByTagName("a:p")].map((p) => [...p.getElementsByTagName("a:t")].map((t) => t.textContent).join(""));
        const rpr = body.getElementsByTagName("a:rPr")[0], color = body.getElementsByTagName("a:srgbClr")[0];
        const ph = sp.getElementsByTagName("p:ph")[0], isTitle = ph && /title/i.test(ph.getAttribute("type") || "");
        if (!paras.join("").trim()) continue;
        sl.items.push({ id: id(), type: "text", ...g, html: paras.join("\n"), style: { size: rpr && rpr.getAttribute("sz") ? Math.round(+rpr.getAttribute("sz") / 75) : isTitle ? 44 : 26, bold: (rpr && rpr.getAttribute("b") === "1") || isTitle, color: color ? "#" + color.getAttribute("val") : null } });
      } else {
        const fill = sp.getElementsByTagName("a:srgbClr")[0], prst = sp.getElementsByTagName("a:prstGeom")[0];
        if (fill) sl.items.push({ id: id(), type: "shape", ...g, style: { fill: "#" + fill.getAttribute("val"), shape: prst && prst.getAttribute("prst") === "ellipse" ? "ellipse" : "rect" } });
      }
    }
    for (const pic of x.getElementsByTagName("p:pic")) {
      const blip = pic.getElementsByTagName("a:blip")[0];
      const rid2 = blip && blip.getAttribute("r:embed");
      const t2 = rid2 && smap[rid2];
      const data = t2 && files.get("ppt/" + t2.replace(/^\.\.\//, ""));
      if (!data) continue;
      const ext = extOf(t2);
      sl.items.push({ id: id(), type: "image", ...geom(pic), src: `data:${ext === "jpg" || ext === "jpeg" ? "image/jpeg" : "image/" + ext};base64,${toBase64(data)}`, style: {} });
    }
    out.slides.push(sl);
  }
  if (!out.slides.length) throw new Error("the presentation has no slides");
  return out;
}

// --- files ----------------------------------------------------------------------------------
async function guard() { return !ws.dirty || confirm("Discard unsaved changes?", `${ws.name} has changes that are not saved.`, "Discard", true); }
function load(d, path, name) { deck = d; index = 0; picked = null; undo = []; ws.path = path; ws.name = name; ws.dirty = false; drawAll(); }

async function open(path) {
  if (!(await guard())) return;
  const bytes = await fs.read(path);
  load(extOf(path) === "pptx" ? await fromPptx(bytes) : JSON.parse(text(bytes)), path, baseName(path));
}

async function saveAs(format) {
  const stem = ws.name.replace(/\.[^.]+$/, "") || "Presentation";
  const [filter, make] = format === "pptx" ? [{ name: "PowerPoint", ext: ["pptx"] }, toPptx] : [{ name: "Cascade Slides", ext: ["cascadeslides"] }, () => JSON.stringify(deck)];
  const path = await saveFile(`${stem}.${filter.ext[0]}`, [filter], "slides-save", await make());
  if (path) { ws.path = path; ws.name = baseName(path); ws.dirty = false; ctxRef.refresh(); }
}

async function saveDeck() {
  if (!ws.path) return saveAs("pptx");
  await fs.write(ws.path, extOf(ws.path) === "pptx" ? await toPptx() : new TextEncoder().encode(JSON.stringify(deck)));
  ws.dirty = false; ctxRef.refresh(); toast("Saved " + ws.name, { icon: "save" });
}

function print() {
  const pages = deck.slides.map((sl) => `<section style="position:relative;width:${W}px;height:${H}px;overflow:hidden;background:${bgOf(sl)};page-break-after:always">${slideHtml(sl, false).replace(/class="sl-item"/g, 'style="position:absolute" class="sl-item"')}</section>`).join("");
  printHtml(`<!doctype html><html><head><meta charset="utf-8"><title>${esc(ws.name)}</title><style>@page{size:${W}px ${H}px;margin:0}body{margin:0}.sl-item{position:absolute;box-sizing:border-box}.sl-text{width:100%;height:100%;white-space:pre-wrap;word-break:break-word}*{-webkit-print-color-adjust:exact;print-color-adjust:exact}</style></head><body>${pages}</body></html>`);
}

// --- workspace ------------------------------------------------------------------------------
function commands() {
  const C = (cid, label, fn, extra = {}) => ({ id: "slides." + cid, label, run: fn, scope: "slides", ...extra });
  registerAll([
    C("new", "New Presentation", async () => { if (await guard()) load(newDeck(), null, "Presentation"); }, { key: "Mod+N", icon: "plus", category: "File" }),
    C("open", "Open…", async () => { const p = await openFile(FILTERS, "slides-open"); if (p) open(p).catch(errorToast); }, { icon: "open", category: "File" }),
    C("save", "Save", () => saveDeck().catch(errorToast), { key: "Mod+S", icon: "save", category: "File" }),
    C("savePptx", "Save as PowerPoint (.pptx)…", () => saveAs("pptx").catch(errorToast), { key: "Mod+Shift+S", category: "File" }),
    C("saveCascade", "Save as Cascade Slides…", () => saveAs("cascadeslides").catch(errorToast), { category: "File" }),
    C("print", "Print or Save as PDF…", print, { key: "Mod+P", category: "File" }),
    C("slide", "New Slide…", addSlide, { key: "Mod+M", icon: "plus", category: "Slide" }),
    C("duplicate", "Duplicate Slide", () => { snapshot(); const c = JSON.parse(JSON.stringify(slide())); c.id = id(); c.items.forEach((it) => (it.id = id())); deck.slides.splice(index + 1, 0, c); index++; changed(); }, { key: "Mod+D", category: "Slide" }),
    C("deleteSlide", "Delete Slide", () => { if (deck.slides.length < 2) return toast("A deck keeps at least one slide"); snapshot(); deck.slides.splice(index, 1); index = Math.max(0, index - 1); picked = null; changed(); }, { category: "Slide" }),
    C("text", "Text Box", addText, { key: "T", category: "Insert" }),
    C("picture", "Picture…", () => addPicture().catch(errorToast), { category: "Insert" }),
    C("rect", "Rectangle", () => addShape("rect"), { key: "R", category: "Insert" }),
    C("ellipse", "Ellipse", () => addShape("ellipse"), { key: "O", category: "Insert" }),
    C("present", "Present from Start", () => present(0), { key: "F5", icon: "play", category: "Slide" }),
    C("presentHere", "Present from This Slide", () => present(index), { key: "Shift+F5", category: "Slide" }),
    C("undo", "Undo", () => { if (undo.length) { deck = JSON.parse(undo.pop()); index = Math.min(index, deck.slides.length - 1); picked = null; changed(); } }, { key: "Mod+Z", category: "Edit" }),
    C("delete", "Delete", removeItem, { key: "Delete", category: "Edit" }),
  ]);
}

function menus() {
  const I = (cid) => item("slides." + cid);
  return withExtensions("slides", [
    { label: "File", items: () => [I("new"), I("open"), "-", I("save"), I("savePptx"), I("saveCascade"), "-", I("print")] },
    { label: "Edit", items: () => [I("undo"), I("delete")] },
    { label: "Insert", items: () => [I("text"), I("picture"), I("rect"), I("ellipse")] },
    { label: "Slide", items: () => [I("slide"), I("duplicate"), I("deleteSlide"), "-", I("present"), I("presentHere")] },
    { label: "View", items: () => [item("app.theme")] },
  ]);
}

export default Object.assign(ws, {
  menus,
  fileFilters: () => FILTERS,
  docTitle: () => ws.name + (ws.dirty ? " — Edited" : ""),
  dirty: () => ws.dirty,
  open: (path) => open(path),
  activate() { requestAnimationFrame(() => { fit(); drawList(); }); },
  api: {
    get deck() { return deck; },
    // Adds a slide with a title and bullet lines; resolves to its index.
    addSlide: (title, lines = []) => { snapshot(); const s = newSlide("content"); s.items[0].html = title; s.items[1].html = lines.map((l) => "• " + l).join("\n"); deck.slides.push(s); index = deck.slides.length - 1; changed(); return index; },
    present: () => present(0),
  },
  async mount(root, context) {
    ctxRef = context;
    if (!document.getElementById("slidesCss")) document.head.insertAdjacentHTML("beforeend", CSS);
    commands();
    listBox = el("div.sl-list");
    stage = el("div.sl-stage");
    stageWrap = el("div.sl-stagewrap", stage);
    notesInput = el("textarea.sl-notes", { placeholder: "Speaker notes", on: { input: (e) => { slide().notes = e.target.value; changed(false); }, keydown: (e) => e.stopPropagation() } });
    propsBox = el("div.props", { style: { padding: "10px" } });
    const bar = el("div.sl-bar",
      el("button.btn.small", { type: "button", on: { click: addSlide } }, "New slide"),
      iconButton("text", "Text box", addText), iconButton("image", "Picture", () => addPicture().catch(errorToast)), iconButton("rect", "Rectangle", () => addShape("rect")), iconButton("ellipse", "Ellipse", () => addShape("ellipse")),
      el("span", { style: { flex: 1 } }), iconButton("export", "Print or save as PDF", print), el("button.btn.small.primary", { type: "button", on: { click: () => present(index) } }, "Present"));
    const center = el("div.sl-center", bar, stageWrap, notesInput);
    root.append(split("h", [{ node: listBox, size: 200, min: 140 }, { node: center, size: "1fr" }, { node: dock([{ id: "props", title: "Format", node: propsBox }], "slides:right"), size: 260, min: 200 }], "slides:main"));
    new ResizeObserver(() => fit()).observe(stageWrap);
    bindStage();
    root.addEventListener("keydown", (e) => {
      if (e.target.closest("input,textarea,[contenteditable=true]")) return;
      if ((e.key === "Delete" || e.key === "Backspace") && picked) { e.preventDefault(); e.stopPropagation(); removeItem(); }
      if (e.key === "PageDown" || (e.key === "ArrowDown" && !picked)) { index = Math.min(deck.slides.length - 1, index + 1); picked = null; drawAll(); }
      if (e.key === "PageUp" || (e.key === "ArrowUp" && !picked)) { index = Math.max(0, index - 1); picked = null; drawAll(); }
    });
    const draft = store("slides:draft", null);
    load(draft || newDeck(), null, "Presentation");
    setInterval(() => { if (ws.dirty && !ws.path) { const s = JSON.stringify(deck); save("slides:draft", s.length < 2_000_000 ? deck : null); } }, 5000);
  },
});
