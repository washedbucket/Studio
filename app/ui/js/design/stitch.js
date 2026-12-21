// Design an app, after Google Stitch: one description becomes a set of screens laid side by side on the canvas.
// The model first plans the screens and one shared style (palette, type, corner radius, mood), placeholder frames
// appear at once in their final places, and a visible AI cursor moves to each one while it is designed, so the
// person sees where the work is happening. Every screen is built from the same style so the set reads as one app.

import { el, sheet, propRow, toast, errorToast, store, save } from "../ui.js";
import { FRAME_PRESETS, AI_SCHEMA, fromAI, jsonIn } from "./model.js";

const MAX_SCREENS = 8;
const GAP = 120;

const PLAN_SYSTEM = `You plan the screens of an app for a user-interface designer. Answer with one JSON object and nothing else:
{"app": "short app name", "style": {"primary": "#rrggbb", "accent": "#rrggbb", "background": "#rrggbb", "surface": "#rrggbb", "text": "#rrggbb", "muted": "#rrggbb", "font": "a font family", "radius": px, "mood": "three words"}, "screens": [{"name": "Screen name", "purpose": "what the person does here, the main content and the one primary action"}]}
Plan 3 to ${MAX_SCREENS} screens that together cover the request in the order a person meets them. Choose a palette with accessible contrast that fits the product, not a default purple gradient.`;

const cursorCss = `<style id="stitchCss">
.ai-cursor{position:absolute;left:0;top:0;z-index:50;pointer-events:none;transition:transform .55s cubic-bezier(.3,.8,.3,1);will-change:transform}
.ai-cursor svg{display:block;filter:drop-shadow(0 2px 4px rgba(0,0,0,.25))}
.ai-cursor span{position:absolute;left:16px;top:16px;white-space:nowrap;background:var(--accent);color:var(--on-accent, #fff);font:600 11px Cascade Sans,system-ui,sans-serif;padding:3px 8px;border-radius:999px;box-shadow:0 2px 8px rgba(0,0,0,.2)}
.no-motion .ai-cursor{transition:none}
</style>`;

function aiCursor(viewport) {
  if (!document.getElementById("stitchCss")) document.head.insertAdjacentHTML("beforeend", cursorCss);
  const node = el("div.ai-cursor");
  node.innerHTML = `<svg width="18" height="20" viewBox="0 0 18 20"><path d="M1 1l15 8-6.5 1.6L6.8 18z" fill="var(--accent)" stroke="#fff" stroke-width="1.5" stroke-linejoin="round"/></svg><span>Cascade AI</span>`;
  viewport.append(node);
  return {
    say(text) { node.querySelector("span").textContent = text; },
    moveTo(x, y) { node.style.transform = `translate(${Math.round(x)}px, ${Math.round(y)}px)`; },
    remove() { node.remove(); },
  };
}

function placeholder(name, w, h, style) {
  const n = fromAI({ type: "frame", name, w, h, fill: style.surface || "#f2f3f5", radius: 28, layout: { dir: "column", justify: "center", align: "center", pad: 24, gap: 10 }, children: [
    { type: "text", text: name, size: 22, weight: 700, color: style.text || "#1f2328", align: "center", fill: true },
    { type: "text", text: "Designing…", size: 14, color: style.muted || "#8a8f98", align: "center", fill: true },
  ] });
  n.w = w; n.h = h; n.sizing = { w: "fixed", h: "fixed" }; n.clip = true; n.placeholder = true;
  return n;
}

function styleNote(plan) {
  const s = plan.style || {};
  return `Shared style for every screen of "${plan.app || "the app"}": primary ${s.primary}, accent ${s.accent}, background ${s.background}, cards and surfaces ${s.surface}, text ${s.text}, secondary text ${s.muted}, font ${s.font}, corner radius ${s.radius} px, mood: ${s.mood}. Keep navigation, headers and buttons identical across screens.`;
}

