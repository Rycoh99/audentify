"""Recognizer abstraction and Google Sound Search (S3Bidi) implementation"""

from __future__ import annotations

import os
import struct
import subprocess
import tempfile
import time
import zlib
from abc import ABC, abstractmethod
from contextlib import ExitStack
from dataclasses import asdict, dataclass
from pathlib import Path
from urllib.parse import urlsplit

ALLOWED_PROXY_SCHEMES = ("http", "https", "socks4", "socks4a", "socks5", "socks5h")

MAX_DECOMPRESSED_FRAME_BYTES = 4 * 1024 * 1024
TRANSIENT_GRPC_STATUSES = frozenset({4, 8, 13, 14})
SHORT_CLIP_NO_RETRY_S = 2.5
SHORT_CLIP_HINT_S = 3.5

ENDPOINT = (
    "https://speechs3proto2-pa.googleapis.com/"
    "speech.s3.S3StubbyClientConnectorService/S3Bidi"
)

# Public Google App (GSA) identifiers required by the S3Bidi endpoint
# No OAuth token, Google account, or device ID is required
DEFAULT_HEADERS = {
    "content-type": "application/grpc",
    "te": "trailers",
    "x-goog-api-key": "AIzaSyDbHU30I-v5OpOJm1-uff09-NJbd6I8InU",
    "x-android-package": "com.google.android.googlequicksearchbox",
    "x-android-cert": "58E1C4133F7441EC3D2C270270A14802DA47BA0E",
    "grpc-accept-encoding": "gzip",
}


@dataclass
class TrackMatch:
    artist: str
    title: str
    album: str | None = None
    youtube_id: str | None = None
    youtube_url: str | None = None
    thumbnail_url: str | None = None
    track_offset_ms: int | None = None
    score: float | None = None

    def to_dict(self) -> dict:
        return asdict(self)


@dataclass
class RecognitionResult:
    matches: list[TrackMatch]
    grpc_status: int = 0
    grpc_message: str = ""
    grpc_hint: str | None = None
    backend: str = "google_sound_search"

    @property
    def matched(self) -> bool:
        return len(self.matches) > 0

    def to_dict(self) -> dict:
        out = {
            "matched": self.matched,
            "matches": [m.to_dict() for m in self.matches],
            "grpc_status": self.grpc_status,
            "grpc_message": self.grpc_message,
            "backend": self.backend,
        }
        if self.grpc_hint:
            out["grpc_hint"] = self.grpc_hint
        return out


class Recognizer(ABC):
    """Backend-agnostic music recognizer interface"""

    name: str = "base"

    @abstractmethod
    def recognize_ogg_opus(self, ogg_bytes: bytes, timeout: int = 30) -> RecognitionResult:
        """Recognize music from 16 kHz mono Ogg Opus audio bytes"""

    def recognize_file(
        self,
        audio_path: Path,
        start: float = 0.0,
        duration: float = 15.0,
        audio_track: int | None = None,
        timeout: int = 30,
    ) -> RecognitionResult:
        from .audio import encode_file_to_ogg_opus

        ogg = encode_file_to_ogg_opus(
            audio_path,
            start=start,
            duration=duration,
            audio_track=audio_track,
        )
        return self.recognize_ogg_opus(ogg, timeout=timeout)

    def recognize_audio_bytes(
        self,
        audio_bytes: bytes,
        start: float = 0.0,
        duration: float = 15.0,
        audio_track: int | None = None,
        timeout: int = 30,
    ) -> RecognitionResult:
        from .audio import encode_bytes_to_ogg_opus

        ogg = encode_bytes_to_ogg_opus(
            audio_bytes,
            start=start,
            duration=duration,
            audio_track=audio_track,
        )
        return self.recognize_ogg_opus(ogg, timeout=timeout)



# --- Minimal protobuf wire encoder/decoder ---

def _encode_varint(v: int) -> bytes:
    out = bytearray()
    while True:
        b = v & 0x7F
        v >>= 7
        if v:
            out.append(b | 0x80)
        else:
            out.append(b)
            return bytes(out)


