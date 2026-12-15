"""URL media probing and fast region extraction powered by yt-dlp + ffmpeg (SSRF & protocol hardened)."""

from __future__ import annotations

import ipaddress
import json
import os
import re
import secrets
import shlex
import shutil
import socket
import subprocess
import tempfile
import threading
import time
import urllib.error
import urllib.request
from contextlib import ExitStack
from dataclasses import dataclass, field
from pathlib import Path
from urllib.parse import parse_qs, parse_qsl, urlencode, urljoin, urlparse, urlsplit, urlunsplit

from .audio import encode_file_to_ogg_opus

MAX_URL_LENGTH = 2048
ALLOWED_PROXY_SCHEMES = ("http", "https", "socks4", "socks4a", "socks5", "socks5h")

# Safe, platform-only extractor allowlist for public URL mode (explicitly excludes `generic`)
DEFAULT_PUBLIC_EXTRACTORS = (
    "youtube,youtube:clip,YoutubeYtBe,soundcloud,soundcloud:set,tiktok,vm.tiktok,"
    "instagram,instagram:story,InstagramIOS,twitch:vod,twitch:clips,vimeo,"
    "bandcamp,bandcamp:album,twitter,reddit,dailymotion,mixcloud,bilibili,"
    "facebook,facebook:reel,FacebookRedirectURL,streamable"
)

# Known mobile shortlink domains that lack a dedicated yt-dlp extractor and only return a 30x redirect
_SAFE_SHORTLINK_HOSTS = frozenset({"on.soundcloud.com", "redd.it", "fb.watch"})

_CGNAT_NET = ipaddress.ip_network("100.64.0.0/10")
_BENCHMARK_NET = ipaddress.ip_network("198.18.0.0/15")
_ZERO_NET = ipaddress.ip_network("0.0.0.0/8")
_NAT64_WKP_NET = ipaddress.ip_network("64:ff9b::/96")
_NAT64_LOCAL_NET = ipaddress.ip_network("64:ff9b:1::/48")
_NUMERIC_LABEL_RE = re.compile(r"^(?:0[xX][0-9a-fA-F]+|0[0-7]+|\d+)$")
_HEADER_NAME_RE = re.compile(r"^[A-Za-z0-9-]{1,64}$")
_EXTRACTOR_TOKEN_RE = re.compile(r"^[A-Za-z0-9.:_-]{1,64}$")
_BLOCKED_HEADERS = frozenset(
    {"host", "proxy-authorization", "transfer-encoding", "content-length", "connection", "upgrade"}
)
_STRIPPED_PROXY_ENV_KEYS = frozenset(
    {
        "ENDPOINT_PROXY",
        "AUDENTIFY_ENDPOINT_PROXY",
        "HTTP_PROXY",
        "HTTPS_PROXY",
        "ALL_PROXY",
        "http_proxy",
        "https_proxy",
        "all_proxy",
    }
)


def yt_dlp_available() -> bool:
    return shutil.which("yt-dlp") is not None


def ffmpeg_available() -> bool:
    return shutil.which("ffmpeg") is not None


def _is_public_ip(addr: ipaddress.IPv4Address | ipaddress.IPv6Address) -> bool:
    """Return True only if addr is a globally routable public unicast IP."""
    if isinstance(addr, ipaddress.IPv6Address):
        if addr.ipv4_mapped is not None:
            addr = addr.ipv4_mapped
        elif addr.sixtofour is not None:
            return False
        elif addr.teredo is not None:
            return False
        elif addr in _NAT64_WKP_NET or addr in _NAT64_LOCAL_NET:
            return False
    if (
        not addr.is_global
        or addr.is_private
        or addr.is_loopback
        or addr.is_link_local
        or addr.is_multicast
        or addr.is_reserved
        or addr.is_unspecified
    ):
        return False
    if isinstance(addr, ipaddress.IPv4Address):
        if addr in _CGNAT_NET or addr in _BENCHMARK_NET or addr in _ZERO_NET:
            return False
    return True


def _looks_like_obfuscated_ip(host: str) -> bool:
    """Detect decimal/hex/octal/shortened IPv4 notations (e.g. 2130706433, 0x7f000001, 127.1)."""
    labels = host.split(".")
    if not labels or len(labels) > 4:
        return False
    return all(_NUMERIC_LABEL_RE.match(lbl) for lbl in labels)


