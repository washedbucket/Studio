// WebGL2 compositor for the video editor: draws each clip's frame with its
// transform, colour grade (Lumetri-style basic + lift/gamma/gain wheels),
// effects and opacity into the program output.

import { lutBytes } from "./lut.js";

const VS = `#version 300 es
in vec2 pos;
uniform mat3 m;
out vec2 uv;
void main() {
  uv = pos;
  vec3 p = m * vec3(pos, 1.0);
  gl_Position = vec4(p.xy, 0.0, 1.0);
}`;

const FS = `#version 300 es
precision highp float;
in vec2 uv;
uniform sampler2D tex;
uniform mediump sampler3D lutTex;
uniform float lutSize; // 0 = no LUT
uniform vec3 lutLo, lutHi;
uniform vec2 texSize;
uniform float opacity;
uniform float exposure, contrast, highlights, shadows, saturation, vibrance, temperature, tint, vignette;
uniform vec3 lift, gamma, gain;
uniform float blur, sharpen, bw, invertF, sepia, mosaic;
uniform vec4 crop; // left, right, top, bottom (0..1)
uniform vec3 keyColor;
uniform vec2 keyParams; // tolerance, softness (0..1); tolerance < 0 = off
out vec4 outColor;

float luma(vec3 c) { return dot(c, vec3(0.2126, 0.7152, 0.0722)); }

vec4 sampleAt(vec2 p) {
  vec4 c = texture(tex, p);
  return c;
}

void main() {
  vec2 p = uv;
  if (p.x < crop.x || p.x > 1.0 - crop.y || p.y < crop.z || p.y > 1.0 - crop.w) discard;
  if (mosaic > 1.0) {
    vec2 cells = texSize / mosaic;
    p = (floor(p * cells) + 0.5) / cells;
  }
  vec4 base = sampleAt(p);
  vec3 c = base.rgb;
  if (blur > 0.0) {
    vec3 acc = vec3(0.0);
    float wsum = 0.0;
    vec2 px = blur / texSize;
    for (int i = -3; i <= 3; i++) for (int j = -3; j <= 3; j++) {
      float w = exp(-float(i * i + j * j) / 8.0);
      acc += texture(tex, p + vec2(float(i), float(j)) * px).rgb * w;
      wsum += w;
    }
    c = acc / wsum;
  }
  if (sharpen > 0.0) {
    vec2 px = 1.0 / texSize;
    vec3 n = texture(tex, p + vec2(px.x, 0.0)).rgb + texture(tex, p - vec2(px.x, 0.0)).rgb + texture(tex, p + vec2(0.0, px.y)).rgb + texture(tex, p - vec2(0.0, px.y)).rgb;
    c = c + (c - n * 0.25) * sharpen;
  }
  // Exposure in linear light.
  vec3 lin = pow(max(c, 0.0), vec3(2.2)) * exp2(exposure);
  c = pow(lin, vec3(1.0 / 2.2));
  // White balance.
  c.r += temperature * 0.08;
  c.b -= temperature * 0.08;
  c.g += tint * 0.06;
  // Contrast around mid grey.
  c = (c - 0.5) * (1.0 + contrast) + 0.5;
  // Highlights / shadows recovery.
  float l = luma(c);
  c += shadows * 0.35 * pow(1.0 - clamp(l, 0.0, 1.0), 2.0);
  c += highlights * 0.35 * pow(clamp(l, 0.0, 1.0), 2.0);
  // Lift / gamma / gain (ASC CDL-like).
  c = c * (1.0 + gain) + lift * (1.0 - c);
  c = pow(max(c, 0.0), 1.0 / max(vec3(0.05), 1.0 + gamma));
  // Saturation and vibrance.
  l = luma(c);
  float sat = max(c.r, max(c.g, c.b)) - min(c.r, min(c.g, c.b));
  c = mix(vec3(l), c, saturation * (1.0 + vibrance * (1.0 - sat)));
  if (lutSize > 0.0) {
    vec3 p = clamp((c - lutLo) / max(lutHi - lutLo, vec3(1e-4)), 0.0, 1.0);
    c = texture(lutTex, p * ((lutSize - 1.0) / lutSize) + 0.5 / lutSize).rgb;
  }
  if (bw > 0.5) c = vec3(luma(c));
  if (sepia > 0.0) {
    vec3 s = vec3(dot(c, vec3(0.393, 0.769, 0.189)), dot(c, vec3(0.349, 0.686, 0.168)), dot(c, vec3(0.272, 0.534, 0.131)));
    c = mix(c, s, sepia);
  }
  if (invertF > 0.5) c = 1.0 - c;
  if (vignette != 0.0) {
    float d = distance(uv, vec2(0.5)) * 1.41421;
    c *= 1.0 - vignette * smoothstep(0.35, 1.0, d);
  }
  float a = base.a * opacity;
  if (keyParams.x >= 0.0) {
    float dist = distance(normalize(base.rgb + 1e-4), normalize(keyColor + 1e-4)) + abs(luma(base.rgb) - luma(keyColor)) * 0.3;
    a *= smoothstep(keyParams.x, keyParams.x + keyParams.y + 1e-3, dist);
  }
  outColor = vec4(clamp(c, 0.0, 1.0) * a, a);
}`;

