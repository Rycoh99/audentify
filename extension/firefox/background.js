/**
 * audentify Firefox MV3 background event page.
 * Uses activeTab + scripting.executeScript (allFrames) to discover the playing
 * frame, tap HTML5 media audio via mozCaptureStream(), encode 16 kHz mono Ogg Opus
 * natively with WebCodecs, and POST directly to /api/recognize-opus.
 */

import "./ogg-opus-muxer.js";
import {
  SAMPLE_RATE,
  createExtensionDeepSearchSession,
  encodePcmViaWebCodecs,
  pcm16Base64ToFloat32,
} from "./deep-search.js";

const api = globalThis.browser || globalThis.chrome;

const DEFAULT_SERVER_URL = "https://audentify.rycoh.net";
const SETTINGS_KEY = "audentify_settings_v1";
const HISTORY_KEY = "audentify_history_v1";
const LAST_STATE_KEY = "audentify_last_state_v1";
const MAX_HISTORY = 200;
const EARLY_MATCH_SEC = 6;

const DEFAULT_SETTINGS = {
  serverUrl: DEFAULT_SERVER_URL,
  clipDuration: 15,
  earlyMatch: true,
  autoListen: false,
};

let session = createIdleSession();
let activeAbort = null;
let badgeClearTimer = null;
let cachedCapture = null; // RAM-only last capture PCM for Deep Search (never persisted)
let activeDeepSession = null;
let activeDeepAbort = null;
let lastHealthDeepConfig = null;

function hasUsableCachedAudio() {
  return Boolean(
    cachedCapture &&
      cachedCapture.pcm &&
      cachedCapture.pcm.length >= SAMPLE_RATE * 2 &&
      (cachedCapture.peakLevel ?? 1) >= 0.0012
  );
}

function createIdleSession() {
  return {
    status: "idle", // "idle" | "starting" | "listening" | "recognizing" | "deep_searching" | "matched" | "nomatch" | "error"
    sessionId: null,
    tabId: null,
    frameId: 0,
    tabTitle: "",
    tabUrl: "",
    elapsedMs: 0,
    durationMs: 15000,
    level: 0,
    silent: false,
    probingEarly: false,
    hasCachedAudio: false,
    deepProgress: null,
    result: null,
    error: null,
  };
}

function normalizeServerUrl(raw) {
  const trimmed = String(raw || "").trim().replace(/\/+$/, "");
  if (!trimmed) return DEFAULT_SERVER_URL;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return DEFAULT_SERVER_URL;
    }
    return parsed.origin + parsed.pathname.replace(/\/+$/, "");
  } catch {
    return DEFAULT_SERVER_URL;
  }
}

