//! The Cascade Studio shell: a thin layer of commands over the modeling session, the media framework, notes and
//! PDF files. The interface lives in `../ui`. With the `ai` feature (the default) the AI commands and the profile
//! overlay come from the harness; without it nothing of the harness is linked.

#[cfg(feature = "ai")]
mod ai;
mod board;
mod notes;
mod pdf;
mod profile_assets;
mod workspace;

use lwlaf::State;
use lwlaf::host::{Request, Response};
use lwlaf::webview::{Request as MediaRequest, Responder, Response as MediaResponse};
use serde_json::Value;
use std::io::{Read, Seek, SeekFrom};
use std::sync::Mutex;
use std::sync::OnceLock;

struct Model(Mutex<session::Session>);

fn text(e: anyhow::Error) -> String {
    format!("{e:#}")
}

fn raw(request: &Request) -> Result<&[u8], String> {
    Ok(request.body())
}

/// Header value, percent-decoded (the UI percent-encodes non-ASCII text).
fn header(request: &Request, name: &str) -> Result<String, String> {
    let v = request.header(name).ok_or_else(|| format!("missing {name}"))?;
    let bytes = v.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Ok(b) = u8::from_str_radix(&v[i + 1..i + 3], 16) {
                out.push(b);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8(out).map_err(|_| format!("{name} is not UTF-8"))
}

fn number<T: std::str::FromStr>(request: &Request, name: &str) -> Result<T, String> {
    header(request, name)?.parse().map_err(|_| format!("{name} is not a number"))
}

/// --- 3D ---------------------------------------------------------------------
fn model(state: State<'_, Model>, name: String, args: Value) -> Result<Response, String> {
    let mut s = state.0.lock().map_err(|_| "the 3D session crashed; restart the editor".to_string())?;
    s.call(&name, args).map(Response::new).map_err(text)
}

/// --- AI ----------------------------------------------------------------------
/// What the editor was started with: `--app <id>` (photo, video, docs, ...) and files to open, as Cascade's
/// sidebar and the system's "Open with" pass them.
#[derive(serde::Serialize)]
struct Launch {
    app: Option<String>,
    files: Vec<String>,
}

fn launch_args() -> Launch {
    let mut launch = Launch { app: None, files: Vec::new() };
    let mut args = std::env::args().skip(1);
    while let Some(arg) = args.next() {
        if arg == "--app" {
            launch.app = args.next();
        } else if let Some(app) = arg.strip_prefix("--app=") {
            launch.app = Some(app.to_string());
        } else if !arg.starts_with('-') {
            launch.files.push(arg);
        }
    }
    launch
}

/// Content encryption: whether it is unlocked, the current content key generation, the protected folders.
fn encryption_status() -> extras::vault::at_rest::AtRestStatus {
    extras::vault::at_rest::status()
}

/// Stores picture bytes from the editor in a scratch file for the models.
#[cfg(feature = "ai")]
fn ai_stage(request: Request) -> Result<String, String> {
    ai::stage(raw(&request)?, &header(&request, "ext").unwrap_or_default())
}

#[cfg(feature = "ai")]
async fn ai_transcribe(request: Request) -> Result<String, String> {
    let wav = raw(&request)?.to_vec();
    ai::transcribe(wav).await
}

/// --- files ------------------------------------------------------------------
fn fs_places() -> Vec<files::Place> {
    files::places()
}

fn fs_home() -> String {
    files::home_dir()
}

fn fs_list(path: String) -> Result<files::Listing, String> {
    files::list(&path).map_err(text)
}

fn fs_read(path: String) -> Result<Response, String> {
    files::read(&path).map(Response::new).map_err(text)
}

fn fs_write(request: Request) -> Result<(), String> {
    files::write(&header(&request, "path")?, raw(&request)?).map_err(text)
}

fn fs_mkdir(path: String) -> Result<(), String> {
    files::mkdir(&path).map_err(text)
}

fn fs_rename(from: String, to: String) -> Result<(), String> {
    files::rename(&from, &to).map_err(text)
}

/// --- media ------------------------------------------------------------------
fn media_serve(state: State<'_, video::Media>, path: String) -> Result<String, String> {
    state.serve(&path).map_err(text)
}

fn media_probe(state: State<'_, video::Media>, path: String) -> Result<Value, String> {
    state.probe(&path).map_err(text)
}

fn media_samples(
    state: State<'_, video::Media>,
    path: String,
    track: usize,
    from: usize,
    count: usize,
) -> Result<Response, String> {
    state.samples(&path, track, from, count).map(Response::new).map_err(text)
}

fn media_seek(state: State<'_, video::Media>, path: String, track: usize, seconds: f64) -> Result<usize, String> {
    state.seek_index(&path, track, seconds).map_err(text)
}

fn mux_begin(state: State<'_, video::Media>, path: String, tracks: Vec<video::MuxTrack>) -> Result<u32, String> {
    state.mux_begin(&path, tracks).map_err(text)
}

fn mux_sample(state: State<'_, video::Media>, request: Request) -> Result<(), String> {
    let key = header(&request, "key")? == "1";
    state
        .mux_sample(
            number(&request, "id")?,
            number(&request, "track")?,
            number(&request, "duration")?,
            number(&request, "composition")?,
            key,
            raw(&request)?,
        )
        .map_err(text)
}

fn mux_finish(state: State<'_, video::Media>, id: u32, cancel: bool) -> Result<String, String> {
    state.mux_finish(id, cancel).map_err(text)
}

fn h264_begin(state: State<'_, video::Media>, width: u32, height: u32, qp: u32) -> Result<Value, String> {
    state.h264_begin(width, height, qp).map_err(text)
}

fn h264_frame(state: State<'_, video::Media>, request: Request) -> Result<Response, String> {
    state.h264_frame(number(&request, "id")?, raw(&request)?).map(Response::new).map_err(text)
}

fn h264_end(state: State<'_, video::Media>, id: u32) {
    state.h264_end(id)
}

fn audio_dsp(state: State<'_, audio::Audio>, request: Request) -> Result<Response, String> {
    let op: Value = serde_json::from_str(&header(&request, "op")?).map_err(|e| e.to_string())?;
    let audio = audio::floats(raw(&request)?).map_err(text)?;
    state.dsp(&op, number(&request, "channels")?, number(&request, "rate")?, audio).map(Response::new).map_err(text)
}

fn wav_encode(request: Request) -> Result<Response, String> {
    let audio = audio::floats(raw(&request)?).map_err(text)?;
    audio::wav_encode(&audio, number(&request, "rate")?, number(&request, "channels")?, &header(&request, "format")?)
        .map(Response::new)
        .map_err(text)
}

fn wav_decode(path: String) -> Result<Response, String> {
    files::read(&path).and_then(|data| audio::wav_decode(&data)).map(Response::new).map_err(text)
}

/// --- media:// streaming for <video> and <audio> -----------------------------
const CHUNK: u64 = 4 << 20;

fn mime(path: &std::path::Path) -> &'static str {
    match path.extension().and_then(|e| e.to_str()).unwrap_or_default().to_ascii_lowercase().as_str() {
        "webm" => "video/webm",
        "mov" => "video/quicktime",
        "mkv" => "video/x-matroska",
        "m4v" => "video/mp4",
        "mp3" => "audio/mpeg",
        "wav" => "audio/wav",
        "m4a" => "audio/mp4",
        "aac" => "audio/aac",
        "ogg" | "oga" => "audio/ogg",
        "opus" => "audio/ogg",
        "flac" => "audio/flac",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "gif" => "image/gif",
        "pdf" => "application/pdf",
        _ => "video/mp4",
    }
}

