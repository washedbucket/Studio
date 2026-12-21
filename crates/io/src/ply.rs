//! Stanford PLY: ASCII and binary (little and big endian) meshes with
//! texture coordinates. Written as binary little endian, like Blender.

use crate::common::*;
use anyhow::{Context, Result, bail, ensure};
use modeling::math::*;
use modeling::mesh::{Face, Mesh};
use modeling::scene::{Material, Object, Scene};
use std::collections::HashMap;

const MAX_BYTES: usize = 1 << 30;

#[derive(Clone, Copy, PartialEq)]
enum Kind {
    I8,
    U8,
    I16,
    U16,
    I32,
    U32,
    F32,
    F64,
}

fn kind(s: &str) -> Result<Kind> {
    Ok(match s {
        "char" | "int8" => Kind::I8,
        "uchar" | "uint8" => Kind::U8,
        "short" | "int16" => Kind::I16,
        "ushort" | "uint16" => Kind::U16,
        "int" | "int32" => Kind::I32,
        "uint" | "uint32" => Kind::U32,
        "float" | "float32" => Kind::F32,
        "double" | "float64" => Kind::F64,
        other => bail!("the PLY file uses an unknown type {other}"),
    })
}

fn size(k: Kind) -> usize {
    match k {
        Kind::I8 | Kind::U8 => 1,
        Kind::I16 | Kind::U16 => 2,
        Kind::I32 | Kind::U32 | Kind::F32 => 4,
        Kind::F64 => 8,
    }
}

struct Property {
    name: String,
    kind: Kind,
    list: Option<Kind>,
}

struct Element {
    name: String,
    count: usize,
    props: Vec<Property>,
}

#[derive(PartialEq)]
enum Format {
    Ascii,
    Little,
    Big,
}

struct Reader<'a> {
    data: &'a [u8],
    at: usize,
    format: Format,
    words: Option<std::str::SplitAsciiWhitespace<'a>>,
}

impl Reader<'_> {
    fn value(&mut self, k: Kind) -> Result<f64> {
        if self.format == Format::Ascii {
            let w = self.words.as_mut().unwrap().next().context("the PLY file ends early")?;
            return w.parse::<f64>().map_err(|_| anyhow::anyhow!("the PLY file has a bad number {w}"));
        }
        let n = size(k);
        let raw = self.data.get(self.at..self.at + n).context("the PLY file ends early")?;
        self.at += n;
        let mut b = [0u8; 8];
        b[..n].copy_from_slice(raw);
        if self.format == Format::Big {
            b[..n].reverse();
        }
        Ok(match k {
            Kind::I8 => b[0] as i8 as f64,
            Kind::U8 => b[0] as f64,
            Kind::I16 => i16::from_le_bytes([b[0], b[1]]) as f64,
            Kind::U16 => u16::from_le_bytes([b[0], b[1]]) as f64,
            Kind::I32 => i32::from_le_bytes([b[0], b[1], b[2], b[3]]) as f64,
            Kind::U32 => u32::from_le_bytes([b[0], b[1], b[2], b[3]]) as f64,
            Kind::F32 => f32::from_le_bytes([b[0], b[1], b[2], b[3]]) as f64,
            Kind::F64 => f64::from_le_bytes(b),
        })
    }
}

