// UI toolkit: DOM helper, macOS-style menus and context menus, popovers,
// sheets, toasts, tooltips and Godot-style editor controls.

import { icon } from "./icons.js";

export const isMac = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
if (isMac) document.documentElement.classList.add("mac");

// Remove a node after its closing animation (or at once when motion is off).
export function fadeAway(node, ms = 220) {
  if (!node || !node.isConnected) return;
  node.classList.add("closing");
  const done = () => node.remove();
  node.addEventListener("animationend", done, { once: true });
  setTimeout(done, ms + 60);
}

// el("div.cls#id", {attrs, on: {click}}, ...children)
export function el(spec, attrs, ...kids) {
  const m = spec.match(/^([a-z0-9-]+)?((?:[.#][\w-]+)*)$/i);
  const node = document.createElement((m && m[1]) || "div");
  if (m && m[2]) for (const part of m[2].match(/[.#][\w-]+/g)) {
    if (part[0] === ".") node.classList.add(part.slice(1));
    else node.id = part.slice(1);
  }
  if (attrs && (typeof attrs !== "object" || attrs instanceof Node || Array.isArray(attrs))) {
    kids.unshift(attrs);
    attrs = null;
  }
  if (attrs) for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === "on") for (const [ev, fn] of Object.entries(v)) node.addEventListener(ev, fn);
    else if (k === "style" && typeof v === "object") Object.assign(node.style, v);
    else if (k === "dataset") Object.assign(node.dataset, v);
    else if (k === "value" || (k in node && k !== "list" && typeof v !== "string")) node[k] = v;
    else node.setAttribute(k, v === true ? "" : v);
  }
  for (const k of kids.flat(Infinity)) {
    if (k == null || k === false) continue;
    node.append(k instanceof Node ? k : document.createTextNode(String(k)));
  }
  return node;
}

export function clear(node) {
  while (node.firstChild) node.firstChild.remove();
  return node;
}

export function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

// --- shortcuts ---------------------------------------------------------------
const SYM = { Mod: isMac ? "⌘" : "Ctrl+", Shift: isMac ? "⇧" : "Shift+", Alt: isMac ? "⌥" : "Alt+", Ctrl: isMac ? "⌃" : "Ctrl+" };
const KEYNAME = { ArrowLeft: "←", ArrowRight: "→", ArrowUp: "↑", ArrowDown: "↓", Backspace: isMac ? "⌫" : "Backspace", Delete: isMac ? "⌦" : "Del", Enter: "↩", Escape: "Esc", Space: "Space", Tab: "⇥" };

// "Mod+Shift+S" -> "⇧⌘S" on macOS, "Ctrl+Shift+S" elsewhere.
export function keyLabel(combo) {
  if (!combo) return "";
  const parts = combo.split("+");
  const key = parts.pop();
  const order = isMac ? ["Ctrl", "Alt", "Shift", "Mod"] : ["Mod", "Ctrl", "Alt", "Shift"];
  const mods = order.filter((m) => parts.includes(m)).map((m) => SYM[m]).join("");
  return mods + (KEYNAME[key] || (key.length === 1 ? key.toUpperCase() : key));
}

// Normalised combo string for a KeyboardEvent.
export function eventCombo(e) {
  const mods = [];
  if (isMac ? e.metaKey : e.ctrlKey) mods.push("Mod");
  if (isMac && e.ctrlKey) mods.push("Ctrl");
  if (e.altKey) mods.push("Alt");
  if (e.shiftKey) mods.push("Shift");
  let key = e.key;
  if (key === " ") key = "Space";
  else if (/^Key[A-Z]$/.test(e.code)) key = e.code.slice(3);
  else if (/^Digit\d$/.test(e.code)) key = e.code.slice(5);
  else if (/^Numpad\d$/.test(e.code)) key = e.code;
  else if (key.length === 1) key = key.toUpperCase();
  return [...mods, key].join("+");
}

export function isTyping(e) {
  const t = e.target;
  return t && (t.isContentEditable || (t.tagName === "INPUT" && !["checkbox", "radio", "range", "button"].includes(t.type)) || t.tagName === "TEXTAREA" || t.tagName === "SELECT");
}

// --- menus ---------------------------------------------------------------------
let openMenus = [];

function placeMenu(node, x, y, opts = {}) {
  document.body.append(node);
  const r = node.getBoundingClientRect();
  const vw = innerWidth, vh = innerHeight;
  let left = x, top = y;
  if (left + r.width > vw - 4) left = opts.flipX != null ? opts.flipX - r.width : vw - r.width - 4;
  if (top + r.height > vh - 4) top = Math.max(4, opts.flipY != null ? opts.flipY - r.height : vh - r.height - 4);
  node.style.left = Math.max(4, left) + "px";
  node.style.top = Math.max(4, top) + "px";
}

export function closeMenus(depth = 0, fade = false) {
  while (openMenus.length > depth) {
    const m = openMenus.pop();
    if (fade) fadeAway(m.node, 200);
    else m.node.remove();
    m.onClose && m.onClose();
  }
}

function resolveItems(items) {
  // Submenus whose commands all went away (such as AI ones in the no-AI build) are left out too.
  return (typeof items === "function" ? items() : items).filter((i) => i && i.hidden !== true && !(i.submenu && resolveItems(i.submenu).every((s) => s === "-" || s.header)));
}

// Show a menu. Items: {label, icon, key, action, checked, disabled, submenu}
// or "-" for a separator, or {header: "Title"}.
export function showMenu(items, x, y, opts = {}) {
  const depth = opts.depth || 0;
  closeMenus(depth);
  const list = resolveItems(items);
  const node = el("div.menu", { tabindex: -1, role: "menu" });
  const rows = [];
  let hot = -1;
  let subTimer = null;

  const setHot = (i, openSub) => {
    if (hot >= 0 && rows[hot]) rows[hot].node.classList.remove("hot");
    hot = i;
    if (i >= 0 && rows[i]) {
      rows[i].node.classList.add("hot");
      rows[i].node.scrollIntoView({ block: "nearest" });
      clearTimeout(subTimer);
      if (rows[i].item.submenu && !rows[i].item.disabled) {
        if (openSub) openSubmenu(i);
        else subTimer = setTimeout(() => openSubmenu(i), 160);
      } else subTimer = setTimeout(() => closeMenus(depth + 1), 160);
    }
  };
  const openSubmenu = (i) => {
    const r = rows[i].node.getBoundingClientRect();
    showMenu(rows[i].item.submenu, r.right - 2, r.top - 5, { depth: depth + 1, flipX: r.left + 2, parentFocus: () => node.focus() });
  };
  const activate = (i) => {
    const it = rows[i] && rows[i].item;
    if (!it || it.disabled) return;
    if (it.submenu) return openSubmenu(i);
    // macOS confirms the choice with a quick blink, then fades the menu out.
    const row = rows[i].node;
    for (const m of openMenus) m.node.style.pointerEvents = "none";
    let n = 0;
    const blink = setInterval(() => {
      row.classList.toggle("blink");
      if (++n < 2) return;
      clearInterval(blink);
      row.classList.remove("blink");
      closeMenus(0, true);
      if (opts.onPick) opts.onPick(it);
      if (it.action) it.action();
    }, 55);
  };

  for (const it of list) {
    if (it === "-") {
      if (node.lastChild && !node.lastChild.classList.contains("msep")) node.append(el("div.msep"));
      continue;
    }
    if (it.header) {
      node.append(el("div.mhead", it.header));
      continue;
    }
    const disabled = typeof it.disabled === "function" ? it.disabled() : it.disabled;
    const checked = typeof it.checked === "function" ? it.checked() : it.checked;
    const row = el("div.mi", { role: "menuitem" },
      el("span.check", checked ? "✓" : ""),
      opts.icons !== false && it.icon ? el("span.ic", icon(it.icon)) : null,
      el("span.txt", it.label),
      it.key ? el("span.key", keyLabel(it.key)) : null,
      it.submenu ? el("span.arrow", "▶") : null);
    if (disabled) row.classList.add("disabled");
    const index = rows.length;
    rows.push({ node: row, item: { ...it, disabled } });
    row.addEventListener("mouseenter", () => setHot(index));
    row.addEventListener("mouseup", (e) => {
      if (e.button === 2 && !opts.context) return;
      activate(index);
    });
    node.append(row);
  }
  if (node.lastChild && node.lastChild.classList.contains("msep")) node.lastChild.remove();
  if (!rows.length) node.append(el("div.mi.disabled", el("span.check"), el("span.txt", "No items")));

  let typed = "", typedAt = 0;
  node.addEventListener("keydown", (e) => {
    e.stopPropagation();
    const step = (d) => {
      for (let k = 1; k <= rows.length; k++) {
        const i = (hot + d * k + rows.length * 4) % rows.length;
        if (!rows[i].item.disabled) return setHot(i);
      }
    };
    if (e.key === "ArrowDown") step(1);
    else if (e.key === "ArrowUp") step(-1);
    else if (e.key === "ArrowRight") {
      if (hot >= 0 && rows[hot].item.submenu) openSubmenu(hot), setTimeout(() => openMenus[depth + 1] && openMenus[depth + 1].focusFirst(), 0);
      else if (opts.onRight) opts.onRight();
    } else if (e.key === "ArrowLeft") {
      if (depth > 0) closeMenus(depth), opts.parentFocus && opts.parentFocus();
      else if (opts.onLeft) opts.onLeft();
    } else if (e.key === "Enter" || e.key === " ") activate(hot);
    else if (e.key === "Escape") {
      closeMenus(depth);
      depth > 0 && opts.parentFocus ? opts.parentFocus() : null;
    } else if (e.key.length === 1) {
      const now = Date.now();
      typed = now - typedAt > 700 ? e.key.toLowerCase() : typed + e.key.toLowerCase();
      typedAt = now;
      const i = rows.findIndex((r) => !r.item.disabled && String(r.item.label).toLowerCase().startsWith(typed));
      if (i >= 0) setHot(i);
    } else return;
    e.preventDefault();
  });
  node.addEventListener("contextmenu", (e) => e.preventDefault());
  node.addEventListener("mousedown", (e) => e.preventDefault());

  placeMenu(node, x, y, opts);
  const entry = { node, onClose: opts.onClose, focusFirst: () => { setHot(rows.findIndex((r) => !r.item.disabled)); } };
  openMenus.push(entry);
  node.focus({ preventScroll: true });
  if (opts.selectFirst) entry.focusFirst();
  return entry;
}

// Right-click handler: `contextMenu(node, (e) => items)`.
export function contextMenu(node, build) {
  node.addEventListener("contextmenu", (e) => {
    const items = build(e);
    if (!items) return;
    e.preventDefault();
    e.stopPropagation();
    showMenu(items, e.clientX + 1, e.clientY + 1, { context: true });
  });
}

addEventListener("mousedown", (e) => {
  if (openMenus.length && !openMenus.some((m) => m.node.contains(e.target)) && !e.target.closest(".menubar")) closeMenus(0);
}, true);
addEventListener("blur", () => closeMenus(0));
addEventListener("resize", () => closeMenus(0));

// macOS-style menu bar: [{label, items}]
export function menubar(getMenus) {
  const bar = el("div.menubar");
  let active = -1;
  // The no-AI build has no AI menu at all.
  const visible = () => getMenus().filter((m) => !(window.CASCADE_AI === false && m.label === "AI"));
  const render = () => {
    clear(bar);
    visible().forEach((m, i) => {
      const b = el("button", { type: "button" }, m.label);
      b.addEventListener("mousedown", (e) => {
        e.preventDefault();
        active === i ? (closeMenus(0), (active = -1)) : open(i);
      });
      b.addEventListener("mouseenter", () => active >= 0 && active !== i && open(i));
      bar.append(b);
    });
  };
  const open = (i, keyboard) => {
    const menus = visible();
    i = (i + menus.length) % menus.length;
    const b = bar.children[i];
    [...bar.children].forEach((c) => c.classList.toggle("open", c === b));
    active = i;
    const r = b.getBoundingClientRect();
    showMenu(menus[i].items, r.left, r.bottom + 2, {
      onClose: () => { if (active === i) { active = -1; b.classList.remove("open"); } },
      onLeft: () => open(i - 1, true),
      onRight: () => open(i + 1, true),
      selectFirst: keyboard,
    });
  };
  render();
  return { node: bar, render, open };
}

// --- popovers, sheets, toasts, tooltips ---------------------------------------------
export function popover(anchor, content, opts = {}) {
  const pop = el("div.popover", el("i.arrow"), content);
  document.body.append(pop);
  const r = anchor.getBoundingClientRect ? anchor.getBoundingClientRect() : { left: anchor.x, right: anchor.x, top: anchor.y, bottom: anchor.y };
  const p = pop.getBoundingClientRect();
  const ax = r.left + (r.width || 0) / 2;
  let left = clamp(ax - p.width / 2, 6, innerWidth - p.width - 6);
  let top = r.bottom + 9;
  const below = top + p.height > innerHeight - 6;
  if (below) top = Math.max(6, r.top - p.height - 9);
  pop.classList.toggle("below", below);
  const arrowX = clamp(ax - left, 16, p.width - 16);
  Object.assign(pop.style, { left: left + "px", top: top + "px" });
  pop.style.setProperty("--arrow-x", arrowX + "px");
  pop.style.setProperty("--origin", `${arrowX}px ${below ? "100%" : "0"}`);
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    fadeAway(pop, 140);
    removeEventListener("mousedown", outside, true);
    removeEventListener("keydown", esc, true);
    opts.onClose && opts.onClose();
  };
  const outside = (e) => { if (!pop.contains(e.target) && !(anchor instanceof Node && anchor.contains(e.target)) && !e.target.closest(".menu")) close(); };
  const esc = (e) => { if (e.key === "Escape") { e.stopPropagation(); close(); } };
  setTimeout(() => {
    addEventListener("mousedown", outside, true);
    addEventListener("keydown", esc, true);
  }, 0);
  return { node: pop, close };
}

// Modal sheet that slides from the title bar. Resolves with the button value.
export function sheet({ title, body, buttons = [{ label: "OK", value: true, primary: true }], cls = "", onOpen, validate }) {
  return new Promise((resolve) => {
    const scrim = el("div.scrim");
    const footer = el("footer");
    const node = el("div.sheet" + (cls ? "." + cls : ""), { role: "dialog" }, title ? el("header", title) : null, el("div.content", body), footer);
    const done = async (v) => {
      if (v !== undefined && v !== false && v !== null && validate) {
        const ok = await validate(v);
        if (!ok) return;
      }
      fadeAway(scrim, 200);
      fadeAway(node, 240);
      removeEventListener("keydown", keys, true);
      resolve(v);
    };
    for (const b of buttons) {
      const btn = el("button.btn" + (b.primary ? ".primary" : ""), { type: "button", on: { click: () => done(typeof b.value === "function" ? b.value() : b.value) } }, b.label);
      if (b.left) btn.style.marginRight = "auto";
      footer.append(btn);
    }
    const keys = (e) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        done(null);
      } else if (e.key === "Enter" && !(e.target.tagName === "TEXTAREA")) {
        const p = buttons.find((b) => b.primary);
        if (p) {
          e.preventDefault();
          e.stopPropagation();
          done(typeof p.value === "function" ? p.value() : p.value);
        }
      }
    };
    addEventListener("keydown", keys, true);
    scrim.addEventListener("mousedown", () => node.animate([{ transform: "translateX(-50%)" }, { transform: "translateX(calc(-50% - 6px))" }, { transform: "translateX(calc(-50% + 6px))" }, { transform: "translateX(-50%)" }], 220));
    document.body.append(scrim, node);
    const first = node.querySelector("input, select, textarea");
    if (first) setTimeout(() => (first.focus(), first.select && first.select()), 30);
    onOpen && onOpen(node, done);
  });
}

export async function confirm(title, message, okLabel = "OK", danger = false) {
  return sheet({ title, body: el("div.note", message), buttons: [{ label: "Cancel", value: false }, { label: okLabel, value: true, primary: !danger }] .concat(danger ? [] : []) }).then((v) => v === true);
}

export async function prompt(title, value = "", label = "") {
  const input = el("input.field", { value, style: { width: "100%" } });
  const r = await sheet({ title, body: [label ? el("div.note", label) : null, input], buttons: [{ label: "Cancel", value: null }, { label: "OK", value: () => input.value, primary: true }] });
  return r;
}

// A sheet with a small form; fields: [{key, label, type: number|text|select|check|color, min, max, step, options, value}].
export async function form(title, fields, okLabel = "OK", note) {
  const values = {};
  const body = el("div", note ? el("div.note", note) : null);
  for (const f of fields) {
    values[f.key] = f.value;
    let ctl;
    if (f.type === "select") {
      ctl = el("select.field", { on: { change: (e) => (values[f.key] = e.target.value) } }, f.options.map((o) => el("option", { value: o.value ?? o, selected: (o.value ?? o) == f.value }, o.label ?? o)));
    } else if (f.type === "check") {
      ctl = toggle(!!f.value, (v) => (values[f.key] = v));
    } else if (f.type === "text") {
      ctl = el("input.field", { value: f.value ?? "", on: { input: (e) => (values[f.key] = e.target.value) } });
    } else if (f.type === "color") {
      ctl = colorButton(f.value || "#ffffff", (c) => (values[f.key] = c));
    } else {
      ctl = spin({ value: f.value ?? 0, min: f.min, max: f.max, step: f.step, unit: f.unit, onChange: (v) => (values[f.key] = v) }).node;
    }
    body.append(el("div.prop", el("label", { style: { width: "130px" } }, f.label), el("div.ctl", ctl)));
  }
  const r = await sheet({ title, body, buttons: [{ label: "Cancel", value: null }, { label: okLabel, value: true, primary: true }] });
  return r ? values : null;
}

const toastBox = () => document.querySelector(".toasts") || document.body.appendChild(el("div.toasts"));

export function toast(message, opts = {}) {
  const t = el("div.toast" + (opts.error ? ".error" : ""), opts.icon ? icon(opts.icon) : null, el("div", { style: { flex: 1 } }, message, opts.progress != null ? el("div.bar", { style: { width: "0%" } }) : null));
  toastBox().append(t);
  const remove = () => fadeAway(t, 300);
  if (opts.progress == null) setTimeout(remove, opts.duration || (opts.error ? 6000 : 2600));
  return {
    progress(p, text) {
      const bar = t.querySelector(".bar");
      if (bar) bar.style.width = Math.round(clamp(p, 0, 1) * 100) + "%";
      if (text) t.querySelector("div").firstChild.textContent = text;
    },
    done(text) {
      if (text) t.querySelector("div").firstChild.textContent = text;
      setTimeout(remove, 1600);
    },
    close: remove,
  };
}

export function errorToast(err) {
  console.error(err);
  return toast(String((err && err.message) || err), { error: true, icon: "warning" });
}

// Tooltips from [data-tip] (and [data-key] for the shortcut).
let tipNode = null, tipTimer = null;
addEventListener("mouseover", (e) => {
  const t = e.target.closest && e.target.closest("[data-tip]");
  clearTimeout(tipTimer);
  if (tipNode) tipNode.remove(), (tipNode = null);
  if (!t) return;
  tipTimer = setTimeout(() => {
    if (!t.isConnected) return;
    tipNode = el("div.tooltip", t.dataset.tip, t.dataset.key ? el("kbd", keyLabel(t.dataset.key)) : null);
    document.body.append(tipNode);
    const r = t.getBoundingClientRect(), p = tipNode.getBoundingClientRect();
    let top = r.bottom + 6;
    if (top + p.height > innerHeight) top = r.top - p.height - 6;
    tipNode.style.left = clamp(r.left + r.width / 2 - p.width / 2, 4, innerWidth - p.width - 4) + "px";
    tipNode.style.top = top + "px";
  }, 550);
});
addEventListener("mousedown", () => { clearTimeout(tipTimer); if (tipNode) tipNode.remove(), (tipNode = null); }, true);

// --- controls -----------------------------------------------------------------------
export function iconButton(name, tip, onClick, key) {
  return el("button.iconbtn", { type: "button", dataset: { tip: tip || "", ...(key ? { key } : {}) }, on: { click: onClick } }, icon(name));
}

export function toggle(on, onChange) {
  const b = el("button.switch" + (on ? ".on" : ""), { type: "button" });
  b.addEventListener("click", () => {
    b.classList.toggle("on");
    onChange(b.classList.contains("on"));
  });
  b.set = (v) => b.classList.toggle("on", !!v);
  return b;
}

export function segmented(options, value, onChange) {
  const node = el("div.seg.animated");
  const thumb = el("i.seg-thumb");
  const set = (v) => {
    let on = null;
    [...node.querySelectorAll("button")].forEach((b) => { const a = b.dataset.v === String(v); b.classList.toggle("active", a); if (a) on = b; });
    slideThumb(node, thumb, on);
  };
  for (const o of options) {
    const b = el("button", { type: "button", dataset: { v: String(o.value), tip: o.tip || "" }, on: { click: () => { set(o.value); onChange(o.value); } } }, o.icon ? icon(o.icon) : null, o.label || "");
    node.append(b);
  }
  node.append(thumb);
  set(value);
  // Position once laid out (and after resizes of the container).
  requestAnimationFrame(() => slideThumb(node, thumb, node.querySelector("button.active"), true));
  new ResizeObserver(() => slideThumb(node, thumb, node.querySelector("button.active"), true)).observe(node);
  node.set = set;
  return node;
}

// Move a segmented control's selection thumb under `button` (springs).
export function slideThumb(container, thumb, button, instant) {
  if (!button || !button.offsetWidth) { thumb.style.opacity = button ? "" : "0"; return; }
  if (instant) thumb.style.transition = "none";
  thumb.style.opacity = "";
  thumb.style.left = button.offsetLeft + "px";
  thumb.style.width = button.offsetWidth + "px";
  if (instant) { thumb.offsetWidth; thumb.style.transition = ""; }
}

// Godot EditorSpinSlider: drag to change (Shift = fine, Ctrl = coarse),
// double-click or click without drag to type, wheel over it to nudge.
export function spin({ value = 0, min = -Infinity, max = Infinity, step = 1, label = "", unit = "", decimals, onChange, onCommit }) {
  const node = el("div.spin");
  const fill = el("div.fillbar");
  const lbl = el("span.lbl", label);
  const val = el("span.val");
  node.append(fill, lbl, val);
  const dec = decimals ?? (step >= 1 ? 0 : Math.min(4, Math.ceil(-Math.log10(step))));
  let v = value;
  const ranged = isFinite(min) && isFinite(max);
  const show = () => {
    val.textContent = Number(v).toFixed(dec) + unit;
    fill.style.width = ranged ? ((v - min) / (max - min)) * 100 + "%" : "0";
  };
  const set = (nv, commit) => {
    nv = clamp(Math.round(nv / step) * step, min, max);
    nv = Number(nv.toFixed(dec + 2));
    if (nv !== v) {
      v = nv;
      show();
      onChange && onChange(v);
    }
    if (commit) onCommit && onCommit(v);
  };
  const edit = () => {
    const input = el("input", { value: Number(v).toFixed(dec) });
    node.append(input);
    node.classList.add("focus");
    input.focus();
    input.select();
    const finish = (apply) => {
      if (!input.isConnected) return;
      if (apply) {
        // Allow small expressions like "12*2" or "100-15".
        const expr = input.value.replace(/[^-+*/().\d\s]/g, "");
        let n = Number(input.value);
        if (!isFinite(n)) try { n = Function("return (" + expr + ")")(); } catch { n = v; }
        if (isFinite(n)) set(n, true);
      }
      input.remove();
      node.classList.remove("focus");
    };
    input.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (e.key === "Enter") finish(true);
      else if (e.key === "Escape") finish(false);
    });
    input.addEventListener("blur", () => finish(true));
  };
  node.addEventListener("pointerdown", (e) => {
    if (e.button !== 0 || e.target.tagName === "INPUT") return;
    e.preventDefault();
    const x0 = e.clientX;
    const v0 = v;
    let moved = false;
    node.setPointerCapture(e.pointerId);
    const range = ranged ? max - min : Math.max(Math.abs(v0), 1) * 4 + step * 200;
    const move = (ev) => {
      const dx = ev.clientX - x0;
      if (Math.abs(dx) > 2) moved = true;
      if (!moved) return;
      const scale = ev.shiftKey ? 0.1 : ev.ctrlKey || ev.metaKey ? 4 : 1;
      set(v0 + (dx / Math.max(node.clientWidth, 80)) * range * scale);
    };
    const up = () => {
      node.removeEventListener("pointermove", move);
      node.removeEventListener("pointerup", up);
      if (moved) onCommit && onCommit(v);
      else edit();
    };
    node.addEventListener("pointermove", move);
    node.addEventListener("pointerup", up);
  });
  node.addEventListener("wheel", (e) => {
    if (document.activeElement && node.contains(document.activeElement)) return;
    if (!e.altKey) return;
    e.preventDefault();
    set(v + (e.deltaY < 0 ? step : -step) * (e.shiftKey ? 10 : 1), true);
  }, { passive: false });
  show();
  return { node, get: () => v, set: (nv) => { v = clamp(nv, min, max); show(); } };
}

