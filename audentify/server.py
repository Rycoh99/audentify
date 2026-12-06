"""HTTP server for audentify music recognition (WASM-first web app + browser extension API)"""

from __future__ import annotations

import ipaddress
import json
import mimetypes
import os
import re
import tempfile
import threading
import time
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, urlparse

from .ratelimit import RateLimiter
from .recognizer import GoogleSoundSearchRecognizer, Recognizer
from .url_media import UrlMediaStore, yt_dlp_available

PROJECT_ROOT = Path(__file__).resolve().parent.parent
WEB_DIR = PROJECT_ROOT / "web"

mimetypes.add_type("application/wasm", ".wasm")
mimetypes.add_type("application/javascript", ".js")
mimetypes.add_type("font/woff2", ".woff2")

PUBLIC_MODE = os.environ.get("AUDENTIFY_PUBLIC_MODE", "0").strip().lower() in ("1", "true", "yes")
TRUST_PROXY_MODE = os.environ.get("AUDENTIFY_TRUST_PROXY", "auto").strip().lower()
CORS_ORIGIN = os.environ.get("AUDENTIFY_CORS_ORIGIN", "*")
RATE_LIMIT_RPM = int(os.environ.get("AUDENTIFY_RATE_LIMIT_RPM", "20" if PUBLIC_MODE else "30"))
GLOBAL_RATE_LIMIT_RPM = int(os.environ.get("AUDENTIFY_GLOBAL_RATE_LIMIT_RPM", "120" if PUBLIC_MODE else "0"))
MAX_CONCURRENT_JOBS = max(1, int(os.environ.get("AUDENTIFY_MAX_CONCURRENT", "6")))
SOCKET_TIMEOUT_S = 15.0

# Client-side ffmpeg.wasm sends ~40-120 KB Ogg Opus clips; tighter cap in public mode
OPUS_MAX_BYTES = (256 * 1024) if PUBLIC_MODE else (1 * 1024 * 1024)
# Direct clip upload fallback (self-hosted only)
DIRECT_RECOGNIZE_MAX_BYTES = 15 * 1024 * 1024
CHUNK_SIZE = 1024 * 1024


def _is_trusted_proxy_peer(peer_ip: str) -> bool:
    if TRUST_PROXY_MODE in ("1", "true", "yes"):
        return True
    if TRUST_PROXY_MODE in ("0", "false", "no"):
        return False
    # auto: trust forwarded headers only when the TCP peer is loopback or private (reverse proxy / cloudflared / docker bridge)
    try:
        addr = ipaddress.ip_address(peer_ip)
        return addr.is_loopback or addr.is_private
    except ValueError:
        return False


class AudentifyHTTPServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True


class AppContext:
    def __init__(self, recognizer: Recognizer, public_mode: bool | None = None) -> None:
        self.recognizer = recognizer
        self.public_mode = PUBLIC_MODE if public_mode is None else public_mode
        self.urls = UrlMediaStore()
        self.rate_limiter = RateLimiter(max_requests=RATE_LIMIT_RPM, window_seconds=60.0)
        self.global_rate_limiter = RateLimiter(max_requests=GLOBAL_RATE_LIMIT_RPM, window_seconds=60.0)
        self.job_semaphore = threading.BoundedSemaphore(MAX_CONCURRENT_JOBS)
        self._stop_reaper = threading.Event()
        self._reaper = threading.Thread(target=self._reap_loop, daemon=True)
        self._reaper.start()

    def _reap_loop(self) -> None:
        while not self._stop_reaper.wait(60.0):
            try:
                self.urls.cleanup_expired()
            except Exception:
                pass

    def close(self) -> None:
        self._stop_reaper.set()


