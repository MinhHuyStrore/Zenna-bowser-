"""BENCHMARK ENGINE (Phase 8).

Runs `app/data/benchmark_dataset.json` items against candidate models and
scores with PRE-DEFINED expectations — deterministic checks (mcq letter,
number, keyword/regex alternation) plus rubric judging by TWO different
verified models for subjective tasks. The model under test never judges its
own answer. Results persist to benchmark_results.json and feed the router's
quality_priority mode.

No fabricated numbers: metrics come only from real API calls; cost stays null
(AI Box publishes no price list).
"""

import asyncio
import json
import re
import threading
import time
from pathlib import Path
from typing import Any, Optional

from app.paths import BENCHMARK_DATASET_FILE as DATASET_FILE
from app.paths import BENCHMARK_RESULTS_FILE as RESULTS_FILE
from app.services import ai_provider
from app.services.ai_provider import AIProviderError
from app.services.model_registry import registry

# Judges must be text-capable verified models; both average their 1-5 scores.
JUDGE_POOL = ["glm-5.3", "qwen3.8-max-0902", "kimi-k3", "glm-5.3-prime"]

_MCQ_RE = re.compile(r"đáp\s*án\s*[:\-]?\s*\**\s*([A-D])", re.IGNORECASE)
_BARE_LETTER = re.compile(r"^\**([A-D])\**\s*[.:)]", re.IGNORECASE)
_NUM_RE = re.compile(r"(?<![\d.])(\d+(?:[.,]\d+)?)(?![\d.])")


