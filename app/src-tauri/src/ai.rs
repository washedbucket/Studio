//! The Cascade engine's local AI inside the editors: vision-language models
//! (describe or ask about an image, a frame or a clip), image-to-3D
//! (`shapegen`) and the voice engine (speech to text, text to speech).
//! Models live in the same Cascade workspace the Cascade desktop app uses, so a
//! model downloaded there works here too.

use cascade_cli::engine::local::GenerateOptions;
use cascade_cli::engine::model::LoadedModel;
use cascade_cli::shapegen;
use cascade_cli::vision::{self, VisionModel};
use lwlaf::host::Channel;
use serde::Serialize;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

fn text(e: anyhow::Error) -> String {
    format!("{e:#}")
}

pub use crate::workspace::workspace;

/// Running jobs (generation or downloads) and their cancel flags.
static JOBS: Mutex<Vec<(String, Arc<AtomicBool>)>> = Mutex::new(Vec::new());

fn start(job: &str) -> Arc<AtomicBool> {
    let flag = Arc::new(AtomicBool::new(false));
    JOBS.lock().unwrap_or_else(|e| e.into_inner()).push((job.to_string(), flag.clone()));
    flag
}

fn finish(job: &str) {
    JOBS.lock().unwrap_or_else(|e| e.into_inner()).retain(|(j, _)| j != job);
}

fn running(prefix: &str) -> Vec<String> {
    JOBS.lock()
        .unwrap_or_else(|e| e.into_inner())
        .iter()
        .filter_map(|(j, _)| j.strip_prefix(prefix).map(str::to_string))
        .collect()
}

pub fn ai_cancel(job: String) -> bool {
    JOBS.lock()
        .unwrap_or_else(|e| e.into_inner())
        .iter()
        .filter(|(j, _)| *j == job)
        .map(|(_, f)| f.store(true, Ordering::Relaxed))
        .count()
        > 0
}

/// Progress and streamed text sent to the UI over a channel.
#[derive(Clone, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Event {
    Stage { name: String, progress: u8 },
    Text { text: String },
    Download { written: u64, total: Option<u64> },
}

/// --- what is installed ---------------------------------------------------------
#[derive(Serialize)]
pub struct VisionEntry {
    id: String,
    path: String,
    bytes: u64,
    projector: Option<String>,
}

#[derive(Serialize)]
pub struct Status {
    workspace: String,
    variants: &'static [shapegen::Variant],
    installed: Vec<shapegen::Installed>,
    downloading: Vec<String>,
    vision: Vec<VisionEntry>,
}

fn projector_file(model: &Path) -> Option<PathBuf> {
    let dir = model.parent()?;
    let stem = model.file_stem()?.to_str()?.to_ascii_lowercase();
    let mut found: Vec<PathBuf> = std::fs::read_dir(dir)
        .ok()?
        .filter_map(|e| e.ok().map(|e| e.path()))
        .filter(|p| {
            let n = p.file_name().and_then(|n| n.to_str()).unwrap_or("").to_ascii_lowercase();
            n.contains("mmproj") && n.ends_with(".gguf")
        })
        .collect();
    found.sort_by_key(|p| {
        let n = p.file_name().and_then(|n| n.to_str()).unwrap_or("").to_ascii_lowercase();
        std::cmp::Reverse(n.chars().zip(stem.chars()).take_while(|(a, b)| a == b).count())
    });
    found.into_iter().next()
}

pub fn ai_status() -> Result<Status, String> {
    let ws = workspace()?;
    let vision = cascade_cli::model::discover(&ws.join(".cascade").join("models"))
        .unwrap_or_default()
        .into_iter()
        .filter(|m| !m.id.to_ascii_lowercase().contains("mmproj"))
        .map(|m| VisionEntry {
            projector: projector_file(&m.path).map(|p| p.display().to_string()),
            id: m.id,
            path: m.path.display().to_string(),
            bytes: m.bytes,
        })
        .collect();
    Ok(Status {
        workspace: ws.display().to_string(),
        variants: shapegen::VARIANTS,
        installed: shapegen::installed(&ws),
        downloading: running("download:"),
        vision,
    })
}

/// --- staging pictures ------------------------------------------------------------
static STAGED: AtomicU64 = AtomicU64::new(0);

/// Removes the pictures and models staged for the AI, so none stay readable after Cascade Studio closes.
pub fn clear_scratch() {
    let _ = std::fs::remove_dir_all(std::env::temp_dir().join("cascade-studio-ai"));
}

