"""Pure deep-dive scoring: fixed item order, exact mean and definition-driven levels."""

from collections.abc import Collection, Mapping, Sequence
from dataclasses import dataclass
from fractions import Fraction
from typing import Any, Literal

ITEM_COUNT = 9
Level = Literal["low", "medium", "high"]


@dataclass(frozen=True)
class DeepDiveScore:
    rating_sum: int
    item_count: int
    mean: Fraction
    level: Level


def ordered_questions(definition: Mapping[str, Any]) -> list[dict]:
    return sorted(definition["questions"], key=lambda question: question["item_order"])


def next_question(definition: Mapping[str, Any], answered_ids: Collection[str]) -> dict | None:
    return next((q for q in ordered_questions(definition) if q["question_id"] not in answered_ids), None)


def rating_of(question: Mapping[str, Any], option_id: str) -> int:
    for choice in question["choices"]:
        if choice["option_id"] == option_id:
            return choice["rating"]
    raise KeyError(option_id)


def _level(mean: Fraction, thresholds: Mapping[str, Any]) -> Level:
    if mean >= Fraction(str(thresholds["high_from"])):
        return "high"
    return "medium" if mean >= Fraction(str(thresholds["medium_from"])) else "low"


def score(definition: Mapping[str, Any], answers: Sequence[tuple[str, str]]) -> DeepDiveScore:
    questions = {q["question_id"]: q for q in definition["questions"]}
    answered = [question_id for question_id, _ in answers]
    if len(answered) != len(questions) or set(answered) != set(questions):
        raise ValueError("every question must be answered exactly once")
    total = sum(rating_of(questions[question_id], option_id) for question_id, option_id in answers)
    mean = Fraction(total, len(questions))
    return DeepDiveScore(total, len(questions), mean, _level(mean, definition["scoring"]["level_thresholds"]))
