//! 3D file formats for Cascade Studio: one module per format, a list of what can be read and written, and the import
//! and export entry points that convert axes and units to the editor's space.
#![allow(clippy::type_complexity)]

pub mod common;
pub mod dae;
pub mod fbx;
pub mod gltf;
pub mod obj;
pub mod ply;
pub mod project;
pub mod stl;
pub mod tds;
pub mod usd;
pub mod x3d;
pub mod xml;
pub mod zip;

pub use common::{ExportOptions, ImportOptions, Up};

use anyhow::{Context, Result, bail, ensure};
use common::*;
use modeling::editor::Editor;
use modeling::math::I4;
use modeling::mesh::Mesh;
use modeling::modifiers;
use modeling::scene::{Object, Scene};
use std::collections::HashMap;
use std::path::{Path, PathBuf};

fn evaluated(o: &Object) -> Mesh {
    modifiers::evaluate(&o.mesh, &o.stack()).unwrap_or_else(|_| o.mesh.clone())
}

fn read_limited(path: &Path, limit: u64) -> Result<Vec<u8>> {
    let meta = std::fs::metadata(path).with_context(|| format!("cannot read {}", path.display()))?;
    ensure!(meta.is_file(), "{} is not a file", path.display());
    ensure!(meta.len() <= limit, "{} is too large", path.display());
    std::fs::read(path).with_context(|| format!("cannot read {}", path.display()))
}

fn extension(path: &Path) -> String {
    path.extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase()
}

/// Every format the editor reads, as (extension, label).
pub const IMPORT_FORMATS: &[(&str, &str)] = &[
    ("glb", "glTF Binary"),
    ("gltf", "glTF"),
    ("fbx", "FBX"),
    ("obj", "Wavefront OBJ"),
    ("dae", "COLLADA"),
    ("usd", "Universal Scene Description"),
    ("usda", "USD ASCII"),
    ("usdz", "USDZ"),
    ("stl", "STL"),
    ("ply", "Stanford PLY"),
    ("x3d", "X3D"),
    ("wrl", "VRML 2.0"),
    ("3ds", "3D Studio"),
];

/// Every format the editor writes.
pub const EXPORT_FORMATS: &[(&str, &str)] = &[
    ("glb", "glTF Binary"),
    ("gltf", "glTF Separate (.gltf + .bin)"),
    ("fbx", "FBX"),
    ("obj", "Wavefront OBJ"),
    ("dae", "COLLADA"),
    ("usda", "USD ASCII"),
    ("usdz", "USDZ"),
    ("stl", "STL"),
    ("ply", "Stanford PLY"),
    ("x3d", "X3D"),
    ("3ds", "3D Studio"),
];

const LIMIT: u64 = 1 << 30;

/// Reads a model file; returns the scene in this editor's space and notes.
pub fn import_file(path: &Path) -> Result<(Scene, Vec<String>)> {
    import_with(path, &ImportOptions::default())
}

