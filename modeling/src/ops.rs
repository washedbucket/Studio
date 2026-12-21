//! Editing operators: delete, extrude, inset, merge, remove doubles, dissolve, fill, spin, poke, triangulate, separate
//! and the others the 3D app offers.

use crate::math::*;
use crate::mesh::{Face, Mesh, Topology, edge_key};
use crate::select::{Mode, Selection};
use anyhow::{Result, ensure};
use serde::Deserialize;
use std::collections::{BTreeMap, BTreeSet};

#[derive(Debug, Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Delete {
    Verts,
    Edges,
    Faces,
    OnlyFaces,
    EdgesFaces,
}

#[derive(Debug, Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Merge {
    Center,
    First,
    Last,
    Collapse,
}

#[derive(Debug, Clone)]
pub struct Corner {
    pub new: u32,
    pub boundary: bool,
    pub inward: V3,
    pub normal: V3,
}

#[derive(Debug, Clone, Default)]
pub struct Extruded {
    pub corners: Vec<Corner>,
}

pub fn delete(mesh: &mut Mesh, sel: &mut Selection, kind: Delete) -> Result<()> {
    let topo = Topology::build(mesh);
    let mut kill_faces: BTreeSet<u32> = BTreeSet::new();
    let mut kill_verts: BTreeSet<u32> = BTreeSet::new();
    let mut kill_loose: BTreeSet<[u32; 2]> = BTreeSet::new();
    let mut keep_edges: BTreeSet<[u32; 2]> = BTreeSet::new();
    match kind {
        Delete::Verts => {
            ensure!(!sel.verts.is_empty(), "select vertices to delete");
            kill_verts = sel.verts.clone();
            for &v in &sel.verts {
                kill_faces.extend(topo.vert_faces[v as usize].iter().copied());
            }
        }
        Delete::Edges => {
            ensure!(!sel.edges.is_empty(), "select edges to delete");
            for e in &sel.edges {
                let id = topo.edge_id(*e).ok_or_else(|| anyhow::anyhow!("that edge is gone"))?;
                kill_faces.extend(topo.edge_faces[id].iter().copied());
                kill_loose.insert(*e);
            }
        }
        Delete::Faces => {
            ensure!(!sel.faces.is_empty(), "select faces to delete");
            kill_faces = sel.faces.clone();
        }
        Delete::OnlyFaces => {
            ensure!(!sel.faces.is_empty(), "select faces to delete");
            kill_faces = sel.faces.clone();
            for &f in &sel.faces {
                for i in 0..mesh.faces[f as usize].v.len() {
                    keep_edges.insert(mesh.faces[f as usize].edge(i));
                }
            }
        }
        Delete::EdgesFaces => {
            ensure!(!sel.faces.is_empty() || !sel.edges.is_empty(), "select something to delete");
            kill_faces = sel.faces.clone();
            for e in &sel.edges {
                if let Some(id) = topo.edge_id(*e) {
                    kill_faces.extend(topo.edge_faces[id].iter().copied());
                }
                kill_loose.insert(*e);
            }
        }
    }
    let mut touched: BTreeSet<u32> = kill_verts.clone();
    for &f in &kill_faces {
        touched.extend(mesh.faces[f as usize].v.iter().copied());
    }
    for e in &kill_loose {
        touched.extend(e.iter().copied());
    }
    let mut faces = Vec::with_capacity(mesh.faces.len());
    for (i, f) in mesh.faces.drain(..).enumerate() {
        if !kill_faces.contains(&(i as u32)) {
            faces.push(f);
        }
    }
    mesh.faces = faces;
    mesh.loose.retain(|e| !kill_loose.contains(e) && !kill_verts.contains(&e[0]) && !kill_verts.contains(&e[1]));
    for e in keep_edges {
        let shared = mesh.faces.iter().any(|f| (0..f.v.len()).any(|i| f.edge(i) == e));
        if !shared && !mesh.loose.contains(&e) {
            mesh.loose.push(e);
        }
    }
    let mut map: Vec<Option<u32>> = vec![Some(0); mesh.verts.len()];
    let mut next = 0u32;
    let mut used = vec![false; mesh.verts.len()];
    for f in &mesh.faces {
        for &v in &f.v {
            used[v as usize] = true;
        }
    }
    for e in &mesh.loose {
        used[e[0] as usize] = true;
        used[e[1] as usize] = true;
    }
    let mut verts = Vec::new();
    for (i, p) in mesh.verts.iter().enumerate() {
        let gone = kill_verts.contains(&(i as u32)) || (!used[i] && touched.contains(&(i as u32)));
        if gone {
            map[i] = None;
        } else {
            map[i] = Some(next);
            next += 1;
            verts.push(*p);
        }
    }
    mesh.verts = verts;
    mesh.remap(&map);
    sel.clear();
    Ok(())
}

