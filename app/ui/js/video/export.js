// Export: renders the sequence frame by frame (frame-accurate seeking),
// encodes H.264 with WebCodecs (hardware where available) or the built-in
// encoder, mixes audio offline (same graph as playback), encodes AAC with
// WebCodecs and muxes MP4 in the Rust shell. In a plain browser it falls
// back to a real-time WebM recording.

import { media, audio as audioBridge, fs, native } from "../bridge.js";
import { prepare, composite, scheduleAudio, loadAudio } from "./engine.js";
import { Compositor } from "./gl.js";

function timescaleFor(fps) {
  const ntsc = { 23.976: [24000, 1001], 29.97: [30000, 1001], 59.94: [60000, 1001] };
  const k = Object.keys(ntsc).find((f) => Math.abs(f - fps) < 0.01);
  return k ? ntsc[k] : [Math.round(fps * 1000), 1000];
}

// Mix the sequence's audio in [a, b) offline.
export async function renderAudio(seq, a, b, rate = 48000) {
  for (const m of seq.media) if (m.hasAudio !== false && (m.kind === "video" || m.kind === "audio")) await loadAudio(m);
  const len = Math.max(1, Math.ceil((b - a) * rate));
  const ctx = new OfflineAudioContext(2, len, rate);
  scheduleAudio(seq, ctx, a, 0, b, { offline: true });
  return ctx.startRendering();
}

function interleave(buf) {
  const n = buf.length, ch = buf.numberOfChannels;
  const out = new Float32Array(n * ch);
  const chans = [...Array(ch).keys()].map((c) => buf.getChannelData(c));
  for (let i = 0; i < n; i++) for (let c = 0; c < ch; c++) out[i * ch + c] = chans[c][i];
  return out;
}

export async function exportWav(seq, path, a, b, onProgress) {
  onProgress && onProgress(0.1, "Mixing audio…");
  const buf = await renderAudio(seq, a, b);
  const bytes = await audioBridge.wavEncode(interleave(buf), buf.sampleRate, buf.numberOfChannels, "s24");
  await fs.write(path, bytes);
  onProgress && onProgress(1);
}

async function pickVideoCodec(w, h, fps, bitrate) {
  if (!window.VideoEncoder) return null;
  const level = w * h > 2088960 ? "33" : w * h > 921600 ? "28" : "1f";
  for (const codec of ["avc1.6400" + level, "avc1.4d00" + level, "avc1.4200" + level, "avc1.640033"]) {
    const config = { codec, width: w, height: h, bitrate, framerate: fps, avc: { format: "avc" }, latencyMode: "quality", bitrateMode: "variable" };
    try {
      const s = await VideoEncoder.isConfigSupported(config);
      if (s.supported) return s.config;
    } catch {}
  }
  return null;
}

async function pickAudioCodec(rate, channels) {
  if (!window.AudioEncoder) return null;
  for (const codec of ["mp4a.40.2", "opus"]) {
    const config = { codec, sampleRate: rate, numberOfChannels: channels, bitrate: 192000 };
    try {
      const s = await AudioEncoder.isConfigSupported(config);
      if (s.supported) return s.config;
    } catch {}
  }
  return null;
}

