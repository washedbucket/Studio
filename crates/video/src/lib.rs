//! Cascade Studio's video app, its Rust side: MP4 probing and sample reads (decoded in the webview by WebCodecs),
//! MP4 muxing of encoded samples, the built-in H.264 encoder for webviews without a hardware encoder, and the
//! files served to <video> and <audio> by token. The audio app's DSP and WAV live in cascade-studio-audio.

use anyhow::{Context, Result, bail, ensure};
use rust_media_framework::{h264enc, mp4};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::fs::File;
use std::io::BufReader;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

/// A binary reply: little-endian header length, JSON header, then raw data.
pub fn pack(header: &Value, data: &[u8]) -> Vec<u8> {
    let head = serde_json::to_vec(header).unwrap_or_default();
    let mut out = Vec::with_capacity(4 + head.len() + data.len());
    out.extend_from_slice(&(head.len() as u32).to_le_bytes());
    out.extend_from_slice(&head);
    out.extend_from_slice(data);
    out
}

#[derive(Default)]
pub struct Media {
    movies: Mutex<HashMap<String, Arc<mp4::Movie>>>,
    muxers: Mutex<HashMap<u32, Muxer>>,
    encoders: Mutex<HashMap<u32, Encoder>>,
    /// Files the person opened, served to <video>/<audio> by token.
    pub served: Mutex<HashMap<String, PathBuf>>,
    next: Mutex<u32>,
}

struct Muxer {
    writer: mp4::Writer<File>,
    path: PathBuf,
    part: PathBuf,
}

struct Encoder {
    enc: h264enc::IntraEncoder,
    width: u32,
    height: u32,
    mb_w: u32,
    mb_h: u32,
}

impl Media {
    fn id(&self) -> u32 {
        let mut n = self.next.lock().unwrap();
        *n += 1;
        *n
    }

    fn movie(&self, path: &str) -> Result<Arc<mp4::Movie>> {
        if let Some(m) = self.movies.lock().unwrap().get(path) {
            return Ok(m.clone());
        }
        let file = File::open(files::checked(path)?).with_context(|| format!("cannot open {path}"))?;
        let movie = Arc::new(
            mp4::read(&mut BufReader::new(file)).with_context(|| format!("{path} is not a readable MP4/MOV file"))?,
        );
        let mut cache = self.movies.lock().unwrap();
        if cache.len() > 64 {
            cache.clear();
        }
        cache.insert(path.to_string(), movie.clone());
        Ok(movie)
    }

    /// Register a file for streaming playback; returns the URL path token.
    pub fn serve(&self, path: &str) -> Result<String> {
        let p = files::checked(path)?;
        ensure!(p.is_file(), "{path} is not a file");
        let token = format!("{:08x}", self.id().wrapping_mul(2_654_435_761));
        let name = p.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
        self.served.lock().unwrap().insert(token.clone(), p);
        Ok(format!("{token}/{}", name.replace(['/', '\\', '?', '#'], "_")))
    }

    pub fn probe(&self, path: &str) -> Result<Value> {
        let m = self.movie(path)?;
        let tracks: Vec<Value> = m
            .tracks
            .iter()
            .enumerate()
            .map(|(i, t)| {
                json!({
                    "index": i, "id": t.id,
                    "kind": match t.kind { mp4::TrackKind::Video => "video", mp4::TrackKind::Audio => "audio", mp4::TrackKind::Other => "other" },
                    "format": t.format, "codec": t.codec, "description": t.description,
                    "timescale": t.timescale, "duration": t.duration_seconds(), "rate": t.rate(),
                    "width": t.width, "height": t.height, "sample_rate": t.sample_rate, "channels": t.channels,
                    "language": t.language, "samples": t.samples.len(),
                    "keys": t.samples.iter().enumerate().filter(|(_, s)| s.key).map(|(i, _)| i).take(100_000).collect::<Vec<_>>(),
                })
            })
            .collect();
        Ok(json!({"path": path, "brand": m.brand, "duration": m.duration_seconds(), "tracks": tracks}))
    }

    /// Samples `from..from+count` of a track: timing table + concatenated bytes.
    pub fn samples(&self, path: &str, track: usize, from: usize, count: usize) -> Result<Vec<u8>> {
        let m = self.movie(path)?;
        let t = m.tracks.get(track).context("no such track")?;
        let end = (from + count.min(2000)).min(t.samples.len());
        let mut file = BufReader::new(File::open(path)?);
        let mut table = Vec::new();
        let mut data = Vec::new();
        for s in &t.samples[from.min(end)..end] {
            let bytes = mp4::sample_bytes(&mut file, s)?;
            table.push(json!([
                t.seconds(s.pts),
                t.seconds(s.dts),
                s.duration as f64 / t.timescale.max(1) as f64,
                s.key,
                bytes.len()
            ]));
            data.extend_from_slice(&bytes);
        }
        Ok(pack(&json!({"from": from, "samples": table}), &data))
    }