pub fn extrude_faces(mesh: &mut Mesh, faces: &BTreeSet<u32>, individual: bool) -> Result<Extruded> {
    ensure!(!faces.is_empty(), "select faces to extrude");
    let topo = Topology::build(mesh);
    let groups: Vec<Vec<u32>> =
        if individual { faces.iter().map(|&f| vec![f]).collect() } else { vec![faces.iter().copied().collect()] };
    let mut walls: Vec<Face> = Vec::new();
    let mut corners: Vec<(u32, u32, bool, V3, V3)> = Vec::new();
    let mut candidates: BTreeSet<u32> = BTreeSet::new();
    for group in &groups {
        let set: BTreeSet<u32> = group.iter().copied().collect();
        let mut dup: BTreeMap<u32, u32> = BTreeMap::new();
        let region: BTreeSet<u32> = group.iter().flat_map(|&f| mesh.faces[f as usize].v.iter().copied()).collect();
        for v in region {
            let p = mesh.verts[v as usize];
            dup.insert(v, mesh.push_vert(p));
        }
        let mut edge_normals: BTreeMap<u32, Vec<V3>> = BTreeMap::new();
        let mut vert_normal: BTreeMap<u32, V3> = BTreeMap::new();
        for &f in group {
            let n = mesh.face_normal(f as usize);
            let face = mesh.faces[f as usize].clone();
            for i in 0..face.v.len() {
                let (a, b) = (face.v[i], face.v[(i + 1) % face.v.len()]);
                let e = topo.edge_id(edge_key(a, b)).unwrap_or(0);
                let inside = topo.edge_faces[e].iter().filter(|x| set.contains(x)).count();
                let slot = vert_normal.entry(a).or_insert([0.0; 3]);
                *slot = add(*slot, n);
                if inside == 1 {
                    let inward = norm(cross(n, sub(mesh.verts[b as usize], mesh.verts[a as usize])));
                    edge_normals.entry(a).or_default().push(inward);
                    edge_normals.entry(b).or_default().push(inward);
                    let mut wall = face.like(vec![a, b, dup[&b], dup[&a]]);
                    wall.uv =
                        vec![face.uv[i], face.uv[(i + 1) % face.v.len()], face.uv[(i + 1) % face.v.len()], face.uv[i]];
                    walls.push(wall);
                }
            }
        }
        for &f in group {
            for v in mesh.faces[f as usize].v.iter_mut() {
                *v = dup[v];
            }
        }
        for (&old, &new) in &dup {
            let list = edge_normals.get(&old);
            let inward = match list {
                None => [0.0; 3],
                Some(l) if l.len() == 1 => l[0],
                Some(l) if l.len() == 2 => mul(add(l[0], l[1]), 1.0 / (1.0 + dot(l[0], l[1])).max(0.2)),
                Some(l) => norm(l.iter().fold([0.0; 3], |a, b| add(a, *b))),
            };
            corners.push((
                new,
                old,
                list.is_some(),
                inward,
                norm(vert_normal.get(&old).copied().unwrap_or([0.0, 1.0, 0.0])),
            ));
            candidates.insert(old);
        }
    }
    mesh.faces.extend(walls);
    let map = mesh.drop_unused(Some(&candidates));
    let corners = corners
        .into_iter()
        .filter_map(|(new, _, boundary, inward, normal)| {
            map[new as usize].map(|n| Corner { new: n, boundary, inward, normal })
        })
        .collect();
    Ok(Extruded { corners })
}

