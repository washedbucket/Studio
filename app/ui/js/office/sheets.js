// Sheets (after Excel): a grid of cells with formulas (see formula.js), several sheets per workbook, number formats,
// bold, alignment and colours, fill down and right, sorting, inserting and deleting rows and columns with references
// kept pointing at the same cells, copy and paste with other apps (tab-separated), and charts from a selection.
// Opens and saves Excel (.xlsx), CSV and its own .cascadesheet.

import { el, clear, iconButton, sheet as dialog, confirm, toast, errorToast, store, save, keyLabel } from "../ui.js";
import { registerAll, item, run } from "../commands.js";
import { fs } from "../bridge.js";
import { withExtensions } from "../app.js";
import { parse, evaluate, FormulaError, colName, colIndex, addr, parseAddr, shift } from "./formula.js";
import { xml, zip, unzip, text, parseXml, openFile, saveFile, printHtml, baseName, extOf } from "./common.js";

const ws = { id: "sheets", title: "Sheets", path: null, name: "Book1", dirty: false };
let ctxRef, gridBox, formulaInput, nameBox, tabsBar, book, active = 0;
let sel = { r: 0, c: 0, r2: 0, c2: 0 }, editing = null, undo = [], redo = [];
const FILTERS = [{ name: "Spreadsheets", ext: ["xlsx", "csv", "tsv", "cascadesheet"] }];
const FORMATS = [["general", "General"], ["number", "Number 0.00"], ["integer", "Number 0"], ["currency", "Currency"], ["percent", "Percent"], ["date", "Date"], ["text", "Text"]];

const CSS = `<style id="sheetsCss">
.sh-root{display:flex;flex-direction:column;height:100%;min-width:0;background:var(--panel)}
.sh-bar{display:flex;flex-wrap:wrap;gap:4px;align-items:center;padding:6px 10px;border-bottom:1px solid var(--border-soft)}
.sh-bar .sep{width:1px;height:20px;background:var(--border-soft);margin:0 4px}
.sh-bar button.fmt{min-width:28px;height:26px;border:1px solid transparent;border-radius:6px;background:none;color:var(--text);cursor:pointer;font:600 13px var(--font)}
.sh-bar button.fmt:hover{background:var(--hover,rgba(127,127,127,.15))}
.sh-fx{display:flex;gap:6px;align-items:center;padding:4px 10px;border-bottom:1px solid var(--border-soft)}
.sh-fx .name{width:80px;font:12px var(--mono,monospace)}.sh-fx input.formula{flex:1;font:13px var(--mono,monospace)}
.sh-grid{flex:1;overflow:auto;position:relative;background:#fff;color:#1d1d1f}
.sh-grid table{border-collapse:separate;border-spacing:0;table-layout:fixed;font:13px Calibri,Carlito,Cascade Sans,sans-serif}
.sh-grid td,.sh-grid th{border-right:1px solid #e1e3e6;border-bottom:1px solid #e1e3e6;height:22px;padding:0 4px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;box-sizing:border-box}
.sh-grid th{position:sticky;background:#f3f4f6;color:#555;font-weight:500;z-index:2;text-align:center;user-select:none}
.sh-grid thead th{top:0}.sh-grid tbody th{left:0;width:46px}.sh-grid thead th.corner{left:0;z-index:3}
.sh-grid td.sel{background:rgba(26,115,232,.12)}.sh-grid td.cur{outline:2px solid #1a73e8;outline-offset:-2px}
.sh-grid td.num{text-align:right}.sh-grid td.err{color:#c5221f}
.sh-grid td input{width:100%;height:100%;border:0;outline:none;font:inherit;padding:0;background:#fff}
.sh-tabs{display:flex;gap:2px;padding:4px 8px;border-top:1px solid var(--border-soft);align-items:center}
.sh-tabs button{border:1px solid var(--border-soft);border-radius:6px;background:none;color:var(--text);padding:3px 10px;cursor:pointer}
.sh-tabs button.on{background:var(--accent);color:var(--on-accent, #fff);border-color:var(--accent)}
</style>`;

// --- model ----------------------------------------------------------------------------------
const newSheet = (name) => ({ name, cells: {}, colW: {}, rows: 200, cols: 26 });
const cur = () => book.sheets[active];
const cell = (sh, a) => sh.cells[a] || null;
const raw = (sh, a) => (sh.cells[a] ? sh.cells[a].v : "");

function snapshot() { undo.push(JSON.stringify(book)); if (undo.length > 100) undo.shift(); redo = []; }
function restore(from, to) { if (!from.length) return; to.push(JSON.stringify(book)); book = JSON.parse(from.pop()); active = Math.min(active, book.sheets.length - 1); changed(); }

function setRaw(sh, a, v) {
  const c = sh.cells[a] || {};
  if (v === "" && !c.s) delete sh.cells[a];
  else sh.cells[a] = { ...c, v };
}

// --- evaluation -------------------------------------------------------------------------------
let memo = new Map(), visiting = new Set();
function value(sh, a) {
  const key = sh.name + "!" + a;
  if (memo.has(key)) return memo.get(key);
  const v0 = raw(sh, a);
  let out;
  if (typeof v0 === "string" && v0.startsWith("=") && v0.length > 1) {
    if (visiting.has(key)) return new FormulaError("#CYCLE!");
    visiting.add(key);
    try { out = evaluate(parse(v0.slice(1)), (ref) => resolve(sh, ref)); if (out === undefined || out === null) out = 0; }
    catch (e) { out = e instanceof FormulaError ? e : new FormulaError("#VALUE!"); }
    visiting.delete(key);
  } else if (typeof v0 === "string" && v0 !== "" && !(sh.cells[a] && sh.cells[a].s && sh.cells[a].s.fmt === "text") && !Number.isNaN(Number(v0.replace(/,/g, "")))) out = Number(v0.replace(/,/g, ""));
  else if (/^-?\d+(\.\d+)?%$/.test(v0)) out = parseFloat(v0) / 100;
  else out = v0;
  memo.set(key, out);
  return out;
}

