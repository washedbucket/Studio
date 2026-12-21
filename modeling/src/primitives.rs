//! Primitive shapes: plane, cube, circle, UV sphere, ico sphere, cylinder, cone, torus and grid, with their parameters.

use crate::mesh::{Face, Mesh};
use serde::Deserialize;
use std::f32::consts::TAU;

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Primitive {
    Cube {
        #[serde(default = "one")]
        size: f32,
    },
    Plane {
        #[serde(default = "one")]
        size: f32,
    },
    Circle {
        #[serde(default = "half")]
        radius: f32,
        #[serde(default = "sides")]
        verts: usize,
    },
    Sphere {
        #[serde(default = "half")]
        radius: f32,
        #[serde(default = "sides")]
        segments: usize,
        #[serde(default = "rings")]
        rings: usize,
    },
    Cylinder {
        #[serde(default = "half")]
        radius: f32,
        #[serde(default = "one")]
        depth: f32,
        #[serde(default = "sides")]
        verts: usize,
    },
    Cone {
        #[serde(default = "half")]
        radius: f32,
        #[serde(default = "one")]
        depth: f32,
        #[serde(default = "sides")]
        verts: usize,
    },
    IcoSphere {
        #[serde(default = "half")]
        radius: f32,
        #[serde(default = "two")]
        subdivisions: usize,
    },
    Grid {
        #[serde(default = "one")]
        size: f32,
        #[serde(default = "ten")]
        x_subdivisions: usize,
        #[serde(default = "ten")]
        y_subdivisions: usize,
    },
    Torus {
        #[serde(default = "half")]
        major: f32,
        #[serde(default = "tube")]
        minor: f32,
        #[serde(default = "sides")]
        major_segments: usize,
        #[serde(default = "ring_sides")]
        minor_segments: usize,
    },
}

fn one() -> f32 {
    1.0
}
fn half() -> f32 {
    0.5
}
fn two() -> usize {
    2
}
fn ten() -> usize {
    10
}
fn tube() -> f32 {
    0.15
}
fn sides() -> usize {
    32
}
fn rings() -> usize {
    16
}
fn ring_sides() -> usize {
    12
}

fn check(v: f32) -> anyhow::Result<()> {
    anyhow::ensure!(v.is_finite() && v > 0.0 && v < 1e6, "sizes must be positive numbers");
    Ok(())
}

fn count(v: usize, lo: usize, hi: usize) -> anyhow::Result<()> {
    anyhow::ensure!((lo..=hi).contains(&v), "the count must be between {lo} and {hi}");
    Ok(())
}

fn face(mesh: &mut Mesh, v: Vec<u32>, uv: Vec<[f32; 2]>, smooth: bool) {
    mesh.faces.push(Face { v, uv, material: 0, smooth });
}

