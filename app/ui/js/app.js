// Cascade Studio shell: window chrome, menu bar, workspaces (loaded on first
// use), status bar, settings and the extension API.

import { icon } from "./icons.js";
import { el, clear, slideThumb, menubar, keyLabel, iconButton, store, save, sheet, segmented, toggle, propRow, errorToast, toast, confirm, isMac } from "./ui.js";
import { register, registerAll, item, run, setScope, commandPalette, quickOpen, shortcutEditor } from "./commands.js";
import { choose, kindOf, addRecent, KIND } from "./files.js";
import { win, native, onFileDrop, launch } from "./bridge.js";
import { installAI } from "./ai.js";

const WORKSPACES = [
  { id: "photo", title: "Photo", icon: "photo", load: () => import("./photo/photo.js"), key: "Mod+Alt+1" },
  { id: "video", title: "Video", icon: "video", load: () => import("./video/video.js"), key: "Mod+Alt+2" },
  { id: "audio", title: "Audio", icon: "audio", load: () => import("./audio/audio.js"), key: "Mod+Alt+3" },
  { id: "model", title: "3D", icon: "cube", load: () => import("./model/model.js"), key: "Mod+Alt+4" },
  { id: "design", title: "Design", icon: "frame", load: () => import("./design/design.js"), key: "Mod+Alt+5" },
  { id: "notes", title: "Notes", icon: "doc", load: () => import("./notes/notes.js"), key: "Mod+Alt+6" },
  { id: "whiteboard", title: "Whiteboard", icon: "pen", load: () => import("./whiteboard/whiteboard.js") },
  { id: "docs", title: "Docs", icon: "text", load: () => import("./office/docs.js") },
  { id: "sheets", title: "Sheets", icon: "grid", load: () => import("./office/sheets.js") },
  { id: "slides", title: "Slides", icon: "layout", load: () => import("./office/slides.js") },
  { id: "pdf", title: "PDF", icon: "file", load: () => import("./office/pdf.js") },
  { id: "library", title: "Library", icon: "folder", load: () => import("./library/library.js") },
];
// The apps people pick, as in Adobe's suite: several are profiles of one workspace (Photo, Vector and Develop share
// the image engine; Video and Motion share the timeline), each with its own tools and panels.
const APPS = [
  { id: "photo", title: "Photo", icon: "photo", base: "photo", profile: "raster", key: "Mod+Alt+1", tip: "Photo: layers, retouching and painting" },
  { id: "vector", title: "Vector", icon: "pen", base: "photo", profile: "vector", key: "Mod+Alt+7", tip: "Vector: paths, shapes and type" },
  { id: "develop", title: "Develop", icon: "adjust", base: "photo", profile: "develop", key: "Mod+Alt+8", tip: "Develop: tone and colour for photos" },
  { id: "video", title: "Video", icon: "video", base: "video", profile: "edit", key: "Mod+Alt+2", tip: "Video: cutting on the timeline" },
  { id: "motion", title: "Motion", icon: "fx", base: "video", profile: "motion", key: "Mod+Alt+9", tip: "Motion: keyframes, effects and titles" },
  { id: "audio", title: "Audio", icon: "audio", base: "audio", key: "Mod+Alt+3", tip: "Audio" },
  { id: "model", title: "3D", icon: "cube", base: "model", key: "Mod+Alt+4", tip: "3D" },
  { id: "design", title: "Design", icon: "frame", base: "design", key: "Mod+Alt+5", tip: "Design: screens and prototypes, with AI" },
  { id: "layout", title: "Layout", icon: "doc", base: "design", profile: "layout", key: "Mod+Alt+0", tip: "Layout: print pages, posters and cards exported as PDF" },
  { id: "library", title: "Library", icon: "folder", base: "library", key: "Mod+Alt+L", tip: "Library: browse and preview your files (Bridge)" },
  { id: "docs", title: "Docs", icon: "text", base: "docs", suite: "office", key: "Mod+Alt+Shift+1", tip: "Docs: documents, opens and saves Word files (Word)" },
  { id: "sheets", title: "Sheets", icon: "grid", base: "sheets", suite: "office", key: "Mod+Alt+Shift+2", tip: "Sheets: spreadsheets with formulas and charts, opens and saves Excel files (Excel)" },
  { id: "slides", title: "Slides", icon: "layout", base: "slides", suite: "office", key: "Mod+Alt+Shift+3", tip: "Slides: presentations, opens and saves PowerPoint files (PowerPoint)" },
  { id: "pdf", title: "PDF", icon: "file", base: "pdf", suite: "office", key: "Mod+Alt+Shift+4", tip: "PDF: read, merge, split and reorder PDFs (Acrobat)" },
  { id: "notes", title: "Notes", icon: "doc", base: "notes", suite: "office", key: "Mod+Alt+6", tip: "Notes" },
  { id: "whiteboard", title: "Whiteboard", icon: "pen", base: "whiteboard", suite: "office", key: "Mod+Alt+W", tip: "Whiteboard: notes, drawings and plans on an endless board that agents can read (Freeform)" },
];
const suiteOf = (a) => a.suite || "creative";
let currentSuite = null;
function showSuite(suite) {
  currentSuite = suite;
  for (const b of wsButtons.querySelectorAll("button[data-app]")) b.hidden = b.dataset.suite !== suite;
  for (const b of suiteButtons.querySelectorAll("button")) b.classList.toggle("active", b.dataset.suite === suite);
  slideThumb(wsButtons, wsThumb, wsButtons.querySelector("button.active:not([hidden])"), true);
}
let currentApp = null;
// The app showing a workspace: the current one when it already does, else the first app built on it.
const appForBase = (base) => (APPS.find((a) => a.id === currentApp && a.base === base) || APPS.find((a) => a.base === base) || APPS[0]).id;