fn plain(status: u16, body: &str) -> MediaResponse {
    MediaResponse {
        status,
        headers: vec![("content-type".into(), "text/plain; charset=utf-8".into())],
        body: body.as_bytes().to_vec(),
    }
}

fn serve(media: &video::Media, request: &MediaRequest) -> anyhow::Result<MediaResponse> {
    let path = request.uri.split_once("://").map_or(request.uri.as_str(), |(_, rest)| rest);
    let token =
        path.split_once('/').map_or("", |(_, path)| path).split(['/', '?']).next().unwrap_or_default().to_string();
    let path = media.served.lock().unwrap().get(&token).cloned().ok_or_else(|| anyhow::anyhow!("not found"))?;
    let size = std::fs::metadata(&path)?.len();
    let range = request
        .headers
        .iter()
        .find(|(name, _)| name.eq_ignore_ascii_case("range"))
        .and_then(|(_, v)| v.strip_prefix("bytes="))
        .and_then(|v| {
            let (a, b) = v.split_once('-')?;
            let start: u64 = a.parse().ok()?;
            let end: u64 =
                if b.is_empty() { size.saturating_sub(1) } else { b.parse::<u64>().ok()?.min(size.saturating_sub(1)) };
            (start <= end && start < size).then_some((start, end.min(start + CHUNK - 1)))
        });
    let (start, end) = range.unwrap_or((0, (CHUNK - 1).min(size.saturating_sub(1))));
    let mut file = std::fs::File::open(&path)?;
    file.seek(SeekFrom::Start(start))?;
    let mut body = vec![0u8; if size == 0 { 0 } else { (end - start + 1) as usize }];
    file.read_exact(&mut body)?;
    let headers = [
        ("content-type", mime(&path).to_string()),
        ("accept-ranges", "bytes".to_string()),
        ("content-range", format!("bytes {start}-{end}/{size}")),
        ("content-length", body.len().to_string()),
        ("access-control-allow-origin", "*".to_string()),
    ];
    Ok(MediaResponse {
        status: 206,
        headers: headers.into_iter().map(|(name, value)| (name.to_string(), value)).collect(),
        body,
    })
}