// opts: {path, width, height, fps, bitrate (bps), quality (qp for built-in),
// from, to, audio: bool}. onProgress(p, text); cancel via opts.signal.aborted.
export async function exportMp4(seq, opts, onProgress) {
  const { width: W, height: H, fps } = opts;
  const [timescale, tick] = timescaleFor(fps);
  const frames = Math.max(1, Math.round((opts.to - opts.from) * fps));
  const canvas = document.createElement("canvas");
  canvas.width = W;
  canvas.height = H;
  const comp = new Compositor(canvas);

  const vcfg = await pickVideoCodec(W, H, fps, opts.bitrate);
  let fallback = null;
  if (!vcfg) fallback = await media.h264Begin(W, H, opts.quality || 20);
  const acfg = opts.audio ? await pickAudioCodec(48000, 2) : null;

  // Collect encoded samples first, then mux (keeps track order simple).
  const vSamples = [];
  let vDescription = fallback ? fallback.description : null;
  let encoder = null;
  if (vcfg) {
    encoder = new VideoEncoder({
      output: (chunk, meta) => {
        if (meta && meta.decoderConfig && meta.decoderConfig.description) vDescription = new Uint8Array(meta.decoderConfig.description.buffer ? meta.decoderConfig.description.buffer.slice(0) : meta.decoderConfig.description);
        const data = new Uint8Array(chunk.byteLength);
        chunk.copyTo(data);
        vSamples.push({ data, key: chunk.type === "key", pts: chunk.timestamp });
      },
      error: (e) => { throw e; },
    });
    encoder.configure(vcfg);
  }

  for (let n = 0; n < frames; n++) {
    if (opts.signal && opts.signal.aborted) throw new Error("Export cancelled.");
    const t = opts.from + n / fps;
    const layers = await prepare(seq, t);
    composite(comp, seq, t, layers, W, H);
    if (encoder) {
      const frame = new VideoFrame(canvas, { timestamp: Math.round((n * 1e6) / fps), duration: Math.round(1e6 / fps) });
      encoder.encode(frame, { keyFrame: n % Math.max(1, Math.round(fps * 2)) === 0 });
      frame.close();
      while (encoder.encodeQueueSize > 8) await new Promise((r) => setTimeout(r, 1));
    } else {
      const gl = comp.gl;
      const px = new Uint8Array(W * H * 4);
      gl.readPixels(0, 0, W, H, gl.RGBA, gl.UNSIGNED_BYTE, px);
      // Flip rows (GL origin is bottom-left).
      const row = W * 4, flipped = new Uint8Array(px.length);
      for (let y = 0; y < H; y++) flipped.set(px.subarray((H - 1 - y) * row, (H - y) * row), y * row);
      vSamples.push({ data: await media.h264Frame(fallback.id, flipped), key: true, pts: Math.round((n * 1e6) / fps) });
    }
    onProgress && onProgress((n + 1) / frames * (opts.audio ? 0.85 : 0.98), `Rendering frame ${n + 1} of ${frames}`);
  }
  if (encoder) { await encoder.flush(); encoder.close(); }
  if (fallback) media.h264End(fallback.id);

  // Audio.
  let aSamples = [], aDescription = null, aKind = null, wavPath = null;
  if (opts.audio) {
    onProgress && onProgress(0.88, "Mixing audio…");
    const buf = await renderAudio(seq, opts.from, opts.to);
    if (acfg) {
      aKind = acfg.codec.startsWith("mp4a") ? "aac" : "opus";
      const enc = new AudioEncoder({
        output: (chunk, meta) => {
          if (meta && meta.decoderConfig && meta.decoderConfig.description) aDescription = new Uint8Array(meta.decoderConfig.description.buffer ? meta.decoderConfig.description.buffer.slice(0) : meta.decoderConfig.description);
          const data = new Uint8Array(chunk.byteLength);
          chunk.copyTo(data);
          aSamples.push({ data, duration: chunk.duration, pts: chunk.timestamp });
        },
        error: (e) => { throw e; },
      });
      enc.configure(acfg);
      const block = 4096;
      const L = buf.getChannelData(0), R = buf.numberOfChannels > 1 ? buf.getChannelData(1) : L;
      for (let i = 0; i < buf.length; i += block) {
        const n = Math.min(block, buf.length - i);
        const planar = new Float32Array(n * 2);
        planar.set(L.subarray(i, i + n), 0);
        planar.set(R.subarray(i, i + n), n);
        const ad = new AudioData({ format: "f32-planar", sampleRate: 48000, numberOfFrames: n, numberOfChannels: 2, timestamp: Math.round((i / 48000) * 1e6), data: planar });
        enc.encode(ad);
        ad.close();
      }
      await enc.flush();
      enc.close();
      // AAC-LC 48 kHz stereo
      if (aKind === "aac" && !aDescription) aDescription = new Uint8Array([0x11, 0x90]);
    } else {
      // No AAC encoder in this webview: write the mix as WAV next to the video.
      wavPath = opts.path.replace(/\.[^.]+$/, "") + ".wav";
      await fs.write(wavPath, await audioBridge.wavEncode(interleave(buf), 48000, 2, "s24"));
    }
  }

  onProgress && onProgress(0.95, "Writing MP4…");
  const tracks = [{ kind: "h264", width: W, height: H, description: [...vDescription], timescale }];
  if (aSamples.length) tracks.push({ kind: aKind, sample_rate: 48000, channels: 2, description: [...(aDescription || [])], timescale: 48000 });
  const mux = await media.muxBegin(opts.path, tracks);
  try {
    // Decode order = output order (no B-frames requested); pts - dts gives composition offsets.
    vSamples.forEach((s, i) => { s.dts = i; });
    for (const s of vSamples) {
      const ptsTicks = Math.round((s.pts / 1e6) * timescale / tick) * tick;
      await media.muxSample(mux, 0, s.data, tick, ptsTicks - s.dts * tick, s.key);
    }
    for (const s of aSamples) await media.muxSample(mux, 1, s.data, Math.max(1, Math.round(((s.duration || 21333) / 1e6) * 48000)), 0, true);
    await media.muxFinish(mux);
  } catch (e) {
    await media.muxFinish(mux, true).catch(() => {});
    throw e;
  }
  onProgress && onProgress(1);
  return { path: opts.path, encoder: vcfg ? "WebCodecs " + vcfg.codec : "built-in intra H.264", audio: aSamples.length ? aKind.toUpperCase() : wavPath ? "WAV beside the video" : "none", wavPath };
}

