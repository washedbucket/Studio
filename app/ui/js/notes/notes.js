// Notes workspace : a vault of Markdown notes linked with [[wikilinks]] and #tags.
// Files and search on the left; the note in the middle as source, split or reading view, or the
// whole vault as a graph; backlinks, outline and the local AI on the right (summaries, key points,
// action items, tags and links to suggest, and questions answered from the vault's own notes).

import { el, clear, iconButton, segmented, sheet, confirm, prompt, toast, errorToast, store, save, debounce, contextMenu, keyLabel } from "../ui.js";
import { icon } from "../icons.js";
import { split, dock } from "../dock.js";
import { registerAll, item, run } from "../commands.js";
import { choose } from "../files.js";
import { notesCall, ai } from "../bridge.js";
import { withExtensions } from "../app.js";
import { render, outline, plain } from "./markdown.js";

const ws = { id: "notes", title: "Notes", tabs: [], doc: null, notes: [], vault: store("notes:vault", null), mode: store("notes:mode", "split") };
let ctxRef, treeBox, searchBox, searchInput, tagsBox, backBox, outlineBox, aiOut, aiInfo, tabsBar, editor, preview, graphCanvas, center, vaultLabel, modeSeg;
let graphState = null;

const call = (cmd, args = {}) => notesCall(cmd, { vault: ws.vault, ...args });
const doc = () => ws.doc;

// --- vault ---------------------------------------------------------------------------------
async function openVault(root) {
  ws.vault = root || null;
  save("notes:vault", ws.vault);
  const r = await call("notes_open");
  ws.notes = r.notes;
  vaultLabel.textContent = r.default ? "Cascade Notes" + (r.encrypted ? " · encrypted" : "") : r.root.split(/[\\/]/).pop();
  vaultLabel.title = r.root;
  ws.tabs = [];
  ws.doc = null;
  refreshTree();
  refreshTags();
  const first = store("notes:last:" + (ws.vault || ""), null) || (ws.notes[0] && ws.notes[0].path);
  if (first && ws.notes.some((n) => n.path === first)) await openNote(first);
  else drawDoc();
}

async function reloadList() {
  ws.notes = await call("notes_list");
  refreshTree();
  refreshTags();
}

async function openNote(path, line) {
  let d = ws.tabs.find((t) => t.path === path);
  if (!d) {
    const text = await call("notes_read", { path });
    d = { path, text, saved: text, dirty: false };
    ws.tabs.push(d);
  }
  ws.doc = d;
  save("notes:last:" + (ws.vault || ""), path);
  if (ws.mode === "graph") setMode(store("notes:textMode", "split"));
  drawDoc();
  if (line != null) revealLine(line);
  refreshSide();
  ctxRef && ctxRef.refresh();
}

const persist = debounce(async () => {
  for (const d of ws.tabs) if (d.dirty) await saveDoc(d);
}, 700);

async function saveDoc(d = ws.doc) {
  if (!d) return;
  try {
    await call("notes_write", { path: d.path, text: d.text });
    d.saved = d.text;
    d.dirty = false;
    const known = ws.notes.find((n) => n.path === d.path);
    if (!known || known.title !== titleOf(d)) await reloadList();
    drawTabs();
    ctxRef && ctxRef.refresh();
  } catch (e) {
    errorToast(e);
  }
}