function resolve(sh, ref) {
  let target = sh, body = ref;
  const bang = ref.lastIndexOf("!");
  if (bang > 0) {
    const name = ref.slice(0, bang).replace(/^'|'$/g, "");
    target = book.sheets.find((s) => s.name.toLowerCase() === name.toLowerCase());
    if (!target) throw new FormulaError("#REF!");
    body = ref.slice(bang + 1);
  }
  const [a, b] = body.split(":");
  const p = parseAddr(a);
  if (!p) throw new FormulaError("#REF!");
  const unwrap = (v) => { if (v instanceof FormulaError) throw v; return v; };
  if (!b) return unwrap(value(target, addr(p.r, p.c)));
  const q = parseAddr(b);
  if (!q) throw new FormulaError("#REF!");
  const rows = [];
  for (let r = Math.min(p.r, q.r); r <= Math.max(p.r, q.r) && rows.length < 100000; r++) {
    const row = [];
    for (let c = Math.min(p.c, q.c); c <= Math.max(p.c, q.c); c++) row.push(unwrap(value(target, addr(r, c))));
    rows.push(row);
  }
  return rows;
}

function display(sh, a) {
  const v = value(sh, a);
  if (v instanceof FormulaError) return { text: v.code, cls: "err" };
  const fmt = (sh.cells[a] && sh.cells[a].s && sh.cells[a].s.fmt) || "general";
  if (typeof v === "boolean") return { text: v ? "TRUE" : "FALSE", cls: "num" };
  if (typeof v !== "number") return { text: String(v), cls: "" };
  let text;
  switch (fmt) {
    case "number": text = v.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 }); break;
    case "integer": text = Math.round(v).toLocaleString(); break;
    case "currency": text = v.toLocaleString(undefined, { style: "currency", currency: store("sheets:currency", "USD") }); break;
    case "percent": text = (v * 100).toLocaleString(undefined, { maximumFractionDigits: 2 }) + "%"; break;
    case "date": text = new Date(Math.round((v - 25569) * 86400000)).toISOString().slice(0, 10); break;
    default: text = Number.isInteger(v) ? String(v) : String(+v.toPrecision(10));
  }
  return { text, cls: "num" };
}

// --- drawing --------------------------------------------------------------------------------
const range = () => ({ r1: Math.min(sel.r, sel.r2), r2: Math.max(sel.r, sel.r2), c1: Math.min(sel.c, sel.c2), c2: Math.max(sel.c, sel.c2) });
const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;");

function draw() {
  memo = new Map();
  const sh = cur(), g = range();
  let html = `<table><colgroup><col style="width:46px">${Array.from({ length: sh.cols }, (_, c) => `<col style="width:${sh.colW[c] || 96}px">`).join("")}</colgroup><thead><tr><th class="corner"></th>${Array.from({ length: sh.cols }, (_, c) => `<th data-col="${c}">${colName(c)}</th>`).join("")}</tr></thead><tbody>`;
  for (let r = 0; r < sh.rows; r++) {
    html += `<tr><th data-row="${r}">${r + 1}</th>`;
    for (let c = 0; c < sh.cols; c++) {
      const a = addr(r, c), s = (sh.cells[a] && sh.cells[a].s) || {};
      const d = sh.cells[a] ? display(sh, a) : { text: "", cls: "" };
      const inSel = r >= g.r1 && r <= g.r2 && c >= g.c1 && c <= g.c2 && (g.r1 !== g.r2 || g.c1 !== g.c2);
      const style = [s.b && "font-weight:700", s.i && "font-style:italic", s.u && "text-decoration:underline", s.align && `text-align:${s.align}`, s.fill && `background:${s.fill}`, s.color && `color:${s.color}`].filter(Boolean).join(";");
      html += `<td data-a="${a}" class="${d.cls}${inSel ? " sel" : ""}${r === sel.r && c === sel.c ? " cur" : ""}"${style ? ` style="${style}"` : ""}>${esc(d.text)}</td>`;
    }
    html += "</tr>";
  }
  gridBox.innerHTML = html + "</tbody></table>";
  const a = addr(sel.r, sel.c);
  nameBox.value = g.r1 === g.r2 && g.c1 === g.c2 ? a : `${addr(g.r1, g.c1)}:${addr(g.r2, g.c2)}`;
  if (document.activeElement !== formulaInput) formulaInput.value = raw(sh, a);
  status();
  drawTabs();
}

function status() {
  const g = range(), sh = cur(), values = [];
  for (let r = g.r1; r <= g.r2; r++) for (let c = g.c1; c <= g.c2; c++) { const v = value(sh, addr(r, c)); if (typeof v === "number") values.push(v); }
  ctxRef && ctxRef.statusRight(values.length > 1 ? `Sum ${+values.reduce((a, b) => a + b, 0).toPrecision(12)} · Average ${+(values.reduce((a, b) => a + b, 0) / values.length).toPrecision(10)} · Count ${values.length}` : "");
}

function drawTabs() {
  clear(tabsBar);
  book.sheets.forEach((s, i) => tabsBar.append(el("button" + (i === active ? ".on" : ""), { type: "button", on: { click: () => { commit(); active = i; sel = { r: 0, c: 0, r2: 0, c2: 0 }; draw(); }, dblclick: () => renameSheet(i) } }, s.name)));
  tabsBar.append(iconButton("plus", "Add sheet", () => { snapshot(); book.sheets.push(newSheet(uniqueName("Sheet" + (book.sheets.length + 1)))); active = book.sheets.length - 1; changed(); }));
}

const uniqueName = (n) => { let name = n, i = 2; while (book.sheets.some((s) => s.name === name)) name = n + " " + i++; return name; };

