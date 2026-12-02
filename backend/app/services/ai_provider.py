"""AI PROVIDER SERVICE — the ONLY module that talks to model endpoints.

Single provider (no duplicates). Transport = OpenAI Python SDK against the
AI Box OpenAI-compatible gateway. Model selection is NOT this module's job —
callers (the router) pass an explicit model_id; provider reads key/base-url/
timeouts from `app.config` + `model_registry` and never hardcodes models.

Contract:
  chat(model_id, prompt, images=None) -> ChatResult(content, latency_ms, usage)
  Real API errors raise AIProviderError with a category that drives the
  router's fallback policy:
      auth | invalid            -> NON_RETRYABLE (stop; never loop)
      timeout|rate_limit|network|api -> retryable on the next model
  The API key never appears in logs or error payloads (scrubbed, truncated).
  SDK max_retries=0: one send per attempt, so the router never fires a
  duplicate request with unknown prior state (Phase 6).
"""

import re
import time
from dataclasses import dataclass, field
from typing import Any, Optional

from openai import (
    APIConnectionError,
    APIStatusError,
    APITimeoutError,
    AsyncOpenAI,
    AuthenticationError,
    BadRequestError,
    RateLimitError,
)

from app.config import get_ai_settings
from app.services.model_registry import registry

SYSTEM_PROMPT = (
    "You are Zena, an AI assistant embedded in a browser. The user selected "
    "content on a web page and asked for help with it. Answer in the language "
    "of the question (Vietnamese if the question is Vietnamese). Be accurate, "
    "concise and helpful. Never claim the answer came from anywhere other "
    "than the AI."
)

_SENT_SPLIT = re.compile(r"(?<=[.!?。！？])\s+|\n+")
_KEY_RE = re.compile(r"sk-[A-Za-z0-9_\-]{6,}")

NON_RETRYABLE = {"auth", "invalid"}


class AIProviderError(Exception):
    def __init__(self, category: str, message: str, status: Optional[int] = None):
        super().__init__(message)
        self.category = category
        self.message = message
        self.status = status

    @property
    def retryable(self) -> bool:
        return self.category not in NON_RETRYABLE


@dataclass
class ChatResult:
    content: str
    latency_ms: int
    model_id: str
    usage: dict[str, Any] = field(default_factory=dict)


def has_key() -> bool:
    return bool(get_ai_settings().api_key)


def describe_provider() -> str:
    cfg = get_ai_settings()
    return f"openai-compatible:{cfg.base_url}" if cfg.api_key else "local-extraction"


_client_cache: dict[tuple[str, float], AsyncOpenAI] = {}


def _get_client(base_url: str, timeout_s: float) -> AsyncOpenAI:
    cfg = get_ai_settings()
    k = (base_url, timeout_s)
    if k not in _client_cache:
        _client_cache[k] = AsyncOpenAI(
            api_key=cfg.api_key, base_url=base_url, timeout=timeout_s, max_retries=0
        )
    return _client_cache[k]