function base64ToUint8(b64) {
  const binary = atob(b64);
  const len = binary.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

async function getSettings() {
  const data = await api.storage.local.get(SETTINGS_KEY);
  const saved = data[SETTINGS_KEY] || {};
  const clipDuration = [8, 12, 15, 20].includes(Number(saved.clipDuration))
    ? Number(saved.clipDuration)
    : DEFAULT_SETTINGS.clipDuration;
  return {
    serverUrl: normalizeServerUrl(saved.serverUrl || DEFAULT_SETTINGS.serverUrl),
    clipDuration,
    earlyMatch: typeof saved.earlyMatch === "boolean" ? saved.earlyMatch : DEFAULT_SETTINGS.earlyMatch,
    autoListen: typeof saved.autoListen === "boolean" ? saved.autoListen : DEFAULT_SETTINGS.autoListen,
  };
}

async function saveSettings(partial) {
  const current = await getSettings();
  const next = {
    serverUrl: normalizeServerUrl(partial.serverUrl ?? current.serverUrl),
    clipDuration: [8, 12, 15, 20].includes(Number(partial.clipDuration))
      ? Number(partial.clipDuration)
      : current.clipDuration,
    earlyMatch: typeof partial.earlyMatch === "boolean" ? partial.earlyMatch : current.earlyMatch,
    autoListen: typeof partial.autoListen === "boolean" ? partial.autoListen : current.autoListen,
  };
  await api.storage.local.set({ [SETTINGS_KEY]: next });
  return next;
}

async function getHistory() {
  const data = await api.storage.local.get(HISTORY_KEY);
  return Array.isArray(data[HISTORY_KEY]) ? data[HISTORY_KEY] : [];
}

async function saveHistory(list) {
  await api.storage.local.set({ [HISTORY_KEY]: list.slice(0, MAX_HISTORY) });
}

function formatTabSource(tabTitle, tabUrl) {
  try {
    if (tabUrl) {
      const host = new URL(tabUrl).hostname.replace(/^www\./, "");
      if (tabTitle) {
        const clean = tabTitle.trim().slice(0, 48);
        return `${host}:${clean}`;
      }
      return host;
    }
  } catch {}
  return tabTitle ? `tab:${tabTitle.trim().slice(0, 48)}` : "tab";
}

async function addHistoryEntry(match, { tabTitle = "", tabUrl = "" } = {}) {
  const history = await getHistory();
  const entry = {
    id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    timestamp: Date.now() / 1000,
    source: formatTabSource(tabTitle, tabUrl),
    tab_title: tabTitle || null,
    tab_url: tabUrl || null,
    ...match,
  };
  history.unshift(entry);
  if (history.length > MAX_HISTORY) history.length = MAX_HISTORY;
  await saveHistory(history);
  return history;
}

async function persistLastState(stateObj) {
  if (!stateObj || stateObj.status === "idle") {
    await api.storage.local.remove(LAST_STATE_KEY);
    return;
  }
  await api.storage.local.set({
    [LAST_STATE_KEY]: {
      status: stateObj.status,
      tabTitle: stateObj.tabTitle,
      tabUrl: stateObj.tabUrl,
      result: stateObj.result,
      error: stateObj.error,
      savedAt: Date.now(),
    },
  });
}

async function hydrateLastStateIfIdle() {
  if (session.status !== "idle") return;
  const data = await api.storage.local.get(LAST_STATE_KEY);
  const last = data[LAST_STATE_KEY];
  if (!last || !["matched", "nomatch", "error"].includes(last.status)) return;
  if (Date.now() - (last.savedAt || 0) > 30 * 60 * 1000) return;
  session = {
    ...createIdleSession(),
    status: last.status,
    tabTitle: last.tabTitle || "",
    tabUrl: last.tabUrl || "",
    result: last.result || null,
    error: last.error || null,
  };
}

function setBadge(text, color, clearAfterMs = 0) {
  if (badgeClearTimer) {
    clearTimeout(badgeClearTimer);
    badgeClearTimer = null;
  }
  api.action.setBadgeText({ text }).catch(() => {});
  if (color) {
    api.action.setBadgeBackgroundColor({ color }).catch(() => {});
    if (typeof api.action.setBadgeTextColor === "function") {
      api.action.setBadgeTextColor({ color: "#ffffff" }).catch(() => {});
    }
  }
  if (clearAfterMs > 0) {
    badgeClearTimer = setTimeout(() => {
      if (!["starting", "listening", "recognizing", "deep_searching"].includes(session.status)) {
        api.action.setBadgeText({ text: "" }).catch(() => {});
      }
    }, clearAfterMs);
  }
}

function broadcastState(extra = {}) {
  session.hasCachedAudio = hasUsableCachedAudio();
  api.runtime
    .sendMessage({
      target: "popup",
      type: "STATE_UPDATE",
      session,
      ...extra,
    })
    .catch(() => {});
}

function isRestrictedUrl(url) {
  if (!url) return false;
  const low = url.toLowerCase();
  return (
    low.startsWith("about:") ||
    low.startsWith("moz-extension://") ||
    low.startsWith("chrome://") ||
    low.startsWith("resource://") ||
    low.startsWith("view-source:") ||
    low.startsWith("https://addons.mozilla.org") ||
    low.startsWith("https://accounts.firefox.com") ||
    low.startsWith("https://support.mozilla.org")
  );
}

async function resolveActiveTab(preferredTabId) {
  if (preferredTabId != null) {
    try {
      const t = await api.tabs.get(preferredTabId);
      if (t) return t;
    } catch {}
  }
  const tabs = await api.tabs.query({ active: true, lastFocusedWindow: true });
  return tabs[0] || null;
}

function sendToContentFrame(tabId, frameId, msg) {
  if (tabId == null) return Promise.resolve();
  return api.tabs
    .sendMessage(tabId, { target: "content", ...msg }, { frameId: frameId ?? 0 })
    .catch(() => {});
}

async function stopActiveCapture({ resetState = true } = {}) {
  const prevId = session.sessionId;
  const prevTabId = session.tabId;
  const prevFrameId = session.frameId;

  if (activeAbort) {
    try {
      activeAbort.abort();
    } catch {}
    activeAbort = null;
  }
  if (activeDeepAbort) {
    try {
      activeDeepAbort.abort();
    } catch {}
    activeDeepAbort = null;
  }

  if (prevId && prevTabId != null) {
    await sendToContentFrame(prevTabId, prevFrameId, {
      type: "STOP_CAPTURE",
      sessionId: prevId,
    });
  }

  if (resetState) {
    session = createIdleSession();
    setBadge("", null);
    await persistLastState(session);
    broadcastState();
  }
}

/**
 * Injected into every frame of the active tab to find which frame has actively
 * playing unmuted <video>/<audio> elements (including inside open Shadow DOMs).
 */
function probeMediaInFrame() {
  let audiblePlaying = 0;
  let playing = 0;
  let total = 0;
  const seen = new Set();

  function walk(node) {
    if (!node || !node.querySelectorAll) return;
    for (const el of node.querySelectorAll("video, audio")) {
      if (seen.has(el)) continue;
      seen.add(el);
      total++;
      if (!el.paused && !el.ended && el.readyState >= 2) {
        playing++;
        if (!el.muted && el.volume > 0) audiblePlaying++;
      }
    }
    const all = node.querySelectorAll("*");
    for (let i = 0; i < all.length; i++) {
      if (all[i].shadowRoot) walk(all[i].shadowRoot);
    }
  }

  walk(document);
  return { audiblePlaying, playing, total };
}

async function pickTargetFrameId(tabId) {
  let results = [];
  try {
    results = await api.scripting.executeScript({
      target: { tabId, allFrames: true },
      func: probeMediaInFrame,
    });
  } catch {
    // Fallback to top frame only if allFrames hits a restricted subframe
    results = await api.scripting.executeScript({
      target: { tabId },
      func: probeMediaInFrame,
    });
  }

  if (!Array.isArray(results) || !results.length) {
    return { frameId: 0, foundMedia: false };
  }

  let best = null;
  for (const r of results) {
    const info = r?.result;
    if (!info) continue;
    const score = info.audiblePlaying * 100 + info.playing * 10 + (info.total > 0 ? 1 : 0);
    if (!best || score > best.score || (score === best.score && r.frameId === 0)) {
      best = { frameId: r.frameId ?? 0, score, info };
    }
  }

  if (!best || best.score === 0) {
    return { frameId: 0, foundMedia: false };
  }
  return { frameId: best.frameId, foundMedia: true };
}

async function startListening(opts = {}) {
  const settings = await getSettings();
  const tab = await resolveActiveTab(opts.tabId);

  if (!tab || tab.id == null) {
    session = {
      ...createIdleSession(),
      status: "error",
      error: "no active tab found to capture",
    };
    setBadge("!", "#ef4444", 6000);
    await persistLastState(session);
    broadcastState();
    return session;
  }

  const tabUrl = opts.tabUrl || tab.url || "";
  const tabTitle = opts.tabTitle || tab.title || "";

  if (isRestrictedUrl(tabUrl)) {
    session = {
      ...createIdleSession(),
      status: "error",
      tabId: tab.id,
      tabTitle,
      tabUrl,
      error: "cannot capture about: or Mozilla system pages — switch to a tab playing audio",
    };
    setBadge("!", "#ef4444", 6000);
    await persistLastState(session);
    broadcastState();
    return session;
  }

  if (["starting", "listening", "recognizing", "deep_searching"].includes(session.status)) {
    await stopActiveCapture({ resetState: false });
  }
  cachedCapture = null;
  activeDeepSession = null;

  const sessionId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  session = {
    ...createIdleSession(),
    status: "starting",
    sessionId,
    tabId: tab.id,
    frameId: 0,
    tabTitle,
    tabUrl,
    durationMs: settings.clipDuration * 1000,
  };
  await persistLastState(createIdleSession());
  setBadge("...", "#3b82f6");
  broadcastState();

  try {
    const { frameId, foundMedia } = await pickTargetFrameId(tab.id);
    if (session.sessionId !== sessionId) return session;

    if (!foundMedia) {
      session = {
        ...createIdleSession(),
        status: "error",
        tabId: tab.id,
        tabTitle,
        tabUrl,
        error: "no playing audio or video found on this tab — start playback and try again",
      };
      setBadge("!", "#ef4444", 6000);
      await persistLastState(session);
      broadcastState();
      return session;
    }

    session.frameId = frameId;

    await api.scripting.executeScript({
      target: { tabId: tab.id, frameIds: [frameId] },
      files: ["ogg-opus-muxer.js", "content-capture.js"],
    });

    if (session.sessionId !== sessionId) return session;

    await api.tabs.sendMessage(
      tab.id,
      {
        target: "content",
        type: "START_CAPTURE",
        sessionId,
        durationSec: settings.clipDuration,
        earlyMatch: settings.earlyMatch,
        earlySec: EARLY_MATCH_SEC,
      },
      { frameId }
    );

    return session;
  } catch (err) {
    let msg = err?.message || "failed to start tab audio capture";
    if (msg.includes("Missing host permission")) {
      msg = "click the audentify icon on the tab you want to listen to";
    }
    session = {
      ...createIdleSession(),
      status: "error",
      tabId: tab.id,
      tabTitle,
      tabUrl,
      error: msg,
    };
    setBadge("!", "#ef4444", 6000);
    await persistLastState(session);
    broadcastState();
    return session;
  }
}

async function postRecognizeOpus(oggBytes, serverUrl, signal) {
  const endpoint = `${normalizeServerUrl(serverUrl)}/api/recognize-opus`;
  let resp;
  try {
    resp = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "audio/ogg" },
      body: oggBytes,
      signal,
    });
  } catch (err) {
    if (err?.name === "AbortError") throw err;
    throw new Error(`cannot reach ${normalizeServerUrl(serverUrl)} — check connection or server permissions`);
  }

  const data = await resp.json().catch(() => ({}));

  if (resp.status === 429) {
    const retry = resp.headers.get("Retry-After");
    const msg =
      data.error ||
      (retry ? `rate limit exceeded — try again in ${retry}s` : "rate limit exceeded — try again shortly");
    const err = new Error(msg);
    err.fatal = true;
    throw err;
  }
  if (!resp.ok) {
    const err = new Error(data.error || `server error (${resp.status})`);
    err.fatal = resp.status >= 400 && resp.status < 500;
    throw err;
  }
  if (data.grpc_status && data.grpc_status !== 0) {
    const msg =
      data.grpc_hint ||
      (data.grpc_status === 13
        ? "recognition service returned an internal error — please try again or use a slightly longer clip"
        : `Google Sound Search error ${data.grpc_status}${data.grpc_message ? `: ${data.grpc_message}` : ""}`);
    throw new Error(msg);
  }
  return data;
}

