// Docs (after Word): a page-sized rich-text editor with paragraph styles, fonts, lists, tables, pictures, find and
// replace, an outline and a live word count. Opens and saves Word (.docx), HTML, Markdown and plain text, keeps its
// own .cascadedoc, and prints or saves as PDF.

import { el, clear, iconButton, sheet, confirm, toast, errorToast, store, save, keyLabel } from "../ui.js";
import { icon } from "../icons.js";
import { split, dock } from "../dock.js";
import { registerAll, item, run } from "../commands.js";
import { fs } from "../bridge.js";
import { withExtensions } from "../app.js";
import { render as markdown } from "../notes/markdown.js";
import { xml, zip, unzip, text, parseXml, openFile, saveFile, printHtml, baseName, extOf, toBase64 } from "./common.js";

const ws = { id: "docs", title: "Docs", path: null, name: "Untitled", dirty: false };
let ctxRef, page, outlineBox, styleSel, fontSel, sizeSel, wordsLabel;

const STYLES = [["p", "Normal"], ["h1", "Heading 1"], ["h2", "Heading 2"], ["h3", "Heading 3"], ["blockquote", "Quote"], ["pre", "Code"]];
const FONTS = ["Calibri, Carlito, sans-serif", "Georgia, serif", "Times New Roman, serif", "Arial, Helvetica, sans-serif", "Cascade Sans, system-ui, sans-serif", "Garamond, serif", "Courier New, monospace"];
const SIZES = [8, 9, 10, 11, 12, 14, 16, 18, 20, 24, 28, 36, 48, 72];
const FILTERS = [{ name: "Documents", ext: ["docx", "cascadedoc", "html", "htm", "md", "markdown", "txt"] }];

const CSS = `<style id="docsCss">
.docs-center{height:100%;display:flex;flex-direction:column;min-width:0;background:var(--bg)}
.docs-bar{display:flex;flex-wrap:wrap;gap:4px;align-items:center;padding:6px 10px;border-bottom:1px solid var(--border-soft);background:var(--panel)}
.docs-bar .sep{width:1px;height:20px;background:var(--border-soft);margin:0 4px}
.docs-bar button.fmt{min-width:28px;height:26px;border:1px solid transparent;border-radius:6px;background:none;color:var(--text);cursor:pointer;font:600 13px var(--font)}
.docs-bar button.fmt:hover{background:var(--hover,rgba(127,127,127,.15))}
.docs-scroll{flex:1;overflow:auto;padding:28px 0 60px}
.doc-page{width:794px;min-height:1123px;margin:0 auto;background:#fff;color:#1d1d1f;box-shadow:0 2px 14px rgba(0,0,0,.25);padding:96px 96px;box-sizing:border-box;outline:none;font:11pt/1.5 Calibri,Carlito,sans-serif;user-select:text;cursor:text}
.doc-page h1{font-size:22pt;margin:.6em 0 .3em}.doc-page h2{font-size:16pt;margin:.6em 0 .3em}.doc-page h3{font-size:13pt;margin:.6em 0 .3em}
.doc-page p{margin:0 0 .6em}.doc-page blockquote{border-left:3px solid #c8c8c8;margin:.6em 0;padding:.1em 1em;color:#555}
.doc-page pre{background:#f4f4f6;padding:.6em .8em;border-radius:4px;font:10pt Menlo,Consolas,monospace;white-space:pre-wrap}
.doc-page table{border-collapse:collapse;width:100%;margin:.6em 0}.doc-page td,.doc-page th{border:1px solid #bbb;padding:4px 6px;min-width:40px;vertical-align:top}
.doc-page img{max-width:100%}.doc-page hr.page-break{border:0;border-top:1px dashed #aaa;margin:24px -96px;page-break-after:always}
.doc-page a{color:#0b63ce}
.docs-outline .row{cursor:pointer;padding:3px 8px;border-radius:5px}.docs-outline .row:hover{background:var(--hover,rgba(127,127,127,.15))}
</style>`;

const PRINT_CSS = `@page{size:A4;margin:25mm}body{font:11pt/1.5 Calibri,Carlito,sans-serif;color:#000}h1{font-size:22pt}h2{font-size:16pt}h3{font-size:13pt}blockquote{border-left:3px solid #ccc;margin:.6em 0;padding:.1em 1em;color:#444}pre{background:#f4f4f6;padding:.6em;font:10pt Menlo,Consolas,monospace;white-space:pre-wrap}table{border-collapse:collapse;width:100%}td,th{border:1px solid #999;padding:4px 6px}img{max-width:100%}hr.page-break{border:0;page-break-after:always}`;

