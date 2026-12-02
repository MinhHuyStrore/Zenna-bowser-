"""OFFLINE ROUTER TESTS — no network. ai_provider.chat is monkeypatched.

Covers spec Phase 11 items 1–13 (mock portion):
registry load, unknown model rejection, unverified exclusion, task routing
groups (reasoning/coding/translation), vision isolation, timeout fallback,
429 handling, auth no-loop, disabled exclusion, circuit breaker, benchmark
persistence & grading.

Run from ./backend:  python tests\test_router.py
"""

import asyncio
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.models.schemas import AiRequest, WebSelection  # noqa: E402
from app.services import ai_provider, model_registry, model_router  # noqa: E402
from app.services.ai_provider import AIProviderError, ChatResult  # noqa: E402
from app.services.benchmark import BenchmarkRunner  # noqa: E402
from app.services.health_monitor import health  # noqa: E402
from app.services.model_registry import registry  # noqa: E402
from app.services.task_detector import detect as detect_task  # noqa: E402

PASS = FAIL = 0


def check(name, fn):
    global PASS, FAIL
    try:
        fn()
        PASS += 1
        print(f"PASS {name}")
    except Exception as exc:  # noqa: BLE001
        FAIL += 1
        print(f"FAIL {name}: {type(exc).__name__}: {exc}")


# ---------------------------------------------------------------- helpers

def req(intent="ask", text="test", choices=None, images=None, ctx=""):
    sel = WebSelection(text=text, url="https://x.example/a", pageTitle="t",
                       contextBefore=ctx, contextAfter="", choices=choices or [])
    return AiRequest(intent=intent, selection=sel, images=images or [])


class FakeCall:
    """可编程的 giả API: script per model_id."""

    def __init__(self, script):
        self.script = script          # model_id -> list[calls remaining] of (mode, payload)
        self.calls = []               # model_ids in order

    async def chat(self, model_id, prompt, images=None):
        self.calls.append(model_id)
        seq = self.script.get(model_id)
        if seq is None:
            return ChatResult(content=f"answer from {model_id}", latency_ms=500, model_id=model_id)
        mode = seq.pop(0) if seq else "ok"
        if isinstance(mode, tuple):
            mode, extra = mode
        else:
            extra = {}
        if mode == "ok":
            return ChatResult(content=extra.get("content", f"answer from {model_id}"),
                              latency_ms=extra.get("ms", 500), model_id=model_id)
        if mode == "timeout":
            raise AIProviderError("timeout", "Timeout sau 60s.")
        if mode == "rate":
            raise AIProviderError("rate_limit", "429", 429)
        if mode == "auth":
            raise AIProviderError("auth", "401", 401)
        if mode == "invalid":
            raise AIProviderError("invalid", "400", 400)
        if mode == "api":
            raise AIProviderError("api", "500", 500)
        raise AssertionError(f"bad mode {mode}")


def scenario(script, task="SIMPLE_QA", keep_health=False):
    """Patch provider, run router, restore + return (outcome, fake)."""
    if not keep_health:
        health._state.clear()
    fake = FakeCall(script)
    original = ai_provider.chat
    ai_provider.chat = fake.chat
    model_router.ai_provider.chat = fake.chat
    try:
        outcome = asyncio.run(model_router.route_and_answer(task, "prompt", None))
    finally:
        ai_provider.chat = original
        model_router.ai_provider.chat = original
    return outcome, fake


# ---------------------------------------------------------------- tests

def t_registry_loads():
    registry.load()
    models = {m["model_id"] for m in registry.list_models()}
    assert "glm-5.3" in models and "qwen3.8-max-0902" in models
    glm = registry.get("glm-5.3")
    assert glm["verified"] is True and glm["supports_vision"] is False
    ds = registry.get("ds/deepseek-flash")
    assert ds["verified"] is False and ds["enabled"] is False
    policies = registry.policies()
    assert policies["REASONING"][0] == "qwen3.8-max-0902"
    assert policies["CODING"][0] == "kimi-k2.7-code"


def t_unknown_model_never_selected():
    try:
        registry.set_router_setting("default_model", "no-such-model")
    except KeyError:
        return
    raise AssertionError("unknown default accepted")


def t_unknown_model_rejected_via_provider():
    try:
        asyncio.run(ai_provider.chat("no-such-model", "x"))
    except AIProviderError as e:
        assert e.category == "invalid"
        return
    raise AssertionError("unknown model not rejected")


