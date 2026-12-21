//! Non-destructive modifiers evaluated on a copy of the mesh: mirror, subdivision surface, array, solidify, bevel,
//! decimate, smooth, twist, taper, bend and displace. Twist and taper run along Y; bend curls X about Z.

use crate::bevel;
use crate::math::*;
use crate::mesh::{Mesh, Topology};
use crate::ops;
use crate::select::{Mode, Selection};
use crate::subdiv;
use anyhow::{Result, ensure};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Modifier {
    Mirror {
        #[serde(default = "x_axis")]
        axes: [bool; 3],
        #[serde(default = "yes")]
        merge: bool,
        #[serde(default = "tiny")]
        threshold: f32,
    },
    Subsurf {
        #[serde(default = "two")]
        levels: usize,
    },
    Array {
        #[serde(default = "two")]
        count: usize,
        #[serde(default = "step_x")]
        offset: V3,
        #[serde(default)]
        merge: bool,
    },
    Solidify {
        #[serde(default = "thin")]
        thickness: f32,
        #[serde(default = "inside")]
        offset: f32,
    },
    Bevel {
        #[serde(default = "narrow")]
        width: f32,
        #[serde(default = "two")]
        segments: usize,
        #[serde(default = "sharp")]
        angle: f32,
    },
    Decimate {
        #[serde(default = "half")]
        ratio: f32,
    },
    Smooth {
        #[serde(default = "two")]
        iterations: usize,
        #[serde(default = "half")]
        factor: f32,
    },
    Twist {
        #[serde(default = "turn")]
        angle: f32,
    },
    Taper {
        #[serde(default = "half")]
        factor: f32,
    },
    Bend {
        #[serde(default = "turn")]
        angle: f32,
    },
    Displace {
        #[serde(default = "thin")]
        strength: f32,
        #[serde(default = "half")]
        size: f32,
    },
}

fn turn() -> f32 {
    45.0
}

fn x_axis() -> [bool; 3] {
    [true, false, false]
}
fn yes() -> bool {
    true
}
fn tiny() -> f32 {
    0.001
}
fn two() -> usize {
    2
}
fn step_x() -> V3 {
    [1.0, 0.0, 0.0]
}
fn thin() -> f32 {
    0.1
}
fn inside() -> f32 {
    -1.0
}
fn narrow() -> f32 {
    0.05
}
fn sharp() -> f32 {
    30.0
}
fn half() -> f32 {
    0.5
}

impl Modifier {
    pub fn name(&self) -> &'static str {
        match self {
            Modifier::Mirror { .. } => "Mirror",
            Modifier::Subsurf { .. } => "Subdivision Surface",
            Modifier::Array { .. } => "Array",
            Modifier::Solidify { .. } => "Solidify",
            Modifier::Bevel { .. } => "Bevel",
            Modifier::Decimate { .. } => "Decimate",
            Modifier::Smooth { .. } => "Smooth",
            Modifier::Twist { .. } => "Twist",
            Modifier::Taper { .. } => "Taper",
            Modifier::Bend { .. } => "Bend",
            Modifier::Displace { .. } => "Displace",
        }
    }

    pub fn apply(&self, mesh: &Mesh) -> Result<Mesh> {
        match self {
            Modifier::Mirror { axes, merge, threshold } => mirror(mesh, *axes, *merge, *threshold),
            Modifier::Subsurf { levels } => subdiv::subsurf(mesh, *levels),
            Modifier::Array { count, offset, merge } => array(mesh, *count, *offset, *merge),
            Modifier::Solidify { thickness, offset } => solidify(mesh, *thickness, *offset),
            Modifier::Bevel { width, segments, angle } => bevel_sharp(mesh, *width, *segments, *angle),
            Modifier::Decimate { ratio } => decimate(mesh, *ratio),
            Modifier::Smooth { iterations, factor } => smooth(mesh, *iterations, *factor),
            Modifier::Twist { angle } => {
                let angle = angle.to_radians();
                deform(mesh, |p, along| {
                    let (sin, cos) = (angle * along[1]).sin_cos();
                    [p[0] * cos + p[2] * sin, p[1], p[2] * cos - p[0] * sin]
                })
            }
            Modifier::Taper { factor } => deform(mesh, |p, along| {
                let wide = 1.0 + factor * along[1];
                [p[0] * wide, p[1], p[2] * wide]
            }),
            Modifier::Bend { angle } => {
                let angle = angle.to_radians();
                if angle.abs() < 1e-4 {
                    return Ok(mesh.clone());
                }
                let (lo, hi) = extent(mesh);
                let radius = (hi[0] - lo[0]).max(1e-6) / angle;
                let middle = [(lo[0] + hi[0]) / 2.0, (lo[1] + hi[1]) / 2.0];
                deform(mesh, |p, along| {
                    let (sin, cos) = (angle * along[0]).sin_cos();
                    let from_axis = radius - (p[1] - middle[1]);
                    [middle[0] + from_axis * sin, middle[1] + radius - from_axis * cos, p[2]]
                })
            }
            Modifier::Displace { strength, size } => {
                ensure!(*size > 1e-4, "the noise needs a size");
                let normals = mesh.vertex_normals();
                let mut out = mesh.clone();
                for (v, n) in out.verts.iter_mut().zip(normals) {
                    *v = add(*v, mul(n, strength * noise(mul(*v, 1.0 / size))));
                }
                ensure!(out.valid(), "displace made an invalid mesh");
                Ok(out)
            }
        }
    }
}

