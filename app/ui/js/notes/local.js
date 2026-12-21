// The notes vault in a plain browser (UI development, the web build): the same commands as the
// desktop app, kept in localStorage. The desktop app uses the Rust vault (cascade_cli::notes) instead.

const KEY = "cascade:notes:vault";

function load() {
  try {
    return JSON.parse(localStorage.getItem(KEY)) || {};
  } catch {
    return {};
  }
}
function persist(v) {
  localStorage.setItem(KEY, JSON.stringify(v));
}
const stem = (p) => p.split("/").pop().replace(/\.md$/i, "");

export function parse(text) {
  const links = new Set(), tags = new Set();
  let title = null, code = false;
  const fm = text.startsWith("---") ? text.indexOf("\n---", 3) : -1;
  if (fm > 0) {
    const m = text.slice(3, fm).match(/tags?:\s*\[?([^\]\n]*)/);
    if (m) m[1].split(/[,\s]+/).map((t) => t.replace(/^#|["']/g, "")).filter(Boolean).forEach((t) => tags.add(t));
  }
  for (const line of (fm > 0 ? text.slice(fm + 4) : text).split("\n")) {
    if (/^\s*(```|~~~)/.test(line)) { code = !code; continue; }
    if (code) continue;
    const h = line.match(/^#\s+(.*)/);
    if (h && !title) title = h[1].trim();
    const clean = line.replace(/`[^`]*`/g, "");
    for (const m of clean.matchAll(/\[\[([^\]]+)\]\]/g)) {
      const t = m[1].split("|")[0].split("#")[0].trim().replace(/\.md$/, "");
      if (t) links.add(t);
    }
    for (const m of clean.matchAll(/(^|\s)#([\p{L}\p{N}_\-/]+)/gu)) if (!/^\d+$/.test(m[2])) tags.add(m[2]);
  }
  return { title, links: [...links].sort(), tags: [...tags].sort() };
}

function resolver(v) {
  const map = new Map();
  for (const p of Object.keys(v).sort((a, b) => a.length - b.length)) {
    if (!map.has(stem(p).toLowerCase())) map.set(stem(p).toLowerCase(), p);
    map.set(p.replace(/\.md$/, "").toLowerCase(), p);
  }
  return map;
}

function meta(v) {
  return Object.entries(v).map(([path, n]) => {
    const p = parse(n.text);
    return { path, title: p.title || stem(path), modified: n.modified, bytes: n.text.length, tags: p.tags, links: p.links };
  }).sort((a, b) => a.path.localeCompare(b.path));
}

export async function notesLocal(cmd, a = {}) {
  const v = load();
  const need = (p) => { if (!(p in v)) throw new Error(p + " does not exist"); };
  switch (cmd) {
    case "notes_open": {
      if (!Object.keys(v).length) {
        v["Welcome.md"] = { text: "# Welcome\n\nNotes link with [[wikilinks]] and #tags. Try the [[Graph view]] and the AI panel on the right.\n\n- [ ] Write a first note\n- [ ] Link two notes\n", modified: new Date().toISOString() };
        persist(v);
      }
      return { root: "Browser storage", default: true, encrypted: false, notes: meta(v) };
    }
    case "notes_list": return meta(v);
    case "notes_read": need(a.path); return v[a.path].text;
    case "notes_write": v[a.path] = { text: a.text, modified: new Date().toISOString() }; persist(v); return null;
    case "notes_create": {
      const base = (a.name || "Untitled").replace(/\.md$/, "");
      for (let n = 0; ; n++) {
        const file = (a.folder ? a.folder.replace(/\/$/, "") + "/" : "") + base + (n ? " " + n : "") + ".md";
        if (!(file in v)) { v[file] = { text: a.text || "", modified: new Date().toISOString() }; persist(v); return file; }
      }
    }
    case "notes_delete": need(a.path); delete v[a.path]; persist(v); return null;
    case "notes_mkdir": return null;
    case "notes_rename": {
      need(a.from);
      if (a.to in v) throw new Error(a.to + " already exists");
      v[a.to] = v[a.from];
      delete v[a.from];
      const oldName = stem(a.from), newName = stem(a.to);
      let changed = 0;
      if (oldName !== newName) {
        const re = new RegExp("\\[\\[" + oldName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "(\\.md)?(?=[|#\\]^])", "gi");
        for (const n of Object.values(v)) {
          const t = n.text.replace(re, "[[" + newName);
          if (t !== n.text) { n.text = t; changed++; }
        }
      }
      persist(v);
      return changed;
    }
    case "notes_resolve": return resolver(v).get(a.target.split("|")[0].split("#")[0].trim().replace(/\.md$/, "").toLowerCase()) || null;
    case "notes_backlinks": {
      const r = resolver(v), name = stem(a.path).toLowerCase(), linked = [], unlinked = [];
      for (const [path, n] of Object.entries(v)) {
        if (path === a.path) continue;
        n.text.split("\n").forEach((line, i) => {
          const links = parse(line).links;
          const m = { path, title: parse(n.text).title || stem(path), line: i + 1, context: line.trim().slice(0, 240) };
          if (links.some((l) => r.get(l.toLowerCase()) === a.path)) linked.push(m);
          else if (name.length > 2 && new RegExp("(^|[^\\p{L}\\p{N}])" + name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "($|[^\\p{L}\\p{N}])", "iu").test(line)) unlinked.push(m);
        });
      }
      return { linked, unlinked };
    }
    case "notes_graph": {
      const r = resolver(v), notes = meta(v), nodes = new Map(notes.map((n) => [n.path, { id: n.path, title: n.title, tags: n.tags, degree: 0, missing: false }])), edges = new Set();
      for (const n of notes) for (const l of n.links) {
        let to = r.get(l.toLowerCase());
        if (!to) { to = l + ".md"; if (!nodes.has(to)) nodes.set(to, { id: to, title: l, tags: [], degree: 0, missing: true }); }
        if (to !== n.path) edges.add(n.path + "\u0000" + to);
      }
      const list = [...edges].map((e) => e.split("\u0000"));
      for (const [a2, b] of list) { nodes.get(a2) && nodes.get(a2).degree++; nodes.get(b) && nodes.get(b).degree++; }
      return { nodes: [...nodes.values()], edges: list };
    }
    case "notes_search": {
      const q = a.query.toLowerCase();
      const tagTerms = [...q.matchAll(/tag:#?(\S+)/g)].map((m) => m[1]);
      const words = q.replace(/tag:\S+/g, "").split(/\W+/).filter((w) => w.length > 1);
      const hits = [];
      for (const n of meta(v)) {
        if (!tagTerms.every((t) => n.tags.some((x) => x.toLowerCase() === t))) continue;
        const text = v[n.path].text, lower = text.toLowerCase();
        let score = 0;
        for (const w of words) score += (lower.split(w).length - 1) + (n.title.toLowerCase().includes(w) ? 3 : 0);
        if (words.length && !score) continue;
        const at = Math.max(0, Math.min(...words.map((w) => lower.indexOf(w)).filter((x) => x >= 0).concat([0])));
        hits.push({ path: n.path, title: n.title, score, snippet: text.slice(Math.max(0, at - 60), at + 120).replace(/\n/g, " ") });
      }
      return hits.sort((x, y) => y.score - x.score).slice(0, a.limit || 50);
    }
    case "notes_tags": {
      const c = new Map();
      for (const n of meta(v)) for (const t of n.tags) c.set(t, (c.get(t) || 0) + 1);
      return [...c.entries()].sort((x, y) => y[1] - x[1] || x[0].localeCompare(y[0]));
    }
    case "notes_daily": {
      const d = a.date || new Date().toISOString().slice(0, 10);
      const p = "Daily/" + d + ".md";
      if (!(p in v)) { v[p] = { text: "# " + new Date(d).toDateString() + "\n\n## Tasks\n- [ ] \n\n## Notes\n", modified: new Date().toISOString() }; persist(v); }
      return p;
    }
    case "notes_context": {
      const hits = await notesLocal("notes_search", { query: a.question, limit: 8 });
      let out = "";
      for (const h of hits) { if (out.length > (a.budget || 12000)) break; out += `### ${h.title} (${h.path})\n${v[h.path].text.slice(0, 4000)}\n\n`; }
      return out;
    }
    default:
      throw new Error("Unknown notes command " + cmd);
  }
}
