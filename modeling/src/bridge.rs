//! Bridge: joins two selected edge loops with a ring of new faces.

use crate::math::*;
use crate::mesh::{Face, Mesh, Topology, edge_key};
use crate::select::{Mode, Selection};
use anyhow::{Result, ensure};
use std::collections::{BTreeMap, BTreeSet};

struct Chain {
    verts: Vec<u32>,
    closed: bool,
}

fn chains(edges: &BTreeSet<[u32; 2]>) -> Result<Vec<Chain>> {
    let mut adj: BTreeMap<u32, Vec<u32>> = BTreeMap::new();
    for e in edges {
        adj.entry(e[0]).or_default().push(e[1]);
        adj.entry(e[1]).or_default().push(e[0]);
    }
    ensure!(adj.values().all(|n| n.len() <= 2), "the selected edges branch; select two clean loops or chains");
    let mut seen: BTreeSet<u32> = BTreeSet::new();
    let mut out = Vec::new();
    let mut starts: Vec<u32> = adj.iter().filter(|(_, n)| n.len() == 1).map(|(v, _)| *v).collect();
    starts.extend(adj.keys().copied());
    for s in starts {
        if seen.contains(&s) {
            continue;
        }
        let mut verts = vec![s];
        seen.insert(s);
        let mut prev = u32::MAX;
        let mut cur = s;
        let mut closed = false;
        loop {
            let next =
                adj[&cur].iter().copied().find(|&n| n != prev && (!seen.contains(&n) || n == s && verts.len() > 2));
            match next {
                Some(n) if n == s => {
                    closed = true;
                    break;
                }
                Some(n) => {
                    seen.insert(n);
                    verts.push(n);
                    prev = cur;
                    cur = n;
                }
                None => break,
            }
        }
        out.push(Chain { verts, closed });
    }
    Ok(out)
}

pub fn bridge(mesh: &mut Mesh, sel: &mut Selection, twist: usize) -> Result<()> {
    ensure!(!sel.edges.is_empty(), "select two edge loops to bridge");
    let found = chains(&sel.edges)?;
    ensure!(found.len() == 2, "select exactly two edge loops or chains to bridge");
    let (a, b) = (&found[0], &found[1]);
    ensure!(a.closed == b.closed, "both selections must be closed loops or both open chains");
    ensure!(a.verts.len() == b.verts.len(), "both selections need the same number of vertices");
    let n = a.verts.len();
    ensure!(n >= 2, "the loops are too short");
    let p = |v: u32| mesh.verts[v as usize];
    let mut best: Option<(f32, Vec<u32>)> = None;
    let candidates: Vec<Vec<u32>> = {
        let mut list = Vec::new();
        let shifts = if a.closed { n } else { 1 };
        for rev in [false, true] {
            let base: Vec<u32> = if rev { b.verts.iter().rev().copied().collect() } else { b.verts.clone() };
            for s in 0..shifts {
                list.push((0..n).map(|i| base[(i + s) % n]).collect());
            }
        }
        list
    };
    for c in candidates {
        let cost: f32 = (0..n)
            .map(|i| {
                let d = sub(p(a.verts[i]), p(c[i]));
                dot(d, d)
            })
            .sum();
        if best.as_ref().is_none_or(|(s, _)| cost < *s) {
            best = Some((cost, c));
        }
    }
    let mut other = best.map(|(_, c)| c).unwrap_or_else(|| b.verts.clone());
    if twist > 0 && a.closed {
        other.rotate_left(twist % n);
    }
    let topo = Topology::build(mesh);
    let mut flip = false;
    if let Some(id) = topo.edge_id(edge_key(a.verts[0], a.verts[1]))
        && let Some(&f) = topo.edge_faces[id].first()
    {
        let face = &mesh.faces[f as usize];
        let at = (0..face.v.len()).find(|&i| face.edge(i) == edge_key(a.verts[0], a.verts[1])).unwrap_or(0);
        flip = face.v[at] == a.verts[0];
    }
    let segments = if a.closed { n } else { n - 1 };
    let mut fresh = BTreeSet::new();
    for i in 0..segments {
        let j = (i + 1) % n;
        let quad = if flip {
            vec![a.verts[j], a.verts[i], other[i], other[j]]
        } else {
            vec![a.verts[i], a.verts[j], other[j], other[i]]
        };
        let mut face = Face::new(quad);
        face.uv = vec![[0.0, 0.0], [1.0, 0.0], [1.0, 1.0], [0.0, 1.0]];
        mesh.faces.push(face);
        fresh.insert((mesh.faces.len() - 1) as u32);
    }
    sel.clear();
    sel.mode = Mode::Face;
    sel.faces = fresh;
    let topo = Topology::build(mesh);
    sel.flush(mesh, &topo);
    Ok(())
}
