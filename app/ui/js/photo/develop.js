// Develop panel for the Develop app: one slider per tone and colour control, each kept as
// a named adjustment layer at the top of the stack, so every change stays editable and can be masked or hidden like
// any other layer.

import { el, spin } from "../ui.js";
import { newLayer } from "./doc.js";
import { ADJUSTMENTS } from "./imaging.js";

const PREFIX = "Develop · ";

// Each control writes one parameter of one adjustment kind.
const CONTROLS = [
  { section: "Tone" },
  { label: "Exposure", kind: "exposure", key: "exposure", min: -5, max: 5, step: 0.05 },
  { label: "Contrast", kind: "brightnessContrast", key: "contrast", min: -100, max: 100 },
  { label: "Brightness", kind: "brightnessContrast", key: "brightness", min: -150, max: 150 },
  { label: "Shadows", kind: "shadowsHighlights", key: "shadows", min: 0, max: 100, neutral: 0 },
  { label: "Highlights", kind: "shadowsHighlights", key: "highlights", min: 0, max: 100 },
  { section: "Colour" },
  { label: "Temperature", kind: "photoFilter", key: "temperature", min: -100, max: 100, derived: true },
  { label: "Vibrance", kind: "vibrance", key: "vibrance", min: -100, max: 100 },
  { label: "Saturation", kind: "vibrance", key: "saturation", min: -100, max: 100 },
];

function layerFor(doc, kind) {
  return doc.layers.find((l) => l.type === "adjustment" && l.name === PREFIX + ADJUSTMENTS[kind].label);
}

function neutralParams(kind) {
  const params = {};
  for (const p of ADJUSTMENTS[kind].params) params[p.key] = structuredClone(p.value);
  // Develop starts neutral.
  if (kind === "shadowsHighlights") params.shadows = 0;
  return params;
}

function valueOf(doc, c) {
  const layer = layerFor(doc, c.kind);
  if (!layer) return c.derived ? 0 : (c.neutral ?? neutralParams(c.kind)[c.key]);
  if (c.derived) return layer.adjust.params.temperature ?? 0;
  return layer.adjust.params[c.key];
}

// Writes one control: creates the adjustment layer on first use and drops it when every value is back to neutral.
function write(ws, c, value, commit) {
  const doc = ws.doc;
  if (!doc) return;
  let layer = layerFor(doc, c.kind);
  if (!layer) {
    layer = newLayer({ name: PREFIX + ADJUSTMENTS[c.kind].label, type: "adjustment", adjust: { kind: c.kind, params: neutralParams(c.kind) }, mask: null });
    doc.add(layer);
    layer = layerFor(doc, c.kind);
  }
  const params = { ...layer.adjust.params };
  if (c.derived) {
    // Temperature: warm amber or cool blue photo filter whose density follows the slider.
    params.temperature = value;
    params.color = value >= 0 ? "#ec8a00" : "#1f6fff";
    params.density = Math.round(Math.abs(value) / 2);
    params.preserve = true;
  } else {
    params[c.key] = value;
  }
  doc.update(layer.id, { adjust: { kind: c.kind, params } });
  if (commit) {
    const neutral = neutralParams(c.kind);
    const idle = c.derived ? !params.temperature : ADJUSTMENTS[c.kind].params.every((p) => params[p.key] === neutral[p.key]);
    if (idle) doc.remove ? doc.remove(layer.id) : null;
    doc.history("Develop: " + c.label);
  }
}

export function developPanel(ws) {
  const box = el("div.props.develop");
  const render = () => {
    box.replaceChildren();
    if (!ws.doc) { box.append(el("div.note", "Open a photo to develop it.")); return; }
    for (const c of CONTROLS) {
      if (c.section) { box.append(el("div.section-title", { style: { margin: "8px 0 2px", fontWeight: 600 } }, c.section)); continue; }
      const s = spin({ value: valueOf(ws.doc, c), min: c.min, max: c.max, step: c.step || 1, label: c.label, onChange: (v) => write(ws, c, v, false), onCommit: (v) => write(ws, c, v, true) });
      box.append(s.node);
    }
    box.append(el("div", { style: { display: "flex", gap: "6px", marginTop: "10px" } },
      el("button.btn", { type: "button", on: { click: () => { for (const c of CONTROLS.filter((x) => x.kind)) { const l = layerFor(ws.doc, c.kind); if (l && ws.doc.remove) ws.doc.remove(l.id); } ws.doc.history("Reset Develop"); render(); } } }, "Reset"),
      el("button.btn", { type: "button", on: { click: () => { for (const l of ws.doc.layers.filter((x) => x.name && x.name.startsWith(PREFIX))) ws.doc.update(l.id, { visible: !l.visible }); ws.doc.history("Before/After"); } } }, "Before / After")));
  };
  render();
  box.refresh = render;
  return box;
}