pub fn mirror(mesh: &Mesh, axes: [bool; 3], merge: bool, threshold: f32) -> Result<Mesh> {
    ensure!(threshold.is_finite() && threshold >= 0.0, "invalid merge distance");
    let mut out = mesh.clone();
    for (axis, on) in axes.iter().enumerate() {
        if !on {
            continue;
        }
        let mut flipped = out.clone();
        for p in flipped.verts.iter_mut() {
            p[axis] = -p[axis];
        }
        for f in 0..flipped.faces.len() {
            flipped.flip_face(f);
        }
        let base = out.verts.len() as u32;
        let count = out.verts.len();
        out.append(&flipped);
        if merge {
            let near: BTreeSet<u32> =
                (0..out.verts.len() as u32).filter(|&i| out.verts[i as usize][axis].abs() <= threshold).collect();
            if !near.is_empty() {
                for &i in &near {
                    out.verts[i as usize][axis] = 0.0;
                }
                let mut target = BTreeMap::new();
                for &i in &near {
                    if i >= base {
                        let original = i - base;
                        if near.contains(&original) && (original as usize) < count {
                            target.insert(i, original);
                        }
                    }
                }
                ops::apply_weld(&mut out, &target);
            }
        }
    }
    Ok(out)
}

pub fn array(mesh: &Mesh, count: usize, offset: V3, merge: bool) -> Result<Mesh> {
    ensure!((1..=256).contains(&count), "the array count must be between 1 and 256");
    ensure!(finite3(offset), "invalid array offset");
    ensure!(mesh.faces.len() * count <= 2_000_000, "the array would be too large");
    let mut out = mesh.clone();
    for i in 1..count {
        let mut copy = mesh.clone();
        let shift = mul(offset, i as f32);
        for p in copy.verts.iter_mut() {
            *p = add(*p, shift);
        }
        out.append(&copy);
    }
    if merge {
        ops::remove_doubles(&mut out, None, 1e-4);
    }
    Ok(out)
}

pub fn solidify(mesh: &Mesh, thickness: f32, offset: f32) -> Result<Mesh> {
    ensure!(thickness.is_finite() && thickness.abs() < 1e4, "invalid thickness");
    ensure!(offset.is_finite() && (-1.0..=1.0).contains(&offset), "the offset is between -1 and 1");
    let normals = mesh.vertex_normals();
    let top = (offset + 1.0) * 0.5;
    let n = mesh.verts.len() as u32;
    let mut out = Mesh::default();
    for (p, nm) in mesh.verts.iter().zip(&normals) {
        out.verts.push(add(*p, mul(*nm, thickness * top)));
    }
    for (p, nm) in mesh.verts.iter().zip(&normals) {
        out.verts.push(add(*p, mul(*nm, thickness * (top - 1.0))));
    }
    let topo = Topology::build(mesh);
    for f in &mesh.faces {
        out.faces.push(f.clone());
    }
    for f in &mesh.faces {
        let mut inner = f.clone();
        for v in inner.v.iter_mut() {
            *v += n;
        }
        inner.v.reverse();
        inner.uv.reverse();
        out.faces.push(inner);
    }
    for (ei, e) in topo.edges.iter().enumerate() {
        if topo.edge_faces[ei].len() != 1 {
            continue;
        }
        let face = &mesh.faces[topo.edge_faces[ei][0] as usize];
        let at = (0..face.v.len()).find(|&i| face.edge(i) == *e).unwrap();
        let (a, b) = (face.v[at], face.v[(at + 1) % face.v.len()]);
        let mut rim = face.like(vec![b, a, a + n, b + n]);
        rim.uv = vec![face.uv[(at + 1) % face.v.len()], face.uv[at], face.uv[at], face.uv[(at + 1) % face.v.len()]];
        out.faces.push(rim);
    }
    if thickness < 0.0 {
        for f in 0..out.faces.len() {
            out.flip_face(f);
        }
    }
    Ok(out)
}

