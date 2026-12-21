// Finder-style file chooser (open, save, choose folder) drawn by the app, so
// it looks the same on every platform. Remembers the last folder per purpose.

import { fs, native, adoptFile } from "./bridge.js";
import { icon } from "./icons.js";
import { el, clear, sheet, showMenu, contextMenu, prompt, errorToast, formatBytes, store, save, segmented, isMac, toast } from "./ui.js";

const KIND = {
  image: ["png", "jpg", "jpeg", "webp", "gif", "bmp", "avif", "svg", "ico", "tif", "tiff", "psd"],
  video: ["mp4", "mov", "m4v", "webm", "mkv"],
  audio: ["wav", "mp3", "m4a", "aac", "ogg", "oga", "opus", "flac"],
  design: ["cascadedesign"],
  note: ["md", "markdown"],
  document: ["docx", "cascadedoc", "txt", "html", "htm"],
  sheet: ["xlsx", "csv", "tsv", "cascadesheet"],
  slides: ["pptx", "cascadeslides"],
  pdf: ["pdf"],
  whiteboard: ["cboard"],
  model: ["glb", "gltf", "fbx", "obj", "dae", "usd", "usda", "usdz", "stl", "ply", "x3d", "wrl", "3ds", "sedit"],
};

function kindOf(name) {
  const ext = name.split(".").pop().toLowerCase();
  for (const [k, list] of Object.entries(KIND)) if (list.includes(ext)) return k;
  return "file";
}

const ICON = { image: "image", video: "film", audio: "music", model: "cube", design: "frame", note: "doc", document: "text", sheet: "grid", slides: "layout", pdf: "file", file: "doc" };

export function recentFiles() {
  return store("recent", []);
}

export function addRecent(path, kind) {
  const list = recentFiles().filter((r) => r.path !== path);
  list.unshift({ path, kind, at: Date.now() });
  save("recent", list.slice(0, 30));
}

function joinPath(dir, name) {
  const sep = dir.includes("\\") && !dir.includes("/") ? "\\" : "/";
  return dir.endsWith(sep) ? dir + name : dir + sep + name;
}

function splitCrumbs(path) {
  const win = /^[A-Za-z]:\\/.test(path);
  const sep = win ? "\\" : "/";
  const parts = path.split(sep).filter(Boolean);
  const out = [];
  let acc = win ? "" : "/";
  if (!win) out.push({ name: "/", path: "/" });
  for (const p of parts) {
    acc = win ? (acc ? acc + sep + p : p + sep) : acc === "/" ? "/" + p : acc + "/" + p;
    out.push({ name: p, path: acc });
  }
  return out;
}

