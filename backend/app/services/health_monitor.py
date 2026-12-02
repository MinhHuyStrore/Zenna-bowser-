"""MODEL HEALTH MONITOR.

Per-model state derived ONLY from real request outcomes (plus admin probes) —
the system never calls every model on a timer (Phase 7 requirement).

Tracks: success/failure counts, rolling latency mean, timeouts, last success,
last error, token usage, estimated cost (null when no price table exists).

Statuses: HEALTHY | DEGRADED | UNAVAILABLE | DISABLED | UNVERIFIED
Circuit breaker: N consecutive failures open the circuit; after cooldown one
half-open probe is allowed through, success closes it again.
"""

import json
import threading
import time
from collections import deque
from typing import Any, Optional

from app.paths import HEALTH_FILE as STATE_FILE
WINDOW = 20  # rolling samples per model


class HealthMonitor:
    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._state: dict[str, dict[str, Any]] = {}
        self._last_saved = 0.0

    def _bucket(self, model_id: str) -> dict[str, Any]:
        return self._state.setdefault(
            model_id,
            {
                "samples": deque(maxlen=WINDOW),       # (ok, latency_ms, error_category)
                "timeouts": 0,
                "last_success": None,
                "last_error": None,
                "last_error_at": None,
                "prompt_tokens": 0,
                "completion_tokens": 0,
                "consecutive_failures": 0,
                "circuit": "closed",                   # closed | open
                "circuit_opened_at": 0.0,
                "probes": 0,
                "failures": 0,
            },
        )

    # ---- recording ----------------------------------------------------------

    def record_success(self, model_id: str, latency_ms: int, usage: Optional[dict] = None) -> None:
        with self._lock:
            b = self._bucket(model_id)
            b["samples"].append((True, latency_ms, None))
            b["last_success"] = time.time()
            b["consecutive_failures"] = 0
            b["circuit"] = "closed"
            if usage:
                b["prompt_tokens"] += int(usage.get("prompt_tokens") or 0)
                b["completion_tokens"] += int(usage.get("completion_tokens") or 0)
            self._maybe_save()

    def record_failure(self, model_id: str, category: str, latency_ms: int, message: str = "") -> None:
        """category: timeout | rate_limit | network | auth | api | invalid.

        auth/invalid are REJECTING errors: they don't open the circuit and
        are recorded as 0-latency meta failures only via record_rejection.
        """
        if category in ("auth", "invalid"):
            self.record_rejection(model_id, category, message)
            return
        with self._lock:
            b = self._bucket(model_id)
            b["samples"].append((False, latency_ms, category))
            b["failures"] += 1
            b["consecutive_failures"] += 1
            if category == "timeout":
                b["timeouts"] += 1
            b["last_error"] = f"{category}: {message[:180]}"
            b["last_error_at"] = time.time()
            if b["circuit"] == "open":
                # failure during half-open probe → full backoff window again
                b["circuit_opened_at"] = time.time()
            self._maybe_save()

    def record_rejection(self, model_id: str, category: str, message: str) -> None:
        with self._lock:
            b = self._bucket(model_id)
            b["last_error"] = f"{category}: {message[:180]}"
            b["last_error_at"] = time.time()
            self._maybe_save()

    # ---- circuit breaker ----------------------------------------------------

    def circuit_open(self, model_id: str, failures_threshold: int, cooldown_s: float) -> bool:
        """True when the model must be skipped. Opens after N consecutive
        failures; re-enters half-open (returns False once, tracked by callers)
        after cooldown."""
        with self._lock:
            b = self._bucket(model_id)
            if b["circuit"] != "open":
                if b["consecutive_failures"] >= failures_threshold:
                    b["circuit"] = "open"
                    b["circuit_opened_at"] = time.time()
                    return True
                return False
            if time.time() - b["circuit_opened_at"] >= cooldown_s:
                # Cooldown elapsed: allow exactly ONE half-open probe by
                # re-stamping the clock; success later closes the circuit,
                # another failure keeps it open for the next cooldown.
                b["circuit_opened_at"] = time.time()
                return False
            return True

    # ---- status -------------------------------------------------------------

    def status(self, model_id: str, degraded_latency_ms: int = 20000) -> str:
        m_count = None
        try:
            from app.services.model_registry import registry
            m_count = registry.get(model_id)
        except Exception:  # pragma: no cover - import safety
            pass
        if m_count is None:
            return "UNVERIFIED"
        if not m_count.get("enabled"):
            return "DISABLED"
        if not m_count.get("verified"):
            return "UNVERIFIED"
        with self._lock:
            b = self._state.get(model_id)
        if not b or not b["samples"]:
            return "HEALTHY"
        rows = list(b["samples"])
        recent = rows[-10:]
        fails = sum(1 for ok, _, _ in recent if not ok)
        lat = [l for ok, l, _ in recent if ok and l]
        avg = sum(lat) / len(lat) if lat else 0
        circuit_closed = b.get("circuit", "closed") == "closed"
        last_ok = bool(recent[-1][0])
        # Recovery-aware: circuit closed AND latest call succeeded → never
        # UNAVAILABLE; a model still showing an open circuit → at best DEGRADED.
        if fails >= len(recent) * 0.6 and not (circuit_closed and last_ok):
            return "UNAVAILABLE"
        if fails > len(recent) * 0.3 or avg > degraded_latency_ms or not circuit_closed:
            return "DEGRADED"
        return "HEALTHY"

    def allows(self, model_id: str, router: dict[str, Any]) -> tuple[bool, str]:
        """Gate for the router: returns (ok, reason_when_not)."""
        thr = int(router.get("circuit_breaker_failures", 3))
        cd = float(router.get("circuit_cooldown_s", 60))
        if self.circuit_open(model_id, thr, cd):
            return False, f"circuit-open (retry in {max(0, cd - (time.time() - self._circuit_opened_at(model_id))):.0f}s)"
        return True, ""

    def _circuit_opened_at(self, model_id: str) -> float:
        b = self._state.get(model_id) or {}
        return float(b.get("circuit_opened_at") or 0.0)

    def snapshot(self, model_id: str, degraded_latency_ms: int = 20000) -> dict[str, Any]:
        with self._lock:
            b = dict(self._state.get(model_id, {}))
            samples = list(b.get("samples", ()))
        ok = [s for s in samples if s[0]]
        lat = [s[1] for s in ok]
        return {
            "status": self.status(model_id, degraded_latency_ms),
            "samples": len(samples),
            "success_rate": round(len(ok) / len(samples), 2) if samples else None,
            "avg_latency_ms": round(sum(lat) / len(lat)) if lat else None,
            "last_latency_ms": samples[-1][1] if samples else None,
            "timeouts": b.get("timeouts", 0),
            "probes": b.get("probes", 0),
            "last_success": b.get("last_success"),
            "last_error": b.get("last_error"),
            "prompt_tokens": b.get("prompt_tokens", 0),
            "completion_tokens": b.get("completion_tokens", 0),
            "estimated_cost": None,  # no published price list => never faked
            "circuit": b.get("circuit", "closed"),
        }

    def bump_probe(self, model_id: str) -> None:
        with self._lock:
            self._bucket(model_id)["probes"] += 1
            self._maybe_save()

    # ---- persistence (throttled; process state, safe to lose mid-write) ----

    def _maybe_save(self) -> None:
        if time.time() - self._last_saved < 5:
            return
        self._last_saved = time.time()
        try:
            out = {
                mid: {**b, "samples": list(b["samples"])} if isinstance(b.get("samples"), deque) else b
                for mid, b in self._state.items()
            }
            STATE_FILE.write_text(json.dumps(out, ensure_ascii=False, default=str), encoding="utf-8")
        except OSError:
            pass

    def load_persisted(self) -> None:
        """Best-effort restore on boot so history survives restarts."""
        if not STATE_FILE.exists():
            return
        try:
            data = json.loads(STATE_FILE.read_text(encoding="utf-8"))
        except (json.JSONDecodeError, OSError):
            return
        with self._lock:
            for mid, b in data.items():
                bucket = self._bucket(mid)
                rows = b.get("samples") or []
                for row in rows[-WINDOW:]:
                    try:
                        bucket["samples"].append((bool(row[0]), int(row[1]), row[2]))
                    except (TypeError, ValueError, IndexError):
                        continue
                bucket["timeouts"] = int(b.get("timeouts") or 0)
                bucket["last_success"] = b.get("last_success")
                bucket["last_error"] = b.get("last_error")
                bucket["last_error_at"] = b.get("last_error_at")
                bucket["prompt_tokens"] = int(b.get("prompt_tokens") or 0)
                bucket["completion_tokens"] = int(b.get("completion_tokens") or 0)


health = HealthMonitor()
