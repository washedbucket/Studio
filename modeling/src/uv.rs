//! UV mapping: reset, box projection, projection from the view, smart projection by face angle, and unwrapping along
//! seams.

use crate::math::*;
use crate::mesh::{Mesh, Topology};
use crate::select::Selection;
use anyhow::{Result, ensure};
use std::collections::{BTreeMap, BTreeSet};

struct Island {
    faces: Vec<usize>,
    coords: Vec<Vec<V2>>,
}

fn target_faces(mesh: &Mesh, sel: &Selection) -> Vec<usize> {
    if sel.faces.is_empty() { (0..mesh.faces.len()).collect() } else { sel.faces.iter().map(|&f| f as usize).collect() }
}

fn basis(normal: V3) -> (V3, V3) {
    let helper = if normal[1].abs() < 0.9 { [0.0, 1.0, 0.0] } else { [1.0, 0.0, 0.0] };
    let u = norm(cross(helper, normal));
    let v = cross(normal, u);
    (u, v)
}

fn island_area(mesh: &Mesh, faces: &[usize]) -> f32 {
    faces.iter().map(|&f| crate::ops::polygon_area(&mesh.face_points(f))).sum()
}

fn bounds2(coords: &[Vec<V2>]) -> ([f32; 2], [f32; 2]) {
    let mut lo = [f32::MAX; 2];
    let mut hi = [f32::MIN; 2];
    for face in coords {
        for p in face {
            for k in 0..2 {
                lo[k] = lo[k].min(p[k]);
                hi[k] = hi[k].max(p[k]);
            }
        }
    }
    (lo, hi)
}

fn pack(mesh: &mut Mesh, mut islands: Vec<Island>, margin: f32) {
    if islands.is_empty() {
        return;
    }
    let mut boxes: Vec<([f32; 2], [f32; 2])> = islands.iter().map(|i| bounds2(&i.coords)).collect();
    let sizes: Vec<[f32; 2]> =
        boxes.iter().map(|(lo, hi)| [(hi[0] - lo[0]).max(1e-6), (hi[1] - lo[1]).max(1e-6)]).collect();
    let mut order: Vec<usize> = (0..islands.len()).collect();
    order.sort_by(|&a, &b| sizes[b][1].total_cmp(&sizes[a][1]));
    let total: f32 = sizes.iter().map(|s| (s[0] + margin) * (s[1] + margin)).sum();
    let mut side = total.sqrt() * 1.05;
    let mut places = vec![[0.0f32; 2]; islands.len()];
    let extent;
    loop {
        let (mut x, mut y, mut row) = (0.0f32, 0.0f32, 0.0f32);
        let mut width = 0.0f32;
        for &i in &order {
            let s = sizes[i];
            if x + s[0] > side && x > 0.0 {
                x = 0.0;
                y += row + margin;
                row = 0.0;
            }
            places[i] = [x, y];
            x += s[0] + margin;
            width = width.max(x - margin);
            row = row.max(s[1]);
        }
        let height = y + row;
        if height <= side * 1.0001 || side > total.sqrt() * 8.0 {
            extent = width.max(height).max(1e-6);
            break;
        }
        side *= 1.07;
    }
    let scale = 1.0 / extent;
    for (i, island) in islands.iter_mut().enumerate() {
        let (lo, _) = boxes[i];
        for (k, &f) in island.faces.iter().enumerate() {
            for (c, p) in island.coords[k].iter().enumerate() {
                mesh.faces[f].uv[c] = [(p[0] - lo[0] + places[i][0]) * scale, (p[1] - lo[1] + places[i][1]) * scale];
            }
        }
    }
    boxes.clear();
}

pub fn reset(mesh: &mut Mesh, sel: &Selection) {
    for f in target_faces(mesh, sel) {
        let n = mesh.faces[f].v.len();
        let pts = mesh.face_points(f);
        let normal = crate::mesh::newell(&pts);
        let (u, v) = basis(normal);
        let c = centroid(&pts);
        let coords: Vec<V2> = if n == 4 {
            vec![[0.0, 0.0], [1.0, 0.0], [1.0, 1.0], [0.0, 1.0]]
        } else {
            pts.iter().map(|p| [dot(sub(*p, c), u) + 0.5, dot(sub(*p, c), v) + 0.5]).collect()
        };
        mesh.faces[f].uv = coords;
    }
}

