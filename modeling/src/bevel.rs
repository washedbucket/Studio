//! Bevel: rounds the selected edges with a chosen width and number of segments, adding the new faces between the
//! neighbours.

use crate::math::*;
use crate::mesh::{Face, Mesh, Topology, edge_key};
use crate::select::{Mode, Selection};
use anyhow::{Result, bail, ensure};
use std::collections::{BTreeMap, BTreeSet};

struct Fan {
    faces: Vec<usize>,
    ends: Vec<u32>,
    closed: bool,
}

impl Fan {
    fn edges(&self) -> usize {
        self.ends.len()
    }

    fn after(&self, i: usize) -> usize {
        (i + 1) % self.edges()
    }

    fn before(&self, i: usize) -> usize {
        (i + self.edges() - 1) % self.edges()
    }
}

fn fan_of(mesh: &Mesh, topo: &Topology, v: u32) -> Result<Fan> {
    let around: Vec<usize> = topo.vert_faces[v as usize].iter().map(|&f| f as usize).collect();
    ensure!(!around.is_empty(), "a vertex on this bevel has no faces");
    let ends_of = |f: usize| -> (u32, u32) {
        let face = &mesh.faces[f];
        let at = face.v.iter().position(|&x| x == v).unwrap();
        (face.v[(at + 1) % face.v.len()], face.v[(at + face.v.len() - 1) % face.v.len()])
    };
    let mut by_next: BTreeMap<u32, usize> = BTreeMap::new();
    for &f in &around {
        if by_next.insert(ends_of(f).0, f).is_some() {
            bail!("the bevel needs vertices where faces meet in one fan");
        }
    }
    let start =
        around.iter().copied().find(|&f| !around.iter().any(|&g| ends_of(g).1 == ends_of(f).0)).unwrap_or(around[0]);
    let closed = around.iter().all(|&f| around.iter().any(|&g| ends_of(g).1 == ends_of(f).0));
    let mut faces = vec![start];
    let mut ends = vec![ends_of(start).0];
    let mut cur = start;
    loop {
        let prev_end = ends_of(cur).1;
        match by_next.get(&prev_end) {
            Some(&g) if g != start => {
                faces.push(g);
                ends.push(ends_of(g).0);
                cur = g;
                if faces.len() > around.len() {
                    bail!("the bevel needs vertices where faces meet in one fan");
                }
            }
            _ => {
                if !closed {
                    ends.push(prev_end);
                }
                break;
            }
        }
    }
    ensure!(faces.len() == around.len(), "the bevel needs vertices where faces meet in one fan");
    Ok(Fan { faces, ends, closed })
}

