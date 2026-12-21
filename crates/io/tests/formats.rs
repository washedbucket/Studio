//! Every export format read back: same shape, same place, materials kept.

use modeling::editor::Editor;
use modeling::math::*;
use serde_json::json;

fn scene() -> Editor {
    let mut e = Editor::new();
    e.call("add", json!({"kind": "cube", "size": 2.0})).unwrap();
    e.call(
        "object",
        json!({"action": "set", "id": e.active.unwrap(), "location": [1.0, 2.0, 3.0], "rotation": [0.0, 30.0, 0.0]}),
    )
    .unwrap();
    e.call(
        "material",
        json!({"action": "set", "index": 0, "color": [0.8, 0.1, 0.1, 1.0], "metallic": 0.5, "roughness": 0.25}),
    )
    .unwrap();
    e.call("add", json!({"kind": "sphere", "radius": 0.5, "segments": 8, "rings": 4})).unwrap();
    e
}

fn world_bounds(scene: &modeling::scene::Scene) -> (V3, V3) {
    let (mut lo, mut hi) = ([f32::MAX; 3], [f32::MIN; 3]);
    for o in &scene.objects {
        let m = o.matrix();
        for p in &o.mesh.verts {
            let w = transform_point(&m, *p);
            for k in 0..3 {
                lo[k] = lo[k].min(w[k]);
                hi[k] = hi[k].max(w[k]);
            }
        }
    }
    (lo, hi)
}

#[test]
fn round_trip_every_format() {
    let e = scene();
    let (lo0, hi0) = world_bounds(&e.scene);
    let faces0: usize = e.scene.objects.iter().map(|o| o.mesh.faces.len()).sum();
    let tris0: usize = e.scene.objects.iter().map(|o| o.mesh.triangle_count()).sum();
    let dir = std::env::temp_dir().join(format!("cascade-io-formats-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    for (ext, _) in io::EXPORT_FORMATS {
        let path = dir.join(format!("model.{ext}"));
        io::export_file(&e, &path).unwrap_or_else(|err| panic!("export {ext}: {err:#}"));
        let (back, _) = io::import_file(&path).unwrap_or_else(|err| panic!("import {ext}: {err:#}"));
        let (lo, hi) = world_bounds(&back);
        for k in 0..3 {
            assert!(
                (lo[k] - lo0[k]).abs() < 1e-3 && (hi[k] - hi0[k]).abs() < 1e-3,
                "{ext}: bounds {lo:?} {hi:?} vs {lo0:?} {hi0:?}"
            );
        }
        let faces: usize = back.objects.iter().map(|o| o.mesh.faces.len()).sum();
        let tris: usize = back.objects.iter().map(|o| o.mesh.triangle_count()).sum();
        if matches!(*ext, "stl" | "3ds" | "glb" | "gltf") {
            assert_eq!(tris, tris0, "{ext}: triangles");
        } else {
            assert_eq!(faces, faces0, "{ext}: faces");
        }
        if !matches!(*ext, "stl" | "ply") {
            assert!(
                back.materials.iter().any(|m| (m.color[0] - 0.8).abs() < 0.02 && m.color[1] < 0.15),
                "{ext}: material colour lost"
            );
            assert!(back.objects.len() >= 2, "{ext}: objects merged");
        }
    }
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn textures_travel_with_the_model() {
    let mut e = scene();
    // A 1x1 PNG.
    let png = vec![
        0x89, b'P', b'N', b'G', 13, 10, 26, 10, 0, 0, 0, 13, b'I', b'H', b'D', b'R', 0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0,
        0, 0, 0x90, 0x77, 0x53, 0xde, 0, 0, 0, 12, b'I', b'D', b'A', b'T', 8, 0xd7, 0x63, 0xf8, 0xcf, 0xc0, 0, 0, 3, 1,
        1, 0, 0x18, 0xdd, 0x8d, 0xb0, 0, 0, 0, 0, b'I', b'E', b'N', b'D', 0xae, 0x42, 0x60, 0x82,
    ];
    e.set_texture(0, png.clone(), "image/png").unwrap();
    let dir = std::env::temp_dir().join(format!("cascade-io-tex-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    for ext in ["glb", "gltf", "fbx", "obj", "dae", "usda", "usdz", "x3d", "3ds"] {
        let path = dir.join(format!("tex.{ext}"));
        io::export_file(&e, &path).unwrap();
        let (back, _) = io::import_file(&path).unwrap();
        assert!(back.materials.iter().any(|m| m.texture.as_deref() == Some(&png)), "{ext}: texture lost");
    }
    let _ = std::fs::remove_dir_all(&dir);
}
