// 3D workspace (Blender-style) on the Rust modeling core: WebGL2 viewport,
// Object/Edit modes, modal G/R/S transforms with axis constraints, edit
// operators with an "Adjust Last Operation" panel, Outliner and
// Object / Modifiers / Material / UV properties.

import { el, clear, iconButton, segmented, toggle, spin, propRow, section, colorButton, showMenu, contextMenu, toast, errorToast, store, save, clamp, keyLabel, isTyping, prompt, form, hexToRgb, rgbToHex, debounce, popover } from "../ui.js";
import { icon } from "../icons.js";
import { split, dock } from "../dock.js";
import { registerAll, item, run } from "../commands.js";
import { choose, addRecent } from "../files.js";
import { model as core } from "../bridge.js";
import { withExtensions } from "../app.js";

const ws = { id: "model", title: "3D", meta: null, shading: store("model:shading", "solid"), xray: false };
let ctxRef, canvas, gl, overlay, hud, msgBox, outliner, props, lastOpBox, emptyState;
// object id -> {vao, count, byMat: [{mat, start, count}], tris (local Float32Array), bounds}
const meshes = new Map();
// material index -> {tex, ptr}
const textures = new Map();
// {verts, vflag, edges, eflag, tris, triface, fflag, vbo...}
let cage = null;
let uvData = null;
let busy = false, pending = null;

// --- core calls ----------------------------------------------------------------------------
async function call(name, args = null, quiet) {
  try {
    const bytes = await core.call(name, args);
    apply(bytes);
    return ws.meta;
  } catch (e) {
    if (!quiet) errorToast(e);
    throw e;
  }
}

// Throttled call for drags: only the latest pending request is sent.
function stream(name, args) {
  if (busy) { pending = [name, args]; return; }
  busy = true;
  core.call(name, args).then(apply).catch((e) => toast(String(e.message || e), { error: true })).finally(() => {
    busy = false;
    if (pending) { const p = pending; pending = null; stream(...p); }
  });
}

function apply(bytes) {
  const n = new DataView(bytes.buffer, bytes.byteOffset, 4).getUint32(0, true);
  const header = JSON.parse(new TextDecoder().decode(bytes.subarray(4, 4 + n)));
  const base = 4 + n;
  const sec = {};
  for (const s of header.sections) {
    const raw = bytes.slice(base + s.offset, base + s.offset + s.length);
    sec[s.name] = s.kind === 0 ? new Float32Array(raw.buffer) : s.kind === 1 ? new Uint32Array(raw.buffer) : raw;
  }
  ws.meta = header.meta;
  const ids = new Set(ws.meta.objects.map((o) => o.id));
  for (const id of [...meshes.keys()]) if (!ids.has(id)) { freeMesh(meshes.get(id)); meshes.delete(id); }
  for (const o of ws.meta.objects) {
    const p = sec[`o${o.id}.pos`];
    if (p) uploadMesh(o.id, p, sec[`o${o.id}.nrm`], sec[`o${o.id}.uv`], sec[`o${o.id}.mat`], sec[`o${o.id}.edge`]);
  }
  ws.meta.materials.forEach((m, i) => {
    const t = sec[`tex.${i}`];
    if (t) loadTexture(i, t, m.mime);
    if (!m.textured && textures.has(i)) { gl.deleteTexture(textures.get(i).tex); textures.delete(i); }
  });
  cage = ws.meta.editing && sec["cage.verts"] ? makeCage(sec) : ws.meta.editing ? cage : null;
  uvData = sec["uv.lines"] ? { lines: sec["uv.lines"], lineflag: sec["uv.lineflag"], tris: sec["uv.tris"], triflag: sec["uv.triflag"] } : ws.meta.uv_view ? uvData : null;
  if (ws.meta.message) showMessage(ws.meta.message);
  refreshPanels();
  draw();
}

let msgTimer;
function showMessage(t) {
  msgBox.textContent = t;
  msgBox.hidden = false;
  clearTimeout(msgTimer);
  msgTimer = setTimeout(() => (msgBox.hidden = true), 2600);
}

// --- WebGL --------------------------------------------------------------------------------
// Shading modes for the mesh program.
const SHADE_SOLID = 0, SHADE_MATERIAL = 1, SHADE_FLAT = 2, SHADE_ORIENT = 3;

const MESH_VS = `#version 300 es
in vec3 pos; in vec3 nrm; in vec2 uv; in vec3 bary;
uniform mat4 vp, model, view;
out vec3 vN; out vec3 vW; out vec2 vUV; out vec3 vB; out vec3 vVN;
void main() {
  vec4 w = model * vec4(pos, 1.0);
  vW = w.xyz;
  vN = mat3(model) * nrm;
  vVN = mat3(view) * vN;
  vUV = uv;
  vB = bary;
  gl_Position = vp * w;
}`;
const MESH_FS = `#version 300 es
precision highp float;
in vec3 vN; in vec3 vW; in vec2 vUV; in vec3 vB; in vec3 vVN;
uniform vec4 color; uniform vec3 emissive; uniform float metallic, roughness;
uniform vec3 eye; uniform int useTex; uniform sampler2D tex; uniform float alpha; uniform int mode;
uniform vec3 sky, ground; uniform float wire; uniform vec3 wireColor;
out vec4 o;
const float PI = 3.14159265;
vec3 aces(vec3 x) { return clamp((x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14), 0.0, 1.0); }
float ggx(float nh, float a) { float a2 = a * a; float d = nh * nh * (a2 - 1.0) + 1.0; return a2 / (PI * d * d); }
float smith(float nv, float nl, float a) { float k = (a + 1.0) * (a + 1.0) / 8.0; return nv / (nv * (1.0 - k) + k) * nl / (nl * (1.0 - k) + k); }
void main() {
  if (mode == 4) {
    vec3 d = max(fwidth(vB) * 1.3, vec3(1e-5));
    vec3 e = smoothstep(vec3(0.0), d, vB);
    float edge = 1.0 - min(min(e.x, e.y), e.z);
    if (edge < 0.02) discard;
    o = vec4(wireColor, edge);
    return;
  }
  vec3 v = normalize(eye - vW);
  vec3 n = normalize(vN);
  bool back = !gl_FrontFacing;
  if (back) n = -n;
  vec3 c;
  if (mode == ${SHADE_ORIENT}) {
    c = back ? vec3(0.85, 0.2, 0.2) : vec3(0.2, 0.35, 0.9);
    c *= 0.55 + 0.45 * max(dot(n, v), 0.0);
  } else if (mode == ${SHADE_SOLID}) {
    // Studio lighting that turns with the view, like Blender's solid mode.
    vec3 vn = normalize(vVN) * (back ? -1.0 : 1.0);
    vec3 base = color.rgb;
    if (useTex == 1) base *= texture(tex, vec2(vUV.x, 1.0 - vUV.y)).rgb;
    vec3 k1 = normalize(vec3(-0.45, 0.6, 0.65)), k2 = normalize(vec3(0.7, 0.15, 0.45)), k3 = normalize(vec3(0.0, -0.8, 0.3));
    float d = max(dot(vn, k1), 0.0) * 0.72 + max(dot(vn, k2), 0.0) * 0.32 + max(dot(vn, k3), 0.0) * 0.12;
    float hemi = 0.5 + 0.5 * vn.y;
    vec3 amb = mix(vec3(0.16, 0.15, 0.15), vec3(0.32, 0.33, 0.36), hemi);
    float spec = pow(max(dot(reflect(-k1, vn), vec3(0.0, 0.0, 1.0)), 0.0), 40.0) * 0.18;
    float rim = pow(1.0 - max(vn.z, 0.0), 3.0) * 0.12;
    c = base * (amb + d) + spec + rim;
  } else if (mode == ${SHADE_MATERIAL}) {
    // Physically based preview with an outdoor environment and a sun.
    vec3 base = pow(color.rgb, vec3(1.0));
    if (useTex == 1) base *= pow(texture(tex, vec2(vUV.x, 1.0 - vUV.y)).rgb, vec3(2.2));
    float rough = clamp(roughness, 0.04, 1.0), a = rough * rough;
    vec3 f0 = mix(vec3(0.04), base, metallic);
    vec3 diffuse = base * (1.0 - metallic);
    vec3 sunDir = normalize(vec3(0.45, 0.8, 0.35)), sun = vec3(2.2, 2.1, 1.95);
    float nv = max(dot(n, v), 1e-4);
    vec3 lo = vec3(0.0);
    for (int i = 0; i < 2; i++) {
      vec3 l = i == 0 ? sunDir : normalize(vec3(-0.6, 0.3, -0.5));
      vec3 rad = i == 0 ? sun : vec3(0.5, 0.55, 0.7);
      vec3 h = normalize(l + v);
      float nl = max(dot(n, l), 0.0), nh = max(dot(n, h), 0.0), vh = max(dot(v, h), 0.0);
      vec3 F = f0 + (1.0 - f0) * pow(1.0 - vh, 5.0);
      vec3 spec = ggx(nh, a) * smith(nv, nl, a) * F / max(4.0 * nv * nl, 1e-4);
      lo += ((1.0 - F) * diffuse / PI + spec) * rad * nl;
    }
    vec3 r = reflect(-v, n);
    vec3 env = mix(ground, sky, smoothstep(-0.2, 0.4, r.y));
    env = mix(env, mix(ground, sky, 0.5 + 0.5 * n.y), rough);
    vec3 irr = mix(ground, sky, 0.5 + 0.5 * n.y);
    vec3 Fe = f0 + (max(vec3(1.0 - rough), f0) - f0) * pow(1.0 - nv, 5.0);
    vec3 col = lo + diffuse * irr + env * Fe + emissive * 4.0;
    c = pow(aces(col * 0.6), vec3(1.0 / 2.2));
  } else {
    c = color.rgb;
  }
  if (wire > 0.0) {
    vec3 d = max(fwidth(vB) * 1.2, vec3(1e-5));
    vec3 e = smoothstep(vec3(0.0), d, vB);
    float edge = 1.0 - min(min(e.x, e.y), e.z);
    c = mix(c, wireColor, edge * wire);
  }
  o = vec4(c, alpha);
}`;
const LINE_VS = `#version 300 es
in vec3 pos; in vec4 col;
uniform mat4 vp, model; uniform float psize;
out vec4 vC;
void main() { vC = col; gl_Position = vp * model * vec4(pos, 1.0); gl_Position.z -= 0.0004 * gl_Position.w; gl_PointSize = psize; }`;
const LINE_FS = `#version 300 es
precision highp float;
in vec4 vC; out vec4 o; uniform int round_;
void main() { if (round_ == 1 && length(gl_PointCoord - 0.5) > 0.5) discard; o = vC; }`;
// Full-screen passes: background gradient and the selection outline.
const QUAD_VS = `#version 300 es
out vec2 vP;
void main() { vec2 p = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2); vP = p; gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0); }`;
const BG_FS = `#version 300 es
precision highp float;
in vec2 vP; uniform vec3 top, bottom; out vec4 o;
void main() { float t = smoothstep(0.0, 1.0, vP.y); vec3 c = mix(bottom, top, t); c += (fract(sin(dot(gl_FragCoord.xy, vec2(12.9898, 78.233))) * 43758.5453) - 0.5) / 255.0; o = vec4(c, 1.0); }`;
const OUTLINE_FS = `#version 300 es
precision highp float;
in vec2 vP; uniform sampler2D mask; uniform vec2 px; uniform vec3 selCol, actCol; uniform float width; out vec4 o;
void main() {
  vec2 m0 = texture(mask, vP).rg;
  float sel = 0.0, act = 0.0;
  for (int i = 0; i < 12; i++) {
    float a = float(i) * 0.5235988;
    vec2 m = texture(mask, vP + vec2(cos(a), sin(a)) * px * width).rg;
    sel = max(sel, m.r); act = max(act, m.g);
  }
  float inside = max(m0.r, m0.g);
  float edge = max(sel, act) * (1.0 - inside);
  if (edge < 0.01) discard;
  o = vec4(act > 0.5 && m0.g < 0.5 ? actCol : selCol, edge);
}`;
// Infinite grid on a plane spanned by U and V, fading with distance.
const GRID_VS = `#version 300 es
in vec3 pos;
uniform mat4 vp; uniform vec3 center, U, V; uniform float extent;
out vec3 vW;
void main() { vec3 w = center + U * pos.x * extent + V * pos.z * extent; vW = w; gl_Position = vp * vec4(w, 1.0); }`;
const GRID_FS = `#version 300 es
precision highp float;
in vec3 vW;
uniform vec3 eye, U, V, uCol, vCol, lineCol; uniform float scale, fade, blend, ortho; uniform vec3 viewDir;
out vec4 o;
float lines(vec2 p, float s) { vec2 c = p / s; vec2 d = fwidth(c); vec2 g = abs(fract(c - 0.5) - 0.5) / max(d, vec2(1e-6)); return 1.0 - min(min(g.x, g.y), 1.0); }
void main() {
  vec2 p = vec2(dot(vW, U), dot(vW, V));
  float a = lines(p, scale) * 0.22 * (1.0 - blend) + lines(p, scale * 10.0) * mix(0.22, 0.4, 1.0 - blend) + lines(p, scale * 100.0) * 0.4 * blend;
  vec3 col = lineCol;
  vec2 d = fwidth(p) * 1.4;
  float onU = 1.0 - min(abs(p.y) / max(d.y, 1e-6), 1.0);
  float onV = 1.0 - min(abs(p.x) / max(d.x, 1e-6), 1.0);
  if (onU > 0.0) { col = mix(col, uCol, onU); a = max(a, onU * 0.85); }
  if (onV > 0.0) { col = mix(col, vCol, onV); a = max(a, onV * 0.85); }
  float dist = length(vW - eye);
  a *= 1.0 - smoothstep(fade * 0.25, fade, ortho > 0.5 ? 0.0 : dist);
  vec3 nrm = normalize(cross(U, V));
  float graze = abs(dot(normalize(eye - vW), nrm));
  if (ortho < 0.5) a *= smoothstep(0.0, 0.12, graze);
  if (a < 0.004) discard;
  o = vec4(col, a);
}`;

let progMesh, progLine, progBg, progOutline, progGrid;

function program(vs, fs) {
  const sh = (t, src) => { const s = gl.createShader(t); gl.shaderSource(s, src); gl.compileShader(s); if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s)); return s; };
  const p = gl.createProgram();
  gl.attachShader(p, sh(gl.VERTEX_SHADER, vs));
  gl.attachShader(p, sh(gl.FRAGMENT_SHADER, fs));
  gl.bindAttribLocation(p, 0, "pos");
  gl.bindAttribLocation(p, 1, "nrm");
  gl.bindAttribLocation(p, 2, "uv");
  gl.bindAttribLocation(p, 3, "col");
  gl.bindAttribLocation(p, 4, "bary");
  gl.linkProgram(p);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
  const u = new Proxy({}, { get: (t, k) => (t[k] ??= gl.getUniformLocation(p, k)) });
  return { p, u };
}

function buffer(data, loc, size) {
  const b = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, b);
  gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
  gl.enableVertexAttribArray(loc);
  gl.vertexAttribPointer(loc, size, gl.FLOAT, false, 0, 0);
  return b;
}

function uploadMesh(id, pos, nrm, uv, mat, edge) {
  const old = meshes.get(id);
  if (old) freeMesh(old);
  // Group triangles by material so each material draws once.
  const tris = mat.length;
  const order = [...Array(tris).keys()].sort((a, b) => mat[a] - mat[b]);
  const P = new Float32Array(tris * 9), N = new Float32Array(tris * 9), U = new Float32Array(tris * 6), B = new Float32Array(tris * 9);
  const byMat = [];
  order.forEach((t, i) => {
    P.set(pos.subarray(t * 9, t * 9 + 9), i * 9);
    N.set(nrm.subarray(t * 9, t * 9 + 9), i * 9);
    U.set(uv.subarray(t * 6, t * 6 + 6), i * 6);
    // Barycentric corners; a diagonal (not a polygon edge) never shows as wire.
    const bits = edge ? edge[t] : 7;
    for (let k = 0; k < 3; k++) {
      for (let j = 0; j < 3; j++) {
        // Edge k (corner k -> k+1) is opposite corner (k + 2) % 3.
        // edge whose opposite corner is j
        const opposite = (j + 1) % 3;
        const real = bits & (1 << opposite);
        B[i * 9 + k * 3 + j] = j === k ? 1 : real ? 0 : 1;
      }
    }
    const m = mat[t];
    if (!byMat.length || byMat[byMat.length - 1].mat !== m) byMat.push({ mat: m, start: i * 3, count: 0 });
    byMat[byMat.length - 1].count += 3;
  });
  const vao = gl.createVertexArray();
  gl.bindVertexArray(vao);
  const bufs = [buffer(P, 0, 3), buffer(N, 1, 3), buffer(U, 2, 2), buffer(B, 4, 3)];
  gl.bindVertexArray(null);
  meshes.set(id, { vao, bufs, byMat, tris: pos, count: tris * 3 });
}

function freeMesh(m) {
  gl.deleteVertexArray(m.vao);
  for (const b of m.bufs) gl.deleteBuffer(b);
}

async function loadTexture(i, bytes, mime) {
  try {
    const bmp = await createImageBitmap(new Blob([bytes], { type: mime || "image/png" }));
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, bmp);
    gl.generateMipmap(gl.TEXTURE_2D);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.REPEAT);
    const aniso = gl.getExtension("EXT_texture_filter_anisotropic");
    if (aniso) gl.texParameterf(gl.TEXTURE_2D, aniso.TEXTURE_MAX_ANISOTROPY_EXT, 8);
    if (textures.has(i)) gl.deleteTexture(textures.get(i).tex);
    textures.set(i, { tex });
    draw();
  } catch (e) { console.warn("texture", e); }
}

