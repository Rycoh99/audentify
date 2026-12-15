/**
 * Firefox on-demand content script for capturing playing HTML5 <video>/<audio>
 * elements (including inside open Shadow DOMs and iframes) without muting tab
 * playback and without loading any external worklet URL (immune to page CSP).
 *
 * Encodes 16 kHz mono 32 kbps Ogg Opus via native WebCodecs AudioEncoder +
 * AudentifyOggOpusMuxer (with automatic MediaRecorder audio/ogg;codecs=opus fallback).
 */
(() => {
  if (globalThis.__audentifyCaptureLoaded) return;
  globalThis.__audentifyCaptureLoaded = true;

  const api = globalThis.browser || globalThis.chrome;
  const TARGET_SAMPLE_RATE = 16000;
  const FRAME_SAMPLES = 320; // 20ms @ 16 kHz
  const OPUS_BITRATE = 32000;
  const MAX_PUBLIC_OPUS_BYTES = 245760;
  const MAX_CACHED_PCM_SAMPLES = 22 * TARGET_SAMPLE_RATE;

  let active = null;

  function uint8ToBase64(bytes) {
    let binary = "";
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    return btoa(binary);
  }

  function float32ToPcm16Base64(pcm) {
    const i16 = new Int16Array(pcm.length);
    for (let i = 0; i < pcm.length; i++) {
      let v = pcm[i];
      if (v > 1) v = 1;
      else if (v < -1) v = -1;
      i16[i] = v < 0 ? Math.round(v * 32768) : Math.round(v * 32767);
    }
    return uint8ToBase64(new Uint8Array(i16.buffer));
  }

  function sendMsg(msg) {
    return api.runtime.sendMessage({ target: "background", ...msg }).catch(() => {});
  }

  /**
   * Collect all <video> and <audio> elements in this document, recursively
   * descending into any open Shadow DOMs (e.g. Reddit shreddit-player, web components).
   */
  function findMediaElements(root = document) {
    const results = [];
    const seen = new Set();

    function walk(node) {
      if (!node || !node.querySelectorAll) return;
      for (const el of node.querySelectorAll("video, audio")) {
        if (!seen.has(el)) {
          seen.add(el);
          results.push(el);
        }
      }
      // Traverse elements that might host an open shadowRoot
      const all = node.querySelectorAll("*");
      for (let i = 0; i < all.length; i++) {
        const sr = all[i].shadowRoot;
        if (sr) walk(sr);
      }
    }

    walk(root);
    return results;
  }

  function isActivelyPlaying(el) {
    return !el.paused && !el.ended && el.readyState >= 2;
  }

  function hasAudibleOutput(el) {
    return isActivelyPlaying(el) && !el.muted && el.volume > 0;
  }

  function captureElementStream(el) {
    // Fallback if createMediaElementSource() is unavailable or already attached by the page
    if (typeof el.mozCaptureStream === "function") {
      return el.mozCaptureStream();
    }
    if (typeof el.captureStream === "function") {
      return el.captureStream();
    }
    return null;
  }

  function isCrossOriginWithoutCors(el) {
    const src = el.currentSrc || el.src || "";
    if (!src || src.startsWith("blob:") || src.startsWith("data:")) return false;
    if (el.crossOrigin) return false;
    try {
      const u = new URL(src, location.href);
      return u.origin !== location.origin;
    } catch {
      return false;
    }
  }

  /**
   * Persistent per-page AudioContext & element tap registry.
   *
   * Firefox detaches an HTMLMediaElement's native AudioSink once captured
   * (Bug 1178751), and SPAs like YouTube reuse the same <video> element across
   * navigations. Keeping a single persistent passthrough graph to destination
   * prevents the tab from going permanently silent after capture finishes,
   * eliminates audio glitches on subsequent scans, and preserves native volume.
   */
  function getAudioHub() {
    if (!globalThis.__audentifyAudioHub) {
      globalThis.__audentifyAudioHub = {
        ctx: null,
        taps: new WeakMap(),
      };
    }
    const hub = globalThis.__audentifyAudioHub;
    if (!hub.ctx || hub.ctx.state === "closed") {
      hub.ctx = new AudioContext();
      hub.taps = new WeakMap();
    }
    return hub;
  }

  function getOrCreateElementTap(hub, el) {
    const existing = hub.taps.get(el);
    if (existing) {
      if (existing.kind === "stream") {
        const alive = existing.stream.getAudioTracks().some((t) => t.readyState === "live");
        if (alive) return existing;
        try {
          existing.source.disconnect();
          existing.speakerGain?.disconnect();
        } catch {}
        hub.taps.delete(el);
      } else {
        return existing;
      }
    }

    if (isCrossOriginWithoutCors(el)) {
      const err = new DOMException("cross-origin media without CORS", "SecurityError");
      throw err;
    }

    // Prefer MediaElementAudioSourceNode: natively respects el.volume & el.muted
    // and survives src/MediaSource changes across SPA navigations (e.g. YouTube).
    try {
      const source = hub.ctx.createMediaElementSource(el);
      source.connect(hub.ctx.destination);
      const tap = { kind: "element", source, el };
      hub.taps.set(el, tap);
      return tap;
    } catch (err) {
      if (err?.name === "SecurityError") throw err;
    }

    // Fallback to mozCaptureStream() with a GainNode synced to el.volume / el.muted
    // (mozCaptureStream outputs raw 100% pre-volume audio in Firefox — Bug 2010427).
    const stream = captureElementStream(el);
    if (!stream) return null;
    const audioTracks = stream.getAudioTracks();
    if (!audioTracks.length) {
      stream.getTracks().forEach((t) => t.stop());
      return null;
    }
    const audioOnly = new MediaStream(audioTracks);
    const source = hub.ctx.createMediaStreamSource(audioOnly);
    const speakerGain = hub.ctx.createGain();
    const syncVolume = () => {
      speakerGain.gain.value = el.muted ? 0 : Math.max(0, Math.min(1, el.volume));
    };
    syncVolume();
    el.addEventListener("volumechange", syncVolume);
    source.connect(speakerGain);
    speakerGain.connect(hub.ctx.destination);

    const tap = { kind: "stream", source, el, stream, speakerGain, syncVolume };
    hub.taps.set(el, tap);
    return tap;
  }

  function createResampler(nativeRate, onFrame) {
    const ratio = nativeRate / TARGET_SAMPLE_RATE;
    let phase = 0;
    let accum = 0;
    let accumWeight = 0;
    let outBuf = new Float32Array(FRAME_SAMPLES);
    let outIdx = 0;
    let rmsSumSq = 0;
    let rmsCount = 0;

    function pushSample(v) {
      outBuf[outIdx++] = v;
      if (outIdx >= FRAME_SAMPLES) {
        const rms = rmsCount > 0 ? Math.sqrt(rmsSumSq / rmsCount) : 0;
        onFrame(outBuf, rms);
        outBuf = new Float32Array(FRAME_SAMPLES);
        outIdx = 0;
        rmsSumSq = 0;
        rmsCount = 0;
      }
    }

    return function processBuffer(inputBuffer) {
      const chCount = inputBuffer.numberOfChannels;
      const len = inputBuffer.length;
      if (!chCount || !len) return;

      const channels = [];
      for (let c = 0; c < chCount; c++) {
        channels.push(inputBuffer.getChannelData(c));
      }

      for (let i = 0; i < len; i++) {
        let sample = 0;
        for (let c = 0; c < chCount; c++) {
          sample += channels[c][i] || 0;
        }
        sample /= chCount;

        rmsSumSq += sample * sample;
        rmsCount += 1;

        if (ratio <= 1.0001) {
          pushSample(sample);
        } else {
          let remaining = 1.0;
          while (remaining > 1e-7) {
            const need = ratio - phase;
            const take = Math.min(remaining, need);
            accum += sample * take;
            accumWeight += take;
            phase += take;
            remaining -= take;

            if (phase >= ratio - 1e-7) {
              pushSample(accumWeight > 0 ? accum / accumWeight : 0);
              phase = 0;
              accum = 0;
              accumWeight = 0;
            }
          }
        }
      }
    };
  }

  async function cleanupCapture(session) {
    if (!session || session.cleaned) return;
    session.cleaned = true;

    if (session.levelTimer) clearInterval(session.levelTimer);
    if (session.earlyTimer) clearTimeout(session.earlyTimer);
    if (session.stopTimer) clearTimeout(session.stopTimer);

    if (session.playListener) {
      document.removeEventListener("play", session.playListener, true);
    }

    try {
      if (session.processorNode) {
        session.processorNode.onaudioprocess = null;
        session.processorNode.disconnect();
      }
    } catch {}
    // Disconnect ONLY the recognition branch — keep each element's persistent
    // passthrough to hub.ctx.destination intact so tab audio keeps playing.
    for (const conn of session.tapConnections || []) {
      try {
        conn.source.disconnect(conn.target);
      } catch {}
      try {
        conn.target.disconnect();
      } catch {}
    }
    try {
      session.mixGain?.disconnect();
    } catch {}
    try {
      session.sinkGain?.disconnect();
    } catch {}
    try {
      session.recorderDest?.disconnect();
    } catch {}
    try {
      if (session.mediaRecorder && session.mediaRecorder.state !== "inactive") {
        session.mediaRecorder.stop();
      }
    } catch {}
    try {
      if (session.encoder && session.encoder.state !== "closed") {
        session.encoder.close();
      }
    } catch {}

    if (session.pcmChunks) {
      session.pcmChunks.length = 0;
    }

    if (active === session) {
      active = null;
    }
  }

  async function finalizeMediaRecorder(session) {
    if (!session.mediaRecorder) return new Uint8Array(0);
    const rec = session.mediaRecorder;
    if (rec.state === "inactive") {
      const blob = new Blob(session.mrChunks, { type: rec.mimeType || "audio/ogg" });
      return new Uint8Array(await blob.arrayBuffer());
    }
    return new Promise((resolve) => {
      rec.onstop = async () => {
        const blob = new Blob(session.mrChunks, { type: rec.mimeType || "audio/ogg" });
        const bytes = new Uint8Array(await blob.arrayBuffer());
        resolve(bytes.subarray(0, MAX_PUBLIC_OPUS_BYTES));
      };
      try {
        rec.stop();
      } catch {
        resolve(new Uint8Array(0));
      }
    });
  }

  async function finishCapture(session, reason = "complete") {
    if (!session || session.finishing || session.cleaned) return;
    session.finishing = true;

    if (session.levelTimer) {
      clearInterval(session.levelTimer);
      session.levelTimer = null;
    }
    if (session.earlyTimer) {
      clearTimeout(session.earlyTimer);
      session.earlyTimer = null;
    }
    if (session.stopTimer) {
      clearTimeout(session.stopTimer);
      session.stopTimer = null;
    }

    if (session.processorNode) {
      session.processorNode.onaudioprocess = null;
    }

    let oggBytes = new Uint8Array(0);
    let durationSec = 0;

    if (reason !== "cancel") {
      try {
        if (session.mode === "webcodecs") {
          if (session.encoder && session.encoder.state === "configured") {
            await session.encoder.flush();
          }
          oggBytes = session.muxer.snapshot(MAX_PUBLIC_OPUS_BYTES);
          durationSec = Number(session.muxer.durationSeconds.toFixed(2));
        } else if (session.mode === "mediarecorder") {
          oggBytes = await finalizeMediaRecorder(session);
          durationSec = Number(((performance.now() - session.startedAt) / 1000).toFixed(2));
        }
      } catch (err) {
        const sid = session.sessionId;
        await cleanupCapture(session);
        sendMsg({
          type: "CAPTURE_ERROR",
          sessionId: sid,
          error: err?.message || "failed to finalize audio encoding",
        });
        return;
      }
    }

    let pcm16Base64 = null;
    if (reason !== "cancel" && session.pcmSampleCount >= TARGET_SAMPLE_RATE * 2) {
      const merged = new Float32Array(session.pcmSampleCount);
      let offset = 0;
      for (const chunk of session.pcmChunks) {
        merged.set(chunk, offset);
        offset += chunk.length;
      }
      pcm16Base64 = float32ToPcm16Base64(merged);
    }

    const peakLevel = session.peakLevel;
    const sessionId = session.sessionId;
    const sawCorsError = session.sawCorsError;

    await cleanupCapture(session);

    if (reason === "cancel") return;

    if (oggBytes.byteLength < 64) {
      sendMsg({
        type: "CAPTURE_ERROR",
        sessionId,
        error: sawCorsError
          ? "this site blocks cross-origin media capture — try another tab or use the audentify web app"
          : "no audio captured from this tab",
      });
      return;
    }

    sendMsg({
      type: "CAPTURE_FINAL",
      sessionId,
      oggBase64: uint8ToBase64(oggBytes),
      pcm16Base64,
      byteLength: oggBytes.byteLength,
      durationSec,
      peakLevel,
    });
  }

  async function sendEarlySnapshot(session) {
    if (!session || session.finishing || session.cleaned) return;
    if (session.peakLevel < 0.0008) return;

    if (session.mode === "webcodecs") {
      if (session.muxer.durationSeconds < 3.0) return;
      const oggBytes = session.muxer.snapshot(MAX_PUBLIC_OPUS_BYTES);
      if (oggBytes.byteLength < 64) return;
      sendMsg({
        type: "CAPTURE_PROBE",
        sessionId: session.sessionId,
        oggBase64: uint8ToBase64(oggBytes),
        byteLength: oggBytes.byteLength,
        durationSec: Number(session.muxer.durationSeconds.toFixed(2)),
      });
    }
  }

  function attachElementToSession(session, el) {
    if (!el || session.attachedElements.has(el)) return false;
    try {
      const tap = getOrCreateElementTap(session.hub, el);
      if (!tap) return false;

      // Apply gentle makeup gain on the recognition-only branch when the user has
      // the player volume turned low (speaker output remains untouched).
      const tapGain = session.audioCtx.createGain();
      if (tap.kind === "element" && !el.muted && el.volume > 0.05 && el.volume < 0.95) {
        tapGain.gain.value = Math.min(4.0, 1.0 / el.volume);
      } else {
        tapGain.gain.value = 1.0;
      }
      tap.source.connect(tapGain);
      tapGain.connect(session.mixGain);

      session.attachedElements.add(el);
      session.tapConnections.push({ source: tap.source, target: tapGain });
      return true;
    } catch (err) {
      if (err?.name === "SecurityError") {
        session.sawCorsError = true;
      }
      return false;
    }
  }

  async function startCapture({ sessionId, durationSec = 15, earlyMatch = true, earlySec = 6 }) {
    if (active) {
      await cleanupCapture(active);
    }

    const allMedia = findMediaElements(document);
    const playingAudible = allMedia.filter(hasAudibleOutput);
    const playingAny = allMedia.filter(isActivelyPlaying);
    const candidates = playingAudible.length ? playingAudible : playingAny.length ? playingAny : allMedia;

    if (!candidates.length) {
      sendMsg({
        type: "CAPTURE_ERROR",
        sessionId,
        error: "no playing audio or video found on this tab — start playback and try again",
      });
      return;
    }

    const session = {
      sessionId,
      mode: "webcodecs",
      hub: null,
      audioCtx: null,
      mixGain: null,
      processorNode: null,
      sinkGain: null,
      recorderDest: null,
      mediaRecorder: null,
      mrChunks: [],
      encoder: null,
      muxer: new globalThis.AudentifyOggOpusMuxer({
        channels: 1,
        inputSampleRate: TARGET_SAMPLE_RATE,
        preSkip: 312,
        vendor: "audentify",
      }),
      attachedElements: new Set(),
      tapConnections: [],
      playListener: null,
      frameTimestampUs: 0,
      pcmChunks: [],
      pcmSampleCount: 0,
      startedAt: performance.now(),
      latestRms: 0,
      peakLevel: 0,
      nonSilentMs: 0,
      sawCorsError: false,
      levelTimer: null,
      earlyTimer: null,
      stopTimer: null,
      finishing: false,
      cleaned: false,
    };
    active = session;

    try {
      session.hub = getAudioHub();
      session.audioCtx = session.hub.ctx;
      if (session.audioCtx.state === "suspended") {
        await session.audioCtx.resume();
      }

      session.mixGain = session.audioCtx.createGain();
      session.mixGain.gain.value = 1.0;

      // Attach all currently active candidate media elements
      let attachedCount = 0;
      for (const el of candidates) {
        if (attachElementToSession(session, el)) {
          attachedCount++;
        }
      }

      // Also attach any media element that starts playing during capture
      session.playListener = (ev) => {
        const target = ev.target;
        if (target && (target.tagName === "VIDEO" || target.tagName === "AUDIO")) {
          attachElementToSession(session, target);
        }
      };
      document.addEventListener("play", session.playListener, true);

      if (attachedCount === 0) {
        const msg = session.sawCorsError
          ? "this site blocks cross-origin media capture (CORS/DRM) — try another tab or use the audentify web app"
          : "could not tap an audio track on this page — make sure media is playing and unmuted";
        await cleanupCapture(session);
        sendMsg({ type: "CAPTURE_ERROR", sessionId, error: msg });
        return;
      }

      // Check WebCodecs AudioEncoder support (Firefox 130+ supports 16 kHz mono Opus)
      let useWebCodecs = typeof AudioEncoder !== "undefined" && typeof AudioData !== "undefined";
      let encoderConfig = {
        codec: "opus",
        sampleRate: TARGET_SAMPLE_RATE,
        numberOfChannels: 1,
        bitrate: OPUS_BITRATE,
        opus: {
          application: "audio",
          frameDuration: 20000,
        },
      };

      if (useWebCodecs) {
        try {
          const sup = await AudioEncoder.isConfigSupported(encoderConfig);
          if (!sup?.supported) {
            const fallbackCfg = {
              codec: "opus",
              sampleRate: TARGET_SAMPLE_RATE,
              numberOfChannels: 1,
              bitrate: OPUS_BITRATE,
            };
            const sup2 = await AudioEncoder.isConfigSupported(fallbackCfg);
            if (sup2?.supported) {
              encoderConfig = fallbackCfg;
            } else {
              useWebCodecs = false;
            }
          }
        } catch {
          useWebCodecs = false;
        }
      }

      if (useWebCodecs) {
        session.mode = "webcodecs";
        let gotMeta = false;
        session.encoder = new AudioEncoder({
          output: (chunk, metadata) => {
            if (session.cleaned) return;
            if (!gotMeta && metadata?.decoderConfig?.description) {
              gotMeta = true;
              session.muxer.setDecoderDescription(metadata.decoderConfig.description);
            }
            const pkt = new Uint8Array(chunk.byteLength);
            chunk.copyTo(pkt);
            session.muxer.addPacket(pkt, chunk.duration || 20000);
          },
          error: (err) => {
            const msg = err?.message || "Opus encoder error";
            cleanupCapture(session);
            sendMsg({ type: "CAPTURE_ERROR", sessionId, error: msg });
          },
        });
        session.encoder.configure(encoderConfig);
      } else if (typeof MediaRecorder !== "undefined" && MediaRecorder.isTypeSupported("audio/ogg;codecs=opus")) {
        // Fallback for Firefox builds without WebCodecs AudioEncoder
        session.mode = "mediarecorder";
        session.recorderDest = session.audioCtx.createMediaStreamDestination();
        session.recorderDest.channelCount = 1;
        session.mixGain.connect(session.recorderDest);
        session.mediaRecorder = new MediaRecorder(session.recorderDest.stream, {
          mimeType: "audio/ogg;codecs=opus",
          audioBitsPerSecond: OPUS_BITRATE,
        });
        session.mediaRecorder.ondataavailable = (ev) => {
          if (ev.data && ev.data.size > 0) {
            session.mrChunks.push(ev.data);
          }
        };
        session.mediaRecorder.start(500);
      } else {
        await cleanupCapture(session);
        sendMsg({
          type: "CAPTURE_ERROR",
          sessionId,
          error: "Ogg Opus audio encoding is not supported in this Firefox version",
        });
        return;
      }

      // Tap mono resampled PCM + live RMS meter via ScriptProcessorNode (zero CSP issues).
      // Connect through 0-gain sink so we NEVER double/echo the page's own speaker output.
      session.processorNode = session.audioCtx.createScriptProcessor(2048, 2, 1);
      session.sinkGain = session.audioCtx.createGain();
      session.sinkGain.gain.value = 0;

      const resample = createResampler(session.audioCtx.sampleRate, (frame, rms) => {
        if (session.finishing || session.cleaned) return;
        session.latestRms = rms;
        if (rms > session.peakLevel) session.peakLevel = rms;
        if (rms > 0.0015) session.nonSilentMs += 20;

        if (session.pcmSampleCount < MAX_CACHED_PCM_SAMPLES) {
          const take = Math.min(frame.length, MAX_CACHED_PCM_SAMPLES - session.pcmSampleCount);
          const copy = new Float32Array(take);
          copy.set(take === frame.length ? frame : frame.subarray(0, take));
          session.pcmChunks.push(copy);
          session.pcmSampleCount += take;
        }

        if (session.mode === "webcodecs" && session.encoder && session.encoder.state === "configured") {
          try {
            const audioData = new AudioData({
              format: "f32",
              sampleRate: TARGET_SAMPLE_RATE,
              numberOfFrames: frame.length,
              numberOfChannels: 1,
              timestamp: session.frameTimestampUs,
              data: frame,
            });
            session.frameTimestampUs += Math.round((frame.length * 1_000_000) / TARGET_SAMPLE_RATE);
            session.encoder.encode(audioData);
            audioData.close();
          } catch {}
        }
      });

      session.processorNode.onaudioprocess = (ev) => {
        if (session.finishing || session.cleaned) return;
        resample(ev.inputBuffer);
      };

      session.mixGain.connect(session.processorNode);
      session.processorNode.connect(session.sinkGain);
      session.sinkGain.connect(session.audioCtx.destination);

      // Periodic progress & live meter updates
      session.levelTimer = setInterval(() => {
        if (session.finishing || session.cleaned) return;
        const elapsedMs = Math.round(performance.now() - session.startedAt);
        const visualLevel = Math.min(1, Math.pow(session.latestRms * 5.0, 0.65));
        sendMsg({
          type: "CAPTURE_PROGRESS",
          sessionId,
          elapsedMs,
          durationMs: durationSec * 1000,
          level: Number(visualLevel.toFixed(3)),
          silent: elapsedMs >= 2200 && session.nonSilentMs < 300,
        });
      }, 120);

      // Early probe snapshot (~6s) when WebCodecs muxer is active
      if (session.mode === "webcodecs" && earlyMatch && durationSec >= 10 && earlySec < durationSec - 2) {
        session.earlyTimer = setTimeout(() => {
          sendEarlySnapshot(session);
        }, earlySec * 1000);
      }

      // Finalize at configured duration
      session.stopTimer = setTimeout(() => {
        finishCapture(session, "complete");
      }, durationSec * 1000);

      sendMsg({ type: "CAPTURE_STARTED", sessionId });
    } catch (err) {
      await cleanupCapture(session);
      sendMsg({
        type: "CAPTURE_ERROR",
        sessionId,
        error: err?.message || "failed to capture tab audio",
      });
    }
  }

  window.addEventListener("pagehide", () => {
    if (active) cleanupCapture(active);
    const hub = globalThis.__audentifyAudioHub;
    if (hub?.ctx && hub.ctx.state !== "closed") {
      try {
        hub.ctx.close();
      } catch {}
    }
  });

  api.runtime.onMessage.addListener((msg) => {
    if (!msg || msg.target !== "content") return undefined;

    if (msg.type === "START_CAPTURE") {
      startCapture(msg);
      return Promise.resolve({ ok: true });
    }

    if (msg.type === "MATCH_NOW") {
      if (active && (!msg.sessionId || active.sessionId === msg.sessionId)) {
        finishCapture(active, "manual");
      }
      return Promise.resolve({ ok: true });
    }

    if (msg.type === "STOP_CAPTURE") {
      if (active && (!msg.sessionId || active.sessionId === msg.sessionId)) {
        finishCapture(active, "cancel");
      }
      return Promise.resolve({ ok: true });
    }
    return undefined;
  });
})();
