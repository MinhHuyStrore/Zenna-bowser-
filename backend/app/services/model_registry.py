"""MODEL REGISTRY SERVICE.

Loads the declarative registry (`app/data/ai_registry.json`) once, layers
runtime user overrides (enable/disable, pinned default, router settings) from
`app/data/registry_overrides.json`, and answers capability queries.

No model policy is hardcoded in other modules — Phase 2 requirement: the JSON
files are the single source of truth.
"""

import json
import threading
from typing import Any, Optional

from app.paths import OVERRIDES_FILE, REGISTRY_FILE


class ModelRegistry:
    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._models: dict[str, dict[str, Any]] = {}
        self._policies: dict[str, list[str]] = {}
        self._router: dict[str, Any] = {}
        self._providers: dict[str, dict[str, str]] = {}
        self._default_model: str = "glm-5.3"
        self._loaded = False

    # ---- loading ----------------------------------------------------------

    def load(self) -> None:
        with self._lock:
            raw = json.loads(REGISTRY_FILE.read_text(encoding="utf-8"))
            self._providers = raw.get("providers", {})
            self._models = {m["model_id"]: dict(m) for m in raw.get("models", [])}
            self._policies = {k: list(v) for k, v in raw.get("policies", {}).items() if not k.startswith("_")}
            self._router = dict(raw.get("router", {}))
            self._default_model = raw.get("default_model", "glm-5.3")
            self._apply_overrides()
            self._loaded = True

    def _apply_overrides(self) -> None:
        """User/UI mutations survive restarts; unknown or stale ids are ignored."""
        if not OVERRIDES_FILE.exists():
            return
        try:
            ov = json.loads(OVERRIDES_FILE.read_text(encoding="utf-8"))
        except (json.JSONDecodeError, OSError):
            return
        for model_id, patch in (ov.get("models") or {}).items():
            m = self._models.get(model_id)
            if not m:
                continue
            if "enabled" in patch:
                m["enabled"] = bool(patch["enabled"])
            if "pinned" in patch:
                m["pinned"] = bool(patch["pinned"])
        if isinstance(ov.get("router"), dict):
            self._router.update(ov["router"])
        if isinstance(ov.get("default_model"), str) and ov["default_model"] in self._models:
            self._default_model = ov["default_model"]

    def _persist_overrides(self) -> None:
        ov = {
            "models": {
                mid: {"enabled": m["enabled"], "pinned": bool(m.get("pinned", False))}
                for mid, m in self._models.items()
            },
            "router": self._router,
            "default_model": self._default_model,
        }
        OVERRIDES_FILE.write_text(json.dumps(ov, indent=2, ensure_ascii=False), encoding="utf-8")

    def _ensure(self) -> None:
        if not self._loaded:
            self.load()

    # ---- queries ----------------------------------------------------------

    def get(self, model_id: str) -> Optional[dict[str, Any]]:
        self._ensure()
        return self._models.get(model_id)

    def list_models(self) -> list[dict[str, Any]]:
        self._ensure()
        return [dict(m) for m in self._models.values()]

    def base_url(self, model: dict[str, Any]) -> str:
        prov = self._providers.get(model.get("provider", ""), {})
        return prov.get("base_url", "https://api.ai-box.vn/v1")

    def policies(self) -> dict[str, list[str]]:
        self._ensure()
        return {k: list(v) for k, v in self._policies.items()}

    def router_settings(self) -> dict[str, Any]:
        self._ensure()
        return dict(self._router)

    @property
    def default_model(self) -> str:
        self._ensure()
        return self._default_model

    def auto_selectable(self, model_id: str) -> bool:
        """Verified + enabled + has text capability (video/image-gen are out
        of the overlay routing loop by design)."""
        m = self.get(model_id)
        return bool(m and m.get("verified") and m.get("enabled") and m.get("supports_text"))

    def supports_task(self, model_id: str, task: str) -> bool:
        m = self.get(model_id)
        if not m:
            return False
        caps = {c.lower() for c in m.get("task_capabilities", [])}
        return task.lower() in caps

    def needs_vision(self, task: str) -> bool:
        return task == "IMAGE_UNDERSTANDING"

    # ---- mutations (settings UI / admin API) ------------------------------

    def set_enabled(self, model_id: str, enabled: bool) -> dict[str, Any]:
        with self._lock:
            m = self._models.get(model_id)
            if not m:
                raise KeyError(model_id)
            m["enabled"] = bool(enabled)
            self._persist_overrides()
            return dict(m)

    def set_pinned(self, model_id: str, pinned: bool) -> dict[str, Any]:
        """Pinned = user locks a model as preferred default (Phase 9)."""
        with self._lock:
            m = self._models.get(model_id)
            if not m:
                raise KeyError(model_id)
            m["pinned"] = bool(pinned)
            if pinned:
                self._default_model = model_id
            self._persist_overrides()
            return dict(m)

    def set_router_setting(self, key: str, value: Any) -> None:
        allowed = {
            "enabled", "auto_fallback", "max_fallbacks", "cost_optimization",
            "quality_priority", "circuit_breaker_failures", "circuit_cooldown_s",
            "degraded_latency_ms", "default_model",
        }
        if key not in allowed:
            raise ValueError(f"unknown router setting: {key}")
        with self._lock:
            if key == "default_model":
                if value not in self._models:
                    raise KeyError(value)
                self._default_model = value
            else:
                self._router[key] = value
            self._persist_overrides()


registry = ModelRegistry()
