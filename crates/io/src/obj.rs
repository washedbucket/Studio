//! Wavefront OBJ import and export, with MTL materials and texture files next to the model.

use anyhow::{Result, bail, ensure};
use modeling::math::*;
use modeling::mesh::{Face, Mesh};
use modeling::scene::{Material, Object, Scene};
use std::collections::BTreeMap;
use std::fmt::Write;
use std::sync::Arc;

const MAX_BYTES: usize = 512 << 20;
const MAX_VERTS: usize = 6_000_000;

struct Builder {
    name: String,
    mesh: Mesh,
    map: BTreeMap<usize, u32>,
}

pub fn import(bytes: &[u8]) -> Result<Scene> {
    import_with(bytes, None)
}

/// Material settings from .mtl files next to the model.
fn read_mtl(text: &str, base: Option<&std::path::Path>, out: &mut BTreeMap<String, Material>) {
    let mut current: Option<String> = None;
    for line in text.lines() {
        let line = line.trim();
        let mut parts = line.split_whitespace();
        let Some(key) = parts.next() else { continue };
        let rest: Vec<&str> = parts.collect();
        let nums: Vec<f32> = rest.iter().filter_map(|s| s.parse().ok()).collect();
        if key == "newmtl" {
            let name = rest.join(" ");
            out.insert(
                name.clone(),
                Material::new(&name.chars().filter(|c| !c.is_control()).take(60).collect::<String>()),
            );
            current = Some(name);
            continue;
        }
        let Some(m) = current.as_ref().and_then(|c| out.get_mut(c)) else { continue };
        match key {
            "Kd" if nums.len() >= 3 => m.color = [nums[0], nums[1], nums[2], m.color[3]].map(|x| x.clamp(0.0, 1.0)),
            "Ke" if nums.len() >= 3 => m.emissive = [nums[0], nums[1], nums[2]].map(|x| x.clamp(0.0, 1.0)),
            "d" if !nums.is_empty() => m.color[3] = nums[0].clamp(0.0, 1.0),
            "Tr" if !nums.is_empty() => m.color[3] = (1.0 - nums[0]).clamp(0.0, 1.0),
            "Pm" if !nums.is_empty() => m.metallic = nums[0].clamp(0.0, 1.0),
            "Pr" if !nums.is_empty() => m.roughness = nums[0].clamp(0.0, 1.0),
            "Ns" if !nums.is_empty() => m.roughness = (1.0 - (nums[0].max(0.0) / 1000.0).sqrt()).clamp(0.0, 1.0),
            "map_Kd" if !rest.is_empty() => {
                // Options like -s 1 1 1 come before the file name.
                let file = rest.last().unwrap();
                if let Some((data, mime)) = crate::common::texture_near(base, file) {
                    m.texture = Some(Arc::new(data));
                    m.texture_mime = mime;
                }
            }
            _ => {}
        }
    }
}

