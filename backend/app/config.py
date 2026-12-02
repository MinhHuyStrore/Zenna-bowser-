"""CENTRAL AI CONFIGURATION — single source of truth for ZENA_AI_* variables.

Precedence: real environment variables > backend/.env > built-in defaults.
The API key exists ONLY here (backend). It never crosses into the Electron
renderer, preload, IPC payloads or logs.

Supported variables (backend/.env):
  ZENA_AI_PROVIDER   openai-compatible (default) — AI Box gateway speaks this dialect
  ZENA_AI_BASE_URL   default https://api.ai-box.vn/v1
  ZENA_AI_API_KEY    REQUIRED for generative answers; empty ⇒ backend stays in
                     clearly-labelled local mode (no fake API responses)
  ZENA_AI_MODEL      default glm-5.3 (also tested: ds/deepseek-v4-pro,
                     ds/deepseek-flash, kimi-k3, qwen3.8-max)
  ZENA_AI_TIMEOUT    seconds, default 60
  ZENA_AI_TEMPERATURE default 0.3
  ZENA_AI_MAX_TOKENS optional override of the per-model default budget
"""

import os
from dataclasses import dataclass

from dotenv import load_dotenv

from app.paths import ENV_FILE

load_dotenv(ENV_FILE)

DEFAULT_BASE_URL = "https://api.ai-box.vn/v1"
DEFAULT_MODEL = "glm-5.3"

# Models are NOT assumed equivalent — each gets its own completion budget
# unless ZENA_AI_MAX_TOKENS overrides it.
MODEL_PROFILES: dict[str, dict] = {
    "glm-5.3":            {"max_tokens": 4096},
    "glm-5.3-prime":      {"max_tokens": 8192},  # heavy reasoning needs room
    "ds/deepseek-v4-pro": {"max_tokens": 4096},
    "ds/deepseek-flash":  {"max_tokens": 4096},
    "kimi-k3":            {"max_tokens": 4096},
    "qwen3.8-max":        {"max_tokens": 4096},
    "qwen3.8-max-0902":   {"max_tokens": 4096},
}
DEFAULT_PROFILE: dict = {"max_tokens": 2048}


@dataclass(frozen=True)
class AISettings:
    provider: str
    base_url: str
    api_key: str
    model: str
    timeout_s: float
    temperature: float
    max_tokens: int


def get_ai_settings() -> AISettings:
    model = (os.environ.get("ZENA_AI_MODEL") or DEFAULT_MODEL).strip()
    profile = MODEL_PROFILES.get(model, DEFAULT_PROFILE)
    override = os.environ.get("ZENA_AI_MAX_TOKENS", "").strip()
    try:
        max_tokens = int(override) if override else int(profile["max_tokens"])
    except ValueError:
        max_tokens = int(profile["max_tokens"])
    try:
        timeout_s = float(os.environ.get("ZENA_AI_TIMEOUT", "60"))
    except ValueError:
        timeout_s = 60.0
    try:
        temperature = float(os.environ.get("ZENA_AI_TEMPERATURE", "0.3"))
    except ValueError:
        temperature = 0.3

    return AISettings(
        provider=(os.environ.get("ZENA_AI_PROVIDER") or "openai-compatible").strip(),
        base_url=(os.environ.get("ZENA_AI_BASE_URL") or DEFAULT_BASE_URL).strip().rstrip("/"),
        api_key=(os.environ.get("ZENA_AI_API_KEY") or "").strip(),
        model=model,
        timeout_s=max(5.0, min(600.0, timeout_s)),
        temperature=max(0.0, min(2.0, temperature)),
        max_tokens=max(128, max_tokens),
    )