pub fn extrude(mesh: &mut Mesh, sel: &mut Selection, individual: bool) -> Result<V3> {
    if !sel.faces.is_empty() && (sel.mode == Mode::Face || sel.edges.len() >= sel.faces.len()) && sel.mode != Mode::Edge
    {
        let faces = sel.faces.clone();
        let mut normal = [0.0; 3];
        for &f in &faces {
            normal = add(normal, mesh.face_normal(f as usize));
        }
        extrude_faces(mesh, &faces, individual)?;
        sel.mode = Mode::Face;
        sel.faces = faces;
        let topo = Topology::build(mesh);
        sel.flush(mesh, &topo);
        return Ok(norm(normal));
    }
    let topo = Topology::build(mesh);
    if !sel.edges.is_empty() {
        let edges: Vec<[u32; 2]> = sel.edges.iter().copied().collect();
        let mut dup: BTreeMap<u32, u32> = BTreeMap::new();
        for e in &edges {
            for &v in e {
                if let std::collections::btree_map::Entry::Vacant(e) = dup.entry(v) {
                    let p = mesh.verts[v as usize];
                    e.insert(mesh.push_vert(p));
                }
            }
        }
        let mut normal = [0.0; 3];
        let mut new_edges: BTreeSet<[u32; 2]> = BTreeSet::new();
        for e in &edges {
            let id = topo.edge_id(*e).ok_or_else(|| anyhow::anyhow!("that edge is gone"))?;
            let (mut a, mut b) = (e[0], e[1]);
            if let Some(&f) = topo.edge_faces[id].first() {
                let face = &mesh.faces[f as usize];
                let at = (0..face.v.len()).find(|&i| face.edge(i) == *e).unwrap_or(0);
                let (fa, fb) = (face.v[at], face.v[(at + 1) % face.v.len()]);
                a = fb;
                b = fa;
                normal = add(normal, mesh.face_normal(f as usize));
                let mut quad = face.like(vec![a, b, dup[&b], dup[&a]]);
                quad.uv = vec![[0.0, 0.0], [1.0, 0.0], [1.0, 1.0], [0.0, 1.0]];
                mesh.faces.push(quad);
            } else {
                mesh.loose.push(edge_key(dup[&a], dup[&b]));
                mesh.loose.push(edge_key(a, dup[&a]));
                mesh.loose.push(edge_key(b, dup[&b]));
            }
            new_edges.insert(edge_key(dup[&a], dup[&b]));
        }
        mesh.loose.sort();
        mesh.loose.dedup();
        sel.mode = Mode::Edge;
        sel.edges = new_edges;
        let topo = Topology::build(mesh);
        sel.flush(mesh, &topo);
        return Ok(norm(normal));
    }
    ensure!(!sel.verts.is_empty(), "select something to extrude");
    let verts: Vec<u32> = sel.verts.iter().copied().collect();
    let mut fresh = BTreeSet::new();
    for v in verts {
        let p = mesh.verts[v as usize];
        let n = mesh.push_vert(p);
        mesh.loose.push(edge_key(v, n));
        fresh.insert(n);
    }
    sel.mode = Mode::Vert;
    sel.verts = fresh;
    let topo = Topology::build(mesh);
    sel.flush(mesh, &topo);
    Ok([0.0, 1.0, 0.0])
}

pub fn inset(mesh: &mut Mesh, sel: &mut Selection, thickness: f32, depth: f32, individual: bool) -> Result<()> {
    ensure!(sel.mode == Mode::Face && !sel.faces.is_empty(), "select faces to inset");
    ensure!(thickness.is_finite() && depth.is_finite(), "invalid inset values");
    let faces = sel.faces.clone();
    let info = extrude_faces(mesh, &faces, individual)?;
    for c in &info.corners {
        let mut p = mesh.verts[c.new as usize];
        if c.boundary {
            p = add(p, mul(c.inward, thickness));
        }
        mesh.verts[c.new as usize] = add(p, mul(c.normal, depth));
    }
    sel.faces = faces;
    let topo = Topology::build(mesh);
    sel.flush(mesh, &topo);
    Ok(())
}

fn components(count: usize, pairs: impl Iterator<Item = (u32, u32)>) -> Vec<u32> {
    let mut parent: Vec<u32> = (0..count as u32).collect();
    fn find(parent: &mut [u32], mut x: u32) -> u32 {
        while parent[x as usize] != x {
            parent[x as usize] = parent[parent[x as usize] as usize];
            x = parent[x as usize];
        }
        x
    }
    for (a, b) in pairs {
        let (ra, rb) = (find(&mut parent, a), find(&mut parent, b));
        if ra != rb {
            parent[ra as usize] = rb;
        }
    }
    (0..count as u32).map(|x| find(&mut parent, x)).collect()
}

