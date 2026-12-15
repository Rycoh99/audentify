# audentify

> music recognition web app and CLI powered by Google Sound Search

> try the public instance at [audentify.rycoh.net](https://audentify.rycoh.net) *(file / video mode — files stay on-device, only the extracted audio clip is relayed to Google)*

## why

* Google's Sound Search is one of the most accurate song recognition engines available, yet Google keeps it locked to smartphones (Google mobile app) with no desktop or web client
* `audentify` brings it to any modern browser

## features

* **file / video mode (local slicing):** drop any local audio or video file, scrub to the region you want, pick an audio track, and extract a short 16 kHz mono Ogg Opus clip directly in the browser via `ffmpeg.wasm` (`WORKERFS` — original file stays local, only the extracted clip is relayed, no file-size cap)
* **deep search (client-side DSP):** progressive multi-stage search for hard clips (pitched/sped-up DJ sets, vinyl rips, slowed/nightcore, noisy room recordings) — automatically scores cleaner music-to-speech windows, sweeps coupled varispeed & safe EQ locally in the browser, verifies matches across windows, and offers an opt-in extended sweep for 33⅓↔45 RPM and key-locked tempo shifts
* **browser extensions (`extension/chromium/`, `extension/firefox/`):** one-click tab audio recognition using native WebCodecs `AudioEncoder` + pure-JS Ogg Opus muxing (zero WASM, works directly against `audentify.rycoh.net` or a self-hosted server)
* **url mode:** paste a YouTube, SoundCloud, TikTok, Instagram, Twitch, or media URL (`?t=` timestamps auto-detected) to probe and recognize just the selected slice via `yt-dlp` + `ffmpeg` (available self-hosted or in hardened public mode via `AUDENTIFY_URL_MODE=1`)
* **cli & api:** standalone CLI (`recognize.py`) and a zero-ffmpeg `/api/recognize-opus` relay endpoint that works on the public instance too, with open CORS
* **zero python dependencies:** runs on Python stdlib + `curl --http2`

## requirements

* Python 3.10+
* `curl` with HTTP/2 support
* `ffmpeg` *(optional — only needed for URL mode, CLI, and `/api/recognize`)*
* `yt-dlp` *(optional — only needed for URL mode)*

## usage

### web app

```bash
python3 app.py
# or open automatically in your browser
python3 app.py --open
```

by default the server listens on `http://127.0.0.1:8765`, use `--host` and `--port` to override

### browser extensions

#### chromium (Chrome, Edge, Brave, Helium, etc.)

1. open `chrome://extensions` and enable **Developer mode**
2. click **Load unpacked** and select `extension/chromium/`
3. click the `audentify` toolbar icon (or press `Alt+Shift+L`) on any tab playing audio — defaults to `https://audentify.rycoh.net` and can be pointed at a self-hosted server in settings

#### firefox (Firefox 130+)

1. open `about:debugging#/runtime/this-firefox`
2. click **Load Temporary Add-on…** and select `extension/firefox/manifest.json`
3. play audio/video in any tab and click the `audentify` icon (or press `Alt+Shift+L`) — captures HTML5 `<video>`/`<audio>` (including iframes and Shadow DOM) on demand via `activeTab`, with zero WASM and zero `<all_urls>` permissions

### cli

```bash
python3 recognize.py track.mp3
python3 recognize.py video.mkv --start 45 --duration 15 --json
```

### docker

the included `Dockerfile` + `compose.yaml` ship minimal by default (Python + `curl` only, `AUDENTIFY_PUBLIC_MODE=1`, `AUDENTIFY_URL_MODE=0`, non-root read-only container):

```bash
cp .env.example .env   # optional — edit to enable URL mode, proxy, or parallel deep search
docker compose up -d --build
```

to opt into hardened public URL mode (`yt-dlp` + `ffmpeg` + `nodejs` + SSRF protection + platform-only extractor allowlist), set `INSTALL_URL_TOOLS=1` and `AUDENTIFY_URL_MODE=1` in `.env` and rebuild with `docker compose up -d --build`, or build/run directly:

```bash
docker build --build-arg INSTALL_URL_TOOLS=1 -t audentify .
docker run -d --name audentify --restart unless-stopped \
  --read-only --tmpfs /tmp:noexec,nosuid,nodev,size=128m \
  --cap-drop=ALL --security-opt=no-new-privileges \
  --pids-limit 128 --memory 512m \
  -e AUDENTIFY_PUBLIC_MODE=1 -e AUDENTIFY_URL_MODE=1 \
  -p 127.0.0.1:8765:8765 \
  audentify
```

## configuration

supports `.env` (see `.env.example`) as well as standard environment variables (shell / Docker vars always take precedence):

| variable | default | description |
| --- | --- | --- |
| `ENDPOINT_PROXY` | *(unset)* | optional proxy for Google Sound Search `curl --http2` calls only (`http://`, `https://`, `socks5://`, `socks5h://`, including rotating IPv6 proxies) |
| `PARALLEL_DEEP_SEARCH` | `0` | run Deep Search probes concurrently (`1` = 3 in-flight per wave, `0` = strictly sequential) |
| `AUDENTIFY_HOST` | `127.0.0.1` | bind host |
| `AUDENTIFY_PORT` | `8765` | bind port |
| `AUDENTIFY_PUBLIC_MODE` | `0` | disable `/api/recognize`, sanitize errors, tighten limits (`1`/`true`/`yes`) |
| `AUDENTIFY_URL_MODE` | `1` (`0` public) | enable `/api/url/*` (`yt-dlp` + `ffmpeg`); public mode enforces SSRF IP blocking, platform-only `--ies` allowlist, and `ffmpeg` protocol whitelisting |
| `AUDENTIFY_URL_RATE_LIMIT_RPM` | `20` (`6` public) | per-IP requests per minute for `/api/url/*` endpoints |
| `AUDENTIFY_RATE_LIMIT_RPM` | `30` (`20` public) | per-IP requests per minute (RAM only, never logged) |
| `AUDENTIFY_GLOBAL_RATE_LIMIT_RPM` | `0` (`120` public) | global requests per minute across all IPs (`0` = unlimited) |
| `AUDENTIFY_MAX_CONCURRENT` | `6` | max concurrent recognition/media jobs |
| `AUDENTIFY_DEEP_MAX_PROBES` | `32` (`16` public) | base Deep Search probe budget per session |
| `AUDENTIFY_DEEP_EXTENDED_PROBES` | `16` (`8` public) | one-time Stage 3 extended Deep Search bonus probes |
| `AUDENTIFY_DEEP_COOLDOWN_S` | `0` | optional per-IP cooldown in seconds between Deep Search sessions (`0` = disabled) |
| `AUDENTIFY_TRUST_PROXY` | `auto` | auto-detects Cloudflare (`CF-Connecting-IP`) and reverse-proxy headers when the TCP peer is loopback/private (`auto`/`1`/`0`) |
| `AUDENTIFY_CORS_ORIGIN` | `*` | `Access-Control-Allow-Origin` header value |
| `AUDENTIFY_YTDLP_EXTRACTORS` | *(platform allowlist)* | comma-separated `yt-dlp --ies` allowlist in public mode (`generic` is always excluded) |
| `AUDENTIFY_YTDLP_PROXY` | *(unset)* | proxy URL passed to `yt-dlp` via `0600` temp config |
| `AUDENTIFY_YTDLP_COOKIES` | *(unset)* | path to cookies file passed to `yt-dlp` |

## api

* `GET /api/health` — backend status and feature availability
* `POST /api/recognize-opus` — relay a pre-encoded 16 kHz mono Ogg Opus clip (max 1 MB; 256 KB in public mode)
* `POST /api/deep/start` — start a bounded Deep Search session token
* `POST /api/deep/extend` — grant one-time Stage 3 extended Deep Search probes
* `POST /api/recognize?start=0&duration=15` — transcode and recognize an uploaded audio clip *(disabled in public mode)*
* `POST /api/url/probe` — probe media metadata for a URL *(requires `AUDENTIFY_URL_MODE=1`)*
* `POST /api/url/<id>/recognize` — extract and recognize a region from a probed URL *(requires `AUDENTIFY_URL_MODE=1`)*
* `GET /api/url/<id>/preview?start=0&duration=15` — stream an Ogg preview of the selected URL slice *(requires `AUDENTIFY_URL_MODE=1`)*
* `GET /api/url/<id>/audio?start=0&duration=90` — stream a mono 16 kHz Ogg Opus window for client-side Deep Search *(requires `AUDENTIFY_URL_MODE=1`)*

## license

licensed under the [GNU Affero General Public License v3.0](LICENSE)

## disclaimer

strictly non-commercial, independent open-source project — not affiliated with or endorsed by Google