fn scratch() -> Result<PathBuf, String> {
    let dir = std::env::temp_dir().join("cascade-studio-ai");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir)
}

/// Writes an image (PNG/JPEG bytes from the editor) to a scratch file the
/// models can read, and returns its path.
pub fn stage(bytes: &[u8], ext: &str) -> Result<String, String> {
    if bytes.is_empty() {
        return Err("there is no picture to send".into());
    }
    let ext: String = ext.chars().filter(|c| c.is_ascii_alphanumeric()).take(5).collect();
    let n = STAGED.fetch_add(1, Ordering::Relaxed);
    let path = scratch()?.join(format!("{}-{n}.{}", std::process::id(), if ext.is_empty() { "png" } else { &ext }));
    std::fs::write(&path, bytes).map_err(|e| e.to_string())?;
    Ok(path.display().to_string())
}

/// --- vision-language ----------------------------------------------------------------
struct Loaded {
    path: PathBuf,
    model: Arc<LoadedModel>,
    vision: Arc<VisionModel>,
}

/// The last model stays loaded so follow-up questions start at once.
static LOADED: Mutex<Option<Loaded>> = Mutex::new(None);

fn load(path: &Path, on: &Channel<Event>) -> Result<(Arc<LoadedModel>, Arc<VisionModel>), String> {
    let mut slot = LOADED.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(l) = slot.as_ref().filter(|l| l.path == path) {
        return Ok((l.model.clone(), l.vision.clone()));
    }
    *slot = None;
    let _ = on.send(Event::Stage { name: "Loading the model".into(), progress: 0 });
    let model = LoadedModel::open(path).map_err(text)?;
    let vision = vision::projector_for(path, model.config.embedding).map_err(text)?.ok_or_else(|| {
        format!("{} has no vision projector; put the matching mmproj .gguf file in the same folder", path.display())
    })?;
    let (model, vision) = (Arc::new(model), Arc::new(vision));
    *slot = Some(Loaded { path: path.to_path_buf(), model: model.clone(), vision: vision.clone() });
    Ok((model, vision))
}

#[derive(Serialize)]
pub struct Answer {
    text: String,
    tokens: usize,
    seconds: f64,
    images: usize,
    stopped: bool,
}

#[allow(clippy::too_many_arguments)]
/// Ask a vision-language model about pictures or video files. `media` are
/// file paths (images or videos; videos are sampled to `frames` frames).
pub fn ai_vision(
    job: String,
    model: String,
    prompt: String,
    media: Vec<String>,
    frames: Option<usize>,
    max_tokens: Option<usize>,
    system: Option<String>,
    on: Channel<Event>,
) -> Result<Answer, String> {
    if media.is_empty() {
        return Err("there is no picture to look at".into());
    }
    let flag = start(&job);
    let result = (|| {
        let (model, projector) = load(Path::new(&model), &on)?;
        let _ = on.send(Event::Stage { name: "Looking".into(), progress: 0 });
        let options = GenerateOptions {
            max_tokens: max_tokens.unwrap_or(512).clamp(16, 4096),
            context: 8192,
            system,
            ..GenerateOptions::default()
        };
        let paths: Vec<PathBuf> = media.iter().map(PathBuf::from).collect();
        let mut out = String::new();
        let (stats, report) = vision::generate(
            &model,
            &projector,
            &prompt,
            &paths,
            frames.unwrap_or(8).clamp(1, 32),
            &options,
            |piece| {
                // The engine cannot be interrupted mid-answer; a cancelled job stops sending.
                if !flag.load(Ordering::Relaxed) {
                    out.push_str(piece);
                    let _ = on.send(Event::Text { text: piece.to_string() });
                }
            },
        )
        .map_err(text)?;
        Ok(Answer {
            text: out.trim().to_string(),
            tokens: stats.generated_tokens,
            seconds: stats.prefill_seconds + stats.decode_seconds,
            images: report.images,
            stopped: flag.load(Ordering::Relaxed),
        })
    })();
    finish(&job);
    result
}

/// Frees the loaded models.
pub fn ai_unload() {
    *LOADED.lock().unwrap_or_else(|e| e.into_inner()) = None;
    *TEXT.lock().unwrap_or_else(|e| e.into_inner()) = None;
}

/// --- text to 3D ---------------------------------------------------------------------
/// A language model kept loaded for text-to-3D.
static TEXT: Mutex<Option<(PathBuf, Arc<LoadedModel>)>> = Mutex::new(None);