function lineVao(points, colors) {
  const vao = gl.createVertexArray();
  gl.bindVertexArray(vao);
  const b = [buffer(points, 0, 3), buffer(colors, 3, 4)];
  gl.bindVertexArray(null);
  return { vao, b, n: points.length / 3 };
}

function freeLines(l) {
  if (!l) return;
  gl.deleteVertexArray(l.vao);
  l.b.forEach((x) => gl.deleteBuffer(x));
}

const SEL = [1.0, 0.55, 0.1, 1], UNSEL = [0.05, 0.05, 0.06, 1], SEAM = [0.95, 0.2, 0.2, 1];

function makeCage(sec) {
  if (cage) { freeLines(cage.lines); freeLines(cage.points); freeLines(cage.faces); }
  const verts = sec["cage.verts"], vflag = sec["cage.vflag"], edges = sec["cage.edges"], eflag = sec["cage.eflag"], tris = sec["cage.tris"], triface = sec["cage.triface"], fflag = sec["cage.fflag"];
  const lp = new Float32Array(edges.length * 3), lc = new Float32Array(edges.length * 4);
  for (let e = 0; e < edges.length / 2; e++) {
    for (let k = 0; k < 2; k++) lp.set(verts.subarray(edges[e * 2 + k] * 3, edges[e * 2 + k] * 3 + 3), (e * 2 + k) * 3);
    const c = eflag[e] & 1 ? SEL : eflag[e] & 2 ? SEAM : UNSEL;
    lc.set(c, e * 8); lc.set(c, e * 8 + 4);
  }
  const vc = new Float32Array((verts.length / 3) * 4);
  for (let v = 0; v < verts.length / 3; v++) vc.set(vflag[v] ? SEL : [0, 0, 0, 1], v * 4);
  const fp = [], fc = [];
  for (let t = 0; t < triface.length; t++) {
    if (!fflag[triface[t]]) continue;
    for (let k = 0; k < 3; k++) { fp.push(verts[tris[t * 3 + k] * 3], verts[tris[t * 3 + k] * 3 + 1], verts[tris[t * 3 + k] * 3 + 2]); fc.push(1, 0.55, 0.1, 0.25); }
  }
  return { verts, vflag, edges, eflag, tris, triface, fflag, lines: lineVao(lp, lc), points: lineVao(verts, vc), faces: fp.length ? lineVao(new Float32Array(fp), new Float32Array(fc)) : null };
}

// --- camera -------------------------------------------------------------------------------
const cam = Object.assign({ target: [0, 0, 0], dist: 11, yaw: 0.7, pitch: 0.45, ortho: false, fov: 50 }, store("model:cam", {}));
const saveCam = debounce(() => save("model:cam", cam), 500);
// The named view the camera is in ("Front", "Top"…) or null for a user view.
let viewName = null;

function eye() {
  const cp = Math.cos(cam.pitch), sp = Math.sin(cam.pitch);
  return [cam.target[0] + cam.dist * cp * Math.sin(cam.yaw), cam.target[1] + cam.dist * sp, cam.target[2] + cam.dist * cp * Math.cos(cam.yaw)];
}

const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const addv = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const mul = (a, k) => [a[0] * k, a[1] * k, a[2] * k];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const len = (a) => Math.hypot(a[0], a[1], a[2]);
const norm = (a) => { const l = len(a) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };

function basis() {
  const e = eye(), f = norm(sub(cam.target, e));
  // Straight up or down: keep the screen's up toward the far side, as orbiting does.
  const up = Math.abs(f[1]) > 0.999 ? mul([-Math.sin(cam.yaw), 0, -Math.cos(cam.yaw)], -Math.sign(f[1])) : [0, 1, 0];
  const s = norm(cross(f, up)), u = cross(s, f);
  return { e, f, s, u };
}

function viewMatrix() {
  const { e, f, s, u } = basis();
  return [s[0], u[0], -f[0], 0, s[1], u[1], -f[1], 0, s[2], u[2], -f[2], 0, -dot(s, e), -dot(u, e), dot(f, e), 1];
}

function projMatrix() {
  const a = canvas.width / canvas.height;
  if (cam.ortho) {
    const h = cam.dist * Math.tan((cam.fov * Math.PI) / 360), w = h * a, n = -cam.dist * 100, f = cam.dist * 100;
    return [1 / w, 0, 0, 0, 0, 1 / h, 0, 0, 0, 0, -2 / (f - n), 0, 0, 0, -(f + n) / (f - n), 1];
  }
  const f = 1 / Math.tan((cam.fov * Math.PI) / 360), n = Math.max(0.01, cam.dist * 0.01), fa = cam.dist * 200;
  return [f / a, 0, 0, 0, 0, f, 0, 0, 0, 0, (fa + n) / (n - fa), -1, 0, 0, (2 * fa * n) / (n - fa), 0];
}

function mat4mul(a, b) {
  const o = new Array(16).fill(0);
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) for (let k = 0; k < 4; k++) o[c * 4 + r] += a[k * 4 + r] * b[c * 4 + k];
  return o;
}

function xform(m, p) {
  return [m[0] * p[0] + m[4] * p[1] + m[8] * p[2] + m[12], m[1] * p[0] + m[5] * p[1] + m[9] * p[2] + m[13], m[2] * p[0] + m[6] * p[1] + m[10] * p[2] + m[14]];
}

// World point -> CSS pixel coordinates (and depth).
function project(p, vp = mat4mul(projMatrix(), viewMatrix())) {
  const x = vp[0] * p[0] + vp[4] * p[1] + vp[8] * p[2] + vp[12];
  const y = vp[1] * p[0] + vp[5] * p[1] + vp[9] * p[2] + vp[13];
  const w = vp[3] * p[0] + vp[7] * p[1] + vp[11] * p[2] + vp[15];
  const W = canvas.clientWidth, H = canvas.clientHeight;
  return { x: ((x / w + 1) / 2) * W, y: ((1 - y / w) / 2) * H, w };
}

// Ray from CSS pixel.
function ray(px, py) {
  const W = canvas.clientWidth, H = canvas.clientHeight;
  const nx = (px / W) * 2 - 1, ny = 1 - (py / H) * 2;
  const { e, f, s, u } = basis();
  const a = canvas.width / canvas.height, t = Math.tan((cam.fov * Math.PI) / 360);
  if (cam.ortho) {
    const h = cam.dist * t;
    return { o: addv(addv(addv(e, mul(f, -cam.dist * 50)), mul(s, nx * h * a)), mul(u, ny * h)), d: f };
  }
  return { o: e, d: norm(addv(addv(f, mul(s, nx * t * a)), mul(u, ny * t))) };
}

// Paints with the sculpting brush until the button is let go. Ctrl digs in; Shift smooths.
function stroke(first) {
  let latest = first, busy = false, started = false, done = false;
  const dab = async () => {
    if (busy || done) return;
    busy = true;
    const e = latest, r = canvas.getBoundingClientRect();
    const x = e.clientX - r.left, y = e.clientY - r.top;
    const hit = pickSurface(x, y);
    if (hit) {
      const through = ray(x, y);
      // The brush keeps its size on screen: 60 pixels.
      const args = { brush: e.shiftKey ? "smooth" : ws.brush, origin: through.o, direction: through.d, radius: pixelSize(hit.point) * 60, strength: e.ctrlKey ? -0.4 : 0.4, start: !started, mirror: !!ws.symmetry };
      started = true;
      await call("sculpt", args).catch(() => {});
    }
    busy = false;
    if (latest !== e) dab();
  };
  const move = (e) => { latest = e; dab(); };
  const up = () => {
    done = true;
    first.target.removeEventListener("pointermove", move);
    removeEventListener("pointerup", up);
  };
  first.target.addEventListener("pointermove", move);
  addEventListener("pointerup", up);
  dab();
}

// Path traces what the viewport shows into a PNG file.
async function renderImage() {
  const path = await choose({ mode: "save", title: "Render Image", name: "render.png", filters: [{ name: "PNG", ext: ["png"] }], purpose: "model-render" });
  if (!path) return;
  // A camera object, the active one first, decides the view; without one it is the viewport's.
  const cameras = ws.meta.objects.filter((o) => o.visible && o.game?.camera);
  const shot = (cameras.find((o) => o.id === ws.meta.active) || cameras[0]);
  let { e, f, s, u } = basis();
  if (shot) {
    const m = shot.matrix;
    e = [m[12], m[13], m[14]];
    s = norm([m[0], m[1], m[2]]);
    u = norm([m[4], m[5], m[6]]);
    f = mul(norm([m[8], m[9], m[10]]), -1);
  }
  const width = 1280, height = Math.max(16, Math.min(4096, Math.round((width * canvas.height) / canvas.width)));
  const fov = shot ? shot.game.camera.fov ?? 50 : cam.fov;
  toast("Rendering…");
  await call("render", { path, eye: e, forward: f, right: s, up: u, fov, width, height, samples: 64 });
}

// World units per CSS pixel at a point (for screen-sized gizmos).
function pixelSize(p) {
  const t = Math.tan((cam.fov * Math.PI) / 360);
  const depth = cam.ortho ? cam.dist : Math.max(1e-4, dot(sub(p, eye()), basis().f));
  return (2 * depth * t) / canvas.clientHeight;
}

function rayTri(r, a, b, c) {
  const e1 = sub(b, a), e2 = sub(c, a), p = cross(r.d, e2), det = dot(e1, p);
  if (Math.abs(det) < 1e-12) return null;
  const inv = 1 / det, tv = sub(r.o, a), u = dot(tv, p) * inv;
  if (u < 0 || u > 1) return null;
  const q = cross(tv, e1), v = dot(r.d, q) * inv;
  if (v < 0 || u + v > 1) return null;
  const t = dot(e2, q) * inv;
  return t > 1e-6 ? t : null;
}

// Smoothly move the camera (Blender's smooth view).
let anim = null;
function animateTo(to, ms = 220) {
  const from = { target: [...cam.target], dist: cam.dist, yaw: cam.yaw, pitch: cam.pitch };
  if (to.yaw != null) { let d = to.yaw - from.yaw; d = ((d + Math.PI) % (2 * Math.PI) + 2 * Math.PI) % (2 * Math.PI) - Math.PI; to.yaw = from.yaw + d; }
  const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches || document.documentElement.dataset.motion === "off";
  const t0 = performance.now();
  cancelAnimationFrame(anim);
  const step = (now) => {
    const k = reduce ? 1 : Math.min(1, (now - t0) / ms), e = 1 - Math.pow(1 - k, 3);
    for (const key of ["dist", "yaw", "pitch"]) if (to[key] != null) cam[key] = from[key] + (to[key] - from[key]) * e;
    if (to.target) cam.target = from.target.map((v, i) => v + (to.target[i] - v) * e);
    paint();
    if (k < 1) anim = requestAnimationFrame(step); else { anim = null; saveCam(); }
  };
  anim = requestAnimationFrame(step);
}

// --- drawing ------------------------------------------------------------------------------
// Viewport settings (Blender's shading and overlay popovers).
const view = Object.assign({ grid: true, axes: true, stats: false, wire: false, orient: false, outline: true, cursor: true, color: "material", lighting: "studio", backface: false, text: true }, store("model:view", {}));
const saveView = () => save("model:view", view);

let quadVao = null, gridVao = null;
let maskFbo = null, maskTex = null, maskDepth = null, maskSize = [0, 0];

function ensureMask(w, h) {
  if (maskFbo && maskSize[0] === w && maskSize[1] === h) return;
  if (!maskFbo) { maskFbo = gl.createFramebuffer(); maskTex = gl.createTexture(); maskDepth = gl.createRenderbuffer(); }
  gl.bindTexture(gl.TEXTURE_2D, maskTex);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.bindRenderbuffer(gl.RENDERBUFFER, maskDepth);
  gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT24, w, h);
  gl.bindFramebuffer(gl.FRAMEBUFFER, maskFbo);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, maskTex, 0);
  gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, maskDepth);
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  maskSize = [w, h];
}

// A stable colour per object for "Random" solid colouring.
function objectColor(id) {
  let h = (id * 2654435761) >>> 0;
  const hue = (h % 360) / 360, s = 0.45, l = 0.62;
  const f = (n) => { const k = (n + hue * 12) % 12; return l - s * Math.min(l, 1 - l) * Math.max(-1, Math.min(k - 3, 9 - k, 1)); };
  return [f(0), f(8), f(4), 1];
}

// Grid plane: the floor, or the view plane in an orthographic axis view.
function gridPlane() {
  const { f } = basis();
  if (cam.ortho && Math.abs(f[1]) < 0.02) {
    // Front/back/side: grid on the vertical plane through the target.
    const side = Math.abs(f[0]) > Math.abs(f[2]);
    return side ? { U: [0, 0, 1], V: [0, 1, 0], uCol: [0.33, 0.55, 0.95], vCol: [0.45, 0.8, 0.3] } : { U: [1, 0, 0], V: [0, 1, 0], uCol: [0.9, 0.3, 0.35], vCol: [0.45, 0.8, 0.3] };
  }
  return { U: [1, 0, 0], V: [0, 0, 1], uCol: [0.9, 0.3, 0.35], vCol: [0.33, 0.55, 0.95], floor: true };
}

let frame = 0;
function draw() { if (!frame) frame = requestAnimationFrame(paint); }

function paint() {
  cancelAnimationFrame(frame);
  frame = 0;
  const dpr = devicePixelRatio || 1;
  const W = canvas.clientWidth, H = canvas.clientHeight;
  if (canvas.width !== Math.round(W * dpr) || canvas.height !== Math.round(H * dpr)) { canvas.width = Math.max(1, Math.round(W * dpr)); canvas.height = Math.max(1, Math.round(H * dpr)); }
  gl.viewport(0, 0, canvas.width, canvas.height);
  const dark = document.documentElement.dataset.theme !== "light";
  // Background gradient.
  gl.disable(gl.DEPTH_TEST);
  gl.disable(gl.BLEND);
  gl.useProgram(progBg.p);
  gl.uniform3fv(progBg.u.top, dark ? [0.235, 0.235, 0.245] : [0.68, 0.69, 0.71]);
  gl.uniform3fv(progBg.u.bottom, dark ? [0.16, 0.16, 0.168] : [0.55, 0.56, 0.58]);
  gl.bindVertexArray(quadVao);
  gl.drawArrays(gl.TRIANGLES, 0, 3);
  gl.clear(gl.DEPTH_BUFFER_BIT);
  gl.enable(gl.DEPTH_TEST);
  gl.enable(gl.BLEND);
  gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
  const vm = viewMatrix();
  const vp = mat4mul(projMatrix(), vm);
  const meta = ws.meta;
  emptyState.hidden = !!meta;
  if (!meta) { drawOverlay(); return; }
  // Meshes.
  gl.useProgram(progMesh.p);
  gl.uniformMatrix4fv(progMesh.u.vp, false, vp);
  gl.uniformMatrix4fv(progMesh.u.view, false, vm);
  gl.uniform3fv(progMesh.u.eye, eye());
  gl.uniform3fv(progMesh.u.sky, [0.5, 0.58, 0.72]);
  gl.uniform3fv(progMesh.u.ground, [0.16, 0.145, 0.13]);
  gl.uniform3fv(progMesh.u.wireColor, dark ? [0.02, 0.02, 0.03] : [0.05, 0.05, 0.06]);
  const wire = ws.shading === "wire";
  const xray = ws.xray || wire;
  if (view.backface) gl.enable(gl.CULL_FACE); else gl.disable(gl.CULL_FACE);
  for (const o of meta.objects) {
    const m = meshes.get(o.id);
    if (!m || !o.visible) continue;
    gl.uniformMatrix4fv(progMesh.u.model, false, o.matrix);
    gl.bindVertexArray(m.vao);
    const selected = !meta.editing && meta.selected.includes(o.id);
    const editingThis = meta.editing && o.id === meta.active;
    gl.uniform1f(progMesh.u.alpha, xray ? 0.4 : 1);
    gl.depthMask(!xray);
    gl.uniform1f(progMesh.u.wire, view.wire && !editingThis && !wire ? 0.75 : 0);
    gl.uniform3fv(progMesh.u.wireColor, selected ? (o.id === meta.active ? [1, 0.67, 0.25] : [0.95, 0.45, 0.1]) : dark ? [0.04, 0.04, 0.05] : [0.1, 0.1, 0.12]);
    for (const g of m.byMat) {
      if (wire) { wireDraw(g); continue; }
      const mat = meta.materials[g.mat] || meta.materials[0];
      let mode = ws.shading === "material" ? SHADE_MATERIAL : SHADE_SOLID;
      if (view.orient) mode = SHADE_ORIENT;
      let col = mat.color;
      if (mode === SHADE_SOLID) col = view.color === "object" ? objectColor(o.id) : view.color === "single" ? [0.8, 0.8, 0.8, 1] : mat.color;
      gl.uniform1i(progMesh.u.mode, mode);
      gl.uniform4fv(progMesh.u.color, col);
      gl.uniform3fv(progMesh.u.emissive, mat.emissive);
      gl.uniform1f(progMesh.u.metallic, mat.metallic);
      gl.uniform1f(progMesh.u.roughness, mat.roughness);
      const t = textures.get(g.mat);
      const useTex = t && (ws.shading === "material" || view.color === "texture");
      gl.uniform1i(progMesh.u.useTex, useTex ? 1 : 0);
      if (useTex) { gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, t.tex); gl.uniform1i(progMesh.u.tex, 0); }
      gl.drawArrays(gl.TRIANGLES, g.start, g.count);
    }
    gl.depthMask(true);
  }
  gl.disable(gl.CULL_FACE);
  gl.bindVertexArray(null);
  // Grid.
  if (view.grid) {
    const plane = gridPlane();
    const level = Math.pow(10, Math.floor(Math.log10(Math.max(1e-3, cam.dist / 8))));
    const blend = Math.min(1, Math.max(0, Math.log10(cam.dist / 8) - Math.floor(Math.log10(cam.dist / 8))));
    gl.useProgram(progGrid.p);
    gl.uniformMatrix4fv(progGrid.u.vp, false, vp);
    const c = plane.floor ? [cam.target[0], 0, cam.target[2]] : cam.target;
    gl.uniform3fv(progGrid.u.center, c);
    gl.uniform3fv(progGrid.u.U, plane.U);
    gl.uniform3fv(progGrid.u.V, plane.V);
    gl.uniform3fv(progGrid.u.uCol, view.axes ? plane.uCol : dark ? [0.4, 0.4, 0.4] : [0.3, 0.3, 0.3]);
    gl.uniform3fv(progGrid.u.vCol, view.axes ? plane.vCol : dark ? [0.4, 0.4, 0.4] : [0.3, 0.3, 0.3]);
    gl.uniform3fv(progGrid.u.lineCol, dark ? [0.55, 0.55, 0.57] : [0.32, 0.32, 0.34]);
    gl.uniform3fv(progGrid.u.eye, eye());
    gl.uniform1f(progGrid.u.extent, cam.dist * (cam.ortho ? 4 : 60));
    gl.uniform1f(progGrid.u.scale, level);
    gl.uniform1f(progGrid.u.blend, blend);
    gl.uniform1f(progGrid.u.fade, cam.dist * 12);
    gl.uniform1f(progGrid.u.ortho, cam.ortho ? 1 : 0);
    gl.depthMask(false);
    gl.bindVertexArray(gridVao);
    gl.drawArrays(gl.TRIANGLES, 0, 6);
    gl.depthMask(true);
  }
  // Selection outline (object mode), like Blender's.
  if (!meta.editing && view.outline && meta.selected.length && !wire) drawOutline(vp);
  // Edit cage.
  gl.useProgram(progLine.p);
  gl.uniformMatrix4fv(progLine.u.vp, false, vp);
  gl.uniform1i(progLine.u.round_, 0);
  if (meta.editing && cage) {
    const o = meta.objects.find((x) => x.id === meta.active);
    if (o) {
      gl.uniformMatrix4fv(progLine.u.model, false, o.matrix);
      if (cage.faces) { gl.bindVertexArray(cage.faces.vao); gl.drawArrays(gl.TRIANGLES, 0, cage.faces.n); }
      if (xray) gl.disable(gl.DEPTH_TEST);
      gl.bindVertexArray(cage.lines.vao);
      gl.drawArrays(gl.LINES, 0, cage.lines.n);
      if (meta.select_mode === "vert") {
        gl.uniform1f(progLine.u.psize, 6 * (devicePixelRatio || 1));
        gl.uniform1i(progLine.u.round_, 1);
        gl.bindVertexArray(cage.points.vao);
        gl.drawArrays(gl.POINTS, 0, cage.points.n);
      }
      gl.enable(gl.DEPTH_TEST);
    }
  }
  gl.bindVertexArray(null);
  drawOverlay();
}

