/**
 * audentify — Pure-JS, zero-WASM Deep Search engine for browser extensions.
 *
 * Operates on the already-captured 16 kHz mono tab-audio PCM buffer held in RAM:
 *  - Stage 1: Fingerprint-safe EQ + loudness normalization at 1.00x
 *  - Stage 2: Coupled varispeed sweep (±4% to ±12%) with ±2% auto-zoom on hit
 *  - Stage 3 (opt-in): Extreme varispeed sweep (slowed/reverb, nightcore, 33⅓↔45 RPM)
 *
 * Uses WebCodecs AudioEncoder + OggOpusMuxer (via caller-supplied encodePcm callback
 * so Chromium can delegate encoding to offscreen.html and Firefox encodes directly).
 */

export const SAMPLE_RATE = 16000;
export const CONFIRMED_SCORE_THRESHOLD = -7.5;
export const ADJACENT_CONFIRMED_SCORE = -8.75;
export const POSSIBLE_SCORE_THRESHOLD = -9.5;

const MAX_PUBLIC_OPUS_BYTES = 245760;
const OPUS_BITRATE = 32000;
const OPUS_FRAME_SAMPLES = 320; // 20ms @ 16 kHz

export function uint8ToBase64(bytes) {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export function base64ToUint8(b64) {
  const binary = atob(b64);
  const len = binary.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function float32ToPcm16Base64(pcm) {
  const i16 = new Int16Array(pcm.length);
  for (let i = 0; i < pcm.length; i++) {
    let v = pcm[i];
    if (v > 1) v = 1;
    else if (v < -1) v = -1;
    i16[i] = v < 0 ? Math.round(v * 32768) : Math.round(v * 32767);
  }
  return uint8ToBase64(new Uint8Array(i16.buffer));
}

export function pcm16Base64ToFloat32(b64) {
  const bytes = base64ToUint8(b64);
  const sampleCount = bytes.byteLength >> 1;
  const view = new DataView(bytes.buffer, bytes.byteOffset, sampleCount * 2);
  const out = new Float32Array(sampleCount);
  for (let i = 0; i < sampleCount; i++) {
    out[i] = view.getInt16(i * 2, true) / 32768;
  }
  return out;
}

function createAbortError() {
  try {
    return new DOMException("Aborted", "AbortError");
  } catch {
    const err = new Error("Aborted");
    err.name = "AbortError";
    return err;
  }
}

function checkAborted(signal) {
  if (signal && signal.aborted) throw createAbortError();
}

function roundRate(rate) {
  return Math.round(rate * 1000) / 1000;
}

export function normalizeTrackKey(artist, title) {
  const clean = (s) =>
    String(s || "")
      .toLowerCase()
      .replace(/\([^)]*\)/g, " ")
      .replace(/\[[^\]]*\]/g, " ")
      .replace(/[^a-z0-9]+/g, " ")
      .trim();
  const a = clean(artist);
  const t = clean(title);
  if (!a && !t) return "";
  return `${a}::${t}`;
}

export function computeDetectedShift(rate, mode = "varispeed") {
  if (!Number.isFinite(rate) || rate <= 0 || Math.abs(rate - 1.0) < 0.015) {
    return { pct: 0, label: null, mode, probeRate: 1.0 };
  }
  const sourceFactor = 1.0 / rate;
  const pct = Math.round((sourceFactor - 1.0) * 1000) / 10;
  if (Math.abs(pct) < 1.0) {
    return { pct: 0, label: null, mode, probeRate: roundRate(rate) };
  }
  const sign = pct > 0 ? "+" : "";
  const absStr = Math.abs(pct) >= 10 ? pct.toFixed(0) : pct.toFixed(1);
  const pctText = `${sign}${absStr}%`;
  return {
    pct,
    label: `pitched ${pctText}`,
    mode,
    probeRate: roundRate(rate),
  };
}

