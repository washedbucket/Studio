//! STL import (binary and ASCII) and export (binary).

use anyhow::{Result, ensure};
use modeling::math::*;
use modeling::mesh::{Face, Mesh};
use modeling::scene::{Material, Object, Scene};
use std::collections::HashMap;
use std::sync::Arc;

const MAX_BYTES: usize = 512 << 20;

pub fn import(bytes: &[u8]) -> Result<Scene> {
    ensure!(bytes.len() <= MAX_BYTES, "the STL file is too large");
    let binary = bytes.len() >= 84 && {
        let count = u32::from_le_bytes(bytes[80..84].try_into().unwrap()) as usize;
        bytes.len() == 84 + count * 50
    };
    let mut triangles: Vec<[V3; 3]> = Vec::new();
    if binary {
        let count = u32::from_le_bytes(bytes[80..84].try_into()?) as usize;
        for i in 0..count {
            let base = 84 + i * 50 + 12;
            let mut t = [[0.0f32; 3]; 3];
            for (k, vertex) in t.iter_mut().enumerate() {
                for (c, slot) in vertex.iter_mut().enumerate() {
                    let at = base + k * 12 + c * 4;
                    *slot = f32::from_le_bytes(bytes[at..at + 4].try_into()?);
                }
            }
            ensure!(t.iter().all(|p| finite3(*p)), "the STL file has invalid numbers");
            triangles.push(t);
        }
    } else {
        let text = String::from_utf8_lossy(bytes);
        let mut current: Vec<V3> = Vec::new();
        for line in text.lines() {
            let mut parts = line.split_whitespace();
            if parts.next() == Some("vertex") {
                let v: Vec<f32> = parts.filter_map(|s| s.parse().ok()).collect();
                ensure!(v.len() == 3 && v.iter().all(|x| x.is_finite()), "the STL file has a bad vertex");
                current.push([v[0], v[1], v[2]]);
                if current.len() == 3 {
                    triangles.push([current[0], current[1], current[2]]);
                    current.clear();
                }
            }
        }
    }
    ensure!(!triangles.is_empty(), "the STL file has no triangles");
    let mut mesh = Mesh::default();
    let mut weld: HashMap<[u32; 3], u32> = HashMap::new();
    for t in triangles {
        let ids: Vec<u32> = t
            .iter()
            .map(|p| {
                *weld.entry([p[0].to_bits(), p[1].to_bits(), p[2].to_bits()]).or_insert_with(|| mesh.push_vert(*p))
            })
            .collect();
        if ids[0] != ids[1] && ids[1] != ids[2] && ids[0] != ids[2] {
            mesh.faces.push(Face::new(ids));
        }
    }
    let mut scene = Scene::default();
    scene.materials.push(Material::new("Material"));
    scene.next = 1;
    scene.objects.push(Arc::new(Object {
        id: 1,
        name: "Mesh".into(),
        mesh,
        location: [0.0; 3],
        rotation: [0.0; 3],
        scale: [1.0; 3],
        modifiers: Vec::new(),
        visible: true,
        game: Default::default(),
        version: 0,
    }));
    Ok(scene)
}

pub fn export(scene: &Scene, evaluate: &dyn Fn(&Object) -> Mesh) -> Result<Vec<u8>> {
    let mut tris: Vec<[V3; 3]> = Vec::new();
    for o in scene.objects.iter().filter(|o| o.visible) {
        let mesh = evaluate(o);
        let m = o.matrix();
        for (fi, f) in mesh.faces.iter().enumerate() {
            for t in mesh.triangulate(fi) {
                tris.push([0, 1, 2].map(|k| transform_point(&m, mesh.verts[f.v[t[k]] as usize])));
            }
        }
    }
    ensure!(!tris.is_empty(), "there is nothing to export");
    let mut out = vec![0u8; 80];
    out[..14].copy_from_slice(b"Cascade Studio");
    out.extend_from_slice(&(tris.len() as u32).to_le_bytes());
    for t in tris {
        let n = norm(cross(sub(t[1], t[0]), sub(t[2], t[0])));
        for v in [n, t[0], t[1], t[2]] {
            for c in v {
                out.extend_from_slice(&c.to_le_bytes());
            }
        }
        out.extend_from_slice(&[0, 0]);
    }
    Ok(out)
}
