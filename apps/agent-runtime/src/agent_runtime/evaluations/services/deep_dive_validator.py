"""Strict Definition 3.0 validation: one house, nine Likert items and result templates."""

import math
import re
from typing import Any

from agent_runtime.evaluations.schemas.validation import ValidationIssue

ITEM_COUNT = 9
HOUSES = {f"house_{letter}" for letter in "riasec"}
ROOT_KEYS = {
    "schema_version",
    "definition_id",
    "definition_version",
    "engine_version",
    "is_demo",
    "house",
    "questions",
    "scoring",
    "templates",
}
HOUSE_KEYS = {"house_id", "name", "strengths", "tendencies", "suggested_fields", "quote"}
QUESTION_KEYS = {"question_id", "house_id", "item_order", "prompt", "choices"}
CHOICE_KEYS = {"option_id", "label", "rating"}
TEMPLATE_KEYS = {"intro", "level_high", "level_medium", "level_low"}
ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9._:-]*")


def _issue(path: str, code: str, message: str) -> ValidationIssue:
    return ValidationIssue(path=path, code=f"VAL_DEEP_DIVE_{code}", message=message, rule_id="DEEP_DIVE")


def _text(value: Any) -> bool:
    return isinstance(value, str) and bool(value.strip())


def _identifier(value: Any) -> bool:
    return isinstance(value, str) and ID.fullmatch(value) is not None


def _integer(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def _number(value: Any) -> bool:
    return (
        isinstance(value, (int, float))
        and not isinstance(value, bool)
        and (not isinstance(value, float) or math.isfinite(value))
    )


def validate_deep_dive_definition(doc: Any) -> list[ValidationIssue]:
    """Return field issues for malformed documents without applying legacy RIASEC checks."""
    if not isinstance(doc, dict):
        return [_issue("", "UNKNOWN_KEY", "Definition 3.0 must be an object.")]
    issues = []
    for key in sorted(set(doc) - ROOT_KEYS, key=str):
        issues.append(_issue(str(key), "UNKNOWN_KEY", f"Unexpected field '{key}'."))
    for key in sorted(ROOT_KEYS - set(doc)):
        issues.append(_issue(key, "REQUIRED_FIELD", f"Required field '{key}' is missing."))
    for key, valid in (
        ("schema_version", doc.get("schema_version") == "3.0"),
        ("definition_id", _identifier(doc.get("definition_id"))),
        ("definition_version", _text(doc.get("definition_version"))),
        ("engine_version", doc.get("engine_version") == "career-assessment-v1"),
        ("is_demo", isinstance(doc.get("is_demo"), bool)),
    ):
        if not valid:
            issues.append(_issue(key, "METADATA", f"Invalid Definition 3.0 metadata '{key}'."))
    house = doc.get("house")
    house_id = house.get("house_id") if isinstance(house, dict) else None
    if (
        not isinstance(house, dict)
        or set(house) != HOUSE_KEYS
        or not isinstance(house_id, str)
        or house_id not in HOUSES
        or not _text(house.get("name"))
        or not _text(house.get("quote"))
        or any(
            not isinstance(house.get(k), list) or not house[k] or not all(_text(v) for v in house[k])
            for k in ("strengths", "tendencies", "suggested_fields")
        )
    ):
        issues.append(_issue("house", "HOUSE", "A RIASEC house with complete non-empty metadata is required."))
    _questions(doc.get("questions"), house_id, issues)
    _scoring(doc.get("scoring"), issues)
    templates = doc.get("templates")
    if (
        not isinstance(templates, dict)
        or set(templates) != TEMPLATE_KEYS
        or any(not _text(v) or len(v) > 1200 for v in templates.values())
    ):
        issues.append(
            _issue("templates", "TEMPLATES", "Four non-blank templates of at most 1200 characters are required.")
        )
    return issues


def _questions(questions: Any, house_id: Any, issues: list[ValidationIssue]) -> None:
    if not isinstance(questions, list) or len(questions) != ITEM_COUNT:
        issues.append(_issue("questions", "QUESTION_COUNT", "Exactly nine questions are required."))
        return
    orders = [q.get("item_order") for q in questions if isinstance(q, dict) and _integer(q.get("item_order"))]
    if sorted(orders) != list(range(1, ITEM_COUNT + 1)):
        issues.append(_issue("questions", "ITEM_ORDER", "item_order must be 1..9 without gaps or repeats."))
    seen: set[str] = set()
    for i, question in enumerate(questions):
        path = f"questions[{i}]"
        if not isinstance(question, dict) or set(question) != QUESTION_KEYS:
            issues.append(_issue(path, "QUESTION", "Question must contain exactly the five required fields."))
            continue
        qid = question["question_id"]
        if not _identifier(qid) or qid in seen or not _text(question["prompt"]):
            issues.append(_issue(path, "QUESTION", "Question needs a unique identifier and non-blank prompt."))
        if isinstance(qid, str):
            seen.add(qid)
        if question["house_id"] != house_id:
            issues.append(
                _issue(f"{path}.house_id", "HOUSE_MISMATCH", "Question must belong to the definition's house.")
            )
        choices = question["choices"]
        valid = isinstance(choices, list) and len(choices) == 5
        if valid:
            valid = all(
                isinstance(c, dict)
                and set(c) == CHOICE_KEYS
                and _identifier(c["option_id"])
                and _text(c["label"])
                and _integer(c["rating"])
                for c in choices
            )
        if valid:
            valid = (
                sorted(c["rating"] for c in choices) == [1, 2, 3, 4, 5] and len({c["option_id"] for c in choices}) == 5
            )
        if not valid:
            issues.append(
                _issue(
                    f"{path}.choices", "CHOICES", "Five labelled choices with unique ids and ratings 1..5 are required."
                )
            )


def _scoring(scoring: Any, issues: list[ValidationIssue]) -> None:
    if (
        not isinstance(scoring, dict)
        or set(scoring) != {"algorithm", "rating_scale", "level_thresholds"}
        or scoring["algorithm"] != "mean_rating"
        or scoring["rating_scale"] != [1, 5]
        or not all(_integer(v) for v in scoring["rating_scale"])
    ):
        issues.append(_issue("scoring", "SCORING", "Scoring must use mean_rating and integer rating_scale [1, 5]."))
        return
    levels = scoring["level_thresholds"]
    if (
        not isinstance(levels, dict)
        or set(levels) != {"medium_from", "high_from"}
        or not _number(levels["medium_from"])
        or not _number(levels["high_from"])
        or not 1 < levels["medium_from"] < levels["high_from"] <= 5
    ):
        issues.append(_issue("scoring.level_thresholds", "THRESHOLDS", "Require 1 < medium_from < high_from <= 5."))