// --- Pure-JS DSP (RBJ biquads, safe EQ, Catmull-Rom varispeed) ---

export function createBiquad(type, freq, sampleRate, Q = 0.70710678) {
  const w0 = (2 * Math.PI * Math.max(10, Math.min(freq, sampleRate * 0.49))) / sampleRate;
  const cosW0 = Math.cos(w0);
  const sinW0 = Math.sin(w0);
  const alpha = sinW0 / (2 * Math.max(0.1, Q));

  let b0, b1, b2, a0, a1, a2;
  if (type === "highpass") {
    b0 = (1 + cosW0) / 2;
    b1 = -(1 + cosW0);
    b2 = (1 + cosW0) / 2;
    a0 = 1 + alpha;
    a1 = -2 * cosW0;
    a2 = 1 - alpha;
  } else {
    b0 = (1 - cosW0) / 2;
    b1 = 1 - cosW0;
    b2 = (1 - cosW0) / 2;
    a0 = 1 + alpha;
    a1 = -2 * cosW0;
    a2 = 1 - alpha;
  }
  return {
    b0: b0 / a0,
    b1: b1 / a0,
    b2: b2 / a0,
    a1: a1 / a0,
    a2: a2 / a0,
  };
}

export function applyBiquad(pcm, c) {
  const out = new Float32Array(pcm.length);
  let x1 = 0;
  let x2 = 0;
  let y1 = 0;
  let y2 = 0;
  const { b0, b1, b2, a1, a2 } = c;
  for (let i = 0; i < pcm.length; i++) {
    const x0 = pcm[i];
    const y0 = b0 * x0 + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
    out[i] = y0;
    x2 = x1;
    x1 = x0;
    y2 = y1;
    y1 = y0;
  }
  return out;
}

export function applySafeEq(pcm, sampleRate = SAMPLE_RATE) {
  if (!pcm || pcm.length === 0) return new Float32Array(0);
  const hp = createBiquad("highpass", 120, sampleRate, 0.70710678);
  const lp = createBiquad("lowpass", Math.min(7600, sampleRate * 0.475), sampleRate, 0.70710678);
  const filtered = applyBiquad(applyBiquad(pcm, hp), lp);

  let sumSq = 0;
  for (let i = 0; i < filtered.length; i++) {
    const v = filtered[i];
    sumSq += v * v;
  }
  const rms = Math.sqrt(sumSq / filtered.length);
  if (rms < 1e-6) return filtered;

  const targetRms = 0.16;
  const gain = Math.min(8.0, Math.max(0.25, targetRms / rms));
  for (let i = 0; i < filtered.length; i++) {
    let v = filtered[i] * gain;
    if (v > 0.92) v = 0.92 + 0.08 * Math.tanh((v - 0.92) / 0.08);
    else if (v < -0.92) v = -0.92 - 0.08 * Math.tanh((-v - 0.92) / 0.08);
    filtered[i] = v;
  }
  return filtered;
}

