//! Autodesk 3D Studio (.3ds): meshes with texture coordinates, face
//! materials, smoothing groups and diffuse texture maps. Vertices in a .3ds
//! file are already in world space (Z up).

use crate::common::*;
use anyhow::{Result, ensure};
use modeling::math::*;
use modeling::mesh::{Face, Mesh};
use modeling::scene::{Material, Object, Scene};
use std::collections::HashMap;
use std::path::Path;
use std::sync::Arc;

const MAIN: u16 = 0x4D4D;
const VERSION: u16 = 0x0002;
const EDITOR: u16 = 0x3D3D;
const MESH_VERSION: u16 = 0x3D3E;
const OBJECT: u16 = 0x4000;
const TRIMESH: u16 = 0x4100;
const VERTICES: u16 = 0x4110;
const FACES: u16 = 0x4120;
const FACE_MATERIAL: u16 = 0x4130;
const SMOOTHING: u16 = 0x4150;
const UVS: u16 = 0x4140;
const LOCAL_MATRIX: u16 = 0x4160;
const MATERIAL: u16 = 0xAFFF;
const MAT_NAME: u16 = 0xA000;
const MAT_DIFFUSE: u16 = 0xA020;
const MAT_SPECULAR: u16 = 0xA030;
const MAT_SHININESS: u16 = 0xA040;
const MAT_TRANSPARENCY: u16 = 0xA050;
const MAT_SELF_ILLUM: u16 = 0xA084;
const MAT_TEXMAP: u16 = 0xA200;
const MAP_FILE: u16 = 0xA300;
const COLOR_F: u16 = 0x0010;
const COLOR_24: u16 = 0x0011;
const LIN_COLOR_24: u16 = 0x0012;
const PERCENT_I: u16 = 0x0030;
const PERCENT_F: u16 = 0x0031;

struct Chunk<'a> {
    id: u16,
    data: &'a [u8],
}

fn chunks(b: &[u8]) -> Vec<Chunk<'_>> {
    let mut out = Vec::new();
    let mut at = 0usize;
    while at + 6 <= b.len() {
        let id = u16::from_le_bytes([b[at], b[at + 1]]);
        let len = u32::from_le_bytes([b[at + 2], b[at + 3], b[at + 4], b[at + 5]]) as usize;
        if len < 6 || at + len > b.len() {
            break;
        }
        out.push(Chunk { id, data: &b[at + 6..at + len] });
        at += len;
    }
    out
}

fn cstr(b: &[u8]) -> (String, usize) {
    let end = b.iter().position(|&c| c == 0).unwrap_or(b.len());
    (String::from_utf8_lossy(&b[..end]).into_owned(), (end + 1).min(b.len()))
}

fn u16_at(b: &[u8], at: usize) -> Option<u16> {
    Some(u16::from_le_bytes(b.get(at..at + 2)?.try_into().ok()?))
}

fn f32_at(b: &[u8], at: usize) -> Option<f32> {
    Some(f32::from_le_bytes(b.get(at..at + 4)?.try_into().ok()?))
}

fn color(data: &[u8]) -> Option<[f32; 3]> {
    let mut found = None;
    for c in chunks(data) {
        match c.id {
            COLOR_F => found = Some([f32_at(c.data, 0)?, f32_at(c.data, 4)?, f32_at(c.data, 8)?]),
            COLOR_24 | LIN_COLOR_24 if c.data.len() >= 3 => {
                found = Some([c.data[0] as f32 / 255.0, c.data[1] as f32 / 255.0, c.data[2] as f32 / 255.0])
            }
            _ => {}
        }
    }
    found
}

fn percent(data: &[u8]) -> Option<f32> {
    chunks(data).into_iter().find_map(|c| match c.id {
        PERCENT_I => u16_at(c.data, 0).map(|v| v as f32 / 100.0),
        PERCENT_F => f32_at(c.data, 0).map(|v| v / 100.0),
        _ => None,
    })
}