pub fn import_with(bytes: &[u8], base: Option<&std::path::Path>) -> Result<Scene> {
    let mut library: BTreeMap<String, Material> = BTreeMap::new();
    ensure!(bytes.len() <= MAX_BYTES, "the OBJ file is too large");
    let text = String::from_utf8_lossy(bytes);
    let mut positions: Vec<V3> = Vec::new();
    let mut uvs: Vec<V2> = Vec::new();
    let mut scene = Scene::default();
    let mut materials: BTreeMap<String, u32> = BTreeMap::new();
    let mut current_material = 0u32;
    let mut smooth = false;
    let mut builders: Vec<Builder> =
        vec![Builder { name: "Object".into(), mesh: Mesh::default(), map: BTreeMap::new() }];
    for (number, line) in text.lines().enumerate() {
        let line = line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let mut parts = line.split_whitespace();
        let Some(key) = parts.next() else { continue };
        let rest: Vec<&str> = parts.collect();
        let float = |s: &str| -> Result<f32> {
            let v: f32 = s.parse().map_err(|_| anyhow::anyhow!("line {}: bad number {s}", number + 1))?;
            ensure!(v.is_finite(), "line {}: invalid number", number + 1);
            Ok(v)
        };
        match key {
            "v" => {
                ensure!(rest.len() >= 3, "line {}: a vertex needs three numbers", number + 1);
                ensure!(positions.len() < MAX_VERTS, "the OBJ file has too many vertices");
                positions.push([float(rest[0])?, float(rest[1])?, float(rest[2])?]);
            }
            "vt" => {
                ensure!(rest.len() >= 2, "line {}: a texture coordinate needs two numbers", number + 1);
                uvs.push([float(rest[0])?, float(rest[1])?]);
            }
            "o" | "g" => {
                let name: String = rest.join(" ").chars().filter(|c| !c.is_control()).take(80).collect();
                if builders.last().is_some_and(|b| b.mesh.faces.is_empty()) {
                    builders.last_mut().unwrap().name = if name.is_empty() { "Object".into() } else { name };
                } else {
                    builders.push(Builder {
                        name: if name.is_empty() { "Object".into() } else { name },
                        mesh: Mesh::default(),
                        map: BTreeMap::new(),
                    });
                }
            }
            "mtllib" => {
                if let Some(dir) = base.and_then(|b| b.parent()) {
                    for name in &rest {
                        let path = dir.join(name);
                        if std::fs::metadata(&path).is_ok_and(|m| m.is_file() && m.len() < 64 << 20)
                            && let Ok(t) = std::fs::read_to_string(&path)
                        {
                            read_mtl(&t, base, &mut library);
                        }
                    }
                }
            }
            "usemtl" => {
                let name = rest.join(" ");
                let next = materials.len() as u32;
                current_material = *materials.entry(name.clone()).or_insert_with(|| {
                    scene.materials.push(library.get(&name).cloned().unwrap_or_else(|| {
                        Material::new(&name.chars().filter(|c| !c.is_control()).take(60).collect::<String>())
                    }));
                    next
                });
            }
            "s" => smooth = rest.first().is_some_and(|v| *v != "off" && *v != "0"),
            "f" => {
                ensure!(rest.len() >= 3, "line {}: a face needs three vertices", number + 1);
                let b = builders.last_mut().unwrap();
                let mut v = Vec::with_capacity(rest.len());
                let mut uv = Vec::with_capacity(rest.len());
                for item in &rest {
                    let mut fields = item.split('/');
                    let pi: i64 = fields
                        .next()
                        .and_then(|s| s.parse().ok())
                        .ok_or_else(|| anyhow::anyhow!("line {}: bad face", number + 1))?;
                    let ti: Option<i64> = fields.next().filter(|s| !s.is_empty()).and_then(|s| s.parse().ok());
                    let at = if pi < 0 { positions.len() as i64 + pi } else { pi - 1 };
                    ensure!(
                        at >= 0 && (at as usize) < positions.len(),
                        "line {}: a face uses a vertex that does not exist",
                        number + 1
                    );
                    let at = at as usize;
                    let id = *b.map.entry(at).or_insert_with(|| {
                        b.mesh.verts.push(positions[at]);
                        (b.mesh.verts.len() - 1) as u32
                    });
                    v.push(id);
                    let u = match ti {
                        Some(t) => {
                            let ui = if t < 0 { uvs.len() as i64 + t } else { t - 1 };
                            uvs.get(ui.max(0) as usize).copied().unwrap_or([0.0, 0.0])
                        }
                        None => [0.0, 0.0],
                    };
                    uv.push(u);
                }
                let mut seen = v.clone();
                seen.sort();
                if seen.windows(2).any(|w| w[0] == w[1]) {
                    continue;
                }
                b.mesh.faces.push(Face { v, uv, material: current_material, smooth });
            }
            _ => {}
        }
    }
    for b in builders {
        if b.mesh.faces.is_empty() {
            continue;
        }
        scene.next += 1;
        let name = scene.unique_name(&b.name);
        scene.objects.push(Arc::new(Object {
            id: scene.next,
            name,
            mesh: b.mesh,
            location: [0.0; 3],
            rotation: [0.0; 3],
            scale: [1.0; 3],
            modifiers: Vec::new(),
            visible: true,
            game: Default::default(),
            version: 0,
        }));
    }
    if scene.objects.is_empty() {
        bail!("the OBJ file has no faces");
    }
    if scene.materials.is_empty() {
        scene.materials.push(Material::new("Material"));
    }
    Ok(scene)
}

