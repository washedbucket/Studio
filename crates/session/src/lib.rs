//! A 3D editing session the Studio shell owns: the editor behind a lock, and the single entry point that runs an
//! interface command by name.

mod trace;

use anyhow::{Context, Result, bail, ensure};
use modeling::editor::Editor;
use serde_json::Value;
use std::path::PathBuf;

pub struct Session {
    pub editor: Editor,
}

fn up_of(args: &Value) -> Option<io::Up> {
    match args.get("up").and_then(Value::as_str) {
        Some("y") | Some("Y") => Some(io::Up::Y),
        Some("z") | Some("Z") => Some(io::Up::Z),
        _ => None,
    }
}

fn scale_of(args: &Value) -> f32 {
    args.get("scale").and_then(Value::as_f64).map(|s| s as f32).unwrap_or(1.0)
}

fn path_of(args: &Value) -> Result<PathBuf> {
    let path = args.get("path").and_then(Value::as_str).context("a file path is required")?;
    ensure!(!path.trim().is_empty() && path.len() < 4096 && !path.contains('\0'), "the file path is not valid");
    Ok(PathBuf::from(path))
}

impl Session {
    pub fn new() -> Self {
        Session { editor: Editor::new() }
    }

    pub fn call(&mut self, name: &str, args: Value) -> Result<Vec<u8>> {
        match name {
            "render" => self.render(&args),
            "file" => self.file(&args),
            "texture" => self.texture(&args),
            _ => self.editor.call(name, args),
        }
    }

    /// Path traces the scene from the given camera into a PNG file.
    fn render(&mut self, args: &Value) -> Result<Vec<u8>> {
        let path = PathBuf::from(args.get("path").and_then(Value::as_str).context("a file is required")?);
        ensure!(path.is_absolute(), "the file must be an absolute path");
        let vector = |key: &str| -> Result<[f32; 3]> {
            serde_json::from_value(args.get(key).cloned().unwrap_or_default())
                .with_context(|| format!("the camera needs {key}"))
        };
        let camera = trace::Camera {
            eye: vector("eye")?,
            forward: vector("forward")?,
            right: vector("right")?,
            up: vector("up")?,
            fov: args.get("fov").and_then(Value::as_f64).unwrap_or(50.0) as f32,
        };
        let number = |key: &str, other: u32| {
            args.get(key).and_then(Value::as_u64).map_or(other, |v| v.min(u32::MAX as u64) as u32)
        };
        let picture = trace::render(
            &self.editor.scene,
            camera,
            number("width", 1280),
            number("height", 720),
            number("samples", 64),
        )?;
        std::fs::write(&path, picture.encode_png()).with_context(|| format!("cannot write {}", path.display()))?;
        self.editor.call("state", Value::Null)?;
        self.editor.notes = vec![serde_json::json!(format!("Rendered {}", path.display()))];
        Ok(self.editor.reply())
    }

    fn texture(&mut self, args: &Value) -> Result<Vec<u8>> {
        let index = args.get("index").and_then(Value::as_u64).context("which material?")? as usize;
        let path = path_of(args)?;
        let ext = path.extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase();
        let mime = match ext.as_str() {
            "png" => "image/png",
            "jpg" | "jpeg" => "image/jpeg",
            _ => bail!("textures must be PNG or JPEG files"),
        };
        let meta = std::fs::metadata(&path).with_context(|| format!("cannot read {}", path.display()))?;
        ensure!(meta.is_file() && meta.len() <= 64 << 20, "the texture file is missing or too large");
        let bytes = std::fs::read(&path).with_context(|| format!("cannot read {}", path.display()))?;
        self.editor.set_texture(index, bytes, mime)?;
        self.editor.call("state", Value::Null)
    }

    fn file(&mut self, args: &Value) -> Result<Vec<u8>> {
        let action = args.get("action").and_then(Value::as_str).context("file needs an action")?;
        match action {
            "new" => return self.editor.call("new", Value::Null),
            "open" => {
                let path = path_of(args)?;
                let scene = io::open_project(&path)?;
                self.editor.replace_scene(scene, Some(path.display().to_string()));
            }
            "save" => {
                let path = match args.get("path") {
                    Some(_) => path_of(args)?,
                    None => PathBuf::from(self.editor.path.clone().context("this project has no file yet")?),
                };
                let path =
                    if path.extension().is_some_and(|e| e == "sedit") { path } else { path.with_extension("sedit") };
                io::save_project(&self.editor, &path)?;
                self.editor.path = Some(path.display().to_string());
                self.editor.modified = false;
            }
            "import" => {
                let path = path_of(args)?;
                let (scene, notes) =
                    io::import_with(&path, &io::ImportOptions { up: up_of(args), scale: scale_of(args) })?;
                self.editor.merge_scene(scene)?;
                let mut reply = self.editor.call("state", Value::Null)?;
                let _ = &mut reply;
                self.editor.notes = notes.into_iter().map(Value::from).collect();
                return Ok(self.editor.reply());
            }
            "export" => {
                let path = path_of(args)?;
                let options = io::ExportOptions {
                    up: up_of(args),
                    scale: scale_of(args),
                    selected_only: args.get("selected_only").and_then(Value::as_bool).unwrap_or(false),
                };
                io::export_with(&self.editor, &path, &options)?;
            }
            other => bail!("unknown file action {other}"),
        }
        self.editor.call("state", Value::Null)
    }
}

impl Default for Session {
    fn default() -> Self {
        Self::new()
    }
}