// --- editing --------------------------------------------------------------------------------
function exec(cmd, value = null) {
  page.focus();
  document.execCommand(cmd, false, value);
  edited();
}

function edited() {
  ws.dirty = true;
  refreshOutline();
  countWords();
  ctxRef && ctxRef.refresh();
}

function countWords() {
  const t = page.innerText || "";
  const words = (t.match(/\S+/g) || []).length;
  const pages = Math.max(1, Math.ceil(page.scrollHeight / 1123));
  wordsLabel.textContent = `${words.toLocaleString()} words · ${t.replace(/\s/g, "").length.toLocaleString()} characters · ${pages} page${pages > 1 ? "s" : ""}`;
  ctxRef && ctxRef.statusRight(`${words} words`);
}

function refreshOutline() {
  clear(outlineBox);
  const heads = [...page.querySelectorAll("h1,h2,h3")];
  if (!heads.length) { outlineBox.append(el("div.empty", "Headings appear here.")); return; }
  for (const h of heads) outlineBox.append(el("div.row", { style: { paddingLeft: 8 + (+h.tagName[1] - 1) * 14 + "px" }, on: { click: () => h.scrollIntoView({ behavior: "smooth", block: "start" }) } }, h.textContent.slice(0, 80) || "(empty heading)"));
}

function syncToolbar() {
  const block = document.queryCommandValue("formatBlock").toLowerCase().replace(/[<>]/g, "") || "p";
  styleSel.value = STYLES.some(([t]) => t === block) ? block : "p";
}

function insertHtml(html) { exec("insertHTML", html); }

async function insertPicture() {
  const path = await openFile([{ name: "Pictures", ext: ["png", "jpg", "jpeg", "gif", "webp", "svg"] }], "docs-image");
  if (!path) return;
  const bytes = await fs.read(path);
  const mime = { jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", svg: "image/svg+xml" }[extOf(path)] || "image/png";
  insertHtml(`<img src="data:${mime};base64,${toBase64(bytes)}" alt="${xml(baseName(path))}">`);
}

async function insertTable() {
  const rows = el("input.field", { type: "number", value: 3, min: 1, max: 50 }), cols = el("input.field", { type: "number", value: 3, min: 1, max: 20 });
  if (!(await sheet({ title: "Insert Table", body: el("div", { style: { display: "grid", gap: "8px", width: "240px" } }, el("label", "Rows ", rows), el("label", "Columns ", cols)), buttons: [{ label: "Cancel", value: null }, { label: "Insert", value: true, primary: true }] }))) return;
  const r = Math.min(50, Math.max(1, +rows.value)), c = Math.min(20, Math.max(1, +cols.value));
  insertHtml(`<table>${Array.from({ length: r }, () => `<tr>${"<td><br></td>".repeat(c)}</tr>`).join("")}</table><p><br></p>`);
}

async function findReplace() {
  const find = el("input.field", { placeholder: "Find" }), repl = el("input.field", { placeholder: "Replace with" }), caseBox = el("input", { type: "checkbox" });
  [find, repl].forEach((i) => i.addEventListener("keydown", (e) => e.stopPropagation()));
  const go = await sheet({ title: "Find and Replace", body: el("div", { style: { display: "grid", gap: "8px", width: "320px" } }, find, repl, el("label", caseBox, " Match case")), buttons: [{ label: "Cancel", value: null }, { label: "Find Next", value: "find" }, { label: "Replace All", value: "all", primary: true }], onOpen: () => find.focus() });
  if (!go || !find.value) return;
  if (go === "find") { if (!window.find(find.value, caseBox.checked, false, true)) toast("Not found"); return; }
  const walker = document.createTreeWalker(page, NodeFilter.SHOW_TEXT);
  const re = new RegExp(find.value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), caseBox.checked ? "g" : "gi");
  let n = 0;
  while (walker.nextNode()) { const node = walker.currentNode; const v = node.nodeValue.replace(re, () => { n++; return repl.value; }); if (v !== node.nodeValue) node.nodeValue = v; }
  toast(n ? `Replaced ${n}` : "Not found");
  if (n) edited();
}

