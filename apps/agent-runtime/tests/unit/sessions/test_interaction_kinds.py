"""One place knows what each interaction kind is: whether B-02 runs it on an activity, and how the model's history
words it."""
from typing import get_args

import pytest

from agent_runtime.sessions.schemas.turn import (
    PROFILE_EVENT_ACTIONS,
    InteractionTurnInput,
)
from agent_runtime.sessions.services.interaction_kinds import (
    INTERACTION_KINDS,
    is_supported,
    summarize,
)
from agent_runtime.sessions.services.turn_input import parse_turn_input
from tests.helpers.turns import turn_examples

_BASE = {"type": "interaction", "activity_id": "act-1", "expected_revision": 1, "idempotency_key": "key-1"}


def _turn(action: str, payload: dict) -> object:
    return parse_turn_input({**_BASE, "action": action, "payload": payload})


def _declared_actions() -> set[str]:
    """Every action the input grammar accepts that runs against an activity (profile events have none)."""
    union = get_args(InteractionTurnInput)[0]
    classes = get_args(union)
    actions = {get_args(cls.model_fields["action"].annotation)[0] for cls in classes if cls.__name__ != "ProfileEventInteraction"}
    return actions


def test_every_activity_action_of_the_input_grammar_has_a_declared_kind():
    """A new action added to the input grammar must be declared here, even as 'not executable yet'."""
    assert set(INTERACTION_KINDS) == _declared_actions()
    assert not set(INTERACTION_KINDS) & PROFILE_EVENT_ACTIONS


@pytest.mark.parametrize("name,expected", [
    ("name_input", True), ("option_input", True), ("text_input", False), ("confirm_input", False),
    ("edit_input", False), ("message_input", False),
])
def test_only_the_shapes_b02_executes_are_supported(name, expected):
    assert is_supported(parse_turn_input(turn_examples()[name])) is expected


def test_declared_but_not_executable_kinds_are_explicit():
    assert {action for action, kind in INTERACTION_KINDS.items() if not kind.runs(_turn_for(action))} == {
        "confirm_answer", "edit_answer",
        "select_majors", "select_occupations", "view_occupation"}  # catalog presses take the message path, not an activity


def _turn_for(action: str):
    examples = turn_examples()
    press = {key: value for key, value in _BASE.items() if key != "activity_id"} | {"action": action}
    if action == "select_occupations":
        return parse_turn_input(press | {"payload": {"occupation_ids": ["occ"], "block_id": "block-1"}})
    if action == "view_occupation":
        return parse_turn_input(press | {"payload": {"occupation_id": "occ", "block_id": "block-1"}})
    return parse_turn_input({"set_name": examples["name_input"], "submit_answer": examples["option_input"],
                             "confirm_answer": examples["confirm_input"], "edit_answer": examples["edit_input"],
                             "select_majors": {key: value for key, value in _BASE.items() if key != "activity_id"}
                             | {"action": "select_majors",
                                "payload": {"major_ids": ["cntt"], "block_id": "block-1"}}}[action])


@pytest.mark.parametrize("action,facts,expected", [
    ("set_name", {"display_name": "Ngân"}, "[Học sinh nhập tên: Ngân]"),
    ("submit_answer", {"option_id": "o1"}, "[Học sinh chọn đáp án o1]"),
    ("select_majors", {"major_ids": ["cntt", "marketing"]}, "[Học sinh chọn ngành: cntt, marketing]"),
])
def test_summary_per_kind(action, facts, expected):
    assert summarize(action, **facts) == expected


@pytest.mark.parametrize("action", ["confirm_answer", "edit_answer"])
def test_answer_kinds_not_yet_executed_keep_the_option_wording(action):
    """Debug runs may still send them; their history wording must not change when they become executable."""
    assert summarize(action, option_id="o2") == "[Học sinh chọn đáp án o2]"


def test_select_majors_summary_needs_a_choice():
    with pytest.raises(ValueError):
        summarize("select_majors", major_ids=[])


def test_unknown_action_falls_back_to_the_option_wording():
    assert summarize("anything_else", option_id="o3") == "[Học sinh chọn đáp án o3]"
