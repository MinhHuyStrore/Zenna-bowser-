"""AI API ROUTES.

POST /api/ask : AiRequest -> AiResponse

Flow (architecture unchanged, router inserted INSIDE the service layer):
  QuestionDetector -> TaskDetector -> PromptBuilder -> ModelRouter ->
  AIProvider(exactly one) -> fallback per policy -> validated AiResponse
  with Phase-10 routing metadata.

No fake answers: every provider failure returns ok=false with a category.
"""

import time

from fastapi import APIRouter, HTTPException

from app.config import get_ai_settings
from app.models.schemas import (
    AiRequest,
    AiResponse,
    ResponseMetrics,
    RoutingMeta,
)
from app.services import ai_provider, prompt_builder, question_detector
from app.services.ai_provider import AIProviderError
from app.services.model_registry import registry
from app.services.model_router import route_and_answer
from app.services.task_detector import detect as detect_task

router = APIRouter(prefix="/api", tags=["ai"])


@router.post("/ask", response_model=AiResponse)
async def ask(req: AiRequest) -> AiResponse:
    registry._ensure()
    kind, choices = question_detector.detect(req.selection)
    if choices and not req.selection.choices:
        req.selection.choices = choices

    task = detect_task(req, kind)
    prompt = prompt_builder.build_prompt(req, kind)

    if not ai_provider.has_key():
        # Local mode only when NO key is configured — labelled, deterministic,
        # never presented as a model answer.
        return AiResponse(
            ok=True,
            kind=kind,
            answer=ai_provider.local_answer(req, kind),
            source="backend",
            task_type=task,
            routing=RoutingMeta(selected_model="local", selection_reason="no-api-key-local-mode"),
            metrics=ResponseMetrics(latency_ms=0),
        )

    started = time.perf_counter()
    outcome = await route_and_answer(task, prompt, images=req.images or None)
    latency = int((time.perf_counter() - started) * 1000)

    routing = RoutingMeta(
        selected_model=outcome.selected_model or (outcome.error and "" or ""),
        fallback_used=outcome.fallback_used,
        selection_reason=outcome.selection_reason,
        attempted=outcome.attempted,
        skipped=outcome.skipped,
    )

    if outcome.result is None:
        err = outcome.error or AIProviderError("api", "Không có kết quả từ router.")
        return AiResponse(
            ok=False,
            kind=kind,
            answer="",
            error=err.message,
            source="backend",
            task_type=task,
            routing=routing,
            metrics=ResponseMetrics(latency_ms=latency),
        )

    r = outcome.result
    cost = None  # AI Box publishes no price table -> never estimated/faked
    return AiResponse(
        ok=True,
        kind=kind,
        answer=r.content,
        source="backend",
        task_type=task,
        routing=routing,
        metrics=ResponseMetrics(
            latency_ms=r.latency_ms,
            prompt_tokens=(r.usage or {}).get("prompt_tokens"),
            completion_tokens=(r.usage or {}).get("completion_tokens"),
            estimated_cost=cost,
        ),
    )


@router.get("/ask")
def ask_get() -> None:
    raise HTTPException(status_code=405, detail="Use POST /api/ask")