export class Compositor {
  constructor(canvas) {
    this.canvas = canvas;
    const gl = canvas.getContext("webgl2", { premultipliedAlpha: true, preserveDrawingBuffer: true, alpha: false });
    if (!gl) throw new Error("WebGL2 is not available on this system.");
    this.gl = gl;
    const sh = (type, src) => {
      const s = gl.createShader(type);
      gl.shaderSource(s, src);
      gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
      return s;
    };
    const prog = gl.createProgram();
    gl.attachShader(prog, sh(gl.VERTEX_SHADER, VS));
    gl.attachShader(prog, sh(gl.FRAGMENT_SHADER, FS));
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(prog));
    this.prog = prog;
    this.u = {};
    for (const n of ["m", "tex", "texSize", "opacity", "exposure", "contrast", "highlights", "shadows", "saturation", "vibrance", "temperature", "tint", "vignette", "lift", "gamma", "gain", "blur", "sharpen", "bw", "invertF", "sepia", "mosaic", "crop", "keyColor", "keyParams", "lutTex", "lutSize", "lutLo", "lutHi"]) this.u[n] = gl.getUniformLocation(prog, n);
    const vao = gl.createVertexArray();
    gl.bindVertexArray(vao);
    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]), gl.STATIC_DRAW);
    const loc = gl.getAttribLocation(prog, "pos");
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
    // source -> texture
    this.textures = new Map();
    // LUT data -> 3D texture
    this.luts = new Map();
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
  }

  resize(w, h) {
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
    }
  }

  begin(bg = [0, 0, 0]) {
    const gl = this.gl;
    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    gl.clearColor(bg[0], bg[1], bg[2], 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.useProgram(this.prog);
    gl.enable(gl.BLEND);
  }

  texture(source) {
    const gl = this.gl;
    let t = this.textures.get(source);
    if (!t) {
      t = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, t);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      this.textures.set(source, t);
    }
    gl.bindTexture(gl.TEXTURE_2D, t);
    try {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
    } catch (e) {
      // frame not ready (or tainted)
      return null;
    }
    return t;
  }

  // Binds a clip's LUT on texture unit 1; a 3D sampler must not share unit 0 even when unused.
  bindLut(lut) {
    const gl = this.gl;
    gl.uniform1i(this.u.lutTex, 1);
    if (!lut || !lut.data) return gl.uniform1f(this.u.lutSize, 0);
    gl.activeTexture(gl.TEXTURE1);
    let t = this.luts.get(lut.data);
    if (!t) {
      t = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_3D, t);
      for (const p of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER]) gl.texParameteri(gl.TEXTURE_3D, p, gl.LINEAR);
      for (const p of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T, gl.TEXTURE_WRAP_R]) gl.texParameteri(gl.TEXTURE_3D, p, gl.CLAMP_TO_EDGE);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
      gl.texImage3D(gl.TEXTURE_3D, 0, gl.RGB8, lut.size, lut.size, lut.size, 0, gl.RGB, gl.UNSIGNED_BYTE, lutBytes(lut));
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
      this.luts.set(lut.data, t);
    }
    gl.bindTexture(gl.TEXTURE_3D, t);
    gl.activeTexture(gl.TEXTURE0);
    gl.uniform1f(this.u.lutSize, lut.size);
    gl.uniform3fv(this.u.lutLo, lut.lo);
    gl.uniform3fv(this.u.lutHi, lut.hi);
  }

  forget(source) {
    const t = this.textures.get(source);
    if (t) { this.gl.deleteTexture(t); this.textures.delete(source); }
  }

  // Draw a source. `layer`: {source, sw, sh, x, y, scale, rotation, opacity,
  // blend, color, effects, seqW, seqH, slide, wipe}
  draw(layer) {
    const gl = this.gl;
    const tex = this.texture(layer.source);
    if (!tex) return;
    const W = layer.seqW, H = layer.seqH;
    // Fit the source into the frame (like "scale to frame size"), then apply transform.
    const fit = Math.min(W / layer.sw, H / layer.sh);
    const w = layer.sw * fit * (layer.scale / 100), h = layer.sh * fit * (layer.scale / 100);
    const cx = W / 2 + layer.x + (layer.slide || 0) * W, cy = H / 2 + layer.y;
    const r = (layer.rotation * Math.PI) / 180, cs = Math.cos(r), sn = Math.sin(r);
    // The anchor point (pixels from the layer centre, before scaling) lands on the position.
    const k = layer.scale / 100, ax = (layer.anchorX || 0) * k, ay = (layer.anchorY || 0) * k;
    // pos (0..1) -> pixels -> NDC; y flipped (texture origin top-left).
    const a = (w * cs) * 2 / W, b = (w * sn) * -2 / H;
    const c = (-h * sn) * 2 / W, d = (h * cs) * -2 / H;
    const lx = -w / 2 - ax, ly = -h / 2 - ay;
    const ox = ((cx + cs * lx - sn * ly) * 2) / W - 1;
    const oy = 1 - ((cy + sn * lx + cs * ly) * 2) / H;
    gl.uniformMatrix3fv(this.u.m, false, [a, b, 0, c, d, 0, ox, oy, 1]);
    gl.uniform1i(this.u.tex, 0);
    gl.uniform2f(this.u.texSize, layer.sw, layer.sh);
    gl.uniform1f(this.u.opacity, Math.max(0, Math.min(1, layer.opacity / 100)));
    const g = layer.color || {};
    this.bindLut(g.lut);
    gl.uniform1f(this.u.exposure, g.exposure || 0);
    gl.uniform1f(this.u.contrast, (g.contrast || 0) / 100);
    gl.uniform1f(this.u.highlights, (g.highlights || 0) / 100);
    gl.uniform1f(this.u.shadows, (g.shadows || 0) / 100);
    gl.uniform1f(this.u.saturation, (g.saturation ?? 100) / 100);
    gl.uniform1f(this.u.vibrance, (g.vibrance || 0) / 100);
    gl.uniform1f(this.u.temperature, (g.temperature || 0) / 100);
    gl.uniform1f(this.u.tint, (g.tint || 0) / 100);
    gl.uniform1f(this.u.vignette, (g.vignette || 0) / 100);
    gl.uniform3fv(this.u.lift, g.lift || [0, 0, 0]);
    gl.uniform3fv(this.u.gamma, g.gamma || [0, 0, 0]);
    gl.uniform3fv(this.u.gain, g.gain || [0, 0, 0]);
    const fx = Object.fromEntries((layer.effects || []).filter((e) => e.on !== false).map((e) => [e.type, e.params]));
    gl.uniform1f(this.u.blur, fx.blur ? fx.blur.amount * (layer.sw / W) * 0.6 : 0);
    gl.uniform1f(this.u.sharpen, fx.sharpen ? fx.sharpen.amount / 100 : 0);
    gl.uniform1f(this.u.bw, fx.bw ? 1 : 0);
    gl.uniform1f(this.u.invertF, fx.invert ? 1 : 0);
    gl.uniform1f(this.u.sepia, fx.sepia ? fx.sepia.amount / 100 : 0);
    gl.uniform1f(this.u.mosaic, fx.mosaic ? fx.mosaic.size * (layer.sw / W) : 0);
    const cr = fx.crop || { left: 0, right: 0, top: 0, bottom: 0 };
    const wipe = layer.wipe || 0;
    gl.uniform4f(this.u.crop, Math.min(0.99, cr.left / 100), Math.min(0.99, cr.right / 100 + wipe), cr.top / 100, cr.bottom / 100);
    if (fx.chroma) {
      const n = parseInt(fx.chroma.color.slice(1), 16);
      gl.uniform3f(this.u.keyColor, ((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255);
      gl.uniform2f(this.u.keyParams, fx.chroma.tolerance / 100 * 0.6, fx.chroma.softness / 100 * 0.4);
    } else gl.uniform2f(this.u.keyParams, -1, 0);
    switch (layer.blend) {
      case "add": gl.blendFunc(gl.ONE, gl.ONE); break;
      case "multiply": gl.blendFunc(gl.DST_COLOR, gl.ONE_MINUS_SRC_ALPHA); break;
      case "screen": gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_COLOR); break;
      default: gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    }
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }

  // Solid colour over the frame (dip transitions).
  fade(color, alpha) {
    if (alpha <= 0) return;
    this.px = this.px || {};
    const key = color.join(",");
    if (!this.px[key]) {
      const c = document.createElement("canvas");
      c.width = c.height = 1;
      const g = c.getContext("2d");
      g.fillStyle = `rgb(${color.map((v) => v * 255).join(",")})`;
      g.fillRect(0, 0, 1, 1);
      this.px[key] = c;
    }
    this.draw({ source: this.px[key], sw: 1, sh: 1, seqW: 1, seqH: 1, x: 0, y: 0, scale: 100, rotation: 0, opacity: alpha * 100, color: {}, effects: [] });
  }
}
