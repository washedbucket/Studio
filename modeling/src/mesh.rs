//! The editable mesh: vertices, faces with any number of corners, edges derived from them, and the queries operators
//! need (normals, centres, neighbours).

use crate::math::*;
use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;

pub fn edge_key(a: u32, b: u32) -> [u32; 2] {
    if a < b { [a, b] } else { [b, a] }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Face {
    pub v: Vec<u32>,
    pub uv: Vec<V2>,
    pub material: u32,
    pub smooth: bool,
}

impl Face {
    pub fn new(v: Vec<u32>) -> Self {
        let uv = vec![[0.0, 0.0]; v.len()];
        Face { v, uv, material: 0, smooth: false }
    }

    pub fn like(&self, v: Vec<u32>) -> Self {
        let uv = vec![[0.0, 0.0]; v.len()];
        Face { v, uv, material: self.material, smooth: self.smooth }
    }

    pub fn edge(&self, i: usize) -> [u32; 2] {
        edge_key(self.v[i], self.v[(i + 1) % self.v.len()])
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Mesh {
    pub verts: Vec<V3>,
    pub faces: Vec<Face>,
    pub loose: Vec<[u32; 2]>,
    pub seams: BTreeSet<[u32; 2]>,
}

impl Mesh {
    pub fn bytes(&self) -> usize {
        self.verts.len() * 12
            + self.faces.iter().map(|f| f.v.len() * 12 + 48).sum::<usize>()
            + self.loose.len() * 8
            + self.seams.len() * 16
    }

    pub fn push_vert(&mut self, p: V3) -> u32 {
        self.verts.push(p);
        (self.verts.len() - 1) as u32
    }

    pub fn push_face(&mut self, v: Vec<u32>) -> usize {
        self.faces.push(Face::new(v));
        self.faces.len() - 1
    }

    pub fn face_points(&self, f: usize) -> Vec<V3> {
        self.faces[f].v.iter().map(|&i| self.verts[i as usize]).collect()
    }

    pub fn face_normal(&self, f: usize) -> V3 {
        newell(&self.face_points(f))
    }

    pub fn face_center(&self, f: usize) -> V3 {
        centroid(&self.face_points(f))
    }

    pub fn bounds(&self) -> Option<(V3, V3)> {
        let mut it = self.verts.iter();
        let first = *it.next()?;
        let (mut lo, mut hi) = (first, first);
        for p in it {
            for k in 0..3 {
                lo[k] = lo[k].min(p[k]);
                hi[k] = hi[k].max(p[k]);
            }
        }
        Some((lo, hi))
    }

    pub fn vertex_normals(&self) -> Vec<V3> {
        let mut acc = vec![[0.0f32; 3]; self.verts.len()];
        for (fi, face) in self.faces.iter().enumerate() {
            let n = self.face_normal(fi);
            let count = face.v.len();
            for i in 0..count {
                let a = self.verts[face.v[i] as usize];
                let prev = self.verts[face.v[(i + count - 1) % count] as usize];
                let next = self.verts[face.v[(i + 1) % count] as usize];
                let e1 = norm(sub(prev, a));
                let e2 = norm(sub(next, a));
                let angle = dot(e1, e2).clamp(-1.0, 1.0).acos();
                acc[face.v[i] as usize] = add(acc[face.v[i] as usize], mul(n, angle));
            }
        }
        acc.into_iter().map(norm).collect()
    }

    pub fn triangulate(&self, f: usize) -> Vec<[usize; 3]> {
        triangulate_points(&self.face_points(f))
    }

    pub fn triangle_count(&self) -> usize {
        self.faces.iter().map(|f| f.v.len().saturating_sub(2)).sum()
    }

    pub fn remap(&mut self, map: &[Option<u32>]) {
        let mut faces = Vec::with_capacity(self.faces.len());
        for face in self.faces.drain(..) {
            let mut v = Vec::with_capacity(face.v.len());
            let mut uv = Vec::with_capacity(face.v.len());
            for (i, &old) in face.v.iter().enumerate() {
                if let Some(new) = map[old as usize]
                    && v.last() != Some(&new)
                {
                    v.push(new);
                    uv.push(face.uv[i]);
                }
            }
            while v.len() > 1 && v.first() == v.last() {
                v.pop();
                uv.pop();
            }
            if v.len() >= 3 {
                faces.push(Face { v, uv, material: face.material, smooth: face.smooth });
            }
        }
        self.faces = faces;
        let pair = |e: &[u32; 2]| match (map[e[0] as usize], map[e[1] as usize]) {
            (Some(a), Some(b)) if a != b => Some(edge_key(a, b)),
            _ => None,
        };
        let mut loose: Vec<[u32; 2]> = self.loose.iter().filter_map(pair).collect();
        loose.sort();
        loose.dedup();
        self.loose = loose;
        self.seams = self.seams.iter().filter_map(pair).collect();
    }

    pub fn drop_unused(&mut self, candidates: Option<&BTreeSet<u32>>) -> Vec<Option<u32>> {
        let mut used = vec![false; self.verts.len()];
        for f in &self.faces {
            for &i in &f.v {
                used[i as usize] = true;
            }
        }
        for e in &self.loose {
            used[e[0] as usize] = true;
            used[e[1] as usize] = true;
        }
        let mut map = vec![None; self.verts.len()];
        let mut kept = Vec::with_capacity(self.verts.len());
        for (i, p) in self.verts.iter().enumerate() {
            let keep = used[i] || candidates.is_some_and(|c| !c.contains(&(i as u32)));
            if keep {
                map[i] = Some(kept.len() as u32);
                kept.push(*p);
            }
        }
        self.verts = kept;
        self.remap(&map);
        map
    }

    pub fn append(&mut self, other: &Mesh) -> u32 {
        let base = self.verts.len() as u32;
        self.verts.extend_from_slice(&other.verts);
        for f in &other.faces {
            let mut f = f.clone();
            for v in f.v.iter_mut() {
                *v += base;
            }
            self.faces.push(f);
        }
        for e in &other.loose {
            self.loose.push([e[0] + base, e[1] + base]);
        }
        for e in &other.seams {
            self.seams.insert([e[0] + base, e[1] + base]);
        }
        base
    }

    pub fn valid(&self) -> bool {
        let n = self.verts.len() as u32;
        self.verts.iter().all(|p| finite3(*p))
            && self.faces.iter().all(|f| f.v.len() >= 3 && f.v.len() == f.uv.len() && f.v.iter().all(|&i| i < n))
            && self.loose.iter().all(|e| e[0] < n && e[1] < n)
    }

    pub fn flip_face(&mut self, f: usize) {
        self.faces[f].v.reverse();
        self.faces[f].uv.reverse();
    }
}

pub fn newell(points: &[V3]) -> V3 {
    let mut n = [0.0f32; 3];
    for i in 0..points.len() {
        let a = points[i];
        let b = points[(i + 1) % points.len()];
        n[0] += (a[1] - b[1]) * (a[2] + b[2]);
        n[1] += (a[2] - b[2]) * (a[0] + b[0]);
        n[2] += (a[0] - b[0]) * (a[1] + b[1]);
    }
    norm(n)
}

pub fn triangulate_points(points: &[V3]) -> Vec<[usize; 3]> {
    let n = points.len();
    if n < 3 {
        return Vec::new();
    }
    if n == 3 {
        return vec![[0, 1, 2]];
    }
    let normal = newell(points);
    if n == 4 {
        let convex = |a: V3, b: V3, c: V3| dot(cross(sub(b, a), sub(c, b)), normal) >= 0.0;
        if (0..4).all(|i| convex(points[i], points[(i + 1) % 4], points[(i + 2) % 4])) {
            let d02 = len(sub(points[0], points[2]));
            let d13 = len(sub(points[1], points[3]));
            return if d02 <= d13 { vec![[0, 1, 2], [0, 2, 3]] } else { vec![[0, 1, 3], [1, 2, 3]] };
        }
    }
    let (ax, ay) = {
        let a = [normal[0].abs(), normal[1].abs(), normal[2].abs()];
        if a[2] >= a[0] && a[2] >= a[1] {
            (0, 1)
        } else if a[0] >= a[1] {
            (1, 2)
        } else {
            (2, 0)
        }
    };
    let flip = match (ax, ay) {
        (0, 1) => normal[2] < 0.0,
        (1, 2) => normal[0] < 0.0,
        _ => normal[1] < 0.0,
    };
    let p2: Vec<[f32; 2]> = points.iter().map(|p| [p[ax], p[ay]]).collect();
    let area = |a: [f32; 2], b: [f32; 2], c: [f32; 2]| {
        let v = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
        if flip { -v } else { v }
    };
    let mut idx: Vec<usize> = (0..n).collect();
    let mut out = Vec::with_capacity(n - 2);
    while idx.len() > 3 {
        let m = idx.len();
        let corner = |i: usize| (idx[(i + m - 1) % m], idx[i], idx[(i + 1) % m]);
        let ear = (0..m).find(|&i| {
            let (a, b, c) = corner(i);
            if area(p2[a], p2[b], p2[c]) <= 1e-12 {
                return false;
            }
            !idx.iter().any(|&q| {
                if q == a || q == b || q == c {
                    return false;
                }
                area(p2[a], p2[b], p2[q]) >= -1e-12
                    && area(p2[b], p2[c], p2[q]) >= -1e-12
                    && area(p2[c], p2[a], p2[q]) >= -1e-12
            })
        });
        let i = ear.unwrap_or_else(|| {
            (0..m)
                .max_by(|&x, &y| {
                    let (xa, xb, xc) = corner(x);
                    let (ya, yb, yc) = corner(y);
                    area(p2[xa], p2[xb], p2[xc]).total_cmp(&area(p2[ya], p2[yb], p2[yc]))
                })
                .unwrap_or(0)
        });
        let (a, b, c) = corner(i);
        out.push([a, b, c]);
        idx.remove(i);
    }
    out.push([idx[0], idx[1], idx[2]]);
    out
}

#[derive(Debug, Clone, Default)]
pub struct Topology {
    pub edges: Vec<[u32; 2]>,
    pub edge_faces: Vec<Vec<u32>>,
    pub face_edges: Vec<Vec<u32>>,
    pub vert_faces: Vec<Vec<u32>>,
    pub vert_edges: Vec<Vec<u32>>,
}

impl Topology {
    pub fn build(mesh: &Mesh) -> Self {
        let mut raw: Vec<([u32; 2], u32)> = Vec::new();
        for (fi, f) in mesh.faces.iter().enumerate() {
            for i in 0..f.v.len() {
                raw.push((f.edge(i), fi as u32));
            }
        }
        for e in &mesh.loose {
            raw.push((*e, u32::MAX));
        }
        raw.sort();
        let mut edges: Vec<[u32; 2]> = Vec::new();
        let mut edge_faces: Vec<Vec<u32>> = Vec::new();
        for (key, face) in &raw {
            if edges.last() != Some(key) {
                edges.push(*key);
                edge_faces.push(Vec::new());
            }
            if *face != u32::MAX {
                let list = edge_faces.last_mut().unwrap();
                if !list.contains(face) {
                    list.push(*face);
                }
            }
        }
        let face_edges: Vec<Vec<u32>> = mesh
            .faces
            .iter()
            .map(|f| (0..f.v.len()).map(|i| edges.binary_search(&f.edge(i)).map(|x| x as u32).unwrap_or(0)).collect())
            .collect();
        let mut vert_faces = vec![Vec::new(); mesh.verts.len()];
        for (fi, f) in mesh.faces.iter().enumerate() {
            for &v in &f.v {
                vert_faces[v as usize].push(fi as u32);
            }
        }
        let mut vert_edges = vec![Vec::new(); mesh.verts.len()];
        for (ei, e) in edges.iter().enumerate() {
            vert_edges[e[0] as usize].push(ei as u32);
            vert_edges[e[1] as usize].push(ei as u32);
        }
        Topology { edges, edge_faces, face_edges, vert_faces, vert_edges }
    }

    pub fn edge_id(&self, key: [u32; 2]) -> Option<usize> {
        self.edges.binary_search(&key).ok()
    }

    pub fn manifold(&self) -> bool {
        self.edge_faces.iter().all(|f| f.len() == 2)
    }
}
