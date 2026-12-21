//! Pieces shared by the format readers and writers: building a scene from
//! posed meshes, axis and unit conversion, base64, image sniffing and the
//! per-object view of a scene that the writers walk.

use anyhow::{Result, ensure};
use modeling::math::*;
use modeling::mesh::Mesh;
use modeling::scene::{Material, Object, Scene};
use std::path::Path;
use std::sync::Arc;

pub const MAX_VERTS: usize = 6_000_000;

/// Z-up files (Blender, 3ds Max, most CAD) to this editor's Y-up space.
pub const Z_TO_Y: M4 = [1.0, 0.0, 0.0, 0.0, 0.0, 0.0, -1.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 0.0, 1.0];
/// This editor's Y-up space to Z-up files.
pub const Y_TO_Z: M4 = [1.0, 0.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, -1.0, 0.0, 0.0, 0.0, 0.0, 0.0, 1.0];

/// Which way is up in a file.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Up {
    Y,
    Z,
}

/// Import settings chosen by the user ("auto" keeps what the file says).
#[derive(Debug, Clone, Copy)]
pub struct ImportOptions {
    pub up: Option<Up>,
    pub scale: f32,
}

impl Default for ImportOptions {
    fn default() -> Self {
        ImportOptions { up: None, scale: 1.0 }
    }
}

/// Export settings.
#[derive(Debug, Clone, Copy)]
pub struct ExportOptions {
    pub up: Option<Up>,
    pub scale: f32,
    pub selected_only: bool,
}

impl Default for ExportOptions {
    fn default() -> Self {
        ExportOptions { up: None, scale: 1.0, selected_only: false }
    }
}

pub fn clean_name(s: &str, fallback: &str) -> String {
    let s: String = s.chars().filter(|c| !c.is_control()).take(80).collect();
    let s = s.trim();
    if s.is_empty() { fallback.to_string() } else { s.to_string() }
}

/// What a reader returns: the scene in the file's own space, plus how to
/// turn it into this editor's (axis turn and unit in meters).
pub struct Imported {
    pub scene: Scene,
    pub notes: Vec<String>,
    /// File axes to Y-up; `None` means the file does not say.
    pub turn: Option<M4>,
    pub unit: f32,
}

impl Imported {
    pub fn plain(scene: Scene) -> Self {
        Imported { scene, notes: Vec::new(), turn: None, unit: 1.0 }
    }
}

/// A mesh with its place in the world, as readers collect them.
pub struct Part {
    pub name: String,
    pub mesh: Mesh,
    pub world: M4,
}