_TRACKING_PARAMS = frozenset(
    {
        "fbclid",
        "gclid",
        "dclid",
        "msclkid",
        "mc_cid",
        "mc_eid",
        "si",
        "igsh",
        "igshid",
        "is_from_webapp",
        "sender_device",
        "sender_web_id",
        "ref_src",
        "ref_url",
        "share_id",
        "feature",
        "pp",
        "ab_channel",
    }
)
_YOUTUBE_KEEP_PARAMS = frozenset({"v", "t", "start", "time_continue"})


def clean_media_url(raw_url: str) -> str:
    """Strip tracking and YouTube playlist params while preserving video IDs and timestamp params."""
    url = raw_url.strip()
    parsed = urlsplit(url)
    host = (parsed.hostname or "").lower().removeprefix("www.").removeprefix("m.")
    qsl = parse_qsl(parsed.query, keep_blank_values=False)

    if host in ("youtu.be", "youtube.com", "music.youtube.com"):
        is_watch = host != "youtu.be" and parsed.path == "/watch"
        kept = [
            (k, v)
            for k, v in qsl
            if (k in _YOUTUBE_KEEP_PARAMS and (k != "v" or is_watch))
        ]
    else:
        kept = [
            (k, v)
            for k, v in qsl
            if not (k.lower().startswith("utm_") or k.lower() in _TRACKING_PARAMS)
        ]

    new_query = urlencode(kept, doseq=True)
    return urlunsplit((parsed.scheme, parsed.netloc, parsed.path, new_query, parsed.fragment))


