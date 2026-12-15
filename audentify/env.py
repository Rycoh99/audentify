"""Minimal zero-dependency .env loader (never overwrites existing process env vars)."""

from __future__ import annotations

import os
from pathlib import Path

_LOADED = False


def load_dotenv(env_path: Path | None = None, *, override: bool = False) -> bool:
    """Load KEY=VALUE pairs from .env into os.environ (existing env vars win unless override=True)."""
    global _LOADED
    if env_path is None:
        if _LOADED and not override:
            return False
        custom = os.environ.get("AUDENTIFY_ENV_FILE", "").strip()
        env_path = Path(custom) if custom else Path(__file__).resolve().parent.parent / ".env"

    if not env_path.is_file():
        if env_path == Path(__file__).resolve().parent.parent / ".env":
            _LOADED = True
        return False

    try:
        text = env_path.read_text(encoding="utf-8")
    except OSError:
        return False

    for raw_line in text.splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#"):
            continue
        if line.startswith("export "):
            line = line[7:].strip()
        if "=" not in line:
            continue
        key, val = line.split("=", 1)
        key = key.strip()
        val = val.strip()
        if not key or not key.replace("_", "").isalnum():
            continue
        if len(val) >= 2 and val[0] == val[-1] and val[0] in ("'", '"'):
            val = val[1:-1]
        elif " #" in val:
            val = val.split(" #", 1)[0].rstrip()
        if override or key not in os.environ:
            os.environ[key] = val

    _LOADED = True
    return True
