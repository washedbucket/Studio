//! Selection in edit mode: vertices, edges or faces, combined by add, subtract or intersect, grown and shrunk, linked
//! and looped.

use crate::mesh::{Mesh, Topology};
use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Mode {
    #[default]
    Vert,
    Edge,
    Face,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Combine {
    Set,
    Add,
    Remove,
    Toggle,
}

#[derive(Debug, Clone, Default)]
pub struct Selection {
    pub mode: Mode,
    pub verts: BTreeSet<u32>,
    pub edges: BTreeSet<[u32; 2]>,
    pub faces: BTreeSet<u32>,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct Items {
    #[serde(default)]
    pub verts: Vec<u32>,
    #[serde(default)]
    pub edges: Vec<u32>,
    #[serde(default)]
    pub faces: Vec<u32>,
}

impl Selection {
    pub fn clear(&mut self) {
        self.verts.clear();
        self.edges.clear();
        self.faces.clear();
    }

    pub fn is_empty(&self) -> bool {
        self.verts.is_empty() && self.edges.is_empty() && self.faces.is_empty()
    }

    pub fn flush(&mut self, mesh: &Mesh, topo: &Topology) {
        match self.mode {
            Mode::Vert => {
                self.verts.retain(|&v| (v as usize) < mesh.verts.len());
                self.edges = topo
                    .edges
                    .iter()
                    .filter(|e| self.verts.contains(&e[0]) && self.verts.contains(&e[1]))
                    .copied()
                    .collect();
                self.faces = mesh
                    .faces
                    .iter()
                    .enumerate()
                    .filter(|(_, f)| f.v.iter().all(|v| self.verts.contains(v)))
                    .map(|(i, _)| i as u32)
                    .collect();
            }
            Mode::Edge => {
                let alive: BTreeSet<[u32; 2]> = topo.edges.iter().copied().collect();
                self.edges.retain(|e| alive.contains(e));
                self.verts = self.edges.iter().flat_map(|e| e.iter().copied()).collect();
                self.faces = mesh
                    .faces
                    .iter()
                    .enumerate()
                    .filter(|(_, f)| (0..f.v.len()).all(|i| self.edges.contains(&f.edge(i))))
                    .map(|(i, _)| i as u32)
                    .collect();
            }
            Mode::Face => {
                self.faces.retain(|&f| (f as usize) < mesh.faces.len());
                self.verts = self.faces.iter().flat_map(|&f| mesh.faces[f as usize].v.iter().copied()).collect();
                self.edges = self
                    .faces
                    .iter()
                    .flat_map(|&f| (0..mesh.faces[f as usize].v.len()).map(move |i| mesh.faces[f as usize].edge(i)))
                    .collect();
            }
        }
    }

    pub fn set_mode(&mut self, mode: Mode, mesh: &Mesh, topo: &Topology) {
        if mode == self.mode {
            return;
        }
        self.flush(mesh, topo);
        self.mode = mode;
        self.flush(mesh, topo);
    }

    pub fn apply(&mut self, mesh: &Mesh, topo: &Topology, how: Combine, items: &Items) {
        if how == Combine::Set {
            self.clear();
        }
        let nv = mesh.verts.len() as u32;
        let ne = topo.edges.len() as u32;
        let nf = mesh.faces.len() as u32;
        fn merge<T: Ord + Copy>(set: &mut BTreeSet<T>, list: impl Iterator<Item = T>, how: Combine) {
            for item in list {
                match how {
                    Combine::Set | Combine::Add => {
                        set.insert(item);
                    }
                    Combine::Remove => {
                        set.remove(&item);
                    }
                    Combine::Toggle => {
                        if !set.remove(&item) {
                            set.insert(item);
                        }
                    }
                }
            }
        }
        match self.mode {
            Mode::Vert => merge(&mut self.verts, items.verts.iter().copied().filter(|&v| v < nv), how),
            Mode::Edge => {
                merge(&mut self.edges, items.edges.iter().filter(|&&e| e < ne).map(|&e| topo.edges[e as usize]), how)
            }
            Mode::Face => merge(&mut self.faces, items.faces.iter().copied().filter(|&f| f < nf), how),
        }
        self.flush(mesh, topo);
    }

    pub fn select_all(&mut self, mesh: &Mesh, topo: &Topology) {
        match self.mode {
            Mode::Vert => self.verts = (0..mesh.verts.len() as u32).collect(),
            Mode::Edge => self.edges = topo.edges.iter().copied().collect(),
            Mode::Face => self.faces = (0..mesh.faces.len() as u32).collect(),
        }
        self.flush(mesh, topo);
    }

    pub fn invert(&mut self, mesh: &Mesh, topo: &Topology) {
        match self.mode {
            Mode::Vert => self.verts = (0..mesh.verts.len() as u32).filter(|v| !self.verts.contains(v)).collect(),
            Mode::Edge => self.edges = topo.edges.iter().filter(|e| !self.edges.contains(*e)).copied().collect(),
            Mode::Face => self.faces = (0..mesh.faces.len() as u32).filter(|f| !self.faces.contains(f)).collect(),
        }
        self.flush(mesh, topo);
    }

    pub fn grow(&mut self, mesh: &Mesh, topo: &Topology) {
        let mut verts = self.verts.clone();
        for &v in &self.verts {
            for &e in &topo.vert_edges[v as usize] {
                let edge = topo.edges[e as usize];
                verts.insert(edge[0]);
                verts.insert(edge[1]);
            }
        }
        match self.mode {
            Mode::Vert => self.verts = verts,
            Mode::Edge => {
                self.edges.extend(topo.edges.iter().filter(|e| {
                    verts.contains(&e[0])
                        && verts.contains(&e[1])
                        && (self.verts.contains(&e[0]) || self.verts.contains(&e[1]))
                }));
            }
            Mode::Face => {
                let touched: Vec<u32> = (0..mesh.faces.len() as u32)
                    .filter(|&f| mesh.faces[f as usize].v.iter().any(|v| self.verts.contains(v)))
                    .collect();
                self.faces.extend(touched);
            }
        }
        self.flush(mesh, topo);
    }

    pub fn shrink(&mut self, mesh: &Mesh, topo: &Topology) {
        let mut boundary: BTreeSet<u32> = BTreeSet::new();
        for (ei, e) in topo.edges.iter().enumerate() {
            let inside = topo.edge_faces[ei].iter().filter(|f| self.faces.contains(f)).count();
            let edge_selected = self.edges.contains(e);
            let open = match self.mode {
                Mode::Face => inside != topo.edge_faces[ei].len() || topo.edge_faces[ei].len() < 2,
                _ => false,
            };
            if open && edge_selected {
                boundary.insert(e[0]);
                boundary.insert(e[1]);
            }
        }
        match self.mode {
            Mode::Vert => {
                let mut edge_out: BTreeSet<u32> = BTreeSet::new();
                for e in &topo.edges {
                    let (a, b) = (self.verts.contains(&e[0]), self.verts.contains(&e[1]));
                    if a != b {
                        edge_out.insert(e[0]);
                        edge_out.insert(e[1]);
                    }
                }
                self.verts.retain(|v| !edge_out.contains(v));
            }
            Mode::Edge => {
                let mut ends: BTreeSet<u32> = BTreeSet::new();
                for &v in &self.verts {
                    let touching = topo.vert_edges[v as usize]
                        .iter()
                        .filter(|&&e| self.edges.contains(&topo.edges[e as usize]))
                        .count();
                    if touching < topo.vert_edges[v as usize].len() {
                        ends.insert(v);
                    }
                }
                self.edges.retain(|e| !ends.contains(&e[0]) && !ends.contains(&e[1]));
            }
            Mode::Face => {
                self.faces.retain(|&f| mesh.faces[f as usize].v.iter().all(|v| !boundary.contains(v)));
            }
        }
        self.flush(mesh, topo);
    }

    pub fn linked(&mut self, mesh: &Mesh, topo: &Topology) {
        let mut seen: BTreeSet<u32> = self.verts.clone();
        let mut stack: Vec<u32> = seen.iter().copied().collect();
        while let Some(v) = stack.pop() {
            for &e in &topo.vert_edges[v as usize] {
                for end in topo.edges[e as usize] {
                    if seen.insert(end) {
                        stack.push(end);
                    }
                }
            }
        }
        match self.mode {
            Mode::Vert => self.verts = seen,
            Mode::Edge => self.edges = topo.edges.iter().filter(|e| seen.contains(&e[0])).copied().collect(),
            Mode::Face => {
                self.faces =
                    (0..mesh.faces.len() as u32).filter(|&f| seen.contains(&mesh.faces[f as usize].v[0])).collect()
            }
        }
        self.flush(mesh, topo);
    }

    pub fn edge_indices(&self, topo: &Topology) -> Vec<usize> {
        self.edges.iter().filter_map(|e| topo.edge_id(*e)).collect()
    }
}

pub fn edge_loop(mesh: &Mesh, topo: &Topology, start: usize) -> Vec<usize> {
    let walk = |first: usize, from: u32| -> Vec<usize> {
        let mut out = Vec::new();
        let (mut e, mut at) = (first, topo.edges[first][0] ^ topo.edges[first][1] ^ from);
        let mut guard = 0;
        loop {
            guard += 1;
            if guard > topo.edges.len() {
                break;
            }
            let around = &topo.vert_edges[at as usize];
            if around.len() != 4 {
                break;
            }
            let faces = &topo.edge_faces[e];
            let next = around
                .iter()
                .map(|&c| c as usize)
                .find(|&c| c != e && topo.edge_faces[c].iter().all(|f| !faces.contains(f)));
            let Some(next) = next else { break };
            if next == first {
                break;
            }
            out.push(next);
            at ^= topo.edges[next][0] ^ topo.edges[next][1];
            e = next;
        }
        out
    };
    let _ = mesh;
    let a = topo.edges[start];
    let mut forward = walk(start, a[0]);
    let back = walk(start, a[1]);
    forward.reverse();
    forward.push(start);
    forward.extend(back);
    forward.dedup();
    forward
}

pub fn edge_ring(mesh: &Mesh, topo: &Topology, start: usize) -> Vec<usize> {
    let opposite = |edge: usize, face: u32| -> Option<usize> {
        let f = &mesh.faces[face as usize];
        if f.v.len() != 4 {
            return None;
        }
        let row = &topo.face_edges[face as usize];
        let at = row.iter().position(|&e| e as usize == edge)?;
        Some(row[(at + 2) % 4] as usize)
    };
    let mut out = vec![start];
    let mut seen: BTreeSet<usize> = BTreeSet::from([start]);
    for first_face in topo.edge_faces[start].clone() {
        let (mut edge, mut face) = (start, first_face);
        let mut guard = 0;
        while guard < topo.edges.len() {
            guard += 1;
            let Some(next) = opposite(edge, face) else { break };
            if !seen.insert(next) {
                break;
            }
            out.push(next);
            let other = topo.edge_faces[next].iter().copied().find(|&f| f != face);
            let Some(other) = other else { break };
            edge = next;
            face = other;
        }
    }
    out
}
