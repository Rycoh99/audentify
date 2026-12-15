#!/usr/bin/env python3
"""Launch the audentify music recognition web server"""

from __future__ import annotations

import argparse
import os
import threading
import time
import webbrowser

from audentify.env import load_dotenv

load_dotenv()

from audentify.server import run_server


def main() -> int:
    ap = argparse.ArgumentParser(description="Run the audentify Sound Search web app")
    ap.add_argument("--host", default=os.environ.get("AUDENTIFY_HOST", "127.0.0.1"), help="Bind host (default: 127.0.0.1)")
    ap.add_argument("--port", type=int, default=int(os.environ.get("AUDENTIFY_PORT", "8765")), help="Bind port (default: 8765)")
    ap.add_argument("--open", action="store_true", help="Open the app in your default browser")
    args = ap.parse_args()

    if args.open:
        url = f"http://{args.host}:{args.port}"
        threading.Thread(target=lambda: (time.sleep(0.5), webbrowser.open(url)), daemon=True).start()

    run_server(host=args.host, port=args.port)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