/// Splits a matrix into location, Euler XYZ rotation (degrees) and scale.
pub fn decompose(m: &M4) -> (V3, V3, V3) {
    let loc = [m[12], m[13], m[14]];
    let mut sx = len([m[0], m[1], m[2]]);
    let sy = len([m[4], m[5], m[6]]);
    let sz = len([m[8], m[9], m[10]]);
    let det =
        m[0] * (m[5] * m[10] - m[6] * m[9]) - m[4] * (m[1] * m[10] - m[2] * m[9]) + m[8] * (m[1] * m[6] - m[2] * m[5]);
    if det < 0.0 {
        sx = -sx;
    }
    let sx_ = if sx.abs() < 1e-12 { 1e-12 } else { sx };
    let (ax, ay, az) = (
        [m[0] / sx_, m[1] / sx_, m[2] / sx_],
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

/// Matrix from Euler XYZ degrees (X turns first), the order FBX, USD and this editor use.
pub fn euler_matrix(degrees: V3) -> M4 {
    trs([0.0; 3], euler_quat(degrees), [1.0; 3])
}

pub fn translation(t: V3) -> M4 {
    let mut m = I4;
    m[12] = t[0];
    m[13] = t[1];
    m[14] = t[2];
    m
}

pub fn scaling(s: V3) -> M4 {
    let mut m = I4;
    m[0] = s[0];
    m[5] = s[1];
    m[10] = s[2];
    m
}

pub fn axis_angle(axis: V3, radians: f32) -> M4 {
    let k = norm(axis);
    let h = radians / 2.0;
    trs([0.0; 3], [k[0] * h.sin(), k[1] * h.sin(), k[2] * h.sin(), h.cos()], [1.0; 3])
}

/// Builds a scene from posed parts. Face materials outside the list fall
/// back to a default material.
pub fn scene_from(parts: Vec<Part>, mut materials: Vec<Material>) -> Result<Scene> {
    let mut scene = Scene::default();
    let total: usize = parts.iter().map(|p| p.mesh.verts.len()).sum();
    ensure!(total <= MAX_VERTS, "the model has too many vertices");
    let mut fallback = None;
    for mut part in parts {
        if part.mesh.faces.is_empty() {
            continue;
        }
        ensure!(part.mesh.verts.iter().all(|p| finite3(*p)), "the model has invalid numbers");
        for f in part.mesh.faces.iter_mut() {
            if f.material as usize >= materials.len() {
                f.material = *fallback.get_or_insert(materials.len() as u32);
            }
        }
        if fallback == Some(materials.len() as u32) {
            materials.push(Material::new("Material"));
        }
        let (location, rotation, scale) = decompose(&part.world);
        scene.next += 1;
        let name = scene.unique_name(&part.name);
        scene.objects.push(Arc::new(Object {
            id: scene.next,
            name,
            mesh: part.mesh,
            location,
            rotation,
            scale,
            modifiers: Vec::new(),
            visible: true,
            game: Default::default(),
            version: 0,
        }));
    }
    ensure!(!scene.objects.is_empty(), "the file has no meshes to edit");
    if materials.is_empty() {
        materials.push(Material::new("Material"));
    }
    scene.materials = materials;
    Ok(scene)
}

/// Turns and scales every object of an imported scene: `turn` is a pure
/// rotation (axis conversion), `unit` a uniform scale baked into the meshes.
/// A skeleton's lengths follow its mesh's.
fn scale_skeleton(game: &mut serde_json::Value, unit: f32) {
    let grow = |v: &mut serde_json::Value| {
        for x in v.as_array_mut().into_iter().flatten() {
            *x = serde_json::json!(x.as_f64().unwrap_or(0.0) * unit as f64);
        }
    };
    let Some(skeleton) = game.get_mut("skeleton") else { return };
    for bone in skeleton["bones"].as_array_mut().into_iter().flatten() {
        grow(&mut bone["head"]);
        grow(&mut bone["tail"]);
    }
    for clip in skeleton["clips"].as_object_mut().into_iter().flat_map(|c| c.values_mut()) {
        for keys in clip["bones"].as_object_mut().into_iter().flat_map(|b| b.values_mut()) {
            for key in keys.as_array_mut().into_iter().flatten() {
                grow(&mut key["position"]);
            }
        }
    }
}

pub fn reorient(mut scene: Scene, turn: &M4, unit: f32) -> Scene {
    if *turn == I4 && (unit - 1.0).abs() < 1e-9 {
        return scene;
    }
    for o in scene.objects.iter_mut() {
        let mut obj = (**o).clone();
        if (unit - 1.0).abs() > 1e-9 {
            for p in obj.mesh.verts.iter_mut() {
                *p = mul(*p, unit);
            }
            obj.location = mul(obj.location, unit);
            scale_skeleton(&mut obj.game, unit);
        }
        if *turn != I4 {
            let (l, r, s) = decompose(&mat_mul(turn, &obj.matrix()));
            obj.location = l;
            obj.rotation = r;
            obj.scale = s;
        }
        *o = Arc::new(obj);
    }
    scene
}

/// One object as a writer sees it: modifiers applied and its matrix in the
/// file's space (axis and unit conversion included).
pub struct Item<'a> {
    pub object: &'a Object,
    pub mesh: Mesh,
    pub world: M4,
}

pub fn items<'a>(
    scene: &'a Scene,
    evaluate: &dyn Fn(&Object) -> Mesh,
    selected: Option<&[u32]>,
    file_up: Up,
    scale: f32,
) -> Result<Vec<Item<'a>>> {
    let turn = if file_up == Up::Z { Y_TO_Z } else { I4 };
    let unit = scaling([scale; 3]);
    let out: Vec<Item> = scene
        .objects
        .iter()
        .filter(|o| o.visible && selected.is_none_or(|s| s.contains(&o.id)))
        .map(|o| Item { object: o, mesh: evaluate(o), world: mat_mul(&mat_mul(&unit, &turn), &o.matrix()) })
        .filter(|i| !i.mesh.faces.is_empty())
        .collect();
    ensure!(!out.is_empty(), "there is nothing to export");
    Ok(out)
}