// opts: {mode: "open"|"save"|"folder", title, filters: [{name, ext: []}],
// multiple, name (default save name), purpose (remembers its folder),
// folder (start here instead)}
// Resolves to a path, a list of paths (multiple), or null.
export async function choose(opts = {}) {
  const mode = opts.mode || "open";
  const purpose = opts.purpose || mode;
  const filters = opts.filters && opts.filters.length ? opts.filters : [{ name: "All Files", ext: [] }];
  let filter = 0;
  let cwd = opts.folder || store("folder:" + purpose, null) || (await fs.home());
  let listing = null;
  let selection = new Set();
  let anchor = null;
  let view = store("chooser:view", "list");
  let sortKey = "name", sortDir = 1;
  let showHidden = store("chooser:hidden", false);
  let query = "";
  const back = [], fwd = [];

  const files = el("div.files", { tabindex: 0 });
  const crumbs = el("div.crumbs");
  const sidebar = el("div.side");
  const search = el("input.field", { placeholder: "Search", style: { width: "150px" }, on: { input: (e) => { query = e.target.value.toLowerCase(); render(); } } });
  const nameInput = el("input.field", { value: opts.name || "", placeholder: "Name" });
  const filterSel = el("select.field", { style: { maxWidth: "340px" }, on: { change: (e) => { filter = +e.target.value; if (mode === "save") fixExtension(); render(); } } }, filters.map((f, i) => el("option", { value: i }, f.name + (f.ext.length ? " (" + f.ext.map((x) => "." + x).join(", ") + ")" : ""))));
  const status = el("span.muted", { style: { marginRight: "auto", whiteSpace: "nowrap" } });
  const backBtn = el("button.iconbtn", { type: "button", dataset: { tip: "Back" }, on: { click: () => go(back.pop(), "back") } }, icon("chevronLeft"));
  const fwdBtn = el("button.iconbtn", { type: "button", dataset: { tip: "Forward" }, on: { click: () => go(fwd.pop(), "fwd") } }, icon("chevronRight"));
  const viewSeg = segmented([{ value: "list", icon: "list", tip: "List" }, { value: "grid", icon: "grid", tip: "Icons" }], view, (v) => { view = v; save("chooser:view", v); render(); });

  const fixExtension = () => {
    const ext = filters[filter].ext[0];
    if (!ext) return;
    const n = nameInput.value;
    const dot = n.lastIndexOf(".");
    nameInput.value = (dot > 0 ? n.slice(0, dot) : n || "Untitled") + "." + ext;
  };
  if (mode === "save") fixExtension();

  const accepts = (e) => {
    if (e.dir) return true;
    if (mode === "folder") return false;
    const ext = filters[filter].ext;
    return !ext.length || ext.includes(e.name.split(".").pop().toLowerCase());
  };

  const visible = () => {
    if (!listing) return [];
    let list = listing.entries.filter((e) => (showHidden || !e.hidden) && (!query || e.name.toLowerCase().includes(query)));
    const k = sortKey;
    list.sort((a, b) => (b.dir - a.dir) || (k === "name" ? a.name.localeCompare(b.name, undefined, { numeric: true }) : (a[k] - b[k])) * sortDir);
    return list;
  };

  async function go(path, how) {
    if (!path) return;
    try {
      const l = await fs.list(path);
      if (how !== "back" && how !== "fwd" && listing) { back.push(listing.path); fwd.length = 0; }
      if (how === "back" && listing) fwd.push(listing.path);
      if (how === "fwd" && listing) back.push(listing.path);
      listing = l;
      cwd = l.path;
      selection.clear();
      anchor = null;
      render();
      files.focus();
    } catch (err) {
      errorToast(err);
    }
  }

  const fmtDate = (s) => {
    if (!s) return "";
    const d = new Date(s * 1000);
    const today = new Date();
    return d.toDateString() === today.toDateString() ? "Today, " + d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : d.toLocaleDateString([], { year: "numeric", month: "short", day: "numeric" });
  };

  const pick = (e, ev) => {
    if (ev && (ev.metaKey || ev.ctrlKey) && opts.multiple) {
      selection.has(e.path) ? selection.delete(e.path) : selection.add(e.path);
    } else if (ev && ev.shiftKey && opts.multiple && anchor) {
      const list = visible();
      const a = list.findIndex((x) => x.path === anchor), b = list.findIndex((x) => x.path === e.path);
      selection = new Set(list.slice(Math.min(a, b), Math.max(a, b) + 1).filter(accepts).map((x) => x.path));
    } else {
      selection = new Set([e.path]);
      anchor = e.path;
    }
    if (mode === "save" && !e.dir) nameInput.value = e.name;
    markSelection();
  };

  // Update highlight without rebuilding rows (keeps double-click working).
  const markSelection = () => {
    for (const n of files.querySelectorAll("[data-path]")) n.classList.toggle("sel", selection.has(n.dataset.path));
    status.textContent = visible().length + " items" + (selection.size ? ", " + selection.size + " selected" : "");
  };

  const openEntry = (e, done) => {
    if (e.dir) return go(e.path);
    if (!accepts(e)) return;
    if (mode === "save") { nameInput.value = e.name; return done(true); }
    selection = new Set([e.path]);
    done(true);
  };

  let doneFn = null;
  function render(keepScroll) {
    backBtn.disabled = !back.length;
    fwdBtn.disabled = !fwd.length;
    clear(crumbs);
    for (const c of splitCrumbs(cwd)) crumbs.append(el("button", { type: "button", on: { click: () => go(c.path) } }, c.name), el("span.muted", "›"));
    crumbs.lastChild && crumbs.lastChild.remove();
    [...sidebar.querySelectorAll("button[data-path]")].forEach((b) => b.classList.toggle("active", b.dataset.path === cwd));
    const scroll = files.scrollTop;
    clear(files);
    const list = visible();
    if (view === "list") {
      const th = (label, key, width) => el("th", { style: { width }, on: { click: () => { sortDir = sortKey === key ? -sortDir : 1; sortKey = key; render(); } } }, label, sortKey === key ? (sortDir > 0 ? " ▴" : " ▾") : "");
      const table = el("table", el("thead", el("tr", th("Name", "name"), th("Date Modified", "modified", "170px"), th("Size", "size", "90px"), el("th", { style: { width: "90px" } }, "Kind"))));
      const body = el("tbody");
      for (const e of list) {
        const k = e.dir ? "folder" : kindOf(e.name);
        const tr = el("tr.f", el("td.name", icon(e.dir ? "folder" : ICON[k]), el("span", e.name)), el("td.muted", fmtDate(e.modified)), el("td.muted", e.dir ? "--" : formatBytes(e.size)), el("td.muted", e.dir ? "Folder" : k === "file" ? (e.name.split(".").pop().toUpperCase() + " file") : k[0].toUpperCase() + k.slice(1)));
        if (selection.has(e.path)) tr.classList.add("sel");
        if (!accepts(e)) tr.classList.add("off");
        tr.addEventListener("mousedown", (ev) => pick(e, ev));
        tr.addEventListener("dblclick", () => openEntry(e, doneFn));
        tr.dataset.path = e.path;
        body.append(tr);
      }
      table.append(body);
      files.append(table);
    } else {
      const grid = el("div.grid");
      for (const e of list) {
        const k = e.dir ? "folder" : kindOf(e.name);
        const t = el("div.tile", icon(e.dir ? "folder" : ICON[k]), el("span", { title: e.name }, e.name));
        if (selection.has(e.path)) t.classList.add("sel");
        if (!accepts(e)) t.classList.add("off");
        t.addEventListener("mousedown", (ev) => pick(e, ev));
        t.addEventListener("dblclick", () => openEntry(e, doneFn));
        t.dataset.path = e.path;
        grid.append(t);
      }
      files.append(grid);
    }
    if (!list.length) files.append(el("div.empty", query ? "No matches." : "This folder is empty."));
    if (keepScroll) files.scrollTop = scroll;
    status.textContent = list.length + " items" + (selection.size ? ", " + selection.size + " selected" : "");
  }

  // Sidebar: favourites and recents.
  const places = await fs.places().catch(() => []);
  sidebar.append(el("h6", "Favorites"));
  for (const p of places) sidebar.append(el("button", { type: "button", dataset: { path: p.path }, on: { click: () => go(p.path) } }, icon(p.icon), p.name));
  const recents = recentFiles().slice(0, 6);
  if (recents.length) {
    sidebar.append(el("h6", "Recent"));
    for (const r of recents) {
      const name = r.path.split(/[\\/]/).pop();
      sidebar.append(el("button", { type: "button", title: r.path, on: { click: () => go(r.path.slice(0, r.path.length - name.length - 1) || "/").then(() => { selection = new Set([r.path]); if (mode === "save") nameInput.value = name; render(true); }) } }, icon(ICON[r.kind] || "doc"), name));
    }
  }

  const newFolder = async () => {
    const name = await prompt("New Folder", "untitled folder", "Name of the new folder:");
    if (!name) return;
    try {
      await fs.mkdir(joinPath(cwd, name));
      await go(cwd, "stay");
    } catch (err) {
      errorToast(err);
    }
  };

  contextMenu(files, (e) => {
    const row = e.target.closest("[data-path]");
    const entry = row && listing.entries.find((x) => x.path === row.dataset.path);
    if (entry && !selection.has(entry.path)) pick(entry);
    return [
      entry ? { label: entry.dir ? "Open" : mode === "save" ? "Replace" : "Open", icon: "open", action: () => openEntry(entry, doneFn) } : null,
      entry ? { label: "Rename…", action: async () => {
        const n = await prompt("Rename", entry.name);
        if (n && n !== entry.name) try { await fs.rename(entry.path, joinPath(cwd, n)); go(cwd, "stay"); } catch (err) { errorToast(err); }
      } } : null,
      entry ? { label: "Copy Path", icon: "copy", action: () => navigator.clipboard && navigator.clipboard.writeText(entry.path) } : null,
      entry ? "-" : null,
      { label: "New Folder", icon: "folderPlus", key: "Mod+Shift+N", action: newFolder },
      "-",
      { label: "as List", checked: view === "list", action: () => { view = "list"; viewSeg.set("list"); render(); } },
      { label: "as Icons", checked: view === "grid", action: () => { view = "grid"; viewSeg.set("grid"); render(); } },
      { label: "Show Hidden Files", key: "Mod+Shift+.", checked: showHidden, action: () => { showHidden = !showHidden; save("chooser:hidden", showHidden); render(); } },
      { label: "Sort By", submenu: [["Name", "name"], ["Date Modified", "modified"], ["Size", "size"]].map(([l, k]) => ({ label: l, checked: sortKey === k, action: () => { sortKey = k; render(); } })) },
    ].filter(Boolean);
  });

  files.addEventListener("keydown", (e) => {
    const list = visible();
    if (!list.length) return;
    let i = list.findIndex((x) => selection.has(x.path));
    const cols = view === "grid" ? Math.max(1, Math.floor((files.clientWidth - 20) / 102)) : 1;
    const mod = isMac ? e.metaKey : e.ctrlKey;
    if (e.key === "ArrowDown" && mod) { if (i >= 0) openEntry(list[i], doneFn); }
    else if (e.key === "ArrowUp" && mod) go(listing.parent);
    else if (e.key === "ArrowDown") i = Math.min(list.length - 1, i + cols);
    else if (e.key === "ArrowUp") i = Math.max(0, i - cols);
    else if (e.key === "ArrowRight" && view === "grid") i = Math.min(list.length - 1, i + 1);
    else if (e.key === "ArrowLeft" && view === "grid") i = Math.max(0, i - 1);
    else if (e.key === "Enter" && i >= 0) { openEntry(list[i], doneFn); e.preventDefault(); e.stopPropagation(); return; }
    else if (e.key === "Backspace" && listing.parent) go(listing.parent);
    else if (e.key.length === 1 && !mod) {
      const j = list.findIndex((x) => x.name.toLowerCase().startsWith(e.key.toLowerCase()));
      if (j >= 0) i = j;
    } else return;
    e.preventDefault();
    if (i >= 0) {
      pick(list[i]);
      const node = files.querySelector(`[data-path="${CSS.escape(list[i].path)}"]`);
      node && node.scrollIntoView({ block: "nearest" });
    }
  });

  const gotoFolder = async () => {
    const p = await prompt("Go to the folder:", cwd);
    if (p) go(p.replace(/^~/, await fs.home()));
  };

  const upload = !native ? el("button.btn.small", { type: "button", on: { click: () => {
    const input = el("input", { type: "file", multiple: true });
    input.onchange = async () => {
      for (const f of input.files) await adoptFile(f, cwd);
      go(cwd, "stay");
    };
    input.click();
  } } }, icon("upload"), "Add from computer…") : null;

  const nav = el("div.nav", backBtn, fwdBtn, crumbs, viewSeg,
    el("button.iconbtn", { type: "button", dataset: { tip: "New Folder", key: "Mod+Shift+N" }, on: { click: newFolder } }, icon("folderPlus")),
    el("button.iconbtn", { type: "button", dataset: { tip: "Go to Folder…", key: "Mod+Shift+G" }, on: { click: gotoFolder } }, icon("search")), search);
  const body = el("div", { style: { display: "flex", flexDirection: "column", flex: 1, minHeight: 0 } },
    mode === "save" ? el("div.savebar", el("label", "Save As:"), nameInput, filters.length > 1 ? filterSel : null) : null,
    nav,
    el("div.main", sidebar, files));
  body.addEventListener("keydown", (e) => {
    const mod = isMac ? e.metaKey : e.ctrlKey;
    if (mod && e.shiftKey && e.code === "KeyG") { e.preventDefault(); gotoFolder(); }
    if (mod && e.shiftKey && e.code === "KeyN") { e.preventDefault(); newFolder(); }
    if (mod && e.shiftKey && e.code === "Period") { e.preventDefault(); showHidden = !showHidden; render(); }
    if (mod && e.code === "KeyF") { e.preventDefault(); search.focus(); }
  });

  const okLabel = mode === "save" ? "Save" : mode === "folder" ? "Choose" : "Open";
  const result = await sheet({
    title: opts.title || (mode === "save" ? "Save" : mode === "folder" ? "Choose a Folder" : "Open"),
    cls: "chooser",
    body,
    buttons: [
      { label: "Cancel", value: null },
      { label: okLabel, value: true, primary: true },
    ],
    onOpen: (node, done) => {
      doneFn = done;
      if (upload) {
        upload.style.marginRight = "auto";
        node.querySelector("footer").prepend(upload);
      }
      node.querySelector(".content").append(el("div", { style: { display: "flex", alignItems: "center", gap: "8px", padding: "6px 14px", borderTop: "1px solid var(--border)" } }, status, mode !== "save" && filters.length > 1 ? filterSel : null));
      go(cwd, "init").then(() => { if (!listing) fs.home().then((h) => go(h, "init")); });
    },
    validate: async () => {
      if (mode === "save") {
        const name = nameInput.value.trim();
        if (!name || /[\\/:*?"<>|]/.test(name)) { toast("Type a file name without / \\ : * ? \" < > |", { error: true }); return false; }
        const exists = listing && listing.entries.some((e) => e.name === name && !e.dir);
        if (exists) {
          const { confirm } = await import("./ui.js");
          return confirm("“" + name + "” already exists. Do you want to replace it?", "A file with the same name already exists in this folder. Replacing it will overwrite its current contents.", "Replace", true);
        }
        return true;
      }
      if (mode === "folder") return true;
      const picked = [...selection].filter((p) => { const e = listing.entries.find((x) => x.path === p); return e && accepts(e) && !e.dir; });
      if (!picked.length) {
        const dir = [...selection].map((p) => listing.entries.find((x) => x.path === p)).find((e) => e && e.dir);
        if (dir) go(dir.path);
        return false;
      }
      return true;
    },
  });
  save("folder:" + purpose, cwd);
  if (!result) return null;
  if (mode === "save") {
    const path = joinPath(cwd, nameInput.value.trim());
    return path;
  }
  if (mode === "folder") {
    const dir = [...selection].map((p) => listing.entries.find((x) => x.path === p)).find((e) => e && e.dir);
    return dir ? dir.path : cwd;
  }
  const picked = [...selection].filter((p) => { const e = listing.entries.find((x) => x.path === p); return e && !e.dir && accepts(e); });
  for (const p of picked) addRecent(p, kindOf(p));
  return opts.multiple ? picked : picked[0] || null;
}

export { kindOf, KIND };