fn bevel_sharp(mesh: &Mesh, width: f32, segments: usize, angle: f32) -> Result<Mesh> {
    ensure!(angle.is_finite() && (0.0..=180.0).contains(&angle), "the angle is between 0 and 180");
    let topo = Topology::build(mesh);
    let limit = angle.to_radians().cos();
    let mut out = mesh.clone();
    let mut sel = Selection { mode: Mode::Edge, ..Default::default() };
    for (ei, e) in topo.edges.iter().enumerate() {
        if topo.edge_faces[ei].len() == 2 {
            let d = dot(
                mesh.face_normal(topo.edge_faces[ei][0] as usize),
                mesh.face_normal(topo.edge_faces[ei][1] as usize),
            );
            if d < limit {
                sel.edges.insert(*e);
            }
        }
    }
    if sel.edges.is_empty() {
        return Ok(out);
    }
    let topo = Topology::build(&out);
    sel.flush(&out, &topo);
    match bevel::bevel(&mut out, &mut sel, width, segments) {
        Ok(()) => Ok(out),
        Err(_) => Ok(mesh.clone()),
    }
}

pub fn decimate(mesh: &Mesh, ratio: f32) -> Result<Mesh> {
    ensure!(ratio.is_finite() && (0.01..=1.0).contains(&ratio), "the ratio is between 0.01 and 1");
    let mut out = mesh.clone();
    let mut sel = Selection::default();
    ops::triangulate(&mut out, &mut sel);
    let target = ((out.faces.len() as f32) * ratio).max(4.0) as usize;
    let mut stalled = 0;
    while out.faces.len() > target && stalled < 4 {
        let topo = Topology::build(&out);
        let mut candidates: Vec<(f32, [u32; 2])> = topo
            .edges
            .iter()
            .enumerate()
            .filter(|(i, _)| !topo.edge_faces[*i].is_empty())
            .map(|(_, e)| (len(sub(out.verts[e[0] as usize], out.verts[e[1] as usize])), *e))
            .collect();
        candidates.sort_by(|a, b| a.0.total_cmp(&b.0));
        let mut used = vec![false; out.verts.len()];
        let mut target_map: BTreeMap<u32, u32> = BTreeMap::new();
        let mut removed = 0usize;
        let need = out.faces.len() - target;
        for (_, e) in candidates {
            if removed >= need {
                break;
            }
            let [a, b] = e;
            if used[a as usize] || used[b as usize] {
                continue;
            }
            let id = topo.edge_id(e).unwrap();
            let shared = topo.edge_faces[id].len();
            let na: BTreeSet<u32> =
                topo.vert_edges[a as usize].iter().flat_map(|&x| topo.edges[x as usize]).filter(|&v| v != a).collect();
            let nb: BTreeSet<u32> =
                topo.vert_edges[b as usize].iter().flat_map(|&x| topo.edges[x as usize]).filter(|&v| v != b).collect();
            let common = na.intersection(&nb).count();
            if common != shared {
                continue;
            }
            let border = |v: u32| topo.vert_edges[v as usize].iter().any(|&x| topo.edge_faces[x as usize].len() < 2);
            if border(a) && border(b) && shared == 2 {
                continue;
            }
            used[a as usize] = true;
            used[b as usize] = true;
            for &n in na.iter().chain(nb.iter()) {
                used[n as usize] = true;
            }
            let (pa, pb) = (out.verts[a as usize], out.verts[b as usize]);
            let mid = if border(a) && !border(b) {
                pa
            } else if border(b) && !border(a) {
                pb
            } else {
                lerp(pa, pb, 0.5)
            };
            out.verts[a as usize] = mid;
            target_map.insert(b, a);
            removed += shared;
        }
        if target_map.is_empty() {
            stalled += 1;
            continue;
        }
        let before = out.faces.len();
        ops::apply_weld(&mut out, &target_map);
        if out.faces.len() == before {
            stalled += 1;
        }
    }
    Ok(out)
}