pub fn import(bytes: &[u8], base: Option<&Path>) -> Result<Imported> {
    ensure!(bytes.len() <= 1 << 30, "the 3DS file is too large");
    let top = chunks(bytes);
    let main = top.iter().find(|c| c.id == MAIN);
    ensure!(main.is_some(), "this is not a 3DS file");
    let mut materials = Vec::new();
    let mut by_name: HashMap<String, u32> = HashMap::new();
    let mut parts = Vec::new();
    for editor in chunks(main.unwrap().data).into_iter().filter(|c| c.id == EDITOR) {
        let inner = chunks(editor.data);
        for m in inner.iter().filter(|c| c.id == MATERIAL) {
            let mut mat = Material::new("Material");
            for c in chunks(m.data) {
                match c.id {
                    MAT_NAME => mat.name = clean_name(&cstr(c.data).0, "Material"),
                    MAT_DIFFUSE => {
                        if let Some(rgb) = color(c.data) {
                            mat.color = [rgb[0], rgb[1], rgb[2], mat.color[3]];
                        }
                    }
                    MAT_TRANSPARENCY => {
                        if let Some(t) = percent(c.data) {
                            mat.color[3] = (1.0 - t).clamp(0.0, 1.0);
                        }
                    }
                    MAT_SHININESS => {
                        if let Some(s) = percent(c.data) {
                            mat.roughness = (1.0 - s).clamp(0.0, 1.0);
                        }
                    }
                    MAT_SELF_ILLUM => {
                        if let Some(s) = percent(c.data) {
                            mat.emissive = [mat.color[0] * s, mat.color[1] * s, mat.color[2] * s];
                        }
                    }
                    MAT_TEXMAP => {
                        if let Some(file) =
                            chunks(c.data).into_iter().find(|x| x.id == MAP_FILE).map(|x| cstr(x.data).0)
                            && let Some((data, mime)) = texture_near(base, &file)
                        {
                            mat.texture = Some(Arc::new(data));
                            mat.texture_mime = mime;
                        }
                    }
                    _ => {}
                }
            }
            by_name.insert(mat.name.clone(), materials.len() as u32);
            materials.push(mat);
        }
        for o in inner.iter().filter(|c| c.id == OBJECT) {
            let (name, skip) = cstr(o.data);
            for tm in chunks(&o.data[skip..]).into_iter().filter(|c| c.id == TRIMESH) {
                let mut mesh = Mesh::default();
                let mut uvs: Vec<V2> = Vec::new();
                let mut tris: Vec<[u32; 3]> = Vec::new();
                let mut face_mat: Vec<u32> = Vec::new();
                let mut smooth: Vec<bool> = Vec::new();
                let parts_in = chunks(tm.data);
                for c in &parts_in {
                    match c.id {
                        VERTICES => {
                            let n = u16_at(c.data, 0).unwrap_or(0) as usize;
                            for i in 0..n {
                                let at = 2 + i * 12;
                                let (Some(x), Some(y), Some(z)) =
                                    (f32_at(c.data, at), f32_at(c.data, at + 4), f32_at(c.data, at + 8))
                                else {
                                    break;
                                };
                                mesh.verts.push([x, y, z]);
                            }
                        }
                        UVS => {
                            let n = u16_at(c.data, 0).unwrap_or(0) as usize;
                            for i in 0..n {
                                let at = 2 + i * 8;
                                let (Some(u), Some(v)) = (f32_at(c.data, at), f32_at(c.data, at + 4)) else { break };
                                uvs.push([u, v]);
                            }
                        }
                        FACES => {
                            let n = u16_at(c.data, 0).unwrap_or(0) as usize;
                            for i in 0..n {
                                let at = 2 + i * 8;
                                let (Some(a), Some(b), Some(cc)) =
                                    (u16_at(c.data, at), u16_at(c.data, at + 2), u16_at(c.data, at + 4))
                                else {
                                    break;
                                };
                                tris.push([a as u32, b as u32, cc as u32]);
                            }
                            face_mat = vec![u32::MAX; tris.len()];
                            smooth = vec![false; tris.len()];
                            for sub in chunks(c.data.get(2 + n * 8..).unwrap_or(&[])) {
                                match sub.id {
                                    FACE_MATERIAL => {
                                        let (mname, k) = cstr(sub.data);
                                        let mi =
                                            by_name.get(&clean_name(&mname, "Material")).copied().unwrap_or(u32::MAX);
                                        let count = u16_at(sub.data, k).unwrap_or(0) as usize;
                                        for j in 0..count {
                                            if let Some(f) = u16_at(sub.data, k + 2 + j * 2)
                                                && let Some(slot) = face_mat.get_mut(f as usize)
                                            {
                                                *slot = mi;
                                            }
                                        }
                                    }
                                    SMOOTHING => {
                                        for (j, s) in smooth.iter_mut().enumerate() {
                                            *s = sub.data.get(j * 4..j * 4 + 4).is_some_and(|g| g != [0, 0, 0, 0]);
                                        }
                                    }
                                    _ => {}
                                }
                            }
                        }
                        _ => {}
                    }
                }
                let _ = parts_in.iter().any(|c| c.id == LOCAL_MATRIX);
                let n = mesh.verts.len() as u32;
                for (i, t) in tris.iter().enumerate() {
                    if t.iter().any(|&v| v >= n) || t[0] == t[1] || t[1] == t[2] || t[0] == t[2] {
                        continue;
                    }
                    let uv = t.iter().map(|&v| uvs.get(v as usize).copied().unwrap_or([0.0, 0.0])).collect();
                    mesh.faces.push(Face { v: t.to_vec(), uv, material: face_mat[i], smooth: smooth[i] });
                }
                if !mesh.faces.is_empty() {
                    parts.push(Part { name: clean_name(&name, "Object"), mesh, world: I4 });
                }
            }
        }
    }
    let scene = scene_from(parts, materials)?;
    Ok(Imported { scene, notes: Vec::new(), turn: Some(Z_TO_Y), unit: 1.0 })
}