def t_unverified_not_auto_selected():
    outcome, fake = scenario({}, task="VIDEO_GENERATION")
    assert "wan3.0-video-prime" not in fake.calls
    assert outcome.result is None
    reasons = {s["model"]: s["reason"] for s in outcome.skipped}
    assert reasons.get("wan3.0-video-prime") in ("disabled", "unverified-excluded")


def t_reasoning_group():
    outcome, fake = scenario({}, task="REASONING")
    assert fake.calls == ["qwen3.8-max-0902"]
    assert outcome.selected_model == "qwen3.8-max-0902"
    assert not outcome.fallback_used


def t_coding_group():
    outcome, fake = scenario({}, task="CODING")
    assert fake.calls == ["kimi-k2.7-code"]


def t_translation_uses_budget_model():
    outcome, fake = scenario({}, task="TRANSLATION")
    assert fake.calls == ["qwen3.8-flash"]
    assert outcome.selection_reason.startswith("policy primary")


def t_image_task_only_vision():
    outcome, fake = scenario({}, task="IMAGE_UNDERSTANDING")
    assert fake.calls == ["qwen3.8-omni-flash"]
    # text-only models must appear in eligible order never:
    assert all(c not in fake.calls for c in ("glm-5.3", "kimi-k3"))


def t_timeout_triggers_fallback():
    outcome, fake = scenario(
        {"qwen3.8-flash": ["timeout"], "glm-5.2-fast-preview": ["ok"]}, task="SIMPLE_QA")
    assert fake.calls == ["qwen3.8-flash", "glm-5.2-fast-preview"]
    assert outcome.fallback_used is True
    assert outcome.result.model_id == "glm-5.2-fast-preview"
    assert "policy fallback#1" in outcome.selection_reason


def t_rate_limit_429_fallback():
    outcome, fake = scenario({"glm-5.3-prime": ["rate"], "qwen3.8-max-0902": ["ok"]}, task="MULTIPLE_CHOICE")
    assert fake.calls == ["glm-5.3-prime", "qwen3.8-max-0902"]
    assert outcome.fallback_used


def t_auth_error_no_loop():
    outcome, fake = scenario({"qwen3.8-flash": ["auth"]}, task="SIMPLE_QA")
    assert fake.calls == ["qwen3.8-flash"]  # exactly ONE attempt, no fallback loop
    assert outcome.result is None and outcome.error.category == "auth"


def t_disabled_model_skipped():
    m = registry.set_enabled("glm-5.2-fast-preview", False)
    try:
        outcome, fake = scenario(
            {"qwen3.8-flash": ["timeout"], "glm-5.2-fast-preview": ["ok"]}, task="SIMPLE_QA")
        assert "glm-5.2-fast-preview" not in fake.calls
        assert outcome.selected_model == "glm-5.3"  # fell through to third candidate
        skipped_ids = [s["model"] for s in outcome.skipped]
        assert "glm-5.2-fast-preview" in skipped_ids
    finally:
        registry.set_enabled("glm-5.2-fast-preview", True)


def t_max_two_fallbacks():
    script = {m: ["api"] for m in ("qwen3.8-flash", "glm-5.2-fast-preview", "glm-5.3")}
    outcome, fake = scenario(script, task="SIMPLE_QA")
    assert len(fake.calls) == 3  # 1 primary + 2 fallbacks, no more
    assert outcome.error


def t_circuit_breaker():
    health._state.clear()
    router_cfg = {"circuit_breaker_failures": 3, "circuit_cooldown_s": 60}
    for _ in range(3):
        health.record_failure("glm-5.3", "api", 100, "boom")
    ok, why = health.allows("glm-5.3", router_cfg)
    assert not ok and "circuit-open" in why
    # half-open after cooldown: force expiry, one probe allowed
    b = health._state["glm-5.3"]
    b["circuit_opened_at"] -= 120
    assert health.allows("glm-5.3", router_cfg)[0] is True
    assert health.allows("glm-5.3", router_cfg)[0] is False  # second blocked
    health.record_success("glm-5.3", 200)
    assert health.allows("glm-5.3", router_cfg)[0] is True
    assert health._state["glm-5.3"]["circuit"] == "closed"
    # sau circuit event, status chỉ có thể là DEGRADED/HEALTHY (không còn UNAVAILABLE)
    assert health.status("glm-5.3") in ("DEGRADED", "HEALTHY")
    health._state.clear()