class BenchmarkRunner:
    def __init__(self) -> None:
        self._lock = threading.Lock()
        self.status: dict[str, Any] = {"running": False, "done": 0, "total": 0, "phase": ""}
        self.results: dict[str, Any] = {}
        if RESULTS_FILE.exists():
            try:
                self.results = json.loads(RESULTS_FILE.read_text(encoding="utf-8"))
            except (json.JSONDecodeError, OSError):
                self.results = {}

    # ---- scoring primitives -------------------------------------------------

    @staticmethod
    def _grade_mcq(answer: str, expected: str) -> float:
        m = _MCQ_RE.search(answer) or _BARE_LETTER.match(answer.strip())
        if not m:
            # last resort: letter appears alone
            m2 = re.search(r"\b([A-D])\b", answer)
            got = m2.group(1).upper() if m2 else ""
        else:
            got = m.group(1).upper()
        return 1.0 if got == expected.upper() else 0.0

    @staticmethod
    def _grade_number(answer: str, expected: list[float]) -> float:
        # Normalize commas-as-decimal points then collect integer candidates.
        raw = _NUM_RE.findall(answer.replace(",", "."))
        vals = set()
        for r in raw:
            try:
                f = float(r)
                vals.add(int(f) if abs(f - int(f)) < 1e-9 else f)
            except ValueError:
                continue
        return 1.0 if any(e in vals for e in expected) else 0.0

    @staticmethod
    def _grade_keyword(answer: str, keywords: list[str], forbidden: list[str]) -> float:
        low = answer.lower()
        if any(re.search(f.lower(), low) for f in forbidden):
            return 0.0
        if not keywords:
            return 0.0
        hits = sum(1 for kw in keywords if any(re.search(k.lower(), low) for k in kw.split("|")))
        return hits / len(keywords)

    async def _judge(self, prompt: str, answer: str, rubric: str, exclude: str) -> Optional[float]:
        judges = [j for j in JUDGE_POOL if j != exclude and registry.auto_selectable(j)]
        judges = judges[:2]
        if not judges:
            return None
        scores = []
        for j in judges:
            jp = (
                "Bạn là giám khảo benchmark. Chấm câu trả lời theo rubric, chỉ xuất "
                'JSON dạng {"score": N} với N nguyên 1..5.\n'
                f"RUBRIC: {rubric}\n\nCÂU HỎI: {prompt}\n\nCÂU TRẢ LỜI CẦN CHẤM:\n{answer[:4000]}"
            )
            try:
                res = await ai_provider.chat(j, jp)
                m = re.search(r'"?score"?\s*[:=]\s*([1-5])', res.content)
                if m:
                    scores.append(int(m.group(1)))
            except AIProviderError:
                continue
        if not scores:
            return None
        return (sum(scores) / len(scores)) / 5.0  # normalize to 0..1

    async def grade(self, item: dict, answer: str, model_id: str) -> dict[str, Any]:
        g = item["grading"]
        if g == "mcq":
            s = self._grade_mcq(answer, item["expected_answer"])
            det = "deterministic"
        elif g == "number":
            s = self._grade_number(answer, item.get("expected_numbers", []))
            det = "deterministic"
        elif g == "keyword":
            s = self._grade_keyword(answer, item.get("expected_keywords", []), item.get("forbidden_keywords", []))
            det = "deterministic"
        else:  # judge
            s = await self._judge(item["prompt"], answer, item.get("rubric", ""), exclude=model_id)
            det = "dual-judge"
            if s is None:
                return {"score": None, "method": det, "note": "judges-unavailable"}
        return {"score": round(s, 3), "method": det}

    # ---- run -----------------------------------------------------------------

    def dataset(self) -> list[dict]:
        return json.loads(DATASET_FILE.read_text(encoding="utf-8"))["items"]

    def tasks_for_models(self, model_ids: list[str], task_filter: Optional[str] = None) -> list[dict]:
        items = self.dataset()
        return [
            it for it in items
            if (task_filter is None or it["task"] == task_filter)
            and any(registry.supports_task(m, it["task"].lower()) for m in model_ids)
        ]

    async def run_async(self, model_ids: Optional[list[str]] = None, task: Optional[str] = None) -> dict:
        with self._lock:
            if self.status["running"]:
                raise RuntimeError("benchmark already running")

        models = model_ids or [
            m["model_id"] for m in registry.list_models()
            if m.get("verified") and m.get("enabled") and m.get("supports_text")
            and m["model_id"] not in ("text-embedding-v4", "qwen3-rerank")
        ]
        items = self.tasks_for_models(models, task)
        plan = [(mid, it) for it in items for mid in models if registry.supports_task(mid, it["task"].lower())]

        run = {
            "started_at": time.time(),
            "finished_at": None,
            "dataset_hash": len(items),
            "runs": {},   # model_id -> { per item ... }
        }
        with self._lock:
            self.status.update({"running": True, "done": 0, "total": len(plan), "phase": task or "all"})

        for model_id, item in plan:
            entry = run["runs"].setdefault(
                model_id,
                {"scores": {}, "latencies": [], "failures": 0, "prompt_tokens": 0, "completion_tokens": 0},
            )
            rec: dict[str, Any] = {}
            t0 = time.time()
            try:
                res = await ai_provider.chat(model_id, item["prompt"])
                rec.update({"ok": True, "latency_ms": res.latency_ms, "preview": res.content[:160]})
                entry["latencies"].append(res.latency_ms)
                entry["prompt_tokens"] += (res.usage or {}).get("prompt_tokens", 0)
                entry["completion_tokens"] += (res.usage or {}).get("completion_tokens", 0)
                rec["grade"] = await self.grade(item, res.content, model_id)
            except AIProviderError as exc:
                rec.update({"ok": False, "error": exc.message[:200], "category": exc.category,
                            "latency_ms": int((time.time() - t0) * 1000)})
                entry["failures"] += 1
            except Exception as exc:  # noqa: BLE001
                rec.update({"ok": False, "error": f"{type(exc).__name__}: {str(exc)[:150]}",
                            "category": "engine", "latency_ms": int((time.time() - t0) * 1000)})
                entry["failures"] += 1
            entry["scores"][item["id"]] = rec
            with self._lock:
                self.status["done"] += 1

        # aggregate
        summary: dict[str, Any] = {}
        for model_id, blob in run["runs"].items():
            task_groups: dict[str, list[float]] = {}
            for it in items:
                if it["id"] in blob["scores"]:
                    g = blob["scores"][it["id"]].get("grade") or {}
                    if g.get("score") is not None:
                        task_groups.setdefault(it["task"], []).append(g["score"])
            per_task = {
                t: {"mean": round(sum(v) / len(v), 3), "n": len(v)} for t, v in task_groups.items()
            }
            allv = [s for v in task_groups.values() for s in v]
            lat = blob["latencies"]
            summary[model_id] = {
                "composite": round(sum(allv) / len(allv), 3) if allv else None,
                "per_task": per_task,
                "avg_latency_ms": round(sum(lat) / len(lat)) if lat else None,
                "failures": blob["failures"],
                "total_items": len(blob["scores"]),
                "estimated_cost": None,
            }
        run["summary"] = summary
        run["finished_at"] = time.time()

        with self._lock:
            key = task or "ALL"
            self.results.setdefault("runs", {})[key] = run
            RESULTS_FILE.write_text(json.dumps(self.results, ensure_ascii=False, indent=1, default=str), encoding="utf-8")
            self.status["running"] = False
            self.status["phase"] = "done"
        return run

    def run(self, model_ids: Optional[list[str]] = None, task: Optional[str] = None) -> dict:
        """Blocking helper (spins its own loop when called outside one)."""
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            loop = None
        if loop:
            asyncio.create_task(self.run_async(model_ids, task))
            return {"started": True}
        return asyncio.run(self.run_async(model_ids, task))

    def status_snapshot(self) -> dict[str, Any]:
        with self._lock:
            return dict(self.status)

    def task_scores(self, task: Optional[str] = None) -> dict[str, dict]:
        """model_id -> {composite, per_task} from the latest stored run."""
        for run in reversed(list((self.results.get("runs") or {}).values())):
            s = run.get("summary") or {}
            if task:
                out = {}
                for mid, v in s.items():
                    pt = (v.get("per_task") or {}).get(task)
                    if pt:
                        out[mid] = {"composite": pt["mean"], "n": pt["n"]}
                if out:
                    return out
            if s:
                return {mid: {"composite": v.get("composite")} for mid, v in s.items() if v.get("composite") is not None}
        return {}


benchmark = BenchmarkRunner()


def task_scores(task: str) -> dict[str, dict]:
    return benchmark.task_scores(task)