async function handleOggSubmission({ sessionId, oggBase64, pcm16Base64, durationSec, peakLevel, isEarly }) {
  if (session.sessionId !== sessionId) return;

  const settings = await getSettings();
  const oggBytes = base64ToUint8(oggBase64);

  if (!isEarly && typeof pcm16Base64 === "string" && pcm16Base64.length > 0) {
    try {
      const pcm = pcm16Base64ToFloat32(pcm16Base64);
      if (pcm.length >= SAMPLE_RATE * 2) {
        cachedCapture = {
          pcm,
          sampleRate: SAMPLE_RATE,
          durationSec,
          peakLevel,
          tabTitle: session.tabTitle,
          tabUrl: session.tabUrl,
          capturedAt: Date.now(),
        };
        activeDeepSession = null;
      }
    } catch {
      cachedCapture = null;
    }
  }

  if (isEarly) {
    session.probingEarly = true;
    broadcastState();
  } else {
    session.status = "recognizing";
    session.probingEarly = false;
    setBadge("...", "#3b82f6");
    broadcastState();
  }

  if (!isEarly && activeAbort) {
    try {
      activeAbort.abort();
    } catch {}
  }

  const controller = new AbortController();
  activeAbort = controller;

  try {
    const data = await postRecognizeOpus(oggBytes, settings.serverUrl, controller.signal);
    if (session.sessionId !== sessionId) return;
    if (activeAbort === controller) activeAbort = null;

    if (data.matched && Array.isArray(data.matches) && data.matches.length > 0) {
      if (isEarly) {
        await sendToContentFrame(session.tabId, session.frameId, {
          type: "STOP_CAPTURE",
          sessionId,
        });
      }

      const history = await addHistoryEntry(data.matches[0], {
        tabTitle: session.tabTitle,
        tabUrl: session.tabUrl,
      });

      session = {
        ...session,
        status: "matched",
        probingEarly: false,
        result: {
          matched: true,
          matches: data.matches,
          elapsed_s: data.elapsed_s,
          clip_s: durationSec,
          early: Boolean(isEarly),
          source: formatTabSource(session.tabTitle, session.tabUrl),
          tabTitle: session.tabTitle,
          tabUrl: session.tabUrl,
          timestamp: Date.now() / 1000,
        },
        error: null,
      };
      setBadge("✓", "#22c55e", 12000);
      await persistLastState(session);
      broadcastState({ history });
      return;
    }

    if (isEarly) {
      session.probingEarly = false;
      broadcastState();
      return;
    }

    const wasSilent = typeof peakLevel === "number" && peakLevel < 0.0012;
    session = {
      ...session,
      status: "nomatch",
      probingEarly: false,
      result: {
        matched: false,
        matches: [],
        clip_s: durationSec,
        silent: wasSilent,
        source: formatTabSource(session.tabTitle, session.tabUrl),
        tabTitle: session.tabTitle,
        tabUrl: session.tabUrl,
        timestamp: Date.now() / 1000,
      },
      error: null,
    };
    setBadge("--", "#686874", 5000);
    await persistLastState(session);
    broadcastState();
  } catch (err) {
    if (err?.name === "AbortError") return;
    if (session.sessionId !== sessionId) return;
    if (activeAbort === controller) activeAbort = null;

    if (isEarly && !err?.fatal) {
      session.probingEarly = false;
      broadcastState();
      return;
    }

    if (isEarly) {
      await sendToContentFrame(session.tabId, session.frameId, {
        type: "STOP_CAPTURE",
        sessionId,
      });
    }

    session = {
      ...session,
      status: "error",
      probingEarly: false,
      error: err?.message || "recognition failed",
    };
    setBadge("!", "#ef4444", 8000);
    await persistLastState(session);
    broadcastState();
  }
}

