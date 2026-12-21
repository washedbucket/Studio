// A small, safe Markdown renderer for notes: CommonMark basics plus the wiki extras (wikilinks,
// embeds, tags, callouts, highlights, task lists, tables). Everything is escaped first; only the
// constructs below produce markup, and links only allow http(s), mailto and in-app targets.

const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

function safeUrl(url) {
  const u = url.trim();
  if (/^(https?:|mailto:|#)/i.test(u)) return u;
  if (/^data:image\/(png|jpe?g|gif|webp);/i.test(u)) return u;
  return null;
}

// Inline markup on one line of already escaped text.
function inline(raw) {
  const codes = [];
  let s = raw.replace(/`([^`]+)`/g, (_, c) => {
    codes.push(c);
    return "\u0000" + (codes.length - 1) + "\u0000";
  });
  s = esc(s);
  // Embeds and wikilinks: ![[Note]], [[Note#Heading|alias]].
  s = s.replace(/!\[\[([^\]]+)\]\]/g, (_, inner) => {
    const [target, alias] = inner.split("|");
    return `<a class="wikilink embed" data-link="${target.trim()}">⧉ ${(alias || target).trim()}</a>`;
  });
  s = s.replace(/\[\[([^\]]+)\]\]/g, (_, inner) => {
    const [target, alias] = inner.split("|");
    return `<a class="wikilink" data-link="${target.trim()}">${(alias || target.split("#")[0] || target).trim()}</a>`;
  });
  s = s.replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, (m, alt, url) => {
    const u = safeUrl(url.replace(/&amp;/g, "&"));
    return u ? `<img loading="lazy" decoding="async" alt="${alt}" src="${esc(u)}">` : m;
  });
  s = s.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (m, label, url) => {
    const u = safeUrl(url.replace(/&amp;/g, "&"));
    return u ? `<a href="${esc(u)}" target="_blank" rel="noopener noreferrer">${label}</a>` : m;
  });
  s = s.replace(/(^|[\s(])(https?:\/\/[^\s<]+)/g, (_, pre, url) => `${pre}<a href="${url}" target="_blank" rel="noopener noreferrer">${url}</a>`);
  s = s.replace(/\*\*(.+?)\*\*|__(.+?)__/g, (_, a, b) => `<strong>${a || b}</strong>`);
  s = s.replace(/(^|[^*])\*([^*\s][^*]*?)\*/g, "$1<em>$2</em>");
  s = s.replace(/(^|[\s(])_([^_\s][^_]*?)_(?=[\s).,;:!?]|$)/g, "$1<em>$2</em>");
  s = s.replace(/~~(.+?)~~/g, "<del>$1</del>");
  s = s.replace(/==(.+?)==/g, "<mark>$1</mark>");
  s = s.replace(/(^|\s)#([\p{L}\p{N}_\-/]*[\p{L}_\-/][\p{L}\p{N}_\-/]*)/gu, (_, pre, tag) => `${pre}<a class="tag" data-tag="${tag}">#${tag}</a>`);
  return s.replace(/\u0000(\d+)\u0000/g, (_, i) => `<code>${esc(codes[+i])}</code>`);
}

// Renders Markdown to HTML. Task checkboxes carry `data-line` (the source line) so the view can
// toggle them in the source.
export function render(md) {
  const lines = md.replace(/\r\n?/g, "\n").split("\n");
  const out = [];
  let i = 0;
  // Front matter is shown as a property table.
  if (lines[0] === "---") {
    const end = lines.indexOf("---", 1);
    if (end > 0) {
      const rows = lines.slice(1, end).filter((l) => l.includes(":")).map((l) => {
        const k = l.slice(0, l.indexOf(":"));
        return `<tr><th>${esc(k.trim())}</th><td>${inline(l.slice(l.indexOf(":") + 1).trim())}</td></tr>`;
      });
      if (rows.length) out.push(`<table class="props">${rows.join("")}</table>`);
      i = end + 1;
    }
  }
  const listStack = [];
  const closeLists = (depth = 0) => {
    while (listStack.length > depth) out.push(`</${listStack.pop().tag}>`);
  };
  let para = [];
  const flush = () => {
    if (para.length) out.push(`<p>${para.map(inline).join("<br>")}</p>`);
    para = [];
  };
  while (i < lines.length) {
    const line = lines[i];
    const fence = line.match(/^\s*(```|~~~)\s*([\w+-]*)/);
    if (fence) {
      flush();
      closeLists();
      const body = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith(fence[1])) body.push(lines[i++]);
      i++;
      out.push(`<pre><code${fence[2] ? ` class="lang-${esc(fence[2])}"` : ""}>${esc(body.join("\n"))}</code></pre>`);
      continue;
    }
    if (!line.trim()) {
      flush();
      closeLists();
      i++;
      continue;
    }
    const h = line.match(/^(#{1,6})\s+(.*)$/);
    if (h) {
      flush();
      closeLists();
      const text = h[2].replace(/\s+#+\s*$/, "");
      const id = text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "-");
      out.push(`<h${h[1].length} id="h-${esc(id)}" data-line="${i}">${inline(text)}</h${h[1].length}>`);
      i++;
      continue;
    }
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
      flush();
      closeLists();
      out.push("<hr>");
      i++;
      continue;
    }
    if (line.startsWith(">")) {
      flush();
      closeLists();
      const quote = [];
      while (i < lines.length && lines[i].startsWith(">")) quote.push(lines[i++].replace(/^>\s?/, ""));
      const callout = quote[0] && quote[0].match(/^\[!(\w+)\]([+-]?)\s*(.*)$/);
      if (callout) {
        const kind = callout[1].toLowerCase();
        out.push(`<div class="callout callout-${esc(kind)}"><div class="callout-title">${inline(callout[3] || kind[0].toUpperCase() + kind.slice(1))}</div>${render(quote.slice(1).join("\n"))}</div>`);
      } else out.push(`<blockquote>${render(quote.join("\n"))}</blockquote>`);
      continue;
    }
    // Tables: a header row, a separator row of dashes and pipes.
    if (line.includes("|") && i + 1 < lines.length && /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(lines[i + 1])) {
      flush();
      closeLists();
      const cells = (l) => l.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim());
      const head = cells(line);
      const aligns = cells(lines[i + 1]).map((c) => (c.startsWith(":") && c.endsWith(":") ? "center" : c.endsWith(":") ? "right" : ""));
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].includes("|") && lines[i].trim()) rows.push(cells(lines[i++]));
      const td = (tag, c, k) => `<${tag}${aligns[k] ? ` style="text-align:${aligns[k]}"` : ""}>${inline(c)}</${tag}>`;
      out.push(`<table><thead><tr>${head.map((c, k) => td("th", c, k)).join("")}</tr></thead><tbody>${rows.map((r) => `<tr>${r.map((c, k) => td("td", c, k)).join("")}</tr>`).join("")}</tbody></table>`);
      continue;
    }
    const item = line.match(/^(\s*)([-*+]|\d+[.)])\s+(.*)$/);
    if (item) {
      flush();
      const depth = Math.floor(item[1].replace(/\t/g, "    ").length / 2) + 1;
      const tag = /\d/.test(item[2]) ? "ol" : "ul";
      while (listStack.length > depth) out.push(`</${listStack.pop().tag}>`);
      while (listStack.length < depth) {
        listStack.push({ tag });
        out.push(`<${tag}>`);
      }
      const task = item[3].match(/^\[([ xX])\]\s*(.*)$/);
      if (task) out.push(`<li class="task${task[1] !== " " ? " done" : ""}"><input type="checkbox" data-line="${i}"${task[1] !== " " ? " checked" : ""}> ${inline(task[2])}</li>`);
      else out.push(`<li>${inline(item[3])}</li>`);
      i++;
      continue;
    }
    closeLists();
    para.push(line);
    i++;
  }
  flush();
  closeLists();
  return out.join("\n");
}

// Headings with their source lines, for the outline.
export function outline(md) {
  const out = [];
  let code = false;
  md.split("\n").forEach((line, n) => {
    if (/^\s*(```|~~~)/.test(line)) code = !code;
    const m = !code && line.match(/^(#{1,6})\s+(.*)$/);
    if (m) out.push({ level: m[1].length, text: m[2].trim(), line: n });
  });
  return out;
}

// Plain text of a note (for counting words and for prompts).
export function plain(md) {
  return md.replace(/```[\s\S]*?```/g, "").replace(/\[\[([^\]|]+)\|?([^\]]*)\]\]/g, (_, a, b) => b || a).replace(/[#*_>`~=]/g, "");
}
