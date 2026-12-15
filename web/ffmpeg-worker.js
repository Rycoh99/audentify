/* Local browser ffmpeg.wasm worker using WORKERFS (zero file copy, zero upload). */

let core = null;
let loadPromise = null;
let mountedPath = null;
let mountedTracks = [];
let mountedDuration = 0;
let mountDir = "/mnt";
let activeLogs = [];

async function loadCore(onProgress) {
  if (core) return core;
  if (loadPromise) return loadPromise;

  loadPromise = (async () => {
    importScripts("/vendor/ffmpeg/ffmpeg-core.js");

    const resp = await fetch("/vendor/ffmpeg/ffmpeg-core.wasm");
    if (!resp.ok) {
      throw new Error(`failed to fetch ffmpeg-core.wasm (${resp.status})`);
    }

    const uncompressedHdr = Number(resp.headers.get("X-Uncompressed-Length") || "0");
    const contentLen = Number(resp.headers.get("Content-Length") || "0");
    const total = uncompressedHdr > 0 ? uncompressedHdr : contentLen || 32232419;

    let wasmBinary;
    if (resp.body && typeof resp.body.getReader === "function") {
      const reader = resp.body.getReader();
      const chunks = [];
      let loaded = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
        loaded += value.byteLength;
        const pct = Math.min(99, Math.round((loaded / total) * 100));
        onProgress?.({ loaded, total, pct });
      }
      wasmBinary = new Uint8Array(loaded);
      let offset = 0;
      for (const c of chunks) {
        wasmBinary.set(c, offset);
        offset += c.byteLength;
      }
    } else {
      wasmBinary = new Uint8Array(await resp.arrayBuffer());
    }
    onProgress?.({ loaded: wasmBinary.byteLength, total: wasmBinary.byteLength, pct: 100 });

    const instance = await createFFmpegCore({ wasmBinary });
    instance.setLogger(({ message }) => {
      if (message) activeLogs.push(message);
    });
    try {
      instance.FS.mkdir(mountDir);
    } catch {}
    core = instance;
    return core;
  })();

  try {
    return await loadPromise;
  } catch (err) {
    loadPromise = null;
    throw err;
  }
}

function safeExt(name) {
  const m = /\.[a-z0-9]{1,8}$/i.exec(name || "");
  return m ? m[0].toLowerCase() : ".bin";
}

function unmountCurrent() {
  if (!core || !mountedPath) return;
  try {
    core.FS.unmount(mountDir);
  } catch {}
  mountedPath = null;
  mountedTracks = [];
  mountedDuration = 0;
}

function mountFile(file) {
  unmountCurrent();
  const virtualName = "input" + safeExt(file.name);
  core.FS.mount(
    core.FS.filesystems.WORKERFS,
    { blobs: [{ name: virtualName, data: file }] },
    mountDir
  );
  mountedPath = `${mountDir}/${virtualName}`;
  return mountedPath;
}

function formatTrackLabel(t) {
  const parts = [`track ${t.audio_index + 1}`];
  if (t.title) {
    parts.push(t.title);
  } else if (t.language && t.language.toLowerCase() !== "und") {
    parts.push(t.language.toLowerCase());
  }
  const spec = [];
  if (t.codec) spec.push(t.codec.toLowerCase());
  if (t.channel_layout) spec.push(t.channel_layout);
  else if (t.channels) spec.push(`${t.channels}ch`);
  if (t.sample_rate) {
    spec.push(
      t.sample_rate % 1000 === 0
        ? `${t.sample_rate / 1000}khz`
        : `${(t.sample_rate / 1000).toFixed(1)}khz`
    );
  }
  if (spec.length) parts.push(spec.join(" · "));
  return parts.join(" — ");
}