// --- Word (.docx) -----------------------------------------------------------------------------
function runXml(node, fmt, media) {
  if (node.nodeType === 3) {
    const t = node.nodeValue;
    if (!t) return "";
    const rpr = [fmt.b && "<w:b/>", fmt.i && "<w:i/>", fmt.u && '<w:u w:val="single"/>', fmt.s && "<w:strike/>", fmt.code && '<w:rFonts w:ascii="Consolas" w:hAnsi="Consolas"/>', fmt.color && `<w:color w:val="${fmt.color}"/>`, fmt.size && `<w:sz w:val="${fmt.size}"/>`].filter(Boolean).join("");
    return `<w:r>${rpr ? `<w:rPr>${rpr}</w:rPr>` : ""}<w:t xml:space="preserve">${xml(t)}</w:t></w:r>`;
  }
  if (node.nodeType !== 1) return "";
  const tag = node.tagName.toLowerCase();
  if (tag === "br") return "<w:r><w:br/></w:r>";
  if (tag === "img") return imageXml(node, media);
  const f = { ...fmt };
  if (tag === "b" || tag === "strong") f.b = true;
  if (tag === "i" || tag === "em") f.i = true;
  if (tag === "u") f.u = true;
  if (tag === "s" || tag === "strike" || tag === "del") f.s = true;
  if (tag === "code") f.code = true;
  const st = node.style || {};
  if (st.fontWeight === "bold" || +st.fontWeight >= 600) f.b = true;
  if (st.fontStyle === "italic") f.i = true;
  if ((st.textDecoration || "").includes("underline")) f.u = true;
  const color = st.color || node.getAttribute("color");
  if (color) { const hex = toHex(color); if (hex) f.color = hex; }
  const px = parseFloat(st.fontSize);
  if (px) f.size = Math.round(px * 0.75 * 2);
  return [...node.childNodes].map((c) => runXml(c, f, media)).join("");
}

function toHex(c) {
  const ctx = document.createElement("canvas").getContext("2d");
  ctx.fillStyle = "#000"; ctx.fillStyle = c;
  const v = ctx.fillStyle;
  return v.startsWith("#") ? v.slice(1).toUpperCase() : null;
}

function imageXml(img, media) {
  const m = /^data:image\/(png|jpeg|gif);base64,(.+)$/.exec(img.getAttribute("src") || "");
  if (!m) return "";
  const id = media.length + 1, ext = m[1] === "jpeg" ? "jpg" : m[1];
  media.push({ name: `word/media/image${id}.${ext}`, data: Uint8Array.from(atob(m[2]), (c) => c.charCodeAt(0)), rid: `rIdImg${id}`, ext });
  const w = Math.min(img.naturalWidth || 400, 600), h = Math.round(w * ((img.naturalHeight || 300) / (img.naturalWidth || 400)));
  const cx = w * 9525, cy = h * 9525;
  return `<w:r><w:drawing><wp:inline><wp:extent cx="${cx}" cy="${cy}"/><wp:docPr id="${id}" name="Picture ${id}"/><a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:nvPicPr><pic:cNvPr id="${id}" name="image${id}.${ext}"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="rIdImg${id}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r>`;
}

function paraXml(node, style, media, extra = "") {
  const align = { center: "center", right: "right", justify: "both" }[(node.style && node.style.textAlign) || node.getAttribute && node.getAttribute("align")] || "";
  const ppr = [style && `<w:pStyle w:val="${style}"/>`, extra, align && `<w:jc w:val="${align}"/>`].filter(Boolean).join("");
  return `<w:p>${ppr ? `<w:pPr>${ppr}</w:pPr>` : ""}${[...node.childNodes].map((c) => runXml(c, {}, media)).join("")}</w:p>`;
}

function blocksXml(root, media) {
  const out = [];
  const inline = [];
  const flush = () => { if (inline.length) { const span = document.createElement("span"); inline.splice(0).forEach((n) => span.append(n.cloneNode(true))); out.push(paraXml(span, null, media)); } };
  for (const node of [...root.childNodes]) {
    const tag = node.nodeType === 1 ? node.tagName.toLowerCase() : "#text";
    if (tag === "#text" || ["b", "i", "u", "s", "strong", "em", "span", "a", "code", "img", "br", "font"].includes(tag)) { inline.push(node); continue; }
    flush();
    const STY = { h1: "Heading1", h2: "Heading2", h3: "Heading3", h4: "Heading3", blockquote: "Quote", pre: "Code" };
    if (STY[tag]) out.push(paraXml(node, STY[tag], media));
    else if (tag === "ul" || tag === "ol") for (const li of node.querySelectorAll(":scope > li")) out.push(paraXml(li, "ListParagraph", media, `<w:numPr><w:ilvl w:val="0"/><w:numId w:val="${tag === "ul" ? 1 : 2}"/></w:numPr>`));
    else if (tag === "table") {
      const rows = [...node.querySelectorAll("tr")].map((tr) => `<w:tr>${[...tr.children].map((td) => `<w:tc><w:tcPr><w:tcW w:w="0" w:type="auto"/></w:tcPr>${paraXml(td, null, media)}</w:tc>`).join("")}</w:tr>`).join("");
      out.push(`<w:tbl><w:tblPr><w:tblStyle w:val="TableGrid"/><w:tblW w:w="0" w:type="auto"/><w:tblBorders>${["top", "left", "bottom", "right", "insideH", "insideV"].map((s) => `<w:${s} w:val="single" w:sz="4" w:color="999999"/>`).join("")}</w:tblBorders></w:tblPr>${rows}</w:tbl>`);
    } else if (tag === "hr") out.push(node.classList.contains("page-break") ? '<w:p><w:r><w:br w:type="page"/></w:r></w:p>' : '<w:p><w:pPr><w:pBdr><w:bottom w:val="single" w:sz="6" w:color="999999"/></w:pBdr></w:pPr></w:p>');
    else if (tag === "div" && node.querySelector("p,h1,h2,h3,ul,ol,table,blockquote,pre,div")) out.push(...blocksXml(node, media));
    else out.push(paraXml(node, null, media));
  }
  flush();
  return out;
}