// deps: { ai, doc, changed, zoomTo, absRect, view, viewport, textModel, select }
export async function designApp(deps) {
  const { ai } = deps;
  if (!ai.available) return toast("Local AI runs in the Cascade Studio desktop app.", { icon: "info" });
  const { model: m0, models, workspace } = await deps.textModel();
  let model = m0;
  const select = el("select.field", { style: { flex: 1 }, on: { change: (e) => { model = e.target.value; save("ai:text", model); } } }, models.map((m) => el("option", { value: m.path, selected: m.path === model }, m.id)));
  const device = el("select.field", FRAME_PRESETS.map(([n, w, h], i) => el("option", { value: i, selected: n === store("design:appDevice", "iPhone 15") }, `${n} ${w}×${h}`)));
  const input = el("textarea.field", { rows: 4, style: { width: "100%", boxSizing: "border-box" }, placeholder: "A habit tracker: onboarding, today's habits with streaks, a habit detail with a calendar, statistics and settings…" });
  input.addEventListener("keydown", (e) => e.stopPropagation());
  const chips = el("div.ai-chips", ["Food delivery app", "Banking app", "Meditation app", "Travel planner", "Fitness tracker", "Recipe app"].map((t) => el("button.chip", { type: "button", on: { click: () => { input.value = t; } } }, t)));
  const body = el("div", { style: { width: "560px" } }, el("div.note", "Plans the screens and one shared style, then designs each screen side by side on the canvas. Larger instruct models give better apps."), el("div.row", select), propRow("Device", device), chips, input);
  const go = await sheet({ title: "Design an App", body, buttons: [{ label: "Cancel", value: null }, { label: "Design", value: true, primary: true }] });
  const want = input.value.trim();
  if (!go || !want || !model) return;
  if (!models.length) return toast("No language model found in " + workspace + "/.cascade/models.", { error: true });
  const [deviceName, w, h] = FRAME_PRESETS[+device.value];
  save("design:appDevice", deviceName);

  const cursor = aiCursor(deps.viewport);
  const r = deps.viewport.getBoundingClientRect();
  cursor.moveTo(r.width / 2, r.height / 2);
  cursor.say("Planning the screens…");
  const jobs = [];
  try {
    // 1. Plan.
    let plan = null;
    for (let attempt = 0; attempt < 2 && !plan; attempt++) {
      const job = "plan:" + Date.now(); jobs.push(job);
      const text = await ai.generate({ job, model, system: PLAN_SYSTEM, prompt: `App: ${want}\nDevice: ${deviceName} (${w} x ${h}).`, maxTokens: 1200, temperature: 0.5 }, () => {});
      const j = jsonIn(text);
      if (j && Array.isArray(j.screens) && j.screens.length) plan = j;
    }
    if (!plan) throw new Error("The model did not return a plan; try again or use a larger model.");
    const screens = plan.screens.slice(0, MAX_SCREENS).map((s) => ({ name: String(s.name || "Screen").slice(0, 40), purpose: String(s.purpose || "").slice(0, 400) }));
    const style = plan.style || {};

    // 2. Placeholders in their final places, in one row to the right of what is already there.
    const page = deps.doc().page;
    const startX = page.children.length ? Math.round(Math.max(...page.children.map((x) => x.x + x.w)) + GAP * 2) : 0;
    const holders = screens.map((s, i) => { const n = placeholder(s.name, w, h, style); n.x = startX + i * (w + GAP); n.y = 0; return n; });
    deps.doc().insert(page, holders);
    deps.changed("Plan App");
    deps.zoomTo(holders);

    // 3. Each screen, with the cursor on it.
    const note = styleNote(plan);
    let made = 0;
    for (let i = 0; i < screens.length; i++) {
      const holder = holders[i];
      const rect = deps.absRect(holder.id);
      if (rect) cursor.moveTo(deps.view.x + (rect.x + rect.w * 0.5) * deps.view.z, deps.view.y + (rect.y + rect.h * 0.35) * deps.view.z);
      cursor.say(`Designing ${screens[i].name}…`);
      let screen = null;
      for (let attempt = 0; attempt < 2 && !screen; attempt++) {
        const job = "screen:" + Date.now(); jobs.push(job);
        const prompt = `${note}\nApp: ${want}\nScreen ${i + 1} of ${screens.length}: ${screens[i].name}. ${screens[i].purpose}\nThe root frame is ${w} x ${h} pixels (${deviceName}) with background ${style.background || "#ffffff"}.${attempt ? "\nYour last answer was not valid JSON. Answer with only the JSON object." : ""}`;
        try {
          const text = await ai.generate({ job, model, prompt, system: AI_SCHEMA, maxTokens: 4096, temperature: 0.5 }, () => {});
          const j = jsonIn(text);
          screen = j && fromAI(j);
        } catch (e) { errorToast(e); break; }
      }
      if (!screen) { cursor.say(`Skipped ${screens[i].name}`); continue; }
      screen.w = w; screen.h = h; screen.sizing = { w: "fixed", h: "fixed" }; screen.clip = true;
      if (!screen.fills.length) screen.fills = [{ type: "solid", color: style.background || "#ffffff", opacity: 1 }];
      screen.name = screens[i].name;
      screen.x = holder.x; screen.y = holder.y;
      const at = page.children.indexOf(holder);
      deps.doc().remove([holder.id]);
      deps.doc().insert(page, [screen], at < 0 ? page.children.length : at);
      holders[i] = screen;
      made++;
      deps.changed("Design " + screen.name);
    }
    cursor.say(made ? `Done: ${made} screens` : "No screens were made");
    deps.select(holders.filter((n) => !n.placeholder).map((n) => n.id));
    deps.zoomTo(holders);
    toast(made ? `Designed ${made} of ${screens.length} screens for ${plan.app || "the app"}` : "The model did not design any screen; try a larger model.", made ? {} : { error: true });
  } catch (e) {
    errorToast(e);
  } finally {
    setTimeout(() => cursor.remove(), 1600);
  }
}