function parseProbeJson(data, sizeBytes) {
  const fmt = data.format || {};
  const streams = Array.isArray(data.streams) ? data.streams : [];

  let duration = null;
  if (fmt.duration != null && !Number.isNaN(Number(fmt.duration))) {
    duration = Number(fmt.duration);
  }

  let hasVideo = false;
  let videoCodec = null;
  const audioTracks = [];
  let audioIdx = 0;

  for (const st of streams) {
    const ctype = st.codec_type;
    const disp = st.disposition || {};
    if (ctype === "video" && !disp.attached_pic) {
      hasVideo = true;
      if (!videoCodec) videoCodec = st.codec_name || null;
    } else if (ctype === "audio") {
      const tags = st.tags || {};
      let title = tags.title || tags.TITLE || null;
      if (!title) {
        const handler = tags.handler_name;
        if (handler && !["soundhandler", "audiohandler"].includes(String(handler).toLowerCase())) {
          title = handler;
        }
      }
      const lang = tags.language || tags.LANGUAGE || null;
      const sr = st.sample_rate ? parseInt(st.sample_rate, 10) || null : null;
      const br = st.bit_rate ? parseInt(st.bit_rate, 10) || null : null;
      if (duration == null && st.duration != null && !Number.isNaN(Number(st.duration))) {
        duration = Number(st.duration);
      }
      const track = {
        audio_index: audioIdx,
        stream_index: Number(st.index ?? audioIdx),
        codec: st.codec_name || "",
        channels: Number(st.channels || 0),
        channel_layout: st.channel_layout || "",
        sample_rate: sr,
        bitrate: br,
        title: typeof title === "string" && title.trim() ? title.trim() : null,
        language: typeof lang === "string" && lang.trim() ? lang.trim() : null,
        default: Boolean(disp.default),
      };
      track.label = formatTrackLabel(track);
      audioTracks.push(track);
      audioIdx++;
    }
  }

  return {
    duration: duration != null ? Math.round(duration * 1000) / 1000 : null,
    has_video: hasVideo,
    video_codec: videoCodec,
    audio_tracks: audioTracks,
    format_name: fmt.format_name || null,
    size_bytes: sizeBytes,
  };
}

function safeUnlink(p) {
  try {
    core.FS.unlink(p);
  } catch {}
}

async function handleProbe(id, file) {
  await loadCore((p) => self.postMessage({ type: "wasm-progress", id, ...p }));
  const inputPath = mountFile(file);
  activeLogs = [];
  safeUnlink("/probe.json");

  core.ffprobe(
    "-v", "error",
    "-print_format", "json",
    "-show_format",
    "-show_streams",
    inputPath,
    "-o", "/probe.json"
  );
  core.reset();

  if (!core.FS.analyzePath("/probe.json").exists) {
    const errText = activeLogs.slice(-4).join(" ").trim() || "ffprobe could not read this media file.";
    throw new Error(errText);
  }

  const raw = core.FS.readFile("/probe.json");
  safeUnlink("/probe.json");
  const parsed = JSON.parse(new TextDecoder().decode(raw));
  const info = parseProbeJson(parsed, file.size);
  if (!info.audio_tracks.length) {
    throw new Error("no audio tracks found in this file.");
  }
  mountedTracks = info.audio_tracks;
  mountedDuration = info.duration || 0;
  return info;
}

async function handleSlice(id, { start = 0, duration = 15, track = 0 }) {
  if (!core || !mountedPath) {
    throw new Error("no media file loaded.");
  }
  activeLogs = [];
  safeUnlink("/slice.ogg");

  const args = ["-v", "error"];
  if (start > 0) args.push("-ss", String(start));
  args.push(
    "-i", mountedPath,
    "-t", String(duration),
    "-map", `0:a:${track}`,
    "-vn",
    "-ac", "1",
    "-ar", "16000",
    "-c:a", "libopus",
    "-b:a", "32k",
    "-application", "audio",
    "-f", "ogg",
    "/slice.ogg"
  );

  const rc = core.exec(...args);
  core.reset();

  if (rc !== 0 || !core.FS.analyzePath("/slice.ogg").exists) {
    const errText = activeLogs.slice(-4).join(" ").trim() || `local ffmpeg failed (code ${rc})`;
    safeUnlink("/slice.ogg");
    throw new Error(errText);
  }

  const out = core.FS.readFile("/slice.ogg");
  safeUnlink("/slice.ogg");
  // Copy into a standalone ArrayBuffer so we can transfer it zero-copy
  const copy = new Uint8Array(out.byteLength);
  copy.set(out);
  return copy;
}

