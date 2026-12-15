"""Minimal ffmpeg Ogg Opus transcoding helpers (for CLI, URL mode, and /api/recognize)"""

from __future__ import annotations

import subprocess
import tempfile
from pathlib import Path


def encode_file_to_ogg_opus(
    audio_path: Path,
    start: float = 0.0,
    duration: float = 15.0,
    audio_track: int | None = None,
) -> bytes:
    cmd = ["ffmpeg", "-v", "error", "-protocol_whitelist", "file,pipe"]
    if start > 0:
        cmd += ["-ss", str(start)]
    cmd += ["-i", str(audio_path)]
    if duration > 0:
        cmd += ["-t", str(duration)]
    if audio_track is not None and audio_track >= 0:
        cmd += ["-map", f"0:a:{audio_track}"]
    cmd += [
        "-vn",
        "-ac", "1",
        "-ar", "16000",
        "-c:a", "libopus",
        "-b:a", "32k",
        "-application", "audio",
        "-f", "ogg",
        "pipe:1",
    ]
    res = subprocess.run(cmd, capture_output=True, timeout=45)
    if res.returncode != 0:
        err = res.stderr.decode(errors="replace").strip()
        raise RuntimeError(f"ffmpeg failed: {err}")
    return res.stdout


def encode_bytes_to_ogg_opus(
    audio_bytes: bytes,
    start: float = 0.0,
    duration: float = 15.0,
    audio_track: int | None = None,
) -> bytes:
    """Transcode arbitrary audio bytes (webm, ogg, wav, mp3, flac, etc.) to 16 kHz mono Ogg Opus"""
    if not audio_bytes:
        raise ValueError("empty audio payload")
    with tempfile.NamedTemporaryFile(suffix=".audio") as tmp:
        tmp.write(audio_bytes)
        tmp.flush()
        return encode_file_to_ogg_opus(
            Path(tmp.name),
            start=start,
            duration=duration,
            audio_track=audio_track,
        )
