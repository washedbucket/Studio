// Library (after Bridge): browse a folder of work with previews, filter it by kind, search it, see a file's details,
// and open anything in the app made for it.

import { el, clear, iconButton, toast, errorToast, store, save, formatBytes, segmented } from "../ui.js";
import { icon } from "../icons.js";
import { split, dock } from "../dock.js";
import { registerAll, item } from "../commands.js";
import { fs, media } from "../bridge.js";
import { withExtensions, openPath } from "../app.js";
import { choose, kindOf } from "../files.js";

const ws = { id: "library", title: "Library", folder: store("library:folder", null), listing: null, filter: store("library:filter", "all"), query: "", picked: null };
let ctxRef, grid, info, pathLabel;
const ICON = { image: "image", video: "film", audio: "music", model: "cube", design: "frame", note: "doc", document: "doc", sheet: "grid", slides: "layout", pdf: "file", file: "file" };
const FILTERS = [{ value: "all", label: "All" }, { value: "image", label: "Images" }, { value: "video", label: "Video" }, { value: "audio", label: "Audio" }, { value: "model", label: "3D" }, { value: "office", label: "Office" }];
const OFFICE = ["document", "sheet", "slides", "pdf", "note"];

const CSS = `<style id="libraryCss">
.lib-top{display:flex;gap:8px;align-items:center;padding:6px 10px;border-bottom:1px solid var(--border-soft)}
.lib-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:12px;padding:12px;overflow:auto;height:100%;align-content:start}
.lib-card{border:1px solid var(--border-soft);border-radius:10px;overflow:hidden;cursor:pointer;background:var(--panel);display:grid}
.lib-card.on{border-color:var(--accent);box-shadow:0 0 0 1px var(--accent)}
.lib-card .pv{aspect-ratio:4/3;display:grid;place-items:center;background:var(--field);overflow:hidden}
.lib-card .pv img,.lib-card .pv video{width:100%;height:100%;object-fit:cover}
.lib-card .pv svg{width:36px;height:36px;opacity:.6}
.lib-card .nm{padding:6px 8px;font-size:12px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.lib-info{padding:12px;display:grid;gap:8px;align-content:start}.lib-info img,.lib-info video{width:100%;border-radius:8px}
.lib-info dl{display:grid;grid-template-columns:auto 1fr;gap:4px 10px;font-size:12px;margin:0}.lib-info dt{color:var(--text-3)}
</style>`;

const kind = (e) => (e.dir ? "folder" : kindOf(e.name));
const matches = (e) => {
  if (e.hidden) return false;
  if (ws.query && !e.name.toLowerCase().includes(ws.query)) return false;
  if (e.dir || ws.filter === "all") return true;
  const k = kind(e);
  return ws.filter === "office" ? OFFICE.includes(k) : k === ws.filter;
};

async function go(folder) {
  try {
    ws.listing = await fs.list(folder || (await fs.home()));
    ws.folder = ws.listing.path;
    save("library:folder", ws.folder);
    ws.picked = null;
    draw();
  } catch (e) { errorToast(e); }
}

const previews = new IntersectionObserver((entries) => {
  for (const en of entries) {
    if (!en.isIntersecting) continue;
    const box = en.target;
    previews.unobserve(box);
    const k = box.dataset.kind, path = box.dataset.path;
    if (k !== "image" && k !== "video") continue;
    media.url(path).then((url) => {
      const node = k === "image" ? el("img", { src: url, loading: "lazy", alt: "" }) : el("video", { src: url + "#t=1", muted: true, preload: "metadata" });
      node.onerror = () => {};
      box.replaceChildren(node);
    }).catch(() => {});
  }
}, { rootMargin: "200px" });

