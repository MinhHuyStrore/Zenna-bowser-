"""Focused tests for the Question Detector (no network, runs offline).

Execute from ./backend:  python tests\test_question_detector.py
"""

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.models.schemas import QuestionChoice, WebSelection  # noqa: E402
from app.services.question_detector import detect  # noqa: E402


def sel(text: str, choices: list[QuestionChoice] | None = None) -> WebSelection:
    return WebSelection(
        text=text,
        url="https://example.com/quiz",
        pageTitle="Quiz",
        contextBefore="",
        contextAfter="",
        choices=choices or [],
    )


def test_multiple_choice_letters():
    kind, choices = detect(sel("What is 2+2?\nA. 3\nB. 4\nC. 5\nD. 22"))
    assert kind == "multiple-choice", kind
    assert [c.label for c in choices] == ["A", "B", "C", "D"]


def test_multiple_choice_client_provided():
    kind, choices = detect(
        sel("Chọn đáp án đúng:", [QuestionChoice(label="A", text="Đúng"), QuestionChoice(label="B", text="Sai")])
    )
    assert kind == "multiple-choice"
    assert len(choices) == 2


def test_programming():
    kind, _ = detect(sel("```python\ndef fib(n):\n    return n\n```"))
    assert kind == "programming", kind


def test_programming_signals():
    kind, _ = detect(sel("public static void main(String[] args) {\n System.out.println(1);\n}"))
    assert kind == "programming", kind


def test_essay():
    kind, _ = detect(sel("Please discuss the causes of the First World War in your own words"))
    assert kind == "essay", kind


def test_normal():
    kind, _ = detect(sel("The mitochondria is the powerhouse of the cell."))
    assert kind == "normal", kind


def test_in_sentence_letters_are_not_choices():
    kind, _ = detect(sel("In the beginning God created the heaven and the earth. It was formless."))
    assert kind == "normal", kind


if __name__ == "__main__":
    fails = 0
    for name, fn in sorted(globals().items()):
        if name.startswith("test_") and callable(fn):
            try:
                fn()
                print(f"PASS {name}")
            except Exception as exc:  # noqa: BLE001
                fails += 1
                print(f"FAIL {name}: {exc}")
    sys.exit(1 if fails else 0)
