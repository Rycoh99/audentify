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

from .env import load_dotenv

load_dotenv()

from .ratelimit import DeepSessionStore, RateLimiter
from .recognizer import GoogleSoundSearchRecognizer, Recognizer, format_proxy_for_log
from .url_media import UrlMediaStore, ffmpeg_available, yt_dlp_available

PROJECT_ROOT = Path(__file__).resolve().parent.parent
WEB_DIR = PROJECT_ROOT / "web"

mimetypes.add_type("application/wasm", ".wasm")
mimetypes.add_type("application/javascript", ".js")
mimetypes.add_type("font/woff2", ".woff2")

PUBLIC_MODE = os.environ.get("AUDENTIFY_PUBLIC_MODE", "0").strip().lower() in ("1", "true", "yes")
URL_MODE = os.environ.get("AUDENTIFY_URL_MODE", "0" if PUBLIC_MODE else "1").strip().lower() in (
    "1",
    "true",
    "yes",
    "on",
)
TRUST_PROXY_MODE = os.environ.get("AUDENTIFY_TRUST_PROXY", "auto").strip().lower()
CORS_ORIGIN = os.environ.get("AUDENTIFY_CORS_ORIGIN", "*")
RATE_LIMIT_RPM = int(os.environ.get("AUDENTIFY_RATE_LIMIT_RPM", "20" if PUBLIC_MODE else "30"))
URL_RATE_LIMIT_RPM = int(os.environ.get("AUDENTIFY_URL_RATE_LIMIT_RPM", "6" if PUBLIC_MODE else "20"))
GLOBAL_RATE_LIMIT_RPM = int(os.environ.get("AUDENTIFY_GLOBAL_RATE_LIMIT_RPM", "120" if PUBLIC_MODE else "0"))
PARALLEL_DEEP_SEARCH = (
    os.environ.get("PARALLEL_DEEP_SEARCH")
    or os.environ.get("AUDENTIFY_PARALLEL_DEEP_SEARCH")
    or "0"
).strip().lower() in ("1", "true", "yes", "on")
DEEP_CONCURRENCY = (
    max(1, min(8, int(os.environ.get("AUDENTIFY_DEEP_CONCURRENCY", "3"))))
    if PARALLEL_DEEP_SEARCH
    else 1
)
MAX_CONCURRENT_JOBS = max(DEEP_CONCURRENCY, int(os.environ.get("AUDENTIFY_MAX_CONCURRENT", "6")))
MAX_CONNECTIONS = max(8, int(os.environ.get("AUDENTIFY_MAX_CONNECTIONS", "64")))
JOB_QUEUE_TIMEOUT_S = 15.0
DEEP_MAX_PROBES = int(os.environ.get("AUDENTIFY_DEEP_MAX_PROBES", "16" if PUBLIC_MODE else "32"))
DEEP_EXTENDED_PROBES = int(os.environ.get("AUDENTIFY_DEEP_EXTENDED_PROBES", "8" if PUBLIC_MODE else "16"))
DEEP_COOLDOWN_S = float(os.environ.get("AUDENTIFY_DEEP_COOLDOWN_S", "60" if PUBLIC_MODE else "0"))
SOCKET_TIMEOUT_S = 15.0

# Client-side ffmpeg.wasm sends ~40-120 KB Ogg Opus clips; tighter cap in public mode
OPUS_MAX_BYTES = (256 * 1024) if PUBLIC_MODE else (1 * 1024 * 1024)
# Direct clip upload fallback (self-hosted only)
DIRECT_RECOGNIZE_MAX_BYTES = 15 * 1024 * 1024
CHUNK_SIZE = 1024 * 1024


HTML_CSP = (
    "default-src 'self'; "
    "script-src 'self' 'wasm-unsafe-eval'; "
    "worker-src 'self' blob:; "
    "style-src 'self' 'unsafe-inline'; "
    "img-src 'self' https: data: blob:; "
    "media-src 'self' blob:; "
    "connect-src 'self' blob:; "
    "font-src 'self'; "
    "object-src 'none'; "
    "base-uri 'self'; "
    "frame-ancestors 'none'"
)


