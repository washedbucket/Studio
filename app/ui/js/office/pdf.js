// PDF (after Acrobat): reads PDFs in the system viewer and organises their pages: open several, reorder pages by
// dragging, turn or remove them, and save the result as a new PDF, which covers merging, splitting and extracting.
// Pictures become a PDF too, and a PDF's text opens in Docs.

import { el, clear, iconButton, toast, errorToast } from "../ui.js";
import { split, dock } from "../dock.js";
import { registerAll, item } from "../commands.js";
import { fs, native } from "../bridge.js";
import { withExtensions } from "../app.js";
import { choose } from "../files.js";
import { baseName } from "./common.js";

const ws = { id: "pdf", title: "PDF", sources: [], pages: [], current: null, dirty: false };
let ctxRef, sourcesBox, viewer, pagesBox, viewUrl = null;
const call = (cmd, args) => window.__TAURI__.core.invoke(cmd, args);

const CSS = `<style id="pdfCss">
.pdf-view{width:100%;height:100%;border:0;background:#525659}
.pdf-empty{display:grid;place-items:center;height:100%;color:var(--text-2);text-align:center;padding:24px}
.pdf-page{display:grid;grid-template-columns:auto 1fr auto;gap:8px;align-items:start;padding:8px;border:1px solid var(--border-soft);border-radius:8px;margin:6px 8px;background:var(--panel);cursor:grab}
.pdf-page .num{font:600 12px var(--mono,monospace);color:var(--accent);min-width:46px}
.pdf-page .snip{font-size:11.5px;color:var(--text-2);max-height:48px;overflow:hidden}
.pdf-page .src{font-size:11px;color:var(--text-3)}
.pdf-page.drag{opacity:.4}
.pdf-src{padding:6px 10px;cursor:pointer;border-radius:6px;margin:2px 6px}.pdf-src.on{background:var(--accent);color:var(--on-accent, #fff)}
</style>`;

async function show(path) {
  ws.current = path;
  if (viewUrl) URL.revokeObjectURL(viewUrl);
  const bytes = await fs.read(path);
  viewUrl = URL.createObjectURL(new Blob([bytes], { type: "application/pdf" }));
  viewer.replaceChildren(el("iframe.pdf-view", { src: viewUrl, title: baseName(path) }));
  drawSources();
  ctxRef.refresh();
}

async function add(path) {
  if (ws.sources.some((s) => s.path === path)) return show(path);
  const info = await call("pdf_info", { path });
  ws.sources.push({ path, info });
  for (const p of info.pages) ws.pages.push({ path, page: p.number, rotate: 0, text: p.text, size: `${Math.round(p.width)}×${Math.round(p.height)}` });
  ws.dirty = ws.sources.length > 1;
  await show(path);
  drawPages();
}

function drawSources() {
  clear(sourcesBox);
  if (!ws.sources.length) { sourcesBox.append(el("div.empty", "Open PDFs appear here.")); return; }
  for (const s of ws.sources) sourcesBox.append(el("div.pdf-src" + (s.path === ws.current ? ".on" : ""), { title: s.path, on: { click: () => show(s.path).catch(errorToast) } }, `${baseName(s.path)} · ${s.info.pages.length} pages`));
}

function drawPages() {
  clear(pagesBox);
  if (!ws.pages.length) { pagesBox.append(el("div.empty", "Pages of the open PDFs, in the order they will be saved.")); return; }
  let from = null;
  ws.pages.forEach((p, i) => {
    const row = el("div.pdf-page", { draggable: true, on: {
      dragstart: () => { from = i; row.classList.add("drag"); },
      dragend: () => row.classList.remove("drag"),
      dragover: (e) => e.preventDefault(),
      drop: (e) => { e.preventDefault(); if (from === null || from === i) return; const [m] = ws.pages.splice(from, 1); ws.pages.splice(i, 0, m); ws.dirty = true; drawPages(); },
      dblclick: () => show(p.path).catch(errorToast),
    } },
      el("span.num", `${i + 1}${p.rotate ? " ↻" + p.rotate : ""}`),
      el("div", el("div.src", `${baseName(p.path)} · page ${p.page} · ${p.size}`), el("div.snip", p.text || "(no text on this page)")),
      el("div", { style: { display: "flex", gap: "2px" } },
        iconButton("rotate", "Turn 90°", () => { p.rotate = (p.rotate + 90) % 360; ws.dirty = true; drawPages(); }),
        iconButton("trash", "Remove from the result", () => { ws.pages.splice(i, 1); ws.dirty = true; drawPages(); })));
    pagesBox.append(row);
  });
  ctxRef.statusRight(`${ws.pages.length} pages`);
}

async function openPdfs() {
  const paths = await choose({ mode: "open", multiple: true, filters: [{ name: "PDF", ext: ["pdf"] }], purpose: "pdf-open" });
  for (const p of paths || []) await add(p).catch(errorToast);
}

async function saveResult(pages, name) {
  if (!pages.length) return toast("No pages to save");
  const out = await choose({ mode: "save", name, filters: [{ name: "PDF", ext: ["pdf"] }], purpose: "pdf-save", title: "Save PDF" });
  if (!out) return;
  const n = await call("pdf_assemble", { pages: pages.map(({ path, page, rotate }) => ({ path, page, rotate })), out });
  ws.dirty = false;
  toast(`Saved ${n} pages to ${baseName(out)}`, { icon: "save" });
}

