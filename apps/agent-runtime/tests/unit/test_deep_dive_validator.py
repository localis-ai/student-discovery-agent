"""Definition 3.0: one house, nine fixed-order items, thresholds; and the six shipped files."""

from pathlib import Path

import pytest

from agent_runtime.evaluations.services.deep_dive_validator import validate_deep_dive_definition
from agent_runtime.evaluations.services.validator import ExperienceValidator
from tests.helpers.deep_dive import valid_deep_dive_doc

EXPERIENCES = Path(__file__).resolve().parents[4] / "infra/local-releases/experiences"
HOUSES = ("r", "i", "a", "s", "e", "c")


def codes(doc):
    return {issue.code for issue in validate_deep_dive_definition(doc)}


def test_a_valid_document_has_no_issues():
    assert validate_deep_dive_definition(valid_deep_dive_doc()) == []


@pytest.mark.parametrize("field", list(valid_deep_dive_doc()))
def test_all_root_fields_are_required(field):
    doc = valid_deep_dive_doc()
    del doc[field]
    assert codes(doc)


@pytest.mark.parametrize(
    "field,value",
    [
        ("schema_version", "2.0"),
        ("definition_id", []),
        ("definition_id", "bad id"),
        ("definition_version", " "),
        ("engine_version", "unknown"),
        ("is_demo", 1),
    ],
)
def test_invalid_metadata_is_rejected(field, value):
    doc = valid_deep_dive_doc()
    doc[field] = value
    assert codes(doc)


@pytest.mark.parametrize(
    "path",
    [
        ("house", "house_id"),
        ("questions", 0, "question_id"),
        ("questions", 0, "item_order"),
        ("questions", 0, "choices", 0, "option_id"),
        ("questions", 0, "choices", 0, "rating"),
        ("scoring", "rating_scale"),
        ("templates", "intro"),
    ],
)
@pytest.mark.parametrize("value", [None, [], {}, True, "", 1.5])
def test_malformed_nested_values_return_issues(path, value):
    doc = valid_deep_dive_doc()
    target = doc
    for part in path[:-1]:
        target = target[part]
    target[path[-1]] = value
    assert codes(doc)


def test_boolean_item_order_and_rating_scale_are_not_integers():
    doc = valid_deep_dive_doc()
    doc["questions"][0]["item_order"] = True
    assert "VAL_DEEP_DIVE_ITEM_ORDER" in codes(doc)
    doc = valid_deep_dive_doc()
    doc["scoring"]["rating_scale"] = [True, 5]
    assert "VAL_DEEP_DIVE_SCORING" in codes(doc)


@pytest.mark.parametrize(
    "path",
    [
        ("house",),
        ("questions", 0),
        ("questions", 0, "choices", 0),
        ("scoring",),
        ("scoring", "level_thresholds"),
        ("templates",),
    ],
)
def test_nested_objects_require_exact_keys(path):
    for extra in (False, True):
        doc = valid_deep_dive_doc()
        target = doc
        for part in path:
            target = target[part]
        if extra:
            target["unexpected"] = "x"
        else:
            del target[next(iter(target))]
        assert codes(doc)


@pytest.mark.parametrize("doc", [None, [], "", 1, True])
def test_non_objects_return_issues(doc):
    assert codes(doc)


def test_duplicate_question_and_option_identifiers_are_rejected():
    doc = valid_deep_dive_doc()
    doc["questions"][1]["question_id"] = doc["questions"][0]["question_id"]
    assert "VAL_DEEP_DIVE_QUESTION" in codes(doc)
    doc = valid_deep_dive_doc()
    doc["questions"][0]["choices"][1]["option_id"] = doc["questions"][0]["choices"][0]["option_id"]
    assert "VAL_DEEP_DIVE_CHOICES" in codes(doc)


@pytest.mark.parametrize(
    "mutate,code",
    [
        (lambda d: d["questions"].pop(), "VAL_DEEP_DIVE_QUESTION_COUNT"),
        (lambda d: d["questions"][0].update(item_order=2), "VAL_DEEP_DIVE_ITEM_ORDER"),
        (lambda d: d["questions"][0].update(house_id="house_i"), "VAL_DEEP_DIVE_HOUSE_MISMATCH"),
        (lambda d: d["questions"][0]["choices"].pop(), "VAL_DEEP_DIVE_CHOICES"),
        (lambda d: d["questions"][0]["choices"][0].update(rating=9), "VAL_DEEP_DIVE_CHOICES"),
        (lambda d: d["house"].update(house_id="house_x"), "VAL_DEEP_DIVE_HOUSE"),
        (lambda d: d["scoring"]["level_thresholds"].update(medium_from=4, high_from=3), "VAL_DEEP_DIVE_THRESHOLDS"),
        (lambda d: d["scoring"].update(rating_scale=[0, 4]), "VAL_DEEP_DIVE_SCORING"),
        (lambda d: d["templates"].pop("level_low"), "VAL_DEEP_DIVE_TEMPLATES"),
        (lambda d: d.update(extra="x"), "VAL_DEEP_DIVE_UNKNOWN_KEY"),
    ],
)
def test_each_rule_reports_its_code(mutate, code):
    doc = valid_deep_dive_doc()
    mutate(doc)
    assert code in codes(doc)


def test_the_experience_validator_passes_a_deep_dive_without_the_riasec_checks():
    report = ExperienceValidator().validate(valid_deep_dive_doc(), experience_id="exp_x", draft_revision=1)
    assert report.status == "passed"


@pytest.mark.parametrize("letter", HOUSES)
def test_every_shipped_definition_validates(letter):
    import json

    doc = json.loads((EXPERIENCES / f"exp_riasec_deep_house_{letter}.json").read_text(encoding="utf-8"))
    assert doc["house"]["house_id"] == f"house_{letter}"
    assert validate_deep_dive_definition(doc) == []
    assert ExperienceValidator().validate(doc, experience_id="exp_x", draft_revision=1).status == "passed"
