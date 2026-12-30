"""A major selection: validation against the shown list, what reaches the profile and what the graph sees (DEC-26)."""
from dataclasses import make_dataclass
from datetime import date
from types import SimpleNamespace

import pytest

from agent_runtime.career.catalog import profile_after_selection
from agent_runtime.sessions.errors import RuntimeSessionError
from agent_runtime.sessions.schemas.release import AgentSnapshotV1
from agent_runtime.sessions.schemas.turn import SelectMajorsInteraction, SelectMajorsPayload
from agent_runtime.sessions.services import chatflow_turns
from agent_runtime.sessions.services.chatflow_turns import (
    interaction_outcome,
    run_selection_turn,
)
from agent_runtime.sessions.services.message_turns import check_selection, interaction_summary
from agent_runtime.workflow.executor import WorkflowRun
from agent_runtime.workflow.ports import InMemoryProfilePort, NullProfilePort
from tests.unit.workflow.helpers import MIN

# ---------------------------------------------------------------------------
# Unit tests: NullProfilePort & InMemoryProfilePort
# ---------------------------------------------------------------------------

def test_null_profile_port_record_career_groups():
    null_port = NullProfilePort()
    assert null_port.snapshot() == {}
    assert null_port.record_career_groups(["cntt", "marketing"]) == 0


def test_in_memory_profile_port_ranking_and_revision():
    port = InMemoryProfilePort(initial_revision=1)
    assert port.revision == 1
    assert port.snapshot() == {"profile_revision": 1}

    # 1. Record 3 majors -> revision increments to 2
    rev = port.record_career_groups(["cntt", "marketing", "kinh_te"])
    assert rev == 2
    assert port.revision == 2
    assert port.snapshot()["interested_career_groups"] == ["cntt", "marketing", "kinh_te"]

    # 2. Record same majors in same order -> revision does NOT increment
    rev = port.record_career_groups(["cntt", "marketing", "kinh_te"])
    assert rev == 2
    assert port.revision == 2

    # 3. Record same majors with duplicates -> deduplicated preserving order -> revision does NOT increment
    rev = port.record_career_groups(["cntt", "marketing", "cntt", "kinh_te"])
    assert rev == 2
    assert port.revision == 2
    assert port.snapshot()["interested_career_groups"] == ["cntt", "marketing", "kinh_te"]

    # 4. Change order -> semantic change -> revision increments to 3 (DEC-26)
    rev = port.record_career_groups(["marketing", "cntt", "kinh_te"])
    assert rev == 3
    assert port.revision == 3
    assert port.snapshot()["interested_career_groups"] == ["marketing", "cntt", "kinh_te"]

    # 5. Provide more than 3 majors -> truncates to top 3 preserving order
    # Here ["marketing", "cntt", "kinh_te", "du_lich"] -> top 3 is ["marketing", "cntt", "kinh_te"] (no change)
    rev = port.record_career_groups(["marketing", "cntt", "kinh_te", "du_lich"])
    assert rev == 3
    assert port.revision == 3

    # 6. Change top 3 majors
    rev = port.record_career_groups(["du_lich", "marketing", "cntt"])
    assert rev == 4
    assert port.revision == 4
    assert port.snapshot()["interested_career_groups"] == ["du_lich", "marketing", "cntt"]


# ---------------------------------------------------------------------------
# A pick is checked against the newest list and merged into what the profile holds
# ---------------------------------------------------------------------------

BLOCK = {"block_id": "block-1", "type": "major_choices", "max_select": 3, "replaces": ["CNTT"],
         "items": [{"major_id": "maj_cntt", "name": "Công nghệ thông tin"},
                   {"major_id": "maj_kt", "name": "Kế toán"}, {"major_id": "maj_tlh", "name": "Tâm lý học"}]}


def pick(major_ids, block_id="block-1"):
    return SelectMajorsInteraction(type="interaction", action="select_majors", expected_revision=1,
                                   idempotency_key="key-select-1",
                                   payload=SelectMajorsPayload(major_ids=major_ids, block_id=block_id))


def test_a_pick_from_the_shown_list_is_accepted():
    check_selection(SimpleNamespace(latest_blocks={"major_choices": BLOCK}), pick(("maj_kt",)))


