"""Is a typed message a student's name? Read while an assessment waits for the name (``sys.typed_name``), so a
question typed at that moment ("học phí bao nhiêu vậy") reaches the agent instead of becoming the name."""
import re
import unicodedata

from agent_runtime.sessions.errors import RuntimeSessionError
from agent_runtime.sessions.services.turn_input import validate_display_name

MAX_NAME_WORDS = 4
# Lead-ins a student puts before the name, longest first so "mình tên là" wins over "mình tên".
_PREFIXES = sorted((
    "mình tên là", "mình tên", "tên mình là", "tên mình", "em tên là", "em tên", "tên em là", "tên em",
    "tôi tên là", "tôi tên", "tên tôi là", "tên tôi", "tớ tên là", "tớ tên", "tên tớ là", "tên tớ",
    "cứ gọi mình là", "gọi mình là", "mình là", "em là", "tôi là", "tớ là", "tên là", "tên",
), key=len, reverse=True)
_SUFFIXES = ("nha", "nhé", "nhe", "ạ", "á", "nè", "đó", "ha")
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
_SPACES = re.compile(r"\s+")


def typed_name(text: str | None) -> str | None:
    """The name in a typed message, without lead-ins like "mình tên"; None when the message does not read as one."""
    if not text:
        return None
    value = _SPACES.sub(" ", unicodedata.normalize("NFC", text)).strip().rstrip(".!~ ")
    lowered = value.casefold()
    for prefix in _PREFIXES:
        if lowered.startswith(prefix + " "):
            value, lowered = value[len(prefix) + 1:].strip(), lowered[len(prefix) + 1:].strip()
            break
    words = value.split(" ")
    while len(words) > 1 and words[-1].casefold() in _SUFFIXES:
        words.pop()
    value = " ".join(words)
    if not value or len(words) > MAX_NAME_WORDS or any(word.casefold() in _NOT_NAME for word in words):
        return None
    try:
        return validate_display_name(value)
    except RuntimeSessionError:  # digits, punctuation, "?": not a name
        return None