fn load_text(path: &Path, on: &Channel<Event>) -> Result<Arc<LoadedModel>, String> {
    if let Some(l) = LOADED.lock().unwrap_or_else(|e| e.into_inner()).as_ref().filter(|l| l.path == path) {
        return Ok(l.model.clone());
    }
    let mut slot = TEXT.lock().unwrap_or_else(|e| e.into_inner());
    if let Some((p, m)) = slot.as_ref().filter(|(p, _)| p == path) {
        let _ = p;
        return Ok(m.clone());
    }
    *slot = None;
    let _ = on.send(Event::Stage { name: "Loading the model".into(), progress: 0 });
    let model = Arc::new(LoadedModel::open(path).map_err(text)?);
    *slot = Some((path.to_path_buf(), model.clone()));
    Ok(model)
}

/// The recipe JSON in a model's answer: inside a mesh_build tool call, a
/// code fence, or the outermost braces.
fn recipe_json(answer: &str) -> Option<&str> {
    let answer = match answer.rfind("</think>") {
        Some(i) => &answer[i + 8..],
        None => answer,
    };
    let body = match answer.find("<tool") {
        Some(i) => {
            let rest = &answer[i..];
            let start = rest.find('>')? + 1;
            let end = rest.find("</tool>").unwrap_or(rest.len());
            &rest[start..end]
        }
        None => answer,
    };
    let start = body.find('{')?;
    let end = body.rfind('}')?;
    (end > start).then(|| &body[start..=end])
}

#[derive(Serialize)]
pub struct TextShape {
    path: String,
    recipe: String,
    title: String,
    parts: usize,
    triangles: usize,
    size: [f32; 3],
}

/// Asks the language model for a recipe and builds it, retrying with the
/// error when the recipe does not parse or build. Returns the recipe JSON,
/// its title, the GLB and the build summary.
pub fn design(
    llm: &LoadedModel,
    prompt: &str,
    previous: Option<&str>,
    stop: &AtomicBool,
    emit: &mut dyn FnMut(Event),
) -> Result<(String, String, Vec<u8>, cascade_cli::shapes::Summary), String> {
    let system = format!(
        "{}\nAnswer with exactly one mesh_build call and nothing else: no explanation, no markdown. Use real-world sizes in meters.",
        cascade_cli::shapes::INSTRUCTIONS
    );
    let mut request = match previous.filter(|p| !p.trim().is_empty()) {
        Some(p) => format!(
            "This is the current model:\n<tool name=\"mesh_build\">{p}</tool>\nChange it: {prompt}\nWrite the whole updated mesh_build call."
        ),
        None => format!("Build this as a 3D model: {prompt}"),
    };
    let mut last_error = String::new();
    for attempt in 0..3 {
        if stop.load(Ordering::Relaxed) {
            return Err("stopped".to_string());
        }
        emit(Event::Stage {
            name: if attempt == 0 { "Designing".into() } else { "Fixing the recipe".into() },
            progress: 0,
        });
        let options = GenerateOptions {
            max_tokens: 6144,
            context: 16384,
            system: Some(system.clone()),
            sampling: cascade_cli::engine::sampler::SamplingParams {
                temperature: 0.4,
                repeat_penalty: 1.0,
                ..Default::default()
            },
            ..GenerateOptions::default()
        };
        let mut answer = String::new();
        cascade_cli::engine::local::generate(llm, &request, &options, |piece| {
            if !stop.load(Ordering::Relaxed) {
                answer.push_str(piece);
                emit(Event::Text { text: piece.to_string() });
            }
        })
        .map_err(text)?;
        if stop.load(Ordering::Relaxed) {
            return Err("stopped".to_string());
        }
        let Some(json) = recipe_json(&answer) else {
            last_error = "the answer had no mesh_build recipe".into();
            request =
                format!("{request}\n\nYour last answer had no mesh_build call. Answer with only the mesh_build call.");
            continue;
        };
        match cascade_cli::shapes::parse(json)
            .map_err(anyhow::Error::msg)
            .and_then(|r| cascade_cli::shapes::build(&r).map(|(glb, sum)| (r, glb, sum)))
        {
            Ok((recipe, glb, summary)) => return Ok((json.to_string(), recipe.title, glb, summary)),
            Err(e) => {
                last_error = format!("{e:#}");
                request = format!(
                    "{request}\n\nYour recipe failed: {last_error}\nFix it and answer with the whole corrected mesh_build call only."
                );
                emit(Event::Text { text: format!("\n\n[{last_error}; trying again]\n\n") });
            }
        }
    }
    Err(format!(
        "the model could not write a working recipe ({last_error}); try a larger model or a simpler description"
    ))
}