pub fn bevel(mesh: &mut Mesh, sel: &mut Selection, width: f32, segments: usize) -> Result<()> {
    ensure!(width.is_finite() && width > 0.0, "the bevel width must be positive");
    ensure!((1..=32).contains(&segments), "segments must be between 1 and 32");
    let topo = Topology::build(mesh);
    let beveled: BTreeSet<[u32; 2]> = sel
        .edges
        .iter()
        .copied()
        .filter(|e| topo.edge_id(*e).is_some_and(|id| topo.edge_faces[id].len() == 2))
        .collect();
    ensure!(!beveled.is_empty(), "select edges that have a face on both sides");
    let touched: BTreeSet<u32> = beveled.iter().flatten().copied().collect();
    let orig = mesh.verts.clone();
    let mut fans: BTreeMap<u32, Fan> = BTreeMap::new();
    for &v in &touched {
        fans.insert(v, fan_of(mesh, &topo, v)?);
    }
    let is_bev = |v: u32, fan: &Fan, i: usize| beveled.contains(&edge_key(v, fan.ends[i]));
    let dir = |v: u32, u: u32| norm(sub(orig[u as usize], orig[v as usize]));
    let edge_len = |v: u32, u: u32| len(sub(orig[u as usize], orig[v as usize]));
    let sin_between = |a: V3, b: V3| len(cross(a, b)).max(0.05);

    let mut slide: BTreeMap<(u32, usize), u32> = BTreeMap::new();
    let mut miter: BTreeMap<(u32, usize), u32> = BTreeMap::new();
    let mut arcs: BTreeMap<(u32, usize), Vec<u32>> = BTreeMap::new();
    for (&v, fan) in &fans {
        let k = fan.faces.len();
        let n = fan.edges();
        for j in 0..n {
            if is_bev(v, fan, j) {
                continue;
            }
            let mut dist = f32::MAX;
            let mut look = Vec::new();
            if j < k {
                look.push(fan.after(j));
            }
            if j > 0 || fan.closed {
                look.push(fan.before(j));
            }
            for other in look {
                if other < n && is_bev(v, fan, other) {
                    dist = dist.min(width / sin_between(dir(v, fan.ends[j]), dir(v, fan.ends[other])));
                }
            }
            if dist == f32::MAX {
                dist = width;
            }
            dist = dist.min(edge_len(v, fan.ends[j]) * 0.49);
            let p = add(orig[v as usize], mul(dir(v, fan.ends[j]), dist));
            let id = mesh.push_vert(p);
            slide.insert((v, j), id);
        }
        for i in 0..k {
            let i1 = fan.after(i);
            if is_bev(v, fan, i) && is_bev(v, fan, i1) {
                let (d0, d1) = (dir(v, fan.ends[i]), dir(v, fan.ends[i1]));
                let s = len(cross(d0, d1));
                let reach = edge_len(v, fan.ends[i]).min(edge_len(v, fan.ends[i1])) * 0.49;
                let p = if s < 1e-4 {
                    let n = mesh.face_normal(fan.faces[i]);
                    add(orig[v as usize], mul(norm(cross(n, d0)), width.min(reach)))
                } else {
                    let k2 = (width / s).min(reach / (len(add(d0, d1)).max(1e-6)));
                    add(orig[v as usize], mul(add(d0, d1), k2))
                };
                let id = mesh.push_vert(p);
                miter.insert((v, i), id);
            }
        }
    }
    let corner = |v: u32, i: usize| -> Option<u32> {
        let fan = &fans[&v];
        let (b0, b1) = (is_bev(v, fan, i), is_bev(v, fan, fan.after(i)));
        match (b0, b1) {
            (true, true) => miter.get(&(v, i)).copied(),
            (true, false) => slide.get(&(v, fan.after(i))).copied(),
            (false, true) => slide.get(&(v, i)).copied(),
            (false, false) => None,
        }
    };
    for (&v, fan) in &fans {
        for j in 0..fan.edges() {
            if !is_bev(v, fan, j) {
                continue;
            }
            let (Some(c0), Some(c1)) = (corner(v, fan.before(j)), corner(v, j)) else {
                bail!("this bevel meets a boundary; bevel only edges between two faces")
            };
            let mut list = Vec::new();
            for s in 1..segments {
                let t = s as f32 / segments as f32;
                let (a, b, m) = (mesh.verts[c0 as usize], mesh.verts[c1 as usize], orig[v as usize]);
                let p = add(add(mul(a, (1.0 - t) * (1.0 - t)), mul(m, 2.0 * t * (1.0 - t))), mul(b, t * t));
                list.push(mesh.push_vert(p));
            }
            arcs.insert((v, j), list);
        }
    }
    let sequence = |v: u32, i: usize| -> Vec<u32> {
        let fan = &fans[&v];
        let (b0, b1) = (is_bev(v, fan, i), is_bev(v, fan, fan.after(i)));
        let mut seq = Vec::new();
        if !b0 {
            seq.extend(slide.get(&(v, i)).copied());
        }
        if b0 && b1 {
            seq.extend(miter.get(&(v, i)).copied());
        }
        if !b1 {
            seq.extend(slide.get(&(v, fan.after(i))).copied());
        }
        seq.dedup();
        seq
    };
    let mut replace: BTreeMap<(usize, u32), Vec<u32>> = BTreeMap::new();
    for (&v, fan) in &fans {
        for (i, &f) in fan.faces.iter().enumerate() {
            let mut seq = sequence(v, i);
            seq.reverse();
            replace.insert((f, v), seq);
        }
    }
    let old = std::mem::take(&mut mesh.faces);
    let mut result: Vec<Face> = Vec::with_capacity(old.len());
    for (fi, face) in old.iter().enumerate() {
        let mut v = Vec::new();
        let mut uv = Vec::new();
        for (i, &x) in face.v.iter().enumerate() {
            match replace.get(&(fi, x)) {
                Some(seq) => {
                    for &s in seq {
                        v.push(s);
                        uv.push(face.uv[i]);
                    }
                }
                None => {
                    v.push(x);
                    uv.push(face.uv[i]);
                }
            }
        }
        v.dedup();
        uv.truncate(v.len());
        while v.len() > 1 && v.first() == v.last() {
            v.pop();
            uv.pop();
        }
        result.push(Face { v, uv, material: face.material, smooth: face.smooth });
    }
    let loop_uv =
        |face: &Face, v: u32| -> V2 { face.v.iter().position(|&x| x == v).map(|p| face.uv[p]).unwrap_or([0.0, 0.0]) };
    let chain = |v: u32, j: usize, first_face: usize| -> Vec<u32> {
        let fan = &fans[&v];
        let (Some(c0), Some(c1)) = (corner(v, fan.before(j)), corner(v, j)) else { return Vec::new() };
        let mut list = vec![c0];
        list.extend(arcs[&(v, j)].iter().copied());
        list.push(c1);
        if fan.faces[fan.before(j)] != first_face {
            list.reverse();
        }
        list
    };
    let mut strip_faces = Vec::new();
    for e in &beveled {
        let id = topo.edge_id(*e).unwrap();
        let (f1, f2) = (topo.edge_faces[id][0] as usize, topo.edge_faces[id][1] as usize);
        let (a, b) = (e[0], e[1]);
        let ja = fans[&a].ends.iter().position(|&x| x == b).unwrap();
        let jb = fans[&b].ends.iter().position(|&x| x == a).unwrap();
        let (ca, cb) = (chain(a, ja, f1), chain(b, jb, f1));
        ensure!(ca.len() == segments + 1 && cb.len() == segments + 1, "this bevel cannot be built here");
        let face1 = &old[f1];
        let at = (0..face1.v.len()).find(|&i| face1.edge(i) == *e).unwrap();
        let forward = face1.v[at] == a;
        let (ua0, ua1) = (loop_uv(face1, a), loop_uv(&old[f2], a));
        let (ub0, ub1) = (loop_uv(face1, b), loop_uv(&old[f2], b));
        for s in 0..segments {
            let (t0, t1) = (s as f32 / segments as f32, (s + 1) as f32 / segments as f32);
            let mut quad = if forward {
                face1.like(vec![ca[s], ca[s + 1], cb[s + 1], cb[s]])
            } else {
                face1.like(vec![cb[s], cb[s + 1], ca[s + 1], ca[s]])
            };
            let (uas, uae, ubs, ube) =
                (lerp2(ua0, ua1, t0), lerp2(ua0, ua1, t1), lerp2(ub0, ub1, t0), lerp2(ub0, ub1, t1));
            quad.uv = if forward { vec![uas, uae, ube, ubs] } else { vec![ubs, ube, uae, uas] };
            quad.smooth = face1.smooth;
            result.push(quad);
            strip_faces.push((result.len() - 1) as u32);
        }
    }
    for (&v, fan) in &fans {
        if !fan.closed {
            continue;
        }
        let k = fan.faces.len();
        let mut ring: Vec<u32> = Vec::new();
        for i in 0..k {
            ring.extend(sequence(v, i));
            let next = fan.after(i);
            if is_bev(v, fan, next) {
                ring.extend(arcs[&(v, next)].iter().copied());
            }
        }
        ring.dedup();
        while ring.len() > 1 && ring.first() == ring.last() {
            ring.pop();
        }
        if ring.len() >= 3 {
            let template = &old[fan.faces[0]];
            let mut cap = template.like(ring);
            cap.smooth = template.smooth;
            result.push(cap);
            strip_faces.push((result.len() - 1) as u32);
        }
    }
    mesh.faces = result;
    mesh.drop_unused(Some(&touched));
    sel.clear();
    sel.mode = Mode::Face;
    let topo = Topology::build(mesh);
    sel.faces = strip_faces.into_iter().filter(|&f| (f as usize) < mesh.faces.len()).collect();
    sel.flush(mesh, &topo);
    Ok(())
}
