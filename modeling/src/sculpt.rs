//! Brushes that push vertices around a point picked on the surface.

use crate::math::*;
use crate::mesh::Mesh;
use anyhow::{Result, bail};
use serde::Deserialize;

#[derive(Clone, Copy, Debug, PartialEq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Brush {
    Draw,
    Smooth,
    Inflate,
    Flatten,
    Pinch,
    Crease,
}

/// The nearest place a ray meets the mesh, and the face's normal there turned against the ray.
pub fn hit(mesh: &Mesh, from: V3, towards: V3) -> Option<(V3, V3)> {
    let mut best: Option<(f32, V3)> = None;
    for (i, face) in mesh.faces.iter().enumerate() {
        for t in mesh.triangulate(i) {
            let [a, b, c] = t.map(|k| mesh.verts[face.v[k] as usize]);
            let (e1, e2) = (sub(b, a), sub(c, a));
            let p = cross(towards, e2);
            let det = dot(e1, p);
            if det.abs() < 1e-12 {
                continue;
            }
            let s = sub(from, a);
            let u = dot(s, p) / det;
            let q = cross(s, e1);
            let v = dot(towards, q) / det;
            let along = dot(e2, q) / det;
            if u >= 0.0 && v >= 0.0 && u + v <= 1.0 && along >= 0.0 && best.is_none_or(|b| along < b.0) {
                let n = norm(cross(e1, e2));
                best = Some((along, if dot(n, towards) > 0.0 { mul(n, -1.0) } else { n }));
            }
        }
    }
    best.map(|(along, n)| (add(from, mul(towards, along)), n))
}

/// One dab of `brush` around `centre`, fading to nothing at `radius`. A negative `strength` digs in.
pub fn dab(mesh: &mut Mesh, brush: Brush, centre: V3, normal: V3, radius: f32, strength: f32) -> Result<()> {
    if !(radius > 0.0 && radius.is_finite() && strength.is_finite()) {
        bail!("the brush needs a size and a strength");
    }
    let strength = strength.clamp(-1.0, 1.0);
    let weights: Vec<(usize, f32)> = mesh
        .verts
        .iter()
        .enumerate()
        .filter_map(|(i, &p)| {
            let near = len(sub(p, centre)) / radius;
            (near < 1.0).then(|| (i, (1.0 - near * near).powi(2)))
        })
        .collect();
    match brush {
        Brush::Draw => {
            for (i, w) in weights {
                mesh.verts[i] = add(mesh.verts[i], mul(normal, strength * radius * 0.15 * w));
            }
        }
        Brush::Inflate => {
            let normals = mesh.vertex_normals();
            for (i, w) in weights {
                mesh.verts[i] = add(mesh.verts[i], mul(normals[i], strength * radius * 0.15 * w));
            }
        }
        Brush::Flatten => {
            for (i, w) in weights {
                let high = dot(sub(mesh.verts[i], centre), normal);
                mesh.verts[i] = sub(mesh.verts[i], mul(normal, high * w * strength.abs()));
            }
        }
        // Pinch draws vertices towards the stroke along the surface; crease does so while digging a groove.
        Brush::Pinch | Brush::Crease => {
            for (i, w) in weights {
                let off = sub(centre, mesh.verts[i]);
                let along = sub(off, mul(normal, dot(off, normal)));
                let mut to = add(mesh.verts[i], mul(along, strength.abs() * 0.3 * w));
                if brush == Brush::Crease {
                    to = sub(to, mul(normal, strength * radius * 0.1 * w * w));
                }
                mesh.verts[i] = to;
            }
        }
        Brush::Smooth => {
            let mut sums = vec![([0.0f32; 3], 0.0f32); mesh.verts.len()];
            for face in &mesh.faces {
                for k in 0..face.v.len() {
                    let (a, b) = (face.v[k] as usize, face.v[(k + 1) % face.v.len()] as usize);
                    for (x, y) in [(a, b), (b, a)] {
                        sums[x] = (add(sums[x].0, mesh.verts[y]), sums[x].1 + 1.0);
                    }
                }
            }
            for (i, w) in weights {
                if sums[i].1 > 0.0 {
                    let middle = mul(sums[i].0, 1.0 / sums[i].1);
                    mesh.verts[i] = add(mesh.verts[i], mul(sub(middle, mesh.verts[i]), w * strength.abs()));
                }
            }
        }
    }
    Ok(())
}