/// Runs one app alone, without the app switcher; `id` is an app id of `ui/js/app.js`.
pub fn run_app(id: &'static str, title: &'static str) {
    let _ = profile_assets::ONLY.set(id);
    start(Some(title));
}

pub fn run() {
    start(None);
}

/// The interface folder: `CASCADE_STUDIO_UI`, else `ui/` beside the program, else the source tree's in a debug build.
/// `None` leaves LwLaF to find the pack appended to the executable.
fn interface() -> Option<std::path::PathBuf> {
    let beside = std::env::current_exe().ok().map(|e| e.with_file_name("ui"));
    let tree = cfg!(debug_assertions).then(|| std::path::PathBuf::from(concat!(env!("CARGO_MANIFEST_DIR"), "/../ui")));
    std::env::var_os("CASCADE_STUDIO_UI")
        .map(std::path::PathBuf::from)
        .into_iter()
        .chain(beside)
        .chain(tree)
        .find(|ui| ui.join("lwlaf.json").is_file())
}

static APP: OnceLock<lwlaf::App> = OnceLock::new();

pub fn mount(builder: lwlaf::Builder) -> lwlaf::Builder {
    let builder = builder
        .manage(Model(Mutex::new(session::Session::new())))
        .manage(video::Media::default())
        .manage(audio::Audio::default())
        .overlay(|path, bundled| profile_assets::get("studio", path, bundled))
        .protocol_async("studio-media", |request, responder: Responder| {
            std::thread::spawn(move || {
                let Some(app) = APP.get() else { return responder.respond(plain(404, "not ready")) };
                let media = app.state::<video::Media>();
                responder.respond(serve(&media, &request).unwrap_or_else(|e| plain(404, &format!("{e:#}"))));
            });
        })
        .plugin(lwlaf::Plugin::new("studio").setup(move |app| {
            let _ = APP.set(app.clone());
            // Unlock content encryption and start a fresh content key for this run.
            std::thread::spawn(|| {
                if let Ok(ws) = workspace::workspace() {
                    if extras::vault::at_rest::init(&ws).is_ok() {
                        files::projects();
                        extras::vault::at_rest::protect(&ws.join("notes"));
                        let _ = extras::vault::at_rest::rotate();
                    }
                }
            });
        }));
    let builder = lwlaf_commands(board::lwlaf_commands(notes::lwlaf_commands(pdf::lwlaf_commands(builder))));
    #[cfg(feature = "ai")]
    let builder = ai::lwlaf_commands(builder);
    builder
}

pub fn shutdown() {
    // And another one on the way out, so the key that was in memory opens nothing afterwards.
    #[cfg(feature = "ai")]
    ai::clear_scratch();
    if extras::vault::at_rest::unlocked() {
        let _ = extras::vault::at_rest::rotate();
    }
}

fn start(title: Option<&'static str>) {
    #[cfg(feature = "ai")]
    cascade_cli::hosts::install();
    let mut builder = mount(lwlaf::Builder::new());
    if let Some(title) = title {
        builder = builder.setup(move |app| app.set_title(title));
    }
    let ran = builder.run_with(lwlaf::Options { source: interface(), ..Default::default() });
    shutdown();
    match ran {
        Ok(code) => std::process::exit(code),
        Err(e) => {
            eprintln!("Cascade Studio failed to start: {e}");
            std::process::exit(1);
        }
    }
}