pub fn merge(mesh: &mut Mesh, sel: &mut Selection, how: Merge) -> Result<()> {
    ensure!(sel.verts.len() >= 2, "select at least two vertices to merge");
    let mut target: BTreeMap<u32, u32> = BTreeMap::new();
    let verts: Vec<u32> = sel.verts.iter().copied().collect();
    let mut place: Vec<(u32, V3)> = Vec::new();
    match how {
        Merge::Collapse => {
            let topo = Topology::build(mesh);
            let comp = components(
                mesh.verts.len(),
                topo.edges
                    .iter()
                    .filter(|e| sel.verts.contains(&e[0]) && sel.verts.contains(&e[1]))
                    .map(|e| (e[0], e[1])),
            );
            let mut groups: BTreeMap<u32, Vec<u32>> = BTreeMap::new();
            for &v in &verts {
                groups.entry(comp[v as usize]).or_default().push(v);
            }
            for (_, g) in groups {
                let keep = g[0];
                let c = centroid(&g.iter().map(|&v| mesh.verts[v as usize]).collect::<Vec<_>>());
                place.push((keep, c));
                for v in g {
                    target.insert(v, keep);
                }
            }
        }
        _ => {
            let keep = if how == Merge::Last { *verts.last().unwrap() } else { verts[0] };
            let c = match how {
                Merge::Center => centroid(&verts.iter().map(|&v| mesh.verts[v as usize]).collect::<Vec<_>>()),
                _ => mesh.verts[keep as usize],
            };
            place.push((keep, c));
            for &v in &verts {
                target.insert(v, keep);
            }
        }
    }
    for (v, p) in place {
        mesh.verts[v as usize] = p;
    }
    apply_weld(mesh, &target);
    sel.mode = Mode::Vert;
    sel.verts = target.values().copied().collect();
    sel.edges.clear();
    sel.faces.clear();
    remap_selection(mesh, sel, &target);
    Ok(())
}

fn remap_selection(mesh: &mut Mesh, sel: &mut Selection, _target: &BTreeMap<u32, u32>) {
    sel.verts = sel.verts.iter().copied().filter(|&v| (v as usize) < mesh.verts.len()).collect();
}

pub fn apply_weld(mesh: &mut Mesh, target: &BTreeMap<u32, u32>) -> Vec<Option<u32>> {
    let mut kept: Vec<u32> = Vec::new();
    let mut map: Vec<Option<u32>> = vec![None; mesh.verts.len()];
    for i in 0..mesh.verts.len() as u32 {
        if target.get(&i).is_none_or(|&t| t == i) {
            map[i as usize] = Some(kept.len() as u32);
            kept.push(i);
        }
    }
    for (&from, &to) in target {
        map[from as usize] = map[to as usize];
    }
    mesh.verts = kept.iter().map(|&i| mesh.verts[i as usize]).collect();
    mesh.remap(&map);
    mesh.faces.retain(|f| {
        let mut s = f.v.clone();
        s.sort();
        s.windows(2).all(|w| w[0] != w[1])
    });
    map
}

pub fn remove_doubles(mesh: &mut Mesh, sel: Option<&BTreeSet<u32>>, threshold: f32) -> usize {
    let cell = threshold.max(1e-7);
    let key = |p: V3| [(p[0] / cell).floor() as i64, (p[1] / cell).floor() as i64, (p[2] / cell).floor() as i64];
    let mut grid: BTreeMap<[i64; 3], Vec<u32>> = BTreeMap::new();
    let mut target: BTreeMap<u32, u32> = BTreeMap::new();
    for i in 0..mesh.verts.len() as u32 {
        if sel.is_some_and(|s| !s.contains(&i)) {
            continue;
        }
        let p = mesh.verts[i as usize];
        let k = key(p);
        let mut found = None;
        'search: for dx in -1..=1 {
            for dy in -1..=1 {
                for dz in -1..=1 {
                    if let Some(list) = grid.get(&[k[0] + dx, k[1] + dy, k[2] + dz]) {
                        for &j in list {
                            if len(sub(mesh.verts[j as usize], p)) <= threshold {
                                found = Some(j);
                                break 'search;
                            }
                        }
                    }
                }
            }
        }
        match found {
            Some(j) => {
                target.insert(i, target.get(&j).copied().unwrap_or(j));
            }
            None => grid.entry(k).or_default().push(i),
        }
    }
    let count = target.len();
    if count > 0 {
        apply_weld(mesh, &target);
    }
    count
}