function titleOf(d) {
  const h = d.text.match(/^#\s+(.+)$/m);
  return h ? h[1].trim() : d.path.split("/").pop().replace(/\.md$/, "");
}

async function newNote(folder = "", name, text = "") {
  const title = name || (await prompt("New Note", "Untitled", "Name of the note"));
  if (!title) return;
  try {
    const path = await call("notes_create", { folder, name: title, text: text || "# " + title + "\n\n" });
    await reloadList();
    await openNote(path);
    editor.focus();
  } catch (e) {
    errorToast(e);
  }
}

async function renameNote(path) {
  const current = path.replace(/\.md$/, "");
  const to = await prompt("Rename", current, "New name or folder/name. Links to this note are updated in every note.");
  if (!to || to === current) return;
  try {
    const target = to.replace(/\.md$/, "") + ".md";
    const changed = await call("notes_rename", { from: path, to: target });
    // Open tabs follow the rename and reload the notes whose links changed.
    for (const t of ws.tabs) {
      if (t.path === path) t.path = target;
      else if (!t.dirty) t.text = t.saved = await call("notes_read", { path: t.path });
    }
    await reloadList();
    drawDoc();
    refreshSide();
    toast(changed ? `Renamed; links updated in ${changed} note${changed === 1 ? "" : "s"}` : "Renamed", { icon: "check" });
  } catch (e) {
    errorToast(e);
  }
}

async function deleteNote(path) {
  if (!(await confirm("Delete Note", `Move “${path}” to the vault's trash?`, "Delete", true))) return;
  try {
    await call("notes_delete", { path });
    ws.tabs = ws.tabs.filter((t) => t.path !== path);
    if (ws.doc && ws.doc.path === path) ws.doc = ws.tabs[0] || null;
    await reloadList();
    drawDoc();
    refreshSide();
  } catch (e) {
    errorToast(e);
  }
}

async function followLink(target) {
  const name = target.split("#")[0].trim();
  const heading = target.includes("#") ? target.split("#")[1].trim() : null;
  let path = name ? await call("notes_resolve", { target: name }) : ws.doc && ws.doc.path;
  if (!path) {
    if (!(await confirm("Create Note", `“${name}” does not exist yet. Create it?`, "Create"))) return;
    const folder = name.includes("/") ? name.slice(0, name.lastIndexOf("/")) : "";
    return newNote(folder, name.split("/").pop());
  }
  await openNote(path);
  if (heading) {
    const h = outline(ws.doc.text).find((o) => o.text.toLowerCase() === heading.toLowerCase());
    if (h) revealLine(h.line);
  }
}

async function dailyNote() {
  try {
    const path = await call("notes_daily");
    await reloadList();
    await openNote(path);
  } catch (e) {
    errorToast(e);
  }
}

// --- file tree --------------------------------------------------------------------------------
function refreshTree() {
  clear(treeBox);
  const root = { dirs: new Map(), files: [] };
  for (const n of ws.notes) {
    const parts = n.path.split("/");
    let node = root;
    for (const dir of parts.slice(0, -1)) {
      if (!node.dirs.has(dir)) node.dirs.set(dir, { dirs: new Map(), files: [] });
      node = node.dirs.get(dir);
    }
    node.files.push(n);
  }
  const open = store("notes:openDirs", {});
  const walk = (node, prefix, depth) => {
    for (const [name, child] of [...node.dirs.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      const full = prefix + name;
      const expanded = open[full] !== false;
      const row = el("div.note-row.dir", { style: { paddingLeft: 8 + depth * 14 + "px" }, on: { click: () => { open[full] = !expanded; save("notes:openDirs", open); refreshTree(); } } },
        icon(expanded ? "chevronDown" : "chevronRight"), icon("folder"), el("span", name));
      contextMenu(row, () => [{ label: "New Note Here", icon: "plus", action: () => newNote(full) }]);
      treeBox.append(row);
      if (expanded) walk(child, full + "/", depth + 1);
    }
    for (const n of node.files.sort((a, b) => a.title.localeCompare(b.title))) {
      const active = ws.doc && ws.doc.path === n.path;
      const row = el("div.note-row" + (active ? ".active" : ""), { style: { paddingLeft: 22 + depth * 14 + "px" }, title: n.path, draggable: true, on: { click: () => openNote(n.path) } },
        icon("doc"), el("span", n.path.split("/").pop().replace(/\.md$/, "")));
      row.addEventListener("dragstart", (e) => e.dataTransfer.setData("text/plain", "[[" + n.path.split("/").pop().replace(/\.md$/, "") + "]]"));
      contextMenu(row, () => [
        { label: "Open", action: () => openNote(n.path) },
        { label: "Rename…", icon: "pencil", action: () => renameNote(n.path) },
        { label: "Copy Link", icon: "link", action: () => navigator.clipboard.writeText("[[" + n.path.replace(/\.md$/, "").split("/").pop() + "]]") },
        "-",
        { label: "Delete", icon: "trash", action: () => deleteNote(n.path) },
      ]);
      treeBox.append(row);
    }
  };
  walk(root, "", 0);
  if (!ws.notes.length) treeBox.append(el("div.empty", "No notes yet. ", el("a", { href: "#", on: { click: (e) => { e.preventDefault(); newNote(); } } }, "Create one")));
}

function refreshTags() {
  call("notes_tags").then((tags) => {
    clear(tagsBox);
    if (!tags.length) return tagsBox.append(el("div.empty", "No #tags yet."));
    for (const [tag, count] of tags) tagsBox.append(el("div.note-row", { on: { click: () => search("tag:" + tag) } }, el("span.tag", "#" + tag), el("span.muted", { style: { marginLeft: "auto" } }, count)));
  }).catch(() => {});
}

async function search(query) {
  if (query != null) searchInput.value = query;
  const q = searchInput.value.trim();
  clear(searchBox);
  if (!q) return;
  const leftDock = searchBox.closest(".dock");
  leftDock && leftDock.show && leftDock.show("search");
  try {
    const hits = await call("notes_search", { query: q, limit: 60 });
    if (!hits.length) return searchBox.append(el("div.empty", "No matches."));
    for (const h of hits) searchBox.append(el("div.hit", { on: { click: () => openNote(h.path) } }, el("b", h.title), el("div.muted.small", h.path), el("div.snippet", h.snippet)));
  } catch (e) {
    errorToast(e);
  }
}

// --- editor and reading view ------------------------------------------------------------------
function drawTabs() {
  clear(tabsBar);
  for (const t of ws.tabs) {
    const name = t.path.split("/").pop().replace(/\.md$/, "");
    tabsBar.append(el("div.doctab" + (t === ws.doc ? ".active" : ""), { on: { click: () => openNote(t.path), auxclick: (e) => e.button === 1 && closeTab(t) } },
      el("span", name + (t.dirty ? " •" : "")),
      el("button.iconbtn", { type: "button", "aria-label": "Close", on: { click: (e) => { e.stopPropagation(); closeTab(t); } } }, icon("close"))));
  }
}

async function closeTab(t) {
  if (t.dirty) await saveDoc(t);
  ws.tabs = ws.tabs.filter((x) => x !== t);
  if (ws.doc === t) ws.doc = ws.tabs[ws.tabs.length - 1] || null;
  drawDoc();
  refreshSide();
  ctxRef.refresh();
}

function drawDoc() {
  drawTabs();
  refreshTree();
  center.dataset.mode = ws.mode;
  const d = doc();
  if (!d) {
    editor.value = "";
    editor.disabled = true;
    preview.innerHTML = '<div class="empty">Open a note from the list, or press ' + keyLabel("Mod+N") + " for a new one.</div>";
    return;
  }
  editor.disabled = false;
  if (editor.value !== d.text) editor.value = d.text;
  drawPreview();
  status();
}

function drawPreview() {
  const d = doc();
  if (!d || ws.mode === "edit") return;
  preview.innerHTML = render(d.text);
  // Missing link targets are drawn greyed out.
  const known = new Set(ws.notes.map((n) => n.path.split("/").pop().replace(/\.md$/, "").toLowerCase()));
  for (const a of preview.querySelectorAll("a.wikilink")) {
    const name = a.dataset.link.split("#")[0].split("/").pop().toLowerCase();
    if (name && !known.has(name)) a.classList.add("unresolved");
  }
}

function status() {
  const d = doc();
  if (!d || !ctxRef) return;
  const words = (plain(d.text).match(/\S+/g) || []).length;
  ctxRef.status(`${words.toLocaleString()} words · ${d.text.length.toLocaleString()} characters`);
  const open = (d.text.match(/^\s*[-*+]\s+\[ \]/gm) || []).length, done = (d.text.match(/^\s*[-*+]\s+\[[xX]\]/gm) || []).length;
  ctxRef.statusRight(open + done ? `${done}/${open + done} tasks done` : "");
}

function revealLine(line) {
  if (ws.mode !== "read") {
    const lines = editor.value.split("\n");
    const at = lines.slice(0, line).join("\n").length + (line ? 1 : 0);
    editor.focus();
    editor.setSelectionRange(at, at + (lines[line] || "").length);
    const lh = parseFloat(getComputedStyle(editor).lineHeight) || 20;
    editor.scrollTop = Math.max(0, line * lh - editor.clientHeight / 3);
  }
  const h = preview.querySelector(`[data-line="${line}"]`);
  if (h) h.scrollIntoView({ block: "center", behavior: "smooth" });
}

function edited() {
  const d = doc();
  if (!d) return;
  d.text = editor.value;
  d.dirty = d.text !== d.saved;
  drawTabs();
  drawPreview();
  status();
  refreshOutline();
  persist();
}

// Inserts text at the cursor (or replaces the selection) as one undoable edit.
function insert(text, select = false) {
  editor.focus();
  const a = editor.selectionStart;
  if (!document.execCommand("insertText", false, text)) {
    editor.setRangeText(text, editor.selectionStart, editor.selectionEnd, "end");
  }
  if (select) editor.setSelectionRange(a, a + text.length);
  edited();
}

function wrapSelection(before, after = before) {
  const a = editor.selectionStart, b = editor.selectionEnd;
  const sel = editor.value.slice(a, b);
  insert(before + sel + after);
  if (!sel) editor.setSelectionRange(a + before.length, a + before.length);
}

// [[ autocompletion: a list of notes that narrows as you type.
let completion = null;
function completeLinks() {
  const a = editor.selectionStart;
  const before = editor.value.slice(Math.max(0, a - 120), a);
  const m = before.match(/\[\[([^\]\n]*)$/);
  if (!m) return closeCompletion();
  const q = m[1].toLowerCase();
  const items = ws.notes.map((n) => ({ name: n.path.split("/").pop().replace(/\.md$/, ""), path: n.path, title: n.title }))
    .filter((n) => !q || n.name.toLowerCase().includes(q) || n.title.toLowerCase().includes(q)).slice(0, 8);
  if (!items.length) return closeCompletion();
  if (!completion) {
    completion = { node: el("div.note-complete"), index: 0 };
    document.body.append(completion.node);
  }
  completion.items = items;
  completion.query = m[1];
  completion.index = Math.min(completion.index, items.length - 1);
  clear(completion.node);
  items.forEach((it, i) => completion.node.append(el("div" + (i === completion.index ? ".active" : ""), { on: { mousedown: (e) => { e.preventDefault(); completion.index = i; acceptCompletion(); } } }, el("b", it.name), el("span.muted", it.path))));
  const r = editor.getBoundingClientRect();
  const lines = editor.value.slice(0, a).split("\n");
  const lh = parseFloat(getComputedStyle(editor).lineHeight) || 20;
  const y = Math.min(r.bottom - 40, r.top + lines.length * lh - editor.scrollTop + 6);
  Object.assign(completion.node.style, { left: r.left + 24 + "px", top: y + "px" });
}
function acceptCompletion() {
  if (!completion) return;
  const it = completion.items[completion.index];
  const a = editor.selectionStart;
  editor.setSelectionRange(a - completion.query.length, a);
  const close = editor.value.slice(a, a + 2) === "]]" ? "" : "]]";
  insert(it.name + close);
  closeCompletion();
}
function closeCompletion() {
  if (completion) completion.node.remove();
  completion = null;
}

function toggleTask(line) {
  const d = doc();
  const lines = d.text.split("\n");
  lines[line] = lines[line].replace(/\[( |x|X)\]/, (_, c) => (c === " " ? "[x]" : "[ ]"));
  editor.value = lines.join("\n");
  edited();
}

// --- side panels ---------------------------------------------------------------------------------
function refreshSide() {
  refreshOutline();
  refreshBacklinks();
}

function refreshOutline() {
  clear(outlineBox);
  const d = doc();
  if (!d) return;
  const items = outline(d.text);
  if (!items.length) return outlineBox.append(el("div.empty", "No headings."));
  for (const h of items) outlineBox.append(el("div.note-row", { style: { paddingLeft: 6 + (h.level - 1) * 12 + "px" }, on: { click: () => revealLine(h.line) } }, el("span", h.text)));
}

async function refreshBacklinks() {
  clear(backBox);
  const d = doc();
  if (!d) return;
  try {
    const r = await call("notes_backlinks", { path: d.path });
    const group = (title, list, link) => {
      backBox.append(el("div.section-title", `${title} (${list.length})`));
      for (const m of list) backBox.append(el("div.hit", { on: { click: () => openNote(m.path, m.line - 1) } },
        el("b", m.title), el("div.snippet", m.context),
        link ? el("button.btn.small", { type: "button", on: { click: (e) => { e.stopPropagation(); linkMention(m); } } }, icon("link"), "Link") : null));
      if (!list.length) backBox.append(el("div.empty", "None."));
    };
    group("Linked mentions", r.linked, false);
    group("Unlinked mentions", r.unlinked, true);
  } catch (e) {
    backBox.append(el("div.empty", String(e.message || e)));
  }
}

// Turns an unlinked mention of the current note into a [[link]] in the other note.
async function linkMention(m) {
  const name = doc().path.split("/").pop().replace(/\.md$/, "");
  const text = await call("notes_read", { path: m.path });
  const lines = text.split("\n");
  const re = new RegExp("(^|[^\\p{L}\\p{N}\\[])(" + name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + ")(?=$|[^\\p{L}\\p{N}\\]])", "iu");
  lines[m.line - 1] = lines[m.line - 1].replace(re, (_, pre, word) => pre + (word === name ? `[[${name}]]` : `[[${name}|${word}]]`));
  await call("notes_write", { path: m.path, text: lines.join("\n") });
  const open = ws.tabs.find((t) => t.path === m.path);
  if (open && !open.dirty) open.text = open.saved = lines.join("\n");
  refreshBacklinks();
}

// --- AI ----------------------------------------------------------------------------------------------
const AI_ACTIONS = [
  { id: "summary", label: "Summarize", icon: "sparkles", prompt: "Summarize this note in a short paragraph followed by at most five bullet points. Keep the note's language." },
  { id: "points", label: "Key points", prompt: "List the key points of this note as concise bullet points. Keep the note's language." },
  { id: "actions", label: "Action items", prompt: "Extract the action items from this note as a Markdown task list (- [ ] …). If there are none, say so. Keep the note's language." },
  { id: "tags", label: "Suggest tags", prompt: "Suggest 3 to 6 short #tags for this note, on one line, separated by spaces. Reply with the tags only." },
  { id: "links", label: "Suggest links", prompt: "From the list of other note titles below, pick the ones this note should link to and reply with them as [[wikilinks]], one per line, each followed by a few words on why. Reply with nothing else." },
  { id: "rewrite", label: "Improve writing", prompt: "Rewrite this text to be clearer and better structured. Keep its meaning, Markdown and language. Reply with the rewritten text only." },
];

function textModel(st) {
  const models = st.vision || [];
  let model = store("ai:text", "");
  if (!model || !models.some((m) => m.path === model)) model = (models.find((m) => !m.projector) || models[0] || {}).path || model;
  return model;
}

let aiJob = null, aiAnswer = "";
async function runAI(action, question) {
  const d = doc();
  if (!ai.available) return toast("The local AI runs in the Cascade Studio desktop app.", { error: true });
  if (aiJob) return;
  const st = await ai.status().catch((e) => (errorToast(e), null));
  if (!st) return;
  let model = textModel(st);
  if (!model) {
    const p = await choose({ mode: "open", filters: [{ name: "GGUF models", ext: ["gguf"] }], purpose: "ai-model" });
    if (!p) return;
    model = p;
    save("ai:text", p);
  }
  const selection = editor.value.slice(editor.selectionStart, editor.selectionEnd).trim();
  let prompt;
  if (action === "ask") {
    if (!question) return;
    const context = await call("notes_context", { question, budget: 9000 });
    prompt = `Answer the question using only the notes below. Cite the notes you use as [[Note name]]. If the notes do not contain the answer, say so.\n\n${context || "(no matching notes)"}\n\nQuestion: ${question}`;
  } else {
    if (!d) return toast("Open a note first.", { error: true });
    const a = AI_ACTIONS.find((x) => x.id === action);
    const subject = selection || d.text;
    prompt = a.prompt + "\n\n" + (action === "links" ? "Other notes: " + ws.notes.filter((n) => n.path !== d.path).map((n) => n.title).slice(0, 300).join(", ") + "\n\n" : "") + (selection ? "Text:\n" : "Note “" + titleOf(d) + "”:\n") + subject.slice(0, 24000);
  }
  aiAnswer = "";
  aiOut.textContent = "";
  aiOut.classList.add("busy");
  aiInfo.textContent = "Starting…";
  aiJob = "notes:" + Date.now().toString(36);
  const started = performance.now();
  try {
    const text = await ai.generate({ job: aiJob, model, prompt, maxTokens: action === "rewrite" ? 2048 : 768, temperature: 0.3 }, (e) => {
      if (e.kind === "stage") aiInfo.textContent = e.name + "…";
      else if (e.kind === "text") {
        aiAnswer += e.text;
        aiOut.textContent = aiAnswer;
        aiOut.scrollTop = aiOut.scrollHeight;
      }
    });
    aiAnswer = text;
    aiOut.innerHTML = render(text);
    aiOut.dataset.action = action;
    aiOut.dataset.selection = selection ? "1" : "";
    aiInfo.textContent = `${((performance.now() - started) / 1000).toFixed(1)} s`;
  } catch (e) {
    aiInfo.textContent = "";
    aiOut.textContent = String((e && e.message) || e);
  } finally {
    aiOut.classList.remove("busy");
    aiJob = null;
  }
}

function useAnswer(how) {
  if (!aiAnswer) return;
  const d = doc();
  if (how === "copy") return navigator.clipboard.writeText(aiAnswer).then(() => toast("Copied", { icon: "check" }));
  if (how === "note") return newNote("", (d ? titleOf(d) + " — " : "") + "AI " + new Date().toISOString().slice(0, 10), aiAnswer + (d ? `\n\nFrom [[${d.path.split("/").pop().replace(/\.md$/, "")}]]\n` : "\n"));
  if (!d) return;
  if (how === "replace" && aiOut.dataset.selection) return insert(aiAnswer);
  // Insert below: a summary goes under the title as a callout, other answers at the cursor's line end.
  if (aiOut.dataset.action === "summary" && !aiOut.dataset.selection) {
    const lines = d.text.split("\n");
    const at = lines[0].startsWith("# ") ? 1 : 0;
    lines.splice(at, 0, "", "> [!summary] Summary", ...aiAnswer.split("\n").map((l) => "> " + l), "");
    editor.value = lines.join("\n");
    return edited();
  }
  const end = editor.value.indexOf("\n", editor.selectionEnd);
  editor.setSelectionRange(end < 0 ? editor.value.length : end, end < 0 ? editor.value.length : end);
  insert("\n\n" + aiAnswer + "\n");
}

// --- graph view ---------------------------------------------------------------------------------------
async function drawGraph() {
  const g = await call("notes_graph").catch((e) => (errorToast(e), null));
  if (!g) return;
  const local = store("notes:localGraph", false) && doc();
  let nodes = g.nodes, edges = g.edges;
  if (local) {
    // The current note, its neighbours and their neighbours.
    const keep = new Set([doc().path]);
    for (let hop = 0; hop < 2; hop++) for (const [a, b] of g.edges) if (keep.has(a) || keep.has(b)) { keep.add(a); keep.add(b); }
    nodes = nodes.filter((n) => keep.has(n.id));
    edges = edges.filter(([a, b]) => keep.has(a) && keep.has(b));
  }
  const W = graphCanvas.clientWidth, H = graphCanvas.clientHeight;
  const old = graphState ? new Map(graphState.nodes.map((n) => [n.id, n])) : new Map();
  const ns = nodes.map((n, i) => {
    const o = old.get(n.id);
    const angle = (i / Math.max(1, nodes.length)) * Math.PI * 2;
    return { ...n, x: o ? o.x : W / 2 + Math.cos(angle) * W * 0.3, y: o ? o.y : H / 2 + Math.sin(angle) * H * 0.3, vx: 0, vy: 0 };
  });
  const index = new Map(ns.map((n, i) => [n.id, i]));
  graphState = { nodes: ns, edges: edges.map(([a, b]) => [index.get(a), index.get(b)]).filter(([a, b]) => a != null && b != null), hover: -1, drag: -1, pan: { x: 0, y: 0 }, zoom: graphState ? graphState.zoom : 1, ticks: 0 };
  animateGraph();
}

function animateGraph() {
  const s = graphState;
  if (!s || ws.mode !== "graph") return;
  const W = graphCanvas.clientWidth, H = graphCanvas.clientHeight;
  // A plain force layout: springs along links, repulsion between all nodes, a pull to the centre.
  if (s.ticks < 400) {
    const n = s.nodes;
    for (let i = 0; i < n.length; i++) for (let j = i + 1; j < n.length; j++) {
      const dx = n[j].x - n[i].x, dy = n[j].y - n[i].y, d2 = dx * dx + dy * dy + 0.01, f = 1800 / d2, d = Math.sqrt(d2);
      n[i].vx -= (dx / d) * f; n[i].vy -= (dy / d) * f; n[j].vx += (dx / d) * f; n[j].vy += (dy / d) * f;
    }
    for (const [a, b] of s.edges) {
      const dx = n[b].x - n[a].x, dy = n[b].y - n[a].y, d = Math.hypot(dx, dy) || 1, f = (d - 70) * 0.02;
      n[a].vx += (dx / d) * f; n[a].vy += (dy / d) * f; n[b].vx -= (dx / d) * f; n[b].vy -= (dy / d) * f;
    }
    for (const [i, p] of n.entries()) {
      if (i === s.drag) continue;
      p.vx += (W / 2 - p.x) * 0.002; p.vy += (H / 2 - p.y) * 0.002;
      p.vx *= 0.82; p.vy *= 0.82;
      p.x += Math.max(-20, Math.min(20, p.vx)); p.y += Math.max(-20, Math.min(20, p.vy));
    }
    s.ticks++;
  }
  const dpr = devicePixelRatio || 1;
  if (graphCanvas.width !== W * dpr) { graphCanvas.width = W * dpr; graphCanvas.height = H * dpr; }
  const c = graphCanvas.getContext("2d");
  c.setTransform(dpr * s.zoom, 0, 0, dpr * s.zoom, dpr * s.pan.x, dpr * s.pan.y);
  c.clearRect(-s.pan.x / s.zoom, -s.pan.y / s.zoom, W / s.zoom, H / s.zoom);
  const css = getComputedStyle(document.documentElement);
  const accent = css.getPropertyValue("--accent").trim() || "#3d8bfd", text = css.getPropertyValue("--text").trim() || "#ddd", line = css.getPropertyValue("--border").trim() || "#555";
  const hovered = s.hover >= 0 ? s.hover : null;
  const near = new Set(hovered == null ? [] : s.edges.filter(([a, b]) => a === hovered || b === hovered).flat());
  c.lineWidth = 1 / s.zoom;
  for (const [a, b] of s.edges) {
    c.strokeStyle = hovered != null && (a === hovered || b === hovered) ? accent : line;
    c.globalAlpha = hovered != null && !(a === hovered || b === hovered) ? 0.25 : 0.8;
    c.beginPath(); c.moveTo(s.nodes[a].x, s.nodes[a].y); c.lineTo(s.nodes[b].x, s.nodes[b].y); c.stroke();
  }
  const current = doc() && doc().path;
  s.nodes.forEach((p, i) => {
    const r = 3 + Math.sqrt(p.degree) * 2;
    c.globalAlpha = hovered != null && i !== hovered && !near.has(i) ? 0.3 : 1;
    c.fillStyle = p.missing ? line : p.id === current ? accent : text;
    c.beginPath(); c.arc(p.x, p.y, r, 0, Math.PI * 2); c.fill();
    if (s.zoom > 0.7 || i === hovered || near.has(i)) {
      c.fillStyle = text;
      c.font = `${11 / Math.max(0.8, s.zoom)}px var(--font, sans-serif)`;
      c.textAlign = "center";
      c.fillText(p.title, p.x, p.y + r + 12 / s.zoom);
    }
  });
  c.globalAlpha = 1;
  requestAnimationFrame(animateGraph);
}

function bindGraph() {
  const toWorld = (e) => {
    const r = graphCanvas.getBoundingClientRect(), s = graphState;
    return { x: (e.clientX - r.left - s.pan.x) / s.zoom, y: (e.clientY - r.top - s.pan.y) / s.zoom };
  };
  const hit = (p) => graphState.nodes.findIndex((n) => Math.hypot(n.x - p.x, n.y - p.y) < 8 + Math.sqrt(n.degree) * 2);
  let panning = null, moved = false;
  graphCanvas.addEventListener("pointerdown", (e) => {
    if (!graphState) return;
    graphCanvas.setPointerCapture(e.pointerId);
    const p = toWorld(e), i = hit(p);
    moved = false;
    if (i >= 0) { graphState.drag = i; graphState.ticks = Math.min(graphState.ticks, 300); }
    else panning = { x: e.clientX - graphState.pan.x, y: e.clientY - graphState.pan.y };
  });
  graphCanvas.addEventListener("pointermove", (e) => {
    if (!graphState) return;
    const p = toWorld(e);
    if (graphState.drag >= 0) { Object.assign(graphState.nodes[graphState.drag], { x: p.x, y: p.y, vx: 0, vy: 0 }); moved = true; }
    else if (panning) { graphState.pan = { x: e.clientX - panning.x, y: e.clientY - panning.y }; moved = true; }
    else { graphState.hover = hit(p); graphCanvas.style.cursor = graphState.hover >= 0 ? "pointer" : "grab"; }
  });
  graphCanvas.addEventListener("pointerup", () => {
    if (!graphState) return;
    const i = graphState.drag;
    graphState.drag = -1;
    panning = null;
    if (i >= 0 && !moved) {
      const n = graphState.nodes[i];
      if (n.missing) followLink(n.title);
      else openNote(n.id);
    }
  });
  graphCanvas.addEventListener("wheel", (e) => {
    if (!graphState) return;
    e.preventDefault();
    const r = graphCanvas.getBoundingClientRect(), s = graphState;
    const f = Math.exp(-e.deltaY * 0.0015), mx = e.clientX - r.left, my = e.clientY - r.top;
    const z = Math.max(0.2, Math.min(4, s.zoom * f));
    s.pan = { x: mx - ((mx - s.pan.x) * z) / s.zoom, y: my - ((my - s.pan.y) * z) / s.zoom };
    s.zoom = z;
  }, { passive: false });
}

function setMode(mode) {
  ws.mode = mode;
  save("notes:mode", mode);
  if (mode !== "graph") save("notes:textMode", mode);
  if (modeSeg) modeSeg.set && modeSeg.set(mode);
  center.dataset.mode = mode;
  if (mode === "graph") drawGraph();
  else drawDoc();
}

// --- commands and menus -------------------------------------------------------------------------------
function commands() {
  const has = () => !!ws.doc;
  const C = (id, label, fn, extra = {}) => ({ id: "notes." + id, label, run: fn, scope: "notes", enabled: has, ...extra });
  registerAll([
    C("new", "New Note…", () => newNote(), { key: "Mod+N", icon: "plus", enabled: undefined, category: "File" }),
    C("daily", "Open Today's Daily Note", dailyNote, { key: "Mod+Shift+D", icon: "doc", enabled: undefined, category: "File" }),
    C("openVault", "Open Folder as Vault…", async () => {
      const p = await choose({ mode: "folder", purpose: "notes-vault" });
      if (p) openVault(Array.isArray(p) ? p[0] : p).catch(errorToast);
    }, { enabled: undefined, category: "File" }),
    C("cascadeVault", "Use Cascade Notes (encrypted)", () => openVault(null).catch(errorToast), { enabled: undefined, category: "File" }),
    C("save", "Save", () => saveDoc(), { key: "Mod+S", icon: "save", category: "File" }),
    C("rename", "Rename Note…", () => renameNote(ws.doc.path), { key: "F2", category: "File" }),
    C("delete", "Delete Note", () => deleteNote(ws.doc.path), { category: "File" }),
    C("close", "Close Tab", () => closeTab(ws.doc), { key: "Mod+W", category: "File" }),
    C("switch", "Quick Switcher…", quickSwitch, { key: "Mod+Shift+O", enabled: undefined, category: "Go" }),
    C("search", "Search Vault", () => { searchInput.focus(); searchInput.select(); }, { key: "Mod+Shift+F", icon: "search", enabled: undefined, category: "Go" }),
    C("bold", "Bold", () => wrapSelection("**"), { key: "Mod+B", category: "Format" }),
    C("italic", "Italic", () => wrapSelection("*"), { key: "Mod+I", category: "Format" }),
    C("highlight", "Highlight", () => wrapSelection("=="), { key: "Mod+Shift+H", category: "Format" }),
    C("code", "Inline Code", () => wrapSelection("`"), { key: "Mod+E", category: "Format" }),
    C("link", "Insert Link to Note", () => { insert("[["); completeLinks(); }, { key: "Mod+L", icon: "link", category: "Format" }),
    C("task", "Toggle Task", () => {
      const a = editor.selectionStart, start = editor.value.lastIndexOf("\n", a - 1) + 1;
      const line = editor.value.slice(start).split("\n")[0];
      const next = /^\s*[-*+]\s+\[[ xX]\]/.test(line) ? line.replace(/\[( |x|X)\]/, (_, c) => (c === " " ? "[x]" : "[ ]")) : line.replace(/^(\s*)([-*+]\s+)?/, "$1- [ ] ");
      editor.setSelectionRange(start, start + line.length);
      insert(next);
    }, { key: "Mod+Enter", category: "Format" }),
    C("modeEdit", "Source Mode", () => setMode("edit"), { enabled: undefined, category: "View", checked: () => ws.mode === "edit" }),
    C("modeSplit", "Split Mode", () => setMode("split"), { enabled: undefined, category: "View", checked: () => ws.mode === "split" }),
    C("modeRead", "Reading Mode", () => setMode("read"), { key: "Mod+Shift+E", enabled: undefined, category: "View", checked: () => ws.mode === "read" }),
    C("graph", "Graph View", () => setMode(ws.mode === "graph" ? store("notes:textMode", "split") : "graph"), { key: "Mod+G", enabled: undefined, category: "View", checked: () => ws.mode === "graph" }),
    C("localGraph", "Local Graph (current note)", () => { save("notes:localGraph", !store("notes:localGraph", false)); if (ws.mode === "graph") drawGraph(); }, { enabled: undefined, category: "View", checked: () => store("notes:localGraph", false) }),
    ...AI_ACTIONS.map((a) => C("ai." + a.id, "AI: " + a.label, () => runAI(a.id), { icon: "sparkles", category: "AI" })),
    C("ai.ask", "AI: Ask the Vault…", async () => { const q = await prompt("Ask the Vault", "", "The answer comes from the notes that match the question best."); if (q) runAI("ask", q); }, { icon: "sparkles", enabled: undefined, category: "AI" }),
  ]);
}

async function quickSwitch() {
  const input = el("input.field", { placeholder: "Note name…", style: { width: "100%" } });
  const list = el("div.list", { style: { maxHeight: "320px", overflow: "auto", marginTop: "8px" } });
  let pick = 0, items = [];
  const fill = () => {
    const q = input.value.toLowerCase();
    items = ws.notes.filter((n) => !q || n.path.toLowerCase().includes(q) || n.title.toLowerCase().includes(q)).slice(0, 50);
    pick = Math.min(pick, Math.max(0, items.length - 1));
    clear(list);
    items.forEach((n, i) => list.append(el("div.note-row" + (i === pick ? ".active" : ""), { on: { click: () => done(n.path) } }, icon("doc"), el("span", n.title), el("span.muted", { style: { marginLeft: "auto" } }, n.path))));
    if (!items.length && q) list.append(el("div.note-row", { on: { click: () => done(null) } }, icon("plus"), el("span", "Create “" + input.value + "”")));
  };
  let close;
  const done = (path) => {
    close && close();
    if (path) openNote(path);
    else if (input.value.trim()) newNote("", input.value.trim());
  };
  input.addEventListener("input", () => { pick = 0; fill(); });
  input.addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown") { pick = Math.min(items.length - 1, pick + 1); fill(); e.preventDefault(); }
    if (e.key === "ArrowUp") { pick = Math.max(0, pick - 1); fill(); e.preventDefault(); }
    if (e.key === "Enter") { e.preventDefault(); done(items[pick] ? items[pick].path : null); }
    e.stopPropagation();
  });
  fill();
  await sheet({ title: "Quick Switcher", body: el("div", { style: { width: "460px" } }, input, list), buttons: [{ label: "Cancel", value: null }], onOpen: (_, finish) => { close = () => finish(null); input.focus(); } });
}

function menus() {
  const I = (id) => item("notes." + id);
  return withExtensions("notes", [
    { label: "File", items: () => [I("new"), I("daily"), "-", I("save"), I("rename"), I("delete"), I("close"), "-", I("openVault"), I("cascadeVault")] },
    { label: "Edit", items: () => [I("bold"), I("italic"), I("highlight"), I("code"), "-", I("link"), I("task")] },
    { label: "Go", items: () => [I("switch"), I("search")] },
    { label: "AI", items: () => [...AI_ACTIONS.map((a) => I("ai." + a.id)), "-", I("ai.ask")] },
    { label: "View", items: () => [I("modeEdit"), I("modeSplit"), I("modeRead"), "-", I("graph"), I("localGraph"), "-", item("app.theme")] },
  ]);
}

export default Object.assign(ws, {
  menus,
  fileFilters: () => [{ name: "Markdown", ext: ["md", "markdown"] }],
  docTitle: () => (ws.doc ? titleOf(ws.doc) + (ws.doc.dirty ? " — Edited" : "") : ""),
  dirty: () => ws.tabs.some((d) => d.dirty),
  activate() { status(); if (ws.mode === "graph") drawGraph(); },
  deactivate() { closeCompletion(); for (const d of ws.tabs) if (d.dirty) saveDoc(d); },
  // Opening a .md file from disk opens its folder as the vault.
  async open(path) {
    const sep = path.lastIndexOf("/") >= 0 ? "/" : "\\";
    const folder = path.slice(0, path.lastIndexOf(sep));
    await openVault(folder);
    await openNote(path.slice(folder.length + 1).replace(/\\/g, "/"));
  },
  api: {
    get doc() { return ws.doc; },
    // Creates a note (Markdown text) and opens it; resolves to its path.
    create: (name, text, folder = "") => newNote(folder, name, text),
    read: (path) => call("notes_read", { path }),
    search: (query) => call("notes_search", { query }),
  },
  async mount(root, context) {
    ctxRef = context;
    commands();
    treeBox = el("div.list.note-tree");
    searchInput = el("input.field", { type: "search", placeholder: "Search  (tag:x  path:x  \"phrase\")", on: { keydown: (e) => { e.stopPropagation(); if (e.key === "Enter") search(); } } });
    searchBox = el("div.list");
    tagsBox = el("div.list");
    vaultLabel = el("div.vault-name");
    const fileTools = [iconButton("plus", "New note (" + keyLabel("Mod+N") + ")", () => newNote()), iconButton("doc", "Today's daily note", dailyNote), iconButton("folder", "Open a folder as vault", () => run("notes.openVault"))];
    const left = dock([
      { id: "files", title: "Files", node: el("div", vaultLabel, treeBox), tools: fileTools },
      { id: "search", title: "Search", node: el("div", el("div.row", searchInput), searchBox) },
      { id: "tags", title: "Tags", node: tagsBox, onShow: refreshTags },
    ], "notes:left");

    tabsBar = el("div.doctabs");
    editor = el("textarea.note-editor", { spellcheck: true, placeholder: "Write in Markdown. [[ links a note, # adds a tag." });
    editor.addEventListener("input", () => { edited(); completeLinks(); });
    editor.addEventListener("keydown", (e) => {
      if (completion) {
        if (e.key === "ArrowDown") { completion.index = (completion.index + 1) % completion.items.length; completeLinks(); e.preventDefault(); return; }
        if (e.key === "ArrowUp") { completion.index = (completion.index - 1 + completion.items.length) % completion.items.length; completeLinks(); e.preventDefault(); return; }
        if (e.key === "Enter" || e.key === "Tab") { acceptCompletion(); e.preventDefault(); return; }
        if (e.key === "Escape") { closeCompletion(); e.preventDefault(); return; }
      }
      // Lists continue on Enter; an empty item ends the list.
      if (e.key === "Enter" && !e.shiftKey && !e.metaKey && !e.ctrlKey) {
        const a = editor.selectionStart, start = editor.value.lastIndexOf("\n", a - 1) + 1, line = editor.value.slice(start, a);
        const m = line.match(/^(\s*)([-*+]|\d+[.)])(\s+)(\[[ xX]\]\s+)?/);
        if (m) {
          e.preventDefault();
          if (line.trim() === m[0].trim()) { editor.setSelectionRange(start, a); insert(""); return; }
          const bullet = /\d/.test(m[2]) ? parseInt(m[2]) + 1 + m[2].slice(-1) : m[2];
          insert("\n" + m[1] + bullet + m[3] + (m[4] ? "[ ] " : ""));
        }
      }
      if (e.key === "Tab" && !completion) {
        e.preventDefault();
        insert("  ");
      }
    });
    editor.addEventListener("blur", () => setTimeout(closeCompletion, 150));
    editor.addEventListener("scroll", () => {
      if (ws.mode !== "split") return;
      const f = editor.scrollTop / Math.max(1, editor.scrollHeight - editor.clientHeight);
      preview.scrollTop = f * (preview.scrollHeight - preview.clientHeight);
    });
    editor.addEventListener("drop", (e) => {
      const t = e.dataTransfer.getData("text/plain");
      if (t && t.startsWith("[[")) { e.preventDefault(); insert(t); }
    });
    preview = el("div.note-preview.markdown", { tabindex: 0 });
    preview.addEventListener("click", (e) => {
      const link = e.target.closest("a.wikilink");
      if (link) { e.preventDefault(); followLink(link.dataset.link); return; }
      const tag = e.target.closest("a.tag");
      if (tag) { e.preventDefault(); search("tag:" + tag.dataset.tag); return; }
      const box = e.target.closest("input[type=checkbox][data-line]");
      if (box) toggleTask(+box.dataset.line);
    });
    graphCanvas = el("canvas.note-graph");
    bindGraph();
    modeSeg = segmented([{ value: "edit", label: "Source", icon: "code" }, { value: "split", label: "Split", icon: "layout" }, { value: "read", label: "Read", icon: "eye" }, { value: "graph", label: "Graph", icon: "grid" }], ws.mode, setMode);
    const toolbar = el("div.toolbar", modeSeg, el("span.sep"),
      iconButton("link", "Link to note (" + keyLabel("Mod+L") + ")", () => run("notes.link")),
      iconButton("check", "Toggle task (" + keyLabel("Mod+Enter") + ")", () => run("notes.task")),
      el("span", { style: { flex: 1 } }),
      el("button.btn.small", { type: "button", on: { click: () => runAI("summary") } }, icon("sparkles"), "Summarize"));
    center = el("div.notes-center", { dataset: { mode: ws.mode } }, tabsBar, toolbar, el("div.notes-body", editor, preview, graphCanvas));

    backBox = el("div.list");
    outlineBox = el("div.list");
    aiOut = el("div.ai-output.markdown", { tabindex: 0 }, el("div.empty", "Summaries, key points, action items and answers from your notes appear here."));
    aiInfo = el("div.ai-info");
    const askInput = el("input.field", { placeholder: "Ask your notes…", on: { keydown: (e) => { e.stopPropagation(); if (e.key === "Enter" && e.target.value.trim()) runAI("ask", e.target.value.trim()); } } });
    const aiPage = el("div.notes-ai",
      el("div.ai-chips", AI_ACTIONS.map((a) => el("button.chip", { type: "button", on: { click: () => runAI(a.id) } }, a.label))),
      el("div.row", askInput),
      aiOut, aiInfo,
      el("div.row.wrap",
        el("button.btn.small", { type: "button", on: { click: () => useAnswer("insert") } }, icon("plus"), "Insert"),
        el("button.btn.small", { type: "button", on: { click: () => useAnswer("replace") } }, icon("swap"), "Replace selection"),
        el("button.btn.small", { type: "button", on: { click: () => useAnswer("note") } }, icon("doc"), "New note"),
        el("button.btn.small", { type: "button", on: { click: () => useAnswer("copy") } }, icon("copy"), "Copy"),
        el("button.btn.small", { type: "button", on: { click: () => aiJob && ai.cancel(aiJob) } }, "Stop")));
    const right = dock([
      ...(window.CASCADE_AI === false ? [] : [{ id: "ai", title: "AI", node: aiPage }]),
      { id: "backlinks", title: "Backlinks", node: backBox, onShow: refreshBacklinks },
      { id: "outline", title: "Outline", node: outlineBox },
    ], "notes:right");
    root.append(split("h", [{ node: left, size: 250, min: 170 }, { node: center, size: "1fr" }, { node: right, size: 300, min: 220 }], "notes:main"));
    await openVault(ws.vault).catch(async (e) => {
      errorToast(e);
      await openVault(null).catch(errorToast);
    });
  },
});

