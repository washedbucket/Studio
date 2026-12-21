//! glTF 2.0 import and export: binary .glb, .gltf with embedded or separate buffers, meshes with normals and UVs, PBR
//! materials and textures. Skins and their animations come in as skeletons.

mod rig;

use anyhow::{Context, Result, bail, ensure};
use modeling::math::*;
use modeling::mesh::{Face, Mesh};
use modeling::scene::{Material, Object, Scene};
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashMap};
use std::sync::Arc;

pub const MAX_BYTES: usize = 512 << 20;
const MAX_VERTS: usize = 6_000_000;

struct Container {
    doc: Value,
    bins: Vec<Vec<u8>>,
    base: Option<std::path::PathBuf>,
}

/// Reads a buffer or image URI: embedded base64 data or a file next to the model.
fn load_uri(uri: &str, base: Option<&std::path::Path>) -> Result<Vec<u8>> {
    if let Some(rest) = uri.strip_prefix("data:") {
        let (_, data) = rest.split_once(";base64,").context("embedded data must be base64")?;
        return crate::common::base64_decode(data);
    }
    let name = crate::common::percent_decode(uri);
    let dir = base.and_then(|b| b.parent()).context("an external file cannot be found without the model's folder")?;
    let path = dir.join(&name);
    let meta = std::fs::metadata(&path).with_context(|| format!("{name} is missing next to the model"))?;
    ensure!(meta.is_file() && meta.len() <= MAX_BYTES as u64, "{name} is missing or too large");
    std::fs::read(&path).with_context(|| format!("cannot read {name}"))
}

fn check_required(doc: &Value) -> Result<()> {
    let required: Vec<&str> =
        doc["extensionsRequired"].as_array().into_iter().flatten().filter_map(Value::as_str).collect();
    ensure!(
        !required
            .iter()
            .any(|x| x.contains("draco") || x.contains("meshopt") || x.contains("basisu") || x.contains("ktx")),
        "this model is compressed ({}) and cannot be opened",
        required.join(", ")
    );
    Ok(())
}

/// A .gltf (JSON) file with embedded or separate buffers.
fn parse_json(bytes: &[u8], base: Option<&std::path::Path>) -> Result<Container> {
    ensure!(bytes.len() <= MAX_BYTES, "the model file is too large");
    let doc: Value = serde_json::from_slice(bytes).context("the glTF file is not valid JSON")?;
    ensure!(doc["asset"]["version"].as_str().is_some_and(|v| v.starts_with('2')), "only glTF 2.0 is supported");
    check_required(&doc)?;
    let mut bins = Vec::new();
    for b in doc["buffers"].as_array().into_iter().flatten() {
        bins.push(match b["uri"].as_str() {
            Some(uri) => load_uri(uri, base)?,
            None => Vec::new(),
        });
    }
    Ok(Container { doc, bins, base: base.map(|b| b.to_path_buf()) })
}

fn parse(bytes: &[u8]) -> Result<Container> {
    ensure!(bytes.len() >= 20 && &bytes[0..4] == b"glTF", "this is not a binary glTF (.glb) file");
    ensure!(bytes.len() <= MAX_BYTES, "the model file is too large");
    let version = u32::from_le_bytes(bytes[4..8].try_into()?);
    ensure!(version == 2, "only glTF 2.0 is supported");
    let total = (u32::from_le_bytes(bytes[8..12].try_into()?) as usize).min(bytes.len());
    let (mut offset, mut doc, mut bin) = (12usize, None, Vec::new());
    while offset + 8 <= total {
        let length = u32::from_le_bytes(bytes[offset..offset + 4].try_into()?) as usize;
        let kind = &bytes[offset + 4..offset + 8];
        ensure!(offset + 8 + length <= total, "the model file is truncated");
        let chunk = &bytes[offset + 8..offset + 8 + length];
        if kind == b"JSON" {
            doc = Some(serde_json::from_slice::<Value>(chunk).context("the scene description is not valid JSON")?);
        } else if kind == b"BIN\0" && bin.is_empty() {
            bin = chunk.to_vec();
        }
        offset += 8 + length.div_ceil(4) * 4;
    }
    let doc = doc.context("the model has no scene description")?;
    check_required(&doc)?;
    // Buffer 0 is the GLB's own chunk; others may be external files.
    let mut bins = vec![bin];
    for b in doc["buffers"].as_array().into_iter().flatten().skip(1) {
        bins.push(b["uri"].as_str().map(|u| load_uri(u, None)).transpose()?.unwrap_or_default());
    }
    Ok(Container { doc, bins, base: None })
}