async function handleDecodePcm(id, { start = 0, duration = 120, track = 0, sampleRate = 16000 }) {
  if (!core || !mountedPath) {
    throw new Error("no media file loaded.");
  }
  const sr = Math.max(8000, Math.min(48000, Number(sampleRate) || 16000));
  const safeStart = Math.max(0, Number(start) || 0);
  // Hard RAM guard: <= 180s mono f32le at 16 kHz is <= 11.5 MB
  const safeDur = Math.max(1, Math.min(180, Number(duration) || 120));

  activeLogs = [];
  safeUnlink("/pcm.f32");

  const args = ["-v", "error"];
  if (safeStart > 0) args.push("-ss", String(safeStart));
  args.push(
    "-i", mountedPath,
    "-t", String(safeDur),
    "-map", `0:a:${track}`,
    "-vn", "-sn", "-dn",
    "-ac", "1",
    "-ar", String(sr),
    "-f", "f32le",
    "/pcm.f32"
  );

  const rc = core.exec(...args);
  core.reset();

  if (rc !== 0 || !core.FS.analyzePath("/pcm.f32").exists) {
    const errText = activeLogs.slice(-4).join(" ").trim() || `local pcm decode failed (code ${rc})`;
    safeUnlink("/pcm.f32");
    throw new Error(errText);
  }

  const raw = core.FS.readFile("/pcm.f32");
  safeUnlink("/pcm.f32");
  const alignedLen = raw.byteLength - (raw.byteLength % 4);
  if (alignedLen < 4) {
    throw new Error("decoded audio slice is empty.");
  }
  const copy = new Uint8Array(alignedLen);
  copy.set(raw.subarray(0, alignedLen));
  const actualDuration = (alignedLen / 4) / sr;
  return {
    buffer: copy.buffer,
    sampleRate: sr,
    start: safeStart,
    duration: actualDuration,
  };
}

async function handleEncodePcm(id, { pcmBuffer, sampleRate = 16000, af = "" }) {
  await loadCore((p) => self.postMessage({ type: "wasm-progress", id, ...p }));
  if (!pcmBuffer || pcmBuffer.byteLength < 64) {
    throw new Error("empty pcm buffer for opus encode.");
  }
  const sr = Math.max(8000, Math.min(48000, Number(sampleRate) || 16000));
  activeLogs = [];
  safeUnlink("/in.f32");
  safeUnlink("/out.ogg");

  core.FS.writeFile("/in.f32", new Uint8Array(pcmBuffer));

  const args = [
    "-v", "error",
    "-f", "f32le",
    "-ar", String(sr),
    "-ac", "1",
    "-i", "/in.f32",
  ];
  if (typeof af === "string" && af.trim()) {
    args.push("-af", af.trim());
  }
  args.push(
    "-ac", "1",
    "-ar", "16000",
    "-c:a", "libopus",
    "-b:a", "32k",
    "-application", "audio",
    "-f", "ogg",
    "/out.ogg"
  );

  let rc = -1;
  try {
    rc = core.exec(...args);
  } finally {
    safeUnlink("/in.f32");
    core.reset();
  }

  if (rc !== 0 || !core.FS.analyzePath("/out.ogg").exists) {
    const errText = activeLogs.slice(-4).join(" ").trim() || `local opus encode failed (code ${rc})`;
    safeUnlink("/out.ogg");
    throw new Error(errText);
  }

  const out = core.FS.readFile("/out.ogg");
  safeUnlink("/out.ogg");
  const copy = new Uint8Array(out.byteLength);
  copy.set(out);
  return copy;
}