async function encodePcmLocally(pcm, sampleRate) {
  return encodePcmViaWebCodecs(pcm, sampleRate, globalThis.AudentifyOggOpusMuxer);
}

function serializeWeakCandidates(list) {
  return (list || []).slice(0, 5).map((c) => ({
    artist: c.track?.artist || "",
    title: c.track?.title || "",
    youtube_id: c.track?.youtube_id || null,
    youtube_url: c.track?.youtube_url || null,
    shiftLabel: c.shift?.label || null,
    bestScore: typeof c.bestScore === "number" ? Number(c.bestScore.toFixed(1)) : null,
  }));
}

async function runDeepSearch({ extend = false } = {}) {
  if (["starting", "listening", "recognizing", "deep_searching"].includes(session.status)) {
    return session;
  }
  if (!hasUsableCachedAudio()) {
    session = {
      ...session,
      status: "error",
      error: "no recent tab capture in memory — listen to the tab again first",
    };
    setBadge("!", "#ef4444", 6000);
    broadcastState();
    return session;
  }
  if (extend && !activeDeepSession) {
    return runDeepSearch({ extend: false });
  }

  const settings = await getSettings();
  if (!lastHealthDeepConfig) {
    const h = await checkServerHealth(settings.serverUrl);
    if (h.ok && h.deep_search) {
      lastHealthDeepConfig = h.deep_search;
    }
  }
  const deepCfg = lastHealthDeepConfig;
  const concurrency = deepCfg?.parallel ? Math.max(1, Math.min(8, Number(deepCfg.concurrency) || 3)) : 1;
  const defaultMaxProbes = Number(deepCfg?.max_probes) || 16;

  const prevResult = session.result;
  const prevStatus = session.status;
  const capture = cachedCapture;

  if (!extend) {
    activeDeepSession = createExtensionDeepSearchSession({
      pcm: capture.pcm,
      sampleRate: capture.sampleRate,
      apiBase: settings.serverUrl,
      concurrency,
      encodePcm: encodePcmLocally,
    });
  }

  const controller = new AbortController();
  activeDeepAbort = controller;
  const startedAt = Date.now();

  session = {
    ...session,
    status: "deep_searching",
    tabTitle: capture.tabTitle || session.tabTitle,
    tabUrl: capture.tabUrl || session.tabUrl,
    deepProgress: {
      statusText: extend ? "starting extended search…" : "starting deep search…",
      probesUsed: extend && prevResult?.deepProbes ? prevResult.deepProbes : 0,
      maxProbes: extend ? defaultMaxProbes + (Number(deepCfg?.extended_probes) || 8) : defaultMaxProbes,
    },
    error: null,
  };
  setBadge("...", "#3b82f6");
  broadcastState();

  try {
    const onProgress = (p) => {
      if (activeDeepAbort !== controller) return;
      session.deepProgress = {
        statusText: p.statusText || "deep searching…",
        probesUsed: p.probesUsed || 0,
        maxProbes: p.maxProbes || defaultMaxProbes,
      };
      setBadge(p.probesUsed > 0 ? `${p.probesUsed}/${p.maxProbes}` : "...", "#3b82f6");
      broadcastState();
    };

    const summary = extend
      ? await activeDeepSession.runExtendedSearch({ signal: controller.signal, onProgress })
      : await activeDeepSession.runPrimarySearch({ signal: controller.signal, onProgress });

    if (activeDeepAbort !== controller) return session;
    activeDeepAbort = null;

    const elapsedS = Number(((Date.now() - startedAt) / 1000).toFixed(1));
    const source = formatTabSource(capture.tabTitle, capture.tabUrl);

    if (summary.best) {
      const matches = [
        summary.best.track,
        ...(summary.alternateCandidates || []).map((c) => c.track),
      ];
      const history = await addHistoryEntry(summary.best.track, {
        tabTitle: capture.tabTitle,
        tabUrl: capture.tabUrl,
      });

      session = {
        ...session,
        status: "matched",
        deepProgress: null,
        result: {
          matched: true,
          matches,
          elapsed_s: elapsedS,
          clip_s: capture.durationSec,
          early: false,
          deep: true,
          deepProbes: summary.probesUsed,
          shiftLabel: summary.best.shift?.label || null,
          isPossible: summary.status === "possible",
          canExtend: summary.canExtend,
          weakCandidates: serializeWeakCandidates(summary.weakCandidates),
          source,
          tabTitle: capture.tabTitle,
          tabUrl: capture.tabUrl,
          timestamp: Date.now() / 1000,
        },
        error: null,
      };
      setBadge("✓", "#22c55e", 12000);
      await persistLastState(session);
      broadcastState({ history });
      return session;
    }

    session = {
      ...session,
      status: "nomatch",
      deepProgress: null,
      result: {
        matched: false,
        matches: [],
        elapsed_s: elapsedS,
        clip_s: capture.durationSec,
        silent: false,
        deep: true,
        deepProbes: summary.probesUsed,
        canExtend: summary.canExtend,
        weakCandidates: serializeWeakCandidates(summary.weakCandidates),
        source,
        tabTitle: capture.tabTitle,
        tabUrl: capture.tabUrl,
        timestamp: Date.now() / 1000,
      },
      error: null,
    };
    setBadge("--", "#686874", 5000);
    await persistLastState(session);
    broadcastState();
    return session;
  } catch (err) {
    if (activeDeepAbort === controller) activeDeepAbort = null;

    if (err?.name === "AbortError") {
      if (session.status === "deep_searching") {
        session = {
          ...session,
          status: prevStatus === "matched" || prevStatus === "nomatch" ? prevStatus : "idle",
          deepProgress: null,
          result: prevResult || null,
          error: null,
        };
        setBadge("", null);
        broadcastState();
      }
      return session;
    }

    session = {
      ...session,
      status: "error",
      deepProgress: null,
      error: err?.message || "deep search failed",
    };
    setBadge("!", "#ef4444", 8000);
    await persistLastState(session);
    broadcastState();
    return session;
  }
}

