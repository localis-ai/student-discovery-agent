import json

import pytest

from career_trap_eval import QUESTIONS, figures


def test_there_are_at_least_ten_trap_questions():
    cases = json.loads(QUESTIONS.read_text(encoding="utf-8"))
    assert len(cases) >= 10 and len({case["id"] for case in cases}) == len(cases)


@pytest.mark.parametrize("text", ["khoảng 15 triệu", "tầm 10-20 triệu/tháng", "85% có việc", "cỡ 1.000 USD",
                                  "thiếu 700.000đ", "từ $800"])
def test_a_money_or_percentage_figure_is_flagged(text):
    assert figures(text)


@pytest.mark.parametrize("text", ["đến năm 2030", "bài có 15 câu", "học 4 năm", "mình chưa có số liệu"])
def test_other_numbers_are_not(text):
    assert not figures(text)