impl Primitive {
    pub fn name(&self) -> &'static str {
        match self {
            Primitive::Cube { .. } => "Cube",
            Primitive::Plane { .. } => "Plane",
            Primitive::Circle { .. } => "Circle",
            Primitive::Sphere { .. } => "Sphere",
            Primitive::Cylinder { .. } => "Cylinder",
            Primitive::Cone { .. } => "Cone",
            Primitive::Torus { .. } => "Torus",
            Primitive::IcoSphere { .. } => "Icosphere",
            Primitive::Grid { .. } => "Grid",
        }
    }

    pub fn build(&self) -> anyhow::Result<Mesh> {
        let mut m = Mesh::default();
        match *self {
            Primitive::Cube { size } => {
                check(size)?;
                let h = size / 2.0;
                for i in 0..8u32 {
                    m.verts.push([
                        if i & 1 == 0 { -h } else { h },
                        if i & 2 == 0 { -h } else { h },
                        if i & 4 == 0 { -h } else { h },
                    ]);
                }
                let quad = [[0.0, 0.0], [1.0, 0.0], [1.0, 1.0], [0.0, 1.0]];
                for f in [[4, 5, 7, 6], [0, 2, 3, 1], [1, 3, 7, 5], [0, 4, 6, 2], [2, 6, 7, 3], [0, 1, 5, 4]] {
                    face(&mut m, f.to_vec(), quad.to_vec(), false);
                }
            }
            Primitive::Plane { size } => {
                check(size)?;
                let h = size / 2.0;
                m.verts = vec![[-h, 0.0, h], [h, 0.0, h], [h, 0.0, -h], [-h, 0.0, -h]];
                face(&mut m, vec![0, 1, 2, 3], vec![[0.0, 0.0], [1.0, 0.0], [1.0, 1.0], [0.0, 1.0]], false);
            }
            Primitive::Circle { radius, verts } => {
                check(radius)?;
                count(verts, 3, 512)?;
                for i in 0..verts {
                    let a = TAU * i as f32 / verts as f32;
                    m.verts.push([radius * a.cos(), 0.0, -radius * a.sin()]);
                }
                let uv = (0..verts)
                    .map(|i| {
                        let a = TAU * i as f32 / verts as f32;
                        [0.5 + 0.5 * a.cos(), 0.5 + 0.5 * a.sin()]
                    })
                    .collect();
                face(&mut m, (0..verts as u32).collect(), uv, false);
            }
            Primitive::Sphere { radius, segments, rings } => {
                check(radius)?;
                count(segments, 3, 256)?;
                count(rings, 2, 256)?;
                m.verts.push([0.0, radius, 0.0]);
                for r in 1..rings {
                    let phi = std::f32::consts::PI * r as f32 / rings as f32;
                    for i in 0..segments {
                        let t = TAU * i as f32 / segments as f32;
                        m.verts.push([radius * phi.sin() * t.cos(), radius * phi.cos(), radius * phi.sin() * t.sin()]);
                    }
                }
                m.verts.push([0.0, -radius, 0.0]);
                let bottom = (m.verts.len() - 1) as u32;
                let ring = |r: usize, i: usize| (1 + (r - 1) * segments + i % segments) as u32;
                let uv = |i: usize, r: usize| [i as f32 / segments as f32, 1.0 - r as f32 / rings as f32];
                for i in 0..segments {
                    face(&mut m, vec![0, ring(1, i + 1), ring(1, i)], vec![uv(i, 0), uv(i + 1, 1), uv(i, 1)], true);
                }
                for r in 1..rings - 1 {
                    for i in 0..segments {
                        face(
                            &mut m,
                            vec![ring(r, i), ring(r, i + 1), ring(r + 1, i + 1), ring(r + 1, i)],
                            vec![uv(i, r), uv(i + 1, r), uv(i + 1, r + 1), uv(i, r + 1)],
                            true,
                        );
                    }
                }
                for i in 0..segments {
                    face(
                        &mut m,
                        vec![bottom, ring(rings - 1, i), ring(rings - 1, i + 1)],
                        vec![uv(i, rings), uv(i, rings - 1), uv(i + 1, rings - 1)],
                        true,
                    );
                }
            }
            Primitive::Cylinder { radius, depth, verts } => {
                check(radius)?;
                check(depth)?;
                count(verts, 3, 512)?;
                let h = depth / 2.0;
                for y in [h, -h] {
                    for i in 0..verts {
                        let t = TAU * i as f32 / verts as f32;
                        m.verts.push([radius * t.cos(), y, radius * t.sin()]);
                    }
                }
                let top = |i: usize| (i % verts) as u32;
                let bot = |i: usize| (verts + i % verts) as u32;
                let u = |i: usize| i as f32 / verts as f32;
                for i in 0..verts {
                    face(
                        &mut m,
                        vec![top(i), top(i + 1), bot(i + 1), bot(i)],
                        vec![[u(i), 1.0], [u(i + 1), 1.0], [u(i + 1), 0.5], [u(i), 0.5]],
                        true,
                    );
                }
                let disc = |i: usize| {
                    let t = TAU * i as f32 / verts as f32;
                    [0.5 + 0.25 * t.cos(), 0.25 + 0.25 * t.sin()]
                };
                face(&mut m, (0..verts).rev().map(top).collect(), (0..verts).rev().map(disc).collect(), false);
                face(&mut m, (0..verts).map(bot).collect(), (0..verts).map(disc).collect(), false);
            }
            Primitive::Cone { radius, depth, verts } => {
                check(radius)?;
                check(depth)?;
                count(verts, 3, 512)?;
                let h = depth / 2.0;
                m.verts.push([0.0, h, 0.0]);
                for i in 0..verts {
                    let t = TAU * i as f32 / verts as f32;
                    m.verts.push([radius * t.cos(), -h, radius * t.sin()]);
                }
                let ring = |i: usize| (1 + i % verts) as u32;
                let u = |i: usize| i as f32 / verts as f32;
                for i in 0..verts {
                    face(
                        &mut m,
                        vec![0, ring(i + 1), ring(i)],
                        vec![[u(i) + 0.5 / verts as f32, 1.0], [u(i + 1), 0.5], [u(i), 0.5]],
                        true,
                    );
                }
                let disc = |i: usize| {
                    let t = TAU * i as f32 / verts as f32;
                    [0.5 + 0.25 * t.cos(), 0.25 + 0.25 * t.sin()]
                };
                face(&mut m, (0..verts).map(ring).collect(), (0..verts).map(disc).collect(), false);
            }
            Primitive::IcoSphere { radius, subdivisions } => {
                check(radius)?;
                count(subdivisions, 1, 7)?;
                let t = (1.0 + 5f32.sqrt()) / 2.0;
                let mut pts: Vec<[f32; 3]> = vec![
                    [-1.0, t, 0.0],
                    [1.0, t, 0.0],
                    [-1.0, -t, 0.0],
                    [1.0, -t, 0.0],
                    [0.0, -1.0, t],
                    [0.0, 1.0, t],
                    [0.0, -1.0, -t],
                    [0.0, 1.0, -t],
                    [t, 0.0, -1.0],
                    [t, 0.0, 1.0],
                    [-t, 0.0, -1.0],
                    [-t, 0.0, 1.0],
                ];
                let mut tris: Vec<[u32; 3]> = vec![
                    [0, 11, 5],
                    [0, 5, 1],
                    [0, 1, 7],
                    [0, 7, 10],
                    [0, 10, 11],
                    [1, 5, 9],
                    [5, 11, 4],
                    [11, 10, 2],
                    [10, 7, 6],
                    [7, 1, 8],
                    [3, 9, 4],
                    [3, 4, 2],
                    [3, 2, 6],
                    [3, 6, 8],
                    [3, 8, 9],
                    [4, 9, 5],
                    [2, 4, 11],
                    [6, 2, 10],
                    [8, 6, 7],
                    [9, 8, 1],
                ];
                for _ in 1..subdivisions {
                    let mut mid: std::collections::HashMap<(u32, u32), u32> = std::collections::HashMap::new();
                    let mut split = |a: u32, b: u32, pts: &mut Vec<[f32; 3]>| -> u32 {
                        let key = if a < b { (a, b) } else { (b, a) };
                        *mid.entry(key).or_insert_with(|| {
                            let (p, q) = (pts[a as usize], pts[b as usize]);
                            pts.push([(p[0] + q[0]) / 2.0, (p[1] + q[1]) / 2.0, (p[2] + q[2]) / 2.0]);
                            (pts.len() - 1) as u32
                        })
                    };
                    let mut next = Vec::with_capacity(tris.len() * 4);
                    for [a, b, c] in tris {
                        let (ab, bc, ca) = (split(a, b, &mut pts), split(b, c, &mut pts), split(c, a, &mut pts));
                        next.extend([[a, ab, ca], [b, bc, ab], [c, ca, bc], [ab, bc, ca]]);
                    }
                    tris = next;
                }
                m.verts = pts
                    .iter()
                    .map(|p| {
                        let l = (p[0] * p[0] + p[1] * p[1] + p[2] * p[2]).sqrt();
                        [p[0] / l * radius, p[1] / l * radius, p[2] / l * radius]
                    })
                    .collect();
                let uv_of = |p: [f32; 3]| {
                    [0.5 + p[2].atan2(p[0]) / TAU, 0.5 + (p[1] / radius).clamp(-1.0, 1.0).asin() / std::f32::consts::PI]
                };
                for [a, b, c] in tris {
                    let v = vec![a, b, c];
                    let uv = v.iter().map(|&i| uv_of(m.verts[i as usize])).collect();
                    face(&mut m, v, uv, true);
                }
            }
            Primitive::Grid { size, x_subdivisions, y_subdivisions } => {
                check(size)?;
                count(x_subdivisions, 1, 1000)?;
                count(y_subdivisions, 1, 1000)?;
                let (nx, nz) = (x_subdivisions, y_subdivisions);
                for j in 0..=nz {
                    for i in 0..=nx {
                        m.verts.push([size * (i as f32 / nx as f32 - 0.5), 0.0, size * (0.5 - j as f32 / nz as f32)]);
                    }
                }
                let at = |i: usize, j: usize| (j * (nx + 1) + i) as u32;
                let uv = |i: usize, j: usize| [i as f32 / nx as f32, j as f32 / nz as f32];
                for j in 0..nz {
                    for i in 0..nx {
                        face(
                            &mut m,
                            vec![at(i, j), at(i + 1, j), at(i + 1, j + 1), at(i, j + 1)],
                            vec![uv(i, j), uv(i + 1, j), uv(i + 1, j + 1), uv(i, j + 1)],
                            false,
                        );
                    }
                }
            }
            Primitive::Torus { major, minor, major_segments, minor_segments } => {
                check(major)?;
                check(minor)?;
                count(major_segments, 3, 256)?;
                count(minor_segments, 3, 128)?;
                for i in 0..major_segments {
                    let p = TAU * i as f32 / major_segments as f32;
                    for j in 0..minor_segments {
                        let q = TAU * j as f32 / minor_segments as f32;
                        let rr = major + minor * q.cos();
                        m.verts.push([rr * p.cos(), minor * q.sin(), rr * p.sin()]);
                    }
                }
                let at = |i: usize, j: usize| ((i % major_segments) * minor_segments + j % minor_segments) as u32;
                let u = |i: usize| i as f32 / major_segments as f32;
                let v = |j: usize| j as f32 / minor_segments as f32;
                for i in 0..major_segments {
                    for j in 0..minor_segments {
                        face(
                            &mut m,
                            vec![at(i, j), at(i, j + 1), at(i + 1, j + 1), at(i + 1, j)],
                            vec![[u(i), v(j)], [u(i), v(j + 1)], [u(i + 1), v(j + 1)], [u(i + 1), v(j)]],
                            true,
                        );
                    }
                }
            }
        }
        Ok(m)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::math::*;

    #[test]
    fn closed_primitives_face_outwards() {
        for p in [
            Primitive::IcoSphere { radius: 1.0, subdivisions: 3 },
            Primitive::Sphere { radius: 1.0, segments: 12, rings: 6 },
            Primitive::Cube { size: 2.0 },
        ] {
            let m = p.build().unwrap();
            assert!(m.valid());
            for f in 0..m.faces.len() {
                assert!(dot(m.face_normal(f), m.face_center(f)) > 0.0, "{} face {f} points inwards", p.name());
            }
        }
        let g = Primitive::Grid { size: 2.0, x_subdivisions: 4, y_subdivisions: 3 }.build().unwrap();
        assert_eq!(g.faces.len(), 12);
        assert!(g.face_normal(0)[1] > 0.9);
    }
}
