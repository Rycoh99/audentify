/**
 * Offscreen document: captures tab audio via getUserMedia(tabCapture streamId),
 * passes full-quality audio straight through to AudioContext.destination so the tab
 * never mutes, downmixes + resamples to 16 kHz mono via pcm-worklet.js, encodes
 * natively with WebCodecs AudioEncoder (Opus 32 kbps), and muxes into RFC 7845 Ogg Opus.
 */

import { OggOpusMuxer } from "./ogg-opus-muxer.js";
import {
  encodePcmViaWebCodecs,
  float32ToPcm16Base64,
  pcm16Base64ToFloat32,
} from "./deep-search.js";

const TARGET_SAMPLE_RATE = 16000;
const OPUS_BITRATE = 32000;
const MAX_PUBLIC_OPUS_BYTES = 245760; // safe margin under 256 KB public mode cap
const MAX_CACHED_PCM_SAMPLES = 22 * TARGET_SAMPLE_RATE; // 22s @ 16 kHz mono

let active = null;

function uint8ToBase64(bytes) {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function sendMsg(msg) {
  return chrome.runtime.sendMessage({ target: "background", ...msg }).catch(() => {});
}

async function cleanupCapture(session) {
  if (!session) return;
  if (session.cleaned) return;
  session.cleaned = true;

  if (session.levelTimer) clearInterval(session.levelTimer);
  if (session.earlyTimer) clearTimeout(session.earlyTimer);
  if (session.stopTimer) clearTimeout(session.stopTimer);

  try {
    session.workletNode?.port && (session.workletNode.port.onmessage = null);
    session.workletNode?.disconnect();
  } catch {}
  try {
    session.sourceNode?.disconnect();
  } catch {}
  try {
    session.sinkGain?.disconnect();
  } catch {}
  try {
    if (session.audioCtx && session.audioCtx.state !== "closed") {
      await session.audioCtx.close();
    }
  } catch {}
  try {
    session.stream?.getTracks().forEach((t) => t.stop());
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

  // Stop feeding new PCM frames
  try {
    if (session.workletNode?.port) {
      session.workletNode.port.onmessage = null;
    }
  } catch {}

  let oggBytes = new Uint8Array(0);
  if (reason !== "cancel") {
    try {
      if (session.encoder && session.encoder.state === "configured") {
        await session.encoder.flush();
      }
      oggBytes = session.muxer.snapshot(MAX_PUBLIC_OPUS_BYTES);
    } catch (err) {
      await cleanupCapture(session);
      sendMsg({
        type: "CAPTURE_ERROR",
        sessionId: session.sessionId,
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

  const durationSec = Number(session.muxer.durationSeconds.toFixed(2));
  const peakLevel = session.peakLevel;
  const sessionId = session.sessionId;

  await cleanupCapture(session);

  if (reason === "cancel") {
    return;
  }

  if (oggBytes.byteLength < 64) {
    sendMsg({
      type: "CAPTURE_ERROR",
      sessionId,
      error: "no audio captured from this tab",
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
  // Require at least ~3s of encoded packets and some non-silent audio
  if (session.muxer.durationSeconds < 3.0) return;
  if (session.peakLevel < 0.0008) return;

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

async function startCapture({ sessionId, streamId, durationSec = 15, earlyMatch = true, earlySec = 6 }) {
  if (active) {
    await cleanupCapture(active);
  }

  if (typeof AudioEncoder === "undefined" || typeof AudioData === "undefined") {
    sendMsg({
      type: "CAPTURE_ERROR",
      sessionId,
      error: "WebCodecs AudioEncoder is not available in this browser",
    });
    return;
  }

  const session = {
    sessionId,
    stream: null,
    audioCtx: null,
    sourceNode: null,
    workletNode: null,
    sinkGain: null,
    encoder: null,
    muxer: new OggOpusMuxer({
      channels: 1,
      inputSampleRate: TARGET_SAMPLE_RATE,
      preSkip: 312,
      vendor: "audentify",
    }),
    frameTimestampUs: 0,
    pcmChunks: [],
    pcmSampleCount: 0,
    startedAt: performance.now(),
    latestRms: 0,
    peakLevel: 0,
    nonSilentMs: 0,
    levelTimer: null,
    earlyTimer: null,
    stopTimer: null,
    finishing: false,
    cleaned: false,
  };
  active = session;

  try {
    // 1. Acquire tab audio MediaStream
    session.stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        mandatory: {
          chromeMediaSource: "tab",
          chromeMediaSourceId: streamId,
        },
      },
      video: false,
    });

    // If tab closes or capture track ends unexpectedly
    const audioTrack = session.stream.getAudioTracks()[0];
    if (audioTrack) {
      audioTrack.onended = () => {
        if (!session.finishing && !session.cleaned) {
          if (session.muxer.durationSeconds >= 3.0) {
            finishCapture(session, "track-ended");
          } else {
            cleanupCapture(session);
            sendMsg({
              type: "CAPTURE_ERROR",
              sessionId,
              error: "tab audio stream ended",
            });
          }
        }
      };
    }

    // 2. Configure WebCodecs AudioEncoder for 16 kHz mono 32 kbps Opus
    const preferredConfig = {
      codec: "opus",
      sampleRate: TARGET_SAMPLE_RATE,
      numberOfChannels: 1,
      bitrate: OPUS_BITRATE,
      opus: {
        application: "audio",
        frameDuration: 20000,
      },
    };
    let encoderConfig = preferredConfig;
    const support = await AudioEncoder.isConfigSupported(preferredConfig);
    if (!support?.supported) {
      encoderConfig = {
        codec: "opus",
        sampleRate: TARGET_SAMPLE_RATE,
        numberOfChannels: 1,
        bitrate: OPUS_BITRATE,
      };
    }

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

    // 3. Build Web Audio graph at native sample rate so playback quality is untouched
    session.audioCtx = new AudioContext();
    if (session.audioCtx.state === "suspended") {
      await session.audioCtx.resume();
    }

    await session.audioCtx.audioWorklet.addModule(chrome.runtime.getURL("pcm-worklet.js"));

    session.sourceNode = session.audioCtx.createMediaStreamSource(session.stream);
    // Passthrough to speakers so tab stays unmuted while capturing
    session.sourceNode.connect(session.audioCtx.destination);

    // Tap into resampling worklet; connect through 0-gain sink so Chromium pulls audio frames
    session.workletNode = new AudioWorkletNode(session.audioCtx, "pcm-resampler-processor", {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      channelCount: 2,
      channelCountMode: "max",
    });
    session.sinkGain = session.audioCtx.createGain();
    session.sinkGain.gain.value = 0;

    session.sourceNode.connect(session.workletNode);
    session.workletNode.connect(session.sinkGain);
    session.sinkGain.connect(session.audioCtx.destination);

    session.workletNode.port.onmessage = (ev) => {
      if (session.finishing || session.cleaned) return;
      const msg = ev.data;
      if (!msg || msg.type !== "pcm") return;

      const rms = msg.rms || 0;
      session.latestRms = rms;
      if (rms > session.peakLevel) session.peakLevel = rms;
      if (rms > 0.0015) session.nonSilentMs += 20;

      const frame = msg.frame; // Float32Array (320 samples @ 16 kHz = 20ms)
      if (session.pcmSampleCount < MAX_CACHED_PCM_SAMPLES) {
        const take = Math.min(frame.length, MAX_CACHED_PCM_SAMPLES - session.pcmSampleCount);
        const copy = new Float32Array(take);
        copy.set(take === frame.length ? frame : frame.subarray(0, take));
        session.pcmChunks.push(copy);
        session.pcmSampleCount += take;
      }
      if (session.encoder && session.encoder.state === "configured") {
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
    };

    // 4. Periodic level + elapsed progress updates for popup & badge
    session.levelTimer = setInterval(() => {
      if (session.finishing || session.cleaned) return;
      const elapsedMs = Math.round(performance.now() - session.startedAt);
      // Map RMS into a pleasing 0..1 visual meter scale (log-ish compression)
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

    // 5. Optional early probe snapshot (e.g. at 6s when clip duration >= 10s)
    if (earlyMatch && durationSec >= 10 && earlySec < durationSec - 2) {
      session.earlyTimer = setTimeout(() => {
        sendEarlySnapshot(session);
      }, earlySec * 1000);
    }

    // 6. Auto-finish at configured duration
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

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || msg.target !== "offscreen") return;

  if (msg.type === "START_CAPTURE") {
    startCapture(msg);
    sendResponse({ ok: true });
    return;
  }

  if (msg.type === "MATCH_NOW") {
    if (active && (!msg.sessionId || active.sessionId === msg.sessionId)) {
      finishCapture(active, "manual");
    }
    sendResponse({ ok: true });
    return;
  }

  if (msg.type === "STOP_CAPTURE") {
    if (active && (!msg.sessionId || active.sessionId === msg.sessionId)) {
      finishCapture(active, "cancel");
    }
    sendResponse({ ok: true });
    return;
  }

  if (msg.type === "ENCODE_PCM_OPUS") {
    (async () => {
      try {
        const pcm = pcm16Base64ToFloat32(msg.pcm16Base64 || "");
        const ogg = await encodePcmViaWebCodecs(pcm, msg.sampleRate || TARGET_SAMPLE_RATE, OggOpusMuxer);
        sendResponse({ ok: true, oggBase64: uint8ToBase64(ogg) });
      } catch (err) {
        sendResponse({ ok: false, error: err?.message || "Opus encoding failed" });
      }
    })();
    return true;
  }
});
