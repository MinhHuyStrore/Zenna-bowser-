"""Request/response models for the Zena AI backend.

Mirrors the desktop `src/shared/types.ts` contract:
AiRequest / AiResponse. Pydantic validates + size-caps every inbound field, so
the service never processes unbounded payloads from a rogue client.
"""

from typing import Literal, Optional

from pydantic import BaseModel, Field

Intent = Literal["ask", "explain", "summarize", "translate"]
QuestionKind = Literal["multiple-choice", "essay", "programming", "normal"]


class QuestionChoice(BaseModel):
    label: str = Field(max_length=8)
    text: str = Field(max_length=2000)


class WebSelection(BaseModel):
    text: str = Field(min_length=1, max_length=20000)
    url: str = Field(max_length=2048)
    page_title: str = Field(default="", max_length=300, alias="pageTitle")
    context_before: str = Field(default="", max_length=600, alias="contextBefore")
    context_after: str = Field(default="", max_length=600, alias="contextAfter")
    choices: list[QuestionChoice] = Field(default_factory=list, max_length=12)

    model_config = {"populate_by_name": True}


class AiRequest(BaseModel):
    intent: Intent
    selection: WebSelection
    """Optional image data URLs for vision tasks (overlay sends none today)."""
    images: list[str] = Field(default_factory=list, max_length=2)


class RoutingMeta(BaseModel):
    selected_model: str
    fallback_used: bool = False
    selection_reason: str = ""
    attempted: list[str] = Field(default_factory=list)
    skipped: list[dict] = Field(default_factory=list)


class ResponseMetrics(BaseModel):
    latency_ms: int = 0
    prompt_tokens: int | None = None
    completion_tokens: int | None = None
    # null until AI Box publishes a valid price table — never faked.
    estimated_cost: float | None = None


class AiResponse(BaseModel):
    ok: bool
    kind: QuestionKind
    answer: str
    error: Optional[str] = None
    source: Literal["backend", "unavailable"] = "backend"
    task_type: Optional[str] = None
    routing: Optional[RoutingMeta] = None
    metrics: Optional[ResponseMetrics] = None
