//! Loop cut (a new edge loop across a ring of quads) and subdividing selected edges.

use crate::math::*;
use crate::mesh::{Face, Mesh, Topology, edge_key};
use crate::select::{Mode, Selection, edge_ring};
use anyhow::{Result, ensure};
use std::collections::{BTreeMap, BTreeSet};

struct Split {
    pieces: BTreeSet<[u32; 2]>,
    rungs: BTreeSet<[u32; 2]>,
}

fn split_edges(mesh: &mut Mesh, topo: &Topology, cuts: &BTreeMap<usize, Vec<f32>>) -> Split {
    let mut points: BTreeMap<usize, Vec<u32>> = BTreeMap::new();
    for (&e, fractions) in cuts {
        let [a, b] = topo.edges[e];
        let (pa, pb) = (mesh.verts[a as usize], mesh.verts[b as usize]);
        let list: Vec<u32> = fractions.iter().map(|&t| mesh.push_vert(lerp(pa, pb, t))).collect();
        points.insert(e, list);
    }
    let directed = |e: usize, from: u32| -> (Vec<u32>, Vec<f32>) {
        let mut list = points[&e].clone();
        let mut fr = cuts[&e].clone();
        if topo.edges[e][0] != from {
            list.reverse();
            fr.reverse();
            for t in fr.iter_mut() {
                *t = 1.0 - *t;
            }
        }
        (list, fr)
    };
    let mut pieces = BTreeSet::new();
    let mut rungs = BTreeSet::new();
    for (&e, list) in &points {
        let [a, b] = topo.edges[e];
        let mut chain = vec![a];
        chain.extend(list.iter().copied());
        chain.push(b);
        for w in chain.windows(2) {
            pieces.insert(edge_key(w[0], w[1]));
        }
        if mesh.seams.remove(&topo.edges[e]) {
            for w in chain.windows(2) {
                mesh.seams.insert(edge_key(w[0], w[1]));
            }
        }
    }
    let mut loose = Vec::new();
    for e in std::mem::take(&mut mesh.loose) {
        match topo.edge_id(e).and_then(|id| points.get(&id)) {
            Some(list) => {
                let mut chain = vec![e[0]];
                chain.extend(list.iter().copied());
                chain.push(e[1]);
                for w in chain.windows(2) {
                    loose.push(edge_key(w[0], w[1]));
                }
            }
            None => loose.push(e),
        }
    }
    mesh.loose = loose;
    let old_faces = std::mem::take(&mut mesh.faces);
    let mut result: Vec<Face> = Vec::with_capacity(old_faces.len());
    for (fi, face) in old_faces.iter().enumerate() {
        let row = &topo.face_edges[fi];
        let n = face.v.len();
        let hit: Vec<usize> = (0..n).filter(|&i| points.contains_key(&(row[i] as usize))).collect();
        if n == 4 && hit.len() == 2 && hit[1] - hit[0] == 2 {
            let i = hit[0];
            let at = |k: usize| face.v[(i + k) % 4];
            let uv = |k: usize| face.uv[(i + k) % 4];
            let (e1, e2) = (row[i] as usize, row[(i + 2) % 4] as usize);
            let (top, ft) = directed(e1, at(0));
            let (bottom_rev, _) = directed(e2, at(2));
            if top.len() == bottom_rev.len() {
                let count = top.len();
                let bottom: Vec<u32> = bottom_rev.into_iter().rev().collect();
                let mut line1 = vec![(at(0), uv(0))];
                let mut line2 = vec![(at(3), uv(3))];
                for k in 0..count {
                    line1.push((top[k], lerp2(uv(0), uv(1), ft[k])));
                    line2.push((bottom[k], lerp2(uv(3), uv(2), ft[k])));
                    rungs.insert(edge_key(top[k], bottom[k]));
                }
                line1.push((at(1), uv(1)));
                line2.push((at(2), uv(2)));
                for k in 0..=count {
                    let mut piece = face.like(vec![line1[k].0, line1[k + 1].0, line2[k + 1].0, line2[k].0]);
                    piece.uv = vec![line1[k].1, line1[k + 1].1, line2[k + 1].1, line2[k].1];
                    result.push(piece);
                }
                continue;
            }
        }
        if n == 4 && hit.len() == 4 {
            let counts: Vec<usize> = (0..4).map(|i| points[&(row[i] as usize)].len()).collect();
            if counts.iter().all(|&c| c == counts[0]) {
                let c = counts[0];
                let (top, ft) = directed(row[0] as usize, face.v[0]);
                let (right, _) = directed(row[1] as usize, face.v[1]);
                let (bot_rev, _) = directed(row[2] as usize, face.v[2]);
                let (left_rev, fl) = directed(row[3] as usize, face.v[3]);
                let bottom: Vec<u32> = bot_rev.into_iter().rev().collect();
                let left: Vec<u32> = left_rev.into_iter().rev().collect();
                let fl: Vec<f32> = fl.into_iter().rev().collect();
                let snapshot = mesh.verts.clone();
                let p = |i: u32| snapshot[i as usize];
                let corner = [face.v[0], face.v[1], face.v[2], face.v[3]];
                let mut grid: Vec<Vec<(u32, V2)>> = Vec::new();
                let mut row0 = vec![(corner[0], face.uv[0])];
                for k in 0..c {
                    row0.push((top[k], lerp2(face.uv[0], face.uv[1], ft[k])));
                }
                row0.push((corner[1], face.uv[1]));
                grid.push(row0);
                for j in 0..c {
                    let s = fl[j];
                    let mut line = vec![(left[j], lerp2(face.uv[0], face.uv[3], s))];
                    for k in 0..c {
                        let t = ft[k];
                        let pos = lerp(lerp(p(top[k]), p(bottom[k]), s), lerp(p(left[j]), p(right[j]), t), 0.5);
                        let id = mesh.push_vert(pos);
                        let u = lerp2(lerp2(face.uv[0], face.uv[1], t), lerp2(face.uv[3], face.uv[2], t), s);
                        line.push((id, u));
                    }
                    line.push((right[j], lerp2(face.uv[1], face.uv[2], s)));
                    grid.push(line);
                }
                let mut last = vec![(corner[3], face.uv[3])];
                for k in 0..c {
                    last.push((bottom[k], lerp2(face.uv[3], face.uv[2], ft[k])));
                }
                last.push((corner[2], face.uv[2]));
                grid.push(last);
                for j in 0..=c {
                    for k in 0..=c {
                        let (a, b, cc, d) = (grid[j][k], grid[j][k + 1], grid[j + 1][k + 1], grid[j + 1][k]);
                        let mut piece = face.like(vec![a.0, b.0, cc.0, d.0]);
                        piece.uv = vec![a.1, b.1, cc.1, d.1];
                        result.push(piece);
                        if k < c {
                            rungs.insert(edge_key(b.0, cc.0));
                        }
                        if j < c {
                            rungs.insert(edge_key(d.0, cc.0));
                        }
                    }
                }
                continue;
            }
        }
        let mut v = Vec::new();
        let mut uv = Vec::new();
        #[allow(clippy::needless_range_loop)]
        for i in 0..n {
            v.push(face.v[i]);
            uv.push(face.uv[i]);
            let e = row[i] as usize;
            if points.contains_key(&e) {
                let (list, fr) = directed(e, face.v[i]);
                for (k, &p) in list.iter().enumerate() {
                    v.push(p);
                    uv.push(lerp2(face.uv[i], face.uv[(i + 1) % n], fr[k]));
                }
            }
        }
        result.push(Face { v, uv, material: face.material, smooth: face.smooth });
    }
    mesh.faces = result;
    Split { pieces, rungs }
}