pub fn import_with(path: &Path, options: &ImportOptions) -> Result<(Scene, Vec<String>)> {
    ensure!(options.scale.is_finite() && options.scale > 0.0, "the import scale must be positive");
    let ext = extension(path);
    let bytes = read_limited(path, LIMIT)?;
    let base = Some(path);
    // What the format assumes when the file does not say (Blender's defaults).
    let (imported, default_up) = match ext.as_str() {
        "glb" => {
            let (scene, notes) = gltf::import(&bytes)?;
            (Imported { scene, notes, turn: Some(I4), unit: 1.0 }, Up::Y)
        }
        "gltf" => {
            let (scene, notes) = gltf::import_json(&bytes, base)?;
            (Imported { scene, notes, turn: Some(I4), unit: 1.0 }, Up::Y)
        }
        "obj" => (Imported::plain(obj::import_with(&bytes, base)?), Up::Y),
        "stl" => (Imported::plain(stl::import(&bytes)?), Up::Z),
        "ply" => (Imported::plain(ply::import(&bytes)?), Up::Z),
        "fbx" => (fbx::import(&bytes, base)?, Up::Y),
        "dae" => (dae::import(&bytes, base)?, Up::Y),
        "usd" | "usda" | "usdz" => (usd::import(&bytes, base)?, Up::Y),
        "usdc" => bail!("binary USD (.usdc) is not supported; save the model as .usda or .usdz with a text layer"),
        "x3d" | "wrl" | "vrml" => (x3d::import(&bytes, base)?, Up::Y),
        "3ds" => (tds::import(&bytes, base)?, Up::Z),
        "blend" => bail!("Blender's own .blend files cannot be read; in Blender use File ▸ Export ▸ glTF 2.0 or FBX"),
        "abc" => bail!("Alembic (.abc) is not supported; export the model as glTF, FBX or USD"),
        other => bail!(
            "cannot import .{other} files; use {}",
            IMPORT_FORMATS.iter().map(|f| format!(".{}", f.0)).collect::<Vec<_>>().join(", ")
        ),
    };
    let turn = match options.up {
        Some(Up::Y) => I4,
        Some(Up::Z) => Z_TO_Y,
        None => imported.turn.unwrap_or(if default_up == Up::Z { Z_TO_Y } else { I4 }),
    };
    let unit = imported.unit * options.scale;
    Ok((reorient(imported.scene, &turn, unit), imported.notes))
}

pub fn export_file(editor: &Editor, path: &Path) -> Result<()> {
    export_with(editor, path, &ExportOptions::default())
}