def _read_varint(buf: bytes, idx: int) -> tuple[int, int]:
    res = shift = 0
    buf_len = len(buf)
    while True:
        if idx >= buf_len:
            raise ValueError("truncated protobuf varint")
        if shift >= 70:
            raise ValueError("malformed protobuf varint")
        b = buf[idx]
        idx += 1
        res |= (b & 0x7F) << shift
        shift += 7
        if not (b & 0x80):
            return res, idx


def _pb_varint(field: int, val: int) -> bytes:
    return _encode_varint((field << 3) | 0) + _encode_varint(val)


def _pb_fixed32_float(field: int, val: float) -> bytes:
    return _encode_varint((field << 3) | 5) + struct.pack("<f", val)


def _pb_bytes(field: int, val: bytes) -> bytes:
    return _encode_varint((field << 3) | 2) + _encode_varint(len(val)) + val


def _pb_parse(buf: bytes) -> list[tuple[int, int, bytes | int]]:
    idx = 0
    buf_len = len(buf)
    fields: list[tuple[int, int, bytes | int]] = []
    while idx < buf_len:
        tag, idx = _read_varint(buf, idx)
        fn, wt = tag >> 3, tag & 7
        if wt == 0:
            v, idx = _read_varint(buf, idx)
        elif wt == 1:
            if idx + 8 > buf_len:
                raise ValueError("truncated protobuf fixed64")
            v, idx = buf[idx : idx + 8], idx + 8
        elif wt == 2:
            n, idx = _read_varint(buf, idx)
            if n < 0 or n > buf_len - idx:
                raise ValueError("truncated protobuf length-delimited field")
            v, idx = buf[idx : idx + n], idx + n
        elif wt == 5:
            if idx + 4 > buf_len:
                raise ValueError("truncated protobuf fixed32")
            v, idx = buf[idx : idx + 4], idx + 4
        else:
            raise ValueError(f"Unsupported protobuf wire type {wt}")
        fields.append((fn, wt, v))
    return fields


def _pb_first(fields: list[tuple[int, int, bytes | int]], fn: int, wt: int | None = None):
    for f, w, v in fields:
        if f == fn and (wt is None or w == wt):
            return v
    return None


def _pb_all(fields: list[tuple[int, int, bytes | int]], fn: int, wt: int | None = None):
    return [v for f, w, v in fields if f == fn and (wt is None or w == wt)]


# --- gRPC framing ---

def _grpc_frame(payload: bytes) -> bytes:
    return b"\x00" + struct.pack(">I", len(payload)) + payload


def _decompress_gzip_capped(data: bytes, max_bytes: int = MAX_DECOMPRESSED_FRAME_BYTES) -> bytes:
    decompressor = zlib.decompressobj(16 + zlib.MAX_WBITS)
    out = decompressor.decompress(data, max_bytes + 1)
    if len(out) > max_bytes:
        raise ValueError("compressed gRPC frame exceeds size limit")
    if decompressor.unconsumed_tail:
        raise ValueError("compressed gRPC frame exceeds size limit")
    tail = decompressor.flush()
    if len(out) + len(tail) > max_bytes:
        raise ValueError("compressed gRPC frame exceeds size limit")
    return out + tail


def _parse_grpc_frames(buf: bytes) -> list[bytes]:
    idx = 0
    frames: list[bytes] = []
    while idx + 5 <= len(buf):
        compressed = buf[idx]
        length = struct.unpack(">I", buf[idx + 1 : idx + 5])[0]
        if idx + 5 + length > len(buf):
            break
        body = buf[idx + 5 : idx + 5 + length]
        if compressed == 1:
            body = _decompress_gzip_capped(body)
        frames.append(body)
        idx += 5 + length
    return frames