async function renameSheet(i) {
  const input = el("input.field", { value: book.sheets[i].name });
  input.addEventListener("keydown", (e) => e.stopPropagation());
  if (!(await dialog({ title: "Rename Sheet", body: input, buttons: [{ label: "Cancel", value: null }, { label: "Rename", value: true, primary: true }], onOpen: () => input.select() }))) return;
  const name = input.value.trim().replace(/[!'[\]:*?/\\]/g, "");
  if (!name || book.sheets.some((s, j) => j !== i && s.name === name)) return toast("That name is taken or empty", { error: true });
  snapshot();
  const old = book.sheets[i].name;
  book.sheets[i].name = name;
  for (const s of book.sheets) for (const c of Object.values(s.cells)) if (typeof c.v === "string" && c.v.startsWith("=")) c.v = c.v.split(old + "!").join(name + "!").split(`'${old}'!`).join(`'${name}'!`);
  changed();
}

function changed() { ws.dirty = true; draw(); ctxRef && ctxRef.refresh(); }

// --- editing --------------------------------------------------------------------------------
function startEdit(initial) {
  const td = gridBox.querySelector(`td[data-a="${addr(sel.r, sel.c)}"]`);
  if (!td) return;
  const input = el("input", { value: initial ?? raw(cur(), addr(sel.r, sel.c)) });
  editing = { input, a: addr(sel.r, sel.c) };
  td.textContent = "";
  td.append(input);
  input.focus();
  input.addEventListener("input", () => { formulaInput.value = input.value; });
  input.addEventListener("keydown", (e) => {
    e.stopPropagation();
    if (e.key === "Enter") { e.preventDefault(); commit(); move(e.shiftKey ? -1 : 1, 0); }
    else if (e.key === "Tab") { e.preventDefault(); commit(); move(0, e.shiftKey ? -1 : 1); }
    else if (e.key === "Escape") { editing = null; draw(); }
  });
  input.addEventListener("blur", () => setTimeout(() => { if (editing && editing.input === input) commit(); }, 0));
}

function commit(valueOverride) {
  if (!editing && valueOverride === undefined) return;
  const a = editing ? editing.a : addr(sel.r, sel.c);
  const v = valueOverride !== undefined ? valueOverride : editing.input.value;
  editing = null;
  if (v === raw(cur(), a)) { draw(); return; }
  snapshot();
  setRaw(cur(), a, v);
  changed();
}

function move(dr, dc, extend) {
  const sh = cur();
  const r = Math.max(0, Math.min(sh.rows - 1, (extend ? sel.r2 : sel.r) + dr)), c = Math.max(0, Math.min(sh.cols - 1, (extend ? sel.c2 : sel.c) + dc));
  if (extend) { sel.r2 = r; sel.c2 = c; } else sel = { r, c, r2: r, c2: c };
  if (r >= sh.rows - 2) sh.rows += 50;
  if (c >= sh.cols - 2) sh.cols += 10;
  draw();
  const td = gridBox.querySelector(`td[data-a="${addr(extend ? sel.r2 : r, extend ? sel.c2 : c)}"]`);
  td && td.scrollIntoView({ block: "nearest", inline: "nearest" });
}

function styleSelection(patch) {
  snapshot();
  const g = range(), sh = cur();
  for (let r = g.r1; r <= g.r2; r++) for (let c = g.c1; c <= g.c2; c++) {
    const a = addr(r, c), c0 = sh.cells[a] || { v: "" };
    const s = { ...(c0.s || {}) };
    for (const [k, v] of Object.entries(patch)) { if (v === null) delete s[k]; else if (v === "toggle") s[k] = !s[k]; else s[k] = v; }
    sh.cells[a] = { ...c0, s };
  }
  changed();
}

function clearSelection() {
  snapshot();
  const g = range(), sh = cur();
  for (let r = g.r1; r <= g.r2; r++) for (let c = g.c1; c <= g.c2; c++) { const a = addr(r, c); if (sh.cells[a]) { if (sh.cells[a].s) sh.cells[a].v = ""; else delete sh.cells[a]; } }
  changed();
}

function fill(down) {
  snapshot();
  const g = range(), sh = cur();
  if (down) for (let c = g.c1; c <= g.c2; c++) { const src = raw(sh, addr(g.r1, c)), st = cell(sh, addr(g.r1, c)); for (let r = g.r1 + 1; r <= g.r2; r++) sh.cells[addr(r, c)] = { v: typeof src === "string" && src.startsWith("=") ? shift(src, r - g.r1, 0) : src, ...(st && st.s ? { s: { ...st.s } } : {}) }; }
  else for (let r = g.r1; r <= g.r2; r++) { const src = raw(sh, addr(r, g.c1)), st = cell(sh, addr(r, g.c1)); for (let c = g.c1 + 1; c <= g.c2; c++) sh.cells[addr(r, c)] = { v: typeof src === "string" && src.startsWith("=") ? shift(src, 0, c - g.c1) : src, ...(st && st.s ? { s: { ...st.s } } : {}) }; }
  changed();
}

function autoSum() {
  const sh = cur();
  let r = sel.r - 1;
  while (r >= 0 && typeof value(sh, addr(r, sel.c)) === "number") r--;
  if (r === sel.r - 1) return toast("No numbers above this cell");
  commit(`=SUM(${addr(r + 1, sel.c)}:${addr(sel.r - 1, sel.c)})`);
}

function sortSelection(desc) {
  const g = range(), sh = cur();
  if (g.r1 === g.r2) return toast("Select the rows to sort");
  snapshot();
  const rows = [];
  for (let r = g.r1; r <= g.r2; r++) rows.push(Array.from({ length: g.c2 - g.c1 + 1 }, (_, i) => sh.cells[addr(r, g.c1 + i)] || null));
  const key = sel.c - g.c1;
  memo = new Map();
  const val = (row, i) => { const r = rows.indexOf(row); return value(sh, addr(g.r1 + r, g.c1 + i)); };
  const sorted = [...rows].sort((a, b) => { const x = val(a, key), y = val(b, key); const cmp = typeof x === "number" && typeof y === "number" ? x - y : String(x).localeCompare(String(y)); return desc ? -cmp : cmp; });
  sorted.forEach((row, i) => row.forEach((c, j) => { const a = addr(g.r1 + i, g.c1 + j); if (c) sh.cells[a] = c; else delete sh.cells[a]; }));
  changed();
}

// Inserts (n > 0) or deletes (n < 0) rows or columns at `at`, moving cells and the references to them.
function insert(kind, at, n) {
  snapshot();
  const sh = cur(), out = {};
  for (const [a, c] of Object.entries(sh.cells)) {
    const p = parseAddr(a);
    const idx = kind === "row" ? p.r : p.c;
    if (n < 0 && idx >= at && idx < at - n) continue;
    const moved = idx >= at ? idx + n : idx;
    out[kind === "row" ? addr(moved, p.c) : addr(p.r, moved)] = c;
  }
  sh.cells = out;
  for (const s of book.sheets) for (const c of Object.values(s.cells)) {
    if (typeof c.v !== "string" || !c.v.startsWith("=")) continue;
    c.v = c.v.replace(/("[^"]*")|((?:'[^']+'|[A-Za-z_][\w.]*)!)?(\$?)([A-Za-z]{1,3})(\$?)(\d{1,7})(?![\w(])/g, (m, str, sheetRef, ca, col, ra, row) => {
      if (str) return str;
      const name = sheetRef ? sheetRef.slice(0, -1).replace(/^'|'$/g, "") : s.name;
      if (name !== sh.name) return m;
      let r = +row - 1, ci = colIndex(col);
      const idx = kind === "row" ? r : ci;
      if (n < 0 && idx >= at && idx < at - n) return "#REF!";
      if (idx >= at) { if (kind === "row") r += n; else ci += n; }
      return (sheetRef || "") + ca + colName(ci) + ra + (r + 1);
    });
  }
  if (kind === "row") sh.rows = Math.max(1, sh.rows + n); else sh.cols = Math.max(1, sh.cols + n);
  changed();
}

// --- clipboard ------------------------------------------------------------------------------
function copy(cut) {
  const g = range(), sh = cur();
  const rows = [];
  for (let r = g.r1; r <= g.r2; r++) { const row = []; for (let c = g.c1; c <= g.c2; c++) { const d = display(sh, addr(r, c)); row.push(d.text); } rows.push(row.join("\t")); }
  navigator.clipboard.writeText(rows.join("\n")).catch(() => {});
  ws.clip = { g, sheet: active, cells: Array.from({ length: g.r2 - g.r1 + 1 }, (_, i) => Array.from({ length: g.c2 - g.c1 + 1 }, (_, j) => sh.cells[addr(g.r1 + i, g.c1 + j)] || null)), text: rows.join("\n") };
  if (cut) clearSelection();
}

async function paste() {
  let text = "";
  try { text = await navigator.clipboard.readText(); } catch (_) {}
  snapshot();
  const sh = cur();
  if (ws.clip && (text === ws.clip.text || !text)) {
    ws.clip.cells.forEach((row, i) => row.forEach((c, j) => { const a = addr(sel.r + i, sel.c + j); if (!c) delete sh.cells[a]; else sh.cells[a] = { ...c, v: typeof c.v === "string" && c.v.startsWith("=") ? shift(c.v, sel.r - ws.clip.g.r1, sel.c - ws.clip.g.c1) : c.v }; }));
  } else if (text) {
    text.replace(/\r/g, "").replace(/\n$/, "").split("\n").forEach((line, i) => line.split("\t").forEach((v, j) => setRaw(sh, addr(sel.r + i, sel.c + j), v)));
  }
  changed();
}

// --- charts ---------------------------------------------------------------------------------
function chart(kind) {
  const g = range(), sh = cur();
  if (g.c1 === g.c2 && g.r1 === g.r2) return toast("Select a range with labels in the first column and numbers beside them");
  memo = new Map();
  const headerIsText = typeof value(sh, addr(g.r1, g.c1 + 1)) !== "number";
  const top = headerIsText ? g.r1 + 1 : g.r1;
  const labels = [], series = [];
  for (let c = g.c1 + 1; c <= g.c2; c++) series.push({ name: headerIsText ? String(value(sh, addr(g.r1, c))) : colName(c), values: [] });
  for (let r = top; r <= g.r2; r++) { labels.push(String(value(sh, addr(r, g.c1)))); series.forEach((s, i) => { const v = value(sh, addr(r, g.c1 + 1 + i)); s.values.push(typeof v === "number" ? v : 0); }); }
  if (!series.length) return toast("Select at least two columns");
  const W = 640, H = 360, pad = 44, colors = ["#4e79a7", "#f28e2b", "#e15759", "#76b7b2", "#59a14f", "#edc948"];
  const all = series.flatMap((s) => s.values), max = Math.max(0, ...all), min = Math.min(0, ...all), span = max - min || 1;
  const y = (v) => H - pad - ((v - min) / span) * (H - pad * 2);
  const step = (W - pad * 2) / Math.max(1, labels.length);
  let marks = "";
  if (kind === "pie") {
    const vals = series[0].values.map((v) => Math.max(0, v)), total = vals.reduce((a, b) => a + b, 0) || 1;
    let a0 = -Math.PI / 2;
    vals.forEach((v, i) => { const a1 = a0 + (v / total) * Math.PI * 2, cx = W / 2, cy = H / 2, R = 140; marks += `<path d="M${cx},${cy} L${cx + R * Math.cos(a0)},${cy + R * Math.sin(a0)} A${R},${R} 0 ${a1 - a0 > Math.PI ? 1 : 0} 1 ${cx + R * Math.cos(a1)},${cy + R * Math.sin(a1)} Z" fill="${colors[i % colors.length]}"><title>${esc(labels[i])}: ${v}</title></path>`; a0 = a1; });
  } else {
    marks += `<line x1="${pad}" y1="${y(0)}" x2="${W - pad}" y2="${y(0)}" stroke="#999"/>`;
    series.forEach((s, si) => {
      if (kind === "bar") s.values.forEach((v, i) => { const bw = step / (series.length + 1); marks += `<rect x="${pad + i * step + bw * (si + 0.5)}" y="${Math.min(y(v), y(0))}" width="${bw}" height="${Math.abs(y(v) - y(0))}" fill="${colors[si % colors.length]}"><title>${esc(labels[i])}: ${v}</title></rect>`; });
      else marks += `<polyline fill="none" stroke="${colors[si % colors.length]}" stroke-width="2.5" points="${s.values.map((v, i) => `${pad + i * step + step / 2},${y(v)}`).join(" ")}"/>`;
    });
    labels.forEach((l, i) => { if (labels.length <= 24 || i % Math.ceil(labels.length / 24) === 0) marks += `<text x="${pad + i * step + step / 2}" y="${H - pad + 16}" text-anchor="middle" font-size="11" fill="#555">${esc(l.slice(0, 12))}</text>`; });
    [min, (min + max) / 2, max].forEach((v) => { marks += `<text x="${pad - 6}" y="${y(v) + 4}" text-anchor="end" font-size="11" fill="#555">${+v.toPrecision(4)}</text>`; });
  }
  const legend = series.map((s, i) => `<span style="display:inline-flex;gap:6px;align-items:center;margin-right:12px"><i style="width:10px;height:10px;border-radius:2px;background:${colors[i % colors.length]}"></i>${esc(s.name)}</span>`).join("");
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" font-family="system-ui,sans-serif"><rect width="100%" height="100%" fill="#fff"/>${marks}</svg>`;
  const box = el("div", { style: { background: "#fff", borderRadius: "8px", padding: "8px" } });
  box.innerHTML = svg + `<div style="color:#333;font-size:12px;padding:4px 8px">${legend}</div>`;
  dialog({ title: "Chart", body: box, buttons: [{ label: "Copy SVG", value: "copy" }, { label: "Save SVG…", value: "save" }, { label: "Close", value: null, primary: true }] }).then((v) => {
    if (v === "copy") navigator.clipboard.writeText(svg).then(() => toast("Chart copied as SVG"));
    if (v === "save") saveFile("chart.svg", [{ name: "SVG", ext: ["svg"] }], "sheets-chart", svg).catch(errorToast);
  });
}

// --- files ----------------------------------------------------------------------------------
function csvParse(t, sep) {
  const rows = [[]];
  let field = "", quoted = false;
  for (let i = 0; i < t.length; i++) {
    const ch = t[i];
    if (quoted) { if (ch === '"') { if (t[i + 1] === '"') { field += '"'; i++; } else quoted = false; } else field += ch; continue; }
    if (ch === '"') quoted = true;
    else if (ch === sep) { rows[rows.length - 1].push(field); field = ""; }
    else if (ch === "\n") { rows[rows.length - 1].push(field); field = ""; rows.push([]); }
    else if (ch !== "\r") field += ch;
  }
  rows[rows.length - 1].push(field);
  if (rows.length && rows[rows.length - 1].length === 1 && rows[rows.length - 1][0] === "") rows.pop();
  return rows;
}

function sheetFromRows(name, rows) {
  const sh = newSheet(name);
  rows.forEach((row, r) => row.forEach((v, c) => { if (v !== "") sh.cells[addr(r, c)] = { v }; }));
  sh.rows = Math.max(200, rows.length + 50);
  sh.cols = Math.max(26, ...rows.map((r) => r.length + 5));
  return sh;
}

function toCsv(sep) {
  const sh = cur();
  memo = new Map();
  let maxR = 0, maxC = 0;
  for (const a of Object.keys(sh.cells)) { const p = parseAddr(a); maxR = Math.max(maxR, p.r); maxC = Math.max(maxC, p.c); }
  const lines = [];
  for (let r = 0; r <= maxR; r++) {
    const row = [];
    for (let c = 0; c <= maxC; c++) { const v = sh.cells[addr(r, c)] ? display(sh, addr(r, c)).text : ""; row.push(/[",\n\t;]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v); }
    lines.push(row.join(sep));
  }
  return lines.join("\r\n") + "\r\n";
}

async function fromXlsx(bytes) {
  const files = await unzip(bytes);
  const strings = [];
  const ss = files.get("xl/sharedStrings.xml");
  if (ss) for (const si of parseXml(text(ss)).getElementsByTagName("si")) strings.push([...si.getElementsByTagName("t")].map((t) => t.textContent).join(""));
  const wb = parseXml(text(files.get("xl/workbook.xml")));
  const rels = parseXml(text(files.get("xl/_rels/workbook.xml.rels")));
  const target = {};
  for (const r of rels.getElementsByTagName("Relationship")) target[r.getAttribute("Id")] = r.getAttribute("Target");
  const sheets = [];
  for (const s of wb.getElementsByTagName("sheet")) {
    const rid = s.getAttribute("r:id") || s.getAttributeNS("http://schemas.openxmlformats.org/officeDocument/2006/relationships", "id");
    const path = "xl/" + String(target[rid] || "").replace(/^\/?xl\//, "");
    const doc = files.get(path);
    if (!doc) continue;
    const sh = newSheet(s.getAttribute("name") || "Sheet" + (sheets.length + 1));
    let maxR = 0, maxC = 0;
    for (const c of parseXml(text(doc)).getElementsByTagName("c")) {
      const a = c.getAttribute("r"), p = parseAddr(a || "");
      if (!p) continue;
      const t = c.getAttribute("t"), f = c.getElementsByTagName("f")[0], v = c.getElementsByTagName("v")[0];
      let val = "";
      if (f && f.textContent) val = "=" + f.textContent;
      else if (t === "s" && v) val = strings[+v.textContent] ?? "";
      else if (t === "inlineStr") val = [...c.getElementsByTagName("t")].map((x) => x.textContent).join("");
      else if (t === "b" && v) val = v.textContent === "1" ? "TRUE" : "FALSE";
      else if (v) val = v.textContent;
      if (val !== "") { sh.cells[a] = { v: val }; maxR = Math.max(maxR, p.r); maxC = Math.max(maxC, p.c); }
    }
    sh.rows = Math.max(200, maxR + 50); sh.cols = Math.max(26, maxC + 5);
    sheets.push(sh);
  }
  if (!sheets.length) throw new Error("the workbook has no sheets");
  return { sheets };
}

async function toXlsx() {
  const sheetXml = (sh) => {
    memo = new Map();
    const rows = new Map();
    for (const [a, c] of Object.entries(sh.cells)) { const p = parseAddr(a); if (!rows.has(p.r)) rows.set(p.r, []); rows.get(p.r).push([p.c, a, c]); }
    const body = [...rows.keys()].sort((x, y) => x - y).map((r) => `<row r="${r + 1}">${rows.get(r).sort((x, y) => x[0] - y[0]).map(([, a, c]) => {
      const st = c.s && c.s.b ? ' s="1"' : "";
      if (typeof c.v === "string" && c.v.startsWith("=")) { const v = value(sh, a); return typeof v === "number" ? `<c r="${a}"${st}><f>${xml(c.v.slice(1))}</f><v>${v}</v></c>` : `<c r="${a}"${st} t="str"><f>${xml(c.v.slice(1))}</f><v>${xml(v instanceof FormulaError ? v.code : String(v))}</v></c>`; }
      const v = value(sh, a);
      return typeof v === "number" ? `<c r="${a}"${st}><v>${v}</v></c>` : c.v === "" ? "" : `<c r="${a}"${st} t="inlineStr"><is><t xml:space="preserve">${xml(c.v)}</t></is></c>`;
    }).join("")}</row>`).join("");
    const cols = Object.keys(sh.colW).length ? `<cols>${Object.entries(sh.colW).map(([c, w]) => `<col min="${+c + 1}" max="${+c + 1}" width="${(w / 7).toFixed(1)}" customWidth="1"/>`).join("")}</cols>` : "";
    return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">${cols}<sheetData>${body}</sheetData></worksheet>`;
  };
  const n = book.sheets.length;
  const files = [
    { name: "[Content_Types].xml", data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>${book.sheets.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join("")}</Types>` },
    { name: "_rels/.rels", data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>` },
    { name: "xl/workbook.xml", data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>${book.sheets.map((s, i) => `<sheet name="${xml(s.name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join("")}</sheets><calcPr fullCalcOnLoad="1"/></workbook>` },
    { name: "xl/_rels/workbook.xml.rels", data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${book.sheets.map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join("")}<Relationship Id="rId${n + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>` },
    { name: "xl/styles.xml", data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border/></borders><cellStyleXfs count="1"><xf/></cellStyleXfs><cellXfs count="2"><xf fontId="0"/><xf fontId="1" applyFont="1"/></cellXfs></styleSheet>` },
    ...book.sheets.map((s, i) => ({ name: `xl/worksheets/sheet${i + 1}.xml`, data: sheetXml(s) })),
  ];
  return zip(files);
}

async function guard() { return !ws.dirty || confirm("Discard unsaved changes?", `${ws.name} has changes that are not saved.`, "Discard", true); }

function load(b, path, name) {
  book = b; active = 0; sel = { r: 0, c: 0, r2: 0, c2: 0 }; undo = []; redo = [];
  ws.path = path; ws.name = name; ws.dirty = false;
  draw(); ctxRef && ctxRef.refresh();
}

async function open(path) {
  if (!(await guard())) return;
  const bytes = await fs.read(path), ext = extOf(path), name = baseName(path);
  if (ext === "xlsx") load(await fromXlsx(bytes), path, name);
  else if (ext === "csv" || ext === "tsv") { const t = text(bytes); const sep = ext === "tsv" ? "\t" : (t.split("\n")[0].match(/;/g) || []).length > (t.split("\n")[0].match(/,/g) || []).length ? ";" : ","; load({ sheets: [sheetFromRows(name.replace(/\.[^.]+$/, ""), csvParse(t, sep))] }, null, name); }
  else load(JSON.parse(text(bytes)), path, name);
}

async function saveAs(format) {
  commit();
  const stem = ws.name.replace(/\.[^.]+$/, "") || "Book1";
  const make = { xlsx: [{ name: "Excel Workbook", ext: ["xlsx"] }, toXlsx], cascadesheet: [{ name: "Cascade Sheet", ext: ["cascadesheet"] }, () => JSON.stringify(book)], csv: [{ name: "CSV (this sheet)", ext: ["csv"] }, () => toCsv(",")], tsv: [{ name: "Tab-separated (this sheet)", ext: ["tsv"] }, () => toCsv("\t")] }[format];
  const path = await saveFile(`${stem}.${make[0].ext[0]}`, [make[0]], "sheets-save", await make[1]());
  if (path && (format === "xlsx" || format === "cascadesheet")) { ws.path = path; ws.name = baseName(path); ws.dirty = false; ctxRef.refresh(); }
}

async function saveBook() {
  commit();
  if (!ws.path) return saveAs("xlsx");
  await fs.write(ws.path, extOf(ws.path) === "xlsx" ? await toXlsx() : new TextEncoder().encode(JSON.stringify(book)));
  ws.dirty = false; ctxRef.refresh(); toast("Saved " + ws.name, { icon: "save" });
}

function print() {
  const sh = cur();
  memo = new Map();
  let maxR = 0, maxC = 0;
  for (const a of Object.keys(sh.cells)) { const p = parseAddr(a); maxR = Math.max(maxR, p.r); maxC = Math.max(maxC, p.c); }
  let rows = "";
  for (let r = 0; r <= maxR; r++) { rows += "<tr>"; for (let c = 0; c <= maxC; c++) { const a = addr(r, c), d = sh.cells[a] ? display(sh, a) : { text: "", cls: "" }; rows += `<td style="${d.cls === "num" ? "text-align:right;" : ""}${sh.cells[a] && sh.cells[a].s && sh.cells[a].s.b ? "font-weight:700" : ""}">${esc(d.text)}</td>`; } rows += "</tr>"; }
  printHtml(`<!doctype html><html><head><meta charset="utf-8"><title>${esc(sh.name)}</title><style>@page{margin:15mm}body{font:10pt Calibri,Carlito,sans-serif}table{border-collapse:collapse}td{border:1px solid #ccc;padding:2px 6px}</style></head><body><table>${rows}</table></body></html>`);
}

// --- workspace ------------------------------------------------------------------------------
function onKey(e) {
  if (editing || document.activeElement === formulaInput || document.activeElement === nameBox) return;
  const mod = e.ctrlKey || e.metaKey;
  const k = e.key;
  if (mod && k.toLowerCase() === "c") { e.preventDefault(); copy(false); return; }
  if (mod && k.toLowerCase() === "x") { e.preventDefault(); copy(true); return; }
  if (mod && k.toLowerCase() === "v") { e.preventDefault(); paste(); return; }
  if (mod && k.toLowerCase() === "z") { e.preventDefault(); e.shiftKey ? restore(redo, undo) : restore(undo, redo); return; }
  if (mod && k.toLowerCase() === "y") { e.preventDefault(); restore(redo, undo); return; }
  if (mod && k.toLowerCase() === "d") { e.preventDefault(); fill(true); return; }
  if (mod && k.toLowerCase() === "r") { e.preventDefault(); fill(false); return; }
  if (mod && k.toLowerCase() === "b") { e.preventDefault(); styleSelection({ b: "toggle" }); return; }
  if (mod && k.toLowerCase() === "i") { e.preventDefault(); styleSelection({ i: "toggle" }); return; }
  if (mod && k.toLowerCase() === "a") { e.preventDefault(); sel = { r: 0, c: 0, r2: cur().rows - 1, c2: cur().cols - 1 }; draw(); return; }
  const arrows = { ArrowUp: [-1, 0], ArrowDown: [1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1] };
  if (arrows[k]) { e.preventDefault(); move(...arrows[k], e.shiftKey); return; }
  if (k === "Enter") { e.preventDefault(); move(e.shiftKey ? -1 : 1, 0); return; }
  if (k === "Tab") { e.preventDefault(); move(0, e.shiftKey ? -1 : 1); return; }
  if (k === "F2") { e.preventDefault(); startEdit(); return; }
  if (k === "Delete" || k === "Backspace") { e.preventDefault(); clearSelection(); return; }
  if (k.length === 1 && !mod && !e.altKey) { e.preventDefault(); startEdit(k); }
}

function commands() {
  const C = (id, label, fn, extra = {}) => ({ id: "sheets." + id, label, run: fn, scope: "sheets", ...extra });
  registerAll([
    C("new", "New Workbook", async () => { if (await guard()) load({ sheets: [newSheet("Sheet1")] }, null, "Book1"); }, { key: "Mod+N", icon: "plus", category: "File" }),
    C("open", "Open…", async () => { const p = await openFile(FILTERS, "sheets-open"); if (p) open(p).catch(errorToast); }, { icon: "open", category: "File" }),
    C("save", "Save", () => saveBook().catch(errorToast), { key: "Mod+S", icon: "save", category: "File" }),
    C("saveXlsx", "Save as Excel (.xlsx)…", () => saveAs("xlsx").catch(errorToast), { key: "Mod+Shift+S", category: "File" }),
    C("saveCascade", "Save as Cascade Sheet…", () => saveAs("cascadesheet").catch(errorToast), { category: "File" }),
    C("exportCsv", "Export Sheet as CSV…", () => saveAs("csv").catch(errorToast), { category: "File" }),
    C("exportTsv", "Export Sheet as Tab-separated…", () => saveAs("tsv").catch(errorToast), { category: "File" }),
    C("print", "Print or Save as PDF…", print, { key: "Mod+P", category: "File" }),
    C("undo", "Undo", () => restore(undo, redo), { category: "Edit" }),
    C("redo", "Redo", () => restore(redo, undo), { category: "Edit" }),
    C("fillDown", "Fill Down", () => fill(true), { category: "Edit" }),
    C("fillRight", "Fill Right", () => fill(false), { category: "Edit" }),
    C("clear", "Clear Contents", clearSelection, { category: "Edit" }),
    C("rowAbove", "Insert Row Above", () => insert("row", range().r1, range().r2 - range().r1 + 1), { category: "Insert" }),
    C("colLeft", "Insert Column Left", () => insert("col", range().c1, range().c2 - range().c1 + 1), { category: "Insert" }),
    C("delRows", "Delete Rows", () => insert("row", range().r1, -(range().r2 - range().r1 + 1)), { category: "Insert" }),
    C("delCols", "Delete Columns", () => insert("col", range().c1, -(range().c2 - range().c1 + 1)), { category: "Insert" }),
    C("sum", "AutoSum", autoSum, { key: "Alt+=", category: "Insert" }),
    C("sortAsc", "Sort A → Z", () => sortSelection(false), { category: "Data" }),
    C("sortDesc", "Sort Z → A", () => sortSelection(true), { category: "Data" }),
    C("chartBar", "Bar Chart", () => chart("bar"), { category: "Insert" }),
    C("chartLine", "Line Chart", () => chart("line"), { category: "Insert" }),
    C("chartPie", "Pie Chart", () => chart("pie"), { category: "Insert" }),
    C("deleteSheet", "Delete Sheet", async () => { if (book.sheets.length < 2) return toast("A workbook keeps at least one sheet"); if (await confirm("Delete sheet?", `Delete ${cur().name}?`, "Delete", true)) { snapshot(); book.sheets.splice(active, 1); active = Math.max(0, active - 1); changed(); } }, { category: "Edit" }),
  ]);
}

function menus() {
  const I = (id) => item("sheets." + id);
  return withExtensions("sheets", [
    { label: "File", items: () => [I("new"), I("open"), "-", I("save"), I("saveXlsx"), I("saveCascade"), "-", I("exportCsv"), I("exportTsv"), "-", I("print")] },
    { label: "Edit", items: () => [I("undo"), I("redo"), "-", I("fillDown"), I("fillRight"), I("clear"), "-", I("deleteSheet")] },
    { label: "Insert", items: () => [I("rowAbove"), I("colLeft"), I("delRows"), I("delCols"), "-", I("sum"), "-", I("chartBar"), I("chartLine"), I("chartPie")] },
    { label: "Data", items: () => [I("sortAsc"), I("sortDesc")] },
    { label: "View", items: () => [item("app.theme")] },
  ]);
}

export default Object.assign(ws, {
  menus,
  fileFilters: () => FILTERS,
  docTitle: () => ws.name + (ws.dirty ? " — Edited" : ""),
  dirty: () => ws.dirty,
  open: (path) => open(path),
  activate() { draw(); },
  api: {
    get book() { return book; },
    // The value shown in a cell of the current sheet, e.g. value("B2").
    value: (a) => value(cur(), a),
    // Sets a cell of the current sheet to text, a number or a formula.
    set: (a, v) => { snapshot(); setRaw(cur(), a, String(v)); changed(); },
  },
  async mount(root, context) {
    ctxRef = context;
    if (!document.getElementById("sheetsCss")) document.head.insertAdjacentHTML("beforeend", CSS);
    commands();
    const fmt = (label, fn, title, style = {}) => el("button.fmt", { type: "button", title, style, on: { click: fn } }, label);
    const numFmt = el("select.field", { title: "Number format", on: { change: (e) => styleSelection({ fmt: e.target.value }) } }, FORMATS.map(([v, l]) => el("option", { value: v }, l)));
    const fillColor = el("input", { type: "color", value: "#fff2cc", title: "Fill colour", style: { width: "28px", height: "24px", border: 0, background: "none" }, on: { input: (e) => styleSelection({ fill: e.target.value }) } });
    const textColor = el("input", { type: "color", value: "#1d1d1f", title: "Text colour", style: { width: "28px", height: "24px", border: 0, background: "none" }, on: { input: (e) => styleSelection({ color: e.target.value }) } });
    const bar = el("div.sh-bar",
      fmt("B", () => styleSelection({ b: "toggle" }), "Bold (" + keyLabel("Mod+B") + ")", { fontWeight: 800 }), fmt("I", () => styleSelection({ i: "toggle" }), "Italic", { fontStyle: "italic" }), fmt("U", () => styleSelection({ u: "toggle" }), "Underline", { textDecoration: "underline" }), el("span.sep"),
      fmt("⇤", () => styleSelection({ align: "left" }), "Align left"), fmt("≡", () => styleSelection({ align: "center" }), "Centre"), fmt("⇥", () => styleSelection({ align: "right" }), "Align right"), el("span.sep"),
      numFmt, fillColor, textColor, fmt("⌫", () => styleSelection({ fill: null, color: null, b: null, i: null, u: null, align: null, fmt: null }), "Clear formatting"), el("span.sep"),
      fmt("Σ", autoSum, "AutoSum"), fmt("A↓", () => sortSelection(false), "Sort A to Z"), fmt("Z↓", () => sortSelection(true), "Sort Z to A"), el("span.sep"),
      iconButton("histogram", "Bar chart", () => chart("bar")), iconButton("wave", "Line chart", () => chart("line")), fmt("◔", () => chart("pie"), "Pie chart"),
      el("span", { style: { flex: 1 } }), iconButton("export", "Print or save as PDF", print));
    nameBox = el("input.field.name", { title: "Cell", on: { keydown: (e) => { e.stopPropagation(); if (e.key === "Enter") { const [a, b] = e.target.value.toUpperCase().split(":"); const p = parseAddr(a), q = b ? parseAddr(b) : p; if (p && q) { sel = { r: p.r, c: p.c, r2: q.r, c2: q.c }; draw(); gridBox.focus(); } } } } });
    formulaInput = el("input.field.formula", { placeholder: "Value or =formula", on: { keydown: (e) => { e.stopPropagation(); if (e.key === "Enter") { commit(e.target.value); gridBox.focus(); move(1, 0); } if (e.key === "Escape") { e.target.value = raw(cur(), addr(sel.r, sel.c)); gridBox.focus(); } } } });
    gridBox = el("div.sh-grid", { tabindex: 0 });
    let dragging = false;
    gridBox.addEventListener("mousedown", (e) => {
      const td = e.target.closest("td[data-a]"), th = e.target.closest("th");
      if (td && td.querySelector("input")) return;
      commit();
      if (td) { const p = parseAddr(td.dataset.a); if (e.shiftKey) { sel.r2 = p.r; sel.c2 = p.c; } else sel = { r: p.r, c: p.c, r2: p.r, c2: p.c }; dragging = true; draw(); gridBox.focus(); }
      else if (th && th.dataset.col) { const c = +th.dataset.col; sel = { r: 0, c, r2: cur().rows - 1, c2: c }; draw(); }
      else if (th && th.dataset.row) { const r = +th.dataset.row; sel = { r, c: 0, r2: r, c2: cur().cols - 1 }; draw(); }
    });
    gridBox.addEventListener("mouseover", (e) => { if (!dragging) return; const td = e.target.closest("td[data-a]"); if (!td) return; const p = parseAddr(td.dataset.a); if (p.r !== sel.r2 || p.c !== sel.c2) { sel.r2 = p.r; sel.c2 = p.c; draw(); } });
    window.addEventListener("mouseup", () => { dragging = false; });
    gridBox.addEventListener("dblclick", (e) => { if (e.target.closest("td[data-a]")) startEdit(); });
    gridBox.addEventListener("keydown", (e) => { e.stopPropagation(); onKey(e); });
    tabsBar = el("div.sh-tabs");
    root.append(el("div.sh-root", bar, el("div.sh-fx", nameBox, el("span", { style: { fontStyle: "italic", opacity: 0.7 } }, "fx"), formulaInput), gridBox, tabsBar));
    const draft = store("sheets:draft", null);
    load(draft || { sheets: [newSheet("Sheet1")] }, null, "Book1");
    setInterval(() => { if (ws.dirty && !ws.path) { const s = JSON.stringify(book); save("sheets:draft", s.length < 2_000_000 ? book : null); } }, 5000);
  },
});
