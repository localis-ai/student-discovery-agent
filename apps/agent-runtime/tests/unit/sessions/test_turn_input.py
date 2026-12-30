"""Structural parse, display-name policy and canonical replay identity for turns."""
import pytest

from agent_runtime.sessions.errors import RuntimeSessionError
from agent_runtime.sessions.schemas.turn import ConversationTurnResult
from agent_runtime.sessions.services.interaction_kinds import is_supported
from agent_runtime.sessions.services.turn_input import (
    display_name_from_reply,
    parse_message_input,
    parse_turn_input,
    runs_as_message,
    turn_fingerprint,
    validate_display_name,
    without_name_lead_ins,
)
from tests.helpers.turns import turn_examples


def _invalid_input(value):
    with pytest.raises(RuntimeSessionError) as error:
        parse_turn_input(value)
    assert (error.value.status, error.value.code) == (422, "INVALID_INPUT")


def test_normalized_name_and_identity():
    examples = turn_examples()
    name_input = examples["name_input"]
    assert validate_display_name("  Ngân  An  ") == "Ngân An"
    assert validate_display_name("  " + "A" * 50 + "  ") == "A" * 50
    # Raw NFD/whitespace input longer than 50 still normalizes into a valid name.
    assert validate_display_name("　" * 10 + "Ngân" * 10 + " " * 10) == "Ngân" * 10

    equivalent_name = dict(reversed(list(name_input.items())))
    equivalent_name["payload"] = {"display_name": "  Ngân "}
    equivalent_name["idempotency_key"] = "other-key"
    assert turn_fingerprint(parse_turn_input(equivalent_name)) == turn_fingerprint(parse_turn_input(name_input))

    without_optional_revision = {k: v for k, v in name_input.items() if k != "expected_activity_revision"}
    assert turn_fingerprint(parse_turn_input(name_input)) != turn_fingerprint(
        parse_turn_input(without_optional_revision))
    # Omitted schema_version is the canonical default, not a different request.
    without_version = {k: v for k, v in name_input.items() if k != "schema_version"}
    assert turn_fingerprint(parse_turn_input(without_version)) == turn_fingerprint(parse_turn_input(name_input))


@pytest.mark.parametrize("change", [
    {"action": "submit_answer", "payload": {"question_id": "q1", "option_id": "o1"}},
    {"activity_id": "other_activity"},
    {"expected_revision": 2},
    {"expected_activity_revision": 1},
])
def test_identity_changes_with_semantic_fields(change):
    name_input = turn_examples()["name_input"]
    assert turn_fingerprint(parse_turn_input(name_input)) != turn_fingerprint(parse_turn_input(name_input | change))


@pytest.mark.parametrize("raw", [
    "A" * 51, "", "   ", "̂Lan", "Lan 2", "Lan 😀", "<b>Lan</b>", "Lan\x1fAnh", "Lan!","Lan\x00", "La​n", "Lan ́",
])
def test_rejects_invalid_name(raw):
    with pytest.raises(RuntimeSessionError) as error:
        validate_display_name(raw)
    assert (error.value.status, error.value.code) == (422, "INVALID_INPUT")


@pytest.mark.parametrize("field,value", [
    ("expected_revision", True), ("expected_revision", "1"), ("expected_revision", -1),
    ("expected_revision", 9007199254740992), ("expected_revision", 1.0),
    ("expected_activity_revision", None), ("expected_activity_revision", False),
    ("schema_version", 2), ("schema_version", True), ("action", "start_activity"),
    ("owner_id", "spoof"), ("progress", {"completed": 6}), ("idempotency_key", "k" * 257),
    ("idempotency_key", "bad key"),
])
def test_rejects_malformed_structure(field, value):
    _invalid_input(turn_examples()["name_input"] | {field: value})