async function checkServerHealth(serverUrl) {
  const base = normalizeServerUrl(serverUrl);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const resp = await fetch(`${base}/api/health`, { signal: controller.signal });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok || !data.ok) {
      return { ok: false, error: data.error || `HTTP ${resp.status}`, serverUrl: base };
    }
    if (data.deep_search) {
      lastHealthDeepConfig = data.deep_search;
    }
    return {
      ok: true,
      serverUrl: base,
      backend: data.backend || "google_sound_search",
      public_mode: Boolean(data.public_mode),
      url_mode: Boolean(data.url_mode),
      deep_search: data.deep_search || null,
    };
  } catch (err) {
    return {
      ok: false,
      serverUrl: base,
      error: err?.name === "AbortError" ? "timed out" : "unreachable",
    };
  } finally {
    clearTimeout(timer);
  }
}

api.commands.onCommand.addListener((command) => {
  if (command === "identify-tab") {
    if (["starting", "listening"].includes(session.status)) {
      sendToContentFrame(session.tabId, session.frameId, {
        type: "MATCH_NOW",
        sessionId: session.sessionId,
      });
    } else {
      startListening();
    }
  }
});

let pendingServerUrl = null;

api.permissions?.onAdded?.addListener(async (perms) => {
  const pending = pendingServerUrl;
  if (!pending || Date.now() > pending.expiresAt) {
    pendingServerUrl = null;
    return;
  }
  const origins = Array.isArray(perms?.origins) ? perms.origins : [];
  let matched = origins.includes(pending.pattern);
  if (!matched) {
    try {
      matched = await api.permissions.contains({ origins: [pending.pattern] });
    } catch {
      matched = false;
    }
  }
  if (matched) {
    pendingServerUrl = null;
    await saveSettings({ serverUrl: pending.serverUrl });
  }
});

