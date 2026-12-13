"""Is a typed message a student's name? Read while an assessment waits for the name (``sys.typed_name``), so a
question typed at that moment ("học phí bao nhiêu vậy") reaches the agent instead of becoming the name."""
from agent_runtime.sessions.errors import RuntimeSessionError
from agent_runtime.sessions.services.turn_input import validate_display_name, without_name_lead_ins

MAX_NAME_WORDS = 4
# Words of questions and requests that are no Vietnamese name; one of them means "not a name". Words that are
# also names (Trung, Công, Đăng, Thế, Tư, Năm, Lương…) stay out: their partner word catches the phrase instead.
_NOT_NAME = frozenset({
    "học", "phí", "bao", "nhiêu", "gì", "sao", "nào", "không", "ko", "hông", "muốn", "ngành", "trường", "cho",
    "hỏi", "làm", "bài", "được", "có", "đâu", "mấy", "vậy", "chưa", "điểm", "xét", "tuyển", "thi", "ký",
    "vấn", "giúp", "biết", "là", "mình", "em", "tôi", "tớ", "bạn", "ơi", "ok", "oke", "okay", "hello", "hi",
    "chào", "xin", "cảm", "ơn", "thôi", "bỏ", "qua", "tiếp", "bắt", "đầu", "kết", "quả", "nghề", "việc",
    "nghệ", "tin", "kinh", "tế", "đẳng", "cấp", "lớp", "tháng", "ngày", "test", "khám", "phá", "tính", "cách",
    "câu",
})


def typed_name(text: str | None) -> str | None:
    """The name in a typed message, without lead-ins like "mình tên"; None when the message does not read as one."""
    if not text:
        return None
    value = without_name_lead_ins(text)
    words = value.split(" ")
    if not value or len(words) > MAX_NAME_WORDS or any(word.casefold() in _NOT_NAME for word in words):
        return None
    try:
        return validate_display_name(value)
    except RuntimeSessionError:  # digits, punctuation, "?": not a name
        return None