/// Describe an object in words; a local language model writes a modeling
/// recipe and the engine builds it into a GLB. `previous` refines an
/// earlier recipe instead of starting over.
pub fn ai_text_shape(
    job: String,
    model: String,
    prompt: String,
    previous: Option<String>,
    on: Channel<Event>,
) -> Result<TextShape, String> {
    let prompt = prompt.trim().to_string();
    if prompt.is_empty() {
        return Err("describe what to build".into());
    }
    let flag = start(&job);
    let result = (|| {
        let llm = load_text(Path::new(&model), &on)?;
        let (recipe, title, glb, summary) = design(&llm, &prompt, previous.as_deref(), &flag, &mut |e| {
            let _ = on.send(e);
        })?;
        let n = STAGED.fetch_add(1, Ordering::Relaxed);
        let path = scratch()?.join(format!("{}-{n}.glb", std::process::id()));
        std::fs::write(&path, glb).map_err(|e| e.to_string())?;
        let size = [0, 1, 2].map(|k| summary.max[k] - summary.min[k]);
        Ok(TextShape {
            path: path.display().to_string(),
            recipe,
            title,
            parts: summary.parts,
            triangles: summary.triangles,
            size,
        })
    })();
    finish(&job);
    result
}

/// Plain text generation with a local language model (design generation,
/// rewriting text). Streams the answer and returns it whole.
pub fn ai_generate(
    job: String,
    model: String,
    prompt: String,
    system: Option<String>,
    max_tokens: Option<usize>,
    temperature: Option<f32>,
    on: Channel<Event>,
) -> Result<String, String> {
    let flag = start(&job);
    let result = (|| {
        let llm = load_text(Path::new(&model), &on)?;
        let _ = on.send(Event::Stage { name: "Writing".into(), progress: 0 });
        let options = GenerateOptions {
            max_tokens: max_tokens.unwrap_or(1024).clamp(16, 8192),
            context: 16384,
            system,
            sampling: cascade_cli::engine::sampler::SamplingParams {
                temperature: temperature.unwrap_or(0.6).clamp(0.0, 2.0),
                repeat_penalty: 1.0,
                ..Default::default()
            },
            ..GenerateOptions::default()
        };
        let mut out = String::new();
        cascade_cli::engine::local::generate(&llm, &prompt, &options, |piece| {
            if !flag.load(Ordering::Relaxed) {
                out.push_str(piece);
                let _ = on.send(Event::Text { text: piece.to_string() });
            }
        })
        .map_err(text)?;
        // Drop a reasoning block if the model wrote one.
        let out = match out.rfind("</think>") {
            Some(i) => out[i + 8..].to_string(),
            None => out,
        };
        Ok(out.trim().to_string())
    })();
    finish(&job);
    result
}