// Wireframe shading: polygon edges only, seen through the mesh.
function wireDraw(g) {
  gl.depthMask(false);
  gl.uniform1i(progMesh.u.mode, 4);
  gl.drawArrays(gl.TRIANGLES, g.start, g.count);
}

function drawOutline(vp) {
  const meta = ws.meta;
  ensureMask(canvas.width, canvas.height);
  // The mask texture must not be bound while drawing into it.
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, null);
  gl.bindFramebuffer(gl.FRAMEBUFFER, maskFbo);
  gl.viewport(0, 0, canvas.width, canvas.height);
  gl.clearColor(0, 0, 0, 0);
  gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
  gl.disable(gl.BLEND);
  gl.useProgram(progMesh.p);
  gl.uniformMatrix4fv(progMesh.u.vp, false, vp);
  gl.uniform1i(progMesh.u.mode, SHADE_FLAT);
  gl.uniform1f(progMesh.u.wire, 0);
  gl.uniform1f(progMesh.u.alpha, 1);
  gl.uniform1i(progMesh.u.useTex, 0);
  for (const o of meta.objects) {
    const m = meshes.get(o.id);
    if (!m || !o.visible || !meta.selected.includes(o.id)) continue;
    gl.uniformMatrix4fv(progMesh.u.model, false, o.matrix);
    gl.uniform4fv(progMesh.u.color, o.id === meta.active ? [1, 1, 0, 1] : [1, 0, 0, 1]);
    gl.bindVertexArray(m.vao);
    gl.drawArrays(gl.TRIANGLES, 0, m.count);
  }
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  gl.viewport(0, 0, canvas.width, canvas.height);
  gl.enable(gl.BLEND);
  gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
  gl.disable(gl.DEPTH_TEST);
  gl.useProgram(progOutline.p);
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, maskTex);
  gl.uniform1i(progOutline.u.mask, 0);
  gl.uniform2f(progOutline.u.px, 1 / canvas.width, 1 / canvas.height);
  gl.uniform1f(progOutline.u.width, Math.max(1.5, 1.6 * (devicePixelRatio || 1)));
  gl.uniform3fv(progOutline.u.selCol, [0.93, 0.45, 0.08]);
  gl.uniform3fv(progOutline.u.actCol, [1.0, 0.68, 0.25]);
  gl.bindVertexArray(quadVao);
  gl.drawArrays(gl.TRIANGLES, 0, 3);
  gl.bindTexture(gl.TEXTURE_2D, null);
  gl.enable(gl.DEPTH_TEST);
}

// --- overlay (2D): navigation gizmo, transform gizmo, 3D cursor, text -------------------------
const AXES = [["X", [1, 0, 0], "#ff3352", "#ff6680"], ["Y", [0, 1, 0], "#8bdc00", "#a8e84d"], ["Z", [0, 0, 1], "#2890ff", "#5ca9ff"]];
let navHover = null;

function navGizmo(g, W) {
  const vm = viewMatrix();
  const cx = W - 62, cy = 108, R = 40;
  const proj = (v) => ({ x: vm[0] * v[0] + vm[4] * v[1] + vm[8] * v[2], y: vm[1] * v[0] + vm[5] * v[1] + vm[9] * v[2], z: vm[2] * v[0] + vm[6] * v[1] + vm[10] * v[2] });
  const items = [];
  for (const [n, v, c, light] of AXES) {
    const p = proj(v);
    items.push({ n, neg: false, c, light, ...p });
    const q = proj(mul(v, -1));
    items.push({ n, neg: true, c, light, ...q });
  }
  items.sort((a, b) => a.z - b.z);
  if (navHover && navHover.ball) { g.fillStyle = "rgba(255,255,255,0.12)"; g.beginPath(); g.arc(cx, cy, R + 12, 0, Math.PI * 2); g.fill(); }
  const hits = [];
  for (const it of items) {
    const x = cx + it.x * R, y = cy - it.y * R, r = it.neg ? 7.5 : 9;
    if (!it.neg) { g.strokeStyle = it.c; g.lineWidth = 2; g.beginPath(); g.moveTo(cx, cy); g.lineTo(x, y); g.stroke(); }
    const hov = navHover && navHover.n === it.n && navHover.neg === it.neg;
    g.beginPath(); g.arc(x, y, r, 0, Math.PI * 2);
    if (it.neg) { g.fillStyle = hov ? it.light : it.c + "55"; g.fill(); g.strokeStyle = it.c; g.lineWidth = 1.2; g.stroke(); }
    else { g.fillStyle = hov ? it.light : it.c; g.fill(); }
    if (!it.neg || hov) { g.fillStyle = it.neg ? "#fff" : "#151515"; g.font = "600 10px -apple-system, Cascade Sans, sans-serif"; g.textAlign = "center"; g.fillText((it.neg ? "-" : "") + it.n, x, y + 3.5); }
    hits.push({ x, y, r, n: it.n, neg: it.neg });
  }
  // Buttons under the ball: zoom, pan, perspective/orthographic.
  const buttons = [["zoom", "M"], ["pan", "P"], ["persp", cam.ortho ? "O" : "P"]];
  const bx = cx, by0 = cy + R + 30;
  const btns = buttons.map(([id], i) => ({ id, x: bx, y: by0 + i * 30, r: 12 }));
  for (const b of btns) {
    const hov = navHover && navHover.button === b.id;
    g.fillStyle = hov ? "rgba(255,255,255,0.22)" : "rgba(0,0,0,0.28)";
    g.beginPath(); g.arc(b.x, b.y, b.r, 0, Math.PI * 2); g.fill();
    g.strokeStyle = "rgba(255,255,255,0.85)"; g.fillStyle = "rgba(255,255,255,0.85)"; g.lineWidth = 1.4;
    if (b.id === "zoom") { g.beginPath(); g.arc(b.x - 1.5, b.y - 1.5, 4.5, 0, Math.PI * 2); g.moveTo(b.x + 1.8, b.y + 1.8); g.lineTo(b.x + 5.5, b.y + 5.5); g.moveTo(b.x - 4, b.y - 1.5); g.lineTo(b.x + 1, b.y - 1.5); g.moveTo(b.x - 1.5, b.y - 4); g.lineTo(b.x - 1.5, b.y + 1); g.stroke(); }
    else if (b.id === "pan") { g.beginPath(); for (const [dx, dy] of [[0, -1], [0, 1], [-1, 0], [1, 0]]) { g.moveTo(b.x, b.y); g.lineTo(b.x + dx * 6, b.y + dy * 6); } g.stroke(); g.beginPath(); for (const [dx, dy] of [[0, -1], [0, 1], [-1, 0], [1, 0]]) { const tx = b.x + dx * 6, ty = b.y + dy * 6; g.moveTo(tx + dy * 2.5 - dx * 2.5, ty - dx * 2.5 - dy * 2.5); g.lineTo(tx, ty); g.lineTo(tx - dy * 2.5 - dx * 2.5, ty + dx * 2.5 - dy * 2.5); } g.stroke(); }
    else {
      if (cam.ortho) { g.strokeRect(b.x - 5, b.y - 5, 10, 10); g.beginPath(); g.moveTo(b.x - 5, b.y); g.lineTo(b.x + 5, b.y); g.moveTo(b.x, b.y - 5); g.lineTo(b.x, b.y + 5); g.stroke(); }
      else { g.beginPath(); g.moveTo(b.x - 6, b.y + 4); g.lineTo(b.x - 3, b.y - 4); g.lineTo(b.x + 3, b.y - 4); g.lineTo(b.x + 6, b.y + 4); g.closePath(); g.stroke(); }
    }
  }
  overlay.gizmo = { cx, cy, R, hits, btns };
}

// Transform gizmo for the Move / Rotate / Scale / Transform tools.
function gizmoParts() {
  const m = ws.meta;
  if (!m || modal || !["grab", "rotate", "scale", "transform"].includes(ws.tool)) return null;
  const p = pivot();
  if (!p) return null;
  const vp = mat4mul(projMatrix(), viewMatrix());
  const c = project(p, vp);
  if (c.w <= 0) return null;
  const size = pixelSize(p) * 78;
  const parts = [];
  const tool = ws.tool;
  AXES.forEach(([n, v, col, light], i) => {
    const tip = project(addv(p, mul(v, size)), vp);
    if (tool === "grab" || tool === "transform") parts.push({ kind: "move", axis: v, n, col, light, a: c, b: tip });
    if (tool === "scale" || tool === "transform") {
      const s = project(addv(p, mul(v, size * (tool === "transform" ? 0.62 : 1))), vp);
      parts.push({ kind: "scale", axis: v, n, col, light, a: c, b: s, box: true });
    }
    if (tool === "rotate" || tool === "transform") {
      // Plane handles (move along two axes).
      const u = AXES[(i + 1) % 3][1], w = AXES[(i + 2) % 3][1];
      const ring = [];
      for (let k = 0; k <= 64; k++) { const t = (k / 64) * Math.PI * 2; ring.push(project(addv(p, addv(mul(u, Math.cos(t) * size * 0.85), mul(w, Math.sin(t) * size * 0.85))), vp)); }
      parts.push({ kind: "rotate", axis: v, n, col, light, ring, center: p });
    }
    if (tool === "grab") {
      const u = AXES[(i + 1) % 3][1], w = AXES[(i + 2) % 3][1];
      const q = [0.25, 0.4].flatMap((a) => [0.25, 0.4].map((b) => project(addv(p, addv(mul(u, a * size), mul(w, b * size))), vp)));
      parts.push({ kind: "plane", axis: v, n, col, light, quad: [q[0], q[1], q[3], q[2]] });
    }
  });
  if (tool !== "rotate") parts.push({ kind: tool === "scale" ? "scaleAll" : "moveView", center: c, col: "#ffffff", light: "#ffffff" });
  else {
    const { s, u } = basis();
    const ring = [];
    for (let k = 0; k <= 64; k++) { const t = (k / 64) * Math.PI * 2; ring.push(project(addv(p, addv(mul(s, Math.cos(t) * size * 1.05), mul(u, Math.sin(t) * size * 1.05))), vp)); }
    parts.push({ kind: "rotateView", axis: null, ring, col: "#ffffff", light: "#ffffff", center: p });
  }
  return parts;
}

let gizmoHover = null;

function drawGizmo(g) {
  const parts = gizmoParts();
  overlay.tgizmo = parts;
  if (!parts) return;
  for (const part of parts) {
    const hov = gizmoHover === part.kind + part.n;
    const col = hov ? part.light : part.col;
    g.strokeStyle = col; g.fillStyle = col; g.lineWidth = hov ? 3 : 2;
    if (part.kind === "move" || part.kind === "scale") {
      g.beginPath(); g.moveTo(part.a.x, part.a.y); g.lineTo(part.b.x, part.b.y); g.stroke();
      if (part.box) { g.fillRect(part.b.x - 4.5, part.b.y - 4.5, 9, 9); }
      else {
        const dx = part.b.x - part.a.x, dy = part.b.y - part.a.y, l = Math.hypot(dx, dy) || 1, ux = dx / l, uy = dy / l;
        g.beginPath(); g.moveTo(part.b.x + ux * 12, part.b.y + uy * 12); g.lineTo(part.b.x - uy * 5, part.b.y + ux * 5); g.lineTo(part.b.x + uy * 5, part.b.y - ux * 5); g.closePath(); g.fill();
      }
    } else if (part.kind === "rotate" || part.kind === "rotateView") {
      g.lineWidth = hov ? 3.5 : part.kind === "rotateView" ? 1.4 : 2.2;
      g.beginPath(); part.ring.forEach((q, i) => (i ? g.lineTo(q.x, q.y) : g.moveTo(q.x, q.y))); g.stroke();
    } else if (part.kind === "plane") {
      g.globalAlpha = hov ? 0.85 : 0.55;
      g.beginPath(); part.quad.forEach((q, i) => (i ? g.lineTo(q.x, q.y) : g.moveTo(q.x, q.y))); g.closePath(); g.fill();
      g.globalAlpha = 1;
    } else {
      g.lineWidth = hov ? 2.5 : 1.5;
      g.beginPath(); g.arc(part.center.x, part.center.y, part.kind === "scaleAll" ? 13 : 9, 0, Math.PI * 2); g.stroke();
    }
  }
}

function segDist(px, py, a, b) {
  const vx = b.x - a.x, vy = b.y - a.y, l2 = vx * vx + vy * vy || 1;
  const t = clamp(((px - a.x) * vx + (py - a.y) * vy) / l2, 0, 1);
  return Math.hypot(a.x + vx * t - px, a.y + vy * t - py);
}

function pointInPoly(x, y, pts) {
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) if ((pts[i].y > y) !== (pts[j].y > y) && x < ((pts[j].x - pts[i].x) * (y - pts[i].y)) / (pts[j].y - pts[i].y) + pts[i].x) inside = !inside;
  return inside;
}

function gizmoHit(x, y) {
  const parts = overlay.tgizmo;
  if (!parts) return null;
  let best = null, bd = 9;
  for (const part of parts) {
    let d = Infinity;
    if (part.kind === "move" || part.kind === "scale") d = Math.min(segDist(x, y, part.a, part.b), Math.hypot(x - part.b.x, y - part.b.y) - 4);
    else if (part.kind === "rotate" || part.kind === "rotateView") for (let i = 1; i < part.ring.length; i++) d = Math.min(d, segDist(x, y, part.ring[i - 1], part.ring[i]));
    else if (part.kind === "plane") d = pointInPoly(x, y, part.quad) ? 0 : Infinity;
    else d = Math.abs(Math.hypot(x - part.center.x, y - part.center.y) - (part.kind === "scaleAll" ? 13 : 9)) - 2;
    if (d < bd) { bd = d; best = part; }
  }
  return best;
}

function drawCursor(g, vp) {
  if (!view.cursor) return;
  const c = project(cursor3d, vp);
  if (c.w <= 0) return;
  g.lineWidth = 1.5;
  for (let i = 0; i < 8; i++) {
    g.strokeStyle = i % 2 ? "#ffffff" : "#e8303a";
    g.beginPath(); g.arc(c.x, c.y, 9, (i * Math.PI) / 4, ((i + 1) * Math.PI) / 4); g.stroke();
  }
  g.strokeStyle = "rgba(0,0,0,0.75)"; g.lineWidth = 1;
  g.beginPath();
  for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) { g.moveTo(c.x + dx * 4, c.y + dy * 4); g.lineTo(c.x + dx * 15, c.y + dy * 15); }
  g.stroke();
}

