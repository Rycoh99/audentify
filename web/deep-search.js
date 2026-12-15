/**
 * Client-side Deep Search DSP & PCM engine for audentify.
 *
 * Step 2:
 *  - Analysis window planner (RAM-safe for multi-hour local files & 90s URL slices)
 *  - RBJ 2nd-order biquad filters (45-160 Hz bass, 160-300 Hz low-mid, 300-3400 Hz speech)
 *  - Sliding-window acoustic scorer (selects W_clean, W_active, W_late without REPET/phase-smearing)
 *  - Coupled varispeed resampler (Catmull-Rom cubic + anti-aliasing lowpass)
 *  - Safe EQ + gentle loudness norm (highpass 120 Hz, lowpass 7600 Hz, soft limiter)
 *  - Fast WebCodecs AudioEncoder + OggOpusMuxer encoder with automatic ffmpeg-worker fallback
 *  - URL Ogg/audio decoder to 16 kHz mono Float32Array PCM
 */
(function (root) {
  "use strict";

  const SAMPLE_RATE = 16000;
  const OPUS_BITRATE = 32000;
  const MAX_PUBLIC_OPUS_BYTES = 245760; // safe margin under 256 KB public cap
  const EPS = 1e-12;

  /* ── Analysis span planner ──────────────────────────────────────────────── */

  /**
   * Plan the PCM decode window so long files (e.g. 2h OBS MKV) never blow browser RAM.
   * - Local file mode (maxFullDuration=180, centeredWindow=120):
   *     duration <= 180s -> full file (~11.5 MB Float32 at 16 kHz)
   *     duration >  180s -> 120s window centered on user's selection (~7.7 MB)
   * - URL mode (maxFullDuration=90, centeredWindow=90):
   *     fetches at most 90s centered on user's selection in one /api/url/<id>/audio call.
   */
  function computeAnalysisSpan(
    totalDuration,
    selectionStart = 0,
    selectionDuration = 15,
    { maxFullDuration = 180, centeredWindow = 120 } = {}
  ) {
    const total = Number.isFinite(totalDuration) && totalDuration > 0 ? totalDuration : 0;
    const selStart = Math.max(0, Number.isFinite(selectionStart) ? selectionStart : 0);
    const selDur = Math.max(1, Number.isFinite(selectionDuration) ? selectionDuration : 15);

    if (total > 0 && total <= maxFullDuration) {
      return { start: 0, duration: Math.round(total * 100) / 100 };
    }

    const win = Math.max(selDur, centeredWindow);
    const center = selStart + selDur / 2;
    let start = Math.max(0, center - win / 2);
    if (total > 0) {
      if (start + win > total) {
        start = Math.max(0, total - win);
      }
      const dur = Math.min(win, Math.max(1, total - start));
      return {
        start: Math.round(start * 100) / 100,
        duration: Math.round(dur * 100) / 100,
      };
    }
    return {
      start: Math.round(start * 100) / 100,
      duration: Math.round(win * 100) / 100,
    };
  }

  /* ── Pure-JS RBJ 2nd-order Biquad Filters ───────────────────────────────── */

  /**
   * Compute normalized RBJ biquad coefficients (Direct Form II Transposed).
   * @param {"highpass"|"lowpass"|"bandpass"} type
   * @param {number} freqHz
   * @param {number} sampleRate
   * @param {number} [Q=0.70710678]
   */
  function createBiquad(type, freqHz, sampleRate = SAMPLE_RATE, Q = Math.SQRT1_2) {
    const nyquist = sampleRate * 0.5;
    const fc = Math.max(10, Math.min(nyquist * 0.96, freqHz));
    const w0 = (2 * Math.PI * fc) / sampleRate;
    const cosW0 = Math.cos(w0);
    const sinW0 = Math.sin(w0);
    const alpha = sinW0 / (2 * Math.max(0.1, Q));

    let b0, b1, b2, a0, a1, a2;
    if (type === "lowpass") {
      b0 = (1 - cosW0) * 0.5;
      b1 = 1 - cosW0;
      b2 = (1 - cosW0) * 0.5;
      a0 = 1 + alpha;
      a1 = -2 * cosW0;
      a2 = 1 - alpha;
    } else if (type === "highpass") {
      b0 = (1 + cosW0) * 0.5;
      b1 = -(1 + cosW0);
      b2 = (1 + cosW0) * 0.5;
      a0 = 1 + alpha;
      a1 = -2 * cosW0;
      a2 = 1 - alpha;
    } else if (type === "bandpass") {
      // Constant 0 dB peak gain bandpass
      b0 = alpha;
      b1 = 0;
      b2 = -alpha;
      a0 = 1 + alpha;
      a1 = -2 * cosW0;
      a2 = 1 - alpha;
    } else {
      throw new Error(`unsupported biquad type: ${type}`);
    }

    const invA0 = 1 / a0;
    return {
      b0: b0 * invA0,
      b1: b1 * invA0,
      b2: b2 * invA0,
      a1: a1 * invA0,
      a2: a2 * invA0,
    };
  }

  function applyBiquad(input, coeffs, out = null) {
    const n = input.length;
    const dst = out && out.length === n ? out : new Float32Array(n);
    const { b0, b1, b2, a1, a2 } = coeffs;
    let z1 = 0;
    let z2 = 0;
    for (let i = 0; i < n; i++) {
      const x = input[i];
      const y = b0 * x + z1;
      z1 = b1 * x - a1 * y + z2;
      z2 = b2 * x - a2 * y;
      dst[i] = y;
    }
    return dst;
  }

  function applyBand(input, lowHz, highHz, sampleRate = SAMPLE_RATE) {
    const hp = createBiquad("highpass", lowHz, sampleRate);
    const lp = createBiquad("lowpass", highHz, sampleRate);
    const tmp = applyBiquad(input, hp);
    return applyBiquad(tmp, lp, tmp);
  }

  /* ── Sliding-Window Acoustic Scorer (Case Study 2) ──────────────────────── */

  function computePrefixEnergy(samples) {
    const n = samples.length;
    const prefix = new Float64Array(n + 1);
    let acc = 0;
    for (let i = 0; i < n; i++) {
      const v = samples[i];
      acc += v * v;
      prefix[i + 1] = acc;
    }
    return prefix;
  }

  function rmsFromPrefix(prefix, startIdx, endIdx) {
    const count = Math.max(1, endIdx - startIdx);
    const sumSq = Math.max(0, prefix[endIdx] - prefix[startIdx]);
    return Math.sqrt(sumSq / count);
  }

  function computeWindowCrest(pcm, startIdx, endIdx, sampleRate) {
    // Average 250 ms sub-frame crest factor (peak / rms), ignoring near-silent frames
    const frameLen = Math.max(64, Math.round(sampleRate * 0.25));
    let crestSum = 0;
    let validFrames = 0;
    let totalFrames = 0;

    for (let pos = startIdx; pos < endIdx; pos += frameLen) {
      const stop = Math.min(endIdx, pos + frameLen);
      const len = stop - pos;
      if (len < 32) break;
      totalFrames++;
      let peak = 0;
      let sumSq = 0;
      for (let i = pos; i < stop; i++) {
        const v = pcm[i];
        const av = v < 0 ? -v : v;
        if (av > peak) peak = av;
        sumSq += v * v;
      }
      const rms = Math.sqrt(sumSq / len);
      if (rms > 0.0025) {
        crestSum += Math.min(14, peak / rms);
        validFrames++;
      }
    }

    return {
      crest: validFrames > 0 ? crestSum / validFrames : 0,
      activeRatio: totalFrames > 0 ? validFrames / totalFrames : 0,
    };
  }

  /**
   * Score sliding 15s windows (3s hop) and return up to 3 distinct windows:
   *  - W_clean:  best music foundation (45-300 Hz) vs speech/crowd (300-3400 Hz) + crisp transients
   *  - W_active: strongest musical energy separated from W_clean by >= minSeparationSec
   *  - W_late:   optional 3rd distinct window (when buffer >= 45s) for disambiguation
   */
  function selectWindows(
    pcm,
    sampleRate = SAMPLE_RATE,
    offsetSeconds = 0,
    { windowSec = 15, hopSec = 3, minSeparationSec = 15 } = {}
  ) {
    const totalSec = pcm.length / sampleRate;
    if (totalSec <= 0.5) {
      return { windows: [], allScored: [], totalDurationSec: totalSec };
    }

    const effWinSec = Math.min(windowSec, totalSec);
    const winSamples = Math.max(1, Math.round(effWinSec * sampleRate));
    const hopSamples = Math.max(1, Math.round(hopSec * sampleRate));

    // Single-pass band decomposition for O(1) per-window RMS queries
    const bass = applyBand(pcm, 45, 160, sampleRate);
    const lowMid = applyBand(pcm, 160, 300, sampleRate);
    const speech = applyBand(pcm, 300, 3400, sampleRate);

    const pFull = computePrefixEnergy(pcm);
    const pBass = computePrefixEnergy(bass);
    const pLowMid = computePrefixEnergy(lowMid);
    const pSpeech = computePrefixEnergy(speech);

    const starts = [];
    if (pcm.length <= winSamples) {
      starts.push(0);
    } else {
      for (let s = 0; s + winSamples <= pcm.length; s += hopSamples) {
        starts.push(s);
      }
      const tailStart = pcm.length - winSamples;
      if (starts.length === 0 || tailStart - starts[starts.length - 1] >= Math.round(sampleRate * 1.0)) {
        starts.push(tailStart);
      }
    }

    const scored = [];
    let maxFullRms = EPS;
    let maxMusicRms = EPS;

    for (const sIdx of starts) {
      const eIdx = Math.min(pcm.length, sIdx + winSamples);
      const fullRms = rmsFromPrefix(pFull, sIdx, eIdx);
      const bassRms = rmsFromPrefix(pBass, sIdx, eIdx);
      const lowMidRms = rmsFromPrefix(pLowMid, sIdx, eIdx);
      const speechRms = rmsFromPrefix(pSpeech, sIdx, eIdx);
      const musicRms = Math.sqrt(bassRms * bassRms + 0.65 * lowMidRms * lowMidRms);
      const { crest, activeRatio } = computeWindowCrest(pcm, sIdx, eIdx, sampleRate);

      if (fullRms > maxFullRms) maxFullRms = fullRms;
      if (musicRms > maxMusicRms) maxMusicRms = musicRms;

      const relStartSec = sIdx / sampleRate;
      const durSec = (eIdx - sIdx) / sampleRate;
      scored.push({
        relStartSec,
        startSec: Math.round((offsetSeconds + relStartSec) * 100) / 100,
        durationSec: Math.round(durSec * 100) / 100,
        fullRms,
        bassRms,
        lowMidRms,
        musicRms,
        speechRms,
        crest,
        activeRatio,
        musicToSpeechDb: 20 * Math.log10((musicRms + 1e-6) / (speechRms + 1e-6)),
        cleanScore: -Infinity,
        activeScore: -Infinity,
      });
    }

    for (const w of scored) {
      const isSilent = w.fullRms < 0.002 || w.activeRatio < 0.2;
      const energyNorm = w.fullRms / maxFullRms;
      const musicNorm = w.musicRms / maxMusicRms;
      const crestNorm = Math.min(1.5, Math.max(0, (w.crest - 1.5) / 5.0));

      if (isSilent) {
        w.cleanScore = -100 + energyNorm;
        w.activeScore = -100 + energyNorm;
        continue;
      }

      // W_clean: prioritize music-over-speech ratio (lulls in crowd/talk) + musical foundation + transients
      // Mild energy gate prevents choosing dead-quiet fadeouts where speech happens to drop too.
      const energyGate = Math.min(1.0, energyNorm / 0.22);
      w.cleanScore =
        w.musicToSpeechDb * 1.15 +
        Math.log10(musicNorm + 0.08) * 6.0 +
        crestNorm * 2.5 +
        w.activeRatio * 2.0 +
        energyGate * 4.0;

      // W_active: prioritize strong rhythmic/melodic energy + transients (chorus / main drop / hook)
      w.activeScore =
        energyNorm * 5.0 +
        musicNorm * 4.0 +
        crestNorm * 2.5 +
        w.activeRatio * 2.0 +
        Math.max(-6, Math.min(6, w.musicToSpeechDb * 0.25));
    }

    // Effective separation relaxes gracefully on shorter clips (e.g. 22s clip -> 6s min gap)
    const maxSpan = Math.max(0, totalSec - effWinSec);
    const effSep = Math.min(minSeparationSec, Math.max(3, maxSpan * 0.45));

    const picked = [];
    const byClean = [...scored].sort((a, b) => b.cleanScore - a.cleanScore);
    if (byClean.length > 0) {
      picked.push({ ...byClean[0], role: "clean", label: "cleanest" });
    }

    const byActive = [...scored].sort((a, b) => b.activeScore - a.activeScore);
    const activePick = byActive.find((w) =>
      picked.every((p) => Math.abs(w.relStartSec - p.relStartSec) >= effSep)
    );
    if (activePick && maxSpan >= 2.5) {
      picked.push({ ...activePick, role: "active", label: "most active" });
    }

    if (totalSec >= 45 && picked.length >= 2) {
      const thirdPick = byClean.find((w) =>
        picked.every((p) => Math.abs(w.relStartSec - p.relStartSec) >= effSep)
      );
      if (thirdPick) {
        picked.push({ ...thirdPick, role: "alt", label: "alternate" });
      }
    }

    return {
      windows: picked,
      allScored: scored,
      totalDurationSec: Math.round(totalSec * 100) / 100,
    };
  }

  /* ── Coupled Varispeed Resampling & Safe EQ ─────────────────────────────── */

  /**
   * Extract a raw PCM slice from buffer, expanding source length when rate > 1.0
   * so sped-up probes still yield a full ~targetDurationSec output clip.
   */
  function extractPcmWindow(pcm, sampleRate, relStartSec, targetDurationSec, rate = 1.0) {
    const startSample = Math.max(0, Math.min(pcm.length - 1, Math.round(relStartSec * sampleRate)));
    const neededInSec = rate > 1.0 ? targetDurationSec * rate : targetDurationSec;
    const neededSamples = Math.max(1, Math.round(neededInSec * sampleRate));
    let endSample = Math.min(pcm.length, startSample + neededSamples);

    // If near the end of the buffer and rate > 1, shift start slightly left to preserve duration
    let actualStart = startSample;
    if (endSample - actualStart < neededSamples && pcm.length >= neededSamples) {
      actualStart = Math.max(0, pcm.length - neededSamples);
      endSample = pcm.length;
    }

    return pcm.subarray(actualStart, endSample);
  }

  /**
   * Coupled varispeed resampling (changes tempo & pitch together by `rate`,
   * equivalent to vinyl pitch fader / `asetrate=sr*rate,aresample=sr`).
   * Uses 4-point Catmull-Rom cubic interpolation + anti-aliasing lowpass when rate > 1.
   */
  function resampleVarispeed(pcm, rate, sampleRate = SAMPLE_RATE) {
    if (!Number.isFinite(rate) || rate <= 0.1 || rate > 4.0) {
      throw new Error(`invalid varispeed rate: ${rate}`);
    }
    if (Math.abs(rate - 1.0) < 1e-5) {
      const copy = new Float32Array(pcm.length);
      copy.set(pcm);
      return copy;
    }

    let src = pcm;
    if (rate > 1.02) {
      // Anti-aliasing lowpass before decimation so upper frequencies don't alias into midband
      const cutoff = Math.max(1200, Math.min(sampleRate * 0.45, (sampleRate * 0.44) / rate));
      const lp = createBiquad("lowpass", cutoff, sampleRate, 0.70710678);
      src = applyBiquad(pcm, lp);
    }

    const inLen = src.length;
    const outLen = Math.max(1, Math.floor(inLen / rate));
    const out = new Float32Array(outLen);
    const lastIdx = inLen - 1;

    for (let i = 0; i < outLen; i++) {
      const pos = i * rate;
      const i1 = pos | 0;
      const t = pos - i1;

      const i0 = i1 > 0 ? i1 - 1 : 0;
      const i2 = i1 + 1 <= lastIdx ? i1 + 1 : lastIdx;
      const i3 = i1 + 2 <= lastIdx ? i1 + 2 : lastIdx;

      const y0 = src[i0];
      const y1 = src[i1];
      const y2 = src[i2];
      const y3 = src[i3];

      // Catmull-Rom spline
      const a0 = -0.5 * y0 + 1.5 * y1 - 1.5 * y2 + 0.5 * y3;
      const a1 = y0 - 2.5 * y1 + 2.0 * y2 - 0.5 * y3;
      const a2 = -0.5 * y0 + 0.5 * y2;
      const a3 = y1;

      let v = ((a0 * t + a1) * t + a2) * t + a3;
      if (v > 1.0) v = 1.0;
      else if (v < -1.0) v = -1.0;
      out[i] = v;
    }

    return out;
  }

  /**
   * Fingerprint-safe EQ + gentle loudness normalization.
   * Explicitly avoids REPET / periodic-median / spectral-subtraction filters
   * (Case Study 2 proved phase/peak-smearing filters destroy Sound Search accuracy).
   */
  function applySafeEq(pcm, sampleRate = SAMPLE_RATE) {
    const hp = createBiquad("highpass", 120, sampleRate, 0.70710678);
    const lp = createBiquad("lowpass", 7600, sampleRate, 0.70710678);
    const filtered = applyBiquad(applyBiquad(pcm, hp), lp);

    let sumSq = 0;
    for (let i = 0; i < filtered.length; i++) {
      sumSq += filtered[i] * filtered[i];
    }
    const rms = Math.sqrt(sumSq / Math.max(1, filtered.length));
    if (rms < 1e-5) return filtered;

    // Target ~ -16 dBFS (0.158), bounded gain to avoid amplifying background hiss
    const targetRms = 0.158;
    const gain = Math.max(0.5, Math.min(4.0, targetRms / rms));

    for (let i = 0; i < filtered.length; i++) {
      const scaled = filtered[i] * gain;
      // Soft-knee tanh limiter above 0.75 to preserve transients without hard clipping
      if (scaled > 0.75) {
        filtered[i] = 0.75 + 0.22 * Math.tanh((scaled - 0.75) / 0.22);
      } else if (scaled < -0.75) {
        filtered[i] = -0.75 + 0.22 * Math.tanh((scaled + 0.75) / 0.22);
      } else {
        filtered[i] = scaled;
      }
    }
    return filtered;
  }

  /**
   * Prepare a probe's mono 16 kHz PCM from the decoded buffer according to its transform spec.
   */
  function prepareProbePcm(pcm, sampleRate, { relStartSec = 0, durationSec = 15, rate = 1.0, safeEq = false } = {}) {
    const rawSlice = extractPcmWindow(pcm, sampleRate, relStartSec, durationSec, rate);
    let processed = Math.abs(rate - 1.0) > 1e-5 ? resampleVarispeed(rawSlice, rate, sampleRate) : rawSlice;
    if (safeEq) {
      processed = applySafeEq(processed, sampleRate);
    } else if (processed === rawSlice) {
      // Ensure independent Float32Array copy
      const copy = new Float32Array(rawSlice.length);
      copy.set(rawSlice);
      processed = copy;
    }
    // Cap final probe duration to <= 15.5s so encoded Opus stays compact and fast
    const maxSamples = Math.round(Math.min(15.5, Math.max(3, durationSec + 0.5)) * sampleRate);
    return processed.length > maxSamples ? processed.subarray(0, maxSamples) : processed;
  }

  /* ── Fast WebCodecs Ogg Opus Encoder (+ ffmpeg-worker fallback) ─────────── */

  let _webCodecsConfigPromise = null;

  async function resolveWebCodecsOpusConfig(sampleRate = SAMPLE_RATE) {
    if (typeof AudioEncoder === "undefined" || typeof AudioData === "undefined") {
      return null;
    }
    if (typeof root.AudentifyOggOpusMuxer !== "function") {
      return null;
    }
    if (_webCodecsConfigPromise) return _webCodecsConfigPromise;

    _webCodecsConfigPromise = (async () => {
      const candidates = [
        {
          codec: "opus",
          sampleRate,
          numberOfChannels: 1,
          bitrate: OPUS_BITRATE,
          opus: { application: "audio", frameDuration: 20000 },
        },
        {
          codec: "opus",
          sampleRate,
          numberOfChannels: 1,
          bitrate: OPUS_BITRATE,
        },
      ];
      for (const cfg of candidates) {
        try {
          const res = await AudioEncoder.isConfigSupported(cfg);
          if (res && res.supported) return cfg;
        } catch {}
      }
      return null;
    })();
    return _webCodecsConfigPromise;
  }

  async function encodePcmViaWebCodecs(pcm, sampleRate = SAMPLE_RATE, maxBytes = MAX_PUBLIC_OPUS_BYTES) {
    const config = await resolveWebCodecsOpusConfig(sampleRate);
    if (!config) return null;

    const Muxer = root.AudentifyOggOpusMuxer;
    const muxer = new Muxer({
      channels: 1,
      inputSampleRate: sampleRate,
      preSkip: 312,
      vendor: "audentify",
    });

    let encodeErr = null;
    let gotMeta = false;
    const encoder = new AudioEncoder({
      output: (chunk, metadata) => {
        if (!gotMeta && metadata?.decoderConfig?.description) {
          gotMeta = true;
          muxer.setDecoderDescription(metadata.decoderConfig.description);
        }
        const pkt = new Uint8Array(chunk.byteLength);
        chunk.copyTo(pkt);
        muxer.addPacket(pkt, chunk.duration || 20000);
      },
      error: (err) => {
        encodeErr = err;
      },
    });

    try {
      encoder.configure(config);
      // Feed in 100 ms chunks (1600 samples at 16 kHz = 5 x 20ms Opus frames) for low overhead
      const chunkSamples = Math.round(sampleRate * 0.1);
      let timestampUs = 0;
      for (let off = 0; off < pcm.length; off += chunkSamples) {
        if (encodeErr) throw encodeErr;
        const end = Math.min(pcm.length, off + chunkSamples);
        const frameCount = end - off;
        // AudioData requires a standalone copy (subarray on a view can fail in some browsers)
        const slice = new Float32Array(frameCount);
        slice.set(pcm.subarray(off, end));
        const audioData = new AudioData({
          format: "f32",
          sampleRate,
          numberOfFrames: frameCount,
          numberOfChannels: 1,
          timestamp: timestampUs,
          data: slice,
        });
        encoder.encode(audioData);
        audioData.close();
        timestampUs += Math.round((frameCount * 1_000_000) / sampleRate);
      }
      await encoder.flush();
      if (encodeErr) throw encodeErr;
      const ogg = muxer.snapshot(maxBytes);
      return ogg.byteLength >= 64 ? ogg : null;
    } finally {
      try {
        if (encoder.state !== "closed") encoder.close();
      } catch {}
    }
  }

  /**
   * Encode mono Float32Array PCM to 16 kHz Ogg Opus.
   * Uses fast WebCodecs AudioEncoder (~15 ms) when available and no ffmpeg-only filter (`af`) is set;
   * automatically falls back to `ffmpegEncodePcm` (ffmpeg-worker.js) otherwise (including Stage 3 `atempo`).
   */
  async function encodePcmToOggOpus(pcm, sampleRate = SAMPLE_RATE, { af = "", ffmpegEncodePcm = null, maxBytes = MAX_PUBLIC_OPUS_BYTES } = {}) {
    const wantsFilter = typeof af === "string" && af.trim().length > 0;
    if (!wantsFilter) {
      try {
        const fast = await encodePcmViaWebCodecs(pcm, sampleRate, maxBytes);
        if (fast && fast.byteLength >= 64) {
          return { bytes: fast, engine: "webcodecs" };
        }
      } catch {
        // Fall through to ffmpeg-worker fallback
      }
    }

    if (typeof ffmpegEncodePcm !== "function") {
      throw new Error("no Opus encoder available in this browser");
    }

    // Copy standalone Float32Array so caller's buffer isn't neutered if transferred to worker
    const copy = new Float32Array(pcm.length);
    copy.set(pcm);
    const bytes = await ffmpegEncodePcm({ pcmBuffer: copy.buffer, sampleRate, af: wantsFilter ? af.trim() : "" });
    const out = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    if (out.byteLength < 64) {
      throw new Error("encoded Opus clip is empty");
    }
    return { bytes: out, engine: "ffmpeg-wasm" };
  }

  /* ── URL Audio Decoder (Ogg/audio ArrayBuffer -> 16 kHz mono Float32) ───── */

  async function decodeAudioBufferToMono16k(arrayBuffer, targetSampleRate = SAMPLE_RATE) {
    const AudioCtx = root.AudioContext || root.webkitAudioContext;
    if (!AudioCtx) {
      throw new Error("Web Audio API is not available in this browser");
    }
    const ctx = new AudioCtx();
    let decoded;
    try {
      // Pass a slice because decodeAudioData detaches the input ArrayBuffer
      decoded = await ctx.decodeAudioData(arrayBuffer.slice(0));
    } finally {
      try {
        await ctx.close();
      } catch {}
    }

    const numCh = decoded.numberOfChannels || 1;
    const srcLen = decoded.length;
    const srcSr = decoded.sampleRate;

    // Downmix to mono
    const mono = new Float32Array(srcLen);
    if (numCh === 1) {
      mono.set(decoded.getChannelData(0));
    } else {
      const inv = 1 / numCh;
      for (let ch = 0; ch < numCh; ch++) {
        const data = decoded.getChannelData(ch);
        for (let i = 0; i < srcLen; i++) {
          mono[i] += data[i] * inv;
        }
      }
    }

    // Resample to 16 kHz if browser decoded Opus at 48 kHz (standard)
    let pcm16k;
    if (srcSr === targetSampleRate) {
      pcm16k = mono;
    } else if (typeof OfflineAudioContext !== "undefined") {
      const targetFrames = Math.max(1, Math.round((srcLen * targetSampleRate) / srcSr));
      const offline = new OfflineAudioContext(1, targetFrames, targetSampleRate);
      const buf = offline.createBuffer(1, srcLen, srcSr);
      buf.copyToChannel(mono, 0);
      const srcNode = offline.createBufferSource();
      srcNode.buffer = buf;
      srcNode.connect(offline.destination);
      srcNode.start(0);
      const rendered = await offline.startRendering();
      pcm16k = new Float32Array(rendered.length);
      pcm16k.set(rendered.getChannelData(0));
    } else {
      const ratio = srcSr / targetSampleRate;
      pcm16k = resampleVarispeed(mono, ratio, srcSr);
    }

    return {
      pcm: pcm16k,
      sampleRate: targetSampleRate,
      duration: pcm16k.length / targetSampleRate,
    };
  }

  /* ── Step 3: Candidate Clustering, Confidence Tiers & 4-Stage Waterfall ─── */

  const CONFIRMED_SCORE_THRESHOLD = -7.5;
  const POSSIBLE_SCORE_THRESHOLD = -8.5;
  const ADJACENT_CONFIRMED_SCORE = -8.8;
  const DEFAULT_CONCURRENCY = 1;

  function normalizeTrackKey(artist, title) {
    const clean = (s) =>
      String(s || "")
        .toLowerCase()
        .normalize("NFKD")
        .replace(/[\u0300-\u036f]/g, "")
        .replace(/[^a-z0-9\s]/g, " ")
        .replace(/\s+/g, " ")
        .trim();
    const a = clean(artist);
    const t = clean(title);
    if (!a && !t) return "";
    return `${a}::${t}`;
  }

  function roundRate(rate) {
    return Math.round(rate * 1000) / 1000;
  }

  /**
   * Convert a probe rate (applied to restore recording back to studio 1.00x)
   * into the recording's detected pitch/speed offset relative to the original track.
   * Example: recording pitched -8.5% (0.915x) matches when probed at rate ~ 1.093 -> "-8.5%".
   * Example: club pitched +4.35% (1.0435x) matches when probed at rate ~ 0.958 -> "+4.4%".
   */
  function computeDetectedShift(rate, mode = "varispeed") {
    if (!Number.isFinite(rate) || rate <= 0 || Math.abs(rate - 1.0) < 0.015) {
      return { pct: 0, label: null, mode, probeRate: 1.0 };
    }
    const sourceFactor = 1.0 / rate;
    const pct = Math.round((sourceFactor - 1.0) * 1000) / 10; // 1 decimal place
    if (Math.abs(pct) < 1.0) {
      return { pct: 0, label: null, mode, probeRate: roundRate(rate) };
    }
    const sign = pct > 0 ? "+" : "";
    const absStr = Math.abs(pct) >= 10 ? pct.toFixed(0) : pct.toFixed(1);
    const pctText = `${sign}${absStr}%`;
    const label = mode === "atempo" ? `tempo ${pctText} (key-locked)` : `pitched ${pctText}`;
    return {
      pct,
      label,
      mode,
      probeRate: roundRate(rate),
    };
  }

  function tierRank(tier) {
    if (tier === "confirmed") return 3;
    if (tier === "possible") return 2;
    return 1;
  }

  class CandidateTracker {
    constructor() {
      this._byKey = new Map();
      this.probes = [];
    }

    recordProbe(probeMeta, result) {
      const matches = Array.isArray(result?.matches) ? result.matches : [];
      this.probes.push({
        ...probeMeta,
        matched: matches.length > 0,
        topScore: matches[0]?.score ?? null,
        topKey: matches[0] ? normalizeTrackKey(matches[0].artist, matches[0].title) : null,
        elapsedS: result?.elapsed_s ?? null,
      });

      const limit = Math.min(2, matches.length);
      for (let idx = 0; idx < limit; idx++) {
        const m = matches[idx];
        const key = normalizeTrackKey(m.artist, m.title);
        if (!key) continue;

        let entry = this._byKey.get(key);
        if (!entry) {
          entry = {
            key,
            track: { ...m },
            hits: [],
          };
          this._byKey.set(key, entry);
        }

        const numericScore = typeof m.score === "number" && Number.isFinite(m.score) ? m.score : -8.0;
        const hit = {
          probeId: probeMeta.id,
          stage: probeMeta.stage,
          windowRole: probeMeta.windowRole || "selection",
          windowStartSec: probeMeta.windowStartSec ?? 0,
          windowDurationSec: probeMeta.windowDurationSec ?? 15,
          rate: roundRate(probeMeta.rate ?? 1.0),
          mode: probeMeta.mode || "varispeed",
          safeEq: Boolean(probeMeta.safeEq),
          score: numericScore,
          hasNumericScore: typeof m.score === "number" && Number.isFinite(m.score),
          rankInProbe: idx,
          trackOffsetMs: typeof m.track_offset_ms === "number" ? m.track_offset_ms : null,
        };
        entry.hits.push(hit);

        // Keep richest metadata (prefer highest-scoring hit, backfill missing art/urls)
        const prevScore = typeof entry.track.score === "number" ? entry.track.score : -Infinity;
        if (numericScore > prevScore) {
          entry.track = {
            ...entry.track,
            ...m,
            thumbnail_url: m.thumbnail_url || entry.track.thumbnail_url || null,
            youtube_url: m.youtube_url || entry.track.youtube_url || null,
            youtube_id: m.youtube_id || entry.track.youtube_id || null,
            album: m.album || entry.track.album || null,
          };
        } else {
          if (!entry.track.thumbnail_url && m.thumbnail_url) entry.track.thumbnail_url = m.thumbnail_url;
          if (!entry.track.youtube_url && m.youtube_url) entry.track.youtube_url = m.youtube_url;
          if (!entry.track.youtube_id && m.youtube_id) entry.track.youtube_id = m.youtube_id;
          if (!entry.track.album && m.album) entry.track.album = m.album;
        }
      }
    }

    getLeaderboard() {
      const items = [];
      for (const entry of this._byKey.values()) {
        const sortedHits = [...entry.hits].sort((a, b) => {
          if (b.score !== a.score) return b.score - a.score;
          if (a.rankInProbe !== b.rankInProbe) return a.rankInProbe - b.rankInProbe;
          return Number(a.safeEq) - Number(b.safeEq);
        });
        const bestHit = sortedHits[0];
        const bestScore = bestHit.score;

        // Count distinct acoustic windows (separated by >= 5s or distinct roles at different times)
        const windowCenters = [];
        for (const h of sortedHits) {
          if (!windowCenters.some((t) => Math.abs(t - h.windowStartSec) < 5.0)) {
            windowCenters.push(h.windowStartSec);
          }
        }
        const distinctWindows = windowCenters.length;

        // Detect bell-curve peak across adjacent rates (same mode)
        const sameModeRates = Array.from(
          new Set(sortedHits.filter((h) => h.mode === bestHit.mode).map((h) => h.rate))
        ).sort((a, b) => a - b);
        let hasAdjacentRates = false;
        for (let i = 1; i < sameModeRates.length; i++) {
          const gap = sameModeRates[i] - sameModeRates[i - 1];
          if (gap >= 0.005 && gap <= 0.045) {
            hasAdjacentRates = true;
            break;
          }
        }

        // Refine peak rate using score-weighted average of hits within +/-0.025 of bestHit.rate
        let weightedRateSum = 0;
        let weightSum = 0;
        for (const h of sortedHits) {
          if (h.mode === bestHit.mode && Math.abs(h.rate - bestHit.rate) <= 0.025) {
            const w = Math.exp(Math.max(-6, (h.score - bestScore) * 1.5));
            weightedRateSum += h.rate * w;
            weightSum += w;
          }
        }
        const peakRate = weightSum > 0 ? roundRate(weightedRateSum / weightSum) : bestHit.rate;
        const shift = computeDetectedShift(peakRate, bestHit.mode);

        // Classify confidence tier
        let tier = "weak";
        if (
          bestScore >= CONFIRMED_SCORE_THRESHOLD ||
          distinctWindows >= 2 ||
          (hasAdjacentRates && bestScore >= ADJACENT_CONFIRMED_SCORE)
        ) {
          tier = "confirmed";
        } else if (bestScore >= POSSIBLE_SCORE_THRESHOLD || sortedHits.length >= 2) {
          tier = "possible";
        }

        items.push({
          key: entry.key,
          track: { ...entry.track, score: bestHit.hasNumericScore ? bestScore : entry.track.score },
          tier,
          bestScore,
          bestHit,
          peakRate,
          shift,
          hitCount: sortedHits.length,
          distinctWindows,
          hasAdjacentRates,
          ratesMatched: sameModeRates,
          hits: sortedHits,
        });
      }

      items.sort((a, b) => {
        const td = tierRank(b.tier) - tierRank(a.tier);
        if (td !== 0) return td;
        // Multi-window confirmation wins ties/close calls over single-window hits (vocal-sample remix guard)
        const aMulti = a.distinctWindows >= 2 ? 1 : 0;
        const bMulti = b.distinctWindows >= 2 ? 1 : 0;
        if (aMulti !== bMulti && Math.abs(a.bestScore - b.bestScore) < 1.2) {
          return bMulti - aMulti;
        }
        if (b.bestScore !== a.bestScore) return b.bestScore - a.bestScore;
        return b.hitCount - a.hitCount;
      });

      return items;
    }

    getBestCandidate() {
      const board = this.getLeaderboard();
      return board.length > 0 ? board[0] : null;
    }

    hasConfirmed(requireMultiWindow = false) {
      const top = this.getBestCandidate();
      if (!top || top.tier !== "confirmed") return false;
      if (requireMultiWindow && top.distinctWindows < 2) return false;
      return true;
    }
  }

  function makeAbortError() {
    const err = new Error("deep search cancelled");
    err.name = "AbortError";
    return err;
  }

  function checkAborted(signal) {
    if (signal && signal.aborted) {
      throw makeAbortError();
    }
  }

  function windowsOverlapHeavy(aStart, aDur, bStart, bDur) {
    const start = Math.max(aStart, bStart);
    const end = Math.min(aStart + aDur, bStart + bDur);
    const overlap = Math.max(0, end - start);
    const minDur = Math.max(0.5, Math.min(aDur, bDur));
    return overlap / minDur >= 0.78;
  }

  function chunkRates(rates, size) {
    const step = Math.max(1, size);
    const out = [];
    for (let i = 0; i < rates.length; i += step) {
      out.push(rates.slice(i, i + step));
    }
    return out;
  }

  /**
   * Create a reusable Deep Search engine session bound to a decoded 16 kHz mono PCM buffer.
   * Supports running Stage 0-2 (`runBaseSearch`) and then optionally Stage 3 (`runExtendedSearch`)
   * on the exact same decoded PCM buffer and CandidateTracker without re-decoding audio.
   */
  function createDeepSearchSession({
    pcm,
    sampleRate = SAMPLE_RATE,
    offsetSeconds = 0,
    selectionStartSec = 0,
    selectionDurationSec = 15,
    apiBase = "",
    fetchFn = null,
    ffmpegEncodePcm = null,
    recognizeProbe = null,
    concurrency = DEFAULT_CONCURRENCY,
  }) {
    const doFetch = fetchFn || (typeof fetch === "function" ? fetch.bind(root) : null);
    const totalSec = pcm.length / sampleRate;
    const analysis = selectWindows(pcm, sampleRate, offsetSeconds);
    const wClean = analysis.windows.find((w) => w.role === "clean") || {
      relStartSec: 0,
      startSec: offsetSeconds,
      durationSec: Math.min(15, totalSec),
      role: "clean",
      label: "cleanest",
    };
    const wActive = analysis.windows.find((w) => w.role === "active") || null;
    const wAlt = analysis.windows.find((w) => w.role === "alt") || null;

    const tracker = new CandidateTracker();
    const seenProbeKeys = new Set();

    let sessionToken = null;
    let maxProbes = 16;
    let remainingProbes = 16;
    let extendedProbesAllowance = 8;
    let probesUsed = 0;
    let extendedUsed = false;
    let nextProbeId = 1;
    let budgetExhausted = false;
    let lastError = null;
    let currentStage = 0;

    function probeSignature(spec) {
      const s = Math.round((spec.relStartSec || 0) * 2) / 2;
      const r = roundRate(spec.rate ?? 1.0);
      return `${spec.mode || "varispeed"}|${s}|${r}|${spec.safeEq ? 1 : 0}`;
    }

    async function startBackendSession(signal) {
      if (recognizeProbe) {
        // Test/custom transport mode: caller handles probes directly
        return;
      }
      if (!doFetch) throw new Error("fetch is unavailable");
      const resp = await doFetch(`${apiBase}/api/deep/start`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
        signal,
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok) {
        const err = new Error(data.error || `failed to start deep search (${resp.status})`);
        err.status = resp.status;
        err.retryAfter = Number(resp.headers?.get?.("Retry-After") || "0") || 0;
        throw err;
      }
      sessionToken = data.token;
      maxProbes = Number(data.max_probes) || 16;
      remainingProbes = Number(data.remaining ?? maxProbes);
      extendedProbesAllowance = Number(data.extended_probes ?? 8);
    }

    async function extendBackendSession(signal) {
      if (extendedUsed) {
        throw new Error("extended search already used for this session");
      }
      if (recognizeProbe) {
        extendedUsed = true;
        maxProbes += extendedProbesAllowance;
        remainingProbes += extendedProbesAllowance;
        budgetExhausted = false;
        return;
      }
      if (!sessionToken) {
        throw new Error("deep search session expired — start a new deep search");
      }
      const resp = await doFetch(`${apiBase}/api/deep/extend`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Deep-Session": sessionToken,
        },
        body: JSON.stringify({ token: sessionToken }),
        signal,
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok) {
        const err = new Error(data.error || `could not extend deep search (${resp.status})`);
        err.status = resp.status;
        throw err;
      }
      extendedUsed = true;
      maxProbes = Number(data.max_probes) || maxProbes + extendedProbesAllowance;
      remainingProbes = Number(data.remaining ?? remainingProbes + extendedProbesAllowance);
      budgetExhausted = false;
    }

    function emitProgress(onProgress, extra = {}) {
      if (typeof onProgress !== "function") return;
      const leaderboard = tracker.getLeaderboard();
      onProgress({
        stage: currentStage,
        probesUsed,
        maxProbes,
        remainingProbes,
        windows: analysis.windows,
        leaderboard,
        bestCandidate: leaderboard[0] || null,
        budgetExhausted,
        ...extra,
      });
    }

    async function executeProbe(spec, { signal, onProgress } = {}) {
      checkAborted(signal);
      const sig = probeSignature(spec);
      if (seenProbeKeys.has(sig)) return null;
      if (remainingProbes <= 0 || budgetExhausted) {
        budgetExhausted = true;
        return null;
      }
      seenProbeKeys.add(sig);

      const probeId = nextProbeId++;
      const rate = roundRate(spec.rate ?? 1.0);
      const mode = spec.mode || "varispeed";
      const safeEq = Boolean(spec.safeEq);
      const relStartSec = Math.max(0, Math.min(Math.max(0, totalSec - 1), spec.relStartSec ?? 0));
      const durationSec = Math.min(spec.durationSec ?? 15, Math.max(1, totalSec - relStartSec));
      const windowStartSec = Math.round((offsetSeconds + relStartSec) * 100) / 100;

      const probeMeta = {
        id: probeId,
        stage: spec.stage ?? currentStage,
        label: spec.label || `${spec.windowRole || "clip"} ${rate.toFixed(2)}x`,
        windowRole: spec.windowRole || "selection",
        relStartSec,
        windowStartSec,
        windowDurationSec: Math.round(durationSec * 100) / 100,
        rate,
        mode,
        safeEq,
      };

      emitProgress(onProgress, { activeProbe: probeMeta, statusText: probeMeta.label });

      let result;
      if (recognizeProbe) {
        // Custom/test transport: reserve 1 probe from local budget
        remainingProbes = Math.max(0, remainingProbes - 1);
        probesUsed++;
        result = await recognizeProbe(probeMeta, { pcm, sampleRate, signal });
      } else {
        // Prepare PCM & encode Ogg Opus client-side
        let probePcm;
        let af = "";
        if (mode === "atempo") {
          probePcm = prepareProbePcm(pcm, sampleRate, {
            relStartSec,
            durationSec: rate > 1.0 ? Math.min(20, durationSec * rate) : durationSec,
            rate: 1.0,
            safeEq,
          });
          af = `atempo=${rate.toFixed(3)}`;
        } else {
          probePcm = prepareProbePcm(pcm, sampleRate, {
            relStartSec,
            durationSec,
            rate,
            safeEq,
          });
        }
        checkAborted(signal);
        const { bytes } = await encodePcmToOggOpus(probePcm, sampleRate, {
          af,
          ffmpegEncodePcm,
        });
        checkAborted(signal);

        const resp = await doFetch(`${apiBase}/api/recognize-opus`, {
          method: "POST",
          headers: {
            "Content-Type": "audio/ogg",
            "X-Deep-Session": sessionToken,
          },
          body: bytes,
          signal,
        });
        const data = await resp.json().catch(() => ({}));
        if (resp.status === 429) {
          budgetExhausted = true;
          remainingProbes = 0;
          lastError = data.error || "deep search probe budget exhausted";
          emitProgress(onProgress, { activeProbe: null, statusText: lastError });
          return null;
        }
        if (!resp.ok) {
          throw new Error(data.error || `probe failed (${resp.status})`);
        }
        probesUsed++;
        if (typeof data.deep_remaining === "number") {
          remainingProbes = data.deep_remaining;
        } else {
          remainingProbes = Math.max(0, remainingProbes - 1);
        }
        result = data;
      }

      tracker.recordProbe(probeMeta, result);
      emitProgress(onProgress, { lastProbe: probeMeta, lastResult: result });
      return { probeMeta, result };
    }

    async function runBatch(specs, { signal, onProgress, maxInFlight = concurrency, stopOnConfirmed = false } = {}) {
      const queue = specs.filter((s) => !seenProbeKeys.has(probeSignature(s)));
      const outputs = [];
      let cursor = 0;

      async function worker() {
        while (cursor < queue.length) {
          checkAborted(signal);
          if (remainingProbes <= 0 || budgetExhausted) return;
          if (stopOnConfirmed && tracker.hasConfirmed(false)) return;
          const item = queue[cursor++];
          const out = await executeProbe(item, { signal, onProgress });
          if (out) outputs.push(out);
        }
      }

      const count = Math.max(1, Math.min(maxInFlight, queue.length));
      const runners = [];
      for (let i = 0; i < count; i++) runners.push(worker());
      await Promise.all(runners);
      return outputs;
    }

    /**
     * Auto-zoom around a hit rate (`r +/- 0.02`) on its window and cross-verify
     * on a second distinct acoustic window (`W_active` or `W_alt`) if available.
     */
    async function zoomAndVerify(hitRate, hitWindow, stageNum, { signal, onProgress, mode = "varispeed" } = {}) {
      const zoomSpecs = [];
      if (mode === "varispeed" && hitRate >= 0.7 && hitRate <= 1.4) {
        const rMinus = roundRate(hitRate - 0.02);
        const rPlus = roundRate(hitRate + 0.02);
        if (rMinus >= 0.7 && Math.abs(rMinus - 1.0) > 0.005) {
          zoomSpecs.push({
            stage: stageNum,
            windowRole: hitWindow.role,
            relStartSec: hitWindow.relStartSec,
            durationSec: hitWindow.durationSec,
            rate: rMinus,
            mode,
            safeEq: false,
            label: `zooming ${rMinus.toFixed(2)}x on ${hitWindow.label}`,
          });
        }
        if (rPlus <= 1.4 && Math.abs(rPlus - 1.0) > 0.005) {
          zoomSpecs.push({
            stage: stageNum,
            windowRole: hitWindow.role,
            relStartSec: hitWindow.relStartSec,
            durationSec: hitWindow.durationSec,
            rate: rPlus,
            mode,
            safeEq: false,
            label: `zooming ${rPlus.toFixed(2)}x on ${hitWindow.label}`,
          });
        }
      }

      if (zoomSpecs.length > 0 && remainingProbes > 0) {
        await runBatch(zoomSpecs, { signal, onProgress, maxInFlight: Math.min(2, concurrency) });
      }

      // Cross-verify the strongest rate near hitRate on a second distinct acoustic window
      const board = tracker.getLeaderboard();
      const matchedNear = board.find((c) =>
        c.hits.some((h) => h.mode === mode && Math.abs(h.rate - hitRate) <= 0.025)
      );
      const verifyRate = matchedNear ? matchedNear.peakRate : hitRate;
      const altWindow =
        hitWindow.role === "clean"
          ? (wActive || wAlt)
          : (wClean || wAlt);

      if (altWindow && remainingProbes > 0 && (!matchedNear || matchedNear.distinctWindows < 2)) {
        await executeProbe(
          {
            stage: stageNum,
            windowRole: altWindow.role,
            relStartSec: altWindow.relStartSec,
            durationSec: altWindow.durationSec,
            rate: verifyRate,
            mode,
            safeEq: false,
            label: `verifying ${verifyRate.toFixed(2)}x on ${altWindow.label}`,
          },
          { signal, onProgress }
        );
      }
    }

    function buildSummary({ cancelled = false } = {}) {
      const leaderboard = tracker.getLeaderboard();
      const confirmed = leaderboard.filter((c) => c.tier === "confirmed");
      const possible = leaderboard.filter((c) => c.tier === "possible");
      const weak = leaderboard.filter((c) => c.tier === "weak");
      return {
        matched: confirmed.length > 0 || possible.length > 0,
        bestCandidate: leaderboard[0] || null,
        leaderboard,
        confirmed,
        possible,
        weak,
        windows: analysis.windows,
        probesUsed,
        maxProbes,
        remainingProbes,
        extendedUsed,
        canExtend: !extendedUsed && !cancelled && extendedProbesAllowance > 0 && confirmed.length === 0,
        budgetExhausted,
        cancelled,
        lastError,
        probes: tracker.probes,
      };
    }

    /**
     * Run Stages 0 -> 1 -> 2 progressive waterfall.
     */
    async function runBaseSearch({ signal, onProgress } = {}) {
      checkAborted(signal);
      await startBackendSession(signal);
      emitProgress(onProgress, { statusText: "analyzing audio windows" });

      // ── Stage 0: User selection baseline at 1.00x (1 probe) ──
      currentStage = 0;
      const selRelStart = Math.max(0, Math.min(Math.max(0, totalSec - 1), selectionStartSec - offsetSeconds));
      const selDur = Math.min(Math.max(3, selectionDurationSec), Math.max(1, totalSec - selRelStart));
      await executeProbe(
        {
          stage: 0,
          windowRole: "selection",
          relStartSec: selRelStart,
          durationSec: selDur,
          rate: 1.0,
          mode: "varispeed",
          safeEq: false,
          label: "stage 0 · selected clip (1.00x)",
        },
        { signal, onProgress }
      );

      if (tracker.hasConfirmed(false)) {
        return buildSummary();
      }

      // ── Stage 1: Acoustic window selection + fingerprint-safe EQ (2-3 probes) ──
      currentStage = 1;
      const stage1Specs = [];
      if (!windowsOverlapHeavy(selRelStart, selDur, wClean.relStartSec, wClean.durationSec)) {
        stage1Specs.push({
          stage: 1,
          windowRole: wClean.role,
          relStartSec: wClean.relStartSec,
          durationSec: wClean.durationSec,
          rate: 1.0,
          mode: "varispeed",
          safeEq: false,
          label: "stage 1 · cleanest window (1.00x)",
        });
      }
      if (wActive && !windowsOverlapHeavy(selRelStart, selDur, wActive.relStartSec, wActive.durationSec)) {
        stage1Specs.push({
          stage: 1,
          windowRole: wActive.role,
          relStartSec: wActive.relStartSec,
          durationSec: wActive.durationSec,
          rate: 1.0,
          mode: "varispeed",
          safeEq: false,
          label: "stage 1 · most active window (1.00x)",
        });
      }
      stage1Specs.push({
        stage: 1,
        windowRole: wClean.role,
        relStartSec: wClean.relStartSec,
        durationSec: wClean.durationSec,
        rate: 1.0,
        mode: "varispeed",
        safeEq: true,
        label: "stage 1 · cleanest window + safe EQ",
      });

      await runBatch(stage1Specs, { signal, onProgress, maxInFlight: concurrency, stopOnConfirmed: true });

      if (tracker.hasConfirmed(false)) {
        return buildSummary();
      }

      // ── Stage 2: Outward coupled varispeed sweep (waves scaled to concurrency) + auto-zoom + verify ──
      currentStage = 2;
      const waveSize = Math.max(3, concurrency);
      const waves = chunkRates([1.04, 0.96, 1.08, 0.92, 1.12, 0.88], waveSize);

      for (const wave of waves) {
        checkAborted(signal);
        if (remainingProbes <= 0 || budgetExhausted) break;
        const waveSpecs = wave.map((r) => ({
          stage: 2,
          windowRole: wClean.role,
          relStartSec: wClean.relStartSec,
          durationSec: wClean.durationSec,
          rate: r,
          mode: "varispeed",
          safeEq: false,
          label: `stage 2 · varispeed ${r.toFixed(2)}x (${wClean.label})`,
        }));
        const results = await runBatch(waveSpecs, { signal, onProgress, maxInFlight: concurrency });
        const hits = results
          .filter((r) => r.result?.matched && r.result.matches?.length > 0)
          .sort((a, b) => (b.result.matches[0]?.score ?? -99) - (a.result.matches[0]?.score ?? -99));
        if (hits.length > 0) {
          await zoomAndVerify(hits[0].probeMeta.rate, wClean, 2, { signal, onProgress });
          if (tracker.hasConfirmed(false)) {
            return buildSummary();
          }
        }
      }

      // If W_clean varispeed missed and W_active exists with budget left, probe core DJ rates on W_active
      if (!tracker.hasConfirmed(false) && wActive && remainingProbes >= 2 && !budgetExhausted) {
        const activeRates = remainingProbes >= 5 ? [1.04, 0.96, 1.08, 0.92] : [1.04, 0.96];
        const activeSpecs = activeRates.map((r) => ({
          stage: 2,
          windowRole: wActive.role,
          relStartSec: wActive.relStartSec,
          durationSec: wActive.durationSec,
          rate: r,
          mode: "varispeed",
          safeEq: false,
          label: `stage 2 · varispeed ${r.toFixed(2)}x (${wActive.label})`,
        }));
        const results = await runBatch(activeSpecs, { signal, onProgress, maxInFlight: concurrency });
        const hits = results
          .filter((r) => r.result?.matched && r.result.matches?.length > 0)
          .sort((a, b) => (b.result.matches[0]?.score ?? -99) - (a.result.matches[0]?.score ?? -99));
        if (hits.length > 0 && remainingProbes > 0) {
          await zoomAndVerify(hits[0].probeMeta.rate, wActive, 2, { signal, onProgress });
        }
      }

      return buildSummary();
    }

    /**
     * Opt-in Stage 3 extended search:
     *  - 33 1/3 <-> 45 RPM extremes (0.74, 1.35)
     *  - Slowed+reverb / nightcore (0.80, 0.84, 1.18, 1.25)
     *  - Key-locked CDJ Master Tempo via ffmpeg `atempo` (0.96, 1.04, 0.92, 1.08)
     */
    async function runExtendedSearch({ signal, onProgress } = {}) {
      checkAborted(signal);
      await extendBackendSession(signal);
      currentStage = 3;
      emitProgress(onProgress, { statusText: "stage 3 · starting extended search" });

      // Extreme varispeed (33/45 RPM + slowed/nightcore) ordered for maximum coverage
      const extremeWaves = chunkRates([0.80, 1.20, 0.74, 0.84, 1.35, 1.25], Math.max(3, concurrency));

      for (const wave of extremeWaves) {
        checkAborted(signal);
        if (remainingProbes <= 0 || budgetExhausted) break;
        const specs = wave.map((r) => ({
          stage: 3,
          windowRole: wClean.role,
          relStartSec: wClean.relStartSec,
          durationSec: wClean.durationSec,
          rate: r,
          mode: "varispeed",
          safeEq: false,
          label: `stage 3 · extended ${r.toFixed(2)}x`,
        }));
        const results = await runBatch(specs, { signal, onProgress, maxInFlight: concurrency });
        const hits = results
          .filter((r) => r.result?.matched && r.result.matches?.length > 0)
          .sort((a, b) => (b.result.matches[0]?.score ?? -99) - (a.result.matches[0]?.score ?? -99));
        if (hits.length > 0) {
          await zoomAndVerify(hits[0].probeMeta.rate, wClean, 3, { signal, onProgress });
          if (tracker.hasConfirmed(false)) {
            return buildSummary();
          }
        }
      }

      // Wave 3: CDJ Master Tempo / Key Lock (`atempo` via ffmpeg-worker, serialized)
      if (!tracker.hasConfirmed(false) && remainingProbes > 0 && !budgetExhausted) {
        const atempoRates = [0.96, 1.04, 0.92, 1.08];
        for (const r of atempoRates) {
          checkAborted(signal);
          if (remainingProbes <= 0 || budgetExhausted) break;
          const out = await executeProbe(
            {
              stage: 3,
              windowRole: wClean.role,
              relStartSec: wClean.relStartSec,
              durationSec: wClean.durationSec,
              rate: r,
              mode: "atempo",
              safeEq: false,
              label: `stage 3 · key-locked tempo ${r.toFixed(2)}x`,
            },
            { signal, onProgress }
          );
          if (out?.result?.matched && out.result.matches?.length > 0) {
            if (wActive && remainingProbes > 0) {
              await zoomAndVerify(r, wClean, 3, { signal, onProgress, mode: "atempo" });
            }
            if (tracker.hasConfirmed(false)) {
              return buildSummary();
            }
          }
        }
      }

      return buildSummary();
    }

    return {
      windows: analysis.windows,
      tracker,
      runBaseSearch,
      runExtendedSearch,
      getSummary: buildSummary,
    };
  }

  /* ── Export Namespace ───────────────────────────────────────────────────── */

  const api = {
    SAMPLE_RATE,
    OPUS_BITRATE,
    MAX_PUBLIC_OPUS_BYTES,
    CONFIRMED_SCORE_THRESHOLD,
    POSSIBLE_SCORE_THRESHOLD,
    computeAnalysisSpan,
    createBiquad,
    applyBiquad,
    applyBand,
    selectWindows,
    extractPcmWindow,
    resampleVarispeed,
    applySafeEq,
    prepareProbePcm,
    resolveWebCodecsOpusConfig,
    encodePcmToOggOpus,
    decodeAudioBufferToMono16k,
    normalizeTrackKey,
    computeDetectedShift,
    CandidateTracker,
    createDeepSearchSession,
  };

  root.AudentifyDeepSearch = api;
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : self);
