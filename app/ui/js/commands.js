// Command registry, keyboard shortcuts (rebindable), command palette and
// quick open.

import { icon } from "./icons.js";
import { el, clear, keyLabel, eventCombo, isTyping, sheet, store, save, closeMenus, fadeAway } from "./ui.js";
import { recentFiles } from "./files.js";

const commands = new Map();
let overrides = store("keys", {});
let activeScope = "global";
let usage = store("usage", {});

// register({id, label, key, scope, category, icon, run, enabled, checked, palette})
// scope: "global" or a workspace id. `key` uses Mod/Shift/Alt/Ctrl names.
export function register(cmd) {
  if (window.CASCADE_AI === false && isAI(cmd)) return cmd.id;
  commands.set(cmd.id, { scope: "global", category: "", palette: true, ...cmd });
  return cmd.id;
}

// Whether a command needs a model: the no-AI build of Cascade Studio leaves these out.
export function isAI(cmd) {
  return cmd.category === "AI" || /(^|\.)ai(\.|$)/.test(cmd.id);
}

export function registerAll(list) {
  list.forEach(register);
}

export function get(id) {
  return commands.get(id);
}

export function keyOf(id) {
  const c = commands.get(id);
  if (!c) return "";
  return id in overrides ? overrides[id] : c.key || "";
}

export function setScope(scope) {
  activeScope = scope;
}

export function run(id, ...args) {
  const c = commands.get(id);
  if (!c) return console.warn("unknown command", id);
  if (c.enabled && !c.enabled()) return;
  usage[id] = Date.now();
  save("usage", usage);
  return c.run(...args);
}

// Menu item for a command: {cmd: "photo.undo"} -> menu entry.
export function item(id, extra = {}) {
  const c = commands.get(id);
  if (!c) return null;
  return {
    label: extra.label || c.label,
    icon: extra.icon || c.icon,
    key: keyOf(id),
    disabled: c.enabled ? () => !c.enabled() : false,
    checked: c.checked,
    action: () => run(id),
  };
}

addEventListener("keydown", (e) => {
  if (e.defaultPrevented || document.querySelector(".sheet, .palette")) return;
  const combo = eventCombo(e);
  const typing = isTyping(e);
  if (typing && !/Mod\+/.test(combo) && combo !== "Escape") return;
  // text editing keys inside fields
  if (typing && /^Mod\+[ACVXZY]$/.test(combo)) return;
  const match = (scope) => [...commands.values()].find((c) => c.scope === scope && keyOf(c.id) && keyOf(c.id).split(/\s*,\s*/).includes(combo));
  const c = match(activeScope) || match("global");
  if (!c) return;
  if (c.enabled && !c.enabled()) return;
  e.preventDefault();
  closeMenus(0);
  run(c.id);
});

// --- palette ---------------------------------------------------------------------
function fuzzy(q, text) {
  if (!q) return { score: 1, marks: [] };
  const t = text.toLowerCase();
  let ti = 0, score = 0, last = -2;
  const marks = [];
  for (const ch of q.toLowerCase()) {
    const i = t.indexOf(ch, ti);
    if (i < 0) return null;
    score += i === last + 1 ? 3 : i === 0 || /[\s.\-/]/.test(t[i - 1]) ? 2 : 1;
    marks.push(i);
    last = i;
    ti = i + 1;
  }
  return { score: score - t.length * 0.01, marks };
}

function highlight(text, marks) {
  const out = [];
  let prev = 0;
  for (const m of marks) {
    if (m > prev) out.push(text.slice(prev, m));
    out.push(el("mark", text[m]));
    prev = m + 1;
  }
  out.push(text.slice(prev));
  return out;
}

// Generic palette: source(query) -> [{label, where, key, icon, run}]
export function palette(placeholder, source) {
  if (document.querySelector(".palette")) return;
  const input = el("input", { placeholder, spellcheck: false });
  const results = el("div.results");
  const scrim = el("div.scrim", { style: { background: "transparent" } });
  const box = el("div.palette", el("div.box", input, results));
  let rows = [], hot = 0;
  const close = () => { fadeAway(box, 120); scrim.remove(); };
  const render = () => {
    const q = input.value.trim();
    rows = source(q).slice(0, 80);
    hot = 0;
    clear(results);
    rows.forEach((r, i) => {
      const node = el("div.res", r.icon ? icon(r.icon) : el("span", { style: { width: "16px" } }), el("span.t", highlight(r.label, r.marks || [])), r.where ? el("span.where", r.where) : null, r.key ? el("kbd", keyLabel(r.key)) : null);
      node.addEventListener("mousemove", () => setHot(i));
      node.addEventListener("click", () => pick(i));
      results.append(node);
    });
    if (!rows.length) results.append(el("div.empty", "No matching commands"));
    setHot(0);
  };
  const setHot = (i) => {
    const nodes = results.querySelectorAll(".res");
    nodes[hot] && nodes[hot].classList.remove("hot");
    hot = i;
    nodes[hot] && (nodes[hot].classList.add("hot"), nodes[hot].scrollIntoView({ block: "nearest" }));
  };
  const pick = (i) => {
    const r = rows[i];
    close();
    if (r) setTimeout(() => r.run(), 0);
  };
  input.addEventListener("input", render);
  input.addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown") setHot(Math.min(rows.length - 1, hot + 1));
    else if (e.key === "ArrowUp") setHot(Math.max(0, hot - 1));
    else if (e.key === "Enter") pick(hot);
    else if (e.key === "Escape") close();
    else return;
    e.preventDefault();
    e.stopPropagation();
  });
  scrim.addEventListener("mousedown", close);
  document.body.append(scrim, box);
  render();
  input.focus();
}

