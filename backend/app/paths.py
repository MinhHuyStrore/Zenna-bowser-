"""Shared filesystem paths for the backend, in BOTH modes:

- dev (python -m uvicorn):       bundle data + state live in ./app/data
- frozen (ZenaBackend.exe):      read-only data from the PyInstaller bundle
                                 (_MEIPASS/app/data); all WRITABLE state goes to
                                 %APPDATA%\\Zena\\backend-state (ZENA_STATE_DIR,
                                 set by the Electron launcher) so the portable
                                 exe never writes next to itself and user data
                                 survives app updates.
"""

import os
import shutil
import sys
from pathlib import Path

if getattr(sys, "frozen", False):
    BUNDLE_DATA = Path(getattr(sys, "_MEIPASS")) / "app" / "data"
    _state = os.environ.get("ZENA_STATE_DIR", "").strip()
    STATE_DIR = Path(_state) if _state else BUNDLE_DATA
    # .env shipped next to the exe (electron-builder extraResources)
    ENV_FILE = Path(sys.executable).resolve().parent / ".env"
else:
    BUNDLE_DATA = Path(__file__).resolve().parent / "data"      # backend/app/data
    STATE_DIR = BUNDLE_DATA
    ENV_FILE = Path(__file__).resolve().parents[1] / ".env"      # backend/.env

try:
    STATE_DIR.mkdir(parents=True, exist_ok=True)
except OSError:
    pass

REGISTRY_FILE = BUNDLE_DATA / "ai_registry.json"
BENCHMARK_DATASET_FILE = BUNDLE_DATA / "benchmark_dataset.json"
OVERRIDES_FILE = STATE_DIR / "registry_overrides.json"
HEALTH_FILE = STATE_DIR / "model_health.json"
BENCHMARK_RESULTS_FILE = STATE_DIR / "benchmark_results.json"

# Seed runtime state (health history, UI overrides, benchmark results) from
# the read-only bundle into the writable dir on first run, so packaged users
# inherit the data collected during development.
if STATE_DIR != BUNDLE_DATA:
    for _name in ("registry_overrides.json", "model_health.json", "benchmark_results.json"):
        _src, _dst = BUNDLE_DATA / _name, STATE_DIR / _name
        try:
            if _src.exists() and not _dst.exists():
                shutil.copy2(_src, _dst)
        except OSError:
            pass
