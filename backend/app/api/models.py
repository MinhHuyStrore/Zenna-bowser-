"""MODEL MANAGEMENT API (backend side of Settings UI, Phase 9).

The desktop renderer NEVER calls these directly and never sees the API key:
Renderer → preload → main (AIService) → this API. All calls hit localhost
FastAPI only.
"""

import asyncio
from typing import Any, Optional

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, Field

from app.services import ai_provider
from app.services.ai_provider import AIProviderError
from app.services.benchmark import benchmark
from app.services.health_monitor import health
from app.services.model_registry import registry

router = APIRouter(prefix="/api", tags=["models"])


class ModelPatch(BaseModel):
    enabled: Optional[bool] = None
    pinned: Optional[bool] = None


class RoutingPatch(BaseModel):
    enabled: Optional[bool] = None
    auto_fallback: Optional[bool] = None
    max_fallbacks: Optional[int] = Field(default=None, ge=0, le=5)
    cost_optimization: Optional[bool] = None
    quality_priority: Optional[bool] = None
    default_model: Optional[str] = None
    circuit_breaker_failures: Optional[int] = Field(default=None, ge=1, le=20)
    circuit_cooldown_s: Optional[int] = Field(default=None, ge=5, le=3600)


def _model_view(m: dict[str, Any]) -> dict[str, Any]:
    r = registry.router_settings()
    return {
        **{k: m.get(k) for k in (
            "model_id", "provider", "priority", "verified", "enabled",
            "supports_text", "supports_vision", "supports_reasoning",
            "supports_coding", "supports_structured_output", "task_capabilities",
            "cost_input", "cost_output", "verified_evidence", "notes",
        )},
        "pinned": bool(m.get("pinned", False)) or m.get("model_id") == registry.default_model,
        "health": health.snapshot(
            m["model_id"], int(r.get("degraded_latency_ms", 20000))
        ),
    }


@router.get("/models")
def list_models() -> dict:
    """Registry + health + policies for the settings UI."""
    return {
        "models": [_model_view(m) for m in registry.list_models()],
        "policies": registry.policies(),
        "router": registry.router_settings() | {"default_model": registry.default_model},
        "key_configured": ai_provider.has_key(),
    }


@router.patch("/models/{model_id}")
def patch_model(model_id: str, patch: ModelPatch) -> dict:
    try:
        m = None
        if patch.enabled is not None:
            m = registry.set_enabled(model_id, patch.enabled)
        if patch.pinned is not None:
            m = registry.set_pinned(model_id, patch.pinned)
    except KeyError:
        raise HTTPException(status_code=404, detail=f"unknown model: {model_id}")
    if m is None:
        raise HTTPException(status_code=400, detail="no fields to patch")
    return _model_view(m)


@router.put("/routing")
def put_routing(patch: RoutingPatch) -> dict:
    for key, value in patch.model_dump(exclude_none=True).items():
        try:
            registry.set_router_setting(key, value)
        except KeyError:
            raise HTTPException(status_code=404, detail=f"unknown model: {value}")
        except ValueError:
            raise HTTPException(status_code=400, detail=f"unknown setting: {key}")
    return registry.router_settings() | {"default_model": registry.default_model}


@router.post("/models/{model_id}/test")
async def test_model(model_id: str) -> dict:
    """Real 1-token ping; distinguishes registry/transport/unsupported."""
    m = registry.get(model_id)
    if not m:
        raise HTTPException(status_code=404, detail=f"unknown model: {model_id}")
    if not m.get("supports_text"):
        return {"model_id": model_id, "ok": False,
                "error": "Model phi văn bản (ảnh/video) — chưa có đường test tự động; khả năng xem verified_evidence."}
    health.bump_probe(model_id)
    try:
        res = await ai_provider.chat(model_id, "Trả lời đúng một từ: OK")
        health.record_success(model_id, res.latency_ms, res.usage or None)
        return {"model_id": model_id, "ok": True, "latency_ms": res.latency_ms,
                "preview": res.content[:80]}
    except AIProviderError as exc:
        health.record_failure(model_id, exc.category, 0, exc.message)
        return {"model_id": model_id, "ok": False, "category": exc.category, "error": exc.message}


@router.post("/benchmark/run")
async def run_benchmark(task: Optional[str] = None) -> dict:
    # Schedule on the event loop so the HTTP call returns immediately;
    # progress via /api/benchmark/status.
    try:
        if benchmark.status_snapshot()["running"]:
            raise RuntimeError("benchmark already running")
        asyncio.create_task(benchmark.run_async(None, task))
        return {"started": True}
    except RuntimeError as exc:
        raise HTTPException(status_code=409, detail=str(exc))


@router.get("/benchmark/status")
def benchmark_status() -> dict:
    return benchmark.status_snapshot()


@router.get("/benchmark/results")
def benchmark_results() -> dict:
    """Summaries only — safe for UI display (no raw answers)."""
    out: dict[str, Any] = {}
    for key, run in (benchmark.results.get("runs") or {}).items():
        out[key] = {
            "started_at": run.get("started_at"),
            "finished_at": run.get("finished_at"),
            "summary": run.get("summary"),
        }
    return {"runs": out}