async function splitEach() {
  if (!ws.current) return toast("Open a PDF first");
  const dir = await choose({ mode: "folder", purpose: "pdf-split" });
  if (!dir) return;
  const src = ws.sources.find((s) => s.path === ws.current);
  const stem = baseName(src.path).replace(/\.pdf$/i, "");
  const sep = dir.includes("\\") ? "\\" : "/";
  for (const p of src.info.pages) await call("pdf_assemble", { pages: [{ path: src.path, page: p.number, rotate: 0 }], out: `${dir}${sep}${stem} - page ${p.number}.pdf` });
  toast(`Wrote ${src.info.pages.length} single-page PDFs`, { icon: "save" });
}

async function picturesToPdf() {
  const paths = await choose({ mode: "open", multiple: true, filters: [{ name: "Pictures", ext: ["png", "jpg", "jpeg", "webp", "gif", "bmp"] }], purpose: "pdf-images" });
  if (!paths || !paths.length) return;
  const out = await choose({ mode: "save", name: "Pictures.pdf", filters: [{ name: "PDF", ext: ["pdf"] }], purpose: "pdf-save" });
  if (!out) return;
  const n = await call("pdf_from_images", { paths, out });
  toast(`Made a ${n}-page PDF`, { icon: "save" });
  await add(out);
}

async function textToDocs() {
  if (!ws.current) return toast("Open a PDF first");
  const pages = await call("pdf_text", { path: ws.current });
  const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;");
  const html = `<h1>${esc(baseName(ws.current))}</h1>` + pages.map((t, i) => `<h3>Page ${i + 1}</h3>` + t.split(/\n{2,}/).map((p) => `<p>${esc(p).replace(/\n/g, " ")}</p>`).join("")).join('<hr class="page-break">');
  const docs = await ctxRef.switchTo("docs");
  if (docs && docs.api) docs.api.setHtml(html);
}

function commands() {
  const C = (id, label, fn, extra = {}) => ({ id: "pdf." + id, label, run: () => Promise.resolve(fn()).catch(errorToast), scope: "pdf", ...extra });
  registerAll([
    C("open", "Open PDFs…", openPdfs, { key: "Mod+O", icon: "open", category: "File" }),
    C("save", "Save Pages as PDF…", () => saveResult(ws.pages, "Combined.pdf"), { key: "Mod+S", icon: "save", category: "File" }),
    C("saveCurrent", "Save This PDF's Pages…", () => saveResult(ws.pages.filter((p) => p.path === ws.current), baseName(ws.current || "Document.pdf").replace(/\.pdf$/i, " (edited).pdf")), { category: "File" }),
    C("split", "Split into Single Pages…", splitEach, { category: "Organise" }),
    C("pictures", "Pictures to PDF…", picturesToPdf, { category: "Create" }),
    C("text", "Open Text in Docs", textToDocs, { category: "Convert" }),
    C("reverse", "Reverse Page Order", () => { ws.pages.reverse(); ws.dirty = true; drawPages(); }, { category: "Organise" }),
    C("close", "Close All", () => { ws.sources = []; ws.pages = []; ws.current = null; ws.dirty = false; viewer.replaceChildren(empty()); drawSources(); drawPages(); }, { category: "File" }),
  ]);
}

const empty = () => el("div.pdf-empty", el("div", el("h3", "PDF"), el("p", "Open PDFs to read them, then reorder, turn, remove, merge or split their pages."), el("button.btn.primary", { type: "button", on: { click: () => openPdfs().catch(errorToast) } }, "Open PDFs…")));

export default Object.assign(ws, {
  menus: () => withExtensions("pdf", [
    { label: "File", items: () => [item("pdf.open"), "-", item("pdf.save"), item("pdf.saveCurrent"), "-", item("pdf.close")] },
    { label: "Organise", items: () => [item("pdf.reverse"), item("pdf.split")] },
    { label: "Create", items: () => [item("pdf.pictures"), item("pdf.text")] },
  ]),
  fileFilters: () => [{ name: "PDF", ext: ["pdf"] }],
  docTitle: () => (ws.current ? baseName(ws.current) + (ws.dirty ? " — Edited" : "") : ""),
  dirty: () => ws.dirty,
  open: (path) => add(path),
  api: { add, pages: () => ws.pages },
  async mount(root, context) {
    ctxRef = context;
    if (!document.getElementById("pdfCss")) document.head.insertAdjacentHTML("beforeend", CSS);
    commands();
    sourcesBox = el("div.list");
    pagesBox = el("div", { style: { overflow: "auto", height: "100%" } });
    viewer = el("div", { style: { height: "100%" } }, empty());
    if (!native) viewer.replaceChildren(el("div.pdf-empty", "The PDF app runs in the Cascade Studio desktop app."));
    root.append(split("h", [
      { node: dock([{ id: "files", title: "Files", node: sourcesBox, tools: [iconButton("plus", "Open PDFs", () => openPdfs().catch(errorToast))] }], "pdf:left"), size: 220, min: 160 },
      { node: viewer, size: "1fr" },
      { node: dock([{ id: "pages", title: "Pages", node: pagesBox, tools: [iconButton("save", "Save pages as PDF", () => saveResult(ws.pages, "Combined.pdf").catch(errorToast))] }], "pdf:right"), size: 320, min: 240 },
    ], "pdf:main"));
    drawSources(); drawPages();
  },
});