fn extent(mesh: &Mesh) -> (V3, V3) {
    mesh.verts.iter().fold(([f32::MAX; 3], [f32::MIN; 3]), |(lo, hi), v| {
        (std::array::from_fn(|i| lo[i].min(v[i])), std::array::from_fn(|i| hi[i].max(v[i])))
    })
}

/// Moves every vertex; `along` is where it sits in the mesh's box, -0.5 to 0.5 on each axis.
fn deform(mesh: &Mesh, to: impl Fn(V3, V3) -> V3) -> Result<Mesh> {
    let (lo, hi) = extent(mesh);
    let mut out = mesh.clone();
    for v in &mut out.verts {
        let along =
            std::array::from_fn(|i| if hi[i] - lo[i] > 1e-6 { (v[i] - lo[i]) / (hi[i] - lo[i]) - 0.5 } else { 0.0 });
        *v = to(*v, along);
    }
    ensure!(out.valid(), "the deformation made an invalid mesh");
    Ok(out)
}

/// Pulls every vertex towards the middle of its neighbours.
fn smooth(mesh: &Mesh, iterations: usize, factor: f32) -> Result<Mesh> {
    ensure!(iterations <= 100, "at most 100 smoothing passes");
    let factor = factor.clamp(0.0, 1.0);
    let mut out = mesh.clone();
    for _ in 0..iterations {
        let mut sums = vec![([0.0f32; 3], 0.0f32); out.verts.len()];
        for face in &out.faces {
            for k in 0..face.v.len() {
                let (a, b) = (face.v[k] as usize, face.v[(k + 1) % face.v.len()] as usize);
                for (x, y) in [(a, b), (b, a)] {
                    sums[x] = (add(sums[x].0, out.verts[y]), sums[x].1 + 1.0);
                }
            }
        }
        for (v, (sum, count)) in out.verts.iter_mut().zip(sums) {
            if count > 0.0 {
                *v = add(*v, mul(sub(mul(sum, 1.0 / count), *v), factor));
            }
        }
    }
    ensure!(out.valid(), "smoothing made an invalid mesh");
    Ok(out)
}

/// Smooth value noise from -1 to 1.
fn noise(p: V3) -> f32 {
    let base = p.map(f32::floor);
    let t: V3 = std::array::from_fn(|i| {
        let f = p[i] - base[i];
        f * f * (3.0 - 2.0 * f)
    });
    (0..8).fold(0.0, |sum, corner| {
        let at: [i32; 3] = std::array::from_fn(|i| (base[i] as i32).wrapping_add((corner >> i) & 1));
        let mut h = (at[0] as u32).wrapping_mul(0x8da6_b343)
            ^ (at[1] as u32).wrapping_mul(0xd816_3841)
            ^ (at[2] as u32).wrapping_mul(0xcb1a_b31f);
        h = (h ^ (h >> 13)).wrapping_mul(0x5bd1_e995);
        let value = (h ^ (h >> 15)) as f32 / u32::MAX as f32 * 2.0 - 1.0;
        let weight: f32 = (0..3).map(|i| if (corner >> i) & 1 == 1 { t[i] } else { 1.0 - t[i] }).product();
        sum + value * weight
    })
}

pub fn evaluate(mesh: &Mesh, stack: &[Modifier]) -> Result<Mesh> {
    let mut current: Option<Mesh> = None;
    for m in stack {
        let next = m.apply(current.as_ref().unwrap_or(mesh))?;
        current = Some(next);
    }
    Ok(current.unwrap_or_else(|| mesh.clone()))
}
