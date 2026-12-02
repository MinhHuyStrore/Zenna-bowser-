"""CONTEXT BUILDER SERVICE.

Turns a WebSelection + intent + detected question kind into a compact, safe
prompt. Never includes cookies, credentials or full page HTML — only the
bounded context the desktop client captured.
"""

from app.models.schemas import AiRequest, QuestionKind, WebSelection

_INTENT_VERBS = {
    "ask": "Trả lời câu hỏi của người dùng về nội dung đã chọn trên trang web.",
    "explain": "Giải thích rõ ràng, ngắn gọn nội dung đã chọn bằng ngôn ngữ của chính nội dung đó.",
    "summarize": "Tóm tắt nội dung đã chọn bằng ngôn ngữ của nội dung đó.",
    "translate": "Dịch nội dung đã chọn sang tiếng Việt (nếu nó không phải tiếng Việt; ngược lại dịch sang tiếng Anh).",
}


def build_prompt(req: AiRequest, kind: QuestionKind) -> str:
    sel: WebSelection = req.selection
    parts: list[str] = [_INTENT_VERBS[req.intent], ""]

    parts.append(f"Loại câu hỏi đã nhận diện: {kind}.")
    parts.append(f"Trang nguồn: {sel.page_title} ({sel.url})")

    if kind == "multiple-choice":
        labels = "\n".join(f"{c.label}. {c.text}" for c in _ordered(sel.choices))
        parts.append(f"Các đáp án:\n{labels}")
        parts.append(
            "Nêu chữ cái đáp án đúng trước (ví dụ: 'Đáp án: B'), sau đó giải thích "
            "ngắn gọn 1–2 câu vì sao đúng và vì sao các đáp án còn lại sai."
        )
    elif kind == "programming":
        parts.append(
            "Nếu đoạn chọn là mã nguồn: giải thích mã hoạt động thế nào và chỉ ra lỗi (nếu có). "
            "Nếu là bài tập lập trình: đưa lời giải đúng, tối giản, kèm mã chạy được."
        )
    elif kind == "essay":
        parts.append("Đây là câu hỏi tự luận: trả lời có cấu trúc, đúng trọng tâm, đủ ý chính.")

    parts.append("")
    parts.append("--- NGỮ CẢNH XUNG QUANH (tham khảo, không phải phần được chọn) ---")
    if sel.context_before:
        parts.append(f"Trước đoạn chọn: …{sel.context_before}")
    if sel.context_after:
        parts.append(f"Sau đoạn chọn: …{sel.context_after}")
    parts.append("--- NỘI DUNG NGƯỜI DÙNG CHỌN ---")
    parts.append(f'"""\n{sel.text}\n"""')
    parts.append("Ưu tiên nội dung và ngữ cảnh đã cung cấp ở trên. "
                 "Nếu câu hỏi cần kiến thức phổ thông để trả lời, hãy trả lời chính xác; "
                 "không bịa thêm dữ liệu chi tiết từ website.")

    return "\n".join(parts)


def _ordered(choices):
    return sorted(choices, key=lambda c: (len(c.label), c.label))