function drawText(g) {
  const m = ws.meta;
  if (!view.text) return;
  g.font = "500 12px -apple-system, Cascade Sans, sans-serif";
  g.textAlign = "left";
  g.fillStyle = "rgba(235,235,240,0.92)";
  g.shadowColor = "rgba(0,0,0,0.6)"; g.shadowBlur = 3;
  const projName = cam.ortho ? "Orthographic" : "Perspective";
  g.fillText((viewName || "User") + " " + projName, 14, 62);
  if (m) {
    const act = m.objects.find((o) => o.id === m.active);
    g.fillStyle = "rgba(235,235,240,0.75)";
    g.fillText("(1) Scene" + (act ? " | " + act.name : ""), 14, 79);
    if (view.stats) {
      const vis = m.objects.filter((o) => o.visible);
      const sel = vis.filter((o) => m.selected.includes(o.id));
      const sum = (list, k) => list.reduce((a, o) => a + (o[k] || 0), 0);
      const rows = m.editing && m.selection
        ? [["Objects", `${sel.length}/${vis.length}`], ["Vertices", `${(m.selection.verts || 0).toLocaleString()}/${sum(vis.filter((o) => o.id === m.active), "verts").toLocaleString()}`], ["Faces", `${(m.selection.faces || 0).toLocaleString()}/${sum(vis.filter((o) => o.id === m.active), "faces").toLocaleString()}`]]
        : [["Objects", `${sel.length}/${vis.length}`], ["Vertices", sum(vis, "verts").toLocaleString()], ["Faces", sum(vis, "faces").toLocaleString()], ["Triangles", sum(vis, "tris").toLocaleString()]];
      rows.forEach(([k, v], i) => { g.fillStyle = "rgba(235,235,240,0.7)"; g.fillText(k, 14, 102 + i * 16); g.fillStyle = "rgba(235,235,240,0.95)"; g.fillText(v, 90, 102 + i * 16); });
    }
  }
  g.shadowBlur = 0;
}

function drawOverlay() {
  const g = overlay.getContext("2d");
  const dpr = devicePixelRatio || 1;
  const W = overlay.clientWidth, H = overlay.clientHeight;
  if (overlay.width !== Math.round(W * dpr) || overlay.height !== Math.round(H * dpr)) { overlay.width = Math.round(W * dpr); overlay.height = Math.round(H * dpr); }
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, W, H);
  const vp = mat4mul(projMatrix(), viewMatrix());
  drawText(g);
  if (ws.meta) drawCursor(g, vp);
  if (ws.meta) drawGizmo(g);
  if (ws.meta) drawMarkers(g, vp);
  navGizmo(g, W);
  // Box select.
  if (drag && drag.kind === "box") {
    g.strokeStyle = "#fff"; g.setLineDash([4, 3]); g.lineWidth = 1;
    g.strokeRect(Math.min(drag.x0, drag.x1) + 0.5, Math.min(drag.y0, drag.y1) + 0.5, Math.abs(drag.x1 - drag.x0), Math.abs(drag.y1 - drag.y0));
    g.setLineDash([]);
  }
  // Modal transform guide.
  if (modal) {
    const p = project(modal.pivot, vp);
    g.strokeStyle = "rgba(255,255,255,0.6)"; g.setLineDash([3, 3]); g.lineWidth = 1;
    g.beginPath(); g.moveTo(p.x, p.y); g.lineTo(modal.mx, modal.my); g.stroke(); g.setLineDash([]);
    const axes = modal.axis ? [modal.axis] : modal.plane ? AXES.map((a) => a[1]).filter((a) => dot(a, modal.plane) === 0) : [];
    for (const a of axes) {
      const c = a[0] ? "#ff3352" : a[1] ? "#8bdc00" : "#2890ff";
      const p1 = project(addv(modal.pivot, mul(a, -1000)), vp), p2 = project(addv(modal.pivot, mul(a, 1000)), vp);
      g.strokeStyle = c; g.lineWidth = 1.5; g.beginPath(); g.moveTo(p1.x, p1.y); g.lineTo(p2.x, p2.y); g.stroke();
    }
    if (modal.proportional) {
      const r = modal.proportional.radius / pixelSize(modal.pivot);
      g.strokeStyle = "rgba(255,255,255,0.7)"; g.setLineDash([5, 4]);
      g.beginPath(); g.arc(p.x, p.y, r, 0, Math.PI * 2); g.stroke(); g.setLineDash([]);
    }
  }
  // UV overlay (Edit mode, UV view).
  if (ws.meta && ws.meta.uv_view && uvData) {
    const s = Math.min(260, H - 40), x0 = 12, y0 = H - s - 12;
    g.fillStyle = "rgba(20,20,24,0.85)"; g.fillRect(x0, y0, s, s);
    g.strokeStyle = "rgba(255,255,255,0.15)"; g.strokeRect(x0 + 0.5, y0 + 0.5, s, s);
    const L = uvData.lines;
    for (let i = 0; i < L.length / 4; i++) {
      g.strokeStyle = uvData.lineflag[i] & 1 ? "#ff9f0a" : uvData.lineflag[i] & 2 ? "#ff453a" : "rgba(220,220,220,0.7)";
      g.beginPath(); g.moveTo(x0 + L[i * 4] * s, y0 + (1 - L[i * 4 + 1]) * s); g.lineTo(x0 + L[i * 4 + 2] * s, y0 + (1 - L[i * 4 + 3]) * s); g.stroke();
    }
    g.fillStyle = "rgba(255,255,255,0.6)"; g.font = "11px sans-serif"; g.textAlign = "left"; g.fillText("UV", x0 + 6, y0 + 14);
  }
}

// --- interaction ------------------------------------------------------------------------------
let drag = null, modal = null;
const meta = () => ws.meta;
const activeObj = () => ws.meta && ws.meta.objects.find((o) => o.id === ws.meta.active);
// Blender's 3D cursor: where new objects go and an optional pivot.
let cursor3d = store("model:cursor", [0, 0, 0]);
const setCursor = (p) => { cursor3d = p.map((v) => Math.round(v * 1e5) / 1e5); save("model:cursor", cursor3d); draw(); };
// Snapping (Shift+Tab), proportional editing (O) and the pivot point.
const tools = Object.assign({ snap: false, proportional: false, radius: 1, falloff: "smooth", pivot: "median" }, store("model:tools", {}));
const saveTools = () => save("model:tools", tools);

const isMarker = (o) => o.visible && !o.faces && (o.game?.light || o.game?.camera);

// Lights and cameras have no surface, so they are drawn and picked as marks.
function drawMarkers(g, vp) {
  for (const o of ws.meta.objects.filter(isMarker)) {
    const at = (p) => project(xform(o.matrix, p), vp);
    const c = at([0, 0, 0]);
    if (c.w <= 0) continue;
    g.strokeStyle = ws.meta.selected.includes(o.id) ? "#ffa028" : "#c8c8d0";
    g.lineWidth = 1.5;
    g.beginPath();
    if (o.game.light) {
      g.arc(c.x, c.y, 6, 0, Math.PI * 2);
      for (let i = 0; i < 8; i++) {
        const [dx, dy] = [Math.cos((i * Math.PI) / 4), Math.sin((i * Math.PI) / 4)];
        g.moveTo(c.x + dx * 9, c.y + dy * 9); g.lineTo(c.x + dx * 13, c.y + dy * 13);
      }
    } else {
      const corners = [[-0.5, -0.3], [0.5, -0.3], [0.5, 0.3], [-0.5, 0.3]].map(([x, y]) => at([x, y, -0.8]));
      if (corners.some((p) => p.w <= 0)) continue;
      corners.forEach((p, i) => {
        const next = corners[(i + 1) % 4];
        g.moveTo(c.x, c.y); g.lineTo(p.x, p.y); g.lineTo(next.x, next.y);
      });
    }
    g.stroke();
  }
}

function pickObject(px, py) {
  const vp = mat4mul(projMatrix(), viewMatrix());
  const mark = ws.meta.objects.filter(isMarker).find((o) => {
    const p = project(xform(o.matrix, [0, 0, 0]), vp);
    return p.w > 0 && Math.hypot(p.x - px, p.y - py) < 12;
  });
  if (mark) return mark.id;
  const hit = pickSurface(px, py);
  return hit ? hit.id : null;
}

// Nearest visible surface under the pointer: {id, point}.
function pickSurface(px, py) {
  const r = ray(px, py);
  let best = null, bt = Infinity;
  for (const o of ws.meta.objects) {
    const m = meshes.get(o.id);
    if (!m || !o.visible) continue;
    // Quick reject with the bounding sphere.
    if (o.bounds) {
      const c = xform(o.matrix, mul(addv(o.bounds[0], o.bounds[1]), 0.5));
      const rad = len(sub(xform(o.matrix, o.bounds[1]), xform(o.matrix, o.bounds[0]))) / 2;
      const oc = sub(c, r.o), t = dot(oc, r.d);
      if (dot(oc, oc) - t * t > rad * rad * 1.0001) continue;
    }
    const T = m.tris;
    for (let i = 0; i < T.length; i += 9) {
      const a = xform(o.matrix, [T[i], T[i + 1], T[i + 2]]), b = xform(o.matrix, [T[i + 3], T[i + 4], T[i + 5]]), c = xform(o.matrix, [T[i + 6], T[i + 7], T[i + 8]]);
      const t = rayTri(r, a, b, c);
      if (t != null && t < bt) { bt = t; best = o.id; }
    }
  }
  return best == null ? null : { id: best, point: addv(r.o, mul(r.d, bt)) };
}

function pickElement(px, py) {
  const o = activeObj();
  if (!o || !cage) return null;
  const vp = mat4mul(projMatrix(), viewMatrix());
  const world = (i) => xform(o.matrix, [cage.verts[i * 3], cage.verts[i * 3 + 1], cage.verts[i * 3 + 2]]);
  const mode = ws.meta.select_mode;
  if (mode === "vert") {
    let best = null, bd = 14;
    for (let i = 0; i < cage.verts.length / 3; i++) {
      const p = project(world(i), vp);
      if (p.w <= 0) continue;
      const d = Math.hypot(p.x - px, p.y - py);
      if (d < bd) { bd = d; best = i; }
    }
    return best == null ? null : { verts: [best] };
  }
  if (mode === "edge") {
    let best = null, bd = 10;
    for (let e = 0; e < cage.edges.length / 2; e++) {
      const a = project(world(cage.edges[e * 2]), vp), b = project(world(cage.edges[e * 2 + 1]), vp);
      if (a.w <= 0 || b.w <= 0) continue;
      const d = segDist(px, py, a, b);
      if (d < bd) { bd = d; best = e; }
    }
    return best == null ? null : { edges: [best] };
  }
  const r = ray(px, py);
  let best = null, bt = Infinity;
  for (let t = 0; t < cage.triface.length; t++) {
    const h = rayTri(r, world(cage.tris[t * 3]), world(cage.tris[t * 3 + 1]), world(cage.tris[t * 3 + 2]));
    if (h != null && h < bt) { bt = h; best = cage.triface[t]; }
  }
  return best == null ? null : { faces: [best] };
}

function boxSelect(x0, y0, x1, y1, how) {
  const [ax, bx, ay, by] = [Math.min(x0, x1), Math.max(x0, x1), Math.min(y0, y1), Math.max(y0, y1)];
  const inside = (p) => p.w > 0 && p.x >= ax && p.x <= bx && p.y >= ay && p.y <= by;
  const vp = mat4mul(projMatrix(), viewMatrix());
  if (!ws.meta.editing) {
    // An object is picked when any of its corners or its centre is inside.
    const ids = ws.meta.objects.filter((o) => {
      if (!o.visible || !o.bounds) return false;
      const [lo, hi] = o.bounds;
      const pts = [mul(addv(lo, hi), 0.5)];
      for (let i = 0; i < 8; i++) pts.push([i & 1 ? hi[0] : lo[0], i & 2 ? hi[1] : lo[1], i & 4 ? hi[2] : lo[2]]);
      return pts.some((p) => inside(project(xform(o.matrix, p), vp)));
    }).map((o) => o.id);
    return call("select", { ids, how });
  }
  const o = activeObj();
  const world = (i) => xform(o.matrix, [cage.verts[i * 3], cage.verts[i * 3 + 1], cage.verts[i * 3 + 2]]);
  const mode = ws.meta.select_mode;
  const vin = [];
  for (let i = 0; i < cage.verts.length / 3; i++) if (inside(project(world(i), vp))) vin.push(i);
  const set = new Set(vin);
  if (mode === "vert") return call("select", { verts: vin, how });
  if (mode === "edge") {
    const edges = [];
    for (let e = 0; e < cage.edges.length / 2; e++) if (set.has(cage.edges[e * 2]) && set.has(cage.edges[e * 2 + 1])) edges.push(e);
    return call("select", { edges, how });
  }
  const faces = new Set();
  const partial = new Set();
  for (let t = 0; t < cage.triface.length; t++) {
    const f = cage.triface[t];
    const all = [0, 1, 2].every((k) => set.has(cage.tris[t * 3 + k]));
    if (all) faces.add(f); else partial.add(f);
  }
  return call("select", { faces: [...faces].filter((f) => !partial.has(f)), how });
}

function pivot() {
  const m = ws.meta;
  if (!m) return null;
  const hasSel = m.editing ? !!(m.selection && m.selection.verts) : m.selected.length > 0;
  if (!hasSel) return null;
  if (tools.pivot === "cursor") return [...cursor3d];
  if (m.editing) return m.selection.center;
  const sel = m.objects.filter((o) => m.selected.includes(o.id));
  if (tools.pivot === "active") { const a = activeObj(); if (a) return a.location; }
  return mul(sel.reduce((a, o) => addv(a, o.location), [0, 0, 0]), 1 / sel.length);
}

// Start a Blender-style modal transform (G / R / S).
function startModal(kind, mx, my, axis = null, extra = {}) {
  if (!ws.meta) return;
  const p = pivot();
  if (!p) return showMessage(ws.meta.editing ? "Select some geometry first" : "Select an object first");
  const r = canvas.getBoundingClientRect();
  modal = { kind, pivot: p, x0: mx ?? r.width / 2 + 60, y0: my ?? r.height / 2, mx: mx ?? r.width / 2 + 60, my: my ?? r.height / 2, axis, plane: null, typed: "", ...extra };
  if (mx == null && lastMouse) { modal.x0 = modal.mx = lastMouse.x; modal.y0 = modal.my = lastMouse.y; }
  if (tools.proportional && ws.meta.editing) modal.proportional = { radius: tools.radius, falloff: tools.falloff };
  updateModal();
}

function snapping(e) {
  return tools.snap !== !!(e && e.ctrlKey);
}

function modalArgs() {
  const m = modal;
  const pv = project(m.pivot);
  const typed = m.typed && isFinite(parseFloat(m.typed)) ? parseFloat(m.typed) : null;
  const extra = m.proportional ? { proportional: m.proportional } : {};
  if (m.kind === "move") {
    let v;
    if (m.axis && typed != null) v = mul(m.axis, typed);
    else {
      // Pointer delta -> world on the constraint plane (or the view plane) through the pivot.
      const n = m.plane || (m.axis ? norm(cross(m.axis, cross(sub(eye(), m.pivot), m.axis))) : basis().f);
      const nn = len(n) > 1e-6 ? norm(n) : basis().f;
      const hit = (r) => { const den = dot(r.d, nn); const t = Math.abs(den) < 1e-8 ? 0 : dot(sub(m.pivot, r.o), nn) / den; return addv(r.o, mul(r.d, t)); };
      v = sub(hit(ray(m.mx, m.my)), hit(ray(m.x0, m.y0)));
      if (m.axis) v = mul(m.axis, dot(v, m.axis));
      if (m.plane) v = sub(v, mul(m.plane, dot(v, m.plane)));
      if (m.snap) { const step = m.fine ? 0.1 : Math.pow(10, Math.floor(Math.log10(Math.max(1e-3, cam.dist / 8)))); v = v.map((x) => Math.round(x / step) * step); }
    }
    return { kind: "move", vector: v, pivot: m.pivot, commit: false, ...extra };
  }
  if (m.kind === "rotate") {
    let angle = typed;
    if (angle == null) {
      const a0 = Math.atan2(m.y0 - pv.y, m.x0 - pv.x), a1 = Math.atan2(m.my - pv.y, m.mx - pv.x);
      angle = -((a1 - a0) * 180) / Math.PI;
      if (m.snap) angle = Math.round(angle / (m.fine ? 1 : 5)) * (m.fine ? 1 : 5);
    }
    let axis = m.axis || norm(sub(eye(), m.pivot));
    if (cam.ortho && !m.axis) axis = mul(basis().f, -1);
    // Turning the same way the pointer goes, whichever side the axis faces.
    if (m.axis && dot(m.axis, sub(eye(), m.pivot)) < 0) angle = -angle;
    return { kind: "rotate", angle, axis, pivot: m.pivot, commit: false, ...extra };
  }
  let f = typed;
  if (f == null) {
    f = Math.hypot(m.mx - pv.x, m.my - pv.y) / Math.max(1, Math.hypot(m.x0 - pv.x, m.y0 - pv.y));
    if (m.snap) f = Math.round(f * (m.fine ? 100 : 10)) / (m.fine ? 100 : 10);
  }
  const v = m.axis ? m.axis.map((a) => (a ? f : 1)) : m.plane ? m.plane.map((a) => (a ? 1 : f)) : [f, f, f];
  return { kind: "scale", vector: v, pivot: m.pivot, commit: false, ...extra };
}