export function commandPalette(scopeTitles = {}) {
  palette("Search commands…", (q) => {
    const out = [];
    for (const c of commands.values()) {
      if (!c.palette || (c.scope !== "global" && c.scope !== activeScope)) continue;
      if (c.enabled && !c.enabled()) continue;
      const label = (c.category ? c.category + ": " : "") + c.label;
      const m = fuzzy(q, label);
      if (!m) continue;
      out.push({ label, marks: m.marks, score: m.score + (usage[c.id] ? (q ? 0.5 : 10 + usage[c.id] / 1e13) : 0), where: c.scope !== "global" ? scopeTitles[c.scope] : "", key: keyOf(c.id), icon: c.icon, run: () => run(c.id) });
    }
    return out.sort((a, b) => b.score - a.score);
  });
}

export function quickOpen(openPath) {
  palette("Open recent file…", (q) => {
    const out = [];
    for (const r of recentFiles()) {
      const name = r.path.split(/[\\/]/).pop();
      const m = fuzzy(q, name);
      if (!m) continue;
      out.push({ label: name, marks: m.marks, score: m.score, where: r.path.slice(0, -name.length - 1), icon: { image: "image", video: "film", audio: "music", model: "cube" }[r.kind] || "doc", run: () => openPath(r.path, r.kind) });
    }
    return out.sort((a, b) => b.score - a.score);
  });
}

// --- shortcut editor ------------------------------------------------------------------
export async function shortcutEditor(scopeTitles = {}) {
  const filter = el("input.field", { placeholder: "Filter", style: { width: "100%", marginBottom: "8px" } });
  const list = el("div.list", { style: { maxHeight: "52vh", overflow: "auto", border: "1px solid var(--border)", borderRadius: "6px" } });
  const render = () => {
    clear(list);
    const q = filter.value.toLowerCase();
    const sorted = [...commands.values()].filter((c) => c.palette !== false).sort((a, b) => (a.scope + a.category + a.label).localeCompare(b.scope + b.category + b.label));
    for (const c of sorted) {
      const label = (c.category ? c.category + ": " : "") + c.label;
      if (q && !label.toLowerCase().includes(q) && !(scopeTitles[c.scope] || "").toLowerCase().includes(q)) continue;
      const keyBtn = el("button.btn.small", { type: "button", style: { minWidth: "90px", fontFamily: "var(--mono)" } }, keyLabel(keyOf(c.id)) || "—");
      keyBtn.addEventListener("click", () => {
        keyBtn.textContent = "Press keys…";
        const grab = (e) => {
          e.preventDefault();
          e.stopPropagation();
          if (["Shift", "Control", "Alt", "Meta"].includes(e.key)) return;
          removeEventListener("keydown", grab, true);
          overrides[c.id] = e.key === "Backspace" || e.key === "Delete" ? "" : eventCombo(e);
          save("keys", overrides);
          render();
        };
        addEventListener("keydown", grab, true);
      });
      const reset = c.id in overrides ? el("button.iconbtn", { type: "button", dataset: { tip: "Reset to default" }, on: { click: () => { delete overrides[c.id]; save("keys", overrides); render(); } } }, icon("undo")) : null;
      list.append(el("div.item", el("span.name", label), el("span.muted", scopeTitles[c.scope] || "Everywhere"), reset, keyBtn));
    }
  };
  filter.addEventListener("input", render);
  render();
  await sheet({ title: "Keyboard Shortcuts", body: [el("div.note", "Click a shortcut and press the new keys. Backspace clears it."), filter, list], buttons: [{ label: "Reset All", value: "reset", left: true }, { label: "Done", value: true, primary: true }] }).then((v) => {
    if (v === "reset") { overrides = {}; save("keys", overrides); }
  });
}