/// Face normal or smooth vertex normal for each corner of each face.
pub fn corner_normals(mesh: &Mesh) -> Vec<Vec<V3>> {
    let vn = mesh.vertex_normals();
    mesh.faces
        .iter()
        .enumerate()
        .map(|(fi, f)| {
            let n = mesh.face_normal(fi);
            f.v.iter().map(|&v| if f.smooth { vn[v as usize] } else { n }).collect()
        })
        .collect()
}

/// The upper 3x3 of a matrix as a normal matrix (inverse transpose).
pub fn normal_matrix(m: &M4) -> M4 {
    let mut r = *m;
    r[12] = 0.0;
    r[13] = 0.0;
    r[14] = 0.0;
    match invert(&r) {
        Some(inv) => {
            let mut t = I4;
            for c in 0..3 {
                for k in 0..3 {
                    t[c * 4 + k] = inv[k * 4 + c];
                }
            }
            t
        }
        None => I4,
    }
}

pub fn is_mirror(m: &M4) -> bool {
    m[0] * (m[5] * m[10] - m[6] * m[9]) - m[4] * (m[1] * m[10] - m[2] * m[9]) + m[8] * (m[1] * m[6] - m[2] * m[5]) < 0.0
}

/// "png" or "jpeg" from the first bytes of an image.
pub fn image_kind(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(&[0x89, b'P', b'N', b'G']) {
        Some("png")
    } else if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        Some("jpeg")
    } else {
        None
    }
}

/// Reads a texture a model refers to: next to the model, by its own path,
/// or by its file name alone. Only PNG and JPEG are taken.
pub fn texture_near(base: Option<&Path>, reference: &str) -> Option<(Vec<u8>, String)> {
    let reference = reference.trim().trim_start_matches("file://").replace('\\', "/");
    if reference.is_empty() || reference.len() > 4096 {
        return None;
    }
    let decoded = percent_decode(&reference);
    let mut candidates = Vec::new();
    if let Some(dir) = base.and_then(Path::parent) {
        candidates.push(dir.join(&decoded));
        if let Some(name) = Path::new(&decoded).file_name() {
            candidates.push(dir.join(name));
            candidates.push(dir.join("textures").join(name));
        }
    }
    candidates.push(Path::new(&decoded).to_path_buf());
    for path in candidates {
        let Ok(meta) = std::fs::metadata(&path) else { continue };
        if !meta.is_file() || meta.len() > 128 << 20 {
            continue;
        }
        if let Ok(bytes) = std::fs::read(&path)
            && let Some(kind) = image_kind(&bytes)
        {
            return Some((bytes, format!("image/{kind}")));
        }
    }
    None
}

pub fn percent_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 3 <= b.len() {
            let hex = |c: u8| (c as char).to_digit(16);
            if let (Some(h), Some(l)) = (hex(b[i + 1]), hex(b[i + 2])) {
                out.push((h * 16 + l) as u8);
                i += 3;
                continue;
            }
        }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

const B64: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

pub fn base64_encode(data: &[u8]) -> String {
    let mut out = String::with_capacity(data.len().div_ceil(3) * 4);
    for chunk in data.chunks(3) {
        let n =
            (chunk[0] as u32) << 16 | (*chunk.get(1).unwrap_or(&0) as u32) << 8 | *chunk.get(2).unwrap_or(&0) as u32;
        for k in 0..4 {
            if k <= chunk.len() {
                out.push(B64[(n >> (18 - 6 * k) & 63) as usize] as char);
            } else {
                out.push('=');
            }
        }
    }
    out
}