/// This module's commands, by the names the frontend calls.
pub(crate) fn lwlaf_commands(builder: lwlaf::Builder) -> lwlaf::Builder {
    use lwlaf::host;
    let builder = builder.command("ai_cancel", |args, _app| host::json(ai_cancel(host::arg::<String>(&args, "job")?)));
    let builder = builder.command("ai_status", |_args, _app| host::reply(ai_status()));
    let builder = builder.command("ai_vision", |args, app| {
        host::reply(ai_vision(
            host::arg::<String>(&args, "job")?,
            host::arg::<String>(&args, "model")?,
            host::arg::<String>(&args, "prompt")?,
            host::arg::<Vec<String>>(&args, "media")?,
            host::arg::<Option<usize>>(&args, "frames")?,
            host::arg::<Option<usize>>(&args, "max_tokens")?,
            host::arg::<Option<String>>(&args, "system")?,
            host::channel::<Event>(app, &args, "on")?,
        ))
    });
    let builder = builder.command("ai_unload", |_args, _app| {
        ai_unload();
        Ok(serde_json::Value::Null)
    });
    let builder = builder.command("ai_text_shape", |args, app| {
        host::reply(ai_text_shape(
            host::arg::<String>(&args, "job")?,
            host::arg::<String>(&args, "model")?,
            host::arg::<String>(&args, "prompt")?,
            host::arg::<Option<String>>(&args, "previous")?,
            host::channel::<Event>(app, &args, "on")?,
        ))
    });
    let builder = builder.command("ai_generate", |args, app| {
        host::reply(ai_generate(
            host::arg::<String>(&args, "job")?,
            host::arg::<String>(&args, "model")?,
            host::arg::<String>(&args, "prompt")?,
            host::arg::<Option<String>>(&args, "system")?,
            host::arg::<Option<usize>>(&args, "max_tokens")?,
            host::arg::<Option<f32>>(&args, "temperature")?,
            host::channel::<Event>(app, &args, "on")?,
        ))
    });
    let builder = builder.command("ai_shape", |args, app| {
        host::reply(ai_shape(
            host::arg::<String>(&args, "job")?,
            host::arg::<String>(&args, "image")?,
            host::arg::<String>(&args, "variant")?,
            host::arg::<Option<shapegen::Options>>(&args, "options")?,
            host::channel::<Event>(app, &args, "on")?,
        ))
    });
    let builder = builder.command("ai_photos_3d", |args, _app| {
        host::reply(ai_photos_3d(
            host::arg::<Vec<String>>(&args, "paths")?,
            host::arg::<Option<String>>(&args, "route")?,
            host::arg::<Option<u32>>(&args, "detail")?,
        ))
    });
    let builder = builder.command("ai_shape_download", |args, app| {
        host::reply(host::block_on(ai_shape_download(
            host::arg::<String>(&args, "id")?,
            host::channel::<Event>(app, &args, "on")?,
        )))
    });
    let builder = builder
        .command("ai_shape_remove", |args, _app| host::reply(ai_shape_remove(host::arg::<String>(&args, "id")?)));
    let builder = builder.command("ai_speak", |args, _app| {
        host::reply(host::block_on(ai_speak(
            host::arg::<String>(&args, "script")?,
            host::arg::<Option<String>>(&args, "voice")?,
            host::arg::<Option<i8>>(&args, "rate")?,
        )))
    });

    builder.command("ai_voices", |_args, _app| host::reply(host::block_on(ai_voices())))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_the_recipe_in_an_answer() {
        assert_eq!(
            recipe_json("<think>x {}</think>\n<tool name=\"mesh_build\">{\"title\":\"A\"}</tool>"),
            Some("{\"title\":\"A\"}")
        );
        assert_eq!(
            recipe_json("```json\n{\"title\": \"B\", \"parts\": []}\n```"),
            Some("{\"title\": \"B\", \"parts\": []}")
        );
        assert_eq!(recipe_json("no recipe"), None);
    }

    /// CASCADE_TEST_LLM=/path/model.gguf cargo test --release text_to_3d -- --ignored --nocapture
    #[test]
    #[ignore]
    fn text_to_3d_with_a_real_model() {
        let path = std::env::var("CASCADE_TEST_LLM").expect("set CASCADE_TEST_LLM");
        let llm = LoadedModel::open(Path::new(&path)).unwrap();
        let stop = AtomicBool::new(false);
        let t = std::time::Instant::now();
        let (recipe, title, glb, summary) =
            design(&llm, "a simple wooden table with four legs", None, &stop, &mut |e| {
                if let Event::Text { text } = e {
                    eprint!("{text}");
                }
            })
            .unwrap();
        eprintln!(
            "\n{title}: {} parts, {} triangles, {} bytes, {:.1}s\n{recipe}",
            summary.parts,
            summary.triangles,
            glb.len(),
            t.elapsed().as_secs_f32()
        );
        assert!(glb.starts_with(b"glTF"));
    }
}

/// --- image to 3D --------------------------------------------------------------------
struct Progress<'a> {
    on: &'a Channel<Event>,
    flag: &'a AtomicBool,
}

impl shapegen::Watch for Progress<'_> {
    fn stage(&self, name: &str, progress: u8) {
        let _ = self.on.send(Event::Stage { name: name.to_string(), progress });
    }
    fn cancelled(&self) -> bool {
        self.flag.load(Ordering::Relaxed)
    }
}

#[derive(Serialize)]
pub struct Shape {
    path: String,
    report: shapegen::Report,
}