def build_initial_frame(locale: str = "en-US", country: str = "US") -> bytes:
    """Build S3Request initial metadata frame for sound-search"""
    audio_info = (
        _pb_fixed32_float(2, 16000.0)
        + _pb_varint(3, 10)  # OGG_OPUS
        + _pb_varint(4, 1)   # mono
    )
    ss_inner_1 = (
        _pb_varint(2, 0)
        + _pb_bytes(4, locale.encode("utf-8"))
        + _pb_bytes(7, country.encode("utf-8"))
        + _pb_varint(13, 34)
    )
    ss_inner_2 = _pb_varint(1, 1) + _pb_varint(2, 9)
    ss_config = (
        _pb_bytes(1, ss_inner_1)
        + _pb_bytes(2, ss_inner_2)
        + _pb_varint(3, 0)
        + _pb_bytes(10, b"")
    )
    return (
        _pb_bytes(1, b"sound-search")
        + _pb_varint(2, 1)
        + _pb_bytes(293100, audio_info)
        + _pb_bytes(35351945, ss_config)
    )


def build_s3_request(
    ogg_opus: bytes,
    chunk_size: int = 2048,
    locale: str = "en-US",
    country: str = "US",
) -> bytes:
    out = bytearray()
    out += _grpc_frame(build_initial_frame(locale=locale, country=country))
    for i in range(0, len(ogg_opus), chunk_size):
        audio_chunk = _pb_bytes(1, ogg_opus[i : i + chunk_size])
        out += _grpc_frame(_pb_bytes(293101, audio_chunk))
    out += _grpc_frame(_pb_varint(3, 1))  # end_of_data
    return bytes(out)


def parse_s3_response(resp_bytes: bytes) -> list[TrackMatch]:
    matches: list[TrackMatch] = []
    seen: set[tuple[str, str]] = set()
    for frame in _parse_grpc_frames(resp_bytes):
        top = _pb_parse(frame)
        ext = _pb_first(top, 35351945, 2)
        if not isinstance(ext, bytes):
            continue
        ext_f = _pb_parse(ext)
        container = _pb_first(ext_f, 1, 2)
        if not isinstance(container, bytes):
            continue
        for item_bytes in _pb_all(_pb_parse(container), 1, 2):
            if not isinstance(item_bytes, bytes):
                continue
            item = _pb_parse(item_bytes)
            score_raw = _pb_first(item, 1, 5)
            score = struct.unpack("<f", score_raw)[0] if isinstance(score_raw, bytes) else None

            offset_ms = None
            off_raw = _pb_first(item, 8, 2)
            if isinstance(off_raw, bytes):
                off_start = _pb_first(_pb_parse(off_raw), 1, 0)
                if isinstance(off_start, int):
                    offset_ms = off_start

            meta_raw = _pb_first(item, 3, 2)
            if not isinstance(meta_raw, bytes):
                continue
            meta = _pb_parse(meta_raw)

            def _str(fn: int) -> str | None:
                v = _pb_first(meta, fn, 2)
                if isinstance(v, bytes) and v:
                    return v.decode("utf-8", errors="replace")
                return None

            artist = _str(1) or ""
            title = _str(2) or ""
            if not artist and not title:
                continue
            key = (artist.lower(), title.lower())
            if key in seen:
                continue
            seen.add(key)

            yt_id = _str(22)
            matches.append(
                TrackMatch(
                    artist=artist,
                    title=title,
                    album=_str(3),
                    youtube_id=yt_id,
                    youtube_url=f"https://youtu.be/{yt_id}" if yt_id else None,
                    thumbnail_url=_str(9),
                    track_offset_ms=offset_ms,
                    score=score,
                )
            )
    return matches