async function handlePreview(id, { track = 0 }) {
  if (!core || !mountedPath) {
    throw new Error("no media file loaded");
  }
  const codec = (mountedTracks[track]?.codec || "").toLowerCase();

  // Fast stream-copy remux for browser-native codecs; stereo MP3 transcode fallback otherwise
  // Skip -movflags +faststart: local Blob URLs seek in RAM and faststart forces a 2nd-pass rewrite at 99%
  const plans = [];
  if (codec === "aac") {
    plans.push({
      phase: "extracting",
      out: "/preview.m4a",
      mime: "audio/mp4",
      args: ["-fflags", "+genpts", "-c:a", "copy", "-f", "mp4", "/preview.m4a"],
    });
  } else if (codec === "opus") {
    plans.push({
      phase: "extracting",
      out: "/preview.ogg",
      mime: "audio/ogg",
      args: ["-fflags", "+genpts", "-c:a", "copy", "-f", "ogg", "/preview.ogg"],
    });
  } else if (codec === "vorbis") {
    plans.push({
      phase: "extracting",
      out: "/preview.ogg",
      mime: "audio/ogg",
      args: ["-c:a", "copy", "-f", "ogg", "/preview.ogg"],
    });
  } else if (codec === "mp3") {
    plans.push({
      phase: "extracting",
      out: "/preview.mp3",
      mime: "audio/mpeg",
      args: ["-c:a", "copy", "-f", "mp3", "/preview.mp3"],
    });
  } else if (codec === "flac") {
    plans.push({
      phase: "extracting",
      out: "/preview.flac",
      mime: "audio/flac",
      args: ["-c:a", "copy", "-f", "flac", "/preview.flac"],
    });
  }
  plans.push({
    phase: "transcoding",
    out: "/preview.mp3",
    mime: "audio/mpeg",
    args: ["-c:a", "libmp3lame", "-b:a", "128k", "-f", "mp3", "/preview.mp3"],
  });

  let lastErr = "local preview extraction failed";
  for (const plan of plans) {
    activeLogs = [];
    safeUnlink(plan.out);
    let lastPct = -1;
    self.postMessage({ type: "task-progress", id, pct: 0, phase: plan.phase });

    core.setProgress(({ progress, time }) => {
      // Compute from time/duration when available — @ffmpeg/core's progress field can jump to >1 on MKV files
      let ratio = null;
      if (typeof time === "number" && Number.isFinite(time) && time >= 0 && mountedDuration > 0) {
        ratio = (time / 1_000_000) / mountedDuration;
      } else if (typeof progress === "number" && Number.isFinite(progress) && progress >= 0 && progress <= 1.05) {
        ratio = progress;
      }
      if (ratio === null) return;
      const pct = Math.max(0, Math.min(99, Math.round(ratio * 100)));
      if (pct !== lastPct) {
        lastPct = pct;
        self.postMessage({ type: "task-progress", id, pct, phase: plan.phase });
      }
    });

    let rc = -1;
    try {
      rc = core.exec(
        "-v", "error",
        "-i", mountedPath,
        "-map", `0:a:${track}`,
        "-vn", "-sn", "-dn",
        ...plan.args
      );
    } catch (err) {
      // WASM abort/OOM poisons the Emscripten instance — drop it so next call starts fresh
      core = null;
      loadPromise = null;
      mountedPath = null;
      mountedTracks = [];
      mountedDuration = 0;
      throw new Error(err?.message || "local audio engine ran out of memory");
    } finally {
      if (core) {
        core.setProgress(() => {});
        try {
          core.reset();
        } catch {}
      }
    }

    if (rc === 0 && core.FS.analyzePath(plan.out).exists) {
      const out = core.FS.readFile(plan.out);
      safeUnlink(plan.out);
      if (out.byteLength > 64) {
        const copy = new Uint8Array(out.byteLength);
        copy.set(out);
        return { bytes: copy, mime: plan.mime };
      }
    }
    safeUnlink(plan.out);
    if (activeLogs.length) lastErr = activeLogs.slice(-3).join(" ").trim();
  }

  throw new Error(lastErr);
}

// Serialize all commands so WASM heap & /mnt stay strictly single-flight
let queue = Promise.resolve();

self.onmessage = (ev) => {
  const msg = ev.data || {};
  const { id, cmd } = msg;

  queue = queue.then(async () => {
    try {
      if (cmd === "probe") {
        const info = await handleProbe(id, msg.file);
        self.postMessage({ type: "ok", id, result: info });
      } else if (cmd === "slice") {
        const bytes = await handleSlice(id, msg);
        self.postMessage({ type: "ok", id, result: bytes.buffer }, [bytes.buffer]);
      } else if (cmd === "decode-pcm") {
        const decoded = await handleDecodePcm(id, msg);
        self.postMessage({ type: "ok", id, result: decoded }, [decoded.buffer]);
      } else if (cmd === "encode-pcm") {
        const bytes = await handleEncodePcm(id, msg);
        self.postMessage({ type: "ok", id, result: bytes.buffer }, [bytes.buffer]);
      } else if (cmd === "preview") {
        const { bytes, mime } = await handlePreview(id, msg);
        self.postMessage({ type: "ok", id, result: { buffer: bytes.buffer, mime } }, [bytes.buffer]);
      } else if (cmd === "unmount") {
        unmountCurrent();
        self.postMessage({ type: "ok", id, result: true });
      } else {
        throw new Error(`unknown worker command: ${cmd}`);
      }
    } catch (err) {
      self.postMessage({ type: "err", id, error: err?.message || String(err) });
    }
  });
};