pub fn dissolve_edges(mesh: &mut Mesh, edges: &BTreeSet<[u32; 2]>) -> usize {
    let mut done = 0;
    let mut pending: Vec<[u32; 2]> = edges.iter().copied().collect();
    let mut guard = 0;
    while let Some(e) = pending.pop() {
        guard += 1;
        if guard > 20000 {
            break;
        }
        let owners: Vec<usize> = mesh
            .faces
            .iter()
            .enumerate()
            .filter(|(_, f)| (0..f.v.len()).any(|i| f.edge(i) == e))
            .map(|(i, _)| i)
            .collect();
        if owners.len() != 2 {
            continue;
        }
        let (f1, f2) = (owners[0], owners[1]);
        let a = mesh.faces[f1].clone();
        let b = mesh.faces[f2].clone();
        let at = (0..a.v.len()).find(|&i| a.edge(i) == e).unwrap();
        let bt = (0..b.v.len()).find(|&i| b.edge(i) == e).unwrap();
        let na = a.v.len();
        let nb = b.v.len();
        let mut v = Vec::new();
        let mut uv = Vec::new();
        for k in 0..na - 1 {
            let i = (at + 1 + k) % na;
            v.push(a.v[i]);
            uv.push(a.uv[i]);
        }
        for k in 0..nb - 1 {
            let i = (bt + 1 + k) % nb;
            v.push(b.v[i]);
            uv.push(b.uv[i]);
        }
        let mut sorted = v.clone();
        sorted.sort();
        if sorted.windows(2).any(|w| w[0] == w[1]) {
            continue;
        }
        mesh.faces[f1] = Face { v, uv, material: a.material, smooth: a.smooth };
        mesh.faces.remove(f2);
        done += 1;
    }
    done
}

pub fn dissolve(mesh: &mut Mesh, sel: &mut Selection) -> Result<()> {
    match sel.mode {
        Mode::Edge => {
            ensure!(!sel.edges.is_empty(), "select edges to dissolve");
            let edges = sel.edges.clone();
            let touched: BTreeSet<u32> = edges.iter().flatten().copied().collect();
            dissolve_edges(mesh, &edges);
            strip_inline(mesh, &touched);
        }
        Mode::Face => {
            ensure!(sel.faces.len() >= 2, "select at least two faces to dissolve");
            let topo = Topology::build(mesh);
            let mut inner = BTreeSet::new();
            for (ei, e) in topo.edges.iter().enumerate() {
                if topo.edge_faces[ei].len() == 2 && topo.edge_faces[ei].iter().all(|f| sel.faces.contains(f)) {
                    inner.insert(*e);
                }
            }
            dissolve_edges(mesh, &inner);
        }
        Mode::Vert => {
            ensure!(!sel.verts.is_empty(), "select vertices to dissolve");
            let verts = sel.verts.clone();
            for &v in &verts {
                let around: BTreeSet<[u32; 2]> = mesh
                    .faces
                    .iter()
                    .flat_map(|f| (0..f.v.len()).map(move |i| f.edge(i)))
                    .filter(|e| e[0] == v || e[1] == v)
                    .collect();
                dissolve_edges(mesh, &around);
            }
            strip_inline(mesh, &verts);
        }
    }
    let candidates: BTreeSet<u32> = (0..mesh.verts.len() as u32).collect();
    mesh.drop_unused(Some(&candidates));
    sel.clear();
    Ok(())
}

fn strip_inline(mesh: &mut Mesh, verts: &BTreeSet<u32>) {
    let mut count = vec![0u32; mesh.verts.len()];
    let mut edge_set: BTreeSet<[u32; 2]> = BTreeSet::new();
    for f in &mesh.faces {
        for i in 0..f.v.len() {
            edge_set.insert(f.edge(i));
        }
    }
    for e in edge_set.iter().chain(mesh.loose.iter()) {
        count[e[0] as usize] += 1;
        count[e[1] as usize] += 1;
    }
    let removable: BTreeSet<u32> =
        verts.iter().copied().filter(|&v| (v as usize) < count.len() && count[v as usize] <= 2).collect();
    for f in mesh.faces.iter_mut() {
        let mut keep: Vec<usize> = (0..f.v.len()).collect();
        for i in 0..f.v.len() {
            if removable.contains(&f.v[i]) && keep.len() > 3 {
                keep.retain(|&k| k != i);
            }
        }
        f.uv = keep.iter().map(|&k| f.uv[k]).collect();
        f.v = keep.iter().map(|&k| f.v[k]).collect();
    }
}

