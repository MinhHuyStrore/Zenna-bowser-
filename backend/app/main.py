"""ZENA AI BACKEND — entry point.

FastAPI service that classifies captured page context (Question Detector) and
produces an answer. Uses any OpenAI-compatible endpoint when ZENA_AI_API_KEY is
configured; otherwise falls back to a deterministic local engine so the whole
desktop flow stays testable without credentials.

Run:  uvicorn app.main:app --host 127.0.0.1 --port 8734  (from ./backend)
"""

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

from app.api.ask import router as ask_router
from app.api.models import router as models_router
from app.services.ai_provider import describe_provider

app = FastAPI(title="Zena AI Backend", version="1.0.0")

# The only allowed caller is the Electron renderer asking from this machine.
app.add_middleware(
    CORSMiddleware,
    allow_origins=["http://localhost:5173", "http://127.0.0.1:5173", "file://"],
    allow_methods=["POST"],
    allow_headers=["Content-Type"],
)

app.include_router(ask_router)
app.include_router(models_router)


@app.on_event("startup")
def _boot() -> None:
    """Load registry + restore health history once, not per request."""
    from app.services.health_monitor import health
    from app.services.model_registry import registry

    registry.load()
    health.load_persisted()


@app.get("/health")
def health() -> dict:
    """Liveness probe used by the desktop app. Reports config, never the key."""
    from app.config import get_ai_settings

    cfg = get_ai_settings()
    return {
        "status": "ok",
        "engine": describe_provider(),
        "model": cfg.model,
        "base_url": cfg.base_url,
        "key_configured": bool(cfg.api_key),
        "timeout_s": cfg.timeout_s,
    }