async function openApp(id) {
  const app = APPS.find((a) => a.id === id) || APPS[0];
  const ws = await activate(app.base);
  if (!ws) return;
  currentApp = app.id;
  if (suiteOf(app) !== currentSuite) showSuite(suiteOf(app));
  if (ws.setProfile) ws.setProfile(app.profile || null);
  [...wsButtons.querySelectorAll("button")].forEach((b) => b.classList.toggle("active", b.dataset.app === app.id));
  slideThumb(wsButtons, wsThumb, wsButtons.querySelector("button.active"));
  save("app", app.id);
  save("app:" + suiteOf(app), app.id);
  return ws;
}

const KIND_TO_WS = { image: "photo", video: "video", audio: "audio", model: "model", design: "design", note: "notes", document: "docs", sheet: "sheets", slides: "slides", pdf: "pdf", whiteboard: "whiteboard" };

// id -> workspace instance
const loaded = new Map();
let current = null;
let bar = null;
const statusText = el("span.grow");
const statusRight = el("span");
const docTitle = el("span.title-doc");
const titles = Object.fromEntries(WORKSPACES.map((w) => [w.id, w.title]));

// --- settings ---------------------------------------------------------------------
// "logo" follows the Cascade logo: white on the dark theme, black on the light one.
const settings = Object.assign({ theme: "dark", accent: "logo", uiScale: 1, autosave: true, motion: true }, store("settings", {}));
// The Cascade look replaced the earlier defaults once; an accent picked on purpose stays.
if (settings.look !== "cascade-logo") { if (["#3d8bfd", "#17b88b"].includes(settings.accent)) settings.accent = "logo"; settings.look = "cascade-logo"; }