/// Turns a picture into a textured 3D model (GLB) with a local image-to-3D model.
pub fn ai_shape(
    job: String,
    image: String,
    variant: String,
    options: Option<shapegen::Options>,
    on: Channel<Event>,
) -> Result<Shape, String> {
    let ws = workspace()?;
    let dir = shapegen::folder(&ws, &variant).map_err(text)?;
    if !shapegen::installed(&ws).iter().any(|i| i.id == variant && i.ready) {
        return Err(format!("{} is not downloaded yet", shapegen::variant(&variant).map_err(text)?.name));
    }
    let picture = std::fs::read(&image).map_err(|e| format!("{image}: {e}"))?;
    let flag = start(&job);
    let result = shapegen::generate(&dir, &picture, &options.unwrap_or_default(), &Progress { on: &on, flag: &flag })
        .map_err(text);
    finish(&job);
    let (glb, report) = result?;
    let n = STAGED.fetch_add(1, Ordering::Relaxed);
    let path = scratch()?.join(format!("{}-{n}.glb", std::process::id()));
    std::fs::write(&path, glb).map_err(|e| e.to_string())?;
    Ok(Shape { path: path.display().to_string(), report })
}

/// Photos taken around an object to a coloured 3D model (photogrammetry): COLMAP when installed, else Cascade's own
/// structure from motion. Returns the GLB path and the report.
pub fn ai_photos_3d(
    paths: Vec<String>,
    route: Option<String>,
    detail: Option<u32>,
) -> Result<cascade_cli::photogrammetry::Report, String> {
    let n = STAGED.fetch_add(1, Ordering::Relaxed);
    let out = scratch()?.join(format!("{}-{n}-photos.glb", std::process::id()));
    let inputs: Vec<PathBuf> = paths.into_iter().map(PathBuf::from).collect();
    let options = cascade_cli::photogrammetry::Options {
        out,
        detail: detail.unwrap_or(160).clamp(48, 320),
        focal: 1.2,
        route: route.unwrap_or_else(|| "auto".into()),
        quality: "medium".into(),
    };
    cascade_cli::photogrammetry::photos_to_model(&inputs, &options).map_err(text)
}

/// Downloads an image-to-3D model into the Cascade workspace.
pub async fn ai_shape_download(id: String, on: Channel<Event>) -> Result<(), String> {
    let ws = workspace()?;
    let dir = shapegen::folder(&ws, &id).map_err(text)?;
    let variant = shapegen::variant(&id).map_err(text)?;
    let job = format!("download:{id}");
    if running("download:").contains(&id) {
        return Err(format!("{} is already downloading", variant.name));
    }
    let flag = start(&job);
    let mut result = Ok(());
    for (remote, local) in shapegen::files(&id).unwrap_or_default() {
        let channel = on.clone();
        let watch = cascade_cli::model::Watch {
            progress: (local != "config.yaml").then(|| -> cascade_cli::model::Progress {
                Arc::new(move |written, total| {
                    let _ = channel.send(Event::Download { written, total });
                })
            }),
            cancel: Some(flag.clone()),
        };
        let outcome = async {
            let url = cascade_cli::model::hub::download_url(variant.repo, &remote)?;
            cascade_cli::model::fetch(&ws, &url, &dir.join(local), &watch).await
        }
        .await;
        if let Err(e) = outcome {
            result = Err(text(e));
            break;
        }
    }
    finish(&job);
    result
}

pub fn ai_shape_remove(id: String) -> Result<Status, String> {
    shapegen::remove(&workspace()?, &id).map_err(text)?;
    ai_status()
}

/// --- voice ---------------------------------------------------------------------------
/// Speech to text with the voice engine chosen in Cascade's voice settings.
pub async fn transcribe(wav: Vec<u8>) -> Result<String, String> {
    let ws = workspace()?;
    cascade_cli::voice::transcribe(&ws, wav, "audio/wav").await.map_err(text)
}

/// Text to speech; returns WAV, MP3 or Ogg bytes.
pub async fn ai_speak(
    script: String,
    voice: Option<String>,
    rate: Option<i8>,
) -> Result<lwlaf::host::Response, String> {
    let ws = workspace()?;
    let mut settings = cascade_cli::voice::check_speech(&ws).map_err(text)?;
    if voice.as_deref().is_some_and(|v| !v.is_empty()) {
        settings.voice = voice;
    }
    if let Some(rate) = rate {
        settings.rate = rate.clamp(-10, 10);
    }
    let audio = cascade_cli::voice::synthesize(&ws, &settings, &script).await.map_err(text)?;
    Ok(lwlaf::host::Response::new(audio.data))
}

#[derive(Serialize)]
pub struct VoiceInfo {
    voices: Vec<String>,
    settings: cascade_cli::voice::Settings,
}

pub async fn ai_voices() -> Result<VoiceInfo, String> {
    let ws = workspace()?;
    Ok(VoiceInfo {
        voices: cascade_cli::voice::system_voices().await.unwrap_or_default(),
        settings: cascade_cli::voice::settings(&ws),
    })
}
