"""Fixed ordering, exact mean ratings and definition-driven deep-dive levels."""

from copy import deepcopy
from fractions import Fraction

import pytest

from agent_runtime.engine.services.deep_dive import ITEM_COUNT, next_question, ordered_questions, rating_of, score
from tests.helpers.deep_dive import valid_deep_dive_doc


def answers_with(doc, ratings):
    return [
        (q["question_id"], f"{q['question_id']}_opt_{rating}")
        for q, rating in zip(doc["questions"], ratings, strict=True)
    ]


def test_questions_come_in_item_order_even_if_stored_shuffled():
    doc = valid_deep_dive_doc()
    doc["questions"].reverse()
    original = deepcopy(doc)
    assert [q["item_order"] for q in ordered_questions(doc)] == list(range(1, 10))
    assert doc == original


def test_next_question_is_the_first_unanswered_in_order():
    doc = valid_deep_dive_doc()
    doc["questions"].reverse()
    assert next_question(doc, set())["question_id"] == "q_deep_r_01"
    assert next_question(doc, {"q_deep_r_01", "q_deep_r_02", "q_deep_r_04"})["question_id"] == "q_deep_r_03"
    assert next_question(doc, {q["question_id"] for q in doc["questions"]}) is None


def test_rating_comes_from_the_definition_rather_than_the_option_id():
    question = valid_deep_dive_doc()["questions"][0]
    question["choices"][3]["option_id"] = "custom_choice"
    assert rating_of(question, "custom_choice") == 4
    with pytest.raises(KeyError):
        rating_of(question, "nope")


@pytest.mark.parametrize(
    "ratings,total,level",
    [
        ([1] * 9, 9, "low"),
        ([2, 2, 2, 2, 3, 3, 3, 3, 2], 22, "low"),
        ([2, 2, 3, 3, 3, 3, 3, 3, 3], 25, "medium"),
        ([4, 4, 4, 4, 3, 3, 3, 3, 3], 31, "medium"),
        ([4, 4, 4, 4, 4, 3, 3, 3, 3], 32, "high"),
        ([5] * 9, 45, "high"),
    ],
)
def test_level_follows_the_default_thresholds(ratings, total, level):
    doc = valid_deep_dive_doc()
    result = score(doc, answers_with(doc, ratings))
    assert result.level == level
    assert result.rating_sum == total
    assert result.item_count == ITEM_COUNT == 9
    assert isinstance(result.mean, Fraction)
    assert result.mean == Fraction(total, 9)


def test_boundaries_are_inclusive_at_the_threshold():
    doc = valid_deep_dive_doc()
    doc["scoring"]["level_thresholds"] = {"medium_from": 3, "high_from": 4}
    assert score(doc, answers_with(doc, [3] * 9)).level == "medium"
    assert score(doc, answers_with(doc, [4] * 9)).level == "high"
    assert score(doc, answers_with(doc, [2] * 9)).level == "low"


def test_decimal_threshold_uses_exact_mean_without_rounding():
    doc = valid_deep_dive_doc()
    doc["scoring"]["level_thresholds"] = {"medium_from": 2.78, "high_from": 3.56}
    assert score(doc, answers_with(doc, [2, 2, 3, 3, 3, 3, 3, 3, 3])).level == "low"
    assert score(doc, answers_with(doc, [4, 4, 4, 4, 4, 3, 3, 3, 3])).level == "medium"


@pytest.mark.parametrize("answers", [[], [("q_deep_r_01", "q_deep_r_01_opt_1")]])
def test_all_nine_must_be_answered(answers):
    with pytest.raises(ValueError):
        score(valid_deep_dive_doc(), answers)


@pytest.mark.parametrize("change", ["duplicate", "extra", "unknown"])
def test_answers_must_match_the_question_set_exactly_once(change):
    doc = valid_deep_dive_doc()
    answers = answers_with(doc, [3] * 9)
    if change == "duplicate":
        answers[1] = answers[0]
    elif change == "extra":
        answers.append(answers[0])
    else:
        answers[0] = ("unknown_question", "unknown_option")
    with pytest.raises(ValueError):
        score(doc, answers)


def test_score_rejects_an_option_from_another_question():
    doc = valid_deep_dive_doc()
    answers = answers_with(doc, [3] * 9)
    answers[0] = ("q_deep_r_01", "q_deep_r_02_opt_3")
    with pytest.raises(KeyError):
        score(doc, answers)


def test_scoring_is_independent_of_answer_order_and_leaves_inputs_unchanged():
    doc = valid_deep_dive_doc("house_a")
    answers = answers_with(doc, [1, 2, 3, 4, 5, 1, 2, 3, 4])
    answers.reverse()
    original_doc, original_answers = deepcopy(doc), answers.copy()
    result = score(doc, answers)
    assert result.rating_sum == 25
    assert result.mean == Fraction(25, 9)
    assert result.level == "medium"
    assert doc == original_doc
    assert answers == original_answers