    /// Index of the key frame to start decoding at to show `seconds`.
    pub fn seek_index(&self, path: &str, track: usize, seconds: f64) -> Result<usize> {
        let m = self.movie(path)?;
        let t = m.tracks.get(track).context("no such track")?;
        Ok(t.key_before((seconds * t.timescale as f64).round() as i64))
    }

    pub fn mux_begin(&self, path: &str, tracks: Vec<MuxTrack>) -> Result<u32> {
        ensure!(!tracks.is_empty(), "nothing to write");
        let path = files::checked(path)?;
        let part = path.with_extension("mp4.part");
        let mut writer =
            mp4::Writer::new(File::create(&part).with_context(|| format!("cannot write {}", path.display()))?)?;
        for t in tracks {
            let setup = match t.kind.as_str() {
                "h264" => mp4::TrackSetup::H264 { width: t.width, height: t.height, avcc: t.description },
                "hevc" => mp4::TrackSetup::Hevc { width: t.width, height: t.height, hvcc: t.description },
                "aac" => {
                    mp4::TrackSetup::Aac { sample_rate: t.sample_rate, channels: t.channels, config: t.description }
                }
                "opus" => {
                    mp4::TrackSetup::Opus { sample_rate: t.sample_rate, channels: t.channels, head: t.description }
                }
                other => bail!("cannot write {other} tracks to MP4"),
            };
            writer.add_track(setup, t.timescale.max(1));
        }
        let id = self.id();
        self.muxers.lock().unwrap().insert(id, Muxer { writer, path, part });
        Ok(id)
    }

    pub fn mux_sample(
        &self,
        id: u32,
        track: usize,
        duration: u32,
        composition: i32,
        key: bool,
        data: &[u8],
    ) -> Result<()> {
        let mut map = self.muxers.lock().unwrap();
        let m = map.get_mut(&id).context("the export was closed")?;
        Ok(m.writer.write_sample(track, data, duration, composition, key)?)
    }

    pub fn mux_finish(&self, id: u32, cancel: bool) -> Result<String> {
        let m = self.muxers.lock().unwrap().remove(&id).context("the export was closed")?;
        if cancel {
            drop(m.writer);
            let _ = std::fs::remove_file(&m.part);
            return Ok(String::new());
        }
        m.writer.finish()?;
        std::fs::rename(&m.part, &m.path)?;
        Ok(m.path.display().to_string())
    }

    pub fn h264_begin(&self, width: u32, height: u32, qp: u32) -> Result<Value> {
        ensure!(width >= 16 && height >= 16 && width <= 8192 && height <= 8192, "unsupported frame size");
        ensure!(width.is_multiple_of(2) && height.is_multiple_of(2), "frame size must be even");
        let (mb_w, mb_h) = (width.div_ceil(16), height.div_ceil(16));
        let sps = h264enc::encode_sps_bt709(mb_w, mb_h, (mb_w * 16 - width) / 2, (mb_h * 16 - height) / 2);
        let pps = h264enc::encode_pps();
        let mut sps_nal = vec![0x67];
        sps_nal.extend(h264enc::escape_rbsp(&sps));
        let mut pps_nal = vec![0x68];
        pps_nal.extend(h264enc::escape_rbsp(&pps));
        let mut avcc = vec![1, sps_nal[1], sps_nal[2], sps_nal[3], 0xFF, 0xE1];
        avcc.extend((sps_nal.len() as u16).to_be_bytes());
        avcc.extend(&sps_nal);
        avcc.push(1);
        avcc.extend((pps_nal.len() as u16).to_be_bytes());
        avcc.extend(&pps_nal);
        let id = self.id();
        self.encoders
            .lock()
            .unwrap()
            .insert(id, Encoder { enc: h264enc::IntraEncoder::new(mb_w, mb_h, qp.min(51)), width, height, mb_w, mb_h });
        let codec = format!("avc1.{:02x}{:02x}{:02x}", sps_nal[1], sps_nal[2], sps_nal[3]);
        Ok(json!({"id": id, "description": avcc, "codec": codec}))
    }

    /// Encode one RGBA frame; returns a length-prefixed (MP4) sample.
    pub fn h264_frame(&self, id: u32, rgba: &[u8]) -> Result<Vec<u8>> {
        let mut map = self.encoders.lock().unwrap();
        let e = map.get_mut(&id).context("the encoder was closed")?;
        let (w, h) = (e.width as usize, e.height as usize);
        ensure!(rgba.len() == w * h * 4, "frame is not {}x{} RGBA", w, h);
        let (y, u, v) = rgba_to_i420_padded(rgba, w, h, e.mb_w as usize * 16, e.mb_h as usize * 16);
        let nal = e.enc.encode_idr(&y, &u, &v, e.mb_w * 16, e.mb_h * 16)?;
        let body = &nal[4..];
        let mut out = (body.len() as u32).to_be_bytes().to_vec();
        out.extend_from_slice(body);
        Ok(out)
    }