function updateModal() {
  const args = modalArgs();
  stream("transform", args);
  const axisName = (a) => (a[0] ? "X" : a[1] ? "Y" : "Z");
  const label = args.kind === "move" ? `D: ${args.vector.map((x) => x.toFixed(4)).join("  ")}` : args.kind === "rotate" ? `Rot: ${args.angle.toFixed(2)}°` : `Scale: ${args.vector.map((x) => x.toFixed(3)).join("  ")}`;
  const along = modal.axis ? `  along global ${axisName(modal.axis)}` : modal.plane ? `  locking global ${axisName(modal.plane)}` : "";
  const prop = modal.proportional ? `  Proportional size: ${modal.proportional.radius.toFixed(3)}` : "";
  ctxRef.status(label + along + (modal.typed ? "  [" + modal.typed + "|]" : "") + prop + "    ⏎/LMB confirm · Esc/RMB cancel · X Y Z axis · ⇧X ⇧Y ⇧Z plane · Ctrl snap" + (modal.proportional ? " · wheel radius" : ""));
  draw();
}

async function endModal(ok) {
  if (!modal) return;
  const args = { ...modalArgs(), commit: true };
  modal = null;
  ctxRef.status("");
  while (busy) await new Promise((r) => setTimeout(r, 5));
  pending = null;
  if (ok) await call("transform", args);
  else await call("transform", { cancel: true });
}

// Proportional radius changes need the weights recomputed: restart the drag.
async function setRadius(r) {
  if (!modal || !modal.proportional) return;
  tools.radius = clamp(r, 1e-4, 1e5);
  saveTools();
  modal.proportional = { ...modal.proportional, radius: tools.radius };
  while (busy) await new Promise((res) => setTimeout(res, 5));
  pending = null;
  await core.call("transform", { cancel: true }).then(apply).catch(() => {});
  if (modal) updateModal();
}

let lastMouse = null;

function navAt(x, y) {
  const gz = overlay.gizmo;
  if (!gz) return null;
  for (const h of [...gz.hits].reverse()) if (Math.hypot(h.x - x, h.y - y) <= h.r + 1) return { n: h.n, neg: h.neg };
  for (const b of gz.btns) if (Math.hypot(b.x - x, b.y - y) <= b.r + 1) return { button: b.id };
  if (Math.hypot(gz.cx - x, gz.cy - y) <= gz.R + 12) return { ball: true };
  return null;
}

function bind(view_) {
  view_.addEventListener("pointermove", (e) => {
    const r = canvas.getBoundingClientRect();
    const x = e.clientX - r.left, y = e.clientY - r.top;
    lastMouse = { x, y };
    if (modal) { modal.mx = x; modal.my = y; modal.snap = snapping(e); modal.fine = e.shiftKey; updateModal(); return; }
    if (!drag) {
      const nh = navAt(x, y);
      const gh = nh ? null : gizmoHit(x, y);
      const key = gh ? gh.kind + gh.n : null;
      if (JSON.stringify(nh) !== JSON.stringify(navHover) || key !== gizmoHover) { navHover = nh; gizmoHover = key; drawOverlay(); }
      canvas.style.cursor = nh ? (nh.button === "pan" ? "move" : nh.button === "zoom" ? "ns-resize" : "pointer") : gh ? "pointer" : "";
      return;
    }
    const dx = e.clientX - drag.lx, dy = e.clientY - drag.ly;
    if (drag.kind === "orbit") {
      if (cam.autoOrtho) { cam.ortho = false; cam.autoOrtho = false; }
      cam.yaw -= dx * 0.008;
      cam.pitch = clamp(cam.pitch + dy * 0.008, -1.5707, 1.5707);
      viewName = null;
    } else if (drag.kind === "pan") {
      const { s, u } = basis();
      const k = (cam.dist * Math.tan((cam.fov * Math.PI) / 360) * 2) / canvas.clientHeight;
      cam.target = addv(cam.target, addv(mul(s, -dx * k), mul(u, dy * k)));
    } else if (drag.kind === "zoom") {
      cam.dist = clamp(cam.dist * Math.exp(dy * 0.01), 0.01, 5000);
    } else if (drag.kind === "box") { drag.x1 = x; drag.y1 = y; }
    else if (drag.kind === "gizmo" && Math.hypot(x - drag.x0, y - drag.y0) > 2) {
      const d = drag;
      drag = null;
      const p = d.part;
      const kind = p.kind === "move" || p.kind === "plane" || p.kind === "moveView" ? "move" : p.kind.startsWith("rotate") ? "rotate" : "scale";
      startModal(kind, d.x0, d.y0, p.kind === "plane" || p.kind === "moveView" || p.kind === "scaleAll" || p.kind === "rotateView" ? null : p.axis, { tweak: true, plane: p.kind === "plane" ? p.axis : null });
      modal.mx = x; modal.my = y; updateModal();
      return;
    } else if (drag.kind === "tweak" && Math.hypot(x - drag.x0, y - drag.y0) > 4) {
      const d = drag;
      drag = null;
      startModal("move", d.x0, d.y0);
      modal.mx = x; modal.my = y; modal.tweak = true;
      updateModal();
      return;
    }
    drag.lx = e.clientX; drag.ly = e.clientY;
    saveCam();
    draw();
  });
  view_.addEventListener("pointerdown", async (e) => {
    view_.focus({ preventScroll: true });
    const r = canvas.getBoundingClientRect();
    const x = e.clientX - r.left, y = e.clientY - r.top;
    if (ws.brush && e.button === 0 && !e.altKey && !modal && !navAt(x, y) && ws.meta && !ws.meta.editing) {
      e.preventDefault();
      view_.setPointerCapture(e.pointerId);
      stroke(e);
      return;
    }
    if (modal) {
      e.preventDefault();
      endModal(e.button === 0);
      return;
    }
    // Navigation gizmo: click an axis to view along it, drag the ball to orbit, drag the buttons.
    const nh = e.button === 0 && navAt(x, y);
    if (nh) {
      view_.setPointerCapture(e.pointerId);
      if (nh.button === "persp") { cam.ortho = !cam.ortho; saveCam(); draw(); return; }
      drag = { kind: nh.button === "zoom" ? "zoom" : nh.button === "pan" ? "pan" : "orbit", lx: e.clientX, ly: e.clientY, nav: nh, x0: x, y0: y };
      return;
    }
    // Shift + right click (or the Cursor tool) places the 3D cursor, on a surface or on the view plane.
    if (ws.meta && ((e.button === 2 && e.shiftKey) || (e.button === 0 && ws.tool === "cursor" && !e.altKey))) {
      const hit = pickSurface(x, y);
      if (hit) setCursor(hit.point);
      else {
        const rr = ray(x, y), n = basis().f, den = dot(rr.d, n);
        const t = Math.abs(den) < 1e-8 ? 0 : dot(sub(cursor3d, rr.o), n) / den;
        setCursor(addv(rr.o, mul(rr.d, t)));
      }
      view_.suppressMenu = e.button === 2;
      return;
    }
    view_.setPointerCapture(e.pointerId);
    if (e.button === 1 || (e.button === 0 && e.altKey)) {
      drag = { kind: e.shiftKey ? "pan" : e.ctrlKey ? "zoom" : "orbit", lx: e.clientX, ly: e.clientY };
      return;
    }
    if (e.button !== 0 || !ws.meta) return;
    const part = gizmoHit(x, y);
    if (part) { drag = { kind: "gizmo", part, x0: x, y0: y }; return; }
    if (ws.meta.editing) {
      const hit = pickElement(x, y);
      if (hit) {
        await call("select", { ...hit, how: e.shiftKey ? "toggle" : "set" });
        if (ws.tool === "move") drag = { kind: "tweak", x0: x, y0: y };
        return;
      }
    } else {
      const id = pickObject(x, y);
      if (id != null) {
        if (!(ws.meta.selected.includes(id) && !e.shiftKey && ws.tool === "move")) await call("select", { ids: [id], how: e.shiftKey ? "toggle" : "set" });
        if (ws.tool === "move") drag = { kind: "tweak", x0: x, y0: y };
        return;
      }
    }
    drag = { kind: "box", x0: x, y0: y, x1: x, y1: y, how: e.shiftKey ? "add" : e.ctrlKey ? "remove" : "set" };
  });
  view_.addEventListener("pointerup", async (e) => {
    const d = drag;
    drag = null;
    if (modal && modal.tweak) { endModal(true); return; }
    if (d && d.nav && d.nav.n && Math.hypot(e.clientX - canvas.getBoundingClientRect().left - d.x0, e.clientY - canvas.getBoundingClientRect().top - d.y0) < 3) {
      // A click (not a drag) on an axis: view along it; again flips to the opposite side.
      const same = viewName === VIEW_FOR[d.nav.n + (d.nav.neg ? "-" : "+")];
      snapView(d.nav.n, same ? !d.nav.neg : d.nav.neg);
      return;
    }
    if (d && d.kind === "gizmo") return;
    if (d && d.kind === "box") {
      if (Math.abs(d.x1 - d.x0) < 3 && Math.abs(d.y1 - d.y0) < 3) { if (d.how === "set") await call("select_all", { action: "none" }); }
      else await boxSelect(d.x0, d.y0, d.x1, d.y1, d.how);
    }
    draw();
  });
  view_.addEventListener("wheel", (e) => {
    e.preventDefault();
    if (modal) { if (modal.proportional) setRadius(tools.radius * Math.exp(e.deltaY * 0.0015)); return; }
    // pinch
    if (e.ctrlKey && !e.deltaMode && Math.abs(e.deltaY) < 50) cam.dist = clamp(cam.dist * Math.exp(e.deltaY * 0.01), 0.01, 5000);
    else if (e.shiftKey) { const { s, u } = basis(); const k = cam.dist * 0.002; cam.target = addv(cam.target, addv(mul(s, e.deltaX * k), mul(u, -e.deltaY * k))); }
    else cam.dist = clamp(cam.dist * Math.exp(e.deltaY * 0.0015), 0.01, 5000);
    saveCam();
    draw();
  }, { passive: false });
  view_.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    if (view_.suppressMenu) { view_.suppressMenu = false; return; }
    if (modal) { endModal(false); return; }
    const items = ws.meta && ws.meta.editing ? editContext() : objectContext();
    showMenu(items, e.clientX + 1, e.clientY + 1, { context: true });
  });
  // Modal keys win over every shortcut while a transform runs.
  addEventListener("keydown", (e) => {
    if (!modal) return;
    const k = e.key;
    if (k === "Escape") { e.preventDefault(); e.stopPropagation(); endModal(false); }
    else if (k === "Enter") { e.preventDefault(); e.stopPropagation(); endModal(true); }
    else if (/^[xyzXYZ]$/.test(k)) {
      e.preventDefault(); e.stopPropagation();
      const a = { x: [1, 0, 0], y: [0, 1, 0], z: [0, 0, 1] }[k.toLowerCase()];
      if (e.shiftKey) { modal.plane = modal.plane && modal.plane.join() === a.join() ? null : a; modal.axis = null; }
      else { modal.axis = modal.axis && modal.axis.join() === a.join() ? null : a; modal.plane = null; }
      updateModal();
    } else if (k === "PageUp" || k === "PageDown") {
      e.preventDefault(); e.stopPropagation();
      setRadius(tools.radius * (k === "PageUp" ? 1.1 : 1 / 1.1));
    } else if (/^[0-9.\-]$/.test(k) || k === "Backspace") {
      e.preventDefault(); e.stopPropagation();
      modal.typed = k === "Backspace" ? modal.typed.slice(0, -1) : modal.typed + k;
      updateModal();
    } else if (k === "Control") { modal.snap = snapping({ ctrlKey: true }); updateModal(); }
  }, true);
  addEventListener("keyup", (e) => { if (modal && e.key === "Control") { modal.snap = snapping({ ctrlKey: false }); updateModal(); } }, true);
  new ResizeObserver(() => draw()).observe(view_);
}

const VIEW_FOR = { "Z+": "Front", "Z-": "Back", "X+": "Right", "X-": "Left", "Y+": "Top", "Y-": "Bottom" };

function snapView(axis, opposite) {
  const target = { X: [Math.PI / 2, 0], Y: [cam.yaw, Math.PI / 2], Z: [0, 0] }[axis];
  let yaw = target[0] + (opposite ? Math.PI : 0);
  let pitch = axis === "Y" ? (opposite ? -Math.PI / 2 : Math.PI / 2) : 0;
  if (axis === "Y") yaw = 0;
  viewName = VIEW_FOR[axis + (opposite ? "-" : "+")];
  const wasOrtho = cam.ortho;
  if (!wasOrtho && store("model:autoPersp", true)) { cam.ortho = true; cam.autoOrtho = true; }
  animateTo({ yaw, pitch });
}

// Numpad 4/6/8/2: orbit in 15° steps; Numpad 9: the opposite side.
function orbitStep(dyaw, dpitch) {
  viewName = null;
  if (cam.autoOrtho) { cam.ortho = false; cam.autoOrtho = false; }
  animateTo({ yaw: cam.yaw + dyaw, pitch: clamp(cam.pitch + dpitch, -Math.PI / 2, Math.PI / 2) }, 140);
}

function frameAll(selectedOnly) {
  const m = ws.meta;
  if (!m) return;
  let lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  const objs = m.objects.filter((o) => o.bounds && o.visible && (!selectedOnly || m.selected.includes(o.id) || (m.editing && o.id === m.active)));
  if (selectedOnly && m.editing && m.selection && m.selection.verts) { const c = m.selection.center; lo = c.map((v) => v - 0.5); hi = c.map((v) => v + 0.5); }
  else for (const o of objs) for (let i = 0; i < 8; i++) { const [a, b] = o.bounds; const p = xform(o.matrix, [i & 1 ? b[0] : a[0], i & 2 ? b[1] : a[1], i & 4 ? b[2] : a[2]]); for (let k = 0; k < 3; k++) { lo[k] = Math.min(lo[k], p[k]); hi[k] = Math.max(hi[k], p[k]); } }
  if (!isFinite(lo[0])) return;
  animateTo({ target: mul(addv(lo, hi), 0.5), dist: Math.max(0.5, len(sub(hi, lo)) * 1.25) });
}

// --- operators & last-operation panel -------------------------------------------------------------
let lastOp = null;

async function op(label, name, args, params) {
  await call(name, args);
  if (params) showLastOp(label, name, args, params);
  else hideLastOp();
}

function showLastOp(label, name, args, params) {
  lastOp = { label, name, args: { ...args } };
  clear(lastOpBox);
  lastOpBox.hidden = false;
  const body = el("div");
  for (const p of params) {
    const ctl = p.type === "check" ? toggle(!!lastOp.args[p.key], (v) => redoLast(p.key, v)) : spin({ value: lastOp.args[p.key] ?? p.value, min: p.min, max: p.max, step: p.step || 1, unit: p.unit || "", onCommit: (v) => redoLast(p.key, v) }).node;
    body.append(propRow(p.label, ctl));
  }
  lastOpBox.append(el("div.prop-title", icon("history"), label, el("button.iconbtn", { type: "button", style: { marginLeft: "auto" }, on: { click: hideLastOp } }, icon("close"))), body);
}

function hideLastOp() { lastOpBox.hidden = true; lastOp = null; }

async function redoLast(key, value) {
  if (!lastOp) return;
  lastOp.args[key] = value;
  await call("undo", null, true).catch(() => {});
  await call(lastOp.name, lastOp.args);
}

function addPrimitive(kind) {
  const P = {
    cube: [{ key: "size", label: "Size", value: 2, min: 0.001, max: 1000, step: 0.01 }],
    plane: [{ key: "size", label: "Size", value: 2, min: 0.001, max: 1000, step: 0.01 }],
    circle: [{ key: "radius", label: "Radius", value: 1, min: 0.001, max: 1000, step: 0.01 }, { key: "verts", label: "Vertices", value: 32, min: 3, max: 512 }],
    sphere: [{ key: "radius", label: "Radius", value: 1, min: 0.001, max: 1000, step: 0.01 }, { key: "segments", label: "Segments", value: 32, min: 3, max: 256 }, { key: "rings", label: "Rings", value: 16, min: 2, max: 256 }],
    cylinder: [{ key: "radius", label: "Radius", value: 1, min: 0.001, max: 1000, step: 0.01 }, { key: "depth", label: "Depth", value: 2, min: 0.001, max: 1000, step: 0.01 }, { key: "verts", label: "Vertices", value: 32, min: 3, max: 512 }],
    cone: [{ key: "radius", label: "Radius", value: 1, min: 0.001, max: 1000, step: 0.01 }, { key: "depth", label: "Depth", value: 2, min: 0.001, max: 1000, step: 0.01 }, { key: "verts", label: "Vertices", value: 32, min: 3, max: 512 }],
    icosphere: [{ key: "radius", label: "Radius", value: 1, min: 0.001, max: 1000, step: 0.01 }, { key: "subdivisions", label: "Subdivisions", value: 2, min: 1, max: 7 }],
    grid: [{ key: "size", label: "Size", value: 2, min: 0.001, max: 1000, step: 0.01 }, { key: "x_subdivisions", label: "X Subdivisions", value: 10, min: 1, max: 1000 }, { key: "y_subdivisions", label: "Y Subdivisions", value: 10, min: 1, max: 1000 }],
    torus: [{ key: "major", label: "Major radius", value: 1, min: 0.001, max: 1000, step: 0.01 }, { key: "minor", label: "Minor radius", value: 0.25, min: 0.001, max: 1000, step: 0.01 }, { key: "major_segments", label: "Major segments", value: 48, min: 3, max: 512 }, { key: "minor_segments", label: "Minor segments", value: 12, min: 3, max: 256 }],
  }[kind];
  const args = { kind: kind === "icosphere" ? "ico_sphere" : kind, ...Object.fromEntries(P.map((p) => [p.key, p.value])), location: [...cursor3d] };
  return op("Add " + kind[0].toUpperCase() + kind.slice(1), "add", args, P);
}

