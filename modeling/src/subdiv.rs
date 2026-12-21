//! Catmull-Clark subdivision surface.

use crate::math::*;
use crate::mesh::{Face, Mesh, Topology, edge_key};
use anyhow::{Result, ensure};
use std::collections::BTreeSet;

pub fn subsurf(mesh: &Mesh, levels: usize) -> Result<Mesh> {
    ensure!(levels <= 6, "at most 6 subdivision levels");
    let mut current = mesh.clone();
    for _ in 0..levels {
        ensure!(
            current.faces.iter().map(|f| f.v.len()).sum::<usize>() < 1_500_000,
            "the mesh is too dense to subdivide further"
        );
        current = step(&current);
    }
    Ok(current)
}

fn step(mesh: &Mesh) -> Mesh {
    let topo = Topology::build(mesh);
    let nv = mesh.verts.len();
    let ne = topo.edges.len();
    let nf = mesh.faces.len();
    let face_point: Vec<V3> = (0..nf).map(|f| mesh.face_center(f)).collect();
    let edge_point: Vec<V3> = (0..ne)
        .map(|e| {
            let [a, b] = topo.edges[e];
            let (pa, pb) = (mesh.verts[a as usize], mesh.verts[b as usize]);
            if topo.edge_faces[e].len() == 2 {
                let (f1, f2) = (topo.edge_faces[e][0] as usize, topo.edge_faces[e][1] as usize);
                mul(add(add(pa, pb), add(face_point[f1], face_point[f2])), 0.25)
            } else {
                mul(add(pa, pb), 0.5)
            }
        })
        .collect();
    let mut out = Mesh::default();
    for v in 0..nv {
        let p = mesh.verts[v];
        let edges = &topo.vert_edges[v];
        let open: Vec<usize> = edges.iter().map(|&e| e as usize).filter(|&e| topo.edge_faces[e].len() < 2).collect();
        let faces = &topo.vert_faces[v];
        let np = if faces.is_empty() {
            p
        } else if !open.is_empty() {
            if open.len() == 2 {
                let other = |e: usize| {
                    let [a, b] = topo.edges[e];
                    mesh.verts[if a as usize == v { b } else { a } as usize]
                };
                mul(add(mul(p, 6.0), add(other(open[0]), other(open[1]))), 0.125)
            } else {
                p
            }
        } else {
            let n = faces.len() as f32;
            let favg = mul(faces.iter().fold([0.0; 3], |a, &f| add(a, face_point[f as usize])), 1.0 / n);
            let ravg = mul(
                edges.iter().fold([0.0; 3], |a, &e| {
                    let [x, y] = topo.edges[e as usize];
                    add(a, mul(add(mesh.verts[x as usize], mesh.verts[y as usize]), 0.5))
                }),
                1.0 / edges.len() as f32,
            );
            mul(add(add(favg, mul(ravg, 2.0)), mul(p, n - 3.0)), 1.0 / n)
        };
        out.verts.push(np);
    }
    out.verts.extend(edge_point.iter().copied());
    out.verts.extend(face_point.iter().copied());
    let edge_vert = |e: usize| (nv + e) as u32;
    let face_vert = |f: usize| (nv + ne + f) as u32;
    for (fi, face) in mesh.faces.iter().enumerate() {
        let n = face.v.len();
        let row = &topo.face_edges[fi];
        let center_uv = [
            face.uv.iter().map(|u| u[0]).sum::<f32>() / n as f32,
            face.uv.iter().map(|u| u[1]).sum::<f32>() / n as f32,
        ];
        for i in 0..n {
            let prev = (i + n - 1) % n;
            let next = (i + 1) % n;
            out.faces.push(Face {
                v: vec![face.v[i], edge_vert(row[i] as usize), face_vert(fi), edge_vert(row[prev] as usize)],
                uv: vec![
                    face.uv[i],
                    lerp2(face.uv[i], face.uv[next], 0.5),
                    center_uv,
                    lerp2(face.uv[prev], face.uv[i], 0.5),
                ],
                material: face.material,
                smooth: true,
            });
        }
    }
    let mut loose = BTreeSet::new();
    for e in &mesh.loose {
        if let Some(id) = topo.edge_id(*e) {
            loose.insert(edge_key(e[0], edge_vert(id)));
            loose.insert(edge_key(edge_vert(id), e[1]));
        }
    }
    out.loose = loose.into_iter().collect();
    for s in &mesh.seams {
        if let Some(id) = topo.edge_id(*s) {
            out.seams.insert(edge_key(s[0], edge_vert(id)));
            out.seams.insert(edge_key(edge_vert(id), s[1]));
        }
    }
    out
}