api.tabs.onRemoved.addListener((tabId) => {
  if (session.tabId === tabId && ["starting", "listening"].includes(session.status)) {
    stopActiveCapture({ resetState: true });
  }
});

api.runtime.onMessage.addListener((msg) => {
  if (!msg || msg.target !== "background") return undefined;

  // --- Messages from content capture script ---
  if (msg.type === "CAPTURE_STARTED") {
    if (session.sessionId === msg.sessionId) {
      session.status = "listening";
      session.elapsedMs = 0;
      setBadge("0s", "#3b82f6");
      broadcastState();
    }
    return Promise.resolve({ ok: true });
  }

  if (msg.type === "CAPTURE_PROGRESS") {
    if (session.sessionId === msg.sessionId && session.status === "listening") {
      session.elapsedMs = msg.elapsedMs;
      session.durationMs = msg.durationMs;
      session.level = msg.level;
      session.silent = Boolean(msg.silent);
      const sec = Math.max(0, Math.floor(msg.elapsedMs / 1000));
      setBadge(session.probingEarly ? "..." : `${sec}s`, "#3b82f6");
      broadcastState();
    }
    return undefined;
  }

  if (msg.type === "CAPTURE_PROBE") {
    handleOggSubmission({ ...msg, isEarly: true });
    return undefined;
  }

  if (msg.type === "CAPTURE_FINAL") {
    handleOggSubmission({ ...msg, isEarly: false });
    return undefined;
  }

  if (msg.type === "CAPTURE_ERROR") {
    if (session.sessionId === msg.sessionId) {
      session = {
        ...session,
        status: "error",
        probingEarly: false,
        error: msg.error || "audio capture failed",
      };
      setBadge("!", "#ef4444", 8000);
      persistLastState(session);
      broadcastState();
    }
    return undefined;
  }

  // --- Messages from popup ---
  if (msg.type === "GET_STATE") {
    return (async () => {
      await hydrateLastStateIfIdle();
      session.hasCachedAudio = hasUsableCachedAudio();
      const [settings, history] = await Promise.all([getSettings(), getHistory()]);
      return { session, settings, history };
    })();
  }

  if (msg.type === "START_LISTEN") {
    return startListening(msg).then((s) => ({ session: s }));
  }

  if (msg.type === "START_DEEP_SEARCH") {
    runDeepSearch({ extend: false });
    return Promise.resolve({ session });
  }

  if (msg.type === "EXTEND_DEEP_SEARCH") {
    runDeepSearch({ extend: true });
    return Promise.resolve({ session });
  }

  if (msg.type === "STOP_DEEP_SEARCH") {
    if (activeDeepAbort) {
      try {
        activeDeepAbort.abort();
      } catch {}
    }
    return Promise.resolve({ session });
  }

  if (msg.type === "MATCH_NOW") {
    if (session.status === "listening" && session.sessionId) {
      sendToContentFrame(session.tabId, session.frameId, {
        type: "MATCH_NOW",
        sessionId: session.sessionId,
      });
    }
    return Promise.resolve({ ok: true });
  }

  if (msg.type === "STOP_LISTEN") {
    return stopActiveCapture({ resetState: true }).then(() => ({ session }));
  }

  if (msg.type === "CLEAR_RESULT") {
    if (!["starting", "listening", "recognizing", "deep_searching"].includes(session.status)) {
      cachedCapture = null;
      activeDeepSession = null;
      session = createIdleSession();
      setBadge("", null);
      return persistLastState(session).then(() => {
        broadcastState();
        return { session };
      });
    }
    return Promise.resolve({ session });
  }

  if (msg.type === "STAGE_PENDING_SERVER_URL") {
    if (msg.serverUrl && msg.pattern) {
      pendingServerUrl = {
        serverUrl: String(msg.serverUrl),
        pattern: String(msg.pattern),
        expiresAt: Date.now() + 120000,
      };
    }
    return Promise.resolve({ ok: true });
  }

  if (msg.type === "SAVE_SETTINGS") {
    if (msg.settings?.serverUrl) pendingServerUrl = null;
    return saveSettings(msg.settings || {}).then((settings) => ({ settings }));
  }

  if (msg.type === "CHECK_HEALTH") {
    return (async () => {
      const url = msg.serverUrl || (await getSettings()).serverUrl;
      return checkServerHealth(url);
    })();
  }

  if (msg.type === "DELETE_HISTORY_ITEM") {
    return (async () => {
      const history = (await getHistory()).filter((x) => x.id !== msg.id);
      await saveHistory(history);
      return { history };
    })();
  }

  if (msg.type === "CLEAR_HISTORY") {
    return (async () => {
      await saveHistory([]);
      return { history: [] };
    })();
  }

  return undefined;
});