def _normalize_ip(raw: str) -> str | None:
    cleaned = raw.strip()
    if not cleaned or len(cleaned) > 64:
        return None
    if cleaned.startswith("[") and cleaned.endswith("]"):
        cleaned = cleaned[1:-1]
    try:
        return str(ipaddress.ip_address(cleaned))
    except ValueError:
        return None


def _is_trusted_proxy_peer(peer_ip: str) -> bool:
    if TRUST_PROXY_MODE in ("1", "true", "yes", "cloudflare"):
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
    request_queue_size = 32

    def __init__(self, server_address, RequestHandlerClass, max_connections: int = MAX_CONNECTIONS) -> None:
        self._conn_semaphore = threading.BoundedSemaphore(max(8, max_connections))
        super().__init__(server_address, RequestHandlerClass)

    def process_request(self, request, client_address) -> None:
        if not self._conn_semaphore.acquire(blocking=False):
            # Shed overflow connections cleanly instead of spawning unbounded threads
            try:
                request.sendall(
                    b"HTTP/1.1 503 Service Unavailable\r\n"
                    b"Content-Type: application/json\r\n"
                    b"Retry-After: 5\r\n"
                    b"Connection: close\r\n"
                    b"Content-Length: 39\r\n\r\n"
                    b'{"error":"server busy, try again soon"}'
                )
            except OSError:
                pass
            self.shutdown_request(request)
            return
        try:
            super().process_request(request, client_address)
        except Exception:
            self._conn_semaphore.release()
            raise

    def process_request_thread(self, request, client_address) -> None:
        try:
            super().process_request_thread(request, client_address)
        finally:
            self._conn_semaphore.release()


