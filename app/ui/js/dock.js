// Resizable split panes and tabbed docks. Sizes, active tabs and collapsed
// panels are remembered per layout key (Godot-style editor layouts).

import { el, clear, store, save, contextMenu } from "./ui.js";

// split("h"|"v", [{node, size (px or "1fr"), min, collapsible}], key)
// The first "fr" pane takes the remaining space.
export function split(dir, panes, key) {
  const root = el("div.split." + dir);
  const saved = (key && store("split:" + key, null)) || [];
  const items = panes.map((p, i) => {
    const pane = el("div.pane", p.node);
    const size = saved[i] ?? p.size;
    const flex = typeof size === "string" && size.endsWith("fr");
    if (flex) pane.style.flex = "1 1 0";
    else pane.style.flex = `0 0 ${size}px`;
    return { ...p, pane, flex, size: flex ? null : size, hidden: false };
  });
  items.forEach((it, i) => {
    root.append(it.pane);
    if (i < items.length - 1) {
      const g = el("div.gutter");
      root.append(g);
      it.gutter = g;
      drag(g, i);
    }
  });
  function persist() {
    if (key) save("split:" + key, items.map((it) => (it.flex ? "1fr" : it.size)));
  }
  function drag(g, i) {
    g.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      g.setPointerCapture(e.pointerId);
      g.classList.add("drag");
      root.classList.add("dragging");
      // The fixed pane next to the gutter is the one that resizes.
      const a = items[i], b = items[i + 1];
      const target = !a.flex ? a : b;
      const sign = target === a ? 1 : -1;
      const start = dir === "h" ? e.clientX : e.clientY;
      const s0 = target.size;
      const move = (ev) => {
        const d = ((dir === "h" ? ev.clientX : ev.clientY) - start) * sign;
        target.size = Math.max(target.min || 60, s0 + d);
        target.pane.style.flex = `0 0 ${target.size}px`;
        root.dispatchEvent(new Event("resized", { bubbles: true }));
      };
      const up = () => {
        g.classList.remove("drag");
        root.classList.remove("dragging");
        g.removeEventListener("pointermove", move);
        g.removeEventListener("pointerup", up);
        persist();
        dispatchEvent(new Event("resize"));
      };
      g.addEventListener("pointermove", move);
      g.addEventListener("pointerup", up);
    });
    g.addEventListener("dblclick", () => {
      const a = items[i], b = items[i + 1];
      const target = !a.flex ? a : b;
      toggle(items.indexOf(target));
    });
  }
  // Collapse or restore a fixed pane (and its gutter).
  function toggle(i, show) {
    const it = items[i];
    if (!it || it.flex) return;
    it.hidden = show == null ? !it.hidden : !show;
    it.pane.style.display = it.hidden ? "none" : "";
    const g = it.gutter || (items[i - 1] && items[i - 1].gutter);
    if (g) g.style.display = it.hidden ? "none" : "";
    dispatchEvent(new Event("resize"));
  }
  root.toggle = toggle;
  root.isHidden = (i) => items[i] && items[i].hidden;
  return root;
}

// dock([{id, title, node, tools?}], key) -> tabbed panel.
// Right-click a tab for the panel menu.
export function dock(pages, key) {
  const tabs = el("div.dock-tabs");
  const body = el("div.dock-body");
  const tools = el("div.tools");
  const node = el("div.dock", tabs, body);
  let active = (key && store("dock:" + key, null)) || pages[0].id;
  if (!pages.some((p) => p.id === active)) active = pages[0].id;
  const show = (id) => {
    active = id;
    if (key) save("dock:" + key, id);
    [...tabs.querySelectorAll("button")].forEach((b) => b.classList.toggle("active", b.dataset.id === id));
    [...body.children].forEach((p) => p.classList.toggle("active", p.dataset.id === id));
    clear(tools);
    const page = pages.find((p) => p.id === id);
    if (page.tools) tools.append(...[].concat(page.tools));
    page.onShow && page.onShow();
  };
  for (const p of pages) {
    tabs.append(el("button", { type: "button", dataset: { id: p.id }, on: { click: () => show(p.id) } }, p.title));
    body.append(el("div.page", { dataset: { id: p.id } }, p.node));
  }
  tabs.append(tools);
  contextMenu(tabs, () => pages.map((p) => ({ label: p.title, checked: p.id === active, action: () => show(p.id) })));
  show(active);
  node.show = show;
  node.active = () => active;
  return node;
}