export function resampleVarispeed(pcm, rate, sampleRate = SAMPLE_RATE) {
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

export function prepareProbePcm(pcm, sampleRate = SAMPLE_RATE, { rate = 1.0, safeEq = false, maxOutSec = 20 } = {}) {
  let processed = resampleVarispeed(pcm, rate, sampleRate);
  if (safeEq) {
    processed = applySafeEq(processed, sampleRate);
  }
  const maxSamples = Math.round(maxOutSec * sampleRate);
  if (processed.length > maxSamples) {
    return processed.subarray(0, maxSamples);
  }
  return processed;
}

/**
 * Encode 16 kHz mono Float32Array PCM to Ogg Opus using WebCodecs AudioEncoder + OggOpusMuxer.
 */
export async function encodePcmViaWebCodecs(pcm, sampleRate = SAMPLE_RATE, MuxerClass) {
  if (typeof AudioEncoder === "undefined" || typeof AudioData === "undefined") {
    throw new Error("WebCodecs AudioEncoder is unavailable");
  }
  if (!MuxerClass) {
    throw new Error("OggOpusMuxer is unavailable");
  }

  const preferredConfig = {
    codec: "opus",
    sampleRate,
    numberOfChannels: 1,
    bitrate: OPUS_BITRATE,
    opus: {
      application: "audio",
      frameDuration: 20000,
    },
  };
  let config = preferredConfig;
  try {
    const sup = await AudioEncoder.isConfigSupported(preferredConfig);
    if (!sup?.supported) {
      config = {
        codec: "opus",
        sampleRate,
        numberOfChannels: 1,
        bitrate: OPUS_BITRATE,
      };
      const sup2 = await AudioEncoder.isConfigSupported(config);
      if (!sup2?.supported) {
        throw new Error("Opus WebCodecs encoding unsupported");
      }
    }
  } catch (err) {
    if (err?.message === "Opus WebCodecs encoding unsupported") throw err;
    config = { codec: "opus", sampleRate, numberOfChannels: 1, bitrate: OPUS_BITRATE };
  }

  const muxer = new MuxerClass({
    channels: 1,
    inputSampleRate: sampleRate,
    preSkip: 312,
    vendor: "audentify",
  });

  let encodeError = null;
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
      encodeError = err || new Error("AudioEncoder failed");
    },
  });

  try {
    encoder.configure(config);
    let tsUs = 0;
    const total = pcm.length;
    for (let offset = 0; offset < total; offset += OPUS_FRAME_SAMPLES) {
      if (encodeError) throw encodeError;
      const end = Math.min(total, offset + OPUS_FRAME_SAMPLES);
      let frame;
      if (end - offset === OPUS_FRAME_SAMPLES) {
        frame = pcm.subarray(offset, end);
      } else {
        frame = new Float32Array(OPUS_FRAME_SAMPLES);
        frame.set(pcm.subarray(offset, end));
      }
      const data = new AudioData({
        format: "f32",
        sampleRate,
        numberOfFrames: OPUS_FRAME_SAMPLES,
        numberOfChannels: 1,
        timestamp: tsUs,
        data: frame,
      });
      tsUs += Math.round((OPUS_FRAME_SAMPLES * 1_000_000) / sampleRate);
      encoder.encode(data);
      data.close();
    }
    await encoder.flush();
    if (encodeError) throw encodeError;
  } finally {
    try {
      if (encoder.state !== "closed") encoder.close();
    } catch {}
  }

  const oggBytes = muxer.snapshot(MAX_PUBLIC_OPUS_BYTES);
  if (!oggBytes || oggBytes.byteLength < 64) {
    throw new Error("Ogg Opus encoding produced empty output");
  }
  return oggBytes;
}

// --- Candidate Tracker ---

function tierRank(tier) {
  if (tier === "confirmed") return 3;
  if (tier === "possible") return 2;
  return 1;
}

