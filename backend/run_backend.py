"""Zena AI backend — packaged entry point (PyInstaller target).

Runs uvicorn IN-PROCESS (no shell, no reload). Built with --noconsole so the
desktop app never flashes a terminal window. Electron passes --port and
ZENA_STATE_DIR via env.
"""

import argparse
import sys


class _NullWriter:
    """Stand-in for stdout/stderr in a windowed (noconsole) frozen build.

    PyInstaller --noconsole leaves sys.stdout/sys.stderr as None, so logging's
    StreamHandler raises during uvicorn startup and the server never binds its
    port. Swapping in a no-op writer keeps the backend serving silently.
    """

    encoding = "utf-8"

    def write(self, *_args, **_kwargs):
        return 0

    def flush(self):
        return None

    def isatty(self):
        return False


def main() -> None:
    if sys.stdout is None:
        sys.stdout = _NullWriter()
    if sys.stderr is None:
        sys.stderr = _NullWriter()

    ap = argparse.ArgumentParser(description="Zena AI backend")
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--port", type=int, default=8734)
    args = ap.parse_args()

    # Import after argparse so --help stays fast even when frozen.
    import uvicorn

    from app.main import app

    uvicorn.run(app, host=args.host, port=args.port, log_level="warning", access_log=False)


if __name__ == "__main__":
    main()