impl Container {
    fn view(&self, index: usize) -> Result<&[u8]> {
        let v = self.doc["bufferViews"].get(index).context("a buffer view is missing")?;
        let start = v["byteOffset"].as_u64().unwrap_or(0) as usize;
        let length = v["byteLength"].as_u64().context("a buffer view has no length")? as usize;
        let bin = self.bins.get(v["buffer"].as_u64().unwrap_or(0) as usize).context("a buffer is missing")?;
        bin.get(start..start.checked_add(length).context("bad buffer view")?).context("a buffer view is out of range")
    }

    fn accessor(&self, index: usize) -> Result<Vec<f32>> {
        let a = self.doc["accessors"].get(index).context("an accessor is missing")?;
        ensure!(a.get("sparse").is_none(), "sparse accessors are not supported");
        let count = a["count"].as_u64().context("accessor without count")? as usize;
        ensure!(count <= MAX_VERTS * 3, "an accessor is too large");
        let width = match a["type"].as_str().unwrap_or("") {
            "SCALAR" => 1,
            "VEC2" => 2,
            "VEC3" => 3,
            "VEC4" => 4,
            "MAT4" => 16,
            other => bail!("unsupported accessor type {other}"),
        };
        let kind = a["componentType"].as_u64().unwrap_or(0);
        let size = match kind {
            5120 | 5121 => 1,
            5122 | 5123 => 2,
            5125 | 5126 => 4,
            other => bail!("unsupported component type {other}"),
        };
        let normalized = a["normalized"].as_bool().unwrap_or(false);
        let Some(view_index) = a["bufferView"].as_u64() else { return Ok(vec![0.0; count * width]) };
        let view = self.view(view_index as usize)?;
        let stride = self.doc["bufferViews"][view_index as usize]["byteStride"]
            .as_u64()
            .map(|s| s as usize)
            .unwrap_or(size * width)
            .max(size * width);
        let base = a["byteOffset"].as_u64().unwrap_or(0) as usize;
        let mut out = Vec::with_capacity(count * width);
        for i in 0..count {
            for c in 0..width {
                let at = base + i * stride + c * size;
                let raw = view.get(at..at + size).context("an accessor reads past its buffer")?;
                out.push(match kind {
                    5126 => f32::from_le_bytes(raw.try_into()?),
                    5125 => u32::from_le_bytes(raw.try_into()?) as f32,
                    5123 => {
                        let v = u16::from_le_bytes(raw.try_into()?) as f32;
                        if normalized { v / 65535.0 } else { v }
                    }
                    5121 => {
                        let v = raw[0] as f32;
                        if normalized { v / 255.0 } else { v }
                    }
                    5122 => {
                        let v = i16::from_le_bytes(raw.try_into()?) as f32;
                        if normalized { (v / 32767.0).max(-1.0) } else { v }
                    }
                    _ => {
                        let v = raw[0] as i8 as f32;
                        if normalized { (v / 127.0).max(-1.0) } else { v }
                    }
                });
            }
        }
        Ok(out)
    }

    fn indices(&self, index: usize) -> Result<Vec<u32>> {
        let a = self.doc["accessors"].get(index).context("an index accessor is missing")?;
        ensure!(a["type"].as_str() == Some("SCALAR"), "indices must be scalars");
        Ok(self.accessor(index)?.into_iter().map(|v| v as u32).collect())
    }