export function propRow(label, ...ctl) {
  return el("div.prop", el("label", { title: label }, label), el("div.ctl", ...ctl));
}

export function section(title, open, ...body) {
  const d = el("details.section", { open }, el("summary", title), el("div.body", ...body));
  return d;
}

// --- colour --------------------------------------------------------------------------
export function hexToRgb(hex) {
  const h = hex.replace("#", "");
  const n = parseInt(h.length === 3 ? h.split("").map((c) => c + c).join("") : h.slice(0, 6), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

export function rgbToHex(r, g, b) {
  return "#" + [r, g, b].map((v) => clamp(Math.round(v), 0, 255).toString(16).padStart(2, "0")).join("");
}

export function rgbToHsv(r, g, b) {
  r /= 255, g /= 255, b /= 255;
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn;
  let h = 0;
  if (d) h = mx === r ? ((g - b) / d) % 6 : mx === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return [((h * 60) + 360) % 360, mx ? d / mx : 0, mx];
}

export function hsvToRgb(h, s, v) {
  const f = (n) => {
    const k = (n + h / 60) % 6;
    return v - v * s * Math.max(0, Math.min(k, 4 - k, 1));
  };
  return [f(5) * 255, f(3) * 255, f(1) * 255];
}

const recentColors = [];

// HSV picker in a popover (square + hue strip + hex + recent swatches).
export function pickColor(anchor, hex, onChange) {
  let [h, s, v] = rgbToHsv(...hexToRgb(hex));
  const sq = el("canvas", { width: 200, height: 150, style: { borderRadius: "6px", display: "block", cursor: "crosshair" } });
  const hue = el("canvas", { width: 200, height: 12, style: { borderRadius: "6px", display: "block", marginTop: "8px", cursor: "ew-resize" } });
  const hexIn = el("input.field", { value: hex, style: { width: "84px", fontFamily: "var(--mono)" } });
  const preview = el("div.swatch", el("i"));
  const recents = el("div", { style: { display: "flex", gap: "4px", marginTop: "8px", flexWrap: "wrap", width: "200px" } });
  const emit = () => {
    const c = rgbToHex(...hsvToRgb(h, s, v));
    hexIn.value = c;
    preview.firstChild.style.background = c;
    onChange(c);
  };
  const draw = () => {
    const g = sq.getContext("2d");
    const [r, gg, b] = hsvToRgb(h, 1, 1);
    g.fillStyle = rgbToHex(r, gg, b);
    g.fillRect(0, 0, 200, 150);
    let gr = g.createLinearGradient(0, 0, 200, 0);
    gr.addColorStop(0, "#fff");
    gr.addColorStop(1, "rgba(255,255,255,0)");
    g.fillStyle = gr;
    g.fillRect(0, 0, 200, 150);
    gr = g.createLinearGradient(0, 0, 0, 150);
    gr.addColorStop(0, "rgba(0,0,0,0)");
    gr.addColorStop(1, "#000");
    g.fillStyle = gr;
    g.fillRect(0, 0, 200, 150);
    g.strokeStyle = v > 0.5 ? "#000" : "#fff";
    g.lineWidth = 1.5;
    g.beginPath();
    g.arc(s * 200, (1 - v) * 150, 5, 0, Math.PI * 2);
    g.stroke();
    const hg = hue.getContext("2d");
    const hgr = hg.createLinearGradient(0, 0, 200, 0);
    for (let i = 0; i <= 6; i++) hgr.addColorStop(i / 6, `hsl(${i * 60},100%,50%)`);
    hg.fillStyle = hgr;
    hg.fillRect(0, 0, 200, 12);
    hg.fillStyle = "#fff";
    hg.fillRect((h / 360) * 200 - 1.5, 0, 3, 12);
  };
  const drag = (canvas, fn) => canvas.addEventListener("pointerdown", (e) => {
    canvas.setPointerCapture(e.pointerId);
    const go = (ev) => {
      const r = canvas.getBoundingClientRect();
      fn(clamp((ev.clientX - r.left) / r.width, 0, 1), clamp((ev.clientY - r.top) / r.height, 0, 1));
      draw();
      emit();
    };
    go(e);
    canvas.onpointermove = go;
    canvas.onpointerup = () => (canvas.onpointermove = null);
  });
  drag(sq, (x, y) => ((s = x), (v = 1 - y)));
  drag(hue, (x) => (h = x * 359.9));
  hexIn.addEventListener("change", () => {
    if (/^#?[0-9a-f]{3}([0-9a-f]{3})?$/i.test(hexIn.value)) {
      [h, s, v] = rgbToHsv(...hexToRgb(hexIn.value));
      draw();
      emit();
    }
  });
  for (const c of recentColors) recents.append(el("button.swatch", { type: "button", style: { width: "18px", height: "18px" }, on: { click: () => { [h, s, v] = rgbToHsv(...hexToRgb(c)); draw(); emit(); } } }, el("i", { style: { background: c } })));
  preview.firstChild.style.background = hex;
  draw();
  return popover(anchor, el("div", sq, hue, el("div", { style: { display: "flex", gap: "8px", alignItems: "center", marginTop: "8px" } }, preview, hexIn), recents), {
    onClose: () => {
      const c = hexIn.value;
      const i = recentColors.indexOf(c);
      if (i >= 0) recentColors.splice(i, 1);
      recentColors.unshift(c);
      recentColors.length = Math.min(recentColors.length, 18);
    },
  });
}

export function colorButton(hex, onChange) {
  const sw = el("i", { style: { background: hex } });
  const b = el("button.swatch", { type: "button" }, sw);
  b.addEventListener("click", () => pickColor(b, b.value, (c) => { b.value = c; sw.style.background = c; onChange(c); }));
  b.value = hex;
  b.set = (c) => { b.value = c; sw.style.background = c; };
  return b;
}

// --- misc ---------------------------------------------------------------------------
export function formatBytes(n) {
  if (n < 1024) return n + " bytes";
  const u = ["KB", "MB", "GB", "TB"];
  let i = -1;
  do { n /= 1024; i++; } while (n >= 1024 && i < u.length - 1);
  return n.toFixed(n < 10 ? 1 : 0) + " " + u[i];
}

export function formatTime(sec, fps) {
  if (!isFinite(sec)) sec = 0;
  const neg = sec < 0;
  sec = Math.abs(sec);
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = Math.floor(sec % 60);
  const tail = fps ? ":" + String(Math.floor((sec % 1) * fps + 1e-6)).padStart(2, "0") : "." + String(Math.floor((sec % 1) * 1000)).padStart(3, "0");
  return (neg ? "-" : "") + (h ? h + ":" : "") + String(m).padStart(2, "0") + ":" + String(s).padStart(2, "0") + tail;
}

export function debounce(fn, ms) {
  let t;
  return (...a) => {
    clearTimeout(t);
    t = setTimeout(() => fn(...a), ms);
  };
}

export function store(key, fallback) {
  try {
    const v = localStorage.getItem("cascade-studio:" + key);
    return v == null ? fallback : JSON.parse(v);
  } catch {
    return fallback;
  }
}

export function save(key, value) {
  try {
    localStorage.setItem("cascade-studio:" + key, JSON.stringify(value));
  } catch {}
}