// Browser fallback: record the program in real time to WebM.
export async function exportWebm(seq, opts, onProgress, engine) {
  const canvas = document.createElement("canvas");
  canvas.width = opts.width;
  canvas.height = opts.height;
  const comp = new Compositor(canvas);
  const stream = canvas.captureStream(opts.fps);
  const ctx = new AudioContext({ sampleRate: 48000 });
  const dest = ctx.createMediaStreamDestination();
  for (const m of seq.media) if (m.hasAudio !== false) await loadAudio(m);
  if (opts.audio) for (const tr of dest.stream.getAudioTracks()) stream.addTrack(tr);
  const rec = new MediaRecorder(stream, { mimeType: MediaRecorder.isTypeSupported("video/webm;codecs=vp9,opus") ? "video/webm;codecs=vp9,opus" : "video/webm", videoBitsPerSecond: opts.bitrate });
  const chunks = [];
  rec.ondataavailable = (e) => e.data.size && chunks.push(e.data);
  const done = new Promise((r) => (rec.onstop = r));
  rec.start(250);
  const start = ctx.currentTime + 0.1;
  const sched = opts.audio ? scheduleAudio(seq, ctx, opts.from, start, opts.to, { destination: dest }) : null;
  const total = opts.to - opts.from;
  await new Promise((resolve) => {
    const tick = async () => {
      const t = opts.from + (ctx.currentTime - start);
      if (t >= opts.to || (opts.signal && opts.signal.aborted)) return resolve();
      const layers = await prepare(seq, Math.max(opts.from, t));
      composite(comp, seq, t, layers, opts.width, opts.height);
      onProgress && onProgress(Math.max(0, t - opts.from) / total, "Recording in real time…");
      requestAnimationFrame(tick);
    };
    tick();
  });
  rec.stop();
  sched && sched.stop();
  await done;
  ctx.close();
  const bytes = new Uint8Array(await new Blob(chunks, { type: "video/webm" }).arrayBuffer());
  await fs.write(opts.path, bytes);
  return { path: opts.path, encoder: "MediaRecorder (WebM)", audio: opts.audio ? "Opus" : "none" };
}

export { native };