def t_task_detector_groups():
    k = "programming"
    assert detect_task(req("ask", "def f():\n    x = 1/0\nZeroDivisionError at line 2"), k) == "DEBUGGING"
    assert detect_task(req("ask", "```python\ndef fib(n):\n    pass\n```"), k) == "CODING"
    assert detect_task(req("summarize", "abc"), "normal") == "SUMMARIZATION"
    assert detect_task(req("translate", "abc"), "normal") == "TRANSLATION"
    assert detect_task(req("ask", "a?"), "multiple-choice") == "MULTIPLE_CHOICE"
    assert detect_task(req("ask", "Thủ đô VN là gì?"), "normal") == "SIMPLE_QA"
    hard = "Cho dãy x_n = 2x_{n-1}+3 với x_1=1. Tính tổng 10 số hạng đầu và suy ra công thức tổng quát."
    assert detect_task(req("ask", hard), "normal") == "REASONING"


def t_benchmark_grading():
    b = BenchmarkRunner()
    assert b._grade_mcq("Đáp án: B. khí oxi", "B") == 1.0
    assert b._grade_mcq("Đáp án: C", "B") == 0.0
    assert b._grade_mcq("**B** — vì oxi là đơn chất", "B") == 1.0
    assert b._grade_number("Khoảng 13 giờ", [13]) == 1.0
    assert b._grade_number("17h", [13]) == 0.0
    assert b._grade_keyword("Biến đổi khí hậu khiến thời tiết cực đoan hơn ở Đông Nam Á",
                            ["biến đổi khí hậu", "Đông Nam Á"], []) == 1.0
    assert b._grade_keyword("mưa nhiều", ["nắng|nắng nóng"], []) < 1.0


def t_benchmark_run_persist(tmp_results=None):
    b = BenchmarkRunner()
    items = [
        {"id": "x1", "task": "SIMPLE_QA", "prompt": "q", "grading": "mcq", "expected_answer": "A", "forbidden_keywords": []},
        {"id": "x2", "task": "SIMPLE_QA", "prompt": "q", "grading": "number", "expected_numbers": [13], "forbidden_keywords": []},
    ]
    answers = {"glm-5.3": "Đáp án: A — nhiệt độ cực đại khoảng 13 giờ",
               "qwen3.8-flash": "Đáp án: A, 13 giờ"}

    async def fake_chat(model_id, prompt, images=None):
        return ChatResult(content=answers[model_id], latency_ms=100, model_id=model_id)

    orig_chat, orig_ds = ai_provider.chat, b.dataset
    ai_provider.chat = fake_chat
    b.dataset = lambda: items
    registry.set_router_setting("default_model", "glm-5.3")
    try:
        run = asyncio.run(b.run_async(["glm-5.3", "qwen3.8-flash"], "SIMPLE_QA"))
    finally:
        ai_provider.chat = orig_chat
        b.dataset = orig_ds
    s = run["summary"]
    assert s["glm-5.3"]["composite"] == 1.0
    assert s["qwen3.8-flash"]["composite"] == 1.0
    assert BenchmarkRunner.__init__.__globals__["RESULTS_FILE"].exists()


def t_router_respects_health():
    """UNAVAILABLE models are skipped with recorded reason."""
    health._state.clear()
    for _ in range(5):
        health.record_failure("qwen3.8-flash", "timeout", 50, "t")  # opens circuit (>=3)
    outcome, fake = scenario({}, task="SIMPLE_QA", keep_health=True)
    assert any(s["model"] == "qwen3.8-flash" and "circuit" in s["reason"] for s in outcome.skipped)
    health._state.clear()


if __name__ == "__main__":
    tests = [t_registry_loads, t_unknown_model_never_selected,
             t_unknown_model_rejected_via_provider, t_unverified_not_auto_selected,
             t_reasoning_group, t_coding_group, t_translation_uses_budget_model,
             t_image_task_only_vision, t_timeout_triggers_fallback,
             t_rate_limit_429_fallback, t_auth_error_no_loop, t_disabled_model_skipped,
             t_max_two_fallbacks, t_circuit_breaker, t_task_detector_groups,
             t_benchmark_grading, t_benchmark_run_persist, t_router_respects_health]
    for t in tests:
        check(t.__name__, t)
    # restore overrides + drop FAKE benchmark results (never poison real runs)
    for p in (model_registry.OVERRIDES_FILE, BenchmarkRunner.__init__.__globals__["RESULTS_FILE"]):
        if p.exists():
            p.unlink()
    print(f"\n{PASS} passed, {FAIL} failed")
    sys.exit(1 if FAIL else 0)