    fn image(&self, texture: usize) -> Option<(Vec<u8>, String)> {
        let source = self.doc["textures"].get(texture)?["source"].as_u64()? as usize;
        let image = self.doc["images"].get(source)?;
        let data = match image["bufferView"].as_u64() {
            Some(v) => self.view(v as usize).ok()?.to_vec(),
            None => load_uri(image["uri"].as_str()?, self.base.as_deref()).ok()?,
        };
        let kind = crate::common::image_kind(&data)?;
        Some((data, format!("image/{kind}")))
    }
}

fn node_matrix(node: &Value) -> M4 {
    if let Some(a) = node["matrix"].as_array()
        && a.len() == 16
    {
        let mut m = [0.0; 16];
        for (slot, v) in m.iter_mut().zip(a) {
            *slot = v.as_f64().unwrap_or(0.0) as f32;
        }
        return m;
    }
    let n = |name: &str, d: &[f32]| -> Vec<f32> {
        match node[name].as_array() {
            Some(a) if a.len() == d.len() => a.iter().map(|v| v.as_f64().unwrap_or(0.0) as f32).collect(),
            _ => d.to_vec(),
        }
    };
    let (t, r, s) = (n("translation", &[0.0; 3]), n("rotation", &[0.0, 0.0, 0.0, 1.0]), n("scale", &[1.0; 3]));
    trs([t[0], t[1], t[2]], [r[0], r[1], r[2], r[3]], [s[0], s[1], s[2]])
}

fn decompose(m: &M4) -> (V3, V3, V3) {
    let loc = [m[12], m[13], m[14]];
    let mut sx = len([m[0], m[1], m[2]]);
    let sy = len([m[4], m[5], m[6]]);
    let sz = len([m[8], m[9], m[10]]);
    let det =
        m[0] * (m[5] * m[10] - m[6] * m[9]) - m[4] * (m[1] * m[10] - m[2] * m[9]) + m[8] * (m[1] * m[6] - m[2] * m[5]);
    if det < 0.0 {
        sx = -sx;
    }
    let (ax, ay, az) = (
        [m[0] / sx, m[1] / sx, m[2] / sx],
        [m[4] / sy.max(1e-12), m[5] / sy.max(1e-12), m[6] / sy.max(1e-12)],
        [m[8] / sz.max(1e-12), m[9] / sz.max(1e-12), m[10] / sz.max(1e-12)],
    );
    let r = [ax[0], ax[1], ax[2], ay[0], ay[1], ay[2], az[0], az[1], az[2]];
    let sinp = (-r[2]).clamp(-1.0, 1.0);
    let pitch = sinp.asin();
    let (roll, yaw) =
        if sinp.abs() < 0.99999 { (r[5].atan2(r[8]), r[1].atan2(r[0])) } else { (0.0, (-r[3]).atan2(r[4])) };
    (loc, [roll.to_degrees(), pitch.to_degrees(), yaw.to_degrees()], [sx, sy, sz])
}

fn position_key(p: V3) -> [u32; 3] {
    [p[0].to_bits(), p[1].to_bits(), p[2].to_bits()]
}

pub fn import(bytes: &[u8]) -> Result<(Scene, Vec<String>)> {
    build(parse(bytes)?)
}

pub fn import_json(bytes: &[u8], base: Option<&std::path::Path>) -> Result<(Scene, Vec<String>)> {
    build(parse_json(bytes, base)?)
}

