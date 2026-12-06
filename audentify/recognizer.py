"""Recognizer abstraction and Google Sound Search (S3Bidi) implementation"""

from __future__ import annotations

import struct
import subprocess
import tempfile
import zlib
from abc import ABC, abstractmethod
from dataclasses import asdict, dataclass
from pathlib import Path

MAX_DECOMPRESSED_FRAME_BYTES = 4 * 1024 * 1024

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
    backend: str = "google_sound_search"

    @property
    def matched(self) -> bool:
        return len(self.matches) > 0

    def to_dict(self) -> dict:
        return {
            "matched": self.matched,
            "matches": [m.to_dict() for m in self.matches],
            "grpc_status": self.grpc_status,
            "grpc_message": self.grpc_message,
            "backend": self.backend,
        }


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
    while True:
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
    fields: list[tuple[int, int, bytes | int]] = []
    while idx < len(buf):
        tag, idx = _read_varint(buf, idx)
        fn, wt = tag >> 3, tag & 7
        if wt == 0:
            v, idx = _read_varint(buf, idx)
        elif wt == 1:
            v, idx = buf[idx : idx + 8], idx + 8
        elif wt == 2:
            n, idx = _read_varint(buf, idx)
            v, idx = buf[idx : idx + n], idx + n
        elif wt == 5:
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


class GoogleSoundSearchRecognizer(Recognizer):
    """Calls Google's S3Bidi gRPC endpoint via curl --http2"""

    name = "google_sound_search"

    def __init__(
        self,
        endpoint: str = ENDPOINT,
        headers: dict[str, str] | None = None,
        locale: str = "en-US",
        country: str = "US",
    ) -> None:
        self.endpoint = endpoint
        self.headers = dict(headers or DEFAULT_HEADERS)
        self.locale = locale
        self.country = country

    def recognize_ogg_opus(self, ogg_bytes: bytes, timeout: int = 30) -> RecognitionResult:
        if not ogg_bytes:
            return RecognitionResult(matches=[], grpc_status=0, backend=self.name)

        # Stream the audio payload via stdin so user audio stays in RAM and never touches disk
        payload = build_s3_request(ogg_bytes, locale=self.locale, country=self.country)
        with tempfile.NamedTemporaryFile(suffix=".hdr.txt") as hdr_f:
            cmd = [
                "curl",
                "-sS",
                "--http2",
                "-m",
                str(timeout),
                "-X",
                "POST",
                "-D",
                hdr_f.name,
                "--data-binary",
                "@-",
            ]
            for k, v in self.headers.items():
                cmd += ["-H", f"{k}: {v}"]
            cmd.append(self.endpoint)
            res = subprocess.run(cmd, input=payload, capture_output=True, timeout=timeout + 5)
            if res.returncode != 0:
                err = res.stderr.decode("utf-8", errors="replace").strip()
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

        if grpc_status not in (0, -1):
            return RecognitionResult(
                matches=[],
                grpc_status=grpc_status,
                grpc_message=grpc_msg,
                backend=self.name,
            )

        matches = parse_s3_response(resp_bytes)
        return RecognitionResult(
            matches=matches,
            grpc_status=0 if grpc_status == -1 and resp_bytes else grpc_status,
            grpc_message=grpc_msg,
            backend=self.name,
        )