def _ogg_opus_duration_seconds(ogg_bytes: bytes) -> float | None:
    """Estimate Ogg Opus duration from page granule positions (48 kHz samples)."""
    if len(ogg_bytes) < 27 or ogg_bytes[:4] != b"OggS":
        return None
    idx = 0
    total_len = len(ogg_bytes)
    pre_skip = 312
    max_granule = 0
    saw_granule = False
    pages = 0
    while idx + 27 <= total_len and pages < 20000:
        if ogg_bytes[idx : idx + 4] != b"OggS":
            break
        n_segs = ogg_bytes[idx + 26]
        seg_start = idx + 27
        seg_end = seg_start + n_segs
        if seg_end > total_len:
            break
        body_len = sum(ogg_bytes[seg_start:seg_end])
        body_end = seg_end + body_len
        if body_end > total_len:
            break
        if pages == 0 and body_len >= 19 and ogg_bytes[seg_end : seg_end + 8] == b"OpusHead":
            pre_skip = struct.unpack_from("<H", ogg_bytes, seg_end + 10)[0]
        granule = struct.unpack_from("<Q", ogg_bytes, idx + 6)[0]
        if granule != 0xFFFFFFFFFFFFFFFF and granule > 0:
            saw_granule = True
            if granule > max_granule:
                max_granule = granule
        idx = body_end
        pages += 1
    if not saw_granule:
        return None
    return max(0.0, (max_granule - pre_skip) / 48000.0)


def format_grpc_hint(grpc_status: int, grpc_message: str = "", clip_s: float | None = None) -> str:
    """Return a clean user-facing hint for a non-zero Google S3 gRPC status."""
    if grpc_status == 13:
        if clip_s is not None and clip_s < SHORT_CLIP_HINT_S:
            return "audio clip may be too short for recognition — try selecting at least 5–8 seconds of audio"
        return "recognition service returned an internal error — please try again or use a slightly longer clip"
    if grpc_status in (4, 14):
        return "recognition service is temporarily unavailable — please try again"
    if grpc_status == 8:
        return "recognition service is busy — please try again in a moment"
    suffix = f": {grpc_message}" if grpc_message else ""
    return f"Google Sound Search error {grpc_status}{suffix}"


def _validate_proxy_url(proxy: str | None) -> str | None:
    if not proxy:
        return None
    cleaned = proxy.strip()
    if not cleaned:
        return None
    if any(ch.isspace() or ord(ch) < 0x20 or ord(ch) == 0x7F for ch in cleaned):
        raise ValueError("ENDPOINT_PROXY contains invalid whitespace or control characters")
    parsed = urlsplit(cleaned)
    if parsed.scheme.lower() not in ALLOWED_PROXY_SCHEMES or not parsed.hostname:
        raise ValueError(
            f"ENDPOINT_PROXY must use one of {', '.join(ALLOWED_PROXY_SCHEMES)}:// with a valid host"
        )
    return cleaned


def format_proxy_for_log(proxy: str | None) -> str:
    """Return scheme://host:port with any credentials stripped, safe for startup logs."""
    if not proxy:
        return ""
    parsed = urlsplit(proxy)
    host = parsed.hostname or ""
    if ":" in host and not host.startswith("["):
        host = f"[{host}]"
    port = f":{parsed.port}" if parsed.port else ""
    return f"{parsed.scheme}://{host}{port}"


def _redact_proxy_error(err: str, proxy: str | None) -> str:
    if not proxy or not err:
        return err
    safe = format_proxy_for_log(proxy) or "<proxy>"
    out = err.replace(proxy, safe)
    parsed = urlsplit(proxy)
    if parsed.password:
        out = out.replace(parsed.password, "***")
    if parsed.username:
        out = out.replace(f"{parsed.username}:***@", "")
        out = out.replace(f"{parsed.username}@", "")
    return out


