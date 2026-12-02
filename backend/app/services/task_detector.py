"""TASK DETECTOR.

Heuristic-only mapping from (intent, question-detector kind, selection text,
media attachments) to the 14 task classes. Per spec Phase 3:
  • reuses the existing Question Detector output,
  • no extra AI/API calls,
  • deterministic and cheap.

Task classes: SIMPLE_QA, MULTIPLE_CHOICE, REASONING, ESSAY, CODING,
DEBUGGING, TRANSLATION, SUMMARIZATION, IMAGE_UNDERSTANDING, IMAGE_GENERATION,
VIDEO_GENERATION, AUDIO, EMBEDDING, RERANKING.

Only the first nine can originate from the browser overlay today (text
selection + optional future image attachment); the rest exist for direct API
use and are never produced by detect().
"""

import re

from app.models.schemas import AiRequest

# Final task names (UPPER_SNAKE) — these are the routing keys in ai_registry.json.
_ERROR_TRACE = re.compile(
    r"(traceback \(most recent call last\)|exception|error:|segfault|null pointer|"
    r"panic:|fatal|undefined reference|compile error|lỗi:|exception:|"
    r"at \w+\..+\(.*:\d+:\d+\)|file \"[^\"]+\", line \d+)",
    re.IGNORECASE,
)
_REASONING_HINTS = re.compile(
    r"(\bprove\b|\bderive\b|\bcalculate\b|\bhow many\b|\blogic\b|\bif\b.{0,80}\bthen\b|"
    r"\bevaluate\b|\bsequence\b|\bpattern\b|\bsum of\b|\bprobability\b|"
    r"chứng minh|tính (?:giá trị|tổng|số)|bao nhiêu|suy luận|qui luật|quy luật|"
    r"nếu .{0,60} thì|loại (?:nào|nào sau đây)|tại sao|vì sao)",
    re.IGNORECASE,
)
_MATH_EXPR = re.compile(r"(\d+\s*[+\-*/^]\s*\d+|∑|∫|√|x\^?\d?)")
_CODE_BLOCK = re.compile(r"```[\s\S]*?```")


def detect(req: AiRequest, detector_kind: str) -> str:
    """Map intent + question-detector classification to a routing task."""
    # Media attachment wins if present (future-proof; overlay sends none today).
    if req.images:
        return "IMAGE_UNDERSTANDING"

    intent = req.intent
    if intent == "summarize":
        return "SUMMARIZATION"
    if intent == "translate":
        return "TRANSLATION"

    text = req.selection.text

    if detector_kind == "multiple-choice":
        return "MULTIPLE_CHOICE"

    if detector_kind == "programming":
        # Error/trace signals inside or around the selection => DEBUGGING.
        corpus = text + " " + req.selection.context_before + " " + req.selection.context_after
        if _ERROR_TRACE.search(corpus) or re.search(r"(sai|bug|không chạy|lỗi|error|fix|sửa)", text, re.IGNORECASE):
            return "DEBUGGING"
        return "CODING"

    # intent == ask/explain on plain text
    if _is_reasoning(text):
        return "REASONING"
    return "SIMPLE_QA"


def _is_reasoning(text: str) -> bool:
    if _CODE_BLOCK.search(text):
        return True  # code question without fence classification → heavier lane
    hints = len(_REASONING_HINTS.findall(text))
    math = len(_MATH_EXPR.findall(text))
    words = len(text.split())
    # Multi-constraint math/logic phrasing or explicit proof words.
    return hints >= 2 or (hints + math >= 1 and words >= 12 and math >= 1) or (math >= 2)