function draw() {
  clear(grid);
  pathLabel.textContent = ws.folder || "";
  pathLabel.title = ws.folder || "";
  const list = (ws.listing ? ws.listing.entries : []).filter(matches).sort((a, b) => (b.dir - a.dir) || a.name.localeCompare(b.name, undefined, { numeric: true }));
  if (!list.length) grid.append(el("div.empty", "Nothing here matches."));
  for (const e of list) {
    const k = kind(e);
    const pv = el("div.pv", { dataset: { kind: k, path: e.path } }, icon(k === "folder" ? "folder" : ICON[k] || "file"));
    const card = el("div.lib-card" + (ws.picked === e.path ? ".on" : ""), { title: e.name, on: {
      click: () => { ws.picked = e.path; [...grid.children].forEach((c) => c.classList.toggle("on", c === card)); showInfo(e); },
      dblclick: () => (e.dir ? go(e.path) : openPath(e.path)),
    } }, pv, el("div.nm", e.name));
    grid.append(card);
    if (k === "image" || k === "video") previews.observe(pv);
  }
  ctxRef && ctxRef.statusRight(`${list.filter((e) => !e.dir).length} files`);
  showInfo(null);
}

async function showInfo(e) {
  clear(info);
  if (!e) { info.append(el("div.empty", "Pick a file to see its details. Double-click opens it in its app.")); return; }
  const k = kind(e);
  if (k === "image" || k === "video" || k === "audio") {
    const url = await media.url(e.path).catch(() => null);
    if (url) info.append(k === "image" ? el("img", { src: url, alt: "" }) : el(k === "video" ? "video" : "audio", { src: url, controls: true }));
  }
  const dl = el("dl", el("dt", "Name"), el("dd", e.name), el("dt", "Kind"), el("dd", k), el("dt", "Size"), el("dd", e.dir ? "—" : formatBytes(e.size || 0)), el("dt", "Modified"), el("dd", e.modified ? new Date(e.modified * 1000).toLocaleString() : "—"), el("dt", "Folder"), el("dd", { style: { wordBreak: "break-all" } }, e.path.slice(0, e.path.length - e.name.length)));
  info.append(dl, el("div.row", { style: { gap: "6px" } }, e.dir ? el("button.btn.small", { type: "button", on: { click: () => go(e.path) } }, "Open folder") : el("button.btn.small.primary", { type: "button", on: { click: () => openPath(e.path) } }, "Open in its app")));
}

function up() {
  if (!ws.folder) return;
  const sep = ws.folder.includes("\\") ? "\\" : "/";
  const parent = ws.folder.replace(/[\\/][^\\/]+[\\/]?$/, "") || sep;
  go(parent);
}

export default Object.assign(ws, {
  menus: () => withExtensions("library", [
    { label: "File", items: () => [item("library.folder"), item("library.up"), item("library.refresh")] },
  ]),
  docTitle: () => (ws.folder ? ws.folder.split(/[\\/]/).filter(Boolean).pop() || ws.folder : ""),
  activate() { if (ws.folder) go(ws.folder); },
  async mount(root, context) {
    ctxRef = context;
    if (!document.getElementById("libraryCss")) document.head.insertAdjacentHTML("beforeend", CSS);
    registerAll([
      { id: "library.folder", label: "Choose Folder…", scope: "library", category: "File", icon: "folder", run: async () => { const p = await choose({ mode: "folder", purpose: "library" }); if (p) go(Array.isArray(p) ? p[0] : p); } },
      { id: "library.up", label: "Enclosing Folder", scope: "library", category: "File", key: "Mod+Up", run: up },
      { id: "library.refresh", label: "Refresh", scope: "library", category: "File", key: "Mod+R", run: () => go(ws.folder) },
    ]);
    grid = el("div.lib-grid");
    info = el("div.lib-info");
    pathLabel = el("span.note", { style: { flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } });
    const search = el("input.field", { type: "search", placeholder: "Search this folder", on: { input: (e) => { ws.query = e.target.value.toLowerCase(); draw(); }, keydown: (e) => e.stopPropagation() } });
    const chooseFolder = async () => { const p = await choose({ mode: "folder", purpose: "library" }); if (p) go(Array.isArray(p) ? p[0] : p); };
    const top = el("div.lib-top", iconButton("chevronLeft", "Enclosing folder", up), iconButton("folder", "Choose folder", chooseFolder), pathLabel,
      segmented(FILTERS, ws.filter, (v) => { ws.filter = v; save("library:filter", v); draw(); }), search);
    root.append(split("h", [{ node: el("div", { style: { display: "flex", flexDirection: "column", height: "100%" } }, top, grid), size: "1fr" }, { node: dock([{ id: "info", title: "Details", node: info }], "library:right"), size: 280, min: 200 }], "library:main"));
    await go(ws.folder);
  },
});