/// Writes the scene (or the selected objects) in the format the path names.
/// Textures go next to the file for formats that keep them separate.
pub fn export_with(editor: &Editor, path: &Path, options: &ExportOptions) -> Result<()> {
    ensure!(options.scale.is_finite() && options.scale > 0.0, "the export scale must be positive");
    let scene = &editor.scene;
    let selected: Vec<u32> = editor.selected.iter().copied().collect();
    let selected = options.selected_only.then_some(selected.as_slice());
    let filtered;
    let scene_for_simple: &Scene = match selected {
        Some(ids) => {
            filtered = Scene {
                objects: scene.objects.iter().filter(|o| ids.contains(&o.id)).cloned().collect(),
                materials: scene.materials.clone(),
                next: scene.next,
            };
            &filtered
        }
        None => scene,
    };
    let stem = path.file_stem().and_then(|s| s.to_str()).unwrap_or("model").to_string();
    let dir = path.parent().map(Path::to_path_buf).unwrap_or_default();
    let mut outputs: Vec<(PathBuf, Vec<u8>)> = Vec::new();
    let textures = |outputs: &mut Vec<(PathBuf, Vec<u8>)>| -> HashMap<usize, String> {
        let mut names = HashMap::new();
        for (i, name, data) in texture_files(scene, &stem) {
            outputs.push((dir.join(&name), data.to_vec()));
            names.insert(i, name);
        }
        names
    };
    match extension(path).as_str() {
        "glb" | "gltf" => {
            let converted = convert_for_simple(scene_for_simple, options, Up::Y);
            let s = converted.as_ref().unwrap_or(scene_for_simple);
            if extension(path) == "glb" {
                outputs.push((path.to_path_buf(), gltf::export(s, &evaluated)?));
            } else {
                let bin = format!("{stem}.bin");
                let (json, data) = gltf::export_separate(s, &evaluated, &bin)?;
                outputs.push((path.to_path_buf(), json));
                outputs.push((dir.join(bin), data));
            }
        }
        "stl" => {
            let converted = convert_for_simple(scene_for_simple, options, Up::Z);
            outputs
                .push((path.to_path_buf(), stl::export(converted.as_ref().unwrap_or(scene_for_simple), &evaluated)?));
        }
        "obj" => {
            let converted = convert_for_simple(scene_for_simple, options, Up::Y);
            let s = converted.as_ref().unwrap_or(scene_for_simple);
            let mtl_name =
                path.with_extension("mtl").file_name().and_then(|n| n.to_str()).unwrap_or("model.mtl").to_string();
            let names = textures(&mut outputs);
            let (text, mtl) = obj::export_with(s, &evaluated, &mtl_name, &names)?;
            outputs.push((path.to_path_buf(), text.into_bytes()));
            outputs.push((path.with_extension("mtl"), mtl.into_bytes()));
        }
        "ply" => outputs.push((path.to_path_buf(), ply::export(scene, &evaluated, options, selected)?)),
        "fbx" => outputs.push((path.to_path_buf(), fbx::export(scene, &evaluated, options, selected)?)),
        "dae" => {
            let names = textures(&mut outputs);
            outputs.push((path.to_path_buf(), dae::export(scene, &evaluated, options, selected, &names)?.into_bytes()));
        }
        "usda" | "usd" => {
            let names = textures(&mut outputs);
            outputs.push((path.to_path_buf(), usd::export(scene, &evaluated, options, selected, &names)?.into_bytes()));
        }
        "usdz" => {
            let mut names = HashMap::new();
            let mut files = Vec::new();
            for (i, name, data) in texture_files(scene, "textures/tex") {
                files.push((name.clone(), data.to_vec()));
                names.insert(i, name);
            }
            let layer = usd::export(scene, &evaluated, options, selected, &names)?;
            files.insert(0, (format!("{stem}.usda"), layer.into_bytes()));
            outputs.push((path.to_path_buf(), zip::write(&files)));
        }
        "x3d" => {
            let names = textures(&mut outputs);
            outputs.push((path.to_path_buf(), x3d::export(scene, &evaluated, options, selected, &names)?.into_bytes()));
        }
        "3ds" => {
            let mut names = HashMap::new();
            for (i, name, data) in texture_files(scene, &stem.chars().take(4).collect::<String>()) {
                // 3DS keeps 8.3 file names.
                let short: String = format!("T{i:03}{}", if name.ends_with(".jpg") { ".jpg" } else { ".png" });
                outputs.push((dir.join(&short), data.to_vec()));
                names.insert(i, short);
            }
            outputs.push((path.to_path_buf(), tds::export(scene, &evaluated, options, selected, &names)?));
        }
        "blend" | "abc" | "usdc" => {
            bail!("writing .{} files is not supported; choose glTF, FBX or USD", extension(path))
        }
        other => bail!(
            "cannot export .{other} files; use {}",
            EXPORT_FORMATS.iter().map(|f| format!(".{}", f.0)).collect::<Vec<_>>().join(", ")
        ),
    }
    for (p, data) in outputs {
        write(&p, &data)?;
    }
    Ok(())
}

/// For writers that work on the scene directly: a copy turned to the
/// file's axes and scaled, or None when nothing changes.
fn convert_for_simple(scene: &Scene, options: &ExportOptions, default_up: Up) -> Option<Scene> {
    let up = options.up.unwrap_or(default_up);
    let turn = if up == Up::Z { Y_TO_Z } else { I4 };
    if turn == I4 && (options.scale - 1.0).abs() < 1e-9 {
        return None;
    }
    Some(reorient(scene.clone(), &turn, options.scale))
}

pub fn save_project(editor: &Editor, path: &Path) -> Result<()> {
    write(path, &project::save(&editor.scene)?)
}

pub fn open_project(path: &Path) -> Result<Scene> {
    project::open(&read_limited(path, 1 << 30)?)
}

fn write(path: &Path, data: &[u8]) -> Result<()> {
    let tmp = path.with_extension("tmp-write");
    std::fs::write(&tmp, data).with_context(|| format!("cannot write {}", tmp.display()))?;
    std::fs::rename(&tmp, path).with_context(|| format!("cannot write {}", path.display()))
}
