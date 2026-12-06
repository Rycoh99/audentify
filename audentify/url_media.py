"""URL media probing and fast region extraction powered by yt-dlp + ffmpeg."""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import tempfile
import threading
import time
import uuid
from dataclasses import dataclass, field
from pathlib import Path
from urllib.parse import parse_qs, urlparse

from .audio import encode_file_to_ogg_opus


def yt_dlp_available() -> bool:
    return shutil.which("yt-dlp") is not None


def _ytdlp_extra_args() -> list[str]:
    args: list[str] = []
    proxy = os.environ.get("AUDENTIFY_YTDLP_PROXY", "").strip()
    if proxy:
        args += ["--proxy", proxy]
    cookies = os.environ.get("AUDENTIFY_YTDLP_COOKIES", "").strip()
    if cookies and Path(cookies).is_file():
        args += ["--cookies", cookies]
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

    def __init__(self, max_sessions: int = 48, ttl_seconds: float = 1200.0) -> None:
        self.max_sessions = max_sessions
        self.ttl_seconds = ttl_seconds
        self._lock = threading.Lock()
        self._sessions: dict[str, UrlSession] = {}

    def probe(self, raw_url: str, timeout: int = 35) -> UrlSession:
        if not yt_dlp_available():
            raise RuntimeError("yt-dlp is not installed on this server.")

        url = raw_url.strip()
        parsed = urlparse(url)
        if parsed.scheme not in ("http", "https") or not parsed.netloc:
            raise ValueError("please enter a valid http:// or https:// url.")

        self.cleanup_expired()

        cmd = [
            "yt-dlp",
            "--no-playlist",
            "-f", "bestaudio/best",
            "--dump-single-json",
            "--no-warnings",
            "--skip-download",
            *_ytdlp_extra_args(),
            "--",
            url,
        ]
        res = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)
        if res.returncode != 0:
            err = (res.stderr or res.stdout or "").strip().splitlines()
            msg = err[-1] if err else "yt-dlp failed to inspect url"
            raise RuntimeError(msg)

        data = json.loads(res.stdout)
        if data.get("_type") == "playlist" and data.get("entries"):
            data = data["entries"][0]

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

        session = UrlSession(
            url_id=uuid.uuid4().hex[:16],
            source_url=url,
            webpage_url=str(data.get("webpage_url") or url),
            title=str(data.get("title") or url),
            uploader=data.get("uploader") or data.get("channel") or data.get("creator"),
            extractor=extractor,
            duration=duration,
            thumbnail=data.get("thumbnail"),
            is_live=bool(data.get("is_live")),
            chapters=chapters,
            initial_start=initial_start,
            audio_url=audio_url,
            http_headers={str(k): str(v) for k, v in http_headers.items()},
            protocol=protocol,
            ready_at=ready_at,
            hls_audio_url=hls_audio_url,
            hls_http_headers=hls_http_headers,
            hls_protocol=hls_protocol,
        )

        with self._lock:
            self._sessions[session.url_id] = session
            while len(self._sessions) > self.max_sessions:
                oldest = sorted(self._sessions.values(), key=lambda s: s.last_used)[0]
                self._sessions.pop(oldest.url_id, None)

        return session

    def get(self, url_id: str) -> UrlSession | None:
        now = time.time()
        with self._lock:
            sess = self._sessions.get(url_id)
            if sess is None:
                return None
            if now - sess.last_used > self.ttl_seconds:
                self._sessions.pop(url_id, None)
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
        hdr_str = "".join(f"{k}: {v}\r\n" for k, v in http_headers.items())
        cmd = ["ffmpeg", "-v", "error"]
        if hdr_str:
            cmd += ["-headers", hdr_str]
        if start > 0:
            cmd += ["-ss", str(start)]
        cmd += [
            "-i", media_url,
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
            res = subprocess.run(cmd, capture_output=True, timeout=timeout)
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
            hls_data = self._run_ffmpeg_url(
                sess.hls_audio_url,
                sess.hls_http_headers,
                start=start,
                duration=duration,
                bitrate=bitrate,
                sample_rate=sample_rate,
                channels=channels,
                timeout=min(12, timeout),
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
        with tempfile.TemporaryDirectory(prefix="audentify-ytdl-") as tmpdir:
            tmp_path = Path(tmpdir)
            out_tpl = str(tmp_path / "clip.%(ext)s")
            end = start + duration
            cmd = [
                "yt-dlp",
                "--no-playlist",
                "-f", "bestaudio/best",
                "--no-warnings",
                *_ytdlp_extra_args(),
                "-o", out_tpl,
            ]
            if not sess.is_live:
                cmd += ["--download-sections", f"*{start:.2f}-{end:.2f}"]
            cmd += ["--", sess.webpage_url]

            res = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)
            files = [p for p in tmp_path.iterdir() if p.is_file() and not p.name.endswith(".part")]
            if res.returncode != 0 or not files:
                err = (res.stderr or res.stdout or "").strip().splitlines()
                raise RuntimeError(err[-1] if err else "failed to download audio section from url.")

            downloaded = files[0]
            if channels == 1 and sample_rate == 16000 and bitrate == "32k":
                return encode_file_to_ogg_opus(downloaded, start=0.0, duration=duration)

            fcmd = [
                "ffmpeg", "-v", "error",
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
            fres = subprocess.run(fcmd, capture_output=True, timeout=30)
            if fres.returncode != 0:
                raise RuntimeError(f"ffmpeg failed on downloaded clip: {fres.stderr.decode(errors='replace').strip()}")
            return fres.stdout

    def fetch_region_ogg_opus(self, url_id: str, start: float = 0.0, duration: float = 15.0) -> bytes:
        sess = self.get(url_id)
        if sess is None:
            raise KeyError("url session expired — please load the url again.")
        start = max(0.0, start)
        duration = max(2.0, min(30.0, duration))

        data = self._ffmpeg_direct_fetch(sess, start, duration, bitrate="32k", sample_rate=16000, channels=1)
        if data is not None:
            return data
        return self._ytdlp_section_fetch(sess, start, duration, bitrate="32k", sample_rate=16000, channels=1)

    def fetch_region_preview_ogg(self, url_id: str, start: float = 0.0, duration: float = 15.0) -> bytes:
        sess = self.get(url_id)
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

        if len(sess.preview_cache) >= 6:
            sess.preview_cache.pop(next(iter(sess.preview_cache)))
        sess.preview_cache[key] = data
        return data
