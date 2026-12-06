(() => {
  const $ = (id) => document.getElementById(id);
  const HISTORY_KEY = "audentify_history_v1";
  const MAX_HISTORY = 200;

  const state = {
    mode: "file",
    publicMode: false,
    urlModeAvailable: true,
    ytDlpAvailable: true,
    // Client-side WASM media session (zero upload)
    mediaFile: null,
    mediaInfo: null,
    mediaObjectUrl: null,
    mediaTrackIdx: 0,
    mediaStart: 0,
    mediaDuration: 15,
    mediaVideoCanPlay: false,
    mediaSyncedAudio: false,
    mediaGeneration: 0,
    fileProbing: false,
    fileRecognizing: false,
    extractingCount: 0,
    workerNeedsMount: false,
    trackPreviewUrls: new Map(), // trackIdx -> blob URL
    trackPreviewPromises: new Map(), // trackIdx -> in-flight Promise
    // URL session
    urlSession: null,
    urlStart: 0,
    urlDuration: 15,
    urlPreviewBlobUrl: null,
    // Local per-browser history
    history: [],
    historyQuery: "",
  };

  const els = {
    stagePanel: document.querySelector(".stage-panel"),
    tabs: Array.from(document.querySelectorAll(".mode-tab")),
    controlsFile: $("controls-file"),
    controlsUrl: $("controls-url"),
    // File / Video workspace
    fileDropzone: $("file-dropzone"),
    fileInput: $("file-input"),
    fileUploadProgress: $("file-upload-progress"),
    fileUploadLabel: $("file-upload-label"),
    fileUploadPct: $("file-upload-pct"),
    fileUploadBar: $("file-upload-bar"),
    mediaWorkspace: $("media-workspace"),
    mediaFilename: $("media-filename"),
    mediaMeta: $("media-meta"),
    changeFileBtn: $("change-file-btn"),
    mediaVideo: $("media-video"),
    mediaAudio: $("media-audio"),
    mediaPlayerNote: $("media-player-note"),
    trackSelectorWrap: $("track-selector-wrap"),
    trackCountBadge: $("track-count-badge"),
    trackList: $("track-list"),
    fileTimelineWrap: $("file-timeline-wrap"),
    fileTimeline: $("file-timeline"),
    fileTimelineWindow: $("file-timeline-window"),
    fileTimelinePlayhead: $("file-timeline-playhead"),
    fileTimelineEnd: $("file-timeline-end"),
    fileRegionReadout: $("file-region-readout"),
    fileStartInput: $("file-start-input"),
    fileEndInput: $("file-end-input"),
    usePlayheadBtn: $("use-playhead-btn"),
    useEndPlayheadBtn: $("use-end-playhead-btn"),
    fileDurPills: Array.from(document.querySelectorAll("#file-dur-pills .pill")),
    fileRecognizeWrap: $("file-recognize-wrap"),
    fileRecognizeBtn: $("file-recognize-btn"),
    fileStatus: $("file-status"),
    // URL workspace
    urlDisabledNotice: $("url-disabled-notice"),
    urlControlsBody: $("url-controls-body"),
    urlForm: $("url-form"),
    urlInput: $("url-input"),
    urlProbeBtn: $("url-probe-btn"),
    urlWorkspace: $("url-workspace"),
    urlThumb: $("url-thumb"),
    urlExtractor: $("url-extractor"),
    urlDurationBadge: $("url-duration-badge"),
    urlTitle: $("url-title"),
    urlUploader: $("url-uploader"),
    urlOpenLink: $("url-open-link"),
    urlChaptersWrap: $("url-chapters-wrap"),
    urlChapters: $("url-chapters"),
    urlTimelineWrap: $("url-timeline-wrap"),
    urlTimeline: $("url-timeline"),
    urlTimelineWindow: $("url-timeline-window"),
    urlTimelineEnd: $("url-timeline-end"),
    urlRegionReadout: $("url-region-readout"),
    urlStartInput: $("url-start-input"),
    urlEndInput: $("url-end-input"),
    urlDurPills: Array.from(document.querySelectorAll("#url-dur-pills .pill")),
    urlPreviewBtn: $("url-preview-btn"),
    urlRecognizeBtn: $("url-recognize-btn"),
    urlStatus: $("url-status"),
    urlPreviewBox: $("url-preview-box"),
    urlPreviewAudio: $("url-preview-audio"),
    // Results & History
    resultArea: $("result-area"),
    historyCount: $("history-count"),
    historySearch: $("history-search"),
    historyList: $("history-list"),
    exportHistoryBtn: $("export-history-btn"),
    clearHistoryBtn: $("clear-history-btn"),
    dropOverlay: $("drop-overlay"),
    toast: $("toast"),
  };

  // --- Client-side ffmpeg.wasm Worker bridge ---

  let worker = null;
  let workerReqId = 0;
  const workerPending = new Map();

  function resetFfmpegWorker(reason = "audio worker restarted") {
    const err = new Error(reason);
    for (const [, entry] of workerPending) {
      if (entry.timeoutId) clearTimeout(entry.timeoutId);
      entry.reject(err);
    }
    workerPending.clear();
    if (worker) {
      worker.terminate();
      worker = null;
    }
    state.workerNeedsMount = Boolean(state.mediaFile);
  }

  function getFfmpegWorker() {
    if (worker) return worker;
    worker = new Worker("/ffmpeg-worker.js");
    worker.onmessage = (ev) => {
      const msg = ev.data || {};
      const entry = workerPending.get(msg.id);
      if (!entry) return;
      if (msg.type === "wasm-progress") {
        entry.onWasmProgress?.(msg);
      } else if (msg.type === "task-progress") {
        entry.onTaskProgress?.(msg);
      } else if (msg.type === "ok") {
        if (entry.timeoutId) clearTimeout(entry.timeoutId);
        workerPending.delete(msg.id);
        entry.resolve(msg.result);
      } else if (msg.type === "err") {
        if (entry.timeoutId) clearTimeout(entry.timeoutId);
        workerPending.delete(msg.id);
        entry.reject(new Error(msg.error || "local audio engine error"));
      }
    };
    worker.onerror = (ev) => {
      resetFfmpegWorker(ev.message || "audio worker crashed");
    };
    return worker;
  }

  function callWorker(cmd, payload = {}, callbacks = {}) {
    const w = getFfmpegWorker();
    const id = ++workerReqId;
    return new Promise((resolve, reject) => {
      const entry = { resolve, reject, ...callbacks, timeoutId: null };
      if (callbacks.timeoutMs > 0) {
        entry.timeoutId = setTimeout(() => {
          if (!workerPending.has(id)) return;
          resetFfmpegWorker("track extraction timed out");
        }, callbacks.timeoutMs);
      }
      workerPending.set(id, entry);
      w.postMessage({ id, cmd, ...payload });
    });
  }

  // --- Utilities ---

  let toastTimer = null;
  function showToast(msg) {
    els.toast.textContent = msg;
    els.toast.classList.remove("hidden");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => els.toast.classList.add("hidden"), 2500);
  }

  function esc(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function formatTime(sec) {
    if (sec == null || Number.isNaN(sec)) return "0:00";
    const s = Math.max(0, Math.floor(sec));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const rem = s % 60;
    if (h > 0) return `${h}:${String(m).padStart(2, "0")}:${String(rem).padStart(2, "0")}`;
    return `${m}:${String(rem).padStart(2, "0")}`;
  }

  function parseTime(str) {
    const clean = String(str ?? "").trim();
    if (!clean) return 0;
    if (/^\d+(\.\d+)?$/.test(clean)) return Math.max(0, parseFloat(clean));
    const parts = clean.split(":").map((p) => Number(p));
    if (parts.some((n) => Number.isNaN(n) || n < 0)) return 0;
    if (parts.length === 2) return parts[0] * 60 + parts[1];
    if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
    return 0;
  }

  function formatBytes(n) {
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} kb`;
    if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} mb`;
    return `${(n / (1024 * 1024 * 1024)).toFixed(2)} gb`;
  }

  function timeAgo(ts) {
    const diff = Math.max(0, Math.floor(Date.now() / 1000 - ts));
    if (diff < 60) return "just now";
    if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
    if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
    return `${Math.floor(diff / 86400)}d ago`;
  }

  function copyText(text) {
    if (!navigator.clipboard?.writeText) {
      showToast("copy failed");
      return Promise.resolve(false);
    }
    return navigator.clipboard.writeText(text).then(
      () => {
        showToast(`copied: ${text}`);
        return true;
      },
      () => {
        showToast("copy failed");
        return false;
      }
    );
  }

  const copyResetTimers = new WeakMap();

  function triggerCopyFeedback(el, text) {
    if (!el || !text) return;
    if (!("defaultHint" in el.dataset)) {
      el.dataset.defaultHint = el.dataset.hint || "";
    }
    const defaultHint = el.dataset.defaultHint;
    copyText(text).then((ok) => {
      if (!ok) return;
      el.dataset.hint = "copied!";
      el.classList.add("copied");
      clearTimeout(copyResetTimers.get(el));
      const timer = setTimeout(() => {
        el.dataset.hint = defaultHint;
        el.classList.remove("copied");
      }, 1200);
      copyResetTimers.set(el, timer);
    });
  }

  function bindCopyTrigger(el, text) {
    if (!el || !text) return;
    el.addEventListener("click", () => triggerCopyFeedback(el, text));
  }

  function parseFileSource(source) {
    if (typeof source !== "string" || !source.startsWith("file:")) return null;
    const raw = source.slice(5);
    const m = raw.match(/^(.*?)(\s·\strack\s\d+)$/);
    const filename = (m ? m[1] : raw).trim();
    if (!filename) return null;
    return { filename, rest: m ? m[2] : "" };
  }

  function setStageState(kind) {
    if (!els.stagePanel) return;
    els.stagePanel.classList.toggle("state-searching", kind === "searching");
    els.stagePanel.classList.toggle("state-matched", kind === "matched");
    els.stagePanel.classList.toggle("state-failed", kind === "failed");
  }

  // --- Mode switching ---

  function setMode(mode) {
    state.mode = mode;
    els.tabs.forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.mode === mode);
    });
    els.controlsFile.classList.toggle("hidden", mode !== "file");
    els.controlsUrl.classList.toggle("hidden", mode !== "url");
  }

  // --- Result rendering ---

  function renderMatch(data, extraMeta = "", opts = {}) {
    const matches = data.matches || [];
    if (!matches.length) {
      renderNoMatch(state.mode);
      return;
    }
    const top = matches[0];
    const fullLabel = top.artist ? `${top.artist} - ${top.title}` : top.title;
    const query = encodeURIComponent(`${top.artist || ""} ${top.title || ""}`.trim());
    const ytDirect = Boolean(top.youtube_id || top.youtube_url);
    const ytHref = top.youtube_id
      ? `https://youtu.be/${encodeURIComponent(top.youtube_id)}`
      : top.youtube_url || `https://www.youtube.com/results?search_query=${query}`;
    const directYtHtml = ytDirect
      ? `<a class="action-link" href="${esc(ytHref)}" target="_blank" rel="noopener">YouTube</a>`
      : "";
    const searchYtHtml = ytDirect
      ? ""
      : `<a class="action-link search-link" href="${esc(ytHref)}" target="_blank" rel="noopener">YouTube</a>`;
    const spHref = `https://open.spotify.com/search/${query}`;
    const scHref = `https://soundcloud.com/search?q=${query}`;

    const coverHtml = top.thumbnail_url
      ? `<img class="cover-art" src="${esc(top.thumbnail_url)}" alt="cover art" referrerpolicy="no-referrer" />`
      : `<div class="cover-art mono">no art</div>`;

    const metaParts = [];
    if (data.clip_s) {
      const clipDisp = data.clip_s >= 1 ? Math.round(data.clip_s) : Number(data.clip_s.toFixed(1));
      metaParts.push(`<span class="mono">listened for ${esc(clipDisp)}s</span>`);
    }
    if (data.elapsed_s) metaParts.push(`<span class="mono">matched in ${esc(data.elapsed_s)}s</span>`);
    let copyFilename = null;
    if (extraMeta) {
      const parsedFile = parseFileSource(extraMeta);
      if (parsedFile) {
        copyFilename = parsedFile.filename;
        metaParts.push(
          `<span><button type="button" class="copy-trigger" id="copy-source-file-btn" data-hint="click to copy filename" aria-label="click to copy filename">file:${esc(parsedFile.filename)}</button>${esc(parsedFile.rest)}</span>`
        );
      } else if (opts.copyFilename && extraMeta.startsWith(opts.copyFilename)) {
        copyFilename = opts.copyFilename;
        const rest = extraMeta.slice(opts.copyFilename.length);
        metaParts.push(
          `<span><button type="button" class="copy-trigger" id="copy-source-file-btn" data-hint="click to copy filename" aria-label="click to copy filename">${esc(opts.copyFilename)}</button>${esc(rest)}</span>`
        );
      } else {
        metaParts.push(`<span>${esc(extraMeta)}</span>`);
      }
    }

    let altHtml = "";
    if (matches.length > 1) {
      const items = matches
        .slice(1)
        .map((m) => {
          const q = encodeURIComponent(`${m.artist} ${m.title}`.trim());
          const hasDirectYt = Boolean(m.youtube_id || m.youtube_url);
          const url = m.youtube_id
            ? `https://youtu.be/${encodeURIComponent(m.youtube_id)}`
            : m.youtube_url || `https://www.youtube.com/results?search_query=${q}`;
          const label = hasDirectYt ? "YouTube ↗" : "search on YouTube ↗";
          return `
            <div class="alt-item">
              <span><strong>${esc(m.title)}</strong> — ${esc(m.artist)}</span>
              <a class="action-link" href="${esc(url)}" target="_blank" rel="noopener">${label}</a>
            </div>`;
        })
        .join("");
      altHtml = `<div class="alt-matches"><div class="alt-label">other candidates</div>${items}</div>`;
    }

    const titleHint = top.artist ? "click to copy artist & title" : "click to copy title";
    const artistHtml = top.artist
      ? `<div class="result-artist">
            <button type="button" class="copy-trigger" id="copy-artist-btn" data-hint="click to copy artist name" aria-label="click to copy artist name">${esc(top.artist)}</button>
          </div>`
      : "";

    els.resultArea.innerHTML = `
      <div class="result-card">
        ${coverHtml}
        <div class="result-info">
          <div class="result-kicker">song recognized</div>
          <h3 class="result-title">
            <button type="button" class="copy-trigger" id="copy-title-btn" data-hint="${titleHint}" aria-label="${titleHint}">${esc(top.title)}</button>
          </h3>
          ${artistHtml}
          <div class="result-meta">${metaParts.join("")}</div>
          <div class="result-actions">
            <button type="button" class="action-link" id="copy-match-btn">copy</button>
            ${directYtHtml}
          </div>
          <div class="result-search-group">
            <span class="result-search-label mono">search:</span>
            ${searchYtHtml}
            <a class="action-link search-link" href="${esc(scHref)}" target="_blank" rel="noopener">SoundCloud</a>
            <a class="action-link search-link" href="${esc(spHref)}" target="_blank" rel="noopener">Spotify</a>
          </div>
        </div>
      </div>
      ${altHtml}
    `;
    els.resultArea.classList.remove("hidden");
    setStageState("matched");
    $("copy-match-btn")?.addEventListener("click", () => copyText(fullLabel));
    bindCopyTrigger($("copy-title-btn"), fullLabel);
    if (top.artist) bindCopyTrigger($("copy-artist-btn"), top.artist);
    if (copyFilename) bindCopyTrigger($("copy-source-file-btn"), copyFilename);
  }

  function getWorkspaceStatusEl(mode) {
    return mode === "url" ? els.urlStatus : els.fileStatus;
  }

  function clearWorkspaceStatus(mode) {
    const el = getWorkspaceStatusEl(mode);
    if (!el) return;
    el.classList.add("hidden");
    el.innerHTML = "";
  }

  function renderNoMatch(mode, rangeText = "") {
    const el = getWorkspaceStatusEl(mode);
    if (!el) return;
    if (els.resultArea.querySelector(".result-card.error")) {
      els.resultArea.classList.add("hidden");
      els.resultArea.innerHTML = "";
    }
    const bodyHtml = rangeText
      ? `<span class="workspace-status-label">no match found for</span><span class="workspace-status-range mono">${esc(rangeText)}</span>`
      : `<span class="workspace-status-label">no match found</span>`;
    el.innerHTML = `
      <div class="workspace-status-body">
        ${bodyHtml}
      </div>
      <button type="button" class="workspace-status-close" aria-label="dismiss">×</button>
    `;
    el.classList.add("hidden");
    void el.offsetWidth;
    el.classList.remove("hidden");
    setStageState("failed");
    el.querySelector(".workspace-status-close")?.addEventListener("click", () => {
      clearWorkspaceStatus(mode);
      const hasMatchCard =
        !els.resultArea.classList.contains("hidden") &&
        Boolean(els.resultArea.querySelector(".result-card:not(.error)"));
      setStageState(hasMatchCard ? "matched" : "");
    });
  }

  function renderError(msg) {
    els.resultArea.innerHTML = `
      <div class="result-card error">
        <div class="cover-art mono">err</div>
        <div class="result-info">
          <h3 class="result-title" style="font-size:1.18rem">recognition error</h3>
          <div class="result-artist" style="font-size:0.96rem;color:#ffb4be">${esc(msg)}</div>
        </div>
      </div>
    `;
    els.resultArea.classList.remove("hidden");
    setStageState("failed");
  }

  // --- Shared Interactive Timeline Scrubber helper ---

  const MIN_CLIP_SEC = 2;
  const MAX_CLIP_SEC = 30;

  function syncDurationPills(pills, duration) {
    const rounded = Math.round(duration);
    pills.forEach((p) => p.classList.toggle("active", Number(p.dataset.sec) === rounded));
  }

  function computeDurationFromEnd(rawValue, currentStart, totalDur) {
    let targetEnd = parseTime(rawValue);
    if (totalDur && totalDur > 0) {
      targetEnd = Math.min(totalDur, targetEnd);
    }
    const minClip = totalDur && totalDur > 0 ? Math.min(MIN_CLIP_SEC, totalDur) : MIN_CLIP_SEC;
    const maxClip = totalDur && totalDur > 0 ? Math.min(MAX_CLIP_SEC, totalDur) : MAX_CLIP_SEC;
    const diff = targetEnd - currentStart;
    if (diff < minClip) {
      showToast(`clip length min is ${Math.round(minClip)}s`);
      return minClip;
    }
    if (diff > maxClip) {
      showToast(`clip length max is ${Math.round(maxClip)}s`);
      return maxClip;
    }
    return totalDur && totalDur < MIN_CLIP_SEC ? Number(diff.toFixed(1)) : Math.round(diff);
  }

  function wireTimeInput(inputEl, onCommit) {
    if (!inputEl) return;
    inputEl.addEventListener("change", () => onCommit(inputEl.value));
    inputEl.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        inputEl.blur();
      }
    });
  }

  function wireTimelineScrubber(barEl, windowEl, { getTotal, getStart, getDuration, onChange }) {
    let mode = null; // "start" | "end" | "move" | "seek"
    let grabOffset = 0;
    let anchorStart = 0;
    let anchorEnd = 0;

    function secFromEvent(ev, total) {
      const rect = barEl.getBoundingClientRect();
      const ratio = Math.max(0, Math.min(1, (ev.clientX - rect.left) / rect.width));
      return ratio * total;
    }

    function applyEvent(ev) {
      const total = getTotal();
      if (!total || total <= 0) return;
      const pointerSec = secFromEvent(ev, total);
      const minClip = Math.min(MIN_CLIP_SEC, total);
      const maxClip = Math.min(MAX_CLIP_SEC, total);

      if (mode === "end") {
        const maxEnd = Math.min(total, anchorStart + maxClip);
        const minEnd = Math.min(maxEnd, anchorStart + minClip);
        const clampedEnd = Math.max(minEnd, Math.min(maxEnd, pointerSec));
        const rawDur = clampedEnd - anchorStart;
        const nextDur =
          total >= MIN_CLIP_SEC
            ? Math.max(minClip, Math.min(maxClip, Math.round(rawDur)))
            : Math.max(0.5, Number(rawDur.toFixed(1)));
        onChange({ start: anchorStart, duration: nextDur, startChanged: false });
      } else if (mode === "start") {
        const minStart = Math.max(0, anchorEnd - maxClip);
        const maxStart = Math.max(0, anchorEnd - minClip);
        const clampedStart = Math.max(minStart, Math.min(maxStart, pointerSec));
        const rawDur = anchorEnd - clampedStart;
        const nextDur =
          total >= MIN_CLIP_SEC
            ? Math.max(minClip, Math.min(maxClip, Math.round(rawDur)))
            : Math.max(0.5, Number(rawDur.toFixed(1)));
        const nextStart = Math.max(0, anchorEnd - nextDur);
        onChange({ start: nextStart, duration: nextDur, startChanged: true });
      } else if (mode === "move") {
        const curDur = getDuration();
        const maxStart = Math.max(0, total - minClip);
        const nextStart = Math.max(0, Math.min(maxStart, pointerSec - grabOffset));
        onChange({ start: nextStart, duration: curDur, startChanged: true });
      } else if (mode === "seek") {
        const curDur = getDuration();
        const maxStart = Math.max(0, total - minClip);
        const nextStart = Math.max(0, Math.min(maxStart, pointerSec));
        onChange({ start: nextStart, duration: curDur, startChanged: true });
      }
    }

    barEl.addEventListener("pointerdown", (ev) => {
      const total = getTotal();
      if (!total || total <= 0) return;

      const handle = ev.target.closest(".timeline-handle");
      if (handle) {
        mode = handle.dataset.edge === "end" ? "end" : "start";
        anchorStart = getStart();
        anchorEnd = Math.min(total, anchorStart + getDuration());
        barEl.classList.add("resizing");
      } else if (ev.target.closest(".timeline-window")) {
        mode = "move";
        grabOffset = secFromEvent(ev, total) - getStart();
        windowEl.classList.add("dragging");
      } else {
        mode = "seek";
      }

      barEl.setPointerCapture?.(ev.pointerId);
      if (mode === "seek") {
        applyEvent(ev);
      }
    });

    barEl.addEventListener("pointermove", (ev) => {
      if (!mode) return;
      applyEvent(ev);
    });

    function endDrag() {
      mode = null;
      barEl.classList.remove("resizing");
      windowEl.classList.remove("dragging");
    }

    barEl.addEventListener("pointerup", endDrag);
    barEl.addEventListener("pointercancel", endDrag);
  }

  function updateTimelineVisual(windowEl, readoutEl, endEl, startInput, endInput, durPills, totalDur, start, clipDur) {
    const minClip = totalDur && totalDur > 0 ? Math.min(MIN_CLIP_SEC, totalDur) : MIN_CLIP_SEC;
    const clampedStart =
      totalDur && totalDur > 0 ? Math.max(0, Math.min(start, Math.max(0, totalDur - minClip))) : Math.max(0, start);
    const actualEnd = totalDur && totalDur > 0 ? Math.min(totalDur, clampedStart + clipDur) : clampedStart + clipDur;
    const actualDur = Math.max(0, actualEnd - clampedStart);

    if (totalDur && totalDur > 0) {
      const leftPct = (clampedStart / totalDur) * 100;
      const widthPct = Math.min(100 - leftPct, (actualDur / totalDur) * 100);
      windowEl.style.left = `${leftPct.toFixed(2)}%`;
      windowEl.style.width = `${widthPct.toFixed(2)}%`;
      endEl.textContent = formatTime(totalDur);
    } else {
      windowEl.style.left = "0%";
      windowEl.style.width = "100%";
      endEl.textContent = "—";
    }
    const displayDur = actualDur >= 1 ? Math.round(actualDur) : Number(actualDur.toFixed(1));
    readoutEl.textContent = `${formatTime(clampedStart)} – ${formatTime(actualEnd)} (${displayDur}s)`;
    if (document.activeElement !== startInput) {
      startInput.value = formatTime(clampedStart);
    }
    if (endInput && document.activeElement !== endInput) {
      endInput.value = formatTime(actualEnd);
    }
    if (durPills) {
      syncDurationPills(durPills, clipDur);
    }
    return clampedStart;
  }

  // --- FILE / VIDEO MODE (100% local via ffmpeg.wasm WORKERFS) ---

  function showFileProgress(label, pct) {
    els.fileUploadProgress.classList.remove("hidden");
    els.fileUploadLabel.textContent = label;
    els.fileUploadPct.textContent = `${pct}%`;
    els.fileUploadBar.style.width = `${pct}%`;
  }

  function hideFileProgress() {
    els.fileUploadProgress.classList.add("hidden");
  }

  function syncFileRecognizeButton() {
    const lockedByExtract = state.extractingCount > 0 && !state.fileRecognizing && !state.fileProbing;
    els.fileRecognizeBtn.disabled = state.fileProbing || state.fileRecognizing || state.extractingCount > 0;
    els.fileRecognizeBtn.classList.toggle("is-locked", lockedByExtract);
    if (els.fileRecognizeWrap) {
      if (lockedByExtract) {
        els.fileRecognizeWrap.dataset.hint = "waiting for audio track extraction to finish";
        els.fileRecognizeWrap.classList.add("has-hint");
      } else {
        delete els.fileRecognizeWrap.dataset.hint;
        els.fileRecognizeWrap.classList.remove("has-hint");
      }
    }
  }

  function resetMediaPlayers() {
    state.mediaGeneration += 1;
    els.mediaVideo.pause();
    els.mediaAudio.pause();
    els.mediaVideo.removeAttribute("src");
    els.mediaAudio.removeAttribute("src");
    els.mediaVideo.load();
    els.mediaAudio.load();
    els.mediaVideo.muted = false;
    els.mediaVideo.classList.add("hidden");
    els.mediaAudio.classList.add("hidden");
    els.mediaPlayerNote.classList.add("hidden");
    els.fileTimelinePlayhead.classList.remove("visible");
    state.mediaVideoCanPlay = false;
    state.mediaSyncedAudio = false;
    state.extractingCount = 0;
    state.trackPreviewPromises.clear();
    if (state.mediaObjectUrl) {
      URL.revokeObjectURL(state.mediaObjectUrl);
      state.mediaObjectUrl = null;
    }
    for (const url of state.trackPreviewUrls.values()) {
      URL.revokeObjectURL(url);
    }
    state.trackPreviewUrls.clear();
    syncFileRecognizeButton();
  }

  function getActiveMediaPlayer() {
    if (!els.mediaVideo.classList.contains("hidden") && state.mediaVideoCanPlay) {
      return els.mediaVideo;
    }
    if (!els.mediaAudio.classList.contains("hidden")) {
      return els.mediaAudio;
    }
    return els.mediaVideo;
  }

  function updateFileTimeline() {
    const dur = state.mediaInfo?.duration || 0;
    state.mediaStart = updateTimelineVisual(
      els.fileTimelineWindow,
      els.fileRegionReadout,
      els.fileTimelineEnd,
      els.fileStartInput,
      els.fileEndInput,
      els.fileDurPills,
      dur,
      state.mediaStart,
      state.mediaDuration
    );
  }

  function renderTrackSelector() {
    const tracks = state.mediaInfo?.audio_tracks || [];
    if (!tracks.length) {
      els.trackSelectorWrap.classList.add("hidden");
      return;
    }
    els.trackSelectorWrap.classList.remove("hidden");
    els.trackCountBadge.textContent =
      tracks.length === 1 ? "1 audio track" : `${tracks.length} tracks (multi-track)`;
    els.trackList.innerHTML = tracks
      .map(
        (t) => `
        <button type="button" class="track-chip ${t.audio_index === state.mediaTrackIdx ? "active" : ""}" data-track="${t.audio_index}">
          ${esc(t.label)}
        </button>`
      )
      .join("");
  }

  async function ensureLocalTrackPreviewUrl(trackIdx) {
    if (state.trackPreviewUrls.has(trackIdx)) {
      return state.trackPreviewUrls.get(trackIdx);
    }
    if (state.trackPreviewPromises.has(trackIdx)) {
      return state.trackPreviewPromises.get(trackIdx);
    }
    const gen = state.mediaGeneration;
    els.mediaPlayerNote.textContent = `extracting audio track ${trackIdx + 1} locally in browser…`;
    els.mediaPlayerNote.classList.remove("hidden");

    state.extractingCount += 1;
    syncFileRecognizeButton();

    const p = (async () => {
      try {
        if (state.workerNeedsMount && state.mediaFile) {
          await callWorker("probe", { file: state.mediaFile });
          state.workerNeedsMount = false;
        }
        const { buffer, mime } = await callWorker(
          "preview",
          { track: trackIdx },
          {
            timeoutMs: 90000,
            onTaskProgress: ({ pct, phase }) => {
              if (state.mediaGeneration !== gen || state.mediaTrackIdx !== trackIdx) return;
              const verb = phase === "transcoding" ? "transcoding" : "extracting";
              els.mediaPlayerNote.textContent =
                pct > 0
                  ? `${verb} audio track ${trackIdx + 1} locally… ${pct}%`
                  : `${verb} audio track ${trackIdx + 1} locally…`;
            },
          }
        );
        const blobUrl = URL.createObjectURL(new Blob([buffer], { type: mime || "audio/mpeg" }));
        if (state.mediaGeneration === gen) {
          state.trackPreviewUrls.set(trackIdx, blobUrl);
        } else {
          URL.revokeObjectURL(blobUrl);
        }
        return blobUrl;
      } catch (err) {
        state.workerNeedsMount = true;
        throw err;
      } finally {
        if (state.mediaGeneration === gen) {
          state.trackPreviewPromises.delete(trackIdx);
          state.extractingCount = Math.max(0, state.extractingCount - 1);
          syncFileRecognizeButton();
        }
      }
    })();

    state.trackPreviewPromises.set(trackIdx, p);
    return p;
  }

  async function activateMediaTrack(trackIdx, preserveTime = true) {
    if (!state.mediaInfo) return;
    const prevPlayer = getActiveMediaPlayer();
    const curTime = preserveTime ? prevPlayer.currentTime || 0 : 0;
    const wasPlaying = !prevPlayer.paused;

    state.mediaTrackIdx = trackIdx;
    renderTrackSelector();

    const hasVideo = Boolean(state.mediaInfo.has_video);

    if (hasVideo && state.mediaVideoCanPlay) {
      if (trackIdx === 0) {
        state.mediaSyncedAudio = false;
        els.mediaAudio.pause();
        els.mediaAudio.classList.add("hidden");
        els.mediaVideo.muted = false;
        els.mediaPlayerNote.classList.add("hidden");
      } else {
        try {
          const trackUrl = await ensureLocalTrackPreviewUrl(trackIdx);
          if (state.mediaTrackIdx !== trackIdx) return;
          state.mediaSyncedAudio = true;
          els.mediaVideo.muted = true;
          els.mediaAudio.classList.add("hidden");
          els.mediaPlayerNote.textContent = `previewing locally extracted audio track ${trackIdx + 1} synced to video`;
          els.mediaPlayerNote.classList.remove("hidden");
          els.mediaAudio.src = trackUrl;
          els.mediaAudio.currentTime = curTime;
          if (wasPlaying) els.mediaAudio.play().catch(() => {});
        } catch (err) {
          els.mediaPlayerNote.textContent = `track preview unavailable (${err.message}); recognition still uses track ${trackIdx + 1}`;
          els.mediaPlayerNote.classList.remove("hidden");
        }
      }
    } else {
      state.mediaSyncedAudio = false;
      els.mediaVideo.classList.add("hidden");
      els.mediaAudio.classList.remove("hidden");
      if (trackIdx === 0 && !hasVideo && state.mediaObjectUrl) {
        els.mediaAudio.src = state.mediaObjectUrl;
        els.mediaPlayerNote.classList.add("hidden");
      } else {
        try {
          const trackUrl = await ensureLocalTrackPreviewUrl(trackIdx);
          if (state.mediaTrackIdx !== trackIdx) return;
          els.mediaAudio.src = trackUrl;
          if (hasVideo) {
            els.mediaPlayerNote.textContent = `playing locally extracted audio track ${trackIdx + 1} (video codec not natively playable in this browser)`;
            els.mediaPlayerNote.classList.remove("hidden");
          } else {
            els.mediaPlayerNote.classList.add("hidden");
          }
        } catch (err) {
          els.mediaPlayerNote.textContent = `track preview unavailable (${err.message}); recognition still works`;
          els.mediaPlayerNote.classList.remove("hidden");
          return;
        }
      }
      els.mediaAudio.addEventListener(
        "loadedmetadata",
        () => {
          if (curTime > 0 && curTime < (els.mediaAudio.duration || Infinity)) {
            els.mediaAudio.currentTime = curTime;
          }
          if (wasPlaying) els.mediaAudio.play().catch(() => {});
        },
        { once: true }
      );
    }
  }

  function setupMediaPreview(file, info) {
    resetMediaPlayers();
    setStageState("");
    state.mediaFile = file;
    state.mediaInfo = info;
    state.mediaTrackIdx = 0;
    state.mediaStart = 0;
    state.mediaObjectUrl = URL.createObjectURL(file);

    const parts = [];
    if (info.duration) parts.push(formatTime(info.duration));
    parts.push(formatBytes(file.size));
    if (info.has_video) parts.push(`video (${(info.video_codec || "video").toLowerCase()})`);
    parts.push(`${info.audio_tracks.length} audio track${info.audio_tracks.length === 1 ? "" : "s"}`);

    els.mediaFilename.textContent = file.name;
    els.mediaMeta.textContent = parts.join(" · ");
    els.fileDropzone.classList.add("hidden");
    els.mediaWorkspace.classList.remove("hidden");

    renderTrackSelector();
    updateFileTimeline();

    if (info.has_video) {
      els.mediaVideo.classList.remove("hidden");
      els.mediaVideo.src = state.mediaObjectUrl;
      els.mediaVideo.onloadedmetadata = () => {
        state.mediaVideoCanPlay = true;
      };
      els.mediaVideo.onerror = () => {
        state.mediaVideoCanPlay = false;
        activateMediaTrack(state.mediaTrackIdx, false);
      };
    } else {
      els.mediaAudio.classList.remove("hidden");
      els.mediaAudio.src = state.mediaObjectUrl;
      els.mediaAudio.onerror = () => {
        activateMediaTrack(state.mediaTrackIdx, false);
      };
    }
  }

  els.mediaVideo.addEventListener("play", () => {
    if (!state.mediaSyncedAudio) return;
    els.mediaAudio.currentTime = els.mediaVideo.currentTime;
    els.mediaAudio.play().catch(() => {});
  });
  els.mediaVideo.addEventListener("pause", () => {
    if (!state.mediaSyncedAudio) return;
    els.mediaAudio.pause();
  });
  els.mediaVideo.addEventListener("seeked", () => {
    if (!state.mediaSyncedAudio) return;
    els.mediaAudio.currentTime = els.mediaVideo.currentTime;
  });
  els.mediaVideo.addEventListener("ratechange", () => {
    if (!state.mediaSyncedAudio) return;
    els.mediaAudio.playbackRate = els.mediaVideo.playbackRate;
  });

  function onMediaTimeUpdate(playerEl) {
    const dur = state.mediaInfo?.duration || playerEl.duration || 0;
    if (!dur) return;
    const pct = Math.max(0, Math.min(100, (playerEl.currentTime / dur) * 100));
    els.fileTimelinePlayhead.style.left = `${pct.toFixed(2)}%`;
    els.fileTimelinePlayhead.classList.add("visible");
  }
  els.mediaVideo.addEventListener("timeupdate", () => onMediaTimeUpdate(els.mediaVideo));
  els.mediaAudio.addEventListener("timeupdate", () => {
    if (!state.mediaSyncedAudio) onMediaTimeUpdate(els.mediaAudio);
  });

  async function loadMediaFile(file) {
    if (!file) return;
    if (state.mode !== "file") setMode("file");
    clearWorkspaceStatus("file");
    state.fileProbing = true;
    syncFileRecognizeButton();
    showFileProgress(`inspecting ${file.name} locally…`, 15);
    try {
      const info = await callWorker(
        "probe",
        { file },
        {
          onWasmProgress: ({ pct }) => {
            showFileProgress(
              pct < 100 ? "loading local wasm audio engine (cached after first run)…" : `probing ${file.name}…`,
              pct
            );
          },
        }
      );
      state.workerNeedsMount = false;
      hideFileProgress();
      setupMediaPreview(file, info);
    } catch (err) {
      hideFileProgress();
      renderError(err.message);
    } finally {
      state.fileProbing = false;
      syncFileRecognizeButton();
    }
  }

  async function recognizeCurrentMedia() {
    if (!state.mediaFile || !state.mediaInfo || state.extractingCount > 0) return;
    const file = state.mediaFile;
    const info = state.mediaInfo;
    clearWorkspaceStatus("file");
    state.fileRecognizing = true;
    setStageState("searching");
    syncFileRecognizeButton();
    els.fileRecognizeBtn.textContent = "slicing locally…";
    try {
      if (state.workerNeedsMount) {
        await callWorker("probe", { file });
        state.workerNeedsMount = false;
      }
      const oggBuffer = await callWorker("slice", {
        start: Number(state.mediaStart.toFixed(2)),
        duration: state.mediaDuration,
        track: state.mediaTrackIdx,
      });

      els.fileRecognizeBtn.textContent = "matching…";
      const resp = await fetch("/api/recognize-opus", {
        method: "POST",
        headers: { "Content-Type": "audio/ogg" },
        body: oggBuffer,
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok) throw new Error(data.error || `server error (${resp.status})`);
      if (data.grpc_status && data.grpc_status !== 0) {
        throw new Error(`Google S3 gRPC error ${data.grpc_status}: ${data.grpc_message || ""}`);
      }
      if (data.matched) {
        const totalDur = info.duration || 0;
        const clipSec =
          totalDur > 0
            ? Math.max(0, Math.min(totalDur, state.mediaStart + state.mediaDuration) - state.mediaStart)
            : state.mediaDuration;
        const trackSuffix = info.audio_tracks.length > 1 ? ` · track ${state.mediaTrackIdx + 1}` : "";
        const extra = `${file.name}${trackSuffix} @ ${formatTime(state.mediaStart)}`;
        addHistoryEntry(data.matches[0], `file:${file.name}${trackSuffix}`);
        renderMatch({ ...data, clip_s: clipSec }, extra, { copyFilename: file.name });
      } else {
        const totalDur = info.duration || 0;
        const endSec =
          totalDur > 0 ? Math.min(totalDur, state.mediaStart + state.mediaDuration) : state.mediaStart + state.mediaDuration;
        const trackSuffix = info.audio_tracks.length > 1 ? ` · track ${state.mediaTrackIdx + 1}` : "";
        const rangeText = `${formatTime(state.mediaStart)}–${formatTime(endSec)}${trackSuffix}`;
        renderNoMatch("file", rangeText);
      }
    } catch (err) {
      renderError(err.message);
    } finally {
      state.fileRecognizing = false;
      els.fileRecognizeBtn.textContent = "recognize selection";
      syncFileRecognizeButton();
    }
  }

  // --- URL MODE ---

  function updateUrlTimeline() {
    const dur = state.urlSession?.duration || 0;
    state.urlStart = updateTimelineVisual(
      els.urlTimelineWindow,
      els.urlRegionReadout,
      els.urlTimelineEnd,
      els.urlStartInput,
      els.urlEndInput,
      els.urlDurPills,
      dur,
      state.urlStart,
      state.urlDuration
    );
  }

  function clearUrlPreview() {
    els.urlPreviewAudio.pause();
    els.urlPreviewAudio.removeAttribute("src");
    els.urlPreviewBox.classList.add("hidden");
    if (state.urlPreviewBlobUrl) {
      URL.revokeObjectURL(state.urlPreviewBlobUrl);
      state.urlPreviewBlobUrl = null;
    }
  }

  async function probeUrl(rawUrl) {
    const url = rawUrl.trim();
    if (!url) return;
    els.urlProbeBtn.disabled = true;
    els.urlProbeBtn.textContent = "loading…";
    clearWorkspaceStatus("url");
    clearUrlPreview();
    try {
      const resp = await fetch("/api/url/probe", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url }),
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok) throw new Error(data.error || `failed to load url (${resp.status})`);

      state.urlSession = data;
      state.urlStart = data.initial_start || 0;

      els.urlExtractor.textContent = data.extractor || "web";
      els.urlDurationBadge.textContent = data.is_live
        ? "live"
        : data.duration
        ? formatTime(data.duration)
        : "unknown length";
      els.urlTitle.textContent = data.title || url;
      els.urlUploader.textContent = data.uploader || "";
      els.urlOpenLink.href = data.webpage_url || url;

      if (data.thumbnail) {
        els.urlThumb.src = data.thumbnail;
        els.urlThumb.classList.remove("hidden");
      } else {
        els.urlThumb.classList.add("hidden");
      }

      const chapters = data.chapters || [];
      if (chapters.length > 0) {
        els.urlChaptersWrap.classList.remove("hidden");
        els.urlChapters.innerHTML = chapters
          .map(
            (ch) => `
            <button type="button" class="chapter-chip" data-start="${ch.start_time}">
              <span class="ch-time mono">${formatTime(ch.start_time)}</span>
              <span>${esc(ch.title || "chapter")}</span>
            </button>`
          )
          .join("");
      } else {
        els.urlChaptersWrap.classList.add("hidden");
      }

      els.urlTimelineWrap.classList.toggle("hidden", Boolean(data.is_live || !data.duration));
      els.urlWorkspace.classList.remove("hidden");
      setStageState("");
      updateUrlTimeline();
      if (data.initial_start > 0) {
        showToast(`jumped to url timestamp ${formatTime(data.initial_start)}`);
      }
    } catch (err) {
      renderError(err.message);
    } finally {
      els.urlProbeBtn.disabled = false;
      els.urlProbeBtn.textContent = "load url";
    }
  }

  async function previewUrlSlice() {
    if (!state.urlSession) return;
    els.urlPreviewBtn.disabled = true;
    els.urlPreviewBtn.textContent = "fetching slice…";
    try {
      const params = new URLSearchParams({
        start: String(state.urlStart.toFixed(1)),
        duration: String(state.urlDuration),
      });
      const resp = await fetch(`/api/url/${encodeURIComponent(state.urlSession.url_id)}/preview?${params.toString()}`);
      if (!resp.ok) {
        const d = await resp.json().catch(() => ({}));
        throw new Error(d.error || `preview failed (${resp.status})`);
      }
      const blob = await resp.blob();
      clearUrlPreview();
      state.urlPreviewBlobUrl = URL.createObjectURL(blob);
      els.urlPreviewAudio.src = state.urlPreviewBlobUrl;
      els.urlPreviewBox.classList.remove("hidden");
      els.urlPreviewAudio.play().catch(() => {});
    } catch (err) {
      renderError(err.message);
    } finally {
      els.urlPreviewBtn.disabled = false;
      els.urlPreviewBtn.textContent = "preview slice";
    }
  }

  async function recognizeUrlRegion() {
    if (!state.urlSession) return;
    const sess = state.urlSession;
    clearWorkspaceStatus("url");
    setStageState("searching");
    els.urlRecognizeBtn.disabled = true;
    els.urlRecognizeBtn.textContent = "recognizing…";
    try {
      const resp = await fetch(`/api/url/${encodeURIComponent(sess.url_id)}/recognize`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          start: state.urlStart,
          duration: state.urlDuration,
        }),
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok) throw new Error(data.error || `recognition failed (${resp.status})`);
      if (data.grpc_status && data.grpc_status !== 0) {
        throw new Error(`Google S3 gRPC error ${data.grpc_status}: ${data.grpc_message || ""}`);
      }
      if (data.matched) {
        const totalDur = sess.duration || 0;
        const clipSec =
          totalDur > 0
            ? Math.max(0, Math.min(totalDur, state.urlStart + state.urlDuration) - state.urlStart)
            : state.urlDuration;
        const src = `${(sess.extractor || "url").toLowerCase()}:${sess.title.slice(0, 48)}`;
        addHistoryEntry(data.matches[0], src);
        renderMatch({ ...data, clip_s: clipSec }, `${sess.extractor} @ ${formatTime(state.urlStart)}`);
      } else {
        const totalDur = sess.duration || 0;
        const endSec =
          totalDur > 0 ? Math.min(totalDur, state.urlStart + state.urlDuration) : state.urlStart + state.urlDuration;
        renderNoMatch("url", `${formatTime(state.urlStart)}–${formatTime(endSec)}`);
      }
    } catch (err) {
      renderError(err.message);
    } finally {
      els.urlRecognizeBtn.disabled = false;
      els.urlRecognizeBtn.textContent = "recognize region";
    }
  }

  // --- Per-browser localStorage History ---

  function loadHistory() {
    try {
      const raw = localStorage.getItem(HISTORY_KEY);
      const parsed = raw ? JSON.parse(raw) : [];
      state.history = Array.isArray(parsed) ? parsed : [];
    } catch {
      state.history = [];
    }
    renderHistory();
  }

  function saveHistory() {
    try {
      localStorage.setItem(HISTORY_KEY, JSON.stringify(state.history.slice(0, MAX_HISTORY)));
    } catch {}
  }

  function addHistoryEntry(match, source) {
    const entry = {
      id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
      timestamp: Date.now() / 1000,
      source,
      ...match,
    };
    state.history.unshift(entry);
    if (state.history.length > MAX_HISTORY) state.history.length = MAX_HISTORY;
    saveHistory();
    renderHistory();
  }

  function deleteHistoryEntry(id) {
    state.history = state.history.filter((x) => x.id !== id);
    saveHistory();
    renderHistory();
  }

  function clearHistory() {
    state.history = [];
    saveHistory();
    renderHistory();
  }

  function renderHistory() {
    els.historyCount.textContent = String(state.history.length);
    const q = state.historyQuery.trim().toLowerCase();
    const filtered = q
      ? state.history.filter((item) =>
          `${item.artist || ""} ${item.title || ""} ${item.album || ""} ${item.source || ""}`
            .toLowerCase()
            .includes(q)
        )
      : state.history;

    if (!filtered.length) {
      els.historyList.innerHTML = `<div class="history-empty">${
        state.history.length ? "no matches match your filter" : "no matches recorded yet"
      }</div>`;
      return;
    }
    els.historyList.innerHTML = filtered
      .map((item) => {
        const thumb = item.thumbnail_url
          ? `<img class="history-thumb" src="${esc(item.thumbnail_url)}" alt="" referrerpolicy="no-referrer" />`
          : `<div class="history-thumb mono">--</div>`;
        const fileSrc = parseFileSource(item.source || "");
        const subHtml = fileSrc
          ? `<span class="history-sub-prefix">${esc(timeAgo(item.timestamp))} · </span><button type="button" class="copy-trigger history-file-copy" data-action="copy-file" data-filename="${esc(fileSrc.filename)}" data-hint="click to copy filename" aria-label="click to copy filename"><span class="copy-trigger-label">file:${esc(fileSrc.filename)}</span></button>${fileSrc.rest ? `<span class="history-sub-rest">${esc(fileSrc.rest)}</span>` : ""}`
          : `<span class="history-sub-text">${esc(timeAgo(item.timestamp))} · ${esc(item.source || "")}</span>`;
        return `
          <div class="history-item" data-id="${esc(item.id)}">
            ${thumb}
            <div class="history-text">
              <div class="history-title">${esc(item.title)}</div>
              <div class="history-artist">${esc(item.artist)}</div>
              <div class="history-sub">${subHtml}</div>
            </div>
            <div class="history-btns">
              <button class="mini-btn" title="copy" data-action="copy">copy</button>
              <button class="mini-btn" title="delete" data-action="delete">×</button>
            </div>
          </div>`;
      })
      .join("");
  }

  function exportHistoryJson() {
    if (!state.history.length) {
      showToast("history is empty");
      return;
    }
    const blob = new Blob([JSON.stringify(state.history, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `audentify-matches-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    showToast(`exported ${state.history.length} matches`);
  }

  // --- Init ---

  async function init() {
    loadHistory();
    try {
      const health = await (await fetch("/api/health")).json();
      state.publicMode = Boolean(health.public_mode);
      state.ytDlpAvailable = Boolean(health.yt_dlp);
      state.urlModeAvailable = health.url_mode !== undefined ? Boolean(health.url_mode) : state.ytDlpAvailable;
    } catch {}

    if (els.urlDisabledNotice && els.urlControlsBody) {
      if (state.publicMode) {
        els.urlDisabledNotice.classList.remove("hidden");
        els.urlControlsBody.classList.add("hidden");
      } else if (!state.urlModeAvailable) {
        const urlTab = els.tabs.find((t) => t.dataset.mode === "url");
        if (urlTab) urlTab.disabled = true;
      }
    }
    const prefillUrl = new URLSearchParams(window.location.search).get("url")?.trim();
    if (prefillUrl && state.urlModeAvailable && !state.publicMode) {
      setMode("url");
      els.urlInput.value = prefillUrl;
      try {
        const cleanUrl = new URL(window.location.href);
        cleanUrl.searchParams.delete("url");
        window.history.replaceState({}, "", cleanUrl.toString());
      } catch {}
      probeUrl(prefillUrl);
    } else {
      setMode("file");
    }
  }

  // --- Event Wiring ---

  els.tabs.forEach((btn) => btn.addEventListener("click", () => setMode(btn.dataset.mode)));

  els.fileDropzone.addEventListener("click", () => els.fileInput.click());
  els.changeFileBtn.addEventListener("click", () => els.fileInput.click());
  els.fileInput.addEventListener("change", () => {
    const f = els.fileInput.files?.[0];
    if (f) {
      loadMediaFile(f);
      els.fileInput.value = "";
    }
  });

  els.trackList.addEventListener("click", (e) => {
    const chip = e.target.closest("[data-track]");
    if (!chip) return;
    activateMediaTrack(Number(chip.dataset.track), true);
  });

  wireTimelineScrubber(els.fileTimeline, els.fileTimelineWindow, {
    getTotal: () => state.mediaInfo?.duration || 0,
    getStart: () => state.mediaStart,
    getDuration: () => state.mediaDuration,
    onChange: ({ start, duration, startChanged }) => {
      state.mediaStart = start;
      state.mediaDuration = duration;
      updateFileTimeline();
      if (startChanged) {
        const player = getActiveMediaPlayer();
        if (player && Number.isFinite(player.duration)) {
          player.currentTime = Math.min(player.duration, state.mediaStart);
        }
      }
    },
  });

  wireTimeInput(els.fileStartInput, (val) => {
    state.mediaStart = parseTime(val);
    updateFileTimeline();
  });

  wireTimeInput(els.fileEndInput, (val) => {
    const total = state.mediaInfo?.duration || 0;
    state.mediaDuration = computeDurationFromEnd(val, state.mediaStart, total);
    updateFileTimeline();
  });

  els.usePlayheadBtn.addEventListener("click", () => {
    const player = getActiveMediaPlayer();
    if (!player) return;
    state.mediaStart = player.currentTime || 0;
    updateFileTimeline();
    showToast(`start set to ${formatTime(state.mediaStart)}`);
  });

  els.useEndPlayheadBtn.addEventListener("click", () => {
    const player = getActiveMediaPlayer();
    if (!player) return;
    const total = state.mediaInfo?.duration || 0;
    let targetEnd = player.currentTime || 0;
    if (total > 0) targetEnd = Math.min(total, targetEnd);
    const minClip = total > 0 ? Math.min(MIN_CLIP_SEC, total) : MIN_CLIP_SEC;
    const maxClip = total > 0 ? Math.min(MAX_CLIP_SEC, total) : MAX_CLIP_SEC;

    if (targetEnd < minClip) {
      state.mediaStart = 0;
      state.mediaDuration = minClip;
      updateFileTimeline();
      showToast(`clip length min is ${Math.round(minClip)}s`);
      return;
    }

    const diff = targetEnd - state.mediaStart;
    if (diff > maxClip) {
      state.mediaStart = Math.max(0, targetEnd - maxClip);
      state.mediaDuration = maxClip;
      updateFileTimeline();
      showToast(`end set to ${formatTime(targetEnd)} (max ${Math.round(maxClip)}s)`);
    } else if (diff < minClip) {
      const keepDur = diff <= 0 ? Math.min(maxClip, Math.max(minClip, state.mediaDuration)) : minClip;
      state.mediaStart = Math.max(0, targetEnd - keepDur);
      state.mediaDuration = Math.max(minClip, targetEnd - state.mediaStart);
      updateFileTimeline();
      showToast(`end set to ${formatTime(targetEnd)}`);
    } else {
      state.mediaDuration = diff;
      updateFileTimeline();
      showToast(`end set to ${formatTime(targetEnd)}`);
    }
  });

  els.fileDurPills.forEach((pill) => {
    pill.addEventListener("click", () => {
      state.mediaDuration = Number(pill.dataset.sec);
      els.fileDurPills.forEach((p) => p.classList.toggle("active", p === pill));
      updateFileTimeline();
    });
  });

  els.fileRecognizeBtn.addEventListener("click", recognizeCurrentMedia);

  // URL controls
  els.urlForm.addEventListener("submit", (e) => {
    e.preventDefault();
    probeUrl(els.urlInput.value);
  });

  els.urlChapters.addEventListener("click", (e) => {
    const chip = e.target.closest("[data-start]");
    if (!chip) return;
    state.urlStart = Number(chip.dataset.start) || 0;
    updateUrlTimeline();
  });

  els.urlChaptersWrap.addEventListener(
    "wheel",
    (e) => {
      if (els.urlChapters.scrollWidth <= els.urlChapters.clientWidth) return;
      if (Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return;
      e.preventDefault();
      let delta = e.deltaY;
      if (e.deltaMode === 1) delta *= 32;
      else if (e.deltaMode === 2) delta *= els.urlChapters.clientWidth;
      els.urlChapters.scrollLeft += delta;
    },
    { passive: false }
  );

  wireTimelineScrubber(els.urlTimeline, els.urlTimelineWindow, {
    getTotal: () => state.urlSession?.duration || 0,
    getStart: () => state.urlStart,
    getDuration: () => state.urlDuration,
    onChange: ({ start, duration }) => {
      state.urlStart = start;
      state.urlDuration = duration;
      updateUrlTimeline();
    },
  });

  wireTimeInput(els.urlStartInput, (val) => {
    state.urlStart = parseTime(val);
    updateUrlTimeline();
  });

  wireTimeInput(els.urlEndInput, (val) => {
    const total = state.urlSession?.duration || 0;
    state.urlDuration = computeDurationFromEnd(val, state.urlStart, total);
    updateUrlTimeline();
  });

  els.urlDurPills.forEach((pill) => {
    pill.addEventListener("click", () => {
      state.urlDuration = Number(pill.dataset.sec);
      els.urlDurPills.forEach((p) => p.classList.toggle("active", p === pill));
      updateUrlTimeline();
    });
  });

  els.urlPreviewBtn.addEventListener("click", previewUrlSlice);
  els.urlRecognizeBtn.addEventListener("click", recognizeUrlRegion);

  // Global drag & drop
  let dragDepth = 0;
  window.addEventListener("dragenter", (e) => {
    if (!e.dataTransfer?.types?.includes("Files")) return;
    e.preventDefault();
    dragDepth++;
    els.dropOverlay.classList.remove("hidden");
  });
  window.addEventListener("dragover", (e) => {
    if (!e.dataTransfer?.types?.includes("Files")) return;
    e.preventDefault();
  });
  window.addEventListener("dragleave", () => {
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) els.dropOverlay.classList.add("hidden");
  });
  window.addEventListener("drop", (e) => {
    e.preventDefault();
    dragDepth = 0;
    els.dropOverlay.classList.add("hidden");
    const file = e.dataTransfer?.files?.[0];
    if (file) {
      loadMediaFile(file);
    }
  });

  // History controls
  els.historySearch.addEventListener("input", () => {
    state.historyQuery = els.historySearch.value;
    renderHistory();
  });
  els.exportHistoryBtn.addEventListener("click", exportHistoryJson);
  els.clearHistoryBtn.addEventListener("click", () => {
    if (!state.history.length) return;
    clearHistory();
    showToast("history cleared");
  });

  els.historyList.addEventListener("click", (e) => {
    const itemEl = e.target.closest(".history-item");
    if (!itemEl) return;
    const id = itemEl.dataset.id;
    const item = state.history.find((x) => x.id === id);
    if (!item) return;

    const btn = e.target.closest("[data-action]");
    if (btn) {
      const action = btn.dataset.action;
      e.stopPropagation();
      if (action === "copy") {
        copyText(item.artist ? `${item.artist} - ${item.title}` : item.title);
      } else if (action === "copy-file") {
        triggerCopyFeedback(btn, btn.dataset.filename || "");
      } else if (action === "delete") {
        deleteHistoryEntry(id);
      }
      return;
    }

    renderMatch({ matches: [item] }, item.source || "");
  });

  // Keyboard shortcut: Space to play/pause preview
  window.addEventListener("keydown", (e) => {
    if (e.code !== "Space") return;
    const tag = document.activeElement?.tagName;
    if (tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA" || tag === "BUTTON") return;
    if (state.mode === "file" && state.mediaInfo) {
      const player = getActiveMediaPlayer();
      if (player) {
        e.preventDefault();
        if (player.paused) player.play().catch(() => {});
        else player.pause();
      }
    } else if (state.mode === "url" && state.urlSession && els.urlPreviewAudio.src) {
      e.preventDefault();
      if (els.urlPreviewAudio.paused) els.urlPreviewAudio.play().catch(() => {});
      else els.urlPreviewAudio.pause();
    }
  });

  init();
})();
