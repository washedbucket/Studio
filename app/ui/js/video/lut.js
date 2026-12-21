// `.cube` 3D LUTs. A parsed LUT lives inside the clip's grade as base64 RGB bytes, so a project stays
// self-contained.

export function parseCube(text, name) {
  let size = 0, at = 0, bytes = null;
  let lo = [0, 0, 0], hi = [1, 1, 1];
  for (const line of text.split(/\r?\n/)) {
    const f = line.trim().split(/\s+/);
    if (!f[0] || f[0].startsWith("#") || f[0] === "TITLE") continue;
    if (f[0] === "LUT_1D_SIZE") throw new Error("1D LUTs are not read; use a 3D .cube file.");
    if (f[0] === "LUT_3D_SIZE") {
      size = Number(f[1]);
      if (!Number.isInteger(size) || size < 2 || size > 129) throw new Error("The LUT size is not between 2 and 129.");
      bytes = new Uint8Array(size ** 3 * 3);
    } else if (f[0] === "DOMAIN_MIN") lo = f.slice(1, 4).map(Number);
    else if (f[0] === "DOMAIN_MAX") hi = f.slice(1, 4).map(Number);
    else if (Number.isFinite(Number(f[0]))) {
      if (!bytes || f.length < 3 || at >= bytes.length) throw new Error("The LUT data does not match its size.");
      for (let k = 0; k < 3; k++) bytes[at++] = Math.max(0, Math.min(255, Math.round(Number(f[k]) * 255) || 0));
    }
  }
  if (!bytes || at !== bytes.length) throw new Error("The LUT file is incomplete.");
  // Current limit: output is kept at 8 bits and a custom input domain is only honoured as an offset and scale.
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return { name, size, lo, hi, data: btoa(binary) };
}

export const lutBytes = (lut) => Uint8Array.from(atob(lut.data), (c) => c.charCodeAt(0));