class _NoRedirectHandler(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def _resolve_known_shortlink(url: str, max_hops: int = 3) -> str:
    """Safely expand known mobile shortlink domains (on.soundcloud.com, redd.it, fb.watch) with SSRF checks on every hop."""
    current = url
    opener = urllib.request.build_opener(_NoRedirectHandler())
    for _ in range(max_hops):
        host = (urlsplit(current).hostname or "").lower()
        if host not in _SAFE_SHORTLINK_HOSTS:
            break
        req = urllib.request.Request(
            current,
            method="HEAD",
            headers={"User-Agent": "Mozilla/5.0"},
        )
        location = None
        try:
            with opener.open(req, timeout=8) as resp:
                location = resp.headers.get("Location")
        except urllib.error.HTTPError as err:
            if 300 <= err.code < 400:
                location = err.headers.get("Location")
            elif err.code == 405:
                # Some shorteners reject HEAD; retry GET without reading body
                req_get = urllib.request.Request(current, method="GET", headers={"User-Agent": "Mozilla/5.0"})
                try:
                    with opener.open(req_get, timeout=8) as resp:
                        location = resp.headers.get("Location")
                except urllib.error.HTTPError as err2:
                    if 300 <= err2.code < 400:
                        location = err2.headers.get("Location")
                except Exception:
                    break
            else:
                break
        except Exception:
            break
        if not location:
            break
        next_url = urljoin(current, location.strip())
        current = validate_public_url(next_url, resolve_dns=True)
    return current


def validate_public_url(raw_url: str, *, resolve_dns: bool = True) -> str:
    """Strictly validate an http(s) URL and block SSRF targets (loopback, private, link-local, metadata, CGNAT)."""
    if not isinstance(raw_url, str):
        raise ValueError("invalid url")
    url = raw_url.strip()
    if not url or len(url) > MAX_URL_LENGTH:
        raise ValueError("please enter a valid http:// or https:// url")
    if any(ord(ch) < 0x20 or ord(ch) == 0x7F for ch in url):
        raise ValueError("url contains invalid control characters")

    parsed = urlsplit(url)
    if parsed.scheme.lower() not in ("http", "https"):
        raise ValueError("only http:// and https:// urls are supported")
    if parsed.username is not None or parsed.password is not None:
        raise ValueError("urls with embedded credentials are not allowed")

    host = (parsed.hostname or "").strip().rstrip(".").lower()
    if not host:
        raise ValueError("please enter a valid http:// or https:// url")

    # Validate explicit port if present
    try:
        port = parsed.port
    except ValueError:
        raise ValueError("url contains an invalid port") from None
    if port is not None and not (1 <= port <= 65535):
        raise ValueError("url contains an invalid port")

    if host in ("localhost", "localhost.localdomain") or host.endswith((".localhost", ".local", ".internal")):
        raise ValueError("private or local urls are not allowed")

    # Literal IP check (catches IPv4, IPv6, and IPv4-mapped IPv6 before DNS)
    try:
        ip_obj = ipaddress.ip_address(host)
    except ValueError:
        ip_obj = None

    if ip_obj is not None:
        if not _is_public_ip(ip_obj):
            raise ValueError("private or local ip addresses are not allowed")
        return url

    if _looks_like_obfuscated_ip(host):
        raise ValueError("non-standard numeric ip urls are not allowed")

    if resolve_dns:
        target_port = port or (443 if parsed.scheme.lower() == "https" else 80)
        try:
            infos = socket.getaddrinfo(host, target_port, type=socket.SOCK_STREAM)
        except OSError:
            raise ValueError("could not resolve url hostname") from None
        if not infos:
            raise ValueError("could not resolve url hostname")
        for info in infos:
            ip_str = info[4][0]
            try:
                resolved = ipaddress.ip_address(ip_str)
            except ValueError:
                raise ValueError("invalid resolved address") from None
            if not _is_public_ip(resolved):
                raise ValueError("url resolves to a private or restricted address")

    return url


def _sanitize_ffmpeg_headers(http_headers: dict[str, str] | None) -> str:
    """Validate and format HTTP headers for ffmpeg -headers, preventing CRLF or header injection."""
    if not http_headers:
        return ""
    lines: list[str] = []
    for raw_k, raw_v in http_headers.items():
        if len(lines) >= 16:
            break
        k = str(raw_k or "").strip()
        v = str(raw_v or "").strip()
        if not k or not v:
            continue
        if not _HEADER_NAME_RE.match(k):
            continue
        if k.lower() in _BLOCKED_HEADERS:
            continue
        if len(v) > 2048 or any(ch in v for ch in ("\r", "\n", "\x00")):
            continue
        lines.append(f"{k}: {v}\r\n")
    return "".join(lines)


def _subprocess_env() -> dict[str, str]:
    """Return subprocess environment stripped of ENDPOINT_PROXY / ambient proxy vars."""
    return {k: v for k, v in os.environ.items() if k not in _STRIPPED_PROXY_ENV_KEYS}


def _get_public_extractors() -> str:
    raw = os.environ.get("AUDENTIFY_YTDLP_EXTRACTORS", "").strip()
    if not raw:
        return DEFAULT_PUBLIC_EXTRACTORS
    tokens = [t.strip() for t in raw.split(",") if t.strip()]
    safe = [t for t in tokens if _EXTRACTOR_TOKEN_RE.match(t) and t.lower() not in ("generic", "default", "all")]
    return ",".join(safe) if safe else DEFAULT_PUBLIC_EXTRACTORS


def _validate_ytdlp_proxy(raw_proxy: str) -> str:
    cleaned = raw_proxy.strip()
    if not cleaned:
        return ""
    if any(ch.isspace() or ord(ch) < 0x20 or ord(ch) == 0x7F for ch in cleaned):
        raise ValueError("AUDENTIFY_YTDLP_PROXY contains invalid whitespace or control characters")
    parsed = urlsplit(cleaned)
    if parsed.scheme.lower() not in ALLOWED_PROXY_SCHEMES or not parsed.hostname:
        raise ValueError("AUDENTIFY_YTDLP_PROXY has an invalid proxy url")
    return cleaned


def _classify_public_ytdlp_error(raw_msg: str) -> str | None:
    """Map known yt-dlp platform errors to clean, safe user-facing messages (never reflects raw stderr)."""
    low = (raw_msg or "").lower()
    if "no suitable extractor found" in low:
        return "unsupported site url on the public instance"
    if any(k in low for k in ("private video", "video is private", "private account", "members-only", "subscribers only")):
        return "this media is private or members-only"
    if any(k in low for k in ("not be comfortable", "log in", "login", "sign in", "confirm your age", "age-restricted", "age restricted")):
        return "this media requires login or age verification on the source platform"
    if any(k in low for k in ("available in your country", "blocked it in your country", "geo-restricted", "geo restricted", "not available in this country")):
        return "this media is geo-blocked in the server's region"
    if any(k in low for k in ("drm", "widevine")):
        return "this media is DRM-protected and cannot be fetched"
    if any(k in low for k in ("live event", "premieres in", "this live stream")):
        return "live streams and upcoming premieres are not supported"
    if any(k in low for k in ("too many requests", "http error 429", "rate-limit", "rate limit")):
        return "source platform rate-limited the request — try again later"
    if any(k in low for k in ("video unavailable", "has been removed", "no longer available", "does not exist", "http error 404", "been deleted")):
        return "this media is unavailable or has been removed"
    return None


def _ytdlp_hardened_args(
    stack: ExitStack,
    *,
    public_mode: bool,
    allow_download: bool = False,
) -> list[str]:
    args: list[str] = [
        "--ignore-config",
        "--no-cache-dir",
        "--no-playlist",
        "--playlist-items", "1",
        "--socket-timeout", "15",
        "--no-warnings",
        "--no-write-subs",
        "--no-write-thumbnail",
        "--no-write-info-json",
        "--no-write-description",
        "--no-write-comments",
    ]
    if allow_download:
        args += [
            "--max-downloads", "1",
            "--max-filesize", "50M",
            "--downloader-args", "ffmpeg_i:-protocol_whitelist http,https,tcp,tls,crypto -rw_timeout 15000000",
        ]
    if public_mode:
        args += ["--ies", _get_public_extractors()]
    if shutil.which("deno") is None and shutil.which("node") is not None:
        args += ["--js-runtimes", "node"]

    proxy = _validate_ytdlp_proxy(os.environ.get("AUDENTIFY_YTDLP_PROXY", ""))
    if proxy:
        # Pass proxy via 0600 temp config file so credentials stay out of process argv / ps
        cfg_f = stack.enter_context(tempfile.NamedTemporaryFile(mode="w", suffix=".ytdlp.cfg", encoding="utf-8"))
        os.chmod(cfg_f.name, 0o600)
        cfg_f.write(f"--proxy {shlex.quote(proxy)}\n")
        cfg_f.flush()
        args += ["--config-locations", cfg_f.name]

    cookies = os.environ.get("AUDENTIFY_YTDLP_COOKIES", "").strip()
    if cookies and Path(cookies).is_file():
        args += ["--cookies", cookies]

    # Always place --no-exec LAST so nothing in any config file can ever enable --exec
    args.append("--no-exec")
    return args


def _parse_time_token(token: str) -> float:
    token = token.strip().lower()
    if not token:
        return 0.0
    if re.fullmatch(r"\d+(?:\.\d+)?", token):
        return float(token)
    m = re.fullmatch(r"(?:(\d+)h)?(?:(\d+)m)?(?:(\d+(?:\.\d+)?)s?)?", token)
    if m and any(m.groups()):
        h = float(m.group(1) or 0)
        mi = float(m.group(2) or 0)
        s = float(m.group(3) or 0)
        return h * 3600 + mi * 60 + s
    return 0.0


def parse_url_timestamp(url: str) -> float:
    """Extract start timestamp in seconds from common URL query/fragment params (?t=, ?start=, #t=)."""
    try:
        parsed = urlparse(url)
    except Exception:
        return 0.0
    qs = parse_qs(parsed.query)
    for key in ("t", "start", "time_continue"):
        if key in qs and qs[key]:
            val = _parse_time_token(qs[key][0])
            if val > 0:
                return val
    if parsed.fragment:
        frag = parsed.fragment
        if frag.startswith("t="):
            val = _parse_time_token(frag[2:])
            if val > 0:
                return val
        fqs = parse_qs(frag)
        if "t" in fqs and fqs["t"]:
            val = _parse_time_token(fqs["t"][0])
            if val > 0:
                return val
    return 0.0


def _pick_youtube_hls_audio(formats: list[dict]) -> tuple[str | None, dict[str, str], str]:
    """Pick the best default/original audio-only HLS (m3u8_native) format from yt-dlp formats."""
    best: tuple[tuple[int, int, float], dict] | None = None
    for fmt in formats:
        if not isinstance(fmt, dict):
            continue
        url = fmt.get("url")
        proto = str(fmt.get("protocol") or "")
        if not url or proto not in ("m3u8", "m3u8_native"):
            continue
        if fmt.get("vcodec") != "none":
            continue
        note = str(fmt.get("format_note") or "").lower()
        fid = str(fmt.get("format_id") or "")
        lang_pref = fmt.get("language_preference")
        if "original" in note:
            track_rank = 3
        elif "default" in note:
            track_rank = 2
        elif isinstance(lang_pref, (int, float)) and lang_pref > 0:
            track_rank = 1
        else:
            track_rank = 0
        high_rank = 1 if ("high" in note or fid == "234" or fid.startswith("234-")) else 0
        br = float(fmt.get("abr") or fmt.get("tbr") or 0.0)
        score = (track_rank, high_rank, br)
        if best is None or score > best[0]:
            best = (score, fmt)

    if best is None:
        return None, {}, ""
    fmt = best[1]
    hdrs = {str(k): str(v) for k, v in (fmt.get("http_headers") or {}).items()}
    return str(fmt["url"]), hdrs, str(fmt.get("protocol") or "")


@dataclass
class UrlSession:
    url_id: str
    source_url: str
    webpage_url: str
    title: str
    uploader: str | None
    extractor: str
    duration: float | None
    thumbnail: str | None
    is_live: bool
    chapters: list[dict]
    initial_start: float
    audio_url: str | None
    http_headers: dict[str, str]
    protocol: str
    ready_at: float
    hls_audio_url: str | None = None
    hls_http_headers: dict[str, str] = field(default_factory=dict)
    hls_protocol: str = ""
    owner_ip: str = ""
    created_at: float = field(default_factory=time.time)
    last_used: float = field(default_factory=time.time)
    preview_cache: dict[tuple[float, float], bytes] = field(default_factory=dict)

    def to_public_dict(self) -> dict:
        return {
            "url_id": self.url_id,
            "source_url": self.source_url,
            "webpage_url": self.webpage_url,
            "title": self.title,
            "uploader": self.uploader,
            "extractor": self.extractor,
            "duration": self.duration,
            "thumbnail": self.thumbnail,
            "is_live": self.is_live,
            "chapters": self.chapters,
            "initial_start": self.initial_start,
        }


class UrlMediaStore:
    """Probes URLs once via yt-dlp and fetches arbitrary timestamp slices fast."""

    def __init__(
        self,
        max_sessions: int = 48,
        ttl_seconds: float = 1200.0,
        public_mode: bool = False,
    ) -> None:
        self.public_mode = public_mode
        self.max_sessions = min(max_sessions, 24) if public_mode else max_sessions
        self.max_preview_cache = 3 if public_mode else 6
        self.ttl_seconds = ttl_seconds
        self._lock = threading.Lock()
        self._sessions: dict[str, UrlSession] = {}

    def _safe_extracted_url(self, candidate: str | None) -> str | None:
        if not candidate or not isinstance(candidate, str):
            return None
        try:
            return validate_public_url(candidate, resolve_dns=True)
        except ValueError:
            return None

    def probe(self, raw_url: str, timeout: int = 35, *, owner_ip: str = "") -> UrlSession:
        if not yt_dlp_available() or not ffmpeg_available():
            raise RuntimeError("yt-dlp and ffmpeg are required for url mode.")

        url = validate_public_url(raw_url, resolve_dns=True)
        url = _resolve_known_shortlink(url)
        url = clean_media_url(url)
        self.cleanup_expired()

        with ExitStack() as stack:
            cmd = [
                "yt-dlp",
                "-f", "bestaudio/best",
                "--dump-single-json",
                "--skip-download",
                *_ytdlp_hardened_args(stack, public_mode=self.public_mode, allow_download=False),
                "--",
                url,
            ]
            res = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout, env=_subprocess_env())
        if res.returncode != 0:
            err = (res.stderr or res.stdout or "").strip().splitlines()
            msg = err[-1] if err else "yt-dlp failed to inspect url"
            if self.public_mode:
                friendly = _classify_public_ytdlp_error(msg)
                if friendly:
                    raise ValueError(friendly)
            raise RuntimeError(msg)

        data = json.loads(res.stdout)
        if data.get("_type") == "playlist" and data.get("entries"):
            data = data["entries"][0]

        is_live = bool(data.get("is_live"))
        if is_live and self.public_mode:
            raise ValueError("live streams are not supported on the public instance")

        duration = None
        if data.get("duration") is not None:
            try:
                duration = round(float(data["duration"]), 2)
            except (TypeError, ValueError):
                pass

        extractor = str(data.get("extractor_key") or data.get("extractor") or "web")
        chapters_raw = data.get("chapters") or []
        chapters = []
        for ch in chapters_raw[:120]:
            if isinstance(ch, dict) and ch.get("start_time") is not None:
                chapters.append(
                    {
                        "title": str(ch.get("title") or "").strip(),
                        "start_time": float(ch["start_time"]),
                        "end_time": float(ch["end_time"]) if ch.get("end_time") is not None else None,
                    }
                )

        initial_start = parse_url_timestamp(url)
        if duration is not None and initial_start >= duration:
            initial_start = max(0.0, duration - 15.0)

        is_youtube = "youtube" in extractor.lower()
        ready_at = time.monotonic() + (6.2 if is_youtube else 0.0)

        audio_url = data.get("url")
        http_headers = data.get("http_headers") or {}
        protocol = str(data.get("protocol") or "")

        if not audio_url and isinstance(data.get("requested_formats"), list):
            for fmt in data["requested_formats"]:
                if fmt.get("acodec") not in (None, "none") and fmt.get("url"):
                    audio_url = fmt["url"]
                    http_headers = fmt.get("http_headers") or http_headers
                    protocol = str(fmt.get("protocol") or protocol)
                    break

        hls_audio_url: str | None = None
        hls_http_headers: dict[str, str] = {}
        hls_protocol = ""
        if is_youtube and isinstance(data.get("formats"), list):
            hls_audio_url, hls_http_headers, hls_protocol = _pick_youtube_hls_audio(data["formats"])

        # Re-validate all extracted remote URLs so redirects / page metadata can never pivot to internal IPs
        safe_audio_url = self._safe_extracted_url(audio_url)
        safe_hls_url = self._safe_extracted_url(hls_audio_url)
        safe_webpage_url = self._safe_extracted_url(data.get("webpage_url")) or url
        raw_thumb = data.get("thumbnail")
        safe_thumb = raw_thumb if (isinstance(raw_thumb, str) and raw_thumb.startswith(("https://", "http://"))) else None

        session = UrlSession(
            url_id=secrets.token_hex(16),
            source_url=url,
            webpage_url=safe_webpage_url,
            title=str(data.get("title") or url),
            uploader=data.get("uploader") or data.get("channel") or data.get("creator"),
            extractor=extractor,
            duration=duration,
            thumbnail=safe_thumb,
            is_live=is_live,
            chapters=chapters,
            initial_start=initial_start,
            audio_url=safe_audio_url,
            http_headers={str(k): str(v) for k, v in http_headers.items()},
            protocol=protocol,
            ready_at=ready_at,
            hls_audio_url=safe_hls_url,
            hls_http_headers=hls_http_headers,
            hls_protocol=hls_protocol,
            owner_ip=owner_ip if self.public_mode else "",
        )

        with self._lock:
            self._sessions[session.url_id] = session
            while len(self._sessions) > self.max_sessions:
                oldest = sorted(self._sessions.values(), key=lambda s: s.last_used)[0]
                self._sessions.pop(oldest.url_id, None)

        return session

    def get(self, url_id: str, *, owner_ip: str = "") -> UrlSession | None:
        now = time.time()
        with self._lock:
            sess = self._sessions.get(url_id)
            if sess is None:
                return None
            if now - sess.last_used > self.ttl_seconds:
                self._sessions.pop(url_id, None)
                return None
            if self.public_mode and sess.owner_ip and owner_ip != sess.owner_ip:
                return None
            sess.last_used = now
            return sess

    def cleanup_expired(self) -> int:
        now = time.time()
        removed = 0
        with self._lock:
            for uid, sess in list(self._sessions.items()):
                if now - sess.last_used > self.ttl_seconds:
                    self._sessions.pop(uid, None)
                    removed += 1
        return removed

    def _run_ffmpeg_url(
        self,
        media_url: str,
        http_headers: dict[str, str],
        start: float,
        duration: float,
        bitrate: str,
        sample_rate: int,
        channels: int,
        timeout: int,
    ) -> bytes | None:
        try:
            safe_url = validate_public_url(media_url, resolve_dns=True)
        except ValueError:
            return None

        hdr_str = _sanitize_ffmpeg_headers(http_headers)
        cmd = [
            "ffmpeg",
            "-v", "error",
            "-protocol_whitelist", "http,https,tcp,tls,crypto",
            "-rw_timeout", "15000000",
        ]
        if hdr_str:
            cmd += ["-headers", hdr_str]
        if start > 0:
            cmd += ["-ss", str(start)]
        cmd += [
            "-i", safe_url,
            "-t", str(duration),
            "-vn",
            "-ac", str(channels),
            "-ar", str(sample_rate),
            "-c:a", "libopus",
            "-b:a", bitrate,
            "-application", "audio",
            "-f", "ogg",
            "pipe:1",
        ]
        try:
            res = subprocess.run(cmd, capture_output=True, timeout=timeout, env=_subprocess_env())
        except subprocess.TimeoutExpired:
            return None
        if res.returncode == 0 and len(res.stdout) > 256:
            return res.stdout
        return None

    def _ffmpeg_direct_fetch(
        self,
        sess: UrlSession,
        start: float,
        duration: float,
        bitrate: str,
        sample_rate: int,
        channels: int,
        timeout: int = 35,
    ) -> bytes | None:
        if sess.is_live:
            return None
        # If an outbound proxy is configured for yt-dlp, let yt-dlp handle downloads consistently
        if os.environ.get("AUDENTIFY_YTDLP_PROXY", "").strip():
            return None

        # Tier 1: YouTube audio-only HLS (m3u8_native) — fast, unthrottled, no cooldown sleep.
        if sess.hls_audio_url:
            hls_timeout = min(timeout, max(12, int(duration * 0.35) + 10))
            hls_data = self._run_ffmpeg_url(
                sess.hls_audio_url,
                sess.hls_http_headers,
                start=start,
                duration=duration,
                bitrate=bitrate,
                sample_rate=sample_rate,
                channels=channels,
                timeout=hls_timeout,
            )
            if hls_data is not None:
                return hls_data

        # Tier 2: Direct HTTP/HTTPS/HLS stream from yt-dlp's selected bestaudio format.
        if not sess.audio_url:
            return None
        if sess.protocol and sess.protocol not in ("https", "http", "m3u8", "m3u8_native"):
            return None

        if sess.protocol not in ("m3u8", "m3u8_native"):
            wait = sess.ready_at - time.monotonic()
            if 0 < wait <= 7.0:
                time.sleep(wait)

        return self._run_ffmpeg_url(
            sess.audio_url,
            sess.http_headers,
            start=start,
            duration=duration,
            bitrate=bitrate,
            sample_rate=sample_rate,
            channels=channels,
            timeout=timeout,
        )

    def _ytdlp_section_fetch(
        self,
        sess: UrlSession,
        start: float,
        duration: float,
        bitrate: str,
        sample_rate: int,
        channels: int,
        timeout: int = 60,
    ) -> bytes:
        if sess.is_live and self.public_mode:
            raise ValueError("live streams are not supported on the public instance")

        target_url = self._safe_extracted_url(sess.webpage_url) or validate_public_url(sess.source_url, resolve_dns=True)

        with tempfile.TemporaryDirectory(prefix="audentify-ytdl-") as tmpdir:
            tmp_path = Path(tmpdir)
            out_tpl = str(tmp_path / "clip.%(ext)s")
            end = start + duration
            with ExitStack() as stack:
                cmd = [
                    "yt-dlp",
                    "-f", "bestaudio/best",
                    *_ytdlp_hardened_args(stack, public_mode=self.public_mode, allow_download=True),
                    "-o", out_tpl,
                ]
                if not sess.is_live:
                    cmd += ["--download-sections", f"*{start:.2f}-{end:.2f}"]
                cmd += ["--", target_url]

                res = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout, env=_subprocess_env())
            files = [p for p in tmp_path.iterdir() if p.is_file() and not p.name.endswith(".part")]
            if res.returncode != 0 or not files:
                err = (res.stderr or res.stdout or "").strip().splitlines()
                msg = err[-1] if err else "failed to download audio section from url."
                if self.public_mode:
                    friendly = _classify_public_ytdlp_error(msg)
                    if friendly:
                        raise ValueError(friendly)
                raise RuntimeError(msg)

            downloaded = files[0]
            if channels == 1 and sample_rate == 16000 and bitrate == "32k":
                return encode_file_to_ogg_opus(downloaded, start=0.0, duration=duration)

            fcmd = [
                "ffmpeg", "-v", "error",
                "-protocol_whitelist", "file,pipe",
                "-i", str(downloaded),
                "-t", str(duration),
                "-vn",
                "-ac", str(channels),
                "-ar", str(sample_rate),
                "-c:a", "libopus",
                "-b:a", bitrate,
                "-application", "audio",
                "-f", "ogg",
                "pipe:1",
            ]
            fres = subprocess.run(fcmd, capture_output=True, timeout=30, env=_subprocess_env())
            if fres.returncode != 0:
                raise RuntimeError(f"ffmpeg failed on downloaded clip: {fres.stderr.decode(errors='replace').strip()}")
            return fres.stdout

    def fetch_region_ogg_opus(
        self,
        url_id: str,
        start: float = 0.0,
        duration: float = 15.0,
        *,
        owner_ip: str = "",
    ) -> bytes:
        sess = self.get(url_id, owner_ip=owner_ip)
        if sess is None:
            raise KeyError("url session expired — please load the url again.")
        start = max(0.0, start)
        duration = max(2.0, min(30.0, duration))

        data = self._ffmpeg_direct_fetch(sess, start, duration, bitrate="32k", sample_rate=16000, channels=1)
        if data is not None:
            return data
        return self._ytdlp_section_fetch(sess, start, duration, bitrate="32k", sample_rate=16000, channels=1)

    def fetch_region_preview_ogg(
        self,
        url_id: str,
        start: float = 0.0,
        duration: float = 15.0,
        *,
        owner_ip: str = "",
    ) -> bytes:
        sess = self.get(url_id, owner_ip=owner_ip)
        if sess is None:
            raise KeyError("url session expired — please load the url again.")
        start = round(max(0.0, start), 1)
        duration = round(max(2.0, min(30.0, duration)), 1)
        key = (start, duration)
        if key in sess.preview_cache:
            return sess.preview_cache[key]

        data = self._ffmpeg_direct_fetch(sess, start, duration, bitrate="96k", sample_rate=48000, channels=2)
        if data is None:
            data = self._ytdlp_section_fetch(sess, start, duration, bitrate="96k", sample_rate=48000, channels=2)

        while len(sess.preview_cache) >= self.max_preview_cache:
            sess.preview_cache.pop(next(iter(sess.preview_cache)))
        sess.preview_cache[key] = data
        return data

    def fetch_region_analysis_ogg(
        self,
        url_id: str,
        start: float = 0.0,
        duration: float = 90.0,
        *,
        owner_ip: str = "",
    ) -> tuple[bytes, float, float]:
        """Fetch a single mono 16 kHz Ogg Opus window (up to 90s) for client-side Deep Search."""
        sess = self.get(url_id, owner_ip=owner_ip)
        if sess is None:
            raise KeyError("url session expired — please load the url again.")
        duration = round(max(5.0, min(90.0, duration)), 2)
        start = round(max(0.0, start), 2)
        if sess.duration is not None and sess.duration > 0:
            if start >= sess.duration:
                start = max(0.0, round(sess.duration - duration, 2))
            duration = round(min(duration, max(1.0, sess.duration - start)), 2)

        data = self._ffmpeg_direct_fetch(
            sess,
            start,
            duration,
            bitrate="48k",
            sample_rate=16000,
            channels=1,
            timeout=50,
        )
        if data is None:
            data = self._ytdlp_section_fetch(
                sess,
                start,
                duration,
                bitrate="48k",
                sample_rate=16000,
                channels=1,
                timeout=75,
            )
        return data, start, duration
