"""INTELLIGENT MODEL ROUTER (Phases 4–6).

Pipeline:  request -> task (already detected) -> capability filter ->
verified/enabled filter -> health/circuit gate -> policy order (optionally
benchmark-quality re-order) -> attempt with automatic fallback -> validate.

Selection is deterministic: no round-robin, no "highest priority wins".
Every decision carries a human-readable reason surfaced in response metadata.

Fallback rules (Phase 6):
  • max 2 fallbacks (configurable), same prompt/context on the next model;
  • NOT on auth/invalid errors (auth would loop 401s — spec test 10);
  • circuit-breaker open models are skipped with a recorded reason;
  • a model is only tried when the previous request is KNOWN-failed — we never
    fire a duplicate while a request may still have landed (SDK-level
    max_retries=0 guarantees one send per attempt).
"""

from dataclasses import dataclass, field
from typing import Any, Optional

from app.services import ai_provider
from app.services.ai_provider import AIProviderError, ChatResult
from app.services.health_monitor import health
from app.services.model_registry import registry


@dataclass
class RouteOutcome:
    result: Optional[ChatResult] = None
    error: Optional[AIProviderError] = None
    selected_model: str = ""
    fallback_used: bool = False
    selection_reason: str = ""
    attempted: list[str] = field(default_factory=list)
    skipped: list[dict[str, str]] = field(default_factory=list)


REQUIRED_CAP: dict[str, str] = {
    "IMAGE_UNDERSTANDING": "supports_vision",
}
CAPABILITY_TASK = {
    "IMAGE_UNDERSTANDING": "image_understanding",
    "IMAGE_GENERATION": "image_generation",
    "VIDEO_GENERATION": "video_generation",
    "EMBEDDING": "embedding",
    "RERANKING": "reranking",
    "AUDIO": "audio",
}


def candidates(task: str, router_cfg: dict[str, Any]) -> tuple[list[dict[str, str]], list[dict[str, str]]]:
    """Ordered, eligible candidates for a task + the rejected ones w/ reasons."""
    policies = registry.policies()
    ordered_ids = policies.get(task) or []
    eligible: list[dict[str, str]] = []
    rejected: list[dict[str, str]] = []

    for model_id in ordered_ids:
        model = registry.get(model_id)
        if not model:
            rejected.append({"model": model_id, "reason": "not-in-registry"})
            continue
        if not model.get("enabled"):
            rejected.append({"model": model_id, "reason": "disabled"})
            continue
        if not model.get("verified"):
            rejected.append({"model": model_id, "reason": "unverified-excluded"})
            continue
        cap_task = CAPABILITY_TASK.get(task, task.lower())
        if cap_task in CAPABILITY_TASK or task in ("IMAGE_UNDERSTANDING",):
            if not registry.supports_task(model_id, cap_task):
                rejected.append({"model": model_id, "reason": f"capability-missing:{cap_task}"})
                continue
        else:
            if not registry.supports_task(model_id, "simple_qa") and not model.get("supports_text"):
                rejected.append({"model": model_id, "reason": "not-text-capable"})
                continue
        if REQUIRED_CAP.get(task) and not model.get(REQUIRED_CAP[task]):
            rejected.append({"model": model_id, "reason": f"missing-{REQUIRED_CAP[task]}"})
            continue
        ok, why = health.allows(model_id, router_cfg)
        if not ok:
            rejected.append({"model": model_id, "reason": why or "circuit-open"})
            continue
        eligible.append({"model": model_id, "reason": "eligible"})

    # Quality-priority mode (opt-in) re-orders verified candidates by measured
    # benchmark score for this task; ties keep policy order. Never invents a
    # model outside the policy list.
    if router_cfg.get("quality_priority") and len(eligible) > 1:
        from app.services.benchmark import task_scores

        scores = task_scores(task)
        if scores:
            eligible.sort(
                key=lambda c: (-(scores.get(c["model"], {}).get("composite") or 0.0),),
            )
            for c in eligible:
                s = scores.get(c["model"], {}).get("composite")
                if s is not None:
                    c["reason"] = f"benchmark-score:{s:.2f}"
    return eligible, rejected


async def route_and_answer(task: str, prompt: str, images: Optional[list[str]] = None) -> RouteOutcome:
    """Try candidates in policy order with automatic fallback."""
    registry._ensure()
    router_cfg = registry.router_settings()
    attempts_allowed = 1 + int(router_cfg.get("max_fallbacks", 2))
    eligible, rejected = candidates(task, router_cfg)
    outcome = RouteOutcome(skipped=rejected)

    if not router_cfg.get("enabled", True):
        # Routing disabled -> legacy single-model behavior, still verified check.
        fallback_model = registry.default_model
        if not registry.auto_selectable(fallback_model):
            outcome.error = AIProviderError("invalid", f"Default model {fallback_model} không sẵn sàng")
            return outcome
        eligible = [{"model": fallback_model, "reason": "routing-disabled"}]

    tried = 0
    last_err: Optional[AIProviderError] = None
    for i, cand in enumerate(eligible[: attempts_allowed] if router_cfg.get("enabled", True) else eligible):
        model_id = cand["model"]
        outcome.attempted.append(model_id)
        tried += 1
        try:
            result = await ai_provider.chat(model_id, prompt, images=images)
        except AIProviderError as err:
            last_err = err
            health.record_failure(model_id, err.category, 0, err.message)
            if not err.retryable:
                # auth/invalid: stop immediately — same key/payload would fail
                # on every model (prevents infinite fallback, spec test 10).
                outcome.error = err
                outcome.selection_reason = f"non-retryable:{err.category}"
                return outcome
            if not router_cfg.get("auto_fallback", True):
                outcome.error = err
                outcome.selection_reason = "auto-fallback-disabled"
                return outcome
            continue  # → fallback model, identical prompt/context

        health.record_success(model_id, result.latency_ms, result.usage or None)
        outcome.result = result
        outcome.selected_model = model_id
        outcome.fallback_used = i > 0 if router_cfg.get("enabled", True) else False
        role = "policy primary" if i == 0 else f"policy fallback#{i}"
        reasons = [role]
        # When i==0 but the raw policy primary was filtered out (disabled /
        # unverified / unhealthy), this is still a substitution worth noting.
        raw_primary = (registry.policies().get(task) or [None])[0]
        if i == 0 and raw_primary and raw_primary != model_id:
            reasons = [f"primary '{raw_primary}' ineligible → {role}"]
        if cand.get("reason") and not cand["reason"].startswith("eligible"):
            reasons.append(cand["reason"])
        if outcome.skipped:
            reasons.append("skipped: " + ", ".join(f"{s['model']}({s['reason']})" for s in outcome.skipped[:3]))
        outcome.selection_reason = " | ".join(reasons)
        return outcome

    # Candidates exhausted without success.
    outcome.selection_reason = "all-candidates-exhausted" if last_err else "no-eligible-model"
    outcome.error = last_err or AIProviderError("api", f"Không model nào đủ điều kiện cho task {task}")
    return outcome