def _make_handler(ctx: AppContext):
    class AudentifyHandler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"
        timeout = SOCKET_TIMEOUT_S

        def setup(self) -> None:
            self.request.settimeout(SOCKET_TIMEOUT_S)
            super().setup()

        def log_message(self, fmt: str, *args) -> None:
            # Never print or log client IP addresses (kept in RAM only for rate limiting)
            print(f"[audentify] {fmt % args}", flush=True)

        def _client_ip(self) -> str:
            peer_ip = self.client_address[0] if self.client_address else "unknown"
            if _is_trusted_proxy_peer(peer_ip):
                # Auto-detect Cloudflare requests via CF-Ray + CF-Connecting-IP
                cf_ip = self.headers.get("CF-Connecting-IP", "").strip()
                if cf_ip and self.headers.get("CF-Ray"):
                    return cf_ip
                xri = self.headers.get("X-Real-IP", "").strip()
                if xri:
                    return xri
                xff = self.headers.get("X-Forwarded-For", "").strip()
                if xff:
                    # Rightmost hop added by our trusted proxy cannot be spoofed by the client
                    parts = [p.strip() for p in xff.split(",") if p.strip()]
                    if parts:
                        return parts[-1]
            return peer_ip

        def _send_cors_headers(self) -> None:
            if not CORS_ORIGIN:
                return
            self.send_header("Access-Control-Allow-Origin", CORS_ORIGIN)
            self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
            self.send_header("Access-Control-Allow-Headers", "Content-Type")

        def _check_rate_limit(self) -> bool:
            # Check per-IP first so one abusive IP cannot burn the global quota for other users
            allowed, retry_after = ctx.rate_limiter.allow(self._client_ip())
            if allowed:
                allowed, retry_after = ctx.global_rate_limiter.allow("__global__")
            if not allowed:
                self.close_connection = True
                body = json.dumps({"error": f"rate limit exceeded — try again in {retry_after}s"}).encode("utf-8")
                self.send_response(HTTPStatus.TOO_MANY_REQUESTS)
                self._send_cors_headers()
                self.send_header("Content-Type", "application/json; charset=utf-8")
                self.send_header("Retry-After", str(retry_after))
                self.send_header("Connection", "close")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                try:
                    self.wfile.write(body)
                except (BrokenPipeError, ConnectionResetError, OSError):
                    pass
                return False
            return True

        def _send_json(self, payload: Any, status: int = HTTPStatus.OK, cors: bool = True) -> None:
            body = json.dumps(payload).encode("utf-8")
            self.send_response(status)
            if cors:
                self._send_cors_headers()
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            if int(status) >= 400:
                self.close_connection = True
                self.send_header("Connection", "close")
            self.end_headers()
            try:
                self.wfile.write(body)
            except (BrokenPipeError, ConnectionResetError, OSError):
                pass

        def _send_bytes(self, data: bytes, content_type: str, cache: str = "no-store") -> None:
            self.send_response(HTTPStatus.OK)
            self._send_cors_headers()
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Accept-Ranges", "bytes")
            self.send_header("Cache-Control", cache)
            self.end_headers()
            try:
                self.wfile.write(data)
            except (BrokenPipeError, ConnectionResetError, OSError):
                pass

        def _read_json_body(self) -> dict[str, Any]:
            try:
                length = int(self.headers.get("Content-Length", "0"))
            except ValueError:
                raise ValueError("invalid Content-Length")
            if length <= 0 or length > 1024 * 1024:
                raise ValueError("invalid json request body")
            raw = self.rfile.read(length)
            data = json.loads(raw.decode("utf-8"))
            if not isinstance(data, dict):
                raise ValueError("expected json object")
            return data

        def _send_static(self, rel_path: str, head_only: bool = False) -> None:
            if rel_path in ("", "/"):
                rel_path = "index.html"
            rel_path = rel_path.lstrip("/")
            if "\x00" in rel_path:
                self._send_json({"error": "not found"}, HTTPStatus.NOT_FOUND)
                return
            web_root = WEB_DIR.resolve()
            try:
                target = (WEB_DIR / rel_path).resolve()
            except OSError:
                self._send_json({"error": "not found"}, HTTPStatus.NOT_FOUND)
                return
            if not target.is_relative_to(web_root) or not target.is_file():
                self._send_json({"error": "not found"}, HTTPStatus.NOT_FOUND)
                return

            mime, _ = mimetypes.guess_type(str(target))
            ct = (
                f"{mime or 'application/octet-stream'}; charset=utf-8"
                if (mime or "").startswith(("text/", "application/javascript"))
                else (mime or "application/octet-stream")
            )

            accept_enc = self.headers.get("Accept-Encoding", "")
            gz_path = Path(str(target) + ".gz")
            use_gz = "gzip" in accept_enc.lower() and gz_path.is_file()
            serve_path = gz_path if use_gz else target
            size = serve_path.stat().st_size

            self.send_response(HTTPStatus.OK)
            self.send_header("Content-Type", ct)
            self.send_header("Content-Length", str(size))
            if use_gz:
                self.send_header("Content-Encoding", "gzip")
                self.send_header("Vary", "Accept-Encoding")
                self.send_header("X-Uncompressed-Length", str(target.stat().st_size))
            if rel_path.startswith("vendor/"):
                self.send_header("Cache-Control", "public, max-age=31536000, immutable")
            else:
                self.send_header("Cache-Control", "no-cache")
            self.end_headers()
            if head_only:
                return

            try:
                with serve_path.open("rb") as f:
                    while True:
                        buf = f.read(262144)
                        if not buf:
                            break
                        self.wfile.write(buf)
            except (BrokenPipeError, ConnectionResetError, OSError):
                pass

        def do_HEAD(self) -> None:
            parsed = urlparse(self.path)
            self._send_static(parsed.path, head_only=True)

        def do_OPTIONS(self) -> None:
            self.send_response(HTTPStatus.NO_CONTENT)
            self._send_cors_headers()
            self.send_header("Content-Length", "0")
            self.end_headers()

        def do_GET(self) -> None:
            parsed = urlparse(self.path)
            path = parsed.path
            qs = parse_qs(parsed.query)

            if path == "/api/health":
                url_enabled = (not ctx.public_mode) and yt_dlp_available()
                self._send_json(
                    {
                        "ok": True,
                        "backend": ctx.recognizer.name,
                        "public_mode": ctx.public_mode,
                        "url_mode": url_enabled,
                        "yt_dlp": url_enabled,
                        "client_wasm": True,
                    }
                )
                return

            m_url_prev = re.fullmatch(r"/api/url/([a-zA-Z0-9]+)/preview", path)
            if m_url_prev:
                if ctx.public_mode:
                    self._send_json(
                        {"error": "url mode is disabled on the public instance — self-host audentify to use it"},
                        HTTPStatus.FORBIDDEN,
                    )
                    return
                if not self._check_rate_limit():
                    return
                url_id = m_url_prev.group(1)
                try:
                    start = max(0.0, float(qs.get("start", ["0"])[0]))
                    duration = max(2.0, min(30.0, float(qs.get("duration", ["15"])[0])))
                    with ctx.job_semaphore:
                        ogg = ctx.urls.fetch_region_preview_ogg(url_id, start=start, duration=duration)
                    self._send_bytes(ogg, "audio/ogg", cache="private, max-age=120")
                except KeyError as exc:
                    self._send_json({"error": str(exc)}, HTTPStatus.NOT_FOUND)
                except Exception as exc:
                    self._send_json({"error": str(exc)}, HTTPStatus.INTERNAL_SERVER_ERROR)
                return

            self._send_static(path)

        def do_POST(self) -> None:
            parsed = urlparse(self.path)
            path = parsed.path
            qs = parse_qs(parsed.query)

            if not self._check_rate_limit():
                return

            if path == "/api/recognize-opus":
                self._handle_recognize_opus()
                return

            if path == "/api/recognize":
                if ctx.public_mode:
                    self._send_json(
                        {"error": "endpoint disabled in public mode — send pre-encoded Ogg Opus to /api/recognize-opus"},
                        HTTPStatus.FORBIDDEN,
                    )
                    return
                self._handle_recognize(qs)
                return

            if path == "/api/url/probe":
                if ctx.public_mode:
                    self._send_json(
                        {"error": "url mode is disabled on the public instance — self-host audentify to use it"},
                        HTTPStatus.FORBIDDEN,
                    )
                    return
                self._handle_url_probe()
                return

            m_url_rec = re.fullmatch(r"/api/url/([a-zA-Z0-9]+)/recognize", path)
            if m_url_rec:
                if ctx.public_mode:
                    self._send_json(
                        {"error": "url mode is disabled on the public instance — self-host audentify to use it"},
                        HTTPStatus.FORBIDDEN,
                    )
                    return
                self._handle_url_recognize(m_url_rec.group(1))
                return

            self._send_json({"error": "not found"}, HTTPStatus.NOT_FOUND)

        def _handle_recognize_opus(self) -> None:
            """Zero-ffmpeg, zero-disk relay accepting pre-encoded 16 kHz mono Ogg Opus from client WASM or extensions"""
            max_bytes = (256 * 1024) if ctx.public_mode else OPUS_MAX_BYTES
            try:
                length = int(self.headers.get("Content-Length", "0"))
            except ValueError:
                self._send_json({"error": "invalid Content-Length"}, HTTPStatus.BAD_REQUEST)
                return
            if length <= 0:
                self._send_json({"error": "empty audio body"}, HTTPStatus.BAD_REQUEST)
                return
            if length > max_bytes:
                limit_label = f"{max_bytes // 1024} kb" if max_bytes < 1024 * 1024 else f"{max_bytes // (1024 * 1024)} mb"
                self._send_json({"error": f"opus clip too large (max {limit_label})"}, HTTPStatus.REQUEST_ENTITY_TOO_LARGE)
                return

            ogg_bytes = self.rfile.read(length)
            if len(ogg_bytes) < 32 or ogg_bytes[:4] != b"OggS":
                self._send_json({"error": "expected Ogg Opus audio payload"}, HTTPStatus.BAD_REQUEST)
                return

            try:
                t0 = time.monotonic()
                with ctx.job_semaphore:
                    result = ctx.recognizer.recognize_ogg_opus(ogg_bytes)
                elapsed = round(time.monotonic() - t0, 2)
                payload = result.to_dict()
                payload["elapsed_s"] = elapsed
                payload["payload_bytes"] = len(ogg_bytes)
                self._send_json(payload)
            except Exception as exc:
                if ctx.public_mode:
                    print(f"[audentify] recognize-opus error: {type(exc).__name__}", flush=True)
                    self._send_json({"error": "recognition failed — please try again"}, HTTPStatus.INTERNAL_SERVER_ERROR)
                else:
                    self._send_json({"error": str(exc)}, HTTPStatus.INTERNAL_SERVER_ERROR)

        def _handle_recognize(self, qs: dict[str, list[str]]) -> None:
            """General audio clip recognition endpoint (for browser extensions sending WebM/etc.)."""
            try:
                length = int(self.headers.get("Content-Length", "0"))
            except ValueError:
                self._send_json({"error": "invalid Content-Length"}, HTTPStatus.BAD_REQUEST)
                return

            if length <= 0:
                self._send_json({"error": "empty audio body"}, HTTPStatus.BAD_REQUEST)
                return
            if length > DIRECT_RECOGNIZE_MAX_BYTES:
                self._send_json(
                    {"error": f"clip too large (max {DIRECT_RECOGNIZE_MAX_BYTES // (1024 * 1024)} mb)"},
                    HTTPStatus.REQUEST_ENTITY_TOO_LARGE,
                )
                return

            try:
                start = max(0.0, float(qs.get("start", ["0"])[0]))
                duration = max(1.0, min(30.0, float(qs.get("duration", ["15"])[0])))
                track_str = qs.get("track", [""])[0]
                track = int(track_str) if track_str != "" else None
            except ValueError:
                self._send_json({"error": "invalid start, duration, or track"}, HTTPStatus.BAD_REQUEST)
                return

            try:
                with tempfile.NamedTemporaryFile(suffix=".audio") as tmp:
                    remaining = length
                    while remaining > 0:
                        chunk = self.rfile.read(min(CHUNK_SIZE, remaining))
                        if not chunk:
                            break
                        tmp.write(chunk)
                        remaining -= len(chunk)
                    tmp.flush()

                    t0 = time.monotonic()
                    with ctx.job_semaphore:
                        result = ctx.recognizer.recognize_file(
                            Path(tmp.name),
                            start=start,
                            duration=duration,
                            audio_track=track,
                        )
                    elapsed = round(time.monotonic() - t0, 2)

                payload = result.to_dict()
                payload["elapsed_s"] = elapsed
                self._send_json(payload)
            except Exception as exc:
                self._send_json({"error": str(exc)}, HTTPStatus.INTERNAL_SERVER_ERROR)

        def _handle_url_probe(self) -> None:
            try:
                body = self._read_json_body()
                url = str(body.get("url") or "").strip()
                with ctx.job_semaphore:
                    sess = ctx.urls.probe(url)
                self._send_json(sess.to_public_dict())
            except ValueError as exc:
                self._send_json({"error": str(exc)}, HTTPStatus.BAD_REQUEST)
            except Exception as exc:
                self._send_json({"error": str(exc)}, HTTPStatus.INTERNAL_SERVER_ERROR)

        def _handle_url_recognize(self, url_id: str) -> None:
            sess = ctx.urls.get(url_id)
            if sess is None:
                self._send_json({"error": "url session expired — please load the url again."}, HTTPStatus.NOT_FOUND)
                return
            try:
                body = self._read_json_body()
                start = max(0.0, float(body.get("start", 0.0)))
                duration = max(2.0, min(30.0, float(body.get("duration", 15.0))))
            except (ValueError, TypeError) as exc:
                self._send_json({"error": f"invalid parameters: {exc}"}, HTTPStatus.BAD_REQUEST)
                return

            try:
                t0 = time.monotonic()
                with ctx.job_semaphore:
                    ogg = ctx.urls.fetch_region_ogg_opus(url_id, start=start, duration=duration)
                    result = ctx.recognizer.recognize_ogg_opus(ogg)
                elapsed = round(time.monotonic() - t0, 2)
                payload = result.to_dict()
                payload["elapsed_s"] = elapsed
                payload["url_title"] = sess.title
                self._send_json(payload)
            except Exception as exc:
                self._send_json({"error": str(exc)}, HTTPStatus.INTERNAL_SERVER_ERROR)

    return AudentifyHandler


def run_server(host: str = "127.0.0.1", port: int = 8765) -> None:
    recognizer = GoogleSoundSearchRecognizer()
    ctx = AppContext(recognizer=recognizer)
    httpd = AudentifyHTTPServer((host, port), _make_handler(ctx))
    mode_tag = " (public mode)" if ctx.public_mode else ""
    print(f"audentify listening at http://{host}:{port}{mode_tag}", flush=True)
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("\nShutting down audentify...", flush=True)
    finally:
        httpd.server_close()
        ctx.close()