export class CandidateTracker {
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
    });

    const limit = Math.min(2, matches.length);
    for (let idx = 0; idx < limit; idx++) {
      const m = matches[idx];
      const key = normalizeTrackKey(m.artist, m.title);
      if (!key) continue;

      let entry = this._byKey.get(key);
      if (!entry) {
        entry = { key, track: { ...m }, hits: [] };
        this._byKey.set(key, entry);
      }

      const numericScore = typeof m.score === "number" && Number.isFinite(m.score) ? m.score : -8.0;
      const hit = {
        probeId: probeMeta.id,
        stage: probeMeta.stage,
        rate: probeMeta.rate,
        safeEq: Boolean(probeMeta.safeEq),
        score: numericScore,
        hasNumericScore: typeof m.score === "number" && Number.isFinite(m.score),
        rank: idx,
      };
      entry.hits.push(hit);

      const bestSoFar = entry.hits.reduce((a, b) => (b.score > a.score ? b : a), hit);
      if (bestSoFar === hit) {
        entry.track = {
          ...entry.track,
          ...m,
          thumbnail_url: m.thumbnail_url || entry.track.thumbnail_url || null,
          youtube_id: m.youtube_id || entry.track.youtube_id || null,
          youtube_url: m.youtube_url || entry.track.youtube_url || null,
          album: m.album || entry.track.album || null,
        };
      }
    }
  }

  getLeaderboard() {
    const items = [];
    for (const entry of this._byKey.values()) {
      const sortedHits = entry.hits.slice().sort((a, b) => b.score - a.score);
      const bestHit = sortedHits[0];
      const bestScore = bestHit.score;

      const distinctRates = Array.from(new Set(sortedHits.map((h) => h.rate))).sort((a, b) => a - b);
      let hasAdjacentRates = false;
      for (let i = 1; i < distinctRates.length; i++) {
        const gap = distinctRates[i] - distinctRates[i - 1];
        if (gap >= 0.005 && gap <= 0.045) {
          hasAdjacentRates = true;
          break;
        }
      }

      let weightedRateSum = 0;
      let weightSum = 0;
      for (const h of sortedHits) {
        if (Math.abs(h.rate - bestHit.rate) <= 0.025) {
          const w = Math.exp(Math.max(-6, (h.score - bestScore) * 1.5));
          weightedRateSum += h.rate * w;
          weightSum += w;
        }
      }
      const peakRate = weightSum > 0 ? roundRate(weightedRateSum / weightSum) : bestHit.rate;
      const shift = computeDetectedShift(peakRate, "varispeed");

      let tier = "weak";
      if (
        bestScore >= CONFIRMED_SCORE_THRESHOLD ||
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
        hasAdjacentRates,
        ratesMatched: distinctRates,
        hits: sortedHits,
      });
    }

    items.sort((a, b) => {
      const td = tierRank(b.tier) - tierRank(a.tier);
      if (td !== 0) return td;
      if (b.bestScore !== a.bestScore) return b.bestScore - a.bestScore;
      return b.hitCount - a.hitCount;
    });

    return items;
  }

  getBestCandidate() {
    const board = this.getLeaderboard();
    return board.length > 0 ? board[0] : null;
  }

  hasConfirmed() {
    const top = this.getBestCandidate();
    return Boolean(top && top.tier === "confirmed");
  }
}

// --- Tab-capture Deep Search Waterfall ---