const ADD_MENU = () => [{ header: "Mesh" }, ...[["plane", "Plane", "plane"], ["cube", "Cube", "cube"], ["circle", "Circle", "torus"], ["sphere", "UV Sphere", "sphere"], ["icosphere", "Ico Sphere", "sphere"], ["cylinder", "Cylinder", "cylinder"], ["cone", "Cone", "cone"], ["torus", "Torus", "torus"], ["grid", "Grid", "grid"]].map(([k, l, ic]) => ({ label: l, icon: ic, action: () => addPrimitive(k) })),
  "-", { header: "Scene" }, { label: "Light", icon: "target", action: () => call("object", { action: "marker", kind: "light", location: addv(cam.target, [2, 3, 2]) }) }, { label: "Camera (from this view)", icon: "target", action: () => addCamera() },
  "-", { header: "Generate" }, { cmd: "model.ai.textTo3D" }, { cmd: "model.ai.imageTo3D" }, "-", { label: "Import Model…", icon: "download", action: () => importScene() }];

// A camera object where the viewport's eye is, looking the same way.
function addCamera() {
  const { e, f } = basis();
  const rotation = [(Math.asin(Math.max(-1, Math.min(1, f[1]))) * 180) / Math.PI, (Math.atan2(-f[0], -f[2]) * 180) / Math.PI, 0];
  return call("object", { action: "marker", kind: "camera", location: e, rotation });
}

const edit = (label, opName, params = null, extra = {}) => () => op(label, "edit", { op: opName, ...Object.fromEntries((params || []).map((p) => [p.key, p.value])), ...extra }, params);

async function extrude() {
  await call("edit", { op: "extrude" });
  const n = (ws.meta.notes || []).map((x) => x.extrude_normal).filter(Boolean).pop();
  startModal("move", null, null, n && len(n) > 0.5 ? norm(n) : null);
}

async function loopCut() {
  if (!ws.meta.editing) return;
  const hit = lastMouse && (() => { const save = ws.meta.select_mode; ws.meta.select_mode = "edge"; const h = pickElement(lastMouse.x, lastMouse.y); ws.meta.select_mode = save; return h; })();
  if (!hit) return showMessage("Point at an edge, then press Ctrl+R");
  await op("Loop Cut", "edit", { op: "loop_cut", edge: hit.edges[0], cuts: 1, slide: 0 }, [{ key: "cuts", label: "Cuts", value: 1, min: 1, max: 64 }, { key: "slide", label: "Slide", value: 0, min: -1, max: 1, step: 0.01 }]);
}

async function selectLoop(ring) {
  const save_ = ws.meta.select_mode;
  ws.meta.select_mode = "edge";
  const hit = lastMouse && pickElement(lastMouse.x, lastMouse.y);
  ws.meta.select_mode = save_;
  if (!hit) return showMessage("Point at an edge first");
  await call("select_all", { action: ring ? "ring" : "loop", edge: hit.edges[0], how: "set" });
}

function editContext() {
  const I = (id) => item("model." + id);
  return [I("extrude"), I("inset"), I("bevel"), I("loopcut"), I("subdivide"), "-", I("merge"), I("dissolve"), I("fill"), I("bridge"), I("delete"), "-", I("duplicate"), I("separate"), I("flip"), I("smooth"), I("shadeSmooth"), I("shadeFlat"), "-", I("markSeam"), I("clearSeam"), I("unwrap")];
}

function objectContext() {
  const I = (id) => item("model." + id);
  return [{ label: "Add", submenu: ADD_MENU }, "-", I("duplicate"), I("join"), I("delete"), "-", I("shadeSmooth"), I("shadeFlat"), I("applyTransform"), I("originGeometry"), "-", I("frameSelected")];
}

// --- panels --------------------------------------------------------------------------------------
function refreshPanels() {
  renderOutliner();
  renderProps();
  renderHud();
  ctxRef && ctxRef.refresh();
}

function renderHud() {
  clear(hud);
  const m = ws.meta;
  if (!m) return;
  const tip = (t) => ({ tip: t });
  const toggleBtn = (ic, on, t, fn) => el("button.iconbtn" + (on ? ".active" : ""), { type: "button", dataset: tip(t), on: { click: fn } }, icon(ic));
  const left = el("div.hud-group",
    el("select.field.hud-mode", { on: { change: (e) => call("mode", { mode: e.target.value }) } }, el("option", { value: "object", selected: !m.editing }, "Object Mode"), el("option", { value: "edit", selected: m.editing }, "Edit Mode")),
    m.editing ? segmented([{ value: "vert", icon: "vertex", tip: "Vertex (1)" }, { value: "edge", icon: "edge", tip: "Edge (2)" }, { value: "face", icon: "face", tip: "Face (3)" }], m.select_mode, (v) => call("mode", { select: v })) : null,
    el("button.btn.small", { type: "button", on: { click: (e) => showMenu(ADD_MENU(), e.clientX, e.clientY) } }, icon("plus"), "Add"),
    el("span.hud-sep"),
    el("button.iconbtn", { type: "button", dataset: tip("Pivot point: " + ({ median: "Median Point", cursor: "3D Cursor", active: "Active Element" }[tools.pivot])), on: { click: (e) => showMenu([["median", "Median Point"], ["cursor", "3D Cursor"], ["active", "Active Element"]].map(([v, l]) => ({ label: l, checked: tools.pivot === v, action: () => { tools.pivot = v; saveTools(); renderHud(); draw(); } })), e.clientX, e.clientY) } }, icon("pivot")),
    toggleBtn("snap", tools.snap, "Snap (Shift+Tab): hold Ctrl to toggle while moving", () => run("model.snap")),
    toggleBtn("proportional", tools.proportional, "Proportional Editing (O): scroll during a move to change the radius", () => run("model.proportional")));
  const right = el("div.hud-group",
    toggleBtn("eye", ws.xray, "Toggle X-Ray (Alt+Z)", () => run("model.xray")),
    el("button.iconbtn" + (view.grid || view.stats || view.wire ? ".active" : ""), { type: "button", dataset: tip("Overlays"), on: { click: (e) => overlaysPopover(e.currentTarget) } }, icon("overlays")),
    segmented([{ value: "wire", icon: "wireframe", tip: "Wireframe (Z)" }, { value: "solid", icon: "solid", tip: "Solid (Z)" }, { value: "material", icon: "material", tip: "Material Preview (Z)" }], ws.shading, (v) => setShading(v)),
    el("button.iconbtn", { type: "button", dataset: tip("Shading options"), on: { click: (e) => shadingPopover(e.currentTarget) } }, icon("chevronDown")),
    m.editing ? toggleBtn("uv", m.uv_view, "UV view", () => call("mode", { uv: !m.uv_view })) : null);
  hud.append(left, el("span.hud-fill"), right);
}

function setShading(v) {
  ws.shading = v;
  save("model:shading", v);
  renderHud();
  draw();
}

function check(label, key, after) {
  return el("label.hud-check", toggle(!!view[key], (v) => { view[key] = v; saveView(); after && after(); renderHud(); draw(); }), label);
}

function overlaysPopover(anchor) {
  popover(anchor, el("div.hud-pop",
    el("div.prop-title", "Viewport Overlays"),
    check("Grid", "grid"), check("Axes", "axes"), check("Text Info", "text"), check("Statistics", "stats"), check("3D Cursor", "cursor"),
    el("div.prop-title", "Objects"),
    check("Selection Outline", "outline"), check("Wireframe", "wire"), check("Face Orientation", "orient")));
}

function shadingPopover(anchor) {
  const colors = [["material", "Material"], ["object", "Object"], ["single", "Single"], ["texture", "Texture"]];
  popover(anchor, el("div.hud-pop",
    el("div.prop-title", "Solid Colour"),
    segmented(colors.map(([v, l]) => ({ value: v, label: l })), view.color, (v) => { view.color = v; saveView(); draw(); }),
    el("div.prop-title", "Options"),
    check("Backface Culling", "backface"),
    el("div.note", "Material Preview lights the scene with an outdoor sky and sun.")));
}

// Blender pie menu: up to 8 items around the pointer; release the key or click to choose.
function pieMenu(title, items, key) {
  const r = canvas.getBoundingClientRect();
  const cx = r.left + (lastMouse ? lastMouse.x : r.width / 2), cy = r.top + (lastMouse ? lastMouse.y : r.height / 2);
  // Blender's order: W, E, S, N, NW, NE, SW, SE.
  const dirs = [[-1, 0], [1, 0], [0, 1], [0, -1], [-0.72, -0.72], [0.72, -0.72], [-0.72, 0.72], [0.72, 0.72]];
  const node = el("div.pie", { style: { left: cx + "px", top: cy + "px" } }, el("div.pie-center"), el("div.pie-title", title));
  const btns = items.map((it, i) => {
    if (!it) return null;
    const [dx, dy] = dirs[i];
    const b = el("button.pie-item" + (it.checked ? ".checked" : ""), { type: "button", style: { left: dx * 120 + "px", top: dy * 82 + "px" }, on: { click: () => choose(i) } }, it.icon ? icon(it.icon) : null, it.label);
    node.append(b);
    return b;
  });
  document.body.append(node);
  let hover = -1;
  const pickDir = (e) => {
    const dx = e.clientX - cx, dy = e.clientY - cy;
    if (Math.hypot(dx, dy) < 18) return -1;
    let best = -1, bd = -2;
    dirs.forEach(([x, y], i) => { if (!items[i]) return; const l = Math.hypot(x, y), d = (dx * x + dy * y) / (l * Math.hypot(dx, dy)); if (d > bd) { bd = d; best = i; } });
    return best;
  };
  const move = (e) => { hover = pickDir(e); btns.forEach((b, i) => b && b.classList.toggle("hover", i === hover)); };
  const close = () => { node.remove(); removeEventListener("pointermove", move, true); removeEventListener("keyup", up, true); removeEventListener("keydown", esc, true); removeEventListener("pointerdown", down, true); };
  const choose = (i) => { close(); if (i >= 0 && items[i]) items[i].action(); };
  const opened = performance.now();
  const up = (e) => { if (e.key.toLowerCase() === key.toLowerCase() && performance.now() - opened > 250) choose(hover); };
  const esc = (e) => { if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); close(); } };
  const down = (e) => { if (!node.contains(e.target)) { e.preventDefault(); e.stopPropagation(); choose(e.button === 0 ? hover : -1); } };
  addEventListener("pointermove", move, true);
  addEventListener("keyup", up, true);
  addEventListener("keydown", esc, true);
  addEventListener("pointerdown", down, true);
}

async function setVisible(ids, visible) {
  for (const id of ids) await call("object", { action: "visible", id, visible }, true).catch(() => {});
}

let outlinerFilter = "";
function renderOutliner() {
  clear(outliner);
  const m = ws.meta;
  if (!m) return outliner.append(el("div.empty", "No scene"));
  const search = el("input.field.outliner-search", { type: "search", placeholder: "Filter", value: outlinerFilter, on: { input: (e) => { outlinerFilter = e.target.value; renderOutliner(); const f = outliner.querySelector(".outliner-search"); f.focus(); f.setSelectionRange(f.value.length, f.value.length); }, keydown: (e) => e.stopPropagation() } });
  outliner.append(el("div.outliner-head", search), el("div.item.outliner-scene", icon("layers"), el("span.name", "Scene Collection"), el("span.muted", m.objects.length + "")));
  for (const o of m.objects.filter((x) => !outlinerFilter || x.name.toLowerCase().includes(outlinerFilter.toLowerCase()))) {
    const row = el("div.item.outliner-row" + (m.selected.includes(o.id) ? ".selected" : "") + (o.visible ? "" : ".hidden-obj"), { style: { fontWeight: o.id === m.active ? 600 : 400 } },
      icon("cube"), el("span.name", o.name), el("span.muted", o.faces + " f"),
      el("button.iconbtn.vis", { type: "button", on: { click: (e) => { e.stopPropagation(); call("object", { action: "visible", id: o.id, visible: !o.visible }); } } }, icon(o.visible ? "eye" : "eyeOff")));
    row.addEventListener("click", (e) => call("select", { ids: [o.id], how: e.shiftKey || e.metaKey || e.ctrlKey ? "toggle" : "set" }));
    row.addEventListener("dblclick", async () => { const n = await prompt("Rename", o.name); if (n) call("object", { action: "rename", id: o.id, name: n }); });
    contextMenu(row, () => [{ label: "Rename…", action: async () => { const n = await prompt("Rename", o.name); if (n) call("object", { action: "rename", id: o.id, name: n }); } }, item("model.duplicate"), item("model.delete"), "-", item("model.frameSelected")]);
    outliner.append(row);
  }
}

function vec3Row(label, value, onCommit, step = 0.01, unit = "") {
  const v = [...value];
  return propRow(label, ...[0, 1, 2].map((k) => spin({ value: Math.round(v[k] * 1000) / 1000, step, unit, label: "XYZ"[k], min: -1e6, max: 1e6, onCommit: (x) => { v[k] = x; onCommit(v); } }).node));
}

const MODS = {
  mirror: { label: "Mirror", def: { kind: "mirror", axes: [true, false, false], merge: true, threshold: 0.001 } },
  subsurf: { label: "Subdivision Surface", def: { kind: "subsurf", levels: 2 } },
  array: { label: "Array", def: { kind: "array", count: 2, offset: [2, 0, 0], merge: false } },
  solidify: { label: "Solidify", def: { kind: "solidify", thickness: 0.1, offset: -1 } },
  bevel: { label: "Bevel", def: { kind: "bevel", width: 0.05, segments: 2, angle: 30 } },
  decimate: { label: "Decimate", def: { kind: "decimate", ratio: 0.5 } },
  smooth: { label: "Smooth", def: { kind: "smooth", iterations: 2, factor: 0.5 } },
  twist: { label: "Twist", def: { kind: "twist", angle: 45 } },
  taper: { label: "Taper", def: { kind: "taper", factor: 0.5 } },
  bend: { label: "Bend", def: { kind: "bend", angle: 45 } },
  displace: { label: "Displace", def: { kind: "displace", strength: 0.1, size: 0.5 } },
};