pub fn project_box(mesh: &mut Mesh, sel: &Selection, scale: f32) -> Result<()> {
    ensure!(scale.is_finite() && scale > 0.0, "the scale must be positive");
    for f in target_faces(mesh, sel) {
        let n = mesh.face_normal(f);
        let axis = if n[0].abs() >= n[1].abs() && n[0].abs() >= n[2].abs() {
            0
        } else if n[1].abs() >= n[2].abs() {
            1
        } else {
            2
        };
        let (a, b) = match axis {
            0 => (2, 1),
            1 => (0, 2),
            _ => (0, 1),
        };
        let pts = mesh.face_points(f);
        for (i, p) in pts.iter().enumerate() {
            mesh.faces[f].uv[i] = [p[a] * scale, p[b] * scale];
        }
    }
    Ok(())
}

pub fn project_view(mesh: &mut Mesh, sel: &Selection, right: V3, up: V3, scale: f32) -> Result<()> {
    ensure!(scale.is_finite() && scale > 0.0 && finite3(right) && finite3(up), "invalid projection");
    for f in target_faces(mesh, sel) {
        let pts = mesh.face_points(f);
        for (i, p) in pts.iter().enumerate() {
            mesh.faces[f].uv[i] = [dot(*p, right) * scale, dot(*p, up) * scale];
        }
    }
    Ok(())
}

pub fn smart_project(mesh: &mut Mesh, sel: &Selection, angle: f32, margin: f32) -> Result<()> {
    ensure!(angle.is_finite() && (1.0..=89.0).contains(&angle), "the angle limit is between 1 and 89 degrees");
    ensure!(margin.is_finite() && (0.0..=0.2).contains(&margin), "the margin is between 0 and 0.2");
    let faces = target_faces(mesh, sel);
    let allowed: BTreeSet<usize> = faces.iter().copied().collect();
    let topo = Topology::build(mesh);
    let limit = angle.to_radians().cos();
    let mut seen: BTreeSet<usize> = BTreeSet::new();
    let mut islands = Vec::new();
    for &start in &faces {
        if seen.contains(&start) {
            continue;
        }
        let mut group = vec![start];
        seen.insert(start);
        let mut stack = vec![start];
        let mut summed = mesh.face_normal(start);
        while let Some(f) = stack.pop() {
            for (i, &e) in topo.face_edges[f].iter().enumerate() {
                if mesh.seams.contains(&mesh.faces[f].edge(i)) {
                    continue;
                }
                for &g in &topo.edge_faces[e as usize] {
                    let g = g as usize;
                    if seen.contains(&g) || !allowed.contains(&g) {
                        continue;
                    }
                    if dot(mesh.face_normal(g), norm(summed)) >= limit {
                        seen.insert(g);
                        summed = add(summed, mesh.face_normal(g));
                        group.push(g);
                        stack.push(g);
                    }
                }
            }
        }
        let normal = norm(summed);
        let (u, v) = basis(normal);
        let coords =
            group.iter().map(|&f| mesh.face_points(f).iter().map(|p| [dot(*p, u), dot(*p, v)]).collect()).collect();
        islands.push(Island { faces: group, coords });
    }
    pack(mesh, islands, margin);
    Ok(())
}

fn components(count: usize, pairs: &[(usize, usize)]) -> Vec<usize> {
    let mut parent: Vec<usize> = (0..count).collect();
    fn find(parent: &mut [usize], mut x: usize) -> usize {
        while parent[x] != x {
            parent[x] = parent[parent[x]];
            x = parent[x];
        }
        x
    }
    for &(a, b) in pairs {
        let (ra, rb) = (find(&mut parent, a), find(&mut parent, b));
        if ra != rb {
            parent[ra] = rb;
        }
    }
    (0..count).map(|x| find(&mut parent, x)).collect()
}