struct W(Vec<u8>);

impl W {
    fn chunk(&mut self, id: u16, body: impl FnOnce(&mut W)) {
        let start = self.0.len();
        self.0.extend_from_slice(&id.to_le_bytes());
        self.0.extend_from_slice(&[0; 4]);
        body(self);
        let len = (self.0.len() - start) as u32;
        self.0[start + 2..start + 6].copy_from_slice(&len.to_le_bytes());
    }

    fn u16(&mut self, v: u16) {
        self.0.extend_from_slice(&v.to_le_bytes());
    }

    fn f32(&mut self, v: f32) {
        self.0.extend_from_slice(&v.to_le_bytes());
    }

    fn cstr(&mut self, s: &str) {
        self.0.extend_from_slice(s.as_bytes());
        self.0.push(0);
    }

    fn color(&mut self, id: u16, c: [f32; 3]) {
        self.chunk(id, |w| {
            w.chunk(COLOR_24, |w| w.0.extend(c.iter().map(|x| (x.clamp(0.0, 1.0) * 255.0).round() as u8)));
            w.chunk(LIN_COLOR_24, |w| w.0.extend(c.iter().map(|x| (x.clamp(0.0, 1.0) * 255.0).round() as u8)));
        });
    }

    fn percent(&mut self, id: u16, p: f32) {
        self.chunk(id, |w| w.chunk(PERCENT_I, |w| w.u16((p.clamp(0.0, 1.0) * 100.0).round() as u16)));
    }
}

/// 3DS names are limited; keep them short and unique.
fn short(name: &str, used: &mut std::collections::HashSet<String>, limit: usize) -> String {
    let base: String = name.chars().filter(|c| c.is_ascii_graphic()).take(limit).collect();
    let base = if base.is_empty() { "Object".to_string() } else { base };
    let mut s = base.clone();
    let mut n = 1;
    while !used.insert(s.clone()) {
        let tail = n.to_string();
        s = format!("{}{tail}", &base[..base.len().min(limit - tail.len())]);
        n += 1;
    }
    s
}