class GoogleSoundSearchRecognizer(Recognizer):
    """Calls Google's S3Bidi gRPC endpoint via curl --http2"""

    name = "google_sound_search"

    def __init__(
        self,
        endpoint: str = ENDPOINT,
        headers: dict[str, str] | None = None,
        locale: str = "en-US",
        country: str = "US",
        proxy: str | None = None,
    ) -> None:
        self.endpoint = endpoint
        self.headers = dict(headers or DEFAULT_HEADERS)
        self.locale = locale
        self.country = country
        raw_proxy = proxy if proxy is not None else (
            os.environ.get("ENDPOINT_PROXY") or os.environ.get("AUDENTIFY_ENDPOINT_PROXY") or ""
        )
        self.proxy = _validate_proxy_url(raw_proxy)

    def _recognize_payload_once(self, payload: bytes, timeout: int = 30) -> tuple[int, str, bytes]:
        with ExitStack() as stack:
            hdr_f = stack.enter_context(tempfile.NamedTemporaryFile(suffix=".hdr.txt"))
            cmd = [
                "curl",
                "-sS",
                "--http2",
                "--max-filesize",
                "8388608",
                "-m",
                str(timeout),
                "-X",
                "POST",
                "-D",
                hdr_f.name,
                "--data-binary",
                "@-",
            ]
            if self.proxy:
                # Pass proxy via 0600 temp config file so credentials stay out of process argv / ps
                cfg_f = stack.enter_context(tempfile.NamedTemporaryFile(mode="w", suffix=".curl.cfg", encoding="utf-8"))
                os.chmod(cfg_f.name, 0o600)
                escaped = self.proxy.replace("\\", "\\\\").replace('"', '\\"')
                cfg_f.write(f'proxy = "{escaped}"\n')
                cfg_f.flush()
                cmd += ["-K", cfg_f.name]
            for k, v in self.headers.items():
                cmd += ["-H", f"{k}: {v}"]
            cmd.append(self.endpoint)
            res = subprocess.run(cmd, input=payload, capture_output=True, timeout=timeout + 5)
            if res.returncode != 0:
                err = _redact_proxy_error(res.stderr.decode("utf-8", errors="replace").strip(), self.proxy)
                raise RuntimeError(f"curl failed: {err}")

            headers_txt = Path(hdr_f.name).read_text(errors="replace")
            grpc_status = -1
            grpc_msg = ""
            for line in headers_txt.splitlines():
                low = line.lower()
                if low.startswith("grpc-status:"):
                    try:
                        grpc_status = int(line.split(":", 1)[1].strip())
                    except ValueError:
                        pass
                elif low.startswith("grpc-message:"):
                    grpc_msg = line.split(":", 1)[1].strip()
            resp_bytes = res.stdout

        return grpc_status, grpc_msg, resp_bytes

    def recognize_ogg_opus(
        self,
        ogg_bytes: bytes,
        timeout: int = 30,
        max_retries: int = 1,
        retry_delay: float = 0.35,
    ) -> RecognitionResult:
        if not ogg_bytes:
            return RecognitionResult(matches=[], grpc_status=0, backend=self.name)

        # Stream the audio payload via stdin so user audio stays in RAM and never touches disk
        payload = build_s3_request(ogg_bytes, locale=self.locale, country=self.country)
        clip_s = _ogg_opus_duration_seconds(ogg_bytes)

        grpc_status = -1
        grpc_msg = ""
        resp_bytes = b""
        attempts = max(1, 1 + max(0, int(max_retries)))
        for attempt in range(attempts):
            grpc_status, grpc_msg, resp_bytes = self._recognize_payload_once(payload, timeout=timeout)
            if grpc_status in (0, -1):
                break
            # Skip retrying obviously too-short clips where S3 consistently returns INTERNAL (13)
            if grpc_status == 13 and clip_s is not None and clip_s < SHORT_CLIP_NO_RETRY_S:
                break
            if grpc_status not in TRANSIENT_GRPC_STATUSES or attempt + 1 >= attempts:
                break
            if retry_delay > 0:
                time.sleep(retry_delay)

        if grpc_status not in (0, -1):
            return RecognitionResult(
                matches=[],
                grpc_status=grpc_status,
                grpc_message=grpc_msg,
                grpc_hint=format_grpc_hint(grpc_status, grpc_msg, clip_s=clip_s),
                backend=self.name,
            )

        matches = parse_s3_response(resp_bytes)
        return RecognitionResult(
            matches=matches,
            grpc_status=0 if grpc_status == -1 and resp_bytes else grpc_status,
            grpc_message=grpc_msg,
            backend=self.name,
        )