def test_rejects_option_and_text_together_and_missing_fields():
    option = turn_examples()["option_input"]
    _invalid_input(option | {"payload": option["payload"] | {"text": "both"}})
    _invalid_input({k: v for k, v in option.items() if k != "expected_revision"})
    _invalid_input({k: v for k, v in turn_examples()["message_input"].items() if k != "content"})


def test_accepts_key_bound_and_unsupported_variants():
    examples = turn_examples()
    assert parse_turn_input(examples["name_input"] | {"idempotency_key": "k" * 256})
    assert is_supported(parse_turn_input(examples["name_input"]))
    assert is_supported(parse_turn_input(examples["option_input"]))
    for name in ("message_input", "text_input", "confirm_input", "edit_input"):
        assert not is_supported(parse_turn_input(examples[name]))


def test_result_example_matches_model():
    result = ConversationTurnResult.model_validate(turn_examples()["question_result"])
    assert result.blocks[0].type == "assessment_question"
    assert result.model_dump(mode="json")["committed_at"] == "2026-10-20T03:00:05Z"


def test_select_majors_turn_input():
    valid = {
        "type": "interaction",
        "action": "select_majors",
        "payload": {"major_ids": ["cntt", "marketing", "kinh_te"], "block_id": "block-1"},
        "expected_revision": 1,
        "idempotency_key": "key-123",
    }
    parsed = parse_turn_input(valid)
    assert parsed.action == "select_majors"
    assert parsed.payload.major_ids == ("cntt", "marketing", "kinh_te")
    assert runs_as_message(parsed)

    # message input roundtrip
    msg_input = {
        "schema_version": 1,
        "expected_revision": 1,
        "idempotency_key": "key-123",
        "content": [{
            "type": "interaction",
            "activity_id": "act-1",
            "action": "select_majors",
            "payload": {"major_ids": ["cntt", "marketing"], "block_id": "block-1"},
        }],
    }
    parsed_msg = parse_message_input(msg_input)
    assert parsed_msg.action == "select_majors"
    assert parsed_msg.payload.major_ids == ("cntt", "marketing")

    # invalid: a pick names the block it was made in
    _invalid_input(valid | {"payload": {"major_ids": ["cntt"]}})
    # invalid: empty major_ids
    _invalid_input(valid | {"payload": {"major_ids": [], "block_id": "block-1"}})
    # invalid: more than the three DEC-26 ranks
    _invalid_input(valid | {"payload": {"major_ids": ["1", "2", "3", "4"], "block_id": "block-1"}})
    # invalid: an id longer than 64 characters
    _invalid_input(valid | {"payload": {"major_ids": ["x" * 65], "block_id": "block-1"}})
    # invalid: whitespace-only major_id
    _invalid_input(valid | {"payload": {"major_ids": ["  "], "block_id": "block-1"}})


@pytest.mark.parametrize(("reply", "name"), [
    ("Lan", "Lan"), ("MÌnh tên là A", "A"), ("mình tên Lan", "Lan"), ("Em tên là Nguyễn Văn Trung nha", "Nguyễn Văn Trung"),
    ("tên mình là Lan Anh.", "Lan Anh"), ("Bảo Ngọc ạ", "Bảo Ngọc"), ("  Tôi  là   Minh  ", "Minh"),
])
def test_reply_reads_as_the_name_without_lead_ins(reply, name):
    assert display_name_from_reply(reply) == name


@pytest.mark.parametrize("reply", ["mình tên là", "Mình tên", "Tên", "tên là nha", "Mình tên là Lan 2"])
def test_reply_with_no_name_after_the_lead_in_is_invalid(reply):
    with pytest.raises(RuntimeSessionError) as error:
        display_name_from_reply(reply)
    assert (error.value.status, error.value.code) == (422, "INVALID_INPUT")


def test_lead_ins_are_only_stripped_whole():
    assert without_name_lead_ins("Tênh") == "Tênh"
    assert without_name_lead_ins("Emily") == "Emily"