pub fn export(
    scene: &Scene,
    evaluate: &dyn Fn(&Object) -> Mesh,
    options: &ExportOptions,
    selected: Option<&[u32]>,
    texture_names: &HashMap<usize, String>,
) -> Result<Vec<u8>> {
    let items = items(scene, evaluate, selected, options.up.unwrap_or(Up::Z), options.scale)?;
    let mut used = std::collections::HashSet::new();
    let mat_names: Vec<String> = scene.materials.iter().map(|m| short(&m.name, &mut used, 16)).collect();
    /// Each object: triangles with a vertex per (position, uv), split at 65535.
    struct Piece {
        name: String,
        verts: Vec<V3>,
        uvs: Vec<V2>,
        tris: Vec<[u16; 3]>,
        mats: Vec<u32>,
        smooth: Vec<bool>,
    }
    let mut pieces: Vec<Piece> = Vec::new();
    let mut names = std::collections::HashSet::new();
    for it in &items {
        let flip = is_mirror(&it.world);
        let mut piece = Piece {
            name: short(&it.object.name, &mut names, 10),
            verts: Vec::new(),
            uvs: Vec::new(),
            tris: Vec::new(),
            mats: Vec::new(),
            smooth: Vec::new(),
        };
        let mut keys: HashMap<(u32, [u32; 2]), u16> = HashMap::new();
        for (fi, f) in it.mesh.faces.iter().enumerate() {
            for t in it.mesh.triangulate(fi) {
                if piece.verts.len() > 65530 {
                    let full = std::mem::replace(
                        &mut piece,
                        Piece {
                            name: short(&it.object.name, &mut names, 10),
                            verts: Vec::new(),
                            uvs: Vec::new(),
                            tris: Vec::new(),
                            mats: Vec::new(),
                            smooth: Vec::new(),
                        },
                    );
                    pieces.push(full);
                    keys.clear();
                }
                let mut ids = [0u16; 3];
                for (k, &c) in t.iter().enumerate() {
                    let v = f.v[c];
                    let uv = f.uv[c];
                    ids[k] = *keys.entry((v, [uv[0].to_bits(), uv[1].to_bits()])).or_insert_with(|| {
                        piece.verts.push(transform_point(&it.world, it.mesh.verts[v as usize]));
                        piece.uvs.push(uv);
                        (piece.verts.len() - 1) as u16
                    });
                }
                if flip {
                    ids.swap(1, 2);
                }
                piece.tris.push(ids);
                piece.mats.push(f.material);
                piece.smooth.push(f.smooth);
            }
        }
        pieces.push(piece);
    }
    let mut w = W(Vec::new());
    w.chunk(MAIN, |w| {
        w.chunk(VERSION, |w| w.0.extend_from_slice(&3u32.to_le_bytes()));
        w.chunk(EDITOR, |w| {
            w.chunk(MESH_VERSION, |w| w.0.extend_from_slice(&3u32.to_le_bytes()));
            for (i, m) in scene.materials.iter().enumerate() {
                w.chunk(MATERIAL, |w| {
                    w.chunk(MAT_NAME, |w| w.cstr(&mat_names[i]));
                    w.color(0xA010, [m.color[0] * 0.2, m.color[1] * 0.2, m.color[2] * 0.2]);
                    w.color(MAT_DIFFUSE, [m.color[0], m.color[1], m.color[2]]);
                    w.color(MAT_SPECULAR, [1.0 - m.roughness; 3]);
                    w.percent(MAT_SHININESS, 1.0 - m.roughness);
                    w.percent(MAT_TRANSPARENCY, 1.0 - m.color[3]);
                    let glow = m.emissive.iter().cloned().fold(0.0f32, f32::max);
                    w.percent(MAT_SELF_ILLUM, glow);
                    if let Some(file) = texture_names.get(&i) {
                        w.chunk(MAT_TEXMAP, |w| {
                            w.percent(0x0030, 1.0);
                            w.chunk(MAP_FILE, |w| w.cstr(file));
                        });
                    }
                });
            }
            w.chunk(0x0100, |w| w.f32(1.0));
            for p in &pieces {
                w.chunk(OBJECT, |w| {
                    w.cstr(&p.name);
                    w.chunk(TRIMESH, |w| {
                        w.chunk(VERTICES, |w| {
                            w.u16(p.verts.len() as u16);
                            for v in &p.verts {
                                v.iter().for_each(|&x| w.f32(x));
                            }
                        });
                        w.chunk(UVS, |w| {
                            w.u16(p.uvs.len() as u16);
                            for u in &p.uvs {
                                w.f32(u[0]);
                                w.f32(u[1]);
                            }
                        });
                        w.chunk(LOCAL_MATRIX, |w| {
                            for v in [1.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0] {
                                w.f32(v);
                            }
                        });
                        w.chunk(FACES, |w| {
                            w.u16(p.tris.len().min(65535) as u16);
                            for t in p.tris.iter().take(65535) {
                                t.iter().for_each(|&i| w.u16(i));
                                w.u16(7);
                            }
                            let mut mats: Vec<u32> = p.mats.clone();
                            mats.sort_unstable();
                            mats.dedup();
                            for m in mats {
                                let Some(name) = mat_names.get(m as usize) else { continue };
                                let faces: Vec<u16> = (0..p.tris.len().min(65535))
                                    .filter(|&f| p.mats[f] == m)
                                    .map(|f| f as u16)
                                    .collect();
                                w.chunk(FACE_MATERIAL, |w| {
                                    w.cstr(name);
                                    w.u16(faces.len() as u16);
                                    faces.iter().for_each(|&f| w.u16(f));
                                });
                            }
                            w.chunk(SMOOTHING, |w| {
                                for s in p.smooth.iter().take(65535) {
                                    w.0.extend_from_slice(&(*s as u32).to_le_bytes());
                                }
                            });
                        });
                    });
                });
            }
        });
    });
    Ok(w.0)
}
