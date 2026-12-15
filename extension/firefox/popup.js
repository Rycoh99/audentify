(() => {
  const api = globalThis.browser || globalThis.chrome;
  const $ = (id) => document.getElementById(id);
  const DEFAULT_ORIGIN = "https://audentify.rycoh.net";
  const METER_BARS = 20;

  const state = {
    view: "main", // "main" | "settings"
    tab: "listen", // "listen" | "history"
    activeTab: null,
    session: null,
    settings: {
      serverUrl: DEFAULT_ORIGIN,
      clipDuration: 15,
      earlyMatch: true,
      autoListen: false,
    },
    health: null,
    history: [],
    historyQuery: "",
    selectedHistoryResult: null,
    meterValues: new Array(METER_BARS).fill(0),
  };

  const els = {
    popupShell: document.querySelector(".popup-shell"),
    settingsToggleBtn: $("settings-toggle-btn"),
    mainView: $("main-view"),
    settingsView: $("settings-view"),
    modeTabs: Array.from(document.querySelectorAll(".mode-tab")),
    historyCount: $("history-count"),
    panelListen: $("panel-listen"),
    panelHistory: $("panel-history"),
    tabTitle: $("tab-title"),
    listenIdle: $("listen-idle"),
    listenBtn: $("listen-btn"),
    listenSummary: $("listen-summary"),
    listenActive: $("listen-active"),
    activeStatus: $("active-status"),
    activeTimer: $("active-timer"),
    levelMeter: $("level-meter"),
    listenProgressBar: $("listen-progress-bar"),
    silentWarning: $("silent-warning"),
    matchNowBtn: $("match-now-btn"),
    cancelBtn: $("cancel-btn"),
    resultArea: $("result-area"),
    webHandoffBtn: $("web-handoff-btn"),
    historySearch: $("history-search"),
    exportHistoryBtn: $("export-history-btn"),
    clearHistoryBtn: $("clear-history-btn"),
    historyList: $("history-list"),
    serverForm: $("server-form"),
    serverUrlInput: $("server-url-input"),
    saveServerBtn: $("save-server-btn"),
    presetBtns: Array.from(document.querySelectorAll(".preset-btn")),
    serverHealthDetail: $("server-health-detail"),
    durPills: Array.from(document.querySelectorAll("#dur-pills .pill")),
    earlyMatchToggle: $("early-match-toggle"),
    autoListenToggle: $("auto-listen-toggle"),
    toast: $("toast"),
  };

  const meterBarEls = [];
  for (let i = 0; i < METER_BARS; i++) {
    const bar = document.createElement("div");
    bar.className = "meter-bar";
    els.levelMeter.appendChild(bar);
    meterBarEls.push(bar);
  }

  // --- Utilities ---

  let toastTimer = null;
  function showToast(msg) {
    els.toast.textContent = msg;
    els.toast.classList.remove("hidden");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => els.toast.classList.add("hidden"), 2000);
  }

  function esc(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function safeHttpUrl(raw) {
    if (typeof raw !== "string") return null;
    try {
      const parsed = new URL(raw.trim());
      if (parsed.protocol === "https:" || parsed.protocol === "http:") return parsed.href;
    } catch {}
    return null;
  }

  function formatSec(sec) {
    const s = Math.max(0, Math.floor(sec || 0));
    const m = Math.floor(s / 60);
    const rem = s % 60;
    return `${m}:${String(rem).padStart(2, "0")}`;
  }

  function timeAgo(ts) {
    const diff = Math.max(0, Math.floor(Date.now() / 1000 - ts));
    if (diff < 60) return "just now";
    if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
    if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
    return `${Math.floor(diff / 86400)}d ago`;
  }

  async function copyText(text) {
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      showToast(`copied: ${text}`);
    } catch {
      showToast("copy failed");
    }
  }

  function sendBg(msg) {
    return api.runtime.sendMessage({ target: "background", ...msg });
  }

  function parseHostPattern(urlStr) {
    try {
      const u = new URL(urlStr.trim());
      if (u.protocol !== "http:" && u.protocol !== "https:") return null;
      return {
        origin: u.origin,
        pattern: `${u.protocol}//${u.hostname}/*`,
      };
    } catch {
      return null;
    }
  }

  function isHttpUrl(url) {
    return typeof url === "string" && (url.startsWith("http://") || url.startsWith("https://"));
  }

  // --- Navigation ---

  function setView(view) {
    state.view = view;
    const isSettings = view === "settings";
    els.mainView.classList.toggle("hidden", isSettings);
    els.settingsView.classList.toggle("hidden", !isSettings);
    els.settingsToggleBtn.classList.toggle("active", isSettings);
    els.settingsToggleBtn.setAttribute("aria-expanded", String(isSettings));
    els.settingsToggleBtn.querySelector("span").textContent = isSettings ? "back" : "settings";
  }

  function setTab(tab) {
    state.tab = tab;
    els.modeTabs.forEach((btn) => {
      const active = btn.dataset.tab === tab;
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-selected", String(active));
      btn.tabIndex = active ? 0 : -1;
    });
    els.panelListen.classList.toggle("hidden", tab !== "listen");
    els.panelHistory.classList.toggle("hidden", tab !== "history");
    if (tab === "history") renderHistory();
  }

  // --- Rendering ---

  function updateLevelMeter(level) {
    state.meterValues.shift();
    state.meterValues.push(Math.max(0, Math.min(1, level || 0)));

    for (let i = 0; i < METER_BARS; i++) {
      const v = state.meterValues[i];
      const pct = Math.max(10, Math.round(v * 100));
      const el = meterBarEls[i];
      el.style.height = `${pct}%`;
      el.classList.toggle("lit", v >= 0.08 && v < 0.65);
      el.classList.toggle("hot", v >= 0.65);
    }
  }

  function resetLevelMeter() {
    state.meterValues.fill(0);
    for (const el of meterBarEls) {
      el.style.height = "12%";
      el.classList.remove("lit", "hot");
    }
  }

  function renderSettingsSummary() {
    const s = state.settings;
    const parts = [`${s.clipDuration}s clip`];
    if (s.earlyMatch && s.clipDuration >= 10) {
      parts.push("early match at 6s");
    }
    els.listenSummary.textContent = parts.join(" · ");

    els.serverUrlInput.value = s.serverUrl;
    els.durPills.forEach((p) => {
      const selected = Number(p.dataset.sec) === s.clipDuration;
      p.classList.toggle("active", selected);
      p.setAttribute("aria-pressed", String(selected));
    });
    $("early-match-note").textContent = s.clipDuration < 10
      ? "available for clips of 12s or longer"
      : "check for a match after 6s while listening";
    els.earlyMatchToggle.checked = Boolean(s.earlyMatch);
    els.autoListenToggle.checked = Boolean(s.autoListen);
  }

  function renderHealth() {
    const h = state.health;
    $("server-status").textContent = !h ? "checking…" : h.ok ? "connected" : "unreachable";

    if (!h) {
      els.serverHealthDetail.textContent = "checking server…";
      updateWebHandoff();
      return;
    }

    if (h.ok) {
      els.serverHealthDetail.textContent = h.public_mode
        ? `connected · ${h.serverUrl} (public mode)`
        : `connected · ${h.serverUrl}${h.url_mode ? " (URL mode enabled)" : ""}`;
    } else {
      els.serverHealthDetail.textContent = `unreachable · ${h.serverUrl} (${h.error || "error"})`;
    }
    updateWebHandoff();
  }

  function updateWebHandoff() {
    const canUrlHandoff = Boolean(state.health?.ok && state.health?.url_mode && isHttpUrl(state.activeTab?.url));
    els.webHandoffBtn.querySelector("span").textContent = canUrlHandoff
      ? "open tab URL in web app"
      : "open web app";
    els.webHandoffBtn.dataset.mode = canUrlHandoff ? "url" : "home";
  }

  function renderTabBar() {
    const s = state.session;
    const activeCapture = s && ["starting", "listening", "recognizing", "deep_searching"].includes(s.status);
    const title = activeCapture
      ? s.tabTitle || s.tabUrl || "active tab"
      : state.activeTab?.title || state.activeTab?.url || "no active tab";
    els.tabTitle.textContent = title;
    els.tabTitle.title = title;
  }

  function renderWeakCandidatesHtml(list) {
    if (!Array.isArray(list) || !list.length) return "";
    const items = list
      .slice(0, 5)
      .map((c) => {
        const q = encodeURIComponent(`${c.artist || ""} ${c.title || ""}`.trim());
        const safeYt = safeHttpUrl(c.youtube_url);
        const hasDirectYt = Boolean(c.youtube_id || safeYt);
        const url = c.youtube_id
          ? `https://youtu.be/${encodeURIComponent(c.youtube_id)}`
          : safeYt || `https://www.youtube.com/results?search_query=${q}`;
        const label = hasDirectYt ? "YouTube" : "search YouTube";
        const meta = c.shiftLabel ? `<span class="alt-item-meta mono">${esc(c.shiftLabel)}</span>` : "";
        return `
          <div class="alt-item">
            <span class="alt-item-text"><strong>${esc(c.title)}</strong>${c.artist ? ` — ${esc(c.artist)}` : ""}${meta}</span>
            <a class="action-link" href="${esc(url)}" target="_blank" rel="noopener">${label}</a>
          </div>`;
      })
      .join("");
    return `<details class="alt-matches"><summary>weak candidates (${list.length}) — unverified</summary>${items}</details>`;
  }

  function renderMatchCard(result, { fromHistory = false } = {}) {
    const matches = result.matches || [];
    if (!matches.length) {
      els.resultArea.classList.add("hidden");
      els.resultArea.innerHTML = "";
      return;
    }

    const top = matches[0];
    const fullLabel = top.artist ? `${top.artist} - ${top.title}` : top.title;
    const query = encodeURIComponent(`${top.artist || ""} ${top.title || ""}`.trim());
    const safeYtUrl = safeHttpUrl(top.youtube_url);
    const ytDirect = Boolean(top.youtube_id || safeYtUrl);
    const ytHref = top.youtube_id
      ? `https://youtu.be/${encodeURIComponent(top.youtube_id)}`
      : safeYtUrl || `https://www.youtube.com/results?search_query=${query}`;
    const spHref = `https://open.spotify.com/search/${query}`;
    const scHref = `https://soundcloud.com/search?q=${query}`;

    const safeCover = safeHttpUrl(top.thumbnail_url);
    const coverHtml = safeCover
      ? `<img class="cover-art" src="${esc(safeCover)}" alt="cover art" referrerpolicy="no-referrer" />`
      : `<div class="cover-art" aria-hidden="true">♫</div>`;

    const metaParts = [];
    if (result.clip_s) metaParts.push(`<span class="mono">listened for ${esc(Math.round(result.clip_s))}s</span>`);
    if (result.deep && result.deepProbes) {
      metaParts.push(`<span class="mono">deep search · ${esc(result.deepProbes)} probes</span>`);
    }
    if (result.elapsed_s) metaParts.push(`<span class="mono">matched in ${esc(result.elapsed_s)}s</span>`);
    if (fromHistory && result.source) metaParts.push(`<span>${esc(result.source)}</span>`);

    const kicker = fromHistory
      ? "from history"
      : result.isPossible
        ? "possible match"
        : result.deep
          ? "song identified · deep search"
          : result.early
            ? "song identified · quick match"
            : "song identified";

    const shiftBadgeHtml = result.shiftLabel
      ? `<span class="deep-shift-badge mono">${esc(result.shiftLabel)}</span>`
      : "";

    let altHtml = "";
    if (matches.length > 1) {
      const items = matches
        .slice(1, 4)
        .map((m) => {
          const q = encodeURIComponent(`${m.artist || ""} ${m.title || ""}`.trim());
          const altSafeYt = safeHttpUrl(m.youtube_url);
          const hasDirectYt = Boolean(m.youtube_id || altSafeYt);
          const url = m.youtube_id
            ? `https://youtu.be/${encodeURIComponent(m.youtube_id)}`
            : altSafeYt || `https://www.youtube.com/results?search_query=${q}`;
          const label = hasDirectYt ? "YouTube" : "search YouTube";
          return `
            <div class="alt-item">
              <span class="alt-item-text"><strong>${esc(m.title)}</strong>${m.artist ? ` — ${esc(m.artist)}` : ""}</span>
              <a class="action-link" href="${esc(url)}" target="_blank" rel="noopener">${label}</a>
            </div>`;
        })
        .join("");
      altHtml = `<details class="alt-matches"><summary>other candidates</summary>${items}</details>`;
    }

    const canExtend = Boolean(!fromHistory && result.isPossible && result.canExtend && state.session?.hasCachedAudio);
    const extendHtml = canExtend
      ? `<div class="result-extend-row"><button type="button" class="secondary-btn" id="deep-extend-btn">try extended search</button></div>`
      : "";
    const weakHtml = !fromHistory ? renderWeakCandidatesHtml(result.weakCandidates) : "";

    els.resultArea.innerHTML = `
      <div class="result-card">
        ${coverHtml}
        <div class="result-info">
          <div class="result-kicker-row">
            <span class="result-kicker-group">
              <span class="result-kicker">${esc(kicker)}</span>
              ${shiftBadgeHtml}
            </span>
            <button type="button" class="result-dismiss" id="dismiss-result-btn" title="dismiss" aria-label="dismiss">×</button>
          </div>
          <h3 class="result-title">
            <button type="button" class="copy-trigger" id="copy-title-btn" title="click to copy artist & title">${esc(top.title)}</button>
          </h3>
          ${
            top.artist
              ? `<div class="result-artist"><button type="button" class="copy-trigger" id="copy-artist-btn" title="click to copy artist">${esc(top.artist)}</button></div>`
              : ""
          }
        </div>
        ${metaParts.length ? `<div class="result-meta">${metaParts.join("")}</div>` : ""}
        <div class="result-actions">
          <button type="button" class="action-link" id="copy-match-btn">copy</button>
          <a class="action-link" href="${esc(ytHref)}" target="_blank" rel="noopener">${ytDirect ? "YouTube" : "search YouTube"}</a>
          <a class="action-link" href="${esc(scHref)}" target="_blank" rel="noopener">SoundCloud</a>
          <a class="action-link" href="${esc(spHref)}" target="_blank" rel="noopener">Spotify</a>
        </div>
      </div>
      ${extendHtml}
      ${altHtml}
      ${weakHtml}
    `;
    els.resultArea.classList.remove("hidden");

    $("copy-match-btn")?.addEventListener("click", () => copyText(fullLabel));
    $("copy-title-btn")?.addEventListener("click", () => copyText(fullLabel));
    $("copy-artist-btn")?.addEventListener("click", () => copyText(top.artist));
    $("deep-extend-btn")?.addEventListener("click", startExtendedDeepSearch);
    $("dismiss-result-btn")?.addEventListener("click", async () => {
      state.selectedHistoryResult = null;
      const resp = await sendBg({ type: "CLEAR_RESULT" });
      if (resp?.session) state.session = resp.session;
      renderSession();
    });
  }

  function renderNoMatch(result) {
    const canDeep = Boolean(!result?.silent && state.session?.hasCachedAudio);
    const showPrimaryDeep = canDeep && !result?.deep;
    const showExtendDeep = canDeep && Boolean(result?.deep && result?.canExtend);

    let hintText = "";
    if (result?.silent) {
      hintText = "tab audio looked silent — make sure audio is playing, unmuted, and not DRM/CORS-blocked";
    } else if (result?.deep) {
      const probeCount = result.deepProbes ? `${result.deepProbes} probes` : "multiple probes";
      hintText = showExtendDeep
        ? `tried ${probeCount} — try extended search for slowed, nightcore, or vinyl speeds`
        : `tried ${probeCount} across EQ and pitch shifts`;
    } else if (showPrimaryDeep) {
      hintText = "pitched, slowed, or noisy track? try deep search on this clip";
    }

    const hintHtml = hintText ? `<span class="workspace-status-hint">${esc(hintText)}</span>` : "";
    const actionBtnHtml = showPrimaryDeep
      ? `<div class="workspace-status-actions"><button type="button" class="secondary-btn" id="deep-search-btn">deep search</button></div>`
      : showExtendDeep
        ? `<div class="workspace-status-actions"><button type="button" class="secondary-btn" id="deep-extend-btn">try extended search</button></div>`
        : "";
    const weakHtml = renderWeakCandidatesHtml(result?.weakCandidates);

    els.resultArea.innerHTML = `
      <div class="workspace-status">
        <div class="workspace-status-body">
          <span class="workspace-status-label">no match found</span>
          ${hintHtml}
          ${actionBtnHtml}
        </div>
        <button type="button" class="result-dismiss" id="dismiss-result-btn" title="dismiss" aria-label="dismiss">×</button>
      </div>
      ${weakHtml}
    `;
    els.resultArea.classList.remove("hidden");
    $("deep-search-btn")?.addEventListener("click", startDeepSearch);
    $("deep-extend-btn")?.addEventListener("click", startExtendedDeepSearch);
    $("dismiss-result-btn")?.addEventListener("click", async () => {
      const resp = await sendBg({ type: "CLEAR_RESULT" });
      if (resp?.session) state.session = resp.session;
      renderSession();
    });
  }

  function renderError(msg) {
    els.resultArea.innerHTML = `
      <div class="workspace-status">
        <div>
          <span class="workspace-status-label">recognition error</span>
          <span class="workspace-status-hint">${esc(msg)}</span>
        </div>
        <button type="button" class="result-dismiss" id="dismiss-result-btn" aria-label="dismiss">×</button>
      </div>
    `;
    els.resultArea.classList.remove("hidden");
    $("dismiss-result-btn")?.addEventListener("click", async () => {
      const resp = await sendBg({ type: "CLEAR_RESULT" });
      if (resp?.session) state.session = resp.session;
      renderSession();
    });
  }

  function setShellState(kind) {
    if (!els.popupShell) return;
    els.popupShell.classList.toggle("state-searching", kind === "searching");
    els.popupShell.classList.toggle("state-matched", kind === "matched");
    els.popupShell.classList.toggle("state-failed", kind === "failed");
  }

  function renderSession() {
    renderTabBar();
    const s = state.session;
    if (!s) {
      setShellState("");
      return;
    }

    const isBusy = ["starting", "listening", "recognizing", "deep_searching"].includes(s.status);
    els.listenIdle.classList.toggle("hidden", isBusy);
    els.listenActive.classList.toggle("hidden", !isBusy);

    if (isBusy) {
      setShellState("searching");
      state.selectedHistoryResult = null;
      els.resultArea.classList.add("hidden");

      const isDeep = s.status === "deep_searching";
      els.levelMeter.classList.toggle("hidden", isDeep);
      els.matchNowBtn.classList.toggle("hidden", isDeep);
      els.cancelBtn.textContent = isDeep ? "stop" : "cancel";

      if (isDeep) {
        const dp = s.deepProgress || {};
        const used = Number(dp.probesUsed) || 0;
        const max = Math.max(1, Number(dp.maxProbes) || 16);
        const pct = Math.max(6, Math.min(100, (used / max) * 100));
        els.activeStatus.textContent = dp.statusText || "deep searching…";
        els.activeTimer.textContent = `${used} / ${max}`;
        els.listenProgressBar.style.width = `${pct.toFixed(1)}%`;
        els.silentWarning.classList.add("hidden");
        return;
      }

      const totalSec = Math.round((s.durationMs || state.settings.clipDuration * 1000) / 1000);
      const elapsedSec = (s.elapsedMs || 0) / 1000;
      const pct = Math.max(0, Math.min(100, (elapsedSec / Math.max(1, totalSec)) * 100));

      if (s.status === "starting") {
        els.activeStatus.textContent = "starting tab capture…";
        els.activeTimer.textContent = `0:00 / ${formatSec(totalSec)}`;
        els.listenProgressBar.style.width = "0%";
        els.matchNowBtn.disabled = true;
        els.silentWarning.classList.add("hidden");
        resetLevelMeter();
      } else if (s.status === "listening") {
        els.activeStatus.textContent = s.probingEarly ? "checking quick match…" : "listening to tab…";
        els.activeTimer.textContent = `${formatSec(elapsedSec)} / ${formatSec(totalSec)}`;
        els.listenProgressBar.style.width = `${pct.toFixed(1)}%`;
        els.matchNowBtn.disabled = elapsedSec < 3.0;
        els.silentWarning.classList.toggle("hidden", !s.silent);
        updateLevelMeter(s.level);
      } else if (s.status === "recognizing") {
        els.activeStatus.textContent = "identifying track…";
        els.activeTimer.textContent = `${formatSec(Math.min(totalSec, elapsedSec))} / ${formatSec(totalSec)}`;
        els.listenProgressBar.style.width = "100%";
        els.matchNowBtn.disabled = true;
        els.silentWarning.classList.add("hidden");
      }
      return;
    }

    resetLevelMeter();
    els.listenBtn.textContent =
      s.status === "matched" || s.status === "nomatch" ? "listen again" : "listen to tab";

    if (state.selectedHistoryResult) {
      setShellState("matched");
      renderMatchCard(state.selectedHistoryResult, { fromHistory: true });
    } else if (s.status === "matched" && s.result) {
      setShellState("matched");
      renderMatchCard(s.result);
    } else if (s.status === "nomatch") {
      setShellState("failed");
      renderNoMatch(s.result);
    } else if (s.status === "error" && s.error) {
      setShellState("failed");
      renderError(s.error);
    } else {
      setShellState("");
      els.resultArea.classList.add("hidden");
      els.resultArea.innerHTML = "";
    }
  }

  function renderHistory() {
    els.historyCount.textContent = String(state.history.length);
    els.historyCount.hidden = !state.history.length;
    if (state.tab !== "history") return;
    $("history-toolbar").hidden = !state.history.length;
    if (!state.history.length) {
      state.historyQuery = "";
      els.historySearch.value = "";
    }
    const q = state.historyQuery.trim().toLowerCase();
    const filtered = q
      ? state.history.filter((item) =>
          `${item.artist || ""} ${item.title || ""} ${item.album || ""} ${item.source || ""} ${item.tab_title || ""}`
            .toLowerCase()
            .includes(q)
        )
      : state.history;

    if (!filtered.length) {
      els.historyList.innerHTML = `<div class="history-empty">${
        state.history.length ? "no matches for this search" : "songs you identify will appear here"
      }</div>`;
      return;
    }

    els.historyList.innerHTML = filtered
      .map((item) => {
        const safeThumb = safeHttpUrl(item.thumbnail_url);
        const thumb = safeThumb
          ? `<img loading="lazy" class="history-thumb" src="${esc(safeThumb)}" alt="" referrerpolicy="no-referrer" />`
          : `<div class="history-thumb" aria-hidden="true">♫</div>`;
        return `
          <div class="history-item" data-id="${esc(item.id)}">
            ${thumb}
            <div class="history-text">
              <button type="button" class="history-title">${esc(item.title)}</button>
              <div class="history-artist">${esc(item.artist || "")}</div>
              <div class="history-sub">${esc(timeAgo(item.timestamp))}${item.source ? ` · ${esc(item.source)}` : ""}</div>
            </div>
            <div class="history-btns">
              <button type="button" class="mini-btn" data-action="copy" title="copy">copy</button>
              <button type="button" class="mini-btn" data-action="delete" aria-label="delete match">×</button>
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

  // --- Actions ---

  async function ensureHostPermissionFor(urlStr, { prompt = true } = {}) {
    const parsed = parseHostPattern(urlStr);
    if (!parsed) return { ok: false, error: "enter a valid http:// or https:// URL" };

    // In Firefox, calling `await permissions.contains()` before `permissions.request()`
    // drops the user-input gesture token and throws "permissions.request may only be
    // called from a user input handler". Call request() directly when prompting (it
    // resolves to true silently with no dialog if already granted).
    try {
      if (!prompt) {
        const already = await api.permissions.contains({ origins: [parsed.pattern] });
        return already
          ? { ok: true, origin: parsed.origin }
          : { ok: false, error: `host permission needed for ${parsed.origin}` };
      }
      const granted = await api.permissions.request({ origins: [parsed.pattern] });
      if (!granted) {
        return { ok: false, error: `host permission denied for ${parsed.origin}` };
      }
      return { ok: true, origin: parsed.origin };
    } catch (err) {
      return { ok: false, error: err?.message || "could not request host permission" };
    }
  }

  async function refreshHealth(serverUrl) {
    state.health = null;
    renderHealth();
    const health = await sendBg({ type: "CHECK_HEALTH", serverUrl });
    state.health = health;
    renderHealth();
  }

  async function startListen({ fromUserGesture = true } = {}) {
    state.selectedHistoryResult = null;
    if (fromUserGesture) {
      const perm = await ensureHostPermissionFor(state.settings.serverUrl, { prompt: true });
      if (!perm.ok) {
        showToast(perm.error);
        return;
      }
    }
    const resp = await sendBg({
      type: "START_LISTEN",
      tabId: state.activeTab?.id,
      tabTitle: state.activeTab?.title || "",
      tabUrl: state.activeTab?.url || "",
    });
    if (resp?.session) {
      state.session = resp.session;
      renderSession();
    }
  }

  async function startDeepSearch() {
    state.selectedHistoryResult = null;
    const perm = await ensureHostPermissionFor(state.settings.serverUrl, { prompt: true });
    if (!perm.ok) {
      showToast(perm.error);
      return;
    }
    const resp = await sendBg({ type: "START_DEEP_SEARCH" });
    if (resp?.session) {
      state.session = resp.session;
      renderSession();
    }
  }

  async function startExtendedDeepSearch() {
    state.selectedHistoryResult = null;
    const perm = await ensureHostPermissionFor(state.settings.serverUrl, { prompt: true });
    if (!perm.ok) {
      showToast(perm.error);
      return;
    }
    const resp = await sendBg({ type: "EXTEND_DEEP_SEARCH" });
    if (resp?.session) {
      state.session = resp.session;
      renderSession();
    }
  }

  async function saveServerUrl(rawUrl) {
    const parsed = parseHostPattern(rawUrl);
    if (!parsed) {
      showToast("enter a valid http:// or https:// URL");
      return;
    }
    // Stage pending URL without awaiting so the user-input gesture stays intact
    // for permissions.request(), and background.js can finish saving if clicking
    // Firefox's permission doorhanger closes this popup.
    sendBg({
      type: "STAGE_PENDING_SERVER_URL",
      serverUrl: rawUrl,
      pattern: parsed.pattern,
    }).catch(() => {});

    const perm = await ensureHostPermissionFor(rawUrl, { prompt: true });
    if (!perm.ok) {
      showToast(perm.error);
      return;
    }
    const resp = await sendBg({ type: "SAVE_SETTINGS", settings: { serverUrl: rawUrl } });
    if (resp?.settings) {
      state.settings = resp.settings;
      renderSettingsSummary();
      showToast("server URL saved");
      await refreshHealth(state.settings.serverUrl);
    }
  }

  // --- Event Wiring ---

  els.settingsToggleBtn.addEventListener("click", () => {
    setView(state.view === "settings" ? "main" : "settings");
  });

  els.modeTabs.forEach((btn) => {
    btn.addEventListener("click", () => setTab(btn.dataset.tab));
    btn.addEventListener("keydown", (event) => {
      const keys = ["ArrowLeft", "ArrowRight", "Home", "End"];
      if (!keys.includes(event.key)) return;
      event.preventDefault();
      const first = event.key === "Home" || (event.key !== "End" && btn.dataset.tab === "history");
      const next = first ? $("listen-tab") : $("history-tab");
      setTab(next.dataset.tab);
      next.focus();
    });
  });

  els.listenBtn.addEventListener("click", () => startListen({ fromUserGesture: true }));

  els.matchNowBtn.addEventListener("click", () => {
    els.matchNowBtn.disabled = true;
    sendBg({ type: "MATCH_NOW" });
  });

  els.cancelBtn.addEventListener("click", async () => {
    const type = state.session?.status === "deep_searching" ? "STOP_DEEP_SEARCH" : "STOP_LISTEN";
    const resp = await sendBg({ type });
    if (resp?.session) {
      state.session = resp.session;
      renderSession();
    }
  });

  els.webHandoffBtn.addEventListener("click", () => {
    const base = state.settings.serverUrl.replace(/\/+$/, "");
    const targetUrl =
      els.webHandoffBtn.dataset.mode === "url" && state.activeTab?.url
        ? `${base}/?url=${encodeURIComponent(state.activeTab.url)}`
        : base;
    api.tabs.create({ url: targetUrl });
  });

  els.historySearch.addEventListener("input", () => {
    state.historyQuery = els.historySearch.value;
    renderHistory();
  });

  els.exportHistoryBtn.addEventListener("click", exportHistoryJson);

  els.clearHistoryBtn.addEventListener("click", async () => {
    if (!state.history.length) return;
    const resp = await sendBg({ type: "CLEAR_HISTORY" });
    if (resp?.history) {
      state.history = resp.history;
      renderHistory();
      showToast("history cleared");
    }
  });

  els.historyList.addEventListener("click", async (e) => {
    const itemEl = e.target.closest(".history-item");
    if (!itemEl) return;
    const id = itemEl.dataset.id;
    const item = state.history.find((x) => x.id === id);
    if (!item) return;

    const btn = e.target.closest("[data-action]");
    if (btn) {
      e.stopPropagation();
      const action = btn.dataset.action;
      if (action === "copy") {
        copyText(item.artist ? `${item.artist} - ${item.title}` : item.title);
      } else if (action === "delete") {
        const resp = await sendBg({ type: "DELETE_HISTORY_ITEM", id });
        if (resp?.history) {
          state.history = resp.history;
          renderHistory();
        }
      }
      return;
    }

    state.selectedHistoryResult = {
      matched: true,
      matches: [item],
      source: item.source || "",
    };
    setTab("listen");
    renderSession();
    $("listen-tab").focus();
  });

  els.serverForm.addEventListener("submit", (e) => {
    e.preventDefault();
    saveServerUrl(els.serverUrlInput.value);
  });

  els.presetBtns.forEach((btn) => {
    btn.addEventListener("click", () => {
      els.serverUrlInput.value = btn.dataset.url;
      saveServerUrl(btn.dataset.url);
    });
  });

  els.durPills.forEach((pill) => {
    pill.addEventListener("click", async () => {
      const clipDuration = Number(pill.dataset.sec);
      const resp = await sendBg({ type: "SAVE_SETTINGS", settings: { clipDuration } });
      if (resp?.settings) {
        state.settings = resp.settings;
        renderSettingsSummary();
      }
    });
  });

  els.earlyMatchToggle.addEventListener("change", async () => {
    const resp = await sendBg({
      type: "SAVE_SETTINGS",
      settings: { earlyMatch: els.earlyMatchToggle.checked },
    });
    if (resp?.settings) {
      state.settings = resp.settings;
      renderSettingsSummary();
    }
  });

  els.autoListenToggle.addEventListener("change", async () => {
    const resp = await sendBg({
      type: "SAVE_SETTINGS",
      settings: { autoListen: els.autoListenToggle.checked },
    });
    if (resp?.settings) {
      state.settings = resp.settings;
      renderSettingsSummary();
    }
  });

  api.runtime.onMessage.addListener((msg) => {
    if (!msg || msg.target !== "popup") return;
    if (msg.type === "STATE_UPDATE") {
      if (msg.session) {
        state.session = msg.session;
        renderSession();
      }
      if (Array.isArray(msg.history)) {
        state.history = msg.history;
        renderHistory();
      }
    }
  });

  // --- Init ---

  async function init() {
    const [tabs, bgState] = await Promise.all([
      api.tabs.query({ active: true, currentWindow: true }),
      sendBg({ type: "GET_STATE" }),
    ]);

    state.activeTab = tabs[0] || null;
    if (bgState) {
      state.session = bgState.session;
      state.settings = bgState.settings || state.settings;
      state.history = bgState.history || [];
    }

    renderSettingsSummary();
    renderHistory();
    renderSession();

    refreshHealth(state.settings.serverUrl);

    const busy =
      state.session && ["starting", "listening", "recognizing", "deep_searching"].includes(state.session.status);
    if (state.settings.autoListen && !busy && state.activeTab) {
      const hasPerm = await ensureHostPermissionFor(state.settings.serverUrl, { prompt: false });
      if (hasPerm.ok) {
        startListen({ fromUserGesture: false });
      }
    }
  }

  init();
})();