pub fn export(scene: &Scene, evaluate: &dyn Fn(&Object) -> Mesh, mtl_name: &str) -> Result<(String, String)> {
    export_with(scene, evaluate, mtl_name, &std::collections::HashMap::new())
}

pub fn export_with(
    scene: &Scene,
    evaluate: &dyn Fn(&Object) -> Mesh,
    mtl_name: &str,
    textures: &std::collections::HashMap<usize, String>,
) -> Result<(String, String)> {
    let mut out = String::new();
    writeln!(out, "# Cascade Studio")?;
    writeln!(out, "mtllib {mtl_name}")?;
    let (mut vbase, mut tbase, mut nbase) = (1usize, 1usize, 1usize);
    let mut wrote = false;
    for o in scene.objects.iter().filter(|o| o.visible) {
        let mesh = evaluate(o);
        if mesh.faces.is_empty() {
            continue;
        }
        wrote = true;
        let m = o.matrix();
        let vn = mesh.vertex_normals();
        writeln!(out, "o {}", o.name.replace(char::is_whitespace, "_"))?;
        for p in &mesh.verts {
            let w = transform_point(&m, *p);
            writeln!(out, "v {} {} {}", w[0], w[1], w[2])?;
        }
        let mut uv_lines = String::new();
        let mut normal_lines = String::new();
        let mut face_lines = String::new();
        let (mut tcount, mut ncount) = (0usize, 0usize);
        let mut last_material = u32::MAX;
        for (fi, f) in mesh.faces.iter().enumerate() {
            if f.material != last_material {
                let name = scene.materials.get(f.material as usize).map_or("Material", |m| m.name.as_str());
                writeln!(face_lines, "usemtl {}", name.replace(char::is_whitespace, "_"))?;
                last_material = f.material;
            }
            let fnormal = mesh.face_normal(fi);
            write!(face_lines, "f")?;
            for (k, &v) in f.v.iter().enumerate() {
                writeln!(uv_lines, "vt {} {}", f.uv[k][0], f.uv[k][1])?;
                tcount += 1;
                let n = transform_dir(&m, if f.smooth { vn[v as usize] } else { fnormal });
                let n = norm(n);
                writeln!(normal_lines, "vn {} {} {}", n[0], n[1], n[2])?;
                ncount += 1;
                write!(face_lines, " {}/{}/{}", vbase + v as usize, tbase + tcount - 1, nbase + ncount - 1)?;
            }
            writeln!(face_lines)?;
        }
        out.push_str(&uv_lines);
        out.push_str(&normal_lines);
        out.push_str(&face_lines);
        vbase += mesh.verts.len();
        tbase += tcount;
        nbase += ncount;
    }
    ensure!(wrote, "there is nothing to export");
    let mut mtl = String::new();
    for (i, m) in scene.materials.iter().enumerate() {
        writeln!(mtl, "newmtl {}", m.name.replace(char::is_whitespace, "_"))?;
        if let Some(t) = textures.get(&i) {
            writeln!(mtl, "map_Kd {t}")?;
        }
        writeln!(mtl, "Pm {}", m.metallic)?;
        writeln!(mtl, "Pr {}", m.roughness)?;
        writeln!(mtl, "Kd {} {} {}", m.color[0], m.color[1], m.color[2])?;
        writeln!(mtl, "Ke {} {} {}", m.emissive[0], m.emissive[1], m.emissive[2])?;
        writeln!(mtl, "Ns {}", (1.0 - m.roughness) * 1000.0)?;
        writeln!(mtl, "d {}", m.color[3])?;
        writeln!(mtl)?;
    }
    Ok((out, mtl))
}