@pytest.mark.parametrize("request_,block", [
    (pick(("maj_kt",)), None),
    (pick(("maj_kt",), "block-old"), BLOCK),
    (pick(("maj_oto",)), BLOCK),
    (pick(("maj_kt", "maj_kt")), BLOCK),
    (pick(("maj_kt", "maj_tlh")), BLOCK | {"max_select": 1}),
])
def test_a_pick_outside_the_shown_list_is_rejected(request_, block):
    snapshot = SimpleNamespace(latest_blocks={"major_choices": block} if block else {})
    with pytest.raises(RuntimeSessionError) as error:
        check_selection(snapshot, request_)
    assert error.value.code == "INVALID_INPUT"


def test_the_pick_comes_first_and_unlisted_saved_values_are_kept_while_there_is_room():
    saved = ["CNTT", "Marketing", "Du lịch", "Logistics"]
    assert profile_after_selection(BLOCK, ["maj_kt"], saved) == ["Kế toán", "Marketing", "Du lịch"]
    # a saved value the list showed and the student left unticked is dropped
    assert profile_after_selection(BLOCK, ["maj_tlh"], ["CNTT", "Kế toán"]) == ["Tâm lý học"]


# ---------------------------------------------------------------------------
# Unit tests: interaction_summary & outcome
# ---------------------------------------------------------------------------

def test_interaction_summary_for_select_majors():
    summary = interaction_summary("select_majors", major_ids=["cntt", "marketing", "kinh_te"])
    assert summary == "[Học sinh chọn ngành: cntt, marketing, kinh_te]"

    with pytest.raises(ValueError):
        interaction_summary("select_majors", major_ids=[])


def test_interaction_outcome_for_select_majors():
    req = SimpleNamespace(action="select_majors")
    draft_no_comp = SimpleNamespace(completion=None)
    assert interaction_outcome(req, draft_no_comp) == "selection_made"


# ---------------------------------------------------------------------------
# Integration tests: Chatflow Scope exposes profile.interested_career_groups & outcome
# ---------------------------------------------------------------------------

class Activity(SimpleNamespace):
    def model_copy(self, *, update):
        return Activity(**{**vars(self), **update})


def replace_snapshot(namespace):
    fields = vars(namespace)
    return make_dataclass("Snap", list(fields), frozen=True)(**fields)


def chatflow_agent():
    return AgentSnapshotV1.model_validate(MIN)


def captured_scope(monkeypatch):
    seen = []

    def capture(workflow, scope, ports, **kwargs):
        seen.append((scope, ports))
        return WorkflowRun("completed", (), (), (), scope.conv_values())

    monkeypatch.setattr(chatflow_turns, "run_workflow", capture)
    return seen


def test_selection_turn_exposes_the_new_choice_to_the_graph(monkeypatch):
    seen = captured_scope(monkeypatch)
    profile = InMemoryProfilePort({"interested_career_groups": ["Marketing"]})  # cached before the write

    activity_view = Activity(state=SimpleNamespace(status="completed", display_name="Nam", current_question=None))
    parent = SimpleNamespace(
        conv_vars={"stage": "pick_majors"},
        capability_snapshot=SimpleNamespace(
            supported_blocks=(SimpleNamespace(type="text"), SimpleNamespace(type="markdown"))
        ),
        display_name="Nam",
    )
    chat = replace_snapshot(
        SimpleNamespace(
            agent=chatflow_agent(),
            parent=parent,
            activity=activity_view,
            result_card=None,
            current_result=None,
            history=(),
            today=date(2026, 11, 10),
            user_turns=1,
        )
    )

    run_selection_turn(chat, pick(("maj_kt",)), ["Kế toán"], model=None, toolbox=None, knowledge_port=None,
                       profile=profile, clock=lambda: 0.0)

    ((scope, ports),) = seen
    assert scope.get("sys.interaction") == "select_majors"
    assert scope.get("sys.interaction_outcome") == "selection_made"
    assert scope.get("profile.interested_career_groups") == ["Kế toán"]
    assert ports.user_text == "[Học sinh chọn ngành: Kế toán]"
