"""sys.typed_name: a question typed while the assessment waits for the name never becomes the name."""
import pytest

from agent_runtime.workflow.names import typed_name


@pytest.mark.parametrize("text,name", [
    ("Lan", "Lan"),
    ("mình tên Lan", "Lan"),
    ("Em tên là Nguyễn Văn Trung nha", "Nguyễn Văn Trung"),
    ("tên mình là Lan Anh.", "Lan Anh"),
    ("Bảo Ngọc ạ", "Bảo Ngọc"),
    # words that are also names stay names
    ("Đăng", "Đăng"), ("Trần Thế Công", "Trần Thế Công"), ("Phạm Minh Tư", "Phạm Minh Tư"),
])
def test_names_are_read_without_lead_ins(text, name):
    assert typed_name(text) == name


@pytest.mark.parametrize("text", [
    "học phí bao nhiêu vậy", "ngành CNTT?", "có", "ok", "tư vấn cho mình", "mình muốn hỏi", "cao đẳng",
    "12345", "Nguyễn Thị Lan Anh Thư", "", None, "mình tên", "chào bạn",
])
def test_questions_and_requests_are_not_names(text):
    assert typed_name(text) is None
