//! Cascade Studio's audio app, its Rust side: the DSP chain (loudness, normalization, gain, EQ, fades, noise
//! profiles and denoising, waveform buckets) and WAV encoding and decoding, answered in the binary framing the
//! webview reads (little-endian header length, JSON header, raw f32 samples).

use anyhow::{Context, Result, bail, ensure};
use rust_media_framework::{dsp, wav};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::sync::Mutex;

/// A binary reply: little-endian header length, JSON header, then raw data.
pub fn pack(header: &Value, data: &[u8]) -> Vec<u8> {
    let head = serde_json::to_vec(header).unwrap_or_default();
    let mut out = Vec::with_capacity(4 + head.len() + data.len());
    out.extend_from_slice(&(head.len() as u32).to_le_bytes());
    out.extend_from_slice(&head);
    out.extend_from_slice(data);
    out
}

pub fn floats(data: &[u8]) -> Result<Vec<f32>> {
    ensure!(data.len().is_multiple_of(4), "audio data must be 32-bit floats");
    Ok(data.as_chunks::<4>().0.iter().map(|c| f32::from_le_bytes([c[0], c[1], c[2], c[3]])).collect())
}

fn float_bytes(v: &[f32]) -> Vec<u8> {
    v.iter().flat_map(|x| x.to_le_bytes()).collect()
}

/// The audio app's state: noise profiles taken from a selection, kept for a later denoise.
#[derive(Default)]
pub struct Audio {
    noise: Mutex<HashMap<u32, Vec<Vec<f64>>>>,
    next: Mutex<u32>,
}

impl Audio {
    fn id(&self) -> u32 {
        let mut n = self.next.lock().unwrap();
        *n += 1;
        *n
    }

    /// Run one DSP operation on interleaved float audio.
    pub fn dsp(&self, op: &Value, channels: usize, rate: f64, mut audio: Vec<f32>) -> Result<Vec<u8>> {
        ensure!((1..=32).contains(&channels) && rate >= 1000.0, "bad audio format");
        let name = op.get("op").and_then(Value::as_str).context("dsp needs an op")?;
        let num = |k: &str, d: f64| op.get(k).and_then(Value::as_f64).unwrap_or(d);
        let mut info = json!({});
        match name {
            "loudness" => {
                let l = dsp::loudness(&audio, channels, rate);
                return Ok(pack(&loud(&l), &[]));
            }
            "normalize" => {
                let l = dsp::normalize_loudness(&mut audio, channels, rate, num("target", -14.0), num("peak", -1.0));
                info = loud(&l);
            }
            "peak_normalize" => {
                let peak = audio.iter().fold(0f32, |m, x| m.max(x.abs()));
                if peak > 0.0 {
                    let g = (10f64.powf(num("peak", -1.0) / 20.0) / peak as f64) as f32;
                    audio.iter_mut().for_each(|x| *x *= g);
                }
            }
            "gain" => {
                let g = 10f64.powf(num("db", 0.0) / 20.0) as f32;
                audio.iter_mut().for_each(|x| *x *= g);
            }
            "compress" => {
                let s = dsp::CompressorSettings {
                    threshold_db: num("threshold", -18.0),
                    ratio: num("ratio", 3.0),
                    knee_db: num("knee", 6.0),
                    attack_ms: num("attack", 10.0),
                    release_ms: num("release", 120.0),
                    makeup_db: num("makeup", 0.0),
                    rms: op.get("rms").and_then(Value::as_bool).unwrap_or(true),
                };
                info = json!({"reduction": dsp::compress(&mut audio, channels, rate, &s)});
            }
            "limit" => {
                info = json!({"reduction": dsp::limit(&mut audio, channels, rate, num("ceiling", -1.0), num("release", 80.0))})
            }
            "gate" => dsp::gate(
                &mut audio,
                channels,
                rate,
                num("threshold", -45.0),
                num("range", -80.0),
                num("attack", 1.0),
                num("hold", 40.0),
                num("release", 120.0),
            ),
            "echo" => {
                dsp::echo(&mut audio, channels, rate, num("delay", 350.0), num("feedback", 0.35), num("mix", 0.3))
            }
            "reverb" => dsp::reverb(
                &mut audio,
                channels,
                rate,
                num("room", 0.6),
                num("damping", 0.4),
                num("wet", 0.3),
                num("width", 1.0),
            ),
            "eq" => {
                let bands: Vec<dsp::Band> = op
                    .get("bands")
                    .and_then(Value::as_array)
                    .context("eq needs bands")?
                    .iter()
                    .map(|b| {
                        let kind = match b.get("kind").and_then(Value::as_str).unwrap_or("peak") {
                            "lowpass" => dsp::FilterKind::LowPass,
                            "highpass" => dsp::FilterKind::HighPass,
                            "bandpass" => dsp::FilterKind::BandPass,
                            "notch" => dsp::FilterKind::Notch,
                            "lowshelf" => dsp::FilterKind::LowShelf,
                            "highshelf" => dsp::FilterKind::HighShelf,
                            _ => dsp::FilterKind::Peak,
                        };
                        let f = |k: &str, d: f64| b.get(k).and_then(Value::as_f64).unwrap_or(d);
                        dsp::Band {
                            kind,
                            frequency: f("freq", 1000.0).clamp(10.0, rate * 0.49),
                            q: f("q", 0.707).max(0.05),
                            gain_db: f("gain", 0.0),
                        }
                    })
                    .collect();
                dsp::Equalizer::new(&bands, rate, channels).process(&mut audio);
            }
            "noise_profile" => {
                let id = self.id();
                self.noise.lock().unwrap().insert(id, dsp::noise_profile(&audio, channels));
                return Ok(pack(&json!({"profile": id}), &[]));
            }
            "denoise" => {
                let id = num("profile", 0.0) as u32;
                let map = self.noise.lock().unwrap();
                let profile = map.get(&id).context("capture a noise print first")?;
                dsp::reduce_noise(&mut audio, channels, profile, num("reduction", 12.0), num("sensitivity", 1.5));
            }
            "stretch" => audio = dsp::time_stretch(&audio, channels, rate, num("factor", 1.0).clamp(0.25, 4.0)),
            "resample" => {
                let to = num("to", rate) as u32;
                ensure!((8000..=384_000).contains(&to), "unsupported sample rate");
                audio = dsp::resample(&audio, channels, rate as u32, to);
                info = json!({"rate": to});
            }
            "reverse" => {
                let frames = audio.len() / channels;
                for f in 0..frames / 2 {
                    for c in 0..channels {
                        audio.swap(f * channels + c, (frames - 1 - f) * channels + c);
                    }
                }
            }
            "fade" => {
                let frames = (num("seconds", 1.0) * rate) as usize;
                let kind = match op.get("curve").and_then(Value::as_str).unwrap_or("smooth") {
                    "linear" => dsp::Curve::Linear,
                    "power" => dsp::Curve::EqualPower,
                    "exp" => dsp::Curve::Exponential,
                    _ => dsp::Curve::Smooth,
                };
                let frames = frames.min(audio.len() / channels);
                dsp::fade(&mut audio, channels, frames, op.get("out").and_then(Value::as_bool).unwrap_or(false), kind);
            }
            "invert" => audio.iter_mut().for_each(|x| *x = -*x),
            "dc" => {
                for c in 0..channels {
                    let n = (audio.len() / channels).max(1);
                    let mean = (0..n).map(|f| audio[f * channels + c] as f64).sum::<f64>() / n as f64;
                    (0..n).for_each(|f| audio[f * channels + c] -= mean as f32);
                }
            }
            "peaks" => {
                let buckets = num("buckets", 1000.0).clamp(1.0, 200_000.0) as usize;
                let p = dsp::peaks(&audio, channels, buckets);
                let flat: Vec<f32> = p.iter().flat_map(|ch| ch.iter().flat_map(|(a, b)| [*a, *b])).collect();
                return Ok(pack(&json!({"channels": p.len(), "buckets": buckets}), &float_bytes(&flat)));
            }
            other => bail!("unknown audio operation {other}"),
        }
        Ok(pack(&info, &float_bytes(&audio)))
    }
}

