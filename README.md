# audentify

music recognition web app and CLI powered by Google Sound Search.

- **file / video mode (100% client-side):** drop any local audio or video file, scrub to the region you want, pick an audio track, and extract a short 16 kHz mono Ogg Opus clip directly in the browser via `ffmpeg.wasm` (`WORKERFS` — zero file uploads, no file-size cap).
- **url mode:** paste a YouTube, SoundCloud, TikTok, Instagram, Twitch, or media URL (`?t=` timestamps auto-detected) to probe and recognize just the selected slice via `yt-dlp` + `ffmpeg`.
- **cli & api:** standalone CLI (`recognize.py`) and CORS-enabled HTTP endpoints ready for browser extensions.
- **zero python dependencies:** runs on Python stdlib + `curl --http2`.

## requirements

- Python 3.10+
- `curl` with HTTP/2 support
- `ffmpeg` *(optional — only needed for URL mode, CLI, and `/api/recognize`)*
- `yt-dlp` *(optional — only needed for URL mode)*

## usage

### web app

```bash
python3 app.py
# or open automatically in your browser:
python3 app.py --open
```

By default the server listens on `http://127.0.0.1:8765`. Use `--host` and `--port` to override.

### cli

```bash
python3 recognize.py track.mp3
python3 recognize.py video.mkv --start 45 --duration 15 --json
```

## configuration

| variable | default | description |
| --- | --- | --- |
| `AUDENTIFY_HOST` | `127.0.0.1` | bind host |
| `AUDENTIFY_PORT` | `8765` | bind port |
| `AUDENTIFY_RATE_LIMIT_RPM` | `30` | per-IP requests per minute |
| `AUDENTIFY_MAX_CONCURRENT` | `6` | max concurrent recognition/media jobs |
| `AUDENTIFY_TRUST_PROXY` | `0` | trust `X-Forwarded-For` / `X-Real-IP` (`1`/`true`/`yes`) |
| `AUDENTIFY_CORS_ORIGIN` | `*` | `Access-Control-Allow-Origin` header value |
| `AUDENTIFY_YTDLP_PROXY` | *(unset)* | proxy URL passed to `yt-dlp` |
| `AUDENTIFY_YTDLP_COOKIES` | *(unset)* | path to cookies file passed to `yt-dlp` |

## api

- `GET /api/health` — backend status and feature availability
- `POST /api/recognize-opus` — relay a pre-encoded 16 kHz mono Ogg Opus clip (max 1 MB)
- `POST /api/recognize?start=0&duration=15` — transcode and recognize an uploaded audio clip (max 15 MB)
- `POST /api/url/probe` — probe media metadata for a URL
- `POST /api/url/<id>/recognize` — extract and recognize a region from a probed URL
- `GET /api/url/<id>/preview?start=0&duration=15` — stream an Ogg preview of the selected URL slice