pub fn unwrap(mesh: &mut Mesh, sel: &Selection, margin: f32) -> Result<()> {
    ensure!(margin.is_finite() && (0.0..=0.2).contains(&margin), "the margin is between 0 and 0.2");
    let faces = target_faces(mesh, sel);
    ensure!(!faces.is_empty(), "there is nothing to unwrap");
    let allowed: BTreeSet<usize> = faces.iter().copied().collect();
    let topo = Topology::build(mesh);
    let slot: BTreeMap<usize, usize> = faces.iter().enumerate().map(|(i, &f)| (f, i)).collect();
    let mut face_links = Vec::new();
    for (ei, e) in topo.edges.iter().enumerate() {
        if topo.edge_faces[ei].len() != 2 || mesh.seams.contains(e) {
            continue;
        }
        let (f, g) = (topo.edge_faces[ei][0] as usize, topo.edge_faces[ei][1] as usize);
        if let (Some(&a), Some(&b)) = (slot.get(&f), slot.get(&g)) {
            face_links.push((a, b));
        }
    }
    let island_of = components(faces.len(), &face_links);
    let mut groups: BTreeMap<usize, Vec<usize>> = BTreeMap::new();
    for (i, &f) in faces.iter().enumerate() {
        groups.entry(island_of[i]).or_default().push(f);
    }
    let mut islands = Vec::new();
    for (_, group) in groups {
        let set: BTreeSet<usize> = group.iter().copied().collect();
        let boundary = group.iter().any(|&f| {
            topo.face_edges[f].iter().enumerate().any(|(i, &e)| {
                let key = mesh.faces[f].edge(i);
                mesh.seams.contains(&key)
                    || topo.edge_faces[e as usize].iter().any(|g| !set.contains(&(*g as usize)))
                    || topo.edge_faces[e as usize].len() < 2
            })
        });
        let coords = if boundary { lscm(mesh, &topo, &group, &allowed) } else { None };
        let coords = coords.unwrap_or_else(|| {
            let mut normal = [0.0; 3];
            for &f in &group {
                normal = add(normal, mul(mesh.face_normal(f), crate::ops::polygon_area(&mesh.face_points(f))));
            }
            let (u, v) = basis(norm(normal));
            group.iter().map(|&f| mesh.face_points(f).iter().map(|p| [dot(*p, u), dot(*p, v)]).collect()).collect()
        });
        islands.push(Island { faces: group, coords });
    }
    pack(mesh, islands, margin);
    Ok(())
}

