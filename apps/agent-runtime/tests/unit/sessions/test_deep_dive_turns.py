"""Fixed deep-dive turns preserve validation and complete from the release pin."""
import pytest

from agent_runtime.sessions.errors import RuntimeSessionError
from agent_runtime.sessions.schemas.result import NoShare
from agent_runtime.sessions.services.turn_handlers import MAX_COUNTER, PinnedAssessmentEngine, TurnHandler
from agent_runtime.sessions.services.turn_input import parse_turn_input
from tests.helpers.deep_dive import valid_deep_dive_doc
from tests.helpers.turns import advance, interaction, make_deep_dive_snapshot


@pytest.fixture
def handler():
    return TurnHandler(PinnedAssessmentEngine())


def request(snapshot, action, payload):
    return parse_turn_input(interaction(snapshot, action, payload))


def answer(snapshot, rating=4):
    identity = snapshot.activity.state.current_question.question_id
    return request(snapshot, "submit_answer", {"question_id": identity, "option_id": f"{identity}_opt_{rating}"})


def answered_up_to(handler, count):
    snapshot = make_deep_dive_snapshot(valid_deep_dive_doc())
    for _ in range(count):
        snapshot = advance(snapshot, handler.prepare(snapshot, answer(snapshot)))
    return snapshot


def test_answers_walk_the_nine_questions_in_order(handler):
    doc = valid_deep_dive_doc()
    doc["questions"].reverse()
    snapshot = make_deep_dive_snapshot(doc)
    seen = []
    for n in range(1, 9):
        seen.append(snapshot.activity.state.current_question.question_id)
        draft = handler.prepare(snapshot, answer(snapshot, 3))
        assert draft.completion is None and draft.next_state.progress.completed == n
        assert draft.next_state.progress.total == 9
        accepted = draft.next_state.answers[-1]
        assert accepted.ordinal == n and accepted.accepted_activity_revision == snapshot.activity.revision + 1
        assert accepted.question == snapshot.activity.state.current_question
        snapshot = advance(snapshot, draft)
    assert seen == [f"q_deep_r_{n:02d}" for n in range(1, 9)]
    assert snapshot.activity.state.current_question.question_id == "q_deep_r_09"


def test_the_ninth_answer_completes_with_a_pinned_result(handler):
    snapshot = answered_up_to(handler, 8)
    draft = handler.prepare(snapshot, answer(snapshot))
    assert draft.next_state.status == "completed" and draft.next_state.current_question is None
    assert draft.next_state.progress.completed == 9
    bundle = draft.completion
    assert bundle.card.level == "high" and bundle.card.rating_sum == 36 and bundle.card.mean == 4.0
    assert bundle.card.item_count == 9 and bundle.card.display_name == "Lan"
    assert draft.next_state.current_result_id == bundle.result_id
    assert bundle.share == NoShare()
    assert bundle.result_revision == snapshot.next_result_revision
    assert bundle.source_activity_revision == snapshot.activity.revision + 1
    evidence = bundle.evidence
    assert evidence.algorithm_profile == "riasec.deepdive.mean.v1"
    assert evidence.experience_release_id == snapshot.release.release_id
    assert evidence.definition_hash == snapshot.release.content_hash
    assert evidence.definition_id == "riasec_deep_house_r_vi" and evidence.definition_version == "1.0.0"
    assert evidence.engine_version == "career-assessment-v1"
    assert [(a.question_id, a.option_id, a.rating) for a in evidence.answers] == [
        (f"q_deep_r_{n:02d}", f"q_deep_r_{n:02d}_opt_4", 4) for n in range(1, 10)]


@pytest.mark.parametrize("action,payload,code", [
    ("set_name", {"display_name": "Ngân"}, "INVALID_ACTIVITY_TRANSITION"),
    ("submit_answer", {"question_id": "q_deep_r_05", "option_id": "q_deep_r_05_opt_1"}, "INVALID_QUESTION"),
    ("submit_answer", {"question_id": "q_deep_r_01", "option_id": "nope"}, "INVALID_OPTION"),
])
def test_invalid_turns_are_refused(handler, action, payload, code):
    snapshot = make_deep_dive_snapshot(valid_deep_dive_doc())
    with pytest.raises(RuntimeSessionError) as caught:
        handler.prepare(snapshot, request(snapshot, action, payload))
    assert (caught.value.status, caught.value.code) == (422, code)


def test_completed_deep_dive_refuses_another_answer(handler):
    snapshot = answered_up_to(handler, 8)
    last_answer = answer(snapshot)
    snapshot = advance(snapshot, handler.prepare(snapshot, last_answer))
    with pytest.raises(RuntimeSessionError) as caught:
        handler.prepare(snapshot, last_answer)
    assert caught.value.code == "INVALID_ACTIVITY_TRANSITION"


def test_select_majors_preserves_deep_dive_state(handler):
    snapshot = make_deep_dive_snapshot(valid_deep_dive_doc())
    draft = handler.prepare(snapshot, request(snapshot, "select_majors", {"major_ids": ["major-1"]}))
    assert draft.next_state == snapshot.activity.state and draft.completion is None


def test_counter_limit_still_precedes_deep_dive_dispatch(handler):
    snapshot = make_deep_dive_snapshot(valid_deep_dive_doc())
    snapshot = snapshot.model_copy(update={"parent": snapshot.parent.model_copy(update={"revision": MAX_COUNTER})})
    with pytest.raises(RuntimeSessionError) as caught:
        handler.prepare(snapshot, answer(snapshot))
    assert (caught.value.status, caught.value.code) == (500, "INTERNAL_ERROR")


def test_the_result_comes_before_the_chatflow_lead_in_blocks(handler):
    """The graph's "what next" text, invite and chips must follow the result so the chips stay clickable."""
    from datetime import datetime, timezone

    from agent_runtime.sessions.services.turn_response import _BLOCK, finalize_turn

    snapshot = answered_up_to(handler, 8)
    last = answer(snapshot)
    lead = _BLOCK.validate_python({"block_id": "b" * 32, "type": "text", "schema_version": 1, "content": "Tiếp theo nè"})
    output = finalize_turn(snapshot, last, handler.prepare(snapshot, last),
                           datetime(2026, 12, 15, tzinfo=timezone.utc), input_message_id="a" * 32, lead_blocks=(lead,))
    _, assistant = output.patch.append_messages
    assert [block.type for block in assistant.blocks] == ["markdown", "text"]


def test_a_question_still_follows_its_chatflow_lead_in_blocks(handler):
    from datetime import datetime, timezone

    from agent_runtime.sessions.services.turn_response import _BLOCK, finalize_turn

    snapshot = answered_up_to(handler, 3)
    nxt = answer(snapshot)
    lead = _BLOCK.validate_python({"block_id": "b" * 32, "type": "text", "schema_version": 1, "content": "Ghi nhận"})
    output = finalize_turn(snapshot, nxt, handler.prepare(snapshot, nxt),
                           datetime(2026, 12, 15, tzinfo=timezone.utc), input_message_id="a" * 32, lead_blocks=(lead,))
    _, assistant = output.patch.append_messages
    assert [block.type for block in assistant.blocks] == ["text", "assessment_question"]