fn build(c: Container) -> Result<(Scene, Vec<String>)> {
    let mut notes = Vec::new();
    let mut scene = Scene::default();
    let materials = c.doc["materials"].as_array().cloned().unwrap_or_default();
    for (i, m) in materials.iter().enumerate() {
        let name = m["name"].as_str().map(str::to_string).unwrap_or_else(|| format!("Material {}", i + 1));
        let mut mat = Material::new(&name.chars().filter(|c| !c.is_control()).take(60).collect::<String>());
        let pbr = &m["pbrMetallicRoughness"];
        if let Some(a) = pbr["baseColorFactor"].as_array() {
            for (k, v) in a.iter().take(4).enumerate() {
                mat.color[k] = v.as_f64().unwrap_or(1.0).clamp(0.0, 1.0) as f32;
            }
        }
        mat.metallic = pbr["metallicFactor"].as_f64().unwrap_or(1.0).clamp(0.0, 1.0) as f32;
        mat.roughness = pbr["roughnessFactor"].as_f64().unwrap_or(1.0).clamp(0.0, 1.0) as f32;
        if let Some(a) = m["emissiveFactor"].as_array() {
            for (k, v) in a.iter().take(3).enumerate() {
                mat.emissive[k] = v.as_f64().unwrap_or(0.0).clamp(0.0, 1.0) as f32;
            }
        }
        if let Some(t) = pbr["baseColorTexture"]["index"].as_u64() {
            match c.image(t as usize) {
                Some((data, mime)) => {
                    mat.texture = Some(Arc::new(data));
                    mat.texture_mime = mime;
                }
                None => notes.push(format!("the texture of {name} could not be read")),
            }
        }
        scene.materials.push(mat);
    }
    let default_material = scene.materials.len() as u32;
    let mut used_default = false;
    let scene_index = c.doc["scene"].as_u64().unwrap_or(0) as usize;
    let roots: Vec<usize> = match c.doc["scenes"].get(scene_index) {
        Some(s) => s["nodes"].as_array().into_iter().flatten().filter_map(Value::as_u64).map(|n| n as usize).collect(),
        None => (0..c.doc["nodes"].as_array().map_or(0, Vec::len)).collect(),
    };
    let mut stack: Vec<(usize, M4, usize)> = roots.into_iter().rev().map(|n| (n, I4, 0)).collect();
    let mut total_verts = 0usize;
    let mut skinned = false;
    while let Some((node_index, parent, depth)) = stack.pop() {
        ensure!(depth < 64, "the node hierarchy is too deep");
        let node = c.doc["nodes"].get(node_index).context("a node is missing")?;
        let world = mat_mul(&parent, &node_matrix(node));
        if let Some(children) = node["children"].as_array() {
            for ch in children.iter().rev().filter_map(Value::as_u64) {
                stack.push((ch as usize, world, depth + 1));
            }
        }
        let Some(mesh_index) = node["mesh"].as_u64() else { continue };
        let mesh_doc = c.doc["meshes"].get(mesh_index as usize).context("a mesh is missing")?;
        let mut mesh = Mesh::default();
        let mut welded: HashMap<[u32; 3], u32> = HashMap::new();
        for prim in mesh_doc["primitives"].as_array().into_iter().flatten() {
            let mode = prim["mode"].as_u64().unwrap_or(4);
            let Some(pos_index) = prim["attributes"]["POSITION"].as_u64() else { continue };
            let pos = c.accessor(pos_index as usize)?;
            ensure!(pos.len() % 3 == 0, "positions are malformed");
            let count = pos.len() / 3;
            total_verts += count;
            ensure!(total_verts <= MAX_VERTS, "the model has too many vertices");
            let normals = match prim["attributes"]["NORMAL"].as_u64() {
                Some(i) => Some(c.accessor(i as usize)?),
                None => None,
            };
            let uvs = match prim["attributes"]["TEXCOORD_0"].as_u64() {
                Some(i) => Some(c.accessor(i as usize)?),
                None => None,
            };
            let indices: Vec<u32> = match prim["indices"].as_u64() {
                Some(i) => c.indices(i as usize)?,
                None => (0..count as u32).collect(),
            };
            ensure!(indices.iter().all(|&i| (i as usize) < count), "an index points outside the vertex list");
            let mut tris: Vec<[u32; 3]> = Vec::new();
            match mode {
                4 => tris.extend(indices.as_chunks::<3>().0.iter().map(|t| [t[0], t[1], t[2]])),
                5 => {
                    for i in 2..indices.len() {
                        tris.push(if i % 2 == 0 {
                            [indices[i - 2], indices[i - 1], indices[i]]
                        } else {
                            [indices[i - 1], indices[i - 2], indices[i]]
                        });
                    }
                }
                6 => {
                    for i in 2..indices.len() {
                        tris.push([indices[0], indices[i - 1], indices[i]]);
                    }
                }
                _ => continue,
            }
            let mut map: BTreeMap<u32, u32> = BTreeMap::new();
            let mut local = |i: u32, mesh: &mut Mesh| -> u32 {
                *map.entry(i).or_insert_with(|| {
                    let p = [pos[i as usize * 3], pos[i as usize * 3 + 1], pos[i as usize * 3 + 2]];
                    *welded.entry(position_key(p)).or_insert_with(|| mesh.push_vert(p))
                })
            };
            let material = match prim["material"].as_u64() {
                Some(m) if (m as usize) < materials.len() => m as u32,
                _ => {
                    used_default = true;
                    default_material
                }
            };
            for t in tris {
                let v = [local(t[0], &mut mesh), local(t[1], &mut mesh), local(t[2], &mut mesh)];
                if v[0] == v[1] || v[1] == v[2] || v[0] == v[2] {
                    continue;
                }
                let mut face = Face::new(v.to_vec());
                face.material = material;
                if let Some(u) = &uvs {
                    for (k, &i) in t.iter().enumerate() {
                        face.uv[k] = [u[i as usize * 2], 1.0 - u[i as usize * 2 + 1]];
                    }
                }
                if let Some(n) = &normals {
                    let p: Vec<V3> = v.iter().map(|&i| mesh.verts[i as usize]).collect();
                    let fn_ = modeling::mesh::newell(&p);
                    face.smooth = t.iter().any(|&i| {
                        let vn = [n[i as usize * 3], n[i as usize * 3 + 1], n[i as usize * 3 + 2]];
                        dot(norm(vn), fn_) < 0.9995
                    });
                }
                mesh.faces.push(face);
            }
        }
        if mesh.faces.is_empty() {
            continue;
        }
        let mut game = Value::Null;
        if let Some(skin) = node["skin"].as_u64() {
            match rig::skeleton(&c, skin as usize) {
                Ok(skeleton) => {
                    game = json!({ "skeleton": skeleton });
                    skinned = true;
                }
                Err(e) => notes.push(format!("a skeleton could not be read: {e:#}")),
            }
        }
        // A skinned mesh already stands in its skeleton's space; its node's transform does not apply.
        let (location, rotation, scale) = decompose(if game.is_null() { &world } else { &I4 });
        scene.next += 1;
        let name = node["name"].as_str().or(mesh_doc["name"].as_str()).unwrap_or("Object");
        let name: String = name.chars().filter(|c| !c.is_control()).take(80).collect();
        let name = scene.unique_name(&name);
        scene.objects.push(Arc::new(Object {
            id: scene.next,
            name,
            mesh,
            location,
            rotation,
            scale,
            modifiers: Vec::new(),
            visible: true,
            game,
            version: 0,
        }));
    }
    if used_default {
        scene.materials.push(Material::new("Material"));
    }
    ensure!(!scene.objects.is_empty(), "the model has no meshes to edit");
    if skinned {
        notes.push("skeletons came in without the file's vertex weights; bones are weighed by distance".to_string());
    } else if c.doc["animations"].as_array().is_some_and(|a| !a.is_empty()) {
        notes.push("animations of unskinned objects are not imported".to_string());
    }
    Ok((scene, notes))
}