pub fn fill(mesh: &mut Mesh, sel: &mut Selection) -> Result<()> {
    let topo = Topology::build(mesh);
    let mut open: Vec<[u32; 2]> = Vec::new();
    for e in &sel.edges {
        if let Some(id) = topo.edge_id(*e)
            && topo.edge_faces[id].len() < 2
        {
            open.push(*e);
        }
    }
    let mut made = BTreeSet::new();
    if open.len() >= 3 {
        let mut adj: BTreeMap<u32, Vec<u32>> = BTreeMap::new();
        for e in &open {
            adj.entry(e[0]).or_default().push(e[1]);
            adj.entry(e[1]).or_default().push(e[0]);
        }
        let mut seen: BTreeSet<u32> = BTreeSet::new();
        let starts: Vec<u32> = adj.keys().copied().collect();
        for s in starts {
            if seen.contains(&s) || adj[&s].len() != 2 {
                continue;
            }
            let mut cycle = vec![s];
            let mut prev = s;
            let mut cur = adj[&s][0];
            let mut closed = false;
            while cycle.len() <= adj.len() {
                if cur == s {
                    closed = true;
                    break;
                }
                let next = adj[&cur].iter().copied().find(|&n| n != prev);
                let Some(next) = next else { break };
                if adj[&cur].len() != 2 {
                    break;
                }
                cycle.push(cur);
                prev = cur;
                cur = next;
            }
            if closed && cycle.len() >= 3 {
                seen.extend(cycle.iter().copied());
                let pts: Vec<V3> = cycle.iter().map(|&v| mesh.verts[v as usize]).collect();
                let outward = open_side(mesh, &topo, &cycle);
                let mut v = cycle.clone();
                if dot(crate::mesh::newell(&pts), outward) < 0.0 {
                    v.reverse();
                }
                made.insert(mesh.push_face(v) as u32);
            }
        }
    }
    if made.is_empty() {
        let mut verts: Vec<u32> = sel.verts.iter().copied().collect();
        ensure!(verts.len() >= 3, "select a closed loop of edges or at least three vertices");
        let c = centroid(&verts.iter().map(|&v| mesh.verts[v as usize]).collect::<Vec<_>>());
        let pts: Vec<V3> = verts.iter().map(|&v| mesh.verts[v as usize]).collect();
        let n = fit_normal(&pts, c);
        let u = norm(cross(n, if n[0].abs() < 0.9 { [1.0, 0.0, 0.0] } else { [0.0, 1.0, 0.0] }));
        let w = cross(n, u);
        verts.sort_by(|&a, &b| {
            let (pa, pb) = (sub(mesh.verts[a as usize], c), sub(mesh.verts[b as usize], c));
            dot(pa, w).atan2(dot(pa, u)).total_cmp(&dot(pb, w).atan2(dot(pb, u)))
        });
        made.insert(mesh.push_face(verts) as u32);
    }
    sel.mode = Mode::Face;
    sel.clear();
    sel.faces = made;
    let topo = Topology::build(mesh);
    sel.flush(mesh, &topo);
    Ok(())
}

fn fit_normal(points: &[V3], center: V3) -> V3 {
    let mut n = [0.0; 3];
    for i in 0..points.len() {
        let a = sub(points[i], center);
        let b = sub(points[(i + 1) % points.len()], center);
        n = add(n, cross(a, b));
    }
    if len(n) < 1e-12 && points.len() >= 3 {
        n = cross(sub(points[1], points[0]), sub(points[2], points[0]));
    }
    norm(n)
}

fn open_side(mesh: &Mesh, topo: &Topology, cycle: &[u32]) -> V3 {
    let mut away = [0.0; 3];
    for i in 0..cycle.len() {
        if let Some(id) = topo.edge_id(edge_key(cycle[i], cycle[(i + 1) % cycle.len()])) {
            for &f in &topo.edge_faces[id] {
                away = add(away, mesh.face_normal(f as usize));
            }
        }
    }
    if len(away) < 1e-9 {
        let pts: Vec<V3> = cycle.iter().map(|&v| mesh.verts[v as usize]).collect();
        fit_normal(&pts, centroid(&pts))
    } else {
        norm(away)
    }
}

pub fn flip(mesh: &mut Mesh, sel: &Selection) {
    let all = sel.faces.is_empty();
    for f in 0..mesh.faces.len() {
        if all || sel.faces.contains(&(f as u32)) {
            mesh.flip_face(f);
        }
    }
}