function renderProps() {
  const m = ws.meta;
  const o = activeObj();
  for (const k of Object.keys(props)) clear(props[k]);
  if (!m || !o) { props.object.append(el("div.empty", "No active object")); return; }
  // Object.
  props.object.append(
    propRow("Name", el("input.field", { value: o.name, style: { flex: 1 }, on: { change: (e) => call("object", { action: "rename", id: o.id, name: e.target.value }), keydown: (e) => e.stopPropagation() } })),
    vec3Row("Location", o.location, (v) => call("object", { action: "set", id: o.id, location: v })),
    vec3Row("Rotation", o.rotation, (v) => call("object", { action: "set", id: o.id, rotation: v }), 1, "°"),
    vec3Row("Scale", o.scale, (v) => call("object", { action: "set", id: o.id, scale: v })),
    el("div.row.muted", `${o.verts} vertices · ${o.faces} faces · ${o.tris} triangles`),
    el("div.row", el("button.btn.small", { type: "button", on: { click: () => run("model.applyTransform") } }, "Apply Transform"), el("button.btn.small", { type: "button", on: { click: () => run("model.originGeometry") } }, "Origin to Geometry")),
    el("div.row", el("button.btn.small", { type: "button", on: { click: () => run("model.shadeSmooth") } }, "Shade Smooth"), el("button.btn.small", { type: "button", on: { click: () => run("model.shadeFlat") } }, "Shade Flat")));
  if (o.error) props.object.append(el("div.row", { style: { color: "var(--danger)" } }, "Modifier error: " + o.error));
  // Modifiers.
  o.modifiers.forEach((s, i) => {
    const p = { ...s.params };
    const set = (k, v) => { p[k] = v; call("modifier", { action: "set", index: i, modifier: p }); };
    const fields = [];
    for (const [k, v] of Object.entries(p)) {
      if (k === "kind") continue;
      if (typeof v === "boolean") fields.push(propRow(k, toggle(v, (x) => set(k, x))));
      else if (Array.isArray(v) && typeof v[0] === "boolean") fields.push(propRow(k, ...v.map((b, j) => el("label", { style: { display: "flex", gap: "4px", alignItems: "center" } }, toggle(b, (x) => { const a = [...v]; a[j] = x; set(k, a); }), "XYZ"[j]))));
      else if (Array.isArray(v)) fields.push(vec3Row(k, v, (x) => set(k, x)));
      else fields.push(propRow(k, spin({ value: v, min: k === "levels" ? 0 : k === "count" || k === "segments" ? 1 : -1e6, max: k === "levels" ? 4 : k === "ratio" ? 1 : 1e6, step: Number.isInteger(v) && !["thickness", "width", "ratio", "threshold", "offset", "angle"].includes(k) ? 1 : 0.01, onCommit: (x) => set(k, x) }).node));
    }
    props.modifiers.append(el("div.fx" + (s.enabled ? "" : ".off"),
      el("header", toggle(s.enabled, () => call("modifier", { action: "toggle", index: i })), el("span.grow", (MODS[s.params.kind] || { label: s.name }).label),
        iconButton("chevronUp", "Move up", () => call("modifier", { action: "move", index: i, down: false })), iconButton("chevronDown", "Move down", () => call("modifier", { action: "move", index: i, down: true })),
        iconButton("check", "Apply", () => call("modifier", { action: "apply", index: i })), iconButton("trash", "Remove", () => call("modifier", { action: "remove", index: i }))),
      ...fields));
  });
  props.modifiers.append(el("div.row", el("button.btn.small", { type: "button", on: { click: (e) => showMenu(Object.values(MODS).map((d) => ({ label: d.label, icon: "modifier", action: () => call("modifier", { action: "add", modifier: d.def }) })), e.clientX, e.clientY) } }, icon("plus"), "Add Modifier")));
  // Materials.
  m.materials.forEach((mat, i) => {
    const toHex = (c) => rgbToHex(c[0] * 255, c[1] * 255, c[2] * 255);
    props.material.append(el("div.fx",
      el("header", el("span.swatch", el("i", { style: { background: toHex(mat.color) } })), el("span.grow", mat.name), iconButton("check", m.editing ? "Assign to selected faces" : "Assign to object", () => call("material", { action: "assign", index: i })), m.materials.length > 1 ? iconButton("trash", "Remove", () => call("material", { action: "remove", index: i })) : null),
      propRow("Name", el("input.field", { value: mat.name, on: { change: (e) => call("material", { action: "set", index: i, name: e.target.value }), keydown: (e) => e.stopPropagation() } })),
      propRow("Base Color", colorButton(toHex(mat.color), (h) => { const [r, g, b] = hexToRgb(h); call("material", { action: "set", index: i, color: [r / 255, g / 255, b / 255, mat.color[3]] }); })),
      propRow("Glass", spin({ value: mat.transmission || 0, min: 0, max: 1, step: 0.01, onCommit: (v) => call("material", { action: "set", index: i, transmission: v }) }).node),
      propRow("Metallic", spin({ value: mat.metallic, min: 0, max: 1, step: 0.01, onCommit: (v) => call("material", { action: "set", index: i, metallic: v }) }).node),
      propRow("Roughness", spin({ value: mat.roughness, min: 0, max: 1, step: 0.01, onCommit: (v) => call("material", { action: "set", index: i, roughness: v }) }).node),
      propRow("Emission", colorButton(toHex(mat.emissive), (h) => { const [r, g, b] = hexToRgb(h); call("material", { action: "set", index: i, emissive: [r / 255, g / 255, b / 255] }); })),
      propRow("Texture", el("div", { style: { display: "flex", gap: "4px" } }, el("button.btn.small", { type: "button", on: { click: async () => { const p = await choose({ mode: "open", filters: [{ name: "Images", ext: ["png", "jpg", "jpeg"] }], purpose: "model-tex" }); if (p) call("texture", { index: i, path: p }); } } }, mat.textured ? "Replace…" : "Load…"), mat.textured ? el("button.btn.small", { type: "button", on: { click: () => call("material", { action: "set", index: i, clear_texture: true }) } }, "Clear") : null))));
  });
  props.material.append(el("div.row", el("button.btn.small", { type: "button", on: { click: () => call("material", { action: "add", name: "Material." + String(m.materials.length).padStart(3, "0") }) } }, icon("plus"), "New Material")));
  // UV.
  props.uv.append(el("div.note", { style: { padding: "8px" } }, m.editing ? "Works on the selected faces (or the whole mesh)." : "Enter Edit Mode (Tab) to unwrap."),
    el("div.row", { style: { flexWrap: "wrap", gap: "4px" } },
      ...[["Unwrap", "unwrap"], ["Smart UV Project", "smart"], ["Cube Projection", "box"], ["Reset", "reset"], ["Seams from Sharp", "seam_from_sharp"], ["Clear Seams", "clear_seams"]].map(([l, a]) => el("button.btn.small", { type: "button", disabled: !m.editing, on: { click: () => call("uv", { action: a }) } }, l))),
    el("div.row", el("label", { style: { display: "flex", gap: "6px", alignItems: "center" } }, toggle(!!m.uv_view, (v) => call("mode", { uv: v })), "Show UV layout in the viewport")));
}

// --- files ----------------------------------------------------------------------------------------
ws.open = async (path) => {
  const ext = path.split(".").pop().toLowerCase();
  if (ext === "sedit") await call("file", { action: "open", path });
  else await importPath(path);
  addRecent(path, "model");
  frameAll();
};

async function saveScene(as) {
  let path = !as && ws.meta.path;
  if (!path) path = await choose({ mode: "save", title: "Save Scene", name: "Untitled.sedit", filters: [{ name: "Cascade Studio Scene", ext: ["sedit"] }], purpose: "model-save" });
  if (!path) return;
  await call("file", { action: "save", path });
  addRecent(path, "model");
  toast("Saved " + path.split(/[\\/]/).pop(), { icon: "check" });
}

// Blender's File ▸ Import / Export lists.
const IMPORTS = [
  ["glb", "glTF 2.0 (.glb/.gltf)", ["glb", "gltf"]],
  ["fbx", "FBX (.fbx)", ["fbx"]],
  ["obj", "Wavefront (.obj)", ["obj"]],
  ["dae", "Collada (.dae)", ["dae"]],
  ["usd", "Universal Scene Description (.usd*)", ["usd", "usda", "usdz"]],
  ["stl", "STL (.stl)", ["stl"]],
  ["ply", "Stanford PLY (.ply)", ["ply"]],
  ["x3d", "X3D Extensible 3D (.x3d/.wrl)", ["x3d", "wrl"]],
  ["3ds", "3D Studio (.3ds)", ["3ds"]],
];
const EXPORTS = [
  ["glb", "glTF 2.0 Binary (.glb)"],
  ["gltf", "glTF 2.0 Separate (.gltf + .bin)"],
  ["fbx", "FBX (.fbx)"],
  ["obj", "Wavefront (.obj)"],
  ["dae", "Collada (.dae)"],
  ["usda", "USD ASCII (.usda)"],
  ["usdz", "USDZ (.usdz)"],
  ["stl", "STL (.stl)"],
  ["ply", "Stanford PLY (.ply)"],
  ["x3d", "X3D (.x3d)"],
  ["3ds", "3D Studio (.3ds)"],
];
const ALL_MODEL_EXT = IMPORTS.flatMap((f) => f[2]);

async function exportScene(fmt) {
  const last = store("model:export", { fmt: "glb", up: "auto", scale: 1, selected: false });
  fmt = fmt || last.fmt;
  const label = (EXPORTS.find((f) => f[0] === fmt) || EXPORTS[0])[1];
  const opts = await form("Export " + label, [
    { key: "up", label: "Up axis", type: "select", value: last.up, options: [{ value: "auto", label: "Format default" }, { value: "y", label: "Y up" }, { value: "z", label: "Z up (Blender, 3ds Max)" }] },
    { key: "scale", label: "Scale", value: last.scale, min: 0.0001, max: 10000, step: 0.01 },
    { key: "selected", label: "Selected objects only", type: "check", value: last.selected },
  ], "Export…", "Modifiers are applied. Textures are embedded where the format allows, otherwise saved next to the file.");
  if (!opts) return;
  save("model:export", { fmt, ...opts });
  const base = ws.meta && ws.meta.path ? ws.meta.path.split(/[\\/]/).pop().replace(/\.[^.]+$/, "") : "model";
  const path = await choose({ mode: "save", title: "Export " + label, name: base + "." + fmt, filters: [{ name: label, ext: [fmt] }], purpose: "model-export" });
  if (!path) return;
  await call("file", { action: "export", path, up: opts.up === "auto" ? null : opts.up, scale: opts.scale, selected_only: opts.selected });
  toast("Exported " + path.split(/[\\/]/).pop(), { icon: "export" });
}

async function importScene(fmt) {
  const entry = IMPORTS.find((f) => f[0] === fmt);
  const filters = entry ? [{ name: entry[1], ext: entry[2] }] : [{ name: "3D models", ext: ALL_MODEL_EXT }, ...IMPORTS.map((f) => ({ name: f[1], ext: f[2] }))];
  const paths = await choose({ mode: "open", multiple: true, filters, purpose: "model-import" });
  if (!paths || !paths.length) return;
  const last = store("model:import", { up: "auto", scale: 1 });
  {
    const opts = await form("Import " + (paths.length === 1 ? paths[0].split(/[\\/]/).pop() : paths.length + " files"), [
      { key: "up", label: "Up axis", type: "select", value: last.up, options: [{ value: "auto", label: "From the file" }, { value: "y", label: "Y up" }, { value: "z", label: "Z up (Blender, 3ds Max, CAD)" }] },
      { key: "scale", label: "Scale", value: last.scale, min: 0.0001, max: 10000, step: 0.01 },
    ], "Import", "Units are read from the file (FBX, Collada, USD) and converted to meters.");
    if (!opts) return;
    save("model:import", opts);
    for (const path of paths) await importPath(path, opts);
  }
  frameAll();
}

async function importPath(path, opts = store("model:import", { up: "auto", scale: 1 })) {
  await call("file", { action: "import", path, up: opts.up === "auto" ? null : opts.up, scale: opts.scale });
  addRecent(path, "model");
  const notes = (ws.meta.notes || []).filter((n) => typeof n === "string");
  toast("Imported " + path.split(/[\\/]/).pop() + (notes.length ? " · " + notes.join("; ") : ""), { icon: "download", duration: notes.length ? 6000 : 2500 });
}