fn loud(l: &dsp::Loudness) -> Value {
    let f = |v: f64| if v.is_finite() { json!(v) } else { Value::Null };
    json!({"integrated": f(l.integrated), "short_term_max": f(l.short_term_max), "momentary_max": f(l.momentary_max), "range": f(l.range), "true_peak": f(l.true_peak), "sample_peak": f(l.sample_peak)})
}

pub fn wav_encode(audio: &[f32], rate: u32, channels: u32, format: &str) -> Result<Vec<u8>> {
    ensure!(channels >= 1 && rate >= 1000, "bad audio format");
    let f = match format {
        "u8" => wav::Sample::U8,
        "s16" => wav::Sample::I16,
        "s24" => wav::Sample::I24,
        "s32" => wav::Sample::I32,
        "f64" => wav::Sample::F64,
        _ => wav::Sample::F32,
    };
    Ok(wav::write(audio, rate, channels, f))
}

/// Decodes WAV bytes to the binary framing with f32 samples.
pub fn wav_decode(data: &[u8]) -> Result<Vec<u8>> {
    let w = wav::read(data)?;
    Ok(pack(
        &json!({"rate": w.sample_rate, "channels": w.channels, "format": format!("{:?}", w.format)}),
        &float_bytes(&w.samples),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dsp_ops_keep_length_and_report() {
        let media = Audio::default();
        let audio: Vec<f32> = (0..48_000).map(|i| (i as f32 * 0.05).sin() * 0.25).collect();
        let r = media.dsp(&json!({"op": "loudness"}), 1, 48_000.0, audio.clone()).unwrap();
        let head = u32::from_le_bytes(r[..4].try_into().unwrap()) as usize;
        let v: Value = serde_json::from_slice(&r[4..4 + head]).unwrap();
        assert!(v["integrated"].as_f64().unwrap() < -10.0);
        for op in [
            json!({"op": "gain", "db": -6}),
            json!({"op": "reverse"}),
            json!({"op": "eq", "bands": [{"kind": "peak", "freq": 1000, "gain": 6}]}),
            json!({"op": "fade", "seconds": 0.5}),
        ] {
            let r = media.dsp(&op, 1, 48_000.0, audio.clone()).unwrap();
            let head = u32::from_le_bytes(r[..4].try_into().unwrap()) as usize;
            assert_eq!((r.len() - 4 - head) / 4, audio.len(), "{op}");
        }
        assert!(media.dsp(&json!({"op": "denoise", "profile": 99}), 1, 48_000.0, audio).is_err());
    }
}