pub fn shade(mesh: &mut Mesh, sel: &Selection, smooth: bool) {
    let all = sel.faces.is_empty();
    for (i, f) in mesh.faces.iter_mut().enumerate() {
        if all || sel.faces.contains(&(i as u32)) {
            f.smooth = smooth;
        }
    }
}

pub fn recalc_normals(mesh: &mut Mesh, inside: bool) {
    let topo = Topology::build(mesh);
    let nf = mesh.faces.len();
    let mut seen = vec![false; nf];
    for start in 0..nf {
        if seen[start] {
            continue;
        }
        let mut stack = vec![start];
        seen[start] = true;
        let mut group = vec![start];
        let mut flipped = vec![false; nf];
        while let Some(f) = stack.pop() {
            for (i, &e) in topo.face_edges[f].iter().enumerate() {
                for &g in &topo.edge_faces[e as usize] {
                    let g = g as usize;
                    if seen[g] || g == f {
                        continue;
                    }
                    let key = mesh.faces[f].edge(i);
                    let fa = {
                        let face = &mesh.faces[f];
                        let at = (0..face.v.len()).find(|&k| face.edge(k) == key).unwrap();
                        (face.v[at], face.v[(at + 1) % face.v.len()])
                    };
                    let ga = {
                        let face = &mesh.faces[g];
                        let at = (0..face.v.len()).find(|&k| face.edge(k) == key).unwrap();
                        (face.v[at], face.v[(at + 1) % face.v.len()])
                    };
                    let same = (fa.0 == ga.0) != flipped[f];
                    flipped[g] = same;
                    seen[g] = true;
                    stack.push(g);
                    group.push(g);
                }
            }
        }
        let mut volume = 0.0f32;
        for &f in &group {
            let flip = flipped[f];
            let pts = mesh.face_points(f);
            let c = centroid(&pts);
            let n = mesh.face_normal(f);
            let area = polygon_area(&pts);
            let signed = dot(c, n) * area;
            volume += if flip { -signed } else { signed };
        }
        let want_flip = (volume < 0.0) != inside;
        for &f in &group {
            if flipped[f] != want_flip {
                mesh.flip_face(f);
            }
        }
    }
}

pub fn polygon_area(points: &[V3]) -> f32 {
    let mut n = [0.0; 3];
    for i in 0..points.len() {
        n = add(n, cross(points[i], points[(i + 1) % points.len()]));
    }
    len(n) * 0.5
}

pub fn duplicate(mesh: &mut Mesh, sel: &mut Selection) -> Result<()> {
    ensure!(!sel.verts.is_empty(), "select something to duplicate");
    let mut map: BTreeMap<u32, u32> = BTreeMap::new();
    for &v in &sel.verts {
        let p = mesh.verts[v as usize];
        map.insert(v, mesh.push_vert(p));
    }
    let faces = sel.faces.clone();
    let mut fresh_faces = BTreeSet::new();
    for &f in &faces {
        let mut face = mesh.faces[f as usize].clone();
        for v in face.v.iter_mut() {
            *v = map[v];
        }
        mesh.faces.push(face);
        fresh_faces.insert((mesh.faces.len() - 1) as u32);
    }
    let mut covered: BTreeSet<[u32; 2]> = BTreeSet::new();
    for &f in &faces {
        for i in 0..mesh.faces[f as usize].v.len() {
            covered.insert(mesh.faces[f as usize].edge(i));
        }
    }
    let loose: Vec<[u32; 2]> = sel.edges.iter().filter(|e| !covered.contains(*e)).copied().collect();
    for e in loose {
        mesh.loose.push(edge_key(map[&e[0]], map[&e[1]]));
    }
    mesh.loose.sort();
    mesh.loose.dedup();
    let mode = sel.mode;
    sel.clear();
    sel.mode = mode;
    sel.verts = map.values().copied().collect();
    sel.faces = fresh_faces;
    let topo = Topology::build(mesh);
    let (v, f) = (sel.verts.clone(), sel.faces.clone());
    sel.edges = topo.edges.iter().filter(|e| v.contains(&e[0]) && v.contains(&e[1])).copied().collect();
    sel.faces = f;
    Ok(())
}