pub fn loop_cut(mesh: &mut Mesh, sel: &mut Selection, edge: usize, cuts: usize, slide: f32) -> Result<()> {
    ensure!((1..=64).contains(&cuts), "cuts must be between 1 and 64");
    ensure!(slide.is_finite() && (-0.99..=0.99).contains(&slide), "slide must be between -0.99 and 0.99");
    let topo = Topology::build(mesh);
    ensure!(edge < topo.edges.len(), "that edge is gone");
    let ring = edge_ring(mesh, &topo, edge);
    ensure!(!ring.is_empty(), "no loop could be found here");
    let fractions: Vec<f32> =
        if cuts == 1 { vec![0.5 + slide * 0.5] } else { (1..=cuts).map(|k| k as f32 / (cuts + 1) as f32).collect() };
    let cut: BTreeMap<usize, Vec<f32>> = ring.iter().map(|&e| (e, fractions.clone())).collect();
    let result = split_edges(mesh, &topo, &cut);
    sel.clear();
    sel.mode = Mode::Edge;
    sel.edges = result.rungs;
    let topo = Topology::build(mesh);
    sel.flush(mesh, &topo);
    Ok(())
}

pub fn subdivide_edges(mesh: &mut Mesh, sel: &mut Selection, cuts: usize) -> Result<()> {
    ensure!((1..=32).contains(&cuts), "cuts must be between 1 and 32");
    ensure!(!sel.edges.is_empty() || !sel.faces.is_empty(), "select edges or faces to subdivide");
    let topo = Topology::build(mesh);
    let mut chosen: BTreeSet<usize> = sel.edge_indices(&topo).into_iter().collect();
    for &f in &sel.faces {
        chosen.extend(topo.face_edges[f as usize].iter().map(|&e| e as usize));
    }
    let fractions: Vec<f32> = (1..=cuts).map(|k| k as f32 / (cuts + 1) as f32).collect();
    let cut: BTreeMap<usize, Vec<f32>> = chosen.iter().map(|&e| (e, fractions.clone())).collect();
    let result = split_edges(mesh, &topo, &cut);
    sel.clear();
    sel.mode = Mode::Edge;
    sel.edges = result.pieces.union(&result.rungs).copied().collect();
    let topo = Topology::build(mesh);
    sel.flush(mesh, &topo);
    Ok(())
}