async def chat(model_id: str, prompt: str, images: Optional[list[str]] = None) -> ChatResult:
    """One completion on the named model. Raises AIProviderError on failure."""
    cfg = get_ai_settings()
    if not cfg.api_key:
        raise AIProviderError("invalid", "Chưa cấu hình ZENA_AI_API_KEY (backend/.env)")

    model = registry.get(model_id)
    if not model:
        raise AIProviderError("invalid", f"Model '{model_id}' không tồn tại trong registry")
    base_url = registry.base_url(model)
    client = _get_client(base_url, cfg.timeout_s)

    user_content: Any = prompt
    if images:
        user_content = [
            {"type": "text", "text": prompt},
            *[{"type": "image_url", "image_url": {"url": u}} for u in images],
        ]
    messages = [
        {"role": "system", "content": SYSTEM_PROMPT},
        {"role": "user", "content": user_content},
    ]
    max_tokens = int(model.get("max_tokens") or cfg.max_tokens)

    started = time.perf_counter()
    try:
        completion = await client.chat.completions.create(
            model=model_id,
            messages=messages,
            temperature=cfg.temperature,
            max_tokens=max_tokens,
        )
    except AuthenticationError as exc:
        raise AIProviderError("auth", "API key bị từ chối (401). Kiểm tra backend/.env.", 401) from exc
    except RateLimitError as exc:
        raise AIProviderError("rate_limit", "Model đang bị giới hạn tốc độ (429).", 429) from exc
    except APITimeoutError as exc:
        raise AIProviderError("timeout", f"Timeout sau {cfg.timeout_s:.0f}s.", None) from exc
    except APIConnectionError as exc:
        raise AIProviderError(
            "network", f"Không kết nối được tới {base_url}: {_scrub(str(exc), cfg.api_key)}"
        ) from exc
    except (BadRequestError, APIStatusError) as exc:
        status = exc.status_code if isinstance(exc, APIStatusError) else 400
        cat = "invalid" if status in (400, 404, 422) else "api"
        detail = _scrub(getattr(exc, "message", "") or str(exc), cfg.api_key)
        raise AIProviderError(cat, f"HTTP {status}: {detail}", status) from exc

    latency = int((time.perf_counter() - started) * 1000)
    msg = completion.choices[0].message if completion.choices else None
    text = (getattr(msg, "content", None) or "").strip() if msg else ""

    usage: dict[str, Any] = {}
    if getattr(completion, "usage", None) is not None:
        u = completion.usage
        usage = {
            "prompt_tokens": getattr(u, "prompt_tokens", 0),
            "completion_tokens": getattr(u, "completion_tokens", 0),
            "total_tokens": getattr(u, "total_tokens", 0),
        }

    if not text:
        raise AIProviderError("api", f"{model_id} trả về nội dung rỗng.", status=200)
    # Response validation: reasoning models sometimes burn the whole budget on
    # reasoning and emit markdown stubs ("**", "…"). Treat as soft failure so
    # the router falls back instead of showing junk.
    if len(text.replace("*", "").replace("#", "").strip()) < 3:
        raise AIProviderError("api", f"{model_id} trả về nội dung không hợp lệ.", status=200)
    return ChatResult(content=text, latency_ms=latency, model_id=model_id, usage=usage)


def _scrub(text: str, api_key: str) -> str:
    if api_key:
        text = text.replace(api_key, "***")
    text = _KEY_RE.sub("***", text)
    return text[:300]


# --- Local deterministic engine (only when NO key is configured) ------------


def local_answer(req: "Any", kind: str) -> str:
    sel = req.selection
    sents = [s.strip() for s in _SENT_SPLIT.split(sel.text) if s.strip()]
    head = "[Chế độ local — thêm ZENA_AI_API_KEY vào backend/.env để gọi AI Box] "

    if req.intent == "summarize" or (req.intent == "explain" and kind == "normal" and len(sents) > 4):
        take = sents[: max(2, min(4, len(sents) // 3 or 2))]
        return head + "Tóm tắt: " + " ".join(take)
    if req.intent == "explain":
        return head + f"Giải thích nội dung đã chọn: {sents[0] if sents else sel.text[:200]}"
    if req.intent == "translate":
        return head + "Dịch không khả dụng ở chế độ local. Cấu hình ZENA_AI_API_KEY để dịch."
    if kind == "multiple-choice" and sel.choices:
        return head + (
            f"Câu hỏi trắc nghiệm với các đáp án: {', '.join(c.label for c in sel.choices)}. "
            "Chế độ local không suy luận được nội dung; thêm ZENA_AI_API_KEY để nhận đáp án thật."
        )
    if kind == "programming":
        return head + "Câu hỏi lập trình được phát hiện. Thêm ZENA_AI_API_KEY để sinh lời giải."
    first = sents[0] if sents else sel.text[:300]
    return head + f"Chế độ local tìm thấy ngữ cảnh: “{first}”. Thêm ZENA_AI_API_KEY để nhận câu trả lời thật."