pub fn export(scene: &Scene, evaluate: &dyn Fn(&Object) -> Mesh) -> Result<Vec<u8>> {
    let (doc, mut bin) = document(scene, evaluate)?;
    let mut json_bytes = serde_json::to_vec(&doc)?;
    while json_bytes.len() % 4 != 0 {
        json_bytes.push(b' ');
    }
    while bin.len() % 4 != 0 {
        bin.push(0);
    }
    let total = 12 + 8 + json_bytes.len() + 8 + bin.len();
    ensure!(total < u32::MAX as usize, "the model is too large for a GLB file");
    let mut out = Vec::with_capacity(total);
    out.extend_from_slice(b"glTF");
    out.extend_from_slice(&2u32.to_le_bytes());
    out.extend_from_slice(&(total as u32).to_le_bytes());
    out.extend_from_slice(&(json_bytes.len() as u32).to_le_bytes());
    out.extend_from_slice(b"JSON");
    out.extend_from_slice(&json_bytes);
    out.extend_from_slice(&(bin.len() as u32).to_le_bytes());
    out.extend_from_slice(b"BIN\0");
    out.extend_from_slice(&bin);
    Ok(out)
}

/// A .gltf file and its .bin buffer (textures live in the buffer).
pub fn export_separate(
    scene: &Scene,
    evaluate: &dyn Fn(&Object) -> Mesh,
    bin_name: &str,
) -> Result<(Vec<u8>, Vec<u8>)> {
    let (mut doc, bin) = document(scene, evaluate)?;
    doc["buffers"][0]["uri"] = json!(bin_name);
    Ok((serde_json::to_vec_pretty(&doc)?, bin))
}