async function toDocx() {
  const media = [];
  const body = blocksXml(page, media).join("");
  const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"';
  const style = (id, name, rpr, ppr = "") => `<w:style w:type="paragraph" w:styleId="${id}"><w:name w:val="${name}"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/>${ppr ? `<w:pPr>${ppr}</w:pPr>` : ""}<w:rPr>${rpr}</w:rPr></w:style>`;
  const styles = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:styles ${W}><w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:cs="Calibri"/><w:sz w:val="22"/></w:rPr></w:rPrDefault><w:pPrDefault><w:pPr><w:spacing w:after="120" w:line="276" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults><w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style>${style("Heading1", "heading 1", '<w:b/><w:sz w:val="44"/>', '<w:keepNext/><w:spacing w:before="240"/><w:outlineLvl w:val="0"/>')}${style("Heading2", "heading 2", '<w:b/><w:sz w:val="32"/>', '<w:keepNext/><w:spacing w:before="200"/><w:outlineLvl w:val="1"/>')}${style("Heading3", "heading 3", '<w:b/><w:sz w:val="26"/>', '<w:keepNext/><w:outlineLvl w:val="2"/>')}${style("Quote", "Quote", '<w:i/><w:color w:val="555555"/>', '<w:ind w:left="567"/>')}${style("Code", "Code", '<w:rFonts w:ascii="Consolas" w:hAnsi="Consolas"/><w:sz w:val="20"/>')}${style("ListParagraph", "List Paragraph", "", '<w:ind w:left="720"/>')}<w:style w:type="table" w:styleId="TableGrid"><w:name w:val="Table Grid"/></w:style></w:styles>`;
  const level = (fmt, text) => `<w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="${fmt}"/><w:lvlText w:val="${text}"/><w:lvlJc w:val="left"/><w:pPr><w:ind w:left="720" w:hanging="360"/></w:pPr></w:lvl>`;
  const numbering = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:numbering ${W}><w:abstractNum w:abstractNumId="0">${level("bullet", "•")}</w:abstractNum><w:abstractNum w:abstractNumId="1">${level("decimal", "%1.")}</w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num><w:num w:numId="2"><w:abstractNumId w:val="1"/></w:num></w:numbering>`;
  const doc = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document ${W}><w:body>${body}<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="708" w:footer="708" w:gutter="0"/></w:sectPr></w:body></w:document>`;
  const types = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="png" ContentType="image/png"/><Default Extension="jpg" ContentType="image/jpeg"/><Default Extension="gif" ContentType="image/gif"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/><Override PartName="/word/numbering.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"/></Types>`;
  const rels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`;
  const docRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rIdStyles" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/><Relationship Id="rIdNum" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/numbering" Target="numbering.xml"/>${media.map((m) => `<Relationship Id="${m.rid}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/${m.name.split("/").pop()}"/>`).join("")}</Relationships>`;
  return zip([{ name: "[Content_Types].xml", data: types }, { name: "_rels/.rels", data: rels }, { name: "word/document.xml", data: doc }, { name: "word/styles.xml", data: styles }, { name: "word/numbering.xml", data: numbering }, { name: "word/_rels/document.xml.rels", data: docRels }, ...media.map((m) => ({ name: m.name, data: m.data }))]);
}