/// This module's commands, by the names the frontend calls.
///
/// `mount` adds Studio's state, protocol and commands to a LwLaF builder, so the Cascade desktop app can show Studio inside its window; `shutdown` clears scratch files and rotates the vault. The media protocol is named `studio-media` so it does not collide with the desktop app's `media`.
pub(crate) fn lwlaf_commands(builder: lwlaf::Builder) -> lwlaf::Builder {
    use lwlaf::host;
    let builder = builder.command("model", |args, app| {
        host::reply(model(
            app.state::<Model>(),
            host::arg::<String>(&args, "name")?,
            host::arg::<Value>(&args, "args")?,
        ))
    });
    let builder = builder.command("launch_args", |_args, _app| host::json(launch_args()));
    let builder = builder.command("encryption_status", |_args, _app| host::json(encryption_status()));
    #[cfg(feature = "ai")]
    let builder = builder.command("ai_stage", |args, _app| host::reply(ai_stage(host::request(&args)?)));
    #[cfg(feature = "ai")]
    let builder = builder
        .command("ai_transcribe", |args, _app| host::reply(host::block_on(ai_transcribe(host::request(&args)?))));
    let builder = builder.command("fs_places", |_args, _app| host::json(fs_places()));
    let builder = builder.command("fs_home", |_args, _app| host::json(fs_home()));
    let builder = builder.command("fs_list", |args, _app| host::reply(fs_list(host::arg::<String>(&args, "path")?)));
    let builder = builder.command("fs_read", |args, _app| host::reply(fs_read(host::arg::<String>(&args, "path")?)));
    let builder = builder.command("fs_write", |args, _app| host::reply(fs_write(host::request(&args)?)));
    let builder = builder.command("fs_mkdir", |args, _app| host::reply(fs_mkdir(host::arg::<String>(&args, "path")?)));
    let builder = builder.command("fs_rename", |args, _app| {
        host::reply(fs_rename(host::arg::<String>(&args, "from")?, host::arg::<String>(&args, "to")?))
    });
    let builder = builder.command("media_serve", |args, app| {
        host::reply(media_serve(app.state::<video::Media>(), host::arg::<String>(&args, "path")?))
    });
    let builder = builder.command("media_probe", |args, app| {
        host::reply(media_probe(app.state::<video::Media>(), host::arg::<String>(&args, "path")?))
    });
    let builder = builder.command("media_samples", |args, app| {
        host::reply(media_samples(
            app.state::<video::Media>(),
            host::arg::<String>(&args, "path")?,
            host::arg::<usize>(&args, "track")?,
            host::arg::<usize>(&args, "from")?,
            host::arg::<usize>(&args, "count")?,
        ))
    });
    let builder = builder.command("media_seek", |args, app| {
        host::reply(media_seek(
            app.state::<video::Media>(),
            host::arg::<String>(&args, "path")?,
            host::arg::<usize>(&args, "track")?,
            host::arg::<f64>(&args, "seconds")?,
        ))
    });
    let builder = builder.command("mux_begin", |args, app| {
        host::reply(mux_begin(
            app.state::<video::Media>(),
            host::arg::<String>(&args, "path")?,
            host::arg::<Vec<video::MuxTrack>>(&args, "tracks")?,
        ))
    });
    let builder = builder
        .command("mux_sample", |args, app| host::reply(mux_sample(app.state::<video::Media>(), host::request(&args)?)));
    let builder = builder.command("mux_finish", |args, app| {
        host::reply(mux_finish(
            app.state::<video::Media>(),
            host::arg::<u32>(&args, "id")?,
            host::arg::<bool>(&args, "cancel")?,
        ))
    });
    let builder = builder.command("h264_begin", |args, app| {
        host::reply(h264_begin(
            app.state::<video::Media>(),
            host::arg::<u32>(&args, "width")?,
            host::arg::<u32>(&args, "height")?,
            host::arg::<u32>(&args, "qp")?,
        ))
    });
    let builder = builder
        .command("h264_frame", |args, app| host::reply(h264_frame(app.state::<video::Media>(), host::request(&args)?)));
    let builder = builder.command("h264_end", |args, app| {
        h264_end(app.state::<video::Media>(), host::arg::<u32>(&args, "id")?);
        Ok(serde_json::Value::Null)
    });
    let builder = builder
        .command("audio_dsp", |args, app| host::reply(audio_dsp(app.state::<audio::Audio>(), host::request(&args)?)));
    let builder = builder.command("wav_encode", |args, _app| host::reply(wav_encode(host::request(&args)?)));

    builder.command("wav_decode", |args, _app| host::reply(wav_decode(host::arg::<String>(&args, "path")?)))
}