pub fn import(bytes: &[u8]) -> Result<Scene> {
    ensure!(bytes.len() <= MAX_BYTES, "the PLY file is too large");
    ensure!(bytes.starts_with(b"ply"), "this is not a PLY file");
    let end = bytes.windows(10).position(|w| w == b"end_header").context("the PLY header has no end")?;
    let header = String::from_utf8_lossy(&bytes[..end]);
    let mut body = end + 10;
    while body < bytes.len() && (bytes[body] == b'\r' || bytes[body] == b' ') {
        body += 1;
    }
    if body < bytes.len() && bytes[body] == b'\n' {
        body += 1;
    }
    let mut format = Format::Ascii;
    let mut elements: Vec<Element> = Vec::new();
    for line in header.lines() {
        let w: Vec<&str> = line.split_whitespace().collect();
        match w.first().copied() {
            Some("format") => {
                format = match w.get(1).copied() {
                    Some("ascii") => Format::Ascii,
                    Some("binary_little_endian") => Format::Little,
                    Some("binary_big_endian") => Format::Big,
                    _ => bail!("the PLY format is unknown"),
                }
            }
            Some("element") => {
                ensure!(w.len() >= 3, "the PLY header has a bad element line");
                let count: usize = w[2].parse().context("the PLY header has a bad count")?;
                ensure!(count <= MAX_VERTS * 2, "the PLY file is too large");
                elements.push(Element { name: w[1].to_string(), count, props: Vec::new() });
            }
            Some("property") => {
                let e = elements.last_mut().context("a PLY property comes before any element")?;
                if w.get(1) == Some(&"list") {
                    ensure!(w.len() >= 5, "the PLY header has a bad list property");
                    e.props.push(Property { name: w[4].to_string(), kind: kind(w[3])?, list: Some(kind(w[2])?) });
                } else {
                    ensure!(w.len() >= 3, "the PLY header has a bad property");
                    e.props.push(Property { name: w[2].to_string(), kind: kind(w[1])?, list: None });
                }
            }
            _ => {}
        }
    }
    let ascii_text = if format == Format::Ascii {
        Some(std::str::from_utf8(&bytes[body..]).context("the PLY data is not text")?)
    } else {
        None
    };
    let mut r = Reader { data: bytes, at: body, format, words: ascii_text.map(|t| t.split_ascii_whitespace()) };
    let mut positions: Vec<V3> = Vec::new();
    let mut uvs: Vec<Option<V2>> = Vec::new();
    let mut faces: Vec<Vec<u32>> = Vec::new();
    for e in &elements {
        let find = |names: &[&str]| e.props.iter().position(|p| names.contains(&p.name.as_str()));
        let (ix, iy, iz) = (find(&["x"]), find(&["y"]), find(&["z"]));
        let (iu, iv) = (find(&["s", "u", "texture_u", "texture_s"]), find(&["t", "v", "texture_v", "texture_t"]));
        let ilist = find(&["vertex_indices", "vertex_index"]);
        for _ in 0..e.count {
            let mut scalars = vec![0.0f64; e.props.len()];
            let mut list: Vec<u32> = Vec::new();
            for (k, p) in e.props.iter().enumerate() {
                match p.list {
                    Some(lk) => {
                        let n = r.value(lk)? as usize;
                        ensure!(n <= 1 << 16, "the PLY file has a face with too many corners");
                        for _ in 0..n {
                            let v = r.value(p.kind)?;
                            if Some(k) == ilist {
                                ensure!(v >= 0.0, "the PLY file has a negative index");
                                list.push(v as u32);
                            }
                        }
                    }
                    None => scalars[k] = r.value(p.kind)?,
                }
            }
            if e.name == "vertex" {
                let (Some(x), Some(y), Some(z)) = (ix, iy, iz) else { bail!("the PLY vertices have no x, y, z") };
                positions.push([scalars[x] as f32, scalars[y] as f32, scalars[z] as f32]);
                uvs.push(match (iu, iv) {
                    (Some(u), Some(v)) => Some([scalars[u] as f32, scalars[v] as f32]),
                    _ => None,
                });
            } else if e.name == "face" && list.len() >= 3 {
                faces.push(list);
            }
        }
    }
    ensure!(!faces.is_empty(), "the PLY file has no faces (point clouds cannot be edited)");
    let mut mesh = Mesh { verts: positions, ..Default::default() };
    let n = mesh.verts.len() as u32;
    for f in faces {
        if f.iter().any(|&i| i >= n) {
            bail!("the PLY file has a face with a missing vertex");
        }
        let mut seen = f.clone();
        seen.sort_unstable();
        if seen.windows(2).any(|w| w[0] == w[1]) {
            continue;
        }
        let uv = f.iter().map(|&i| uvs[i as usize].unwrap_or([0.0, 0.0])).collect();
        mesh.faces.push(Face { v: f, uv, material: 0, smooth: false });
    }
    scene_from(vec![Part { name: "Mesh".into(), mesh, world: I4 }], vec![Material::new("Material")])
}

pub fn export(
    scene: &Scene,
    evaluate: &dyn Fn(&Object) -> Mesh,
    options: &ExportOptions,
    selected: Option<&[u32]>,
) -> Result<Vec<u8>> {
    let items = items(scene, evaluate, selected, options.up.unwrap_or(Up::Z), options.scale)?;
    let (mut pos, mut nrm, mut uv): (Vec<V3>, Vec<V3>, Vec<V2>) = (Vec::new(), Vec::new(), Vec::new());
    let mut faces: Vec<Vec<u32>> = Vec::new();
    for it in &items {
        let nm = normal_matrix(&it.world);
        let flip = is_mirror(&it.world);
        let normals = corner_normals(&it.mesh);
        let mut keys: HashMap<(u32, [u32; 5]), u32> = HashMap::new();
        for (fi, f) in it.mesh.faces.iter().enumerate() {
            let mut ids: Vec<u32> = f
                .v
                .iter()
                .enumerate()
                .map(|(k, &v)| {
                    let n = norm(transform_dir(&nm, normals[fi][k]));
                    let key = (
                        v,
                        [f.uv[k][0].to_bits(), f.uv[k][1].to_bits(), n[0].to_bits(), n[1].to_bits(), n[2].to_bits()],
                    );
                    *keys.entry(key).or_insert_with(|| {
                        pos.push(transform_point(&it.world, it.mesh.verts[v as usize]));
                        nrm.push(n);
                        uv.push(f.uv[k]);
                        (pos.len() - 1) as u32
                    })
                })
                .collect();
            if flip {
                ids.reverse();
            }
            faces.push(ids);
        }
    }
    let mut out = format!(
        "ply\nformat binary_little_endian 1.0\ncomment Created by Cascade Studio\nelement vertex {}\nproperty float x\nproperty float y\nproperty float z\nproperty float nx\nproperty float ny\nproperty float nz\nproperty float s\nproperty float t\nelement face {}\nproperty list uchar uint vertex_indices\nend_header\n",
        pos.len(),
        faces.len()
    )
    .into_bytes();
    for i in 0..pos.len() {
        for v in pos[i].iter().chain(nrm[i].iter()).chain(uv[i].iter()) {
            out.extend_from_slice(&v.to_le_bytes());
        }
    }
    for f in faces {
        if f.len() > 255 {
            // Fan out very large polygons; the list length is one byte.
            for k in 1..f.len() - 1 {
                out.push(3);
                for i in [f[0], f[k], f[k + 1]] {
                    out.extend_from_slice(&i.to_le_bytes());
                }
            }
            continue;
        }
        out.push(f.len() as u8);
        for i in f {
            out.extend_from_slice(&i.to_le_bytes());
        }
    }
    Ok(out)
}