function applySettings() {
  const theme = settings.theme === "auto" ? (matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark") : settings.theme;
  document.documentElement.dataset.theme = theme;
  const root = document.documentElement.style;
  if (settings.accent === "logo") ["--accent", "--accent-2", "--accent-soft", "--on-accent"].forEach((k) => root.removeProperty(k));
  else {
    root.setProperty("--accent", settings.accent);
    root.setProperty("--accent-2", `color-mix(in srgb, ${settings.accent} 85%, white)`);
    root.setProperty("--accent-soft", `color-mix(in srgb, ${settings.accent} 20%, transparent)`);
    root.setProperty("--on-accent", "#fff");
  }
  document.documentElement.style.zoom = settings.uiScale;
  document.documentElement.classList.toggle("no-motion", !settings.motion);
  save("settings", settings);
}

async function openSettings() {
  const body = el("div", { style: { width: "420px" } },
    propRow("Appearance", segmented([{ value: "light", label: "Light", icon: "sun" }, { value: "dark", label: "Dark", icon: "moon" }, { value: "auto", label: "Auto" }], settings.theme, (v) => { settings.theme = v; applySettings(); })),
    propRow("Accent", el("div", { style: { display: "flex", gap: "6px" } }, ["logo", "#17b88b", "#3d8bfd", "#a259ff", "#ff4f8b", "#ff7a1a", "#f5c400", "#28c840", "#8e8e93"].map((c) =>
      el("button.swatch", { type: "button", style: { borderRadius: "50%", outline: settings.accent === c ? "2px solid var(--text)" : "" }, on: { click: (e) => { settings.accent = c; applySettings(); [...e.currentTarget.parentNode.children].forEach((b) => (b.style.outline = "")); e.currentTarget.style.outline = "2px solid var(--text)"; } } }, el("i", { title: c === "logo" ? "Cascade (logo colours)" : c, style: { background: c === "logo" ? "linear-gradient(135deg, #0f1114 50%, #f4f4f4 50%)" : c } }))))),
    propRow("Interface size", segmented([{ value: 0.9, label: "Small" }, { value: 1, label: "Medium" }, { value: 1.12, label: "Large" }], settings.uiScale, (v) => { settings.uiScale = v; applySettings(); })),
    propRow("Autosave", toggle(settings.autosave, (v) => { settings.autosave = v; applySettings(); })),
    propRow("Animations", toggle(settings.motion, (v) => { settings.motion = v; applySettings(); })),
    el("div.note", { style: { marginTop: "10px" } }, "Autosave keeps a recovery copy of open documents every minute."));
  await sheet({ title: "Settings", body, buttons: [{ label: "Keyboard Shortcuts…", value: "keys", left: true }, { label: "Done", value: true, primary: true }] }).then((v) => v === "keys" && shortcutEditor(titles));
}

// --- workspaces ---------------------------------------------------------------------
const stage = el("div#stage");
const wsButtons = el("div.workspaces.animated");
// Creative apps and office apps each get the title bar to themselves; this switch picks the suite.
const suiteButtons = el("div.workspaces.suites");
const wsThumb = el("i.seg-thumb");

async function activate(id) {
  const meta = WORKSPACES.find((w) => w.id === id);
  if (!meta) return;
  let ws = loaded.get(id);
  if (!ws) {
    const root = el("div.workspace", { dataset: { ws: id } });
    stage.append(root);
    const skeleton = el("div.ws-skeleton", { "aria-hidden": "true" });
    skeleton.innerHTML = "<i></i><i></i><i></i><i></i>";
    const slow = setTimeout(() => stage.append(skeleton), 150);
    try {
      const mod = await meta.load();
      ws = mod.default;
      ws.root = root;
      await ws.mount(root, context(id));
      loaded.set(id, ws);
    } catch (err) {
      root.remove();
      errorToast(err);
      return;
    } finally {
      clearTimeout(slow);
      skeleton.remove();
    }
  }
  if (current && current !== ws) current.deactivate && current.deactivate();
  current = ws;
  [...stage.children].forEach((c) => c.classList.toggle("active", c.dataset.ws === id));
  setScope(id);
  save("workspace", id);
  ws.activate && ws.activate();
  refresh();
  return ws;
}

function context(id) {
  return {
    status: (text) => { if (current && current.id === id) statusText.textContent = text || ""; },
    statusRight: (text) => { if (current && current.id === id) statusRight.textContent = text || ""; },
    refresh: () => current && current.id === id && refresh(),
    titles,
    switchTo: (id) => openApp(APPS.some((a) => a.id === id) ? id : appForBase(id)),
  };
}

function refresh() {
  bar.render();
  const t = current && current.docTitle ? current.docTitle() : "";
  docTitle.textContent = t;
  const single = window.CASCADE_STUDIO_APP && APPS.find((a) => a.id === window.CASCADE_STUDIO_APP);
  const product = single ? "Cascade " + single.title : "Cascade Studio";
  document.title = t ? t + " — " + product : product;
}

export async function openPath(path, kind) {
  kind = kind || kindOf(path);
  const ws = await openApp(appForBase(KIND_TO_WS[kind] || current.id));
  if (!ws || !ws.open) return toast("This workspace cannot open that file.", { error: true });
  try {
    await ws.open(path);
    addRecent(path, kind);
    refresh();
  } catch (err) {
    errorToast(err);
  }
}

async function openAny() {
  const all = { name: "All Supported", ext: ["png", "jpg", "jpeg", "webp", "gif", "bmp", "avif", "cascadeimg", "mp4", "mov", "m4v", "webm", "cascadevid", "wav", "mp3", "m4a", "ogg", "opus", "flac", ...KIND.model, ...KIND.design, ...KIND.note, ...KIND.document, ...KIND.sheet, ...KIND.slides, ...KIND.pdf] };
  const filters = [all, ...(current && current.fileFilters ? current.fileFilters() : [])];
  const paths = await choose({ mode: "open", multiple: true, filters, purpose: "open" });
  if (paths) for (const p of paths) await openPath(p);
}

// --- menus --------------------------------------------------------------------------
function appMenus() {
  const wsMenus = current && current.menus ? current.menus() : [];
  const fileMenu = wsMenus.find((m) => m.label === "File");
  const rest = wsMenus.filter((m) => m !== fileMenu);
  return [
    { label: "Cascade Studio", items: [
      { label: "About Cascade Studio", action: about },
      "-",
      item("app.settings"),
      item("app.shortcuts"),
      "-",
      item("app.quit"),
    ] },
    { label: "File", items: () => [
      item("app.open"),
      item("app.quickOpen"),
      { label: "Open Recent", submenu: () => {
        const list = store("recent", []).slice(0, 12);
        return list.length ? [...list.map((r) => ({ label: r.path.split(/[\\/]/).pop(), icon: { image: "image", video: "film", audio: "music", model: "cube" }[r.kind] || "doc", action: () => openPath(r.path, r.kind) })), "-", { label: "Clear Menu", action: () => save("recent", []) }] : [{ label: "No Recent Files", disabled: true }];
      } },
      ...(fileMenu ? ["-", ...(typeof fileMenu.items === "function" ? fileMenu.items() : fileMenu.items)] : []),
    ] },
    ...rest,
    { label: "Window", items: () => [
      ...APPS.map((a) => ({ label: a.title, icon: a.icon, key: a.key, checked: currentApp === a.id, action: () => openApp(a.id) })),
      "-",
      ...(current && current.windowItems ? current.windowItems() : []),
      "-",
      item("app.fullscreen"),
      { label: "Minimize", key: "Mod+M", action: () => win.minimize(), hidden: !native },
      { label: "Zoom", action: () => win.toggleMaximize(), hidden: !native },
    ] },
    { label: "Help", items: [
      item("app.palette"),
      item("app.shortcuts"),
      "-",
      { label: "Extensions Guide", action: extensionsHelp },
      { label: "About Cascade Studio", action: about },
    ] },
  ];
}

function about() {
  sheet({ title: "Cascade Studio", body: el("div", { style: { display: "flex", gap: "16px", alignItems: "center", width: "380px" } },
    el("img", { src: "assets/icon.svg", width: 72, height: 72 }),
    el("div.note", "Photo, vector, develop, video, motion, audio, 3D, design, layout, library, docs, sheets, slides, PDF and notes in one local app. Version 0.1.0.", el("br"), "Files stay on this computer.")), buttons: [{ label: "OK", value: true, primary: true }] });
}

function extensionsHelp() {
  sheet({ title: "Extensions", body: el("div.note", { style: { maxWidth: "460px" } },
    "Extensions (for example AI tools) register through window.Cascade:", el("pre", { style: { fontFamily: "var(--mono)", fontSize: "11px", background: "var(--field)", padding: "8px", borderRadius: "6px", whiteSpace: "pre-wrap", userSelect: "text" } },
`Cascade.command({ id: "ai.upscale", label: "Upscale ×2",
  scope: "photo", category: "AI", run: () => { … } })
Cascade.menu("photo", "Filter", { label: "AI",
  submenu: [{ cmd: "ai.upscale" }] })
const doc = Cascade.workspace("photo").api
doc.activeLayerImageData()        // read pixels
doc.replaceActiveLayer(imageData) // write back (undoable)`)), buttons: [{ label: "OK", value: true, primary: true }] });
}

registerAll([
  { id: "app.open", label: "Open…", icon: "open", key: "Mod+O", category: "File", run: openAny },
  { id: "app.quickOpen", label: "Quick Open…", key: "Mod+P", category: "File", run: () => quickOpen(openPath) },
  { id: "app.palette", label: "Command Palette…", icon: "command", key: "Mod+Shift+P, Mod+K", run: () => commandPalette(titles) },
  { id: "app.settings", label: "Settings…", icon: "gear", key: "Mod+,", run: openSettings },
  { id: "app.shortcuts", label: "Keyboard Shortcuts…", run: () => shortcutEditor(titles) },
  { id: "app.fullscreen", label: "Enter Full Screen", icon: "maximize", key: isMac ? "Mod+Ctrl+F" : "F11", run: () => win.fullscreen() },
  { id: "app.quit", label: "Quit Cascade Studio", key: "Mod+Q", run: quit },
  { id: "app.theme", label: "Toggle Light/Dark", icon: "moon", category: "View", run: () => { settings.theme = document.documentElement.dataset.theme === "dark" ? "light" : "dark"; applySettings(); } },
  ...APPS.map((a) => ({ id: "app.ws." + a.id, label: "Go to " + a.title, icon: a.icon, key: a.key, category: "Window", run: () => openApp(a.id) })),
]);

async function quit() {
  const dirty = [...loaded.values()].filter((w) => w.dirty && w.dirty());
  if (dirty.length && !(await confirm("Quit with unsaved changes?", "Unsaved changes in " + dirty.map((w) => w.title).join(", ") + " will be lost.", "Quit", true))) return;
  win.close();
}

// --- extension API ----------------------------------------------------------------------
const extraMenus = {};
window.Cascade = {
  version: "0.1.0",
  command: (c) => register(c),
  run,
  // Add an item to a workspace menu (created if missing). Items may use {cmd}.
  menu(ws, label, entry) {
    (extraMenus[ws + ":" + label] = extraMenus[ws + ":" + label] || []).push(entry);
    bar && bar.render();
  },
  workspace: (id) => loaded.get(id),
  open: openPath,
  activate,
  toast,
};
if (window.CASCADE_AI !== false) installAI();

// Workspaces call this to merge extension items into their menus.
export function withExtensions(ws, menus) {
  const resolve = (e) => (e.cmd ? item(e.cmd, e) : e.submenu ? { ...e, submenu: e.submenu.map(resolve) } : e);
  for (const [k, list] of Object.entries(extraMenus)) {
    const [id, label] = k.split(":");
    if (id !== ws) continue;
    let m = menus.find((x) => x.label === label);
    if (!m) {
      // New menus go before View.
      const at = menus.findIndex((x) => x.label === "View");
      menus.splice(at < 0 ? menus.length : at, 0, (m = { label, items: [] }));
    }
    const base = m.items;
    m.items = () => {
      const before = typeof base === "function" ? base() : base;
      return [...before, ...(before.length ? ["-"] : []), ...list.map(resolve)];
    };
  }
  return menus;
}

// --- startup --------------------------------------------------------------------------------
async function build() {
  applySettings();
  matchMedia("(prefers-color-scheme: light)").addEventListener("change", () => settings.theme === "auto" && applySettings());
  bar = menubar(appMenus);
  wsButtons.append(wsThumb);
  for (const a of APPS) wsButtons.append(el("button", { type: "button", dataset: { ws: a.base, app: a.id, tip: a.tip, key: a.key, suite: suiteOf(a) }, on: { click: () => openApp(a.id) } }, icon(a.icon), el("span.lbl", a.title)));
  for (const [suite, label, ic, first] of [["creative", "Creative", "palette", "photo"], ["office", "Office", "doc", "docs"]]) suiteButtons.append(el("button", { type: "button", title: label + " apps", dataset: { suite }, on: { click: () => { showSuite(suite); const last = store("app:" + suite, first); openApp(APPS.some((a) => a.id === last && suiteOf(a) === suite) ? last : first); } } }, icon(ic), label));
  showSuite("creative");
  // A single-app build (Cascade Photo, Cascade Video, ...) has no app switcher.
  const single = window.CASCADE_STUDIO_APP && APPS.some((a) => a.id === window.CASCADE_STUDIO_APP) ? window.CASCADE_STUDIO_APP : null;
  if (single) {
    suiteButtons.hidden = true;
    wsButtons.hidden = true;
  }
  const control = (name, label, symbol, click) => el(`button.wf-${name}`, { type: "button", title: label, "aria-label": label, on: { click } }, icon(symbol));
  const controls = el("div.wf-controls",
    control("min", "Minimize", "minus", () => win.minimize()),
    control("max", "Maximize", "winmax", () => win.toggleMaximize()),
    control("close", "Close", "close", quit));
  const titlebar = el("header.titlebar", isMac ? el("div.lights") : null, bar.node, suiteButtons, wsButtons, docTitle,
    iconButton("command", "Command Palette", () => run("app.palette"), "Mod+Shift+P"),
    iconButton("gear", "Settings", openSettings, "Mod+,"),
    isMac ? null : controls);
  // Drag the window from empty title bar space; double-click zooms (macOS).
  titlebar.addEventListener("mousedown", (e) => {
    if (e.button === 0 && (e.target === titlebar || e.target.classList.contains("spacer") || e.target === wsButtons)) {
      if (e.detail === 2) win.toggleMaximize();
      else win.drag();
    }
  });
  const status = el("footer.statusbar", statusText, statusRight, el("span", el("kbd", keyLabel("Mod+Shift+P")), " Commands"));
  const app = el("div#app", titlebar, stage, status);
  document.body.append(app);

  // Drop files anywhere to open them.
  addEventListener("dragover", (e) => { if (e.dataTransfer && [...e.dataTransfer.types].includes("Files")) e.preventDefault(); });
  addEventListener("drop", async (e) => {
    if (!e.dataTransfer || !e.dataTransfer.files.length || e.defaultPrevented) return;
    e.preventDefault();
    for (const f of e.dataTransfer.files) {
      const path = f.path || (await import("./bridge.js")).adoptFile(f);
      openPath(await path);
    }
  });
  // In the desktop app dropped files arrive with their paths; the element
  // under the pointer gets a "cascade-drop" event first and may take them.
  let hover = null;
  onFileDrop(async (d) => {
    const target = d.kind === "leave" ? null : document.elementFromPoint(d.x, d.y);
    if (hover && hover !== target) hover.classList.remove("drop-over");
    hover = null;
    if (d.kind === "over" && target) {
      hover = target.closest("[data-drop]");
      if (hover) hover.classList.add("drop-over");
    }
    if (d.kind !== "drop" || !d.paths.length) return;
    const ev = new CustomEvent("cascade-drop", { bubbles: true, cancelable: true, detail: { paths: d.paths, x: d.x, y: d.y } });
    if (target && !target.dispatchEvent(ev)) return;
    for (const p of d.paths) await openPath(p);
  });
  addEventListener("beforeunload", (e) => {
    if ([...loaded.values()].some((w) => w.dirty && w.dirty())) e.preventDefault();
  });
  addEventListener("contextmenu", (e) => {
    // No browser menu in the app; text fields keep theirs.
    //
    // `activate` shows a skeleton of the workspace (`.ws-skeleton`) when loading a module takes longer than 150 ms.
    //
    // The title bar ends with Cascade's window buttons (`.wf-controls`). On macOS the system draws the traffic lights and `.lights` only leaves room for them.
    if (!e.target.closest("input, textarea")) e.preventDefault();
  });
  const start = await launch().catch(() => ({ app: null, files: [] }));
  await openApp(single || (start.app && APPS.some((a) => a.id === start.app) ? start.app : store("app", store("workspace", "photo"))));
  for (const p of start.files || []) await openPath(p);
}

build();