export function createExtensionDeepSearchSession({
  pcm,
  sampleRate = SAMPLE_RATE,
  apiBase = "",
  concurrency = 1,
  encodePcm,
  fetchFn = null,
  recognizeProbe = null,
} = {}) {
  if (!pcm || pcm.length < sampleRate * 2) {
    throw new Error("captured audio is too short for deep search");
  }

  const normalizedBase = String(apiBase || "").replace(/\/+$/, "");
  const doFetch = fetchFn || (typeof fetch === "function" ? fetch.bind(globalThis) : null);
  const maxConcurrency = Math.max(1, Math.min(8, Math.floor(concurrency || 1)));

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
  let currentStage = 1;

  function probeSignature(spec) {
    const r = roundRate(spec.rate ?? 1.0);
    return `${r}|${spec.safeEq ? 1 : 0}`;
  }

  async function startBackendSession(signal) {
    if (recognizeProbe) return;
    if (!doFetch) throw new Error("fetch is unavailable");
    const resp = await doFetch(`${normalizedBase}/api/deep/start`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
      signal,
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      const err = new Error(data.error || `failed to start deep search (${resp.status})`);
      err.status = resp.status;
      throw err;
    }
    sessionToken = data.token;
    maxProbes = Number(data.max_probes) || 16;
    remainingProbes = Number(data.remaining ?? maxProbes);
    extendedProbesAllowance = Number(data.extended_probes ?? 8);
  }

  async function extendBackendSession(signal) {
    if (extendedUsed) {
      throw new Error("extended search already used for this capture");
    }
    if (recognizeProbe) {
      extendedUsed = true;
      maxProbes += extendedProbesAllowance;
      remainingProbes += extendedProbesAllowance;
      budgetExhausted = false;
      return;
    }
    if (!sessionToken) {
      throw new Error("deep search session expired — run deep search again");
    }
    const resp = await doFetch(`${normalizedBase}/api/deep/extend`, {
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
    const safeEq = Boolean(spec.safeEq);
    const probeMeta = {
      id: probeId,
      stage: spec.stage ?? currentStage,
      label: spec.label || `probe ${rate.toFixed(2)}x`,
      rate,
      safeEq,
    };

    emitProgress(onProgress, { activeProbe: probeMeta, statusText: probeMeta.label });

    let result;
    if (recognizeProbe) {
      remainingProbes = Math.max(0, remainingProbes - 1);
      probesUsed++;
      result = await recognizeProbe(probeMeta, { pcm, sampleRate, signal });
    } else {
      if (typeof encodePcm !== "function") {
        throw new Error("encodePcm callback is required");
      }
      const probePcm = prepareProbePcm(pcm, sampleRate, { rate, safeEq });
      checkAborted(signal);
      const oggBytes = await encodePcm(probePcm, sampleRate, signal);
      checkAborted(signal);

      const resp = await doFetch(`${normalizedBase}/api/recognize-opus`, {
        method: "POST",
        headers: {
          "Content-Type": "audio/ogg",
          "X-Deep-Session": sessionToken,
        },
        body: oggBytes,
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

  async function runBatch(specs, { signal, onProgress, stopOnConfirmed = true } = {}) {
    const queue = specs.filter((s) => !seenProbeKeys.has(probeSignature(s)));
    const outputs = [];
    let cursor = 0;

    async function worker() {
      while (cursor < queue.length) {
        checkAborted(signal);
        if (remainingProbes <= 0 || budgetExhausted) return;
        if (stopOnConfirmed && tracker.hasConfirmed()) return;
        const item = queue[cursor++];
        const out = await executeProbe(item, { signal, onProgress });
        if (out) outputs.push(out);
      }
    }

    const count = Math.max(1, Math.min(maxConcurrency, queue.length));
    const runners = [];
    for (let i = 0; i < count; i++) runners.push(worker());
    await Promise.all(runners);
    return outputs;
  }

  async function runAutoZoom(hitRate, stage, { signal, onProgress } = {}) {
    if (remainingProbes <= 0 || budgetExhausted) return;
    const zoomRates = [roundRate(hitRate - 0.02), roundRate(hitRate + 0.02)].filter(
      (r) => r >= 0.65 && r <= 1.45 && Math.abs(r - 1.0) >= 0.01
    );
    const specs = zoomRates.map((r) => ({
      stage,
      rate: r,
      safeEq: false,
      label: `refining pitch at ${r.toFixed(2)}x…`,
    }));
    await runBatch(specs, { signal, onProgress, stopOnConfirmed: false });

    // If still unconfirmed and budget permits, try safe EQ at the best rate
    if (!tracker.hasConfirmed() && remainingProbes > 0 && !budgetExhausted) {
      const best = tracker.getBestCandidate();
      const targetRate = best ? best.peakRate : hitRate;
      await executeProbe(
        {
          stage,
          rate: targetRate,
          safeEq: true,
          label: `confirming at ${targetRate.toFixed(2)}x with EQ…`,
        },
        { signal, onProgress }
      );
    }
  }

  function buildSummary() {
    const leaderboard = tracker.getLeaderboard();
    const best = leaderboard[0] || null;
    const confirmed = best && best.tier === "confirmed" ? best : null;
    const possible = !confirmed && best && best.tier === "possible" ? best : null;
    const weakCandidates = leaderboard.filter((c) => c.tier === "weak").slice(0, 5);
    const alternateCandidates = leaderboard
      .filter((c) => c !== best && (c.tier === "confirmed" || c.tier === "possible"))
      .slice(0, 3);

    return {
      status: confirmed ? "confirmed" : possible ? "possible" : "nomatch",
      best: confirmed || possible || null,
      confirmed,
      possible,
      weakCandidates,
      alternateCandidates,
      leaderboard,
      probesUsed,
      maxProbes,
      remainingProbes,
      extendedUsed,
      canExtend: !extendedUsed && !confirmed && Boolean(sessionToken || recognizeProbe),
      budgetExhausted,
      lastError,
      probes: tracker.probes.slice(),
    };
  }

  async function runPrimarySearch({ signal, onProgress } = {}) {
    checkAborted(signal);
    await startBackendSession(signal);

    // Stage 1: Safe EQ + loudness normalization at 1.00x (normal listen already ran raw 1.00x)
    currentStage = 1;
    emitProgress(onProgress, { statusText: "cleaning audio with safe EQ…" });
    await executeProbe(
      {
        stage: 1,
        rate: 1.0,
        safeEq: true,
        label: "filtering audio (safe EQ)…",
      },
      { signal, onProgress }
    );
    if (tracker.hasConfirmed() || remainingProbes <= 0 || budgetExhausted) {
      return buildSummary();
    }

    // Stage 2: Coupled varispeed sweep (±4% to ±12%), wave size scales with server concurrency
    currentStage = 2;
    const allStage2Rates = [1.04, 0.96, 1.08, 0.92, 1.12, 0.88];
    const waveSize = Math.max(2, maxConcurrency);
    for (let i = 0; i < allStage2Rates.length; i += waveSize) {
      checkAborted(signal);
      if (remainingProbes <= 0 || budgetExhausted) break;

      const wave = allStage2Rates.slice(i, i + waveSize);
      const specs = wave.map((r) => {
        const shift = computeDetectedShift(r);
        return {
          stage: 2,
          rate: r,
          safeEq: false,
          label: `sweeping speed ${r.toFixed(2)}x${shift.label ? ` (${shift.label})` : ""}…`,
        };
      });

      const waveOut = await runBatch(specs, { signal, onProgress, stopOnConfirmed: true });
      if (tracker.hasConfirmed()) break;

      const hit = waveOut.find((o) => o.result?.matched && o.result.matches?.length > 0);
      if (hit) {
        await runAutoZoom(hit.probeMeta.rate, 2, { signal, onProgress });
        if (tracker.hasConfirmed()) break;
      }
    }

    return buildSummary();
  }

  async function runExtendedSearch({ signal, onProgress } = {}) {
    checkAborted(signal);
    await extendBackendSession(signal);

    currentStage = 3;
    const allStage3Rates = [0.8, 1.2, 0.74, 0.84, 1.35, 1.25];
    const waveSize = Math.max(2, maxConcurrency);
    for (let i = 0; i < allStage3Rates.length; i += waveSize) {
      checkAborted(signal);
      if (remainingProbes <= 0 || budgetExhausted) break;

      const wave = allStage3Rates.slice(i, i + waveSize);
      const specs = wave.map((r) => {
        const shift = computeDetectedShift(r);
        return {
          stage: 3,
          rate: r,
          safeEq: false,
          label: `extended sweep ${r.toFixed(2)}x${shift.label ? ` (${shift.label})` : ""}…`,
        };
      });

      const waveOut = await runBatch(specs, { signal, onProgress, stopOnConfirmed: true });
      if (tracker.hasConfirmed()) break;

      const hit = waveOut.find((o) => o.result?.matched && o.result.matches?.length > 0);
      if (hit) {
        await runAutoZoom(hit.probeMeta.rate, 3, { signal, onProgress });
        if (tracker.hasConfirmed()) break;
      }
    }

    return buildSummary();
  }

  return {
    runPrimarySearch,
    runExtendedSearch,
    getSummary: buildSummary,
  };
}
