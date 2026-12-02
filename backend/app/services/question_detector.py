"""QUESTION DETECTOR SERVICE.

Classifies captured page selections into: multiple-choice, essay, programming
or normal text, and gathers the answer choices into a normalized structure.

Responsibility boundary (per spec): this module ONLY classifies and prepares
context. It never calls an AI provider and never mutates any website.
"""

import re

from app.models.schemas import QuestionChoice, WebSelection

# --- Patterns ---------------------------------------------------------------

# "A. xxx", "(B) xxx", "1) xxx", "3. xxx" — option marker + separator required.
_CHOICE_LINE = re.compile(
    r"^\s*\(?\s*(?P<label>[A-Ha-h]|\d{1,2})\s*[.\)、,，:：]\s*(?P<text>\S.{0,2000})$"
)

_CODE_FENCES = re.compile(r"```[\s\S]*?```|<pre[\s>]", re.IGNORECASE)
_CODE_SIGNALS = re.compile(
    r"\b(?:def |class |import |from \w+ import|#include|public static|func |fn |const |let |var |=>|\{\s*$|"
    r"SELECT |INSERT |UPDATE |DELETE FROM|print\(|console\.log|System\.out|printf\()",
    re.MULTILINE,
)
_ESSAY_SIGNALS = re.compile(
    r"(?:write|describe|discuss|explain|analyze|compare|argue|essay|paragraph|in your own words|"
    r"viết|phân tích|so sánh|nêu|trình bày)",
    re.IGNORECASE,
)


def _parse_choice_lines(text: str) -> list[QuestionChoice]:
    """Extract A/B/C… or 1/2/3… option lines from the selection itself."""
    choices: list[QuestionChoice] = []
    for line in text.splitlines():
        m = _CHOICE_LINE.match(line)
        if not m:
            continue
        label = m.group("label").strip().upper() if m.group("label") else ""
        body = m.group("text").strip()
        if not label or not body:
            continue
        # Ignore bare numbered sentences like "The 1. rule says..." by requiring
        # the marker to be plausible (letter, or small number).
        if len(label) > 2:
            continue
        choices.append(QuestionChoice(label=label, text=body))
        if len(choices) >= 12:
            break
    return choices


def _merge_page_choices(selection: WebSelection) -> list[QuestionChoice]:
    """Prefer choices already detected client-side; fall back to parsing."""
    if selection.choices:
        return selection.choices[:12]
    return _parse_choice_lines(selection.text)


def _looks_programming(text: str) -> bool:
    if _CODE_FENCES.search(text):
        return True
    hits = len(_CODE_SIGNALS.findall(text))
    lines = [l for l in text.splitlines() if l.strip()]
    return hits >= 2 or (hits >= 1 and len(lines) >= 3)


def detect(selection: WebSelection) -> tuple[str, list[QuestionChoice]]:
    """Return (question_kind, normalized_choices) for the captured selection."""
    choices = _merge_page_choices(selection)

    # Multiple choice: >= 2 option lines that look parallel.
    if len(choices) >= 2:
        return "multiple-choice", choices

    text = selection.text
    if _looks_programming(text):
        return "programming", choices

    if _ESSAY_SIGNALS.search(text):
        words = len(text.split())
        if text.rstrip().endswith(("?", "？", ":", "…")) or words >= 10:
            return "essay", choices

    return "normal", choices