async function fromDocx(bytes) {
  const files = await unzip(bytes);
  const docXml = parseXml(text(files.get("word/document.xml")));
  const relsXml = parseXml(text(files.get("word/_rels/document.xml.rels")) || "<r/>");
  const rels = {};
  for (const r of relsXml.getElementsByTagName("Relationship")) rels[r.getAttribute("Id")] = r.getAttribute("Target");
  const W = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
  const attr = (n, name) => n && (n.getAttributeNS(W, name) || n.getAttribute("w:" + name));
  const child = (n, name) => n && [...n.children].find((c) => c.localName === name);
  const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const runs = (p) => {
    let html = "";
    for (const r of p.getElementsByTagNameNS(W, "r")) {
      const rpr = child(r, "rPr");
      let t = "";
      for (const c of r.children) {
        if (c.localName === "t") t += esc(c.textContent);
        else if (c.localName === "tab") t += "&emsp;";
        else if (c.localName === "br") t += attr(c, "type") === "page" ? '</p><hr class="page-break"><p>' : "<br>";
        else if (c.localName === "drawing") {
          const blip = c.getElementsByTagNameNS("http://schemas.openxmlformats.org/drawingml/2006/main", "blip")[0];
          const id = blip && (blip.getAttributeNS("http://schemas.openxmlformats.org/officeDocument/2006/relationships", "embed") || blip.getAttribute("r:embed"));
          const target = id && rels[id];
          const data = target && files.get("word/" + target.replace(/^\/?word\//, ""));
          if (data) { const ext = extOf(target); t += `<img src="data:${ext === "jpg" || ext === "jpeg" ? "image/jpeg" : "image/" + ext};base64,${toBase64(data)}">`; }
        }
      }
      if (!t) continue;
      if (rpr) {
        if (child(rpr, "b") && attr(child(rpr, "b"), "val") !== "0") t = `<b>${t}</b>`;
        if (child(rpr, "i") && attr(child(rpr, "i"), "val") !== "0") t = `<i>${t}</i>`;
        if (child(rpr, "u") && attr(child(rpr, "u"), "val") !== "none") t = `<u>${t}</u>`;
        if (child(rpr, "strike")) t = `<s>${t}</s>`;
        const color = attr(child(rpr, "color"), "val");
        if (color && /^[0-9a-f]{6}$/i.test(color)) t = `<span style="color:#${color}">${t}</span>`;
      }
      html += t;
    }
    return html;
  };
  const out = [];
  let list = null;
  const body = docXml.getElementsByTagNameNS(W, "body")[0];
  for (const n of body ? body.children : []) {
    if (n.localName === "p") {
      const ppr = child(n, "pPr"), style = (attr(child(ppr, "pStyle"), "val") || "").toLowerCase(), num = child(ppr, "numPr");
      const jc = attr(child(ppr, "jc"), "val");
      const align = jc && jc !== "left" && jc !== "start" ? ` style="text-align:${jc === "both" ? "justify" : jc}"` : "";
      const inner = runs(n) || "<br>";
      if (num || style.includes("list")) {
        const kind = /number|decimal/.test(style) ? "ol" : "ul";
        if (!list || list.kind !== kind) { if (list) out.push(`</${list.kind}>`); out.push(`<${kind}>`); list = { kind }; }
        out.push(`<li>${inner}</li>`);
        continue;
      }
      if (list) { out.push(`</${list.kind}>`); list = null; }
      const tag = /heading1|^title/.test(style) ? "h1" : /heading2|subtitle/.test(style) ? "h2" : /heading[3-9]/.test(style) ? "h3" : /quote/.test(style) ? "blockquote" : "p";
      out.push(`<${tag}${align}>${inner}</${tag}>`);
    } else if (n.localName === "tbl") {
      if (list) { out.push(`</${list.kind}>`); list = null; }
      const rows = [...n.getElementsByTagNameNS(W, "tr")].map((tr) => `<tr>${[...tr.children].filter((c) => c.localName === "tc").map((tc) => `<td>${[...tc.getElementsByTagNameNS(W, "p")].map(runs).join("<br>")}</td>`).join("")}</tr>`).join("");
      out.push(`<table>${rows}</table>`);
    }
  }
  if (list) out.push(`</${list.kind}>`);
  return out.join("") || "<p><br></p>";
}

// --- Markdown and text ---------------------------------------------------------------------
function toMarkdown(root) {
  const inline = (n) => [...n.childNodes].map((c) => {
    if (c.nodeType === 3) return c.nodeValue;
    if (c.nodeType !== 1) return "";
    const t = c.tagName.toLowerCase(), inner = inline(c);
    if (t === "b" || t === "strong") return `**${inner}**`;
    if (t === "i" || t === "em") return `*${inner}*`;
    if (t === "s" || t === "strike") return `~~${inner}~~`;
    if (t === "code") return "`" + inner + "`";
    if (t === "a") return `[${inner}](${c.getAttribute("href") || ""})`;
    if (t === "br") return "  \n";
    if (t === "img") return `![${c.getAttribute("alt") || ""}](${c.getAttribute("src").startsWith("data:") ? "" : c.getAttribute("src")})`;
    return inner;
  }).join("");
  const out = [];
  for (const n of root.children) {
    const t = n.tagName.toLowerCase();
    if (/^h[1-6]$/.test(t)) out.push("#".repeat(+t[1]) + " " + inline(n));
    else if (t === "blockquote") out.push(inline(n).split("\n").map((l) => "> " + l).join("\n"));
    else if (t === "pre") out.push("```\n" + n.textContent + "\n```");
    else if (t === "ul" || t === "ol") out.push([...n.children].map((li, i) => (t === "ul" ? "- " : i + 1 + ". ") + inline(li)).join("\n"));
    else if (t === "table") { const rows = [...n.querySelectorAll("tr")].map((tr) => "| " + [...tr.children].map((c) => inline(c).replace(/\|/g, "\\|")).join(" | ") + " |"); if (rows.length) rows.splice(1, 0, "|" + " --- |".repeat(n.querySelector("tr").children.length)); out.push(rows.join("\n")); }
    else if (t === "hr") out.push("---");
    else out.push(inline(n));
  }
  return out.join("\n\n") + "\n";
}

const clean = (html) => {
  // Pasted or opened HTML loses scripts, handlers and frames.
  const d = new DOMParser().parseFromString(html, "text/html");
  d.querySelectorAll("script,style,iframe,object,embed,link,meta").forEach((n) => n.remove());
  d.querySelectorAll("*").forEach((n) => [...n.attributes].forEach((a) => { if (/^on/i.test(a.name) || (/^(href|src)$/i.test(a.name) && /^\s*javascript:/i.test(a.value))) n.removeAttribute(a.name); }));
  return d.body.innerHTML;
};

// --- files ----------------------------------------------------------------------------------
async function guard() {
  return !ws.dirty || confirm("Discard unsaved changes?", `${ws.name} has changes that are not saved.`, "Discard", true);
}

function load(html, path, name) {
  page.innerHTML = clean(html) || "<p><br></p>";
  ws.path = path; ws.name = name; ws.dirty = false;
  refreshOutline(); countWords(); ctxRef && ctxRef.refresh();
}

async function newDoc() { if (await guard()) load("<h1>Untitled</h1><p><br></p>", null, "Untitled"); }

async function open(path) {
  if (!(await guard())) return;
  const bytes = await fs.read(path);
  const ext = extOf(path);
  let html;
  if (ext === "docx") html = await fromDocx(bytes);
  else if (ext === "md" || ext === "markdown") html = markdown(text(bytes));
  else if (ext === "txt") html = text(bytes).split(/\n{2,}/).map((p) => `<p>${xml(p).replace(/\n/g, "<br>")}</p>`).join("");
  else html = text(bytes).replace(/^[\s\S]*<body[^>]*>|<\/body>[\s\S]*$/gi, "");
  load(html, ext === "cascadedoc" || ext === "docx" ? path : null, baseName(path));
}

async function saveAs(format) {
  const stem = ws.name.replace(/\.[^.]+$/, "") || "Untitled";
  const fmts = {
    docx: [{ name: "Word Document", ext: ["docx"] }, () => toDocx()],
    cascadedoc: [{ name: "Cascade Document", ext: ["cascadedoc"] }, () => page.innerHTML],
    html: [{ name: "Web Page", ext: ["html"] }, () => `<!doctype html><html><head><meta charset="utf-8"><title>${xml(stem)}</title><style>${PRINT_CSS}</style></head><body>${page.innerHTML}</body></html>`],
    md: [{ name: "Markdown", ext: ["md"] }, () => toMarkdown(page)],
    txt: [{ name: "Plain Text", ext: ["txt"] }, () => page.innerText],
  };
  const [filter, make] = fmts[format];
  const path = await saveFile(`${stem}.${filter.ext[0]}`, [filter], "docs-save", await make());
  if (path && (format === "docx" || format === "cascadedoc")) { ws.path = path; ws.name = baseName(path); ws.dirty = false; ctxRef.refresh(); }
}

async function saveDoc() {
  if (!ws.path) return saveAs("docx");
  const ext = extOf(ws.path);
  await fs.write(ws.path, ext === "docx" ? await toDocx() : new TextEncoder().encode(page.innerHTML));
  ws.dirty = false; ctxRef.refresh(); toast("Saved " + ws.name, { icon: "save" });
}

function print() {
  printHtml(`<!doctype html><html><head><meta charset="utf-8"><title>${xml(ws.name)}</title><style>${PRINT_CSS}</style></head><body>${page.innerHTML}</body></html>`);
}

// --- workspace ------------------------------------------------------------------------------
function commands() {
  const C = (id, label, fn, extra = {}) => ({ id: "docs." + id, label, run: fn, scope: "docs", ...extra });
  registerAll([
    C("new", "New Document", newDoc, { key: "Mod+N", icon: "plus", category: "File" }),
    C("open", "Open Document…", async () => { const p = await openFile(FILTERS, "docs-open"); if (p) open(p).catch(errorToast); }, { icon: "open", category: "File" }),
    C("save", "Save", () => saveDoc().catch(errorToast), { key: "Mod+S", icon: "save", category: "File" }),
    C("saveDocx", "Save as Word (.docx)…", () => saveAs("docx").catch(errorToast), { key: "Mod+Shift+S", category: "File" }),
    C("saveCascade", "Save as Cascade Document…", () => saveAs("cascadedoc").catch(errorToast), { category: "File" }),
    C("exportHtml", "Export as HTML…", () => saveAs("html").catch(errorToast), { category: "File" }),
    C("exportMd", "Export as Markdown…", () => saveAs("md").catch(errorToast), { category: "File" }),
    C("exportTxt", "Export as Plain Text…", () => saveAs("txt").catch(errorToast), { category: "File" }),
    C("print", "Print or Save as PDF…", print, { key: "Mod+P", icon: "export", category: "File" }),
    C("bold", "Bold", () => exec("bold"), { key: "Mod+B", category: "Format" }),
    C("italic", "Italic", () => exec("italic"), { key: "Mod+I", category: "Format" }),
    C("underline", "Underline", () => exec("underline"), { key: "Mod+U", category: "Format" }),
    C("strike", "Strikethrough", () => exec("strikeThrough"), { key: "Mod+Shift+X", category: "Format" }),
    C("bullets", "Bulleted List", () => exec("insertUnorderedList"), { key: "Mod+Shift+8", category: "Format" }),
    C("numbers", "Numbered List", () => exec("insertOrderedList"), { key: "Mod+Shift+7", category: "Format" }),
    C("clear", "Clear Formatting", () => exec("removeFormat"), { key: "Mod+\\", category: "Format" }),
    C("table", "Insert Table…", insertTable, { category: "Insert" }),
    C("picture", "Insert Picture…", () => insertPicture().catch(errorToast), { category: "Insert" }),
    C("link", "Insert Link…", async () => { const url = window.prompt("Link address", "https://"); if (url && /^(https?:|mailto:)/i.test(url)) exec("createLink", url); }, { key: "Mod+K", category: "Insert" }),
    C("pageBreak", "Page Break", () => insertHtml('<hr class="page-break"><p><br></p>'), { key: "Mod+Enter", category: "Insert" }),
    C("rule", "Horizontal Line", () => exec("insertHorizontalRule"), { category: "Insert" }),
    C("find", "Find and Replace…", findReplace, { key: "Mod+F", category: "Edit" }),
    C("undo", "Undo", () => exec("undo"), { category: "Edit" }),
    C("redo", "Redo", () => exec("redo"), { category: "Edit" }),
  ]);
}

function menus() {
  const I = (id) => item("docs." + id);
  return withExtensions("docs", [
    { label: "File", items: () => [I("new"), I("open"), "-", I("save"), I("saveDocx"), I("saveCascade"), "-", I("exportHtml"), I("exportMd"), I("exportTxt"), "-", I("print")] },
    { label: "Edit", items: () => [I("undo"), I("redo"), "-", I("find")] },
    { label: "Insert", items: () => [I("table"), I("picture"), I("link"), "-", I("pageBreak"), I("rule")] },
    { label: "Format", items: () => [I("bold"), I("italic"), I("underline"), I("strike"), "-", I("bullets"), I("numbers"), "-", I("clear")] },
    { label: "View", items: () => [item("app.theme")] },
  ]);
}

function toolbar() {
  const fmt = (label, cmd, title, style = {}) => el("button.fmt", { type: "button", title, style, on: { mousedown: (e) => e.preventDefault(), click: () => (typeof cmd === "function" ? cmd() : exec(cmd)) } }, label);
  styleSel = el("select.field", { title: "Paragraph style", on: { change: (e) => exec("formatBlock", e.target.value) } }, STYLES.map(([v, l]) => el("option", { value: v }, l)));
  fontSel = el("select.field", { title: "Font", on: { change: (e) => exec("fontName", e.target.value) } }, FONTS.map((f) => el("option", { value: f }, f.split(",")[0])));
  sizeSel = el("select.field", { title: "Size", on: { change: (e) => { exec("fontSize", 7); for (const n of page.querySelectorAll('font[size="7"]')) { n.removeAttribute("size"); n.style.fontSize = e.target.value + "pt"; } } } }, SIZES.map((s) => el("option", { value: s, selected: s === 11 }, s)));
  const color = el("input", { type: "color", value: "#1d1d1f", title: "Text colour", style: { width: "28px", height: "24px", border: 0, background: "none" }, on: { input: (e) => exec("foreColor", e.target.value) } });
  const mark = el("input", { type: "color", value: "#fff59d", title: "Highlight", style: { width: "28px", height: "24px", border: 0, background: "none" }, on: { input: (e) => exec("hiliteColor", e.target.value) } });
  return el("div.docs-bar", styleSel, fontSel, sizeSel, el("span.sep"),
    fmt("B", "bold", "Bold (" + keyLabel("Mod+B") + ")", { fontWeight: 800 }), fmt("I", "italic", "Italic", { fontStyle: "italic" }), fmt("U", "underline", "Underline", { textDecoration: "underline" }), fmt("S", "strikeThrough", "Strikethrough", { textDecoration: "line-through" }),
    color, mark, el("span.sep"),
    fmt("⇤", "justifyLeft", "Align left"), fmt("≡", "justifyCenter", "Centre"), fmt("⇥", "justifyRight", "Align right"), fmt("☰", "justifyFull", "Justify"), el("span.sep"),
    fmt("•", "insertUnorderedList", "Bulleted list"), fmt("1.", "insertOrderedList", "Numbered list"), fmt("→", "indent", "Indent"), fmt("←", "outdent", "Outdent"), el("span.sep"),
    iconButton("grid", "Insert table", insertTable), iconButton("image", "Insert picture", () => insertPicture().catch(errorToast)), iconButton("link", "Insert link", () => run("docs.link")), iconButton("search", "Find and replace", findReplace),
    el("span", { style: { flex: 1 } }), iconButton("export", "Print or save as PDF", print));
}

export default Object.assign(ws, {
  menus,
  fileFilters: () => FILTERS,
  docTitle: () => ws.name + (ws.dirty ? " — Edited" : ""),
  dirty: () => ws.dirty,
  open: (path) => open(path),
  activate() { countWords(); },
  api: {
    // The document as HTML.
    html: () => page.innerHTML,
    // Replaces the document with HTML (sanitized).
    setHtml: (html) => { load(html, null, ws.name); ws.dirty = true; },
    // Inserts HTML at the cursor.
    insert: (html) => insertHtml(clean(html)),
    toDocx,
  },
  async mount(root, context) {
    ctxRef = context;
    if (!document.getElementById("docsCss")) document.head.insertAdjacentHTML("beforeend", CSS);
    commands();
    page = el("div.doc-page", { contenteditable: "true", spellcheck: true });
    page.addEventListener("input", edited);
    page.addEventListener("keyup", syncToolbar);
    page.addEventListener("mouseup", syncToolbar);
    page.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (e.key === "Tab") { e.preventDefault(); exec(e.shiftKey ? "outdent" : "indent"); }
    });
    page.addEventListener("paste", (e) => {
      const html = e.clipboardData && e.clipboardData.getData("text/html");
      if (html) { e.preventDefault(); insertHtml(clean(html)); }
    });
    wordsLabel = el("div.note", { style: { padding: "4px 12px", borderTop: "1px solid var(--border-soft)" } });
    outlineBox = el("div.list.docs-outline");
    const left = dock([{ id: "outline", title: "Outline", node: outlineBox }], "docs:left");
    const center = el("div.docs-center", toolbar(), el("div.docs-scroll", page), wordsLabel);
    root.append(split("h", [{ node: left, size: 220, min: 150 }, { node: center, size: "1fr" }], "docs:main"));
    const draft = store("docs:draft", null);
    load(draft || "<h1>Untitled</h1><p><br></p>", null, "Untitled");
    // An unsaved draft survives a restart.
    setInterval(() => { if (ws.dirty && !ws.path) save("docs:draft", page.innerHTML.length < 2_000_000 ? page.innerHTML : null); }, 5000);
  },
});
