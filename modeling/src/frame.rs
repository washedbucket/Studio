//! The binary frames sent to the viewport: named sections of floats, integers and bytes holding vertex positions,
//! shading, the cage and the UV layout.

use crate::mesh::{Mesh, Topology};
use crate::select::Selection;
use serde_json::{Value, json};

pub struct Section {
    pub name: String,
    pub kind: u8,
    pub data: Vec<u8>,
}

impl Section {
    pub fn floats(name: &str, values: &[f32]) -> Self {
        Section { name: name.to_string(), kind: 0, data: values.iter().flat_map(|v| v.to_le_bytes()).collect() }
    }

    pub fn words(name: &str, values: &[u32]) -> Self {
        Section { name: name.to_string(), kind: 1, data: values.iter().flat_map(|v| v.to_le_bytes()).collect() }
    }

    pub fn bytes(name: &str, values: Vec<u8>) -> Self {
        Section { name: name.to_string(), kind: 2, data: values }
    }
}

pub fn pack(meta: &Value, sections: &[Section]) -> Vec<u8> {
    let mut offset = 0usize;
    let mut table = Vec::with_capacity(sections.len());
    for s in sections {
        table.push(json!({"name": s.name, "kind": s.kind, "offset": offset, "length": s.data.len()}));
        offset += s.data.len().div_ceil(4) * 4;
    }
    let mut header = serde_json::to_vec(&json!({"meta": meta, "sections": table})).unwrap_or_default();
    while !header.len().is_multiple_of(4) {
        header.push(b' ');
    }
    let mut out = Vec::with_capacity(4 + header.len() + offset);
    out.extend_from_slice(&(header.len() as u32).to_le_bytes());
    out.extend_from_slice(&header);
    for s in sections {
        out.extend_from_slice(&s.data);
        out.resize(out.len() + s.data.len().div_ceil(4) * 4 - s.data.len(), 0);
    }
    out
}

pub fn shade(prefix: &str, mesh: &Mesh, cage_faces: bool) -> Vec<Section> {
    let any_smooth = mesh.faces.iter().any(|f| f.smooth);
    let vn = if any_smooth { mesh.vertex_normals() } else { Vec::new() };
    let tris = mesh.triangle_count();
    let mut pos = Vec::with_capacity(tris * 9);
    let mut nrm = Vec::with_capacity(tris * 9);
    let mut uv = Vec::with_capacity(tris * 6);
    let mut mat = Vec::with_capacity(tris);
    let mut face = Vec::with_capacity(tris);
    // Per triangle: bit k when edge k -> k+1 is an edge of the polygon (not a diagonal).
    let mut edges = Vec::with_capacity(tris);
    for (fi, f) in mesh.faces.iter().enumerate() {
        let n = mesh.face_normal(fi);
        let count = f.v.len();
        for t in mesh.triangulate(fi) {
            let mut bits = 0u8;
            for k in 0..3 {
                let (a, b) = (t[k], t[(k + 1) % 3]);
                if (a + 1) % count == b || (b + 1) % count == a {
                    bits |= 1 << k;
                }
            }
            edges.push(bits);
            for &k in &t {
                let v = f.v[k] as usize;
                pos.extend_from_slice(&mesh.verts[v]);
                nrm.extend_from_slice(&if f.smooth { vn[v] } else { n });
                uv.extend_from_slice(&f.uv[k]);
            }
            mat.push(f.material);
            face.push(if cage_faces { fi as u32 } else { u32::MAX });
        }
    }
    vec![
        Section::floats(&format!("{prefix}.pos"), &pos),
        Section::floats(&format!("{prefix}.nrm"), &nrm),
        Section::floats(&format!("{prefix}.uv"), &uv),
        Section::words(&format!("{prefix}.mat"), &mat),
        Section::words(&format!("{prefix}.face"), &face),
        Section::bytes(&format!("{prefix}.edge"), edges),
    ]
}

pub fn cage(mesh: &Mesh, topo: &Topology, sel: &Selection) -> Vec<Section> {
    let verts: Vec<f32> = mesh.verts.iter().flatten().copied().collect();
    let vflag: Vec<u8> = (0..mesh.verts.len() as u32).map(|v| sel.verts.contains(&v) as u8).collect();
    let mut edges = Vec::with_capacity(topo.edges.len() * 2);
    let mut eflag = Vec::with_capacity(topo.edges.len());
    for (i, e) in topo.edges.iter().enumerate() {
        edges.push(e[0]);
        edges.push(e[1]);
        let mut flag = sel.edges.contains(e) as u8;
        if mesh.seams.contains(e) {
            flag |= 2;
        }
        if topo.edge_faces[i].len() < 2 {
            flag |= 4;
        }
        eflag.push(flag);
    }
    let mut tris = Vec::new();
    let mut tri_face = Vec::new();
    for (fi, f) in mesh.faces.iter().enumerate() {
        for t in mesh.triangulate(fi) {
            tris.extend(t.iter().map(|&k| f.v[k]));
            tri_face.push(fi as u32);
        }
    }
    let fflag: Vec<u8> = (0..mesh.faces.len() as u32).map(|f| sel.faces.contains(&f) as u8).collect();
    vec![
        Section::floats("cage.verts", &verts),
        Section::bytes("cage.vflag", vflag),
        Section::words("cage.edges", &edges),
        Section::bytes("cage.eflag", eflag),
        Section::words("cage.tris", &tris),
        Section::words("cage.triface", &tri_face),
        Section::bytes("cage.fflag", fflag),
    ]
}

pub fn uv_layout(mesh: &Mesh, sel: &Selection, all: bool) -> Vec<Section> {
    let mut lines = Vec::new();
    let mut line_flag = Vec::new();
    let mut tris = Vec::new();
    let mut tri_flag = Vec::new();
    for (fi, f) in mesh.faces.iter().enumerate() {
        let selected = sel.faces.contains(&(fi as u32));
        if !all && !selected {
            continue;
        }
        let n = f.v.len();
        for i in 0..n {
            let (a, b) = (f.uv[i], f.uv[(i + 1) % n]);
            lines.extend_from_slice(&[a[0], a[1], b[0], b[1]]);
            let edge = f.edge(i);
            line_flag.push(selected as u8 | if mesh.seams.contains(&edge) { 2 } else { 0 });
        }
        let pts: Vec<[f32; 3]> = f.uv.iter().map(|u| [u[0], u[1], 0.0]).collect();
        for t in crate::mesh::triangulate_points(&pts) {
            for k in t {
                tris.extend_from_slice(&f.uv[k]);
            }
            tri_flag.push(selected as u8);
        }
    }
    vec![
        Section::floats("uv.lines", &lines),
        Section::bytes("uv.lineflag", line_flag),
        Section::floats("uv.tris", &tris),
        Section::bytes("uv.triflag", tri_flag),
    ]
}