fn document(scene: &Scene, evaluate: &dyn Fn(&Object) -> Mesh) -> Result<(Value, Vec<u8>)> {
    let mut bin: Vec<u8> = Vec::new();
    let mut views: Vec<Value> = Vec::new();
    let mut accessors: Vec<Value> = Vec::new();
    let mut nodes: Vec<Value> = Vec::new();
    let mut meshes: Vec<Value> = Vec::new();
    let mut push_view = |bin: &mut Vec<u8>, data: &[u8], target: Option<u32>| -> usize {
        while !bin.len().is_multiple_of(4) {
            bin.push(0);
        }
        let mut v = json!({"buffer": 0, "byteOffset": bin.len(), "byteLength": data.len()});
        if let Some(t) = target {
            v["target"] = json!(t);
        }
        bin.extend_from_slice(data);
        views.push(v);
        views.len() - 1
    };
    let mut images: Vec<Value> = Vec::new();
    let mut textures: Vec<Value> = Vec::new();
    let mut material_docs: Vec<Value> = Vec::new();
    for m in &scene.materials {
        let mut pbr = json!({"baseColorFactor": m.color, "metallicFactor": m.metallic, "roughnessFactor": m.roughness});
        if let Some(t) = &m.texture {
            let view = push_view(&mut bin, t, None);
            images.push(json!({"bufferView": view, "mimeType": if m.texture_mime.is_empty() { "image/png" } else { &m.texture_mime }}));
            textures.push(json!({"source": images.len() - 1, "sampler": 0}));
            pbr["baseColorTexture"] = json!({"index": textures.len() - 1});
        }
        let mut doc = json!({"name": m.name, "pbrMetallicRoughness": pbr, "emissiveFactor": m.emissive});
        if m.color[3] < 1.0 {
            doc["alphaMode"] = json!("BLEND");
        }
        material_docs.push(doc);
    }
    for o in scene.objects.iter().filter(|o| o.visible) {
        let mesh = evaluate(o);
        let vn = mesh.vertex_normals();
        let mut by_material: BTreeMap<u32, Vec<(usize, [usize; 3])>> = BTreeMap::new();
        for (fi, f) in mesh.faces.iter().enumerate() {
            for t in mesh.triangulate(fi) {
                by_material.entry(f.material).or_default().push((fi, t));
            }
        }
        let mut primitives = Vec::new();
        for (material, tris) in by_material {
            let mut keys: HashMap<[u32; 8], u32> = HashMap::new();
            let (mut pos, mut nrm, mut uv, mut idx): (Vec<f32>, Vec<f32>, Vec<f32>, Vec<u32>) =
                (Vec::new(), Vec::new(), Vec::new(), Vec::new());
            for (fi, t) in tris {
                let f = &mesh.faces[fi];
                let fnormal = mesh.face_normal(fi);
                for &k in &t {
                    let p = mesh.verts[f.v[k] as usize];
                    let n = if f.smooth { vn[f.v[k] as usize] } else { fnormal };
                    let u = [f.uv[k][0], 1.0 - f.uv[k][1]];
                    let key = [
                        p[0].to_bits(),
                        p[1].to_bits(),
                        p[2].to_bits(),
                        n[0].to_bits(),
                        n[1].to_bits(),
                        n[2].to_bits(),
                        u[0].to_bits(),
                        u[1].to_bits(),
                    ];
                    let next = (pos.len() / 3) as u32;
                    let id = *keys.entry(key).or_insert_with(|| {
                        pos.extend_from_slice(&p);
                        nrm.extend_from_slice(&n);
                        uv.extend_from_slice(&u);
                        next
                    });
                    idx.push(id);
                }
            }
            let (mut lo, mut hi) = ([f32::MAX; 3], [f32::MIN; 3]);
            for p in pos.as_chunks::<3>().0 {
                for k in 0..3 {
                    lo[k] = lo[k].min(p[k]);
                    hi[k] = hi[k].max(p[k]);
                }
            }
            let bytes = |v: &[f32]| -> Vec<u8> { v.iter().flat_map(|x| x.to_le_bytes()).collect() };
            let count = pos.len() / 3;
            let pv = push_view(&mut bin, &bytes(&pos), Some(34962));
            accessors.push(
                json!({"bufferView": pv, "componentType": 5126, "count": count, "type": "VEC3", "min": lo, "max": hi}),
            );
            let a_pos = accessors.len() - 1;
            let nv = push_view(&mut bin, &bytes(&nrm), Some(34962));
            accessors.push(json!({"bufferView": nv, "componentType": 5126, "count": count, "type": "VEC3"}));
            let a_nrm = accessors.len() - 1;
            let uvv = push_view(&mut bin, &bytes(&uv), Some(34962));
            accessors.push(json!({"bufferView": uvv, "componentType": 5126, "count": count, "type": "VEC2"}));
            let a_uv = accessors.len() - 1;
            let iv = push_view(&mut bin, &idx.iter().flat_map(|x| x.to_le_bytes()).collect::<Vec<u8>>(), Some(34963));
            accessors.push(json!({"bufferView": iv, "componentType": 5125, "count": idx.len(), "type": "SCALAR"}));
            let a_idx = accessors.len() - 1;
            let mut prim = json!({"attributes": {"POSITION": a_pos, "NORMAL": a_nrm, "TEXCOORD_0": a_uv}, "indices": a_idx, "mode": 4});
            if (material as usize) < material_docs.len() {
                prim["material"] = json!(material);
            }
            primitives.push(prim);
        }
        if primitives.is_empty() {
            continue;
        }
        meshes.push(json!({"name": o.name, "primitives": primitives}));
        let q = euler_quat(o.rotation);
        nodes.push(json!({"name": o.name, "mesh": meshes.len() - 1, "translation": o.location, "rotation": q, "scale": o.scale}));
    }
    ensure!(!nodes.is_empty(), "there is nothing to export");
    let mut doc = json!({
        "asset": {"version": "2.0", "generator": "Cascade Studio"},
        "scene": 0,
        "scenes": [{"nodes": (0..nodes.len()).collect::<Vec<_>>()}],
        "nodes": nodes, "meshes": meshes, "materials": material_docs,
        "accessors": accessors, "bufferViews": views,
        "buffers": [{"byteLength": bin.len()}],
    });
    if !images.is_empty() {
        doc["images"] = json!(images);
        doc["textures"] = json!(textures);
        doc["samplers"] = json!([{"magFilter": 9729, "minFilter": 9987, "wrapS": 10497, "wrapT": 10497}]);
    }
    Ok((doc, bin))
}