pub fn extract(mesh: &Mesh, sel: &Selection) -> Result<Mesh> {
    ensure!(!sel.verts.is_empty(), "select something to separate");
    let mut out = Mesh::default();
    let mut map: BTreeMap<u32, u32> = BTreeMap::new();
    for &v in &sel.verts {
        map.insert(v, out.push_vert(mesh.verts[v as usize]));
    }
    for &f in &sel.faces {
        let mut face = mesh.faces[f as usize].clone();
        for v in face.v.iter_mut() {
            *v = map[v];
        }
        out.faces.push(face);
    }
    ensure!(!out.faces.is_empty() || !map.is_empty(), "nothing to separate");
    Ok(out)
}

pub fn mark_seams(mesh: &mut Mesh, sel: &Selection, on: bool) -> Result<()> {
    ensure!(!sel.edges.is_empty(), "select edges first");
    for e in &sel.edges {
        if on {
            mesh.seams.insert(*e);
        } else {
            mesh.seams.remove(e);
        }
    }
    Ok(())
}

pub fn triangulate(mesh: &mut Mesh, sel: &mut Selection) {
    let all = sel.faces.is_empty();
    let old = std::mem::take(&mut mesh.faces);
    let mut keep = Vec::with_capacity(old.len());
    let mut fresh = BTreeSet::new();
    for (i, face) in old.into_iter().enumerate() {
        if (all || sel.faces.contains(&(i as u32))) && face.v.len() > 3 {
            let pts: Vec<V3> = face.v.iter().map(|&v| mesh.verts[v as usize]).collect();
            for t in crate::mesh::triangulate_points(&pts) {
                let mut piece = face.like(t.iter().map(|&k| face.v[k]).collect());
                piece.uv = t.iter().map(|&k| face.uv[k]).collect();
                keep.push(piece);
                fresh.insert((keep.len() - 1) as u32);
            }
        } else {
            keep.push(face);
            if !all && sel.faces.contains(&(i as u32)) {
                fresh.insert((keep.len() - 1) as u32);
            }
        }
    }
    mesh.faces = keep;
    if !all {
        sel.faces = fresh;
    }
    let topo = Topology::build(mesh);
    sel.flush(mesh, &topo);
}

pub fn join_triangles(mesh: &mut Mesh, sel: &mut Selection, max_angle: f32) -> usize {
    let limit = max_angle.to_radians().cos();
    let all = sel.faces.is_empty();
    let mut joined = 0;
    let mut tried: BTreeSet<[u32; 2]> = BTreeSet::new();
    loop {
        let topo = Topology::build(mesh);
        let mut best: Option<([u32; 2], f32)> = None;
        for (ei, e) in topo.edges.iter().enumerate() {
            if topo.edge_faces[ei].len() != 2 || tried.contains(e) {
                continue;
            }
            let (f1, f2) = (topo.edge_faces[ei][0], topo.edge_faces[ei][1]);
            if mesh.faces[f1 as usize].v.len() != 3 || mesh.faces[f2 as usize].v.len() != 3 {
                continue;
            }
            if !all && !(sel.faces.contains(&f1) && sel.faces.contains(&f2)) {
                continue;
            }
            let d = dot(mesh.face_normal(f1 as usize), mesh.face_normal(f2 as usize));
            if d < limit {
                continue;
            }
            let (a, b) = (mesh.faces[f1 as usize].clone(), mesh.faces[f2 as usize].clone());
            let ai = (0..3).find(|&i| a.edge(i) == *e).unwrap();
            let bi = (0..3).find(|&i| b.edge(i) == *e).unwrap();
            let lens: Vec<f32> = {
                let p = |i: u32| mesh.verts[i as usize];
                let q = [a.v[ai], b.v[(bi + 2) % 3], b.v[bi], a.v[(ai + 2) % 3]];
                (0..4).map(|k| len(sub(p(q[k]), p(q[(k + 1) % 4])))).collect()
            };
            let score = d
                - (lens.iter().cloned().fold(0.0, f32::max) / lens.iter().cloned().fold(f32::MAX, f32::min).max(1e-9)
                    - 1.0)
                    * 0.01;
            if best.is_none_or(|(_, s)| score > s) {
                best = Some((*e, score));
            }
        }
        let Some((edge, _)) = best else { break };
        tried.insert(edge);
        let before = mesh.faces.len();
        dissolve_edges(mesh, &BTreeSet::from([edge]));
        if mesh.faces.len() < before {
            joined += 1;
        }
        if joined > 100000 {
            break;
        }
    }
    sel.clear();
    joined
}