class AppContext:
    def __init__(
        self,
        recognizer: Recognizer,
        public_mode: bool | None = None,
        url_mode: bool | None = None,
    ) -> None:
        self.recognizer = recognizer
        self.public_mode = PUBLIC_MODE if public_mode is None else public_mode
        if url_mode is None:
            self.url_mode_config = URL_MODE if public_mode is None else (not self.public_mode)
        else:
            self.url_mode_config = url_mode
        self.urls = UrlMediaStore(public_mode=self.public_mode)
        self.rate_limiter = RateLimiter(max_requests=RATE_LIMIT_RPM, window_seconds=60.0)
        self.url_rate_limiter = RateLimiter(max_requests=URL_RATE_LIMIT_RPM, window_seconds=60.0)
        self.global_rate_limiter = RateLimiter(max_requests=GLOBAL_RATE_LIMIT_RPM, window_seconds=60.0)
        self.deep_sessions = DeepSessionStore(
            base_probes=DEEP_MAX_PROBES,
            extended_probes=DEEP_EXTENDED_PROBES,
            cooldown_seconds=DEEP_COOLDOWN_S,
        )
        self.deep_parallel = PARALLEL_DEEP_SEARCH
        self.deep_concurrency = DEEP_CONCURRENCY
        self.job_semaphore = threading.BoundedSemaphore(MAX_CONCURRENT_JOBS)
        self._stop_reaper = threading.Event()
        self._reaper = threading.Thread(target=self._reap_loop, daemon=True)
        self._reaper.start()

    @property
    def url_mode_enabled(self) -> bool:
        return self.url_mode_config and yt_dlp_available() and ffmpeg_available()

    def _reap_loop(self) -> None:
        while not self._stop_reaper.wait(60.0):
            try:
                self.urls.cleanup_expired()
                self.deep_sessions.cleanup_expired()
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
                cf_ip = _normalize_ip(self.headers.get("CF-Connecting-IP", ""))
                if cf_ip and self.headers.get("CF-Ray"):
                    return cf_ip
                if TRUST_PROXY_MODE == "cloudflare":
                    return peer_ip
                xri = _normalize_ip(self.headers.get("X-Real-IP", ""))
                if xri:
                    return xri
                xff = self.headers.get("X-Forwarded-For", "").strip()
                if xff:
                    # Rightmost hop added by our trusted proxy cannot be spoofed by the client
                    parts = [p.strip() for p in xff.split(",") if p.strip()]
                    if parts:
                        xff_ip = _normalize_ip(parts[-1])
                        if xff_ip:
                            return xff_ip
            return peer_ip

        def _send_security_headers(self, *, is_html: bool = False) -> None:
            self.send_header("X-Content-Type-Options", "nosniff")
            self.send_header("Referrer-Policy", "no-referrer")
            self.send_header("X-Frame-Options", "DENY")
            if is_html:
                self.send_header("Content-Security-Policy", HTML_CSP)

        def _acquire_job_or_503(self) -> bool:
            if ctx.job_semaphore.acquire(timeout=JOB_QUEUE_TIMEOUT_S):
                return True
            self.close_connection = True
            body = json.dumps({"error": "server busy — please try again in a few seconds"}).encode("utf-8")
            self.send_response(HTTPStatus.SERVICE_UNAVAILABLE)
            self._send_cors_headers()
            self._send_security_headers()
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Retry-After", "5")
            self.send_header("Connection", "close")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            try:
                self.wfile.write(body)
            except (BrokenPipeError, ConnectionResetError, OSError):
                pass
            return False

        def _send_cors_headers(self) -> None:
            if not CORS_ORIGIN:
                return
            self.send_header("Access-Control-Allow-Origin", CORS_ORIGIN)
            self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
            self.send_header("Access-Control-Allow-Headers", "Content-Type, X-Deep-Session")
            self.send_header("Access-Control-Expose-Headers", "X-Clip-Start, X-Clip-Duration")

        def _send_rate_limit_error(self, retry_after: int, msg: str | None = None) -> None:
            self.close_connection = True
            body = json.dumps(
                {
                    "error": msg or f"rate limit exceeded — try again in {retry_after}s",
                    "retry_after": retry_after,
                }
            ).encode("utf-8")
            self.send_response(HTTPStatus.TOO_MANY_REQUESTS)
            self._send_cors_headers()
            self._send_security_headers()
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Retry-After", str(retry_after))
            self.send_header("Connection", "close")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            try:
                self.wfile.write(body)
            except (BrokenPipeError, ConnectionResetError, OSError):
                pass

        def _check_rate_limit(self) -> bool:
            # Check per-IP first so one abusive IP cannot burn the global quota for other users
            allowed, retry_after = ctx.rate_limiter.allow(self._client_ip())
            if allowed:
                allowed, retry_after = ctx.global_rate_limiter.allow("__global__")
            if not allowed:
                self._send_rate_limit_error(retry_after)
                return False
            return True

        def _check_global_rate_limit(self) -> bool:
            allowed, retry_after = ctx.global_rate_limiter.allow("__global__")
            if not allowed:
                self._send_rate_limit_error(retry_after)
                return False
            return True

        def _check_url_rate_limit(self) -> bool:
            allowed, retry_after = ctx.url_rate_limiter.allow(self._client_ip())
            if allowed:
                allowed, retry_after = ctx.global_rate_limiter.allow("__global__")
            if not allowed:
                self._send_rate_limit_error(retry_after)
                return False
            return True

        def _send_url_error(self, label: str, exc: Exception) -> None:
            if isinstance(exc, KeyError):
                self._send_json({"error": str(exc.args[0] if exc.args else exc)}, HTTPStatus.NOT_FOUND)
                return
            if isinstance(exc, ValueError):
                self._send_json({"error": str(exc)}, HTTPStatus.BAD_REQUEST)
                return
            if ctx.public_mode:
                print(f"[audentify] {label} error: {type(exc).__name__}", flush=True)
                self._send_json({"error": "failed to fetch media from url"}, HTTPStatus.INTERNAL_SERVER_ERROR)
            else:
                self._send_json({"error": str(exc)}, HTTPStatus.INTERNAL_SERVER_ERROR)

        def _send_json(self, payload: Any, status: int = HTTPStatus.OK, cors: bool = True) -> None:
            body = json.dumps(payload).encode("utf-8")
            self.send_response(status)
            if cors:
                self._send_cors_headers()
            self._send_security_headers()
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

        def _send_bytes(
            self,
            data: bytes,
            content_type: str,
            cache: str = "no-store",
            extra_headers: dict[str, str] | None = None,
        ) -> None:
            self.send_response(HTTPStatus.OK)
            self._send_cors_headers()
            self._send_security_headers()
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Accept-Ranges", "bytes")
            self.send_header("Cache-Control", cache)
            if extra_headers:
                for hk, hv in extra_headers.items():
                    self.send_header(hk, hv)
            self.end_headers()
            try:
                self.wfile.write(data)
            except (BrokenPipeError, ConnectionResetError, OSError):
                pass

        def _drain_body(self, max_drain: int = 65536) -> None:
            """Consume small POST bodies (or close keep-alive) so unread bytes never corrupt the next HTTP/1.1 request."""
            if self.headers.get("Transfer-Encoding"):
                self.close_connection = True
                return
            try:
                length = int(self.headers.get("Content-Length", "0"))
            except ValueError:
                self.close_connection = True
                return
            if length <= 0:
                return
            if length > max_drain:
                self.close_connection = True
                return
            try:
                self.rfile.read(length)
            except OSError:
                self.close_connection = True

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
            try:
                gz_resolved = gz_path.resolve()
                gz_safe = gz_resolved.is_relative_to(web_root) and gz_resolved.is_file()
            except OSError:
                gz_safe = False
            use_gz = "gzip" in accept_enc.lower() and gz_safe
            serve_path = gz_resolved if use_gz else target
            size = serve_path.stat().st_size

            self.send_response(HTTPStatus.OK)
            self._send_security_headers(is_html=(mime == "text/html"))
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
                url_enabled = ctx.url_mode_enabled
                self._send_json(
                    {
                        "ok": True,
                        "backend": ctx.recognizer.name,
                        "public_mode": ctx.public_mode,
                        "url_mode": url_enabled,
                        "yt_dlp": url_enabled,
                        "client_wasm": True,
                        "deep_search": {
                            "enabled": True,
                            "max_probes": ctx.deep_sessions.base_probes,
                            "extended_probes": ctx.deep_sessions.extended_probes,
                            "cooldown_s": int(ctx.deep_sessions.cooldown_seconds),
                            "parallel": ctx.deep_parallel,
                            "concurrency": ctx.deep_concurrency,
                        },
                    }
                )
                return

            m_url_prev = re.fullmatch(r"/api/url/([a-zA-Z0-9]+)/preview", path)
            if m_url_prev:
                if not ctx.url_mode_enabled:
                    self._send_json(
                        {"error": "url mode is disabled on this server — self-host audentify to use it"},
                        HTTPStatus.FORBIDDEN,
                    )
                    return
                if not self._check_url_rate_limit():
                    return
                url_id = m_url_prev.group(1)
                try:
                    start = float(qs.get("start", ["0"])[0])
                    duration = float(qs.get("duration", ["15"])[0])
                    if not (0.0 <= start < 1e9) or not (0.0 < duration < 1e9):
                        raise ValueError("invalid start or duration parameter")
                    start = max(0.0, start)
                    duration = max(2.0, min(30.0, duration))
                except ValueError:
                    self._send_json({"error": "invalid start or duration parameter"}, HTTPStatus.BAD_REQUEST)
                    return
                if not self._acquire_job_or_503():
                    return
                try:
                    ogg = ctx.urls.fetch_region_preview_ogg(
                        url_id, start=start, duration=duration, owner_ip=self._client_ip()
                    )
                    self._send_bytes(ogg, "audio/ogg", cache="private, max-age=120")
                except Exception as exc:
                    self._send_url_error("url-preview", exc)
                finally:
                    ctx.job_semaphore.release()
                return

            m_url_audio = re.fullmatch(r"/api/url/([a-zA-Z0-9]+)/audio", path)
            if m_url_audio:
                if not ctx.url_mode_enabled:
                    self._send_json(
                        {"error": "url mode is disabled on this server — self-host audentify to use it"},
                        HTTPStatus.FORBIDDEN,
                    )
                    return
                if not self._check_url_rate_limit():
                    return
                url_id = m_url_audio.group(1)
                try:
                    start = float(qs.get("start", ["0"])[0])
                    duration = float(qs.get("duration", ["90"])[0])
                    if not (start >= 0.0 and start < 1e9) or not (duration > 0.0 and duration < 1e9):
                        raise ValueError("invalid range")
                    start = max(0.0, start)
                    duration = max(5.0, min(90.0, duration))
                except ValueError:
                    self._send_json({"error": "invalid start or duration parameter"}, HTTPStatus.BAD_REQUEST)
                    return
                if not self._acquire_job_or_503():
                    return
                try:
                    ogg, actual_start, actual_dur = ctx.urls.fetch_region_analysis_ogg(
                        url_id, start=start, duration=duration, owner_ip=self._client_ip()
                    )
                    self._send_bytes(
                        ogg,
                        "audio/ogg",
                        cache="no-store",
                        extra_headers={
                            "X-Clip-Start": f"{actual_start:.2f}",
                            "X-Clip-Duration": f"{actual_dur:.2f}",
                        },
                    )
                except Exception as exc:
                    self._send_url_error("url-audio", exc)
                finally:
                    ctx.job_semaphore.release()
                return

            self._send_static(path)

        def do_POST(self) -> None:
            parsed = urlparse(self.path)
            path = parsed.path
            qs = parse_qs(parsed.query)

            if path == "/api/deep/start":
                self._handle_deep_start()
                return

            if path == "/api/deep/extend":
                self._handle_deep_extend()
                return

            if path == "/api/recognize-opus":
                self._handle_recognize_opus()
                return

            if path == "/api/url/probe":
                if not ctx.url_mode_enabled:
                    self._drain_body()
                    self._send_json(
                        {"error": "url mode is disabled on this server — self-host audentify to use it"},
                        HTTPStatus.FORBIDDEN,
                    )
                    return
                if not self._check_url_rate_limit():
                    return
                self._handle_url_probe()
                return

            m_url_rec = re.fullmatch(r"/api/url/([a-zA-Z0-9]+)/recognize", path)
            if m_url_rec:
                if not ctx.url_mode_enabled:
                    self._drain_body()
                    self._send_json(
                        {"error": "url mode is disabled on this server — self-host audentify to use it"},
                        HTTPStatus.FORBIDDEN,
                    )
                    return
                if not self._check_url_rate_limit():
                    return
                self._handle_url_recognize(m_url_rec.group(1))
                return

            if not self._check_rate_limit():
                return

            if path == "/api/recognize":
                if ctx.public_mode:
                    self.close_connection = True
                    self._send_json(
                        {"error": "endpoint disabled in public mode — send pre-encoded Ogg Opus to /api/recognize-opus"},
                        HTTPStatus.FORBIDDEN,
                    )
                    return
                self._handle_recognize(qs)
                return

            self._drain_body()
            self._send_json({"error": "not found"}, HTTPStatus.NOT_FOUND)

        def _handle_deep_start(self) -> None:
            """Issue a short-lived, RAM-only Deep Search session token with a bounded probe budget."""
            self._drain_body()
            if not self._check_global_rate_limit():
                return
            sess, retry_after = ctx.deep_sessions.start(self._client_ip())
            if sess is None:
                self._send_rate_limit_error(
                    retry_after,
                    f"deep search cooldown — try again in {retry_after}s",
                )
                return
            self._send_json(
                {
                    "token": sess.token,
                    "max_probes": sess.max_probes,
                    "remaining": sess.remaining,
                    "extended_probes": ctx.deep_sessions.extended_probes,
                    "expires_in_s": int(ctx.deep_sessions.ttl_seconds),
                }
            )

        def _handle_deep_extend(self) -> None:
            """Grant the one-time Stage 3 bonus probe budget on an active Deep Search session."""
            token = self.headers.get("X-Deep-Session", "").strip()
            if token:
                self._drain_body()
            else:
                try:
                    body = self._read_json_body()
                    token = str(body.get("token") or "").strip()
                except Exception:
                    self.close_connection = True
                    token = ""
            if not self._check_global_rate_limit():
                return
            if not token:
                self._send_json({"error": "missing deep search session token"}, HTTPStatus.BAD_REQUEST)
                return
            sess, err = ctx.deep_sessions.extend(token, self._client_ip())
            if sess is None:
                self._send_json({"error": err}, HTTPStatus.TOO_MANY_REQUESTS)
                return
            self._send_json(
                {
                    "token": sess.token,
                    "max_probes": sess.max_probes,
                    "remaining": sess.remaining,
                    "extended": True,
                }
            )

        def _handle_recognize_opus(self) -> None:
            """Zero-ffmpeg, zero-disk relay accepting pre-encoded 16 kHz mono Ogg Opus from client WASM or extensions"""
            deep_token = self.headers.get("X-Deep-Session", "").strip()
            deep_remaining: int | None = None
            if deep_token:
                if not self._check_global_rate_limit():
                    self.close_connection = True
                    return
                ok, deep_remaining, err_msg = ctx.deep_sessions.consume(deep_token, self._client_ip())
                if not ok:
                    self.close_connection = True
                    self._send_json({"error": err_msg}, HTTPStatus.TOO_MANY_REQUESTS)
                    return
            else:
                if not self._check_rate_limit():
                    self.close_connection = True
                    return

            max_bytes = (256 * 1024) if ctx.public_mode else OPUS_MAX_BYTES
            try:
                length = int(self.headers.get("Content-Length", "0"))
            except ValueError:
                self.close_connection = True
                self._send_json({"error": "invalid Content-Length"}, HTTPStatus.BAD_REQUEST)
                return
            if length <= 0:
                self._send_json({"error": "empty audio body"}, HTTPStatus.BAD_REQUEST)
                return
            if length > max_bytes:
                self.close_connection = True
                limit_label = f"{max_bytes // 1024} kb" if max_bytes < 1024 * 1024 else f"{max_bytes // (1024 * 1024)} mb"
                self._send_json({"error": f"opus clip too large (max {limit_label})"}, HTTPStatus.REQUEST_ENTITY_TOO_LARGE)
                return

            ogg_bytes = self.rfile.read(length)
            if len(ogg_bytes) < 32 or ogg_bytes[:4] != b"OggS":
                self._send_json({"error": "expected Ogg Opus audio payload"}, HTTPStatus.BAD_REQUEST)
                return

            if not self._acquire_job_or_503():
                return
            try:
                t0 = time.monotonic()
                result = ctx.recognizer.recognize_ogg_opus(ogg_bytes)
                elapsed = round(time.monotonic() - t0, 2)
                payload = result.to_dict()
                payload["elapsed_s"] = elapsed
                if deep_remaining is not None:
                    payload["deep_remaining"] = deep_remaining
                self._send_json(payload)
            except Exception as exc:
                if ctx.public_mode:
                    print(f"[audentify] recognize-opus error: {type(exc).__name__}", flush=True)
                    self._send_json({"error": "recognition failed — please try again"}, HTTPStatus.INTERNAL_SERVER_ERROR)
                else:
                    self._send_json({"error": str(exc)}, HTTPStatus.INTERNAL_SERVER_ERROR)
            finally:
                ctx.job_semaphore.release()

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
                start = float(qs.get("start", ["0"])[0])
                duration = float(qs.get("duration", ["15"])[0])
                if not (0.0 <= start < 1e9) or not (0.0 < duration < 1e9):
                    raise ValueError("invalid start or duration")
                start = max(0.0, start)
                duration = max(1.0, min(30.0, duration))
                track_str = qs.get("track", [""])[0]
                track = int(track_str) if track_str != "" else None
                if track is not None and (track < 0 or track > 64):
                    raise ValueError("invalid track")
            except ValueError:
                self.close_connection = True
                self._send_json({"error": "invalid start, duration, or track"}, HTTPStatus.BAD_REQUEST)
                return

            if not self._acquire_job_or_503():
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
            finally:
                ctx.job_semaphore.release()

        def _handle_url_probe(self) -> None:
            try:
                body = self._read_json_body()
                url = str(body.get("url") or "").strip()
            except Exception as exc:
                self._send_url_error("url-probe", exc)
                return

            if not self._acquire_job_or_503():
                return
            try:
                sess = ctx.urls.probe(url, owner_ip=self._client_ip())
                self._send_json(sess.to_public_dict())
            except Exception as exc:
                self._send_url_error("url-probe", exc)
            finally:
                ctx.job_semaphore.release()

        def _handle_url_recognize(self, url_id: str) -> None:
            try:
                body = self._read_json_body()
                start = float(body.get("start", 0.0))
                duration = float(body.get("duration", 15.0))
                if not (0.0 <= start < 1e9) or not (0.0 < duration < 1e9):
                    raise ValueError("invalid start or duration")
                start = max(0.0, start)
                duration = max(2.0, min(30.0, duration))
            except (ValueError, TypeError) as exc:
                self._send_json({"error": f"invalid parameters: {exc}"}, HTTPStatus.BAD_REQUEST)
                return

            client_ip = self._client_ip()
            sess = ctx.urls.get(url_id, owner_ip=client_ip)
            if sess is None:
                self._send_json({"error": "url session expired — please load the url again."}, HTTPStatus.NOT_FOUND)
                return

            if not self._acquire_job_or_503():
                return
            try:
                t0 = time.monotonic()
                ogg = ctx.urls.fetch_region_ogg_opus(url_id, start=start, duration=duration, owner_ip=client_ip)
                result = ctx.recognizer.recognize_ogg_opus(ogg)
                elapsed = round(time.monotonic() - t0, 2)
                payload = result.to_dict()
                payload["elapsed_s"] = elapsed
                payload["url_title"] = sess.title
                self._send_json(payload)
            except Exception as exc:
                self._send_url_error("url-recognize", exc)
            finally:
                ctx.job_semaphore.release()

    return AudentifyHandler


def run_server(host: str = "127.0.0.1", port: int = 8765) -> None:
    recognizer = GoogleSoundSearchRecognizer()
    ctx = AppContext(recognizer=recognizer)
    httpd = AudentifyHTTPServer((host, port), _make_handler(ctx))
    mode_tag = " (public mode)" if ctx.public_mode else ""
    print(f"audentify listening at http://{host}:{port}{mode_tag}", flush=True)
    if recognizer.proxy:
        print(f"[audentify] endpoint proxy enabled: {format_proxy_for_log(recognizer.proxy)}", flush=True)
    if ctx.url_mode_enabled:
        print(f"[audentify] url mode enabled (public_hardened={ctx.public_mode})", flush=True)
    if ctx.deep_parallel:
        print(f"[audentify] parallel deep search enabled (concurrency={ctx.deep_concurrency})", flush=True)
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("\nShutting down audentify...", flush=True)
    finally:
        httpd.server_close()
        ctx.close()