    pub fn h264_end(&self, id: u32) {
        self.encoders.lock().unwrap().remove(&id);
    }
}

#[derive(Deserialize)]
pub struct MuxTrack {
    pub kind: String,
    #[serde(default)]
    pub width: u32,
    #[serde(default)]
    pub height: u32,
    #[serde(default)]
    pub sample_rate: u32,
    #[serde(default)]
    pub channels: u32,
    #[serde(default)]
    pub description: Vec<u8>,
    pub timescale: u32,
}

/// RGBA -> I420 with BT.709 limited range, padded to MB alignment by edge
/// replication.
fn rgba_to_i420_padded(rgba: &[u8], w: usize, h: usize, pw: usize, ph: usize) -> (Vec<u8>, Vec<u8>, Vec<u8>) {
    let mut y = vec![0u8; pw * ph];
    let mut u = vec![0u8; pw * ph / 4];
    let mut v = vec![0u8; pw * ph / 4];
    let px = |x: usize, yy: usize| {
        let i = (yy.min(h - 1) * w + x.min(w - 1)) * 4;
        (rgba[i] as f32, rgba[i + 1] as f32, rgba[i + 2] as f32)
    };
    for yy in 0..ph {
        for x in 0..pw {
            let (r, g, b) = px(x, yy);
            y[yy * pw + x] = (16.0 + 0.1826 * r + 0.6142 * g + 0.0620 * b + 0.5) as u8;
        }
    }
    for cy in 0..ph / 2 {
        for cx in 0..pw / 2 {
            let mut acc = (0.0, 0.0, 0.0);
            for (dx, dy) in [(0, 0), (1, 0), (0, 1), (1, 1)] {
                let (r, g, b) = px(cx * 2 + dx, cy * 2 + dy);
                acc = (acc.0 + r, acc.1 + g, acc.2 + b);
            }
            let (r, g, b) = (acc.0 / 4.0, acc.1 / 4.0, acc.2 / 4.0);
            u[cy * pw / 2 + cx] = (128.0 - 0.1006 * r - 0.3386 * g + 0.4392 * b + 0.5).clamp(0.0, 255.0) as u8;
            v[cy * pw / 2 + cx] = (128.0 + 0.4392 * r - 0.3989 * g - 0.0403 * b + 0.5).clamp(0.0, 255.0) as u8;
        }
    }
    (y, u, v)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn h264_fallback_round_trips_through_mp4() {
        let media = Media::default();
        let cfg = media.h264_begin(36, 20, 20).unwrap();
        let id = cfg["id"].as_u64().unwrap() as u32;
        let description: Vec<u8> = serde_json::from_value(cfg["description"].clone()).unwrap();
        assert_eq!(description[0], 1);
        let rgba: Vec<u8> = (0..36 * 20).flat_map(|i| [(i % 36 * 7) as u8, 90, 200, 255]).collect();
        let dir = std::env::temp_dir().join(format!("cascade-studio-mux-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let out = dir.join("a.mp4");
        let mux = media
            .mux_begin(
                out.to_str().unwrap(),
                vec![MuxTrack {
                    kind: "h264".into(),
                    width: 36,
                    height: 20,
                    sample_rate: 0,
                    channels: 0,
                    description,
                    timescale: 30,
                }],
            )
            .unwrap();
        for _ in 0..3 {
            let s = media.h264_frame(id, &rgba).unwrap();
            media.mux_sample(mux, 0, 1, 0, true, &s).unwrap();
        }
        media.mux_finish(mux, false).unwrap();
        let probe = media.probe(out.to_str().unwrap()).unwrap();
        assert_eq!(probe["tracks"][0]["samples"], 3);
        assert_eq!(probe["tracks"][0]["width"], 36);
        let samples = media.samples(out.to_str().unwrap(), 0, 0, 10).unwrap();
        let head = u32::from_le_bytes(samples[..4].try_into().unwrap()) as usize;
        let header: Value = serde_json::from_slice(&samples[4..4 + head]).unwrap();
        assert_eq!(header["samples"].as_array().unwrap().len(), 3);
        // The built-in decoder reads the stored sample back.
        let mut dec = rust_media_framework::h264dec::IntraDecoder::new();
        let (ps, len) = mp4::avcc_parameter_sets(
            &serde_json::from_value::<Vec<u8>>(probe["tracks"][0]["description"].clone()).unwrap(),
        )
        .unwrap();
        dec.decode_annexb(&ps).unwrap();
        let pics = dec
            .decode_avcc_sample(&samples[4 + head..4 + head + header["samples"][0][4].as_u64().unwrap() as usize], len)
            .unwrap();
        assert_eq!((pics[0].width, pics[0].height), (36, 20));
        let _ = std::fs::remove_dir_all(dir);
    }
}