fn lscm(mesh: &Mesh, topo: &Topology, group: &[usize], _allowed: &BTreeSet<usize>) -> Option<Vec<Vec<V2>>> {
    let set: BTreeSet<usize> = group.iter().copied().collect();
    let mut corner_id: BTreeMap<(usize, usize), usize> = BTreeMap::new();
    let mut corners = 0usize;
    for &f in group {
        for i in 0..mesh.faces[f].v.len() {
            corner_id.insert((f, i), corners);
            corners += 1;
        }
    }
    let mut links = Vec::new();
    for &f in group {
        let n = mesh.faces[f].v.len();
        for i in 0..n {
            let key = mesh.faces[f].edge(i);
            if mesh.seams.contains(&key) {
                continue;
            }
            let e = topo.face_edges[f][i] as usize;
            for &g in &topo.edge_faces[e] {
                let g = g as usize;
                if g == f || !set.contains(&g) {
                    continue;
                }
                for end in [mesh.faces[f].v[i], mesh.faces[f].v[(i + 1) % n]] {
                    let a = mesh.faces[f].v.iter().position(|&x| x == end)?;
                    let b = mesh.faces[g].v.iter().position(|&x| x == end)?;
                    links.push((corner_id[&(f, a)], corner_id[&(g, b)]));
                }
            }
        }
    }
    let comp = components(corners, &links);
    let mut var_of: BTreeMap<usize, usize> = BTreeMap::new();
    #[allow(clippy::needless_range_loop)]
    for c in 0..corners {
        let next = var_of.len();
        var_of.entry(comp[c]).or_insert(next);
    }
    let nv = var_of.len();
    if nv < 3 {
        return None;
    }
    struct Tri {
        w: [[f32; 2]; 3],
        var: [usize; 3],
    }
    let mut tris: Vec<Tri> = Vec::new();
    let mut var_pos = vec![[0.0f32; 3]; nv];
    for &f in group {
        let pts = mesh.face_points(f);
        for t in crate::mesh::triangulate_points(&pts) {
            let p = [pts[t[0]], pts[t[1]], pts[t[2]]];
            let e1 = sub(p[1], p[0]);
            let e2 = sub(p[2], p[0]);
            let normal = cross(e1, e2);
            let area = len(normal) * 0.5;
            if area < 1e-12 {
                continue;
            }
            let x = norm(e1);
            let y = cross(norm(normal), x);
            let q = [[0.0, 0.0], [dot(e1, x), dot(e1, y)], [dot(e2, x), dot(e2, y)]];
            let d = (q[1][0] - q[0][0]) * (q[2][1] - q[0][1]) - (q[2][0] - q[0][0]) * (q[1][1] - q[0][1]);
            let s = d.abs().sqrt().max(1e-12);
            let w = [
                [(q[2][0] - q[1][0]) / s, (q[2][1] - q[1][1]) / s],
                [(q[0][0] - q[2][0]) / s, (q[0][1] - q[2][1]) / s],
                [(q[1][0] - q[0][0]) / s, (q[1][1] - q[0][1]) / s],
            ];
            let var = [0, 1, 2].map(|k| var_of[&comp[corner_id[&(f, t[k])]]]);
            for k in 0..3 {
                var_pos[var[k]] = p[k];
            }
            tris.push(Tri { w, var });
        }
    }
    if tris.is_empty() {
        return None;
    }
    let (mut pin_a, mut pin_b, mut far) = (0usize, 0usize, 0.0f32);
    let sample: Vec<usize> = (0..nv).step_by((nv / 200).max(1)).collect();
    for &a in &sample {
        for &b in &sample {
            let d = len(sub(var_pos[a], var_pos[b]));
            if d > far {
                far = d;
                pin_a = a;
                pin_b = b;
            }
        }
    }
    if pin_a == pin_b || far < 1e-9 {
        return None;
    }
    let mut z = vec![[0.0f32; 2]; nv];
    z[pin_a] = [0.0, 0.0];
    z[pin_b] = [far, 0.0];
    let pinned = |i: usize| i == pin_a || i == pin_b;
    let apply = |z: &[[f32; 2]]| -> Vec<[f32; 2]> {
        tris.iter()
            .map(|t| {
                let mut r = [0.0f32; 2];
                for k in 0..3 {
                    let (wr, wi) = (t.w[k][0], t.w[k][1]);
                    let (u, v) = (z[t.var[k]][0], z[t.var[k]][1]);
                    r[0] += wr * u - wi * v;
                    r[1] += wr * v + wi * u;
                }
                r
            })
            .collect()
    };
    let transpose = |r: &[[f32; 2]]| -> Vec<[f32; 2]> {
        let mut out = vec![[0.0f32; 2]; nv];
        for (t, rv) in tris.iter().zip(r) {
            for k in 0..3 {
                let (wr, wi) = (t.w[k][0], t.w[k][1]);
                out[t.var[k]][0] += wr * rv[0] + wi * rv[1];
                out[t.var[k]][1] += -wi * rv[0] + wr * rv[1];
            }
        }
        out
    };
    let mut x0 = vec![[0.0f32; 2]; nv];
    x0[pin_a] = z[pin_a];
    x0[pin_b] = z[pin_b];
    let fixed = transpose(&apply(&x0));
    let mut b: Vec<[f32; 2]> = fixed.iter().map(|v| [-v[0], -v[1]]).collect();
    let mut diag = vec![[1e-9f32; 2]; nv];
    for t in &tris {
        for k in 0..3 {
            let w2 = t.w[k][0] * t.w[k][0] + t.w[k][1] * t.w[k][1];
            diag[t.var[k]][0] += w2;
            diag[t.var[k]][1] += w2;
        }
    }
    #[allow(clippy::needless_range_loop)]
    for i in 0..nv {
        if pinned(i) {
            b[i] = [0.0, 0.0];
        }
    }
    let mut x = vec![[0.0f32; 2]; nv];
    let mut r = b.clone();
    let precond = |r: &[[f32; 2]]| -> Vec<[f32; 2]> {
        r.iter()
            .enumerate()
            .map(|(i, v)| if pinned(i) { [0.0, 0.0] } else { [v[0] / diag[i][0], v[1] / diag[i][1]] })
            .collect()
    };
    let mut zv = precond(&r);
    let mut p = zv.clone();
    let dotv = |a: &[[f32; 2]], b: &[[f32; 2]]| -> f64 {
        a.iter().zip(b).map(|(x, y)| (x[0] * y[0] + x[1] * y[1]) as f64).sum()
    };
    let mut rz = dotv(&r, &zv);
    let start = rz.max(1e-30);
    for _ in 0..(nv * 2).clamp(200, 1500) {
        let mut pm = p.clone();
        #[allow(clippy::needless_range_loop)]
        for i in 0..nv {
            if pinned(i) {
                pm[i] = [0.0, 0.0];
            }
        }
        let mut ap = transpose(&apply(&pm));
        #[allow(clippy::needless_range_loop)]
        for i in 0..nv {
            if pinned(i) {
                ap[i] = [0.0, 0.0];
            }
        }
        let pap = dotv(&p, &ap);
        if pap.abs() < 1e-30 {
            break;
        }
        let alpha = (rz / pap) as f32;
        for i in 0..nv {
            x[i][0] += alpha * p[i][0];
            x[i][1] += alpha * p[i][1];
            r[i][0] -= alpha * ap[i][0];
            r[i][1] -= alpha * ap[i][1];
        }
        zv = precond(&r);
        let rz_new = dotv(&r, &zv);
        if rz_new / start < 1e-10 {
            break;
        }
        let beta = (rz_new / rz) as f32;
        rz = rz_new;
        for i in 0..nv {
            p[i][0] = zv[i][0] + beta * p[i][0];
            p[i][1] = zv[i][1] + beta * p[i][1];
        }
    }
    for i in 0..nv {
        if pinned(i) {
            x[i] = z[i];
        }
    }
    if x.iter().any(|v| !v[0].is_finite() || !v[1].is_finite()) {
        return None;
    }
    let mut uv_area = 0.0f32;
    for t in &tris {
        let (a, b, c) = (x[t.var[0]], x[t.var[1]], x[t.var[2]]);
        uv_area += ((b[0] - a[0]) * (c[1] - a[1]) - (c[0] - a[0]) * (b[1] - a[1])).abs() * 0.5;
    }
    let area3 = island_area(mesh, group);
    if uv_area < 1e-12 || area3 < 1e-12 {
        return None;
    }
    let s = (area3 / uv_area).sqrt();
    let mut flipped = 0usize;
    for t in &tris {
        let (a, b, c) = (x[t.var[0]], x[t.var[1]], x[t.var[2]]);
        if (b[0] - a[0]) * (c[1] - a[1]) - (c[0] - a[0]) * (b[1] - a[1]) < 0.0 {
            flipped += 1;
        }
    }
    let mirror = flipped * 2 > tris.len();
    let mut out = Vec::with_capacity(group.len());
    for &f in group {
        let coords: Vec<V2> = (0..mesh.faces[f].v.len())
            .map(|i| {
                let v = x[var_of[&comp[corner_id[&(f, i)]]]];
                [v[0] * s, if mirror { -v[1] * s } else { v[1] * s }]
            })
            .collect();
        out.push(coords);
    }
    Some(out)
}