pub fn base64_decode(text: &str) -> Result<Vec<u8>> {
    let mut out = Vec::with_capacity(text.len() / 4 * 3);
    let (mut acc, mut bits) = (0u32, 0u32);
    for c in text.bytes() {
        let v = match c {
            b'A'..=b'Z' => c - b'A',
            b'a'..=b'z' => c - b'a' + 26,
            b'0'..=b'9' => c - b'0' + 52,
            b'+' | b'-' => 62,
            b'/' | b'_' => 63,
            b'=' => break,
            b' ' | b'\n' | b'\r' | b'\t' => continue,
            _ => anyhow::bail!("the embedded data is not valid base64"),
        } as u32;
        acc = acc << 6 | v;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((acc >> bits) as u8);
            acc &= (1 << bits) - 1;
        }
    }
    Ok(out)
}

/// Texture files written next to an exported model: (material index, file name, bytes).
pub fn texture_files(scene: &Scene, stem: &str) -> Vec<(usize, String, Arc<Vec<u8>>)> {
    scene
        .materials
        .iter()
        .enumerate()
        .filter_map(|(i, m)| {
            let t = m.texture.clone()?;
            let ext = if image_kind(&t) == Some("jpeg") { "jpg" } else { "png" };
            Some((i, format!("{stem}_{}.{ext}", safe_file(&m.name)), t))
        })
        .collect()
}

pub fn safe_file(s: &str) -> String {
    let s: String =
        s.chars().map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '_' }).take(40).collect();
    if s.is_empty() { "texture".into() } else { s }
}

/// An identifier safe for XML ids and USD prim names.
pub fn ident(s: &str, used: &mut std::collections::HashSet<String>) -> String {
    let mut base: String =
        s.chars().map(|c| if c.is_ascii_alphanumeric() || c == '_' { c } else { '_' }).take(60).collect();
    if base.is_empty() || base.starts_with(|c: char| c.is_ascii_digit()) {
        base.insert(0, '_');
    }
    let mut name = base.clone();
    let mut n = 1;
    while !used.insert(name.clone()) {
        name = format!("{base}_{n}");
        n += 1;
    }
    name
}

pub fn xml_escape(s: &str) -> String {
    s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('"', "&quot;")
}

/// Format a float compactly for text formats.
pub fn num(v: f32) -> String {
    if v == 0.0 {
        return "0".into();
    }
    let s = format!("{v}");
    if s.len() > 12 { format!("{v:.7}").trim_end_matches('0').trim_end_matches('.').to_string() } else { s }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base64_round_trip() {
        for data in [&b""[..], b"a", b"ab", b"abc", b"hello world!"] {
            assert_eq!(base64_decode(&base64_encode(data)).unwrap(), data);
        }
        assert_eq!(base64_encode(b"Man"), "TWFu");
    }

    #[test]
    fn axis_matrices_are_inverse() {
        let p = transform_point(&mat_mul(&Y_TO_Z, &Z_TO_Y), [1.0, 2.0, 3.0]);
        assert!((p[0] - 1.0).abs() < 1e-6 && (p[1] - 2.0).abs() < 1e-6 && (p[2] - 3.0).abs() < 1e-6);
        // Z-up "up" becomes Y-up "up".
        let up = transform_point(&Z_TO_Y, [0.0, 0.0, 1.0]);
        assert!((up[1] - 1.0).abs() < 1e-6);
    }

    #[test]
    fn decompose_inverts_trs() {
        let m = trs([1.0, 2.0, 3.0], euler_quat([10.0, 20.0, 30.0]), [1.0, 2.0, 3.0]);
        let (l, r, s) = decompose(&m);
        let back = trs(l, euler_quat(r), s);
        for k in 0..16 {
            assert!((m[k] - back[k]).abs() < 1e-4);
        }
    }
}