// --- commands -------------------------------------------------------------------------------------
function commands() {
  const editing = () => !!(ws.meta && ws.meta.editing);
  const objMode = () => !!(ws.meta && !ws.meta.editing);
  const has = () => !!ws.meta;
  const C = (id, label, fn, extra = {}) => ({ id: "model." + id, label, run: fn, scope: "model", enabled: has, ...extra });
  registerAll([
    C("new", "New Scene", () => call("file", { action: "new" }).then(() => frameAll()), { key: "Mod+N", icon: "plus", category: "File" }),
    C("save", "Save", () => saveScene(false), { key: "Mod+S", icon: "save", category: "File" }),
    C("saveAs", "Save As…", () => saveScene(true), { key: "Mod+Shift+S", category: "File" }),
    C("import", "Import…", () => importScene(), { key: "Mod+Shift+I", icon: "download", category: "File" }),
    C("export", "Export…", () => exportScene(), { key: "Mod+E", icon: "export", category: "File" }),
    ...IMPORTS.map(([f, label]) => C("import." + f, label, () => importScene(f), { category: "Import" })),
    ...EXPORTS.map(([f, label]) => C("export." + f, label, () => exportScene(f), { category: "Export" })),
    C("undo", "Undo", () => call("undo"), { key: "Mod+Z", icon: "undo", category: "Edit", enabled: () => ws.meta && ws.meta.undo > 0 }),
    C("redo", "Redo", () => call("redo"), { key: "Mod+Shift+Z, Mod+Y", icon: "redo", category: "Edit", enabled: () => ws.meta && ws.meta.redo > 0 }),
    C("toggleMode", "Toggle Edit Mode", () => call("mode", { mode: ws.meta.editing ? "object" : "edit" }), { key: "Tab", category: "Mode" }),
    C("vertMode", "Vertex Select", () => call("mode", { select: "vert" }), { key: "1", category: "Select", enabled: editing }),
    C("edgeMode", "Edge Select", () => call("mode", { select: "edge" }), { key: "2", category: "Select", enabled: editing }),
    C("faceMode", "Face Select", () => call("mode", { select: "face" }), { key: "3", category: "Select", enabled: editing }),
    C("selectAll", "Select All", () => call("select_all", { action: "all" }), { key: "A", category: "Select" }),
    C("selectNone", "Select None", () => call("select_all", { action: "none" }), { key: "Alt+A", category: "Select" }),
    C("selectInvert", "Invert Selection", () => call("select_all", { action: "invert" }), { key: "Mod+I", category: "Select" }),
    C("selectMore", "Select More", () => call("select_all", { action: "grow" }), { key: "Mod+=", category: "Select", enabled: editing }),
    C("selectLess", "Select Less", () => call("select_all", { action: "shrink" }), { key: "Mod+-", category: "Select", enabled: editing }),
    C("selectLinked", "Select Linked", () => call("select_all", { action: "linked" }), { key: "Mod+L", category: "Select", enabled: editing }),
    C("selectLoop", "Select Edge Loop (under pointer)", () => selectLoop(false), { key: "Alt+L", category: "Select", enabled: editing }),
    C("selectRing", "Select Edge Ring (under pointer)", () => selectLoop(true), { key: "Mod+Alt+L", category: "Select", enabled: editing }),
    C("grab", "Move", () => startModal("move"), { key: "G", icon: "move", category: "Transform" }),
    C("rotate", "Rotate", () => startModal("rotate"), { key: "R", icon: "rotate", category: "Transform" }),
    C("scale", "Scale", () => startModal("scale"), { key: "S", icon: "scale", category: "Transform" }),
    C("add", "Add…", () => showMenu(ADD_MENU(), (lastMouse ? lastMouse.x : 200) + canvas.getBoundingClientRect().left, (lastMouse ? lastMouse.y : 200) + canvas.getBoundingClientRect().top), { key: "Shift+A", icon: "plus", category: "Add" }),
    C("delete", "Delete", () => (ws.meta.editing ? showMenu([{ label: "Vertices", action: () => call("edit", { op: "delete", what: "verts" }) }, { label: "Edges", action: () => call("edit", { op: "delete", what: "edges" }) }, { label: "Faces", action: () => call("edit", { op: "delete", what: "faces" }) }, { label: "Only Faces", action: () => call("edit", { op: "delete", what: "only_faces" }) }], lastMouse ? lastMouse.x + canvas.getBoundingClientRect().left : 300, lastMouse ? lastMouse.y + canvas.getBoundingClientRect().top : 300) : call("object", { action: "delete" })), { key: "X, Delete", icon: "trash", category: "Edit" }),
    C("duplicate", "Duplicate", async () => { if (ws.meta.editing) await call("edit", { op: "duplicate" }); else await call("object", { action: "duplicate" }); startModal("move"); }, { key: "Shift+D", icon: "copy", category: "Edit" }),
    C("join", "Join", () => call("object", { action: "join" }), { key: "Mod+J", category: "Object", enabled: objMode }),
    C("symmetry", "Sculpt: X Symmetry", () => { ws.symmetry = !ws.symmetry; toast(ws.symmetry ? "Sculpting both sides of X" : "Sculpting one side"); }, { category: "Sculpt", enabled: objMode }),
    C("union", "Boolean Union", () => call("object", { action: "union" }), { category: "Object", enabled: objMode }),
    C("difference", "Boolean Difference", () => call("object", { action: "difference" }), { category: "Object", enabled: objMode }),
    C("intersect", "Boolean Intersect", () => call("object", { action: "intersect" }), { category: "Object", enabled: objMode }),
    ...[["draw", "Draw"], ["inflate", "Inflate"], ["flatten", "Flatten"], ["smooth", "Smooth"], ["pinch", "Pinch"], ["crease", "Crease"]].map(([brush, label]) =>
      C("sculpt" + label, "Sculpt: " + label, () => { ws.brush = ws.brush === brush ? null : brush; toast(ws.brush ? label + " brush on. Ctrl digs in, Shift smooths." : "Sculpting off"); }, { category: "Sculpt", enabled: objMode })),
    C("render", "Render Image…", () => renderImage().catch(() => {}), { key: "F12", category: "File" }),
    C("separate", "Separate Selection", () => call("edit", { op: "separate" }), { key: "P", category: "Mesh", enabled: editing }),
    C("extrude", "Extrude", extrude, { key: "E", icon: "extrude", category: "Mesh", enabled: editing }),
    C("inset", "Inset Faces", edit("Inset Faces", "inset", [{ key: "thickness", label: "Thickness", value: 0.1, min: 0, max: 100, step: 0.01 }, { key: "depth", label: "Depth", value: 0, min: -100, max: 100, step: 0.01 }, { key: "individual", label: "Individual", type: "check", value: false }]), { key: "I", icon: "inset", category: "Mesh", enabled: editing }),
    C("bevel", "Bevel", edit("Bevel", "bevel", [{ key: "width", label: "Width", value: 0.1, min: 0, max: 100, step: 0.01 }, { key: "segments", label: "Segments", value: 1, min: 1, max: 32 }]), { key: "Mod+B", icon: "bevel", category: "Mesh", enabled: editing }),
    C("loopcut", "Loop Cut (under pointer)", loopCut, { key: "Mod+R", icon: "loopcut", category: "Mesh", enabled: editing }),
    C("subdivide", "Subdivide", edit("Subdivide", "subdivide", [{ key: "cuts", label: "Cuts", value: 1, min: 1, max: 32 }]), { category: "Mesh", enabled: editing }),
    C("merge", "Merge", () => showMenu([["At Center", "center"], ["At First", "first"], ["At Last", "last"], ["Collapse", "collapse"]].map(([l, h]) => ({ label: l, action: () => call("edit", { op: "merge", how: h }) })).concat(["-", { label: "By Distance", action: () => op("Merge by Distance", "edit", { op: "merge_distance", threshold: 0.0001 }, [{ key: "threshold", label: "Distance", value: 0.0001, min: 0, max: 10, step: 0.0001 }]) }]), lastMouse ? lastMouse.x + canvas.getBoundingClientRect().left : 300, lastMouse ? lastMouse.y + canvas.getBoundingClientRect().top : 300), { key: "M", category: "Mesh", enabled: editing }),
    C("dissolve", "Dissolve", () => call("edit", { op: "dissolve" }), { key: "Mod+X", category: "Mesh", enabled: editing }),
    C("fill", "Fill", () => call("edit", { op: "fill" }), { key: "F", category: "Mesh", enabled: editing }),
    C("bridge", "Bridge Edge Loops", edit("Bridge Edge Loops", "bridge", [{ key: "twist", label: "Twist", value: 0, min: -64, max: 64 }]), { category: "Mesh", enabled: editing }),
    C("flip", "Flip Normals", () => call("edit", { op: "flip" }), { category: "Mesh", enabled: editing }),
    C("recalc", "Recalculate Normals Outside", () => (ws.meta.editing ? call("edit", { op: "recalc_normals" }) : call("object", { action: "recalc_normals" })), { key: "Shift+N", category: "Mesh" }),
    C("smooth", "Smooth Vertices", edit("Smooth Vertices", "smooth_verts", [{ key: "iterations", label: "Repeat", value: 1, min: 1, max: 100 }, { key: "factor", label: "Smoothing", value: 0.5, min: 0, max: 1, step: 0.01 }]), { category: "Mesh", enabled: editing }),
    C("triangulate", "Triangulate Faces", () => call("edit", { op: "triangulate" }), { key: "Mod+T", category: "Mesh", enabled: editing }),
    C("joinTris", "Triangles to Quads", () => call("edit", { op: "join_tris" }), { key: "Alt+J", category: "Mesh", enabled: editing }),
    C("poke", "Poke Faces", edit("Poke Faces", "poke", [{ key: "offset", label: "Offset", value: 0, min: -100, max: 100, step: 0.01 }]), { category: "Mesh", enabled: editing }),
    C("spin", "Spin", edit("Spin", "spin", [{ key: "steps", label: "Steps", value: 12, min: 1, max: 512 }, { key: "angle", label: "Angle", value: 360, min: -3600, max: 3600, unit: "°" }]), { category: "Mesh", enabled: editing }),
    C("shadeSmooth", "Shade Smooth", () => (ws.meta.editing ? call("edit", { op: "shade", smooth: true }) : call("object", { action: "shade", smooth: true })), { category: "Object" }),
    C("shadeFlat", "Shade Flat", () => (ws.meta.editing ? call("edit", { op: "shade", smooth: false }) : call("object", { action: "shade", smooth: false })), { category: "Object" }),
    C("markSeam", "Mark Seam", () => call("edit", { op: "seam", on: true }), { category: "UV", enabled: editing }),
    C("clearSeam", "Clear Seam", () => call("edit", { op: "seam", on: false }), { category: "UV", enabled: editing }),
    C("unwrap", "Unwrap", () => call("uv", { action: "unwrap" }), { key: "U", category: "UV", enabled: editing }),
    C("applyTransform", "Apply All Transforms", () => call("object", { action: "apply_transform" }), { key: "Mod+A", category: "Object", enabled: objMode }),
    C("originGeometry", "Origin to Geometry", () => call("object", { action: "origin_to_geometry" }), { category: "Object", enabled: objMode }),
    C("originSelection", "Origin to Selection", () => call("edit", { op: "origin_to_selection" }), { category: "Object", enabled: editing }),
    C("frameAll", "Frame All", () => frameAll(false), { key: "Home", category: "View" }),
    C("frameSelected", "Frame Selected", () => frameAll(true), { key: ".", category: "View" }),
    C("front", "Front View", () => snapView("Z"), { key: "Numpad1", category: "View" }),
    C("back", "Back View", () => snapView("Z", true), { key: "Mod+Numpad1", category: "View" }),
    C("right", "Right View", () => snapView("X"), { key: "Numpad3", category: "View" }),
    C("left", "Left View", () => snapView("X", true), { key: "Mod+Numpad3", category: "View" }),
    C("top", "Top View", () => snapView("Y"), { key: "Numpad7", category: "View" }),
    C("bottom", "Bottom View", () => snapView("Y", true), { key: "Mod+Numpad7", category: "View" }),
    C("ortho", "Toggle Perspective/Orthographic", () => { cam.ortho = !cam.ortho; cam.autoOrtho = false; saveCam(); draw(); }, { key: "Numpad5", category: "View", checked: () => cam.ortho }),
    C("xray", "Toggle X-Ray", () => { ws.xray = !ws.xray; renderHud(); draw(); }, { key: "Alt+Z", category: "View", checked: () => ws.xray }),
    C("tool.select", "Select Box Tool", () => setTool("select"), { key: "W", icon: "select3d", category: "Tool" }),
    C("tool.move", "Tweak Tool", () => setTool("move"), { icon: "hand", category: "Tool" }),
    C("tool.cursor", "Cursor Tool", () => setTool("cursor"), { icon: "target", category: "Tool" }),
    C("tool.grab", "Move Tool", () => setTool("grab"), { icon: "move", category: "Tool" }),
    C("tool.rotate", "Rotate Tool", () => setTool("rotate"), { icon: "rotate", category: "Tool" }),
    C("tool.scale", "Scale Tool", () => setTool("scale"), { icon: "scale", category: "Tool" }),
    C("tool.transform", "Transform Tool", () => setTool("transform"), { icon: "transform", category: "Tool" }),
    C("snap", "Toggle Snapping", () => { tools.snap = !tools.snap; saveTools(); renderHud(); showMessage(tools.snap ? "Snapping on" : "Snapping off"); }, { key: "Shift+Tab", icon: "snap", category: "View", checked: () => tools.snap }),
    C("proportional", "Toggle Proportional Editing", () => { tools.proportional = !tools.proportional; saveTools(); renderHud(); showMessage(tools.proportional ? "Proportional editing on" : "Proportional editing off"); }, { key: "O", icon: "proportional", category: "Mesh", checked: () => tools.proportional }),
    C("shadingPie", "Shading Pie", () => pieMenu("Shading", [{ label: "Wireframe", icon: "wireframe", action: () => setShading("wire") }, { label: "Material Preview", icon: "material", action: () => setShading("material") }, { label: "Toggle X-Ray", icon: "eye", action: () => run("model.xray") }, { label: "Solid", icon: "solid", action: () => setShading("solid") }].map((it) => ({ ...it, checked: it.label.toLowerCase().startsWith(ws.shading.slice(0, 4)) })), "z"), { key: "Z", category: "View" }),
    C("viewPie", "View Pie", () => pieMenu("View", [{ label: "Left", action: () => snapView("X", true) }, { label: "Right", action: () => snapView("X") }, { label: "Bottom", action: () => snapView("Y", true) }, { label: "Top", action: () => snapView("Y") }, { label: "Front", action: () => snapView("Z") }, { label: "Back", action: () => snapView("Z", true) }, { label: "Frame Selected", action: () => frameAll(true) }, { label: "Frame All", action: () => frameAll(false) }], "`"), { key: "`", category: "View" }),
    C("orbitLeft", "Orbit Left", () => orbitStep(-Math.PI / 12, 0), { key: "Numpad4", category: "View" }),
    C("orbitRight", "Orbit Right", () => orbitStep(Math.PI / 12, 0), { key: "Numpad6", category: "View" }),
    C("orbitUp", "Orbit Up", () => orbitStep(0, Math.PI / 12), { key: "Numpad8", category: "View" }),
    C("orbitDown", "Orbit Down", () => orbitStep(0, -Math.PI / 12), { key: "Numpad2", category: "View" }),
    C("opposite", "View Opposite Side", () => { viewName = viewName ? { Front: "Back", Back: "Front", Left: "Right", Right: "Left", Top: "Bottom", Bottom: "Top" }[viewName] : null; animateTo({ yaw: cam.yaw + Math.PI, pitch: -cam.pitch }); }, { key: "Numpad9", category: "View" }),
    C("hide", "Hide Selected", () => setVisible(ws.meta.selected, false), { key: "H", category: "Object", enabled: objMode }),
    C("hideOthers", "Hide Unselected", () => setVisible(ws.meta.objects.filter((o) => !ws.meta.selected.includes(o.id)).map((o) => o.id), false), { key: "Shift+H", category: "Object", enabled: objMode }),
    C("reveal", "Reveal Hidden", () => setVisible(ws.meta.objects.filter((o) => !o.visible).map((o) => o.id), true), { key: "Alt+H", category: "Object", enabled: objMode }),
    C("cursorSnap", "Snap…", () => showMenu([
      { label: "Cursor to Selected", action: () => { const p = pivot(); if (p) setCursor(p); } },
      { label: "Cursor to World Origin", action: () => setCursor([0, 0, 0]) },
      { label: "Cursor to Active", action: () => { const a = activeObj(); if (a) setCursor(a.location); } },
      "-",
      { label: "Selection to Cursor", action: async () => { if (ws.meta.editing) { const p = pivot(); if (p) await call("transform", { kind: "move", vector: sub(cursor3d, p), pivot: p, commit: true }); } else for (const id of ws.meta.selected) await call("object", { action: "set", id, location: [...cursor3d] }); } },
      { label: "Selection to Grid", action: async () => { if (!ws.meta.editing) for (const o of ws.meta.objects.filter((x) => ws.meta.selected.includes(x.id))) await call("object", { action: "set", id: o.id, location: o.location.map((v) => Math.round(v)) }); } },
    ], (lastMouse ? lastMouse.x : 300) + canvas.getBoundingClientRect().left, (lastMouse ? lastMouse.y : 300) + canvas.getBoundingClientRect().top), { key: "Shift+S", category: "View" }),
    C("cursorReset", "Center Cursor and Frame All", () => { setCursor([0, 0, 0]); frameAll(false); }, { key: "Shift+C", category: "View" }),
  ]);
}

let toolstrip;
function setTool(id) {
  ws.tool = id;
  [...toolstrip.querySelectorAll("[data-tool]")].forEach((b) => b.classList.toggle("active", b.dataset.tool === id));
  save("model:tool", id);
  draw();
}

function menus() {
  const I = (id) => item("model." + id);
  return withExtensions("model", [
    { label: "File", items: () => [I("new"), I("save"), I("saveAs"), "-", I("import"), { label: "Import As", submenu: () => IMPORTS.map(([f]) => I("import." + f)) }, "-", I("export"), { label: "Export As", submenu: () => EXPORTS.map(([f]) => I("export." + f)) }] },
    { label: "Edit", items: () => [I("undo"), I("redo"), "-", I("duplicate"), I("delete")] },
    { label: "Add", items: ADD_MENU },
    { label: "Object", items: () => [I("toggleMode"), "-", I("grab"), I("rotate"), I("scale"), "-", I("applyTransform"), I("originGeometry"), I("originSelection"), "-", I("join"), I("union"), I("difference"), I("intersect"), I("shadeSmooth"), I("shadeFlat"), "-", I("sculptDraw"), I("sculptInflate"), I("sculptFlatten"), I("sculptSmooth"), I("sculptPinch"), I("sculptCrease"), I("symmetry"), "-", I("render"), "-", I("hide"), I("hideOthers"), I("reveal")] },
    { label: "Mesh", items: () => [I("proportional"), "-", I("extrude"), I("inset"), I("bevel"), I("loopcut"), I("subdivide"), I("spin"), I("poke"), "-", I("merge"), I("dissolve"), I("fill"), I("bridge"), I("separate"), "-", I("smooth"), I("triangulate"), I("joinTris"), I("flip"), I("recalc")] },
    { label: "Select", items: () => [I("selectAll"), I("selectNone"), I("selectInvert"), "-", I("selectMore"), I("selectLess"), I("selectLinked"), I("selectLoop"), I("selectRing"), "-", I("vertMode"), I("edgeMode"), I("faceMode")] },
    { label: "UV", items: () => [I("unwrap"), I("markSeam"), I("clearSeam")] },
    { label: "View", items: () => [I("frameAll"), I("frameSelected"), I("cursorReset"), "-", I("front"), I("right"), I("top"), I("back"), I("left"), I("bottom"), I("opposite"), I("ortho"), "-", I("shadingPie"), I("viewPie"), I("xray"), I("snap"), I("cursorSnap"), "-", { label: "Tools", submenu: () => ["select", "move", "cursor", "grab", "rotate", "scale", "transform"].map((t) => I("tool." + t)) }, item("app.theme")] },
  ]);
}

export default Object.assign(ws, {
  menus,
  tool: "select",
  fileFilters: () => [{ name: "3D", ext: ["sedit", ...ALL_MODEL_EXT] }],
  docTitle: () => (ws.meta ? (ws.meta.path ? ws.meta.path.split(/[\\/]/).pop() : "Untitled Scene") + (ws.meta.modified ? " — Edited" : "") : ""),
  dirty: () => !!(ws.meta && ws.meta.modified),
  activate() { draw(); },
  deactivate() { if (modal) endModal(false); },
  api: {
    // Bring a model file (any supported format) into the scene.
    async importFile(path) { await call("file", { action: "import", path }); frameAll(); },
    importScene,
    exportScene,
    // PNG of the viewport as it looks now.
    async snapshot() {
      paint();
      const blob = await new Promise((r) => canvas.toBlob(r, "image/png"));
      return new Uint8Array(await blob.arrayBuffer());
    },
  },
  async mount(root, context) {
    ctxRef = context;
    canvas = el("canvas");
    overlay = el("canvas", { style: { position: "absolute", inset: 0, width: "100%", height: "100%", pointerEvents: "none" } });
    gl = canvas.getContext("webgl2", { antialias: true });
    if (!gl) throw new Error("WebGL2 is not available.");
    progMesh = program(MESH_VS, MESH_FS);
    progLine = program(LINE_VS, LINE_FS);
    progBg = program(QUAD_VS, BG_FS);
    progOutline = program(QUAD_VS, OUTLINE_FS);
    progGrid = program(GRID_VS, GRID_FS);
    quadVao = gl.createVertexArray();
    gridVao = gl.createVertexArray();
    gl.bindVertexArray(gridVao);
    buffer(new Float32Array([-1, 0, -1, 1, 0, -1, 1, 0, 1, -1, 0, -1, 1, 0, 1, -1, 0, 1]), 0, 3);
    gl.bindVertexArray(null);
    hud = el("div.hud");
    msgBox = el("div.model-msg", { hidden: true });
    lastOpBox = el("div.popover", { hidden: true, style: { position: "absolute", left: "12px", bottom: "12px", top: "auto", width: "260px", zIndex: 4 } });
    emptyState = el("div.empty-doc", el("div.big", icon("cube")), el("h2", "3D modeling core not connected"), el("p.muted", "The modeling core runs inside the desktop app (Rust)."));
    const viewEl = el("div.viewport.model-view", { tabindex: 0 }, canvas, overlay, hud, msgBox, lastOpBox, emptyState);
    const T = (id, ic, tip) => el("button.iconbtn", { type: "button", dataset: { tool: id, tip }, on: { click: () => setTool(id) } }, icon(ic));
    toolstrip = el("div.toolstrip",
      T("select", "select3d", "Select Box (W)"), T("move", "hand", "Tweak: drag to move"), T("cursor", "target", "Cursor: click to place the 3D cursor"),
      el("div.sep"),
      T("grab", "move", "Move gizmo"), T("rotate", "rotate", "Rotate gizmo"), T("scale", "scale", "Scale gizmo"), T("transform", "transform", "Transform gizmo (move, rotate and scale)"),
      el("div.sep"),
      iconButton("extrude", "Extrude (E)", () => run("model.extrude"), "E"), iconButton("inset", "Inset (I)", () => run("model.inset"), "I"), iconButton("bevel", "Bevel (Ctrl+B)", () => run("model.bevel"), "Mod+B"), iconButton("loopcut", "Loop Cut (Ctrl+R)", () => run("model.loopcut"), "Mod+R"));
    outliner = el("div.list.outliner");
    props = { object: el("div.props"), modifiers: el("div.effect-stack"), material: el("div.effect-stack"), uv: el("div") };
    const right = split("v", [
      { node: dock([{ id: "outliner", title: "Outliner", node: outliner }], "model:out"), size: 220, min: 100 },
      { node: dock([{ id: "object", title: "Object", node: props.object }, { id: "modifiers", title: "Modifiers", node: props.modifiers }, { id: "material", title: "Material", node: props.material }, { id: "uv", title: "UV", node: props.uv }], "model:props"), size: "1fr" },
    ], "model:right");
    root.append(split("h", [{ node: toolstrip, size: 44, min: 44 }, { node: viewEl, size: "1fr" }, { node: right, size: 300, min: 220 }], "model:main"));
    commands();
    setTool(store("model:tool", "select"));
    bind(viewEl);
    // Model files dropped on the viewport are added to the scene.
    viewEl.dataset.drop = "";
    viewEl.addEventListener("cascade-drop", async (e) => {
      const models = e.detail.paths.filter((p) => ALL_MODEL_EXT.includes(p.split(".").pop().toLowerCase()));
      if (!models.length) return;
      e.preventDefault();
      for (const p of models) { try { await importPath(p); } catch {} }
      frameAll();
    });
    viewEl.addEventListener("dragover", (e) => { if ([...e.dataTransfer.types].includes("Files")) { e.preventDefault(); } });
    viewEl.addEventListener("drop", async (e) => {
      const files = [...e.dataTransfer.files].filter((f) => ALL_MODEL_EXT.includes(f.name.split(".").pop().toLowerCase()));
      if (!files.length) return;
      e.preventDefault();
      e.stopPropagation();
      const { adoptFile } = await import("../bridge.js");
      for (const f of files) { try { await importPath(f.path || (await adoptFile(f))); } catch {} }
      frameAll();
    });
    draw();
    if (core.available) {
      try { await call("resync", null, true); frameAll(); } catch { ws.meta = null; draw(); }
    }
  },
});
