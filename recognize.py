#!/usr/bin/env python3
"""Minimal standalone CLI for Google Sound Search (S3Bidi) music recognition"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

from audentify.env import load_dotenv

load_dotenv()

from audentify.recognizer import GoogleSoundSearchRecognizer


def main() -> int:
    ap = argparse.ArgumentParser(description="Recognize a song via Google Sound Search (S3Bidi)")
    ap.add_argument("audio", type=Path, help="Path to audio file (flac, mp3, wav, ogg, etc.)")
    ap.add_argument("--start", type=float, default=0.0, help="Start offset in seconds (default: 0)")
    ap.add_argument("--duration", type=float, default=15.0, help="Clip duration in seconds (default: 15)")
    ap.add_argument("--json", action="store_true", help="Output JSON")
    args = ap.parse_args()

    if not args.audio.is_file():
        print(f"File not found: {args.audio}", file=sys.stderr)
        return 2

    rec = GoogleSoundSearchRecognizer()
    result = rec.recognize_file(args.audio, start=args.start, duration=args.duration)

    if result.grpc_status != 0:
        print(f"gRPC error {result.grpc_status}: {result.grpc_message}", file=sys.stderr)
        return 1

    if args.json:
        print(json.dumps([m.to_dict() for m in result.matches], indent=2))
    elif not result.matches:
        print("No match found.")
    else:
        for i, m in enumerate(result.matches, 1):
            print(f"[{i}] {m.artist} - {m.title}")
            if m.album:
                print(f"    Album:   {m.album}")
            if m.track_offset_ms is not None:
                print(f"    Offset:  {m.track_offset_ms / 1000:.1f}s")
            if m.youtube_url:
                print(f"    YouTube: {m.youtube_url}")
            if m.thumbnail_url:
                print(f"    Cover:   {m.thumbnail_url}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
