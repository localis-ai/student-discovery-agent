"""Deep-dive results stay separate from personality cards and profile projections."""
from datetime import UTC, datetime
from types import SimpleNamespace

import pytest
from pydantic import ValidationError

from agent_runtime.sessions.schemas import result as contracts
from agent_runtime.sessions.schemas.turn_execution import CompletionBundle, CompletionContext, TurnDraft
from agent_runtime.sessions.services.turn_response import _new_result, activity_block
from agent_runtime.sessions.services.turn_store import TurnStore
from agent_runtime.sessions.services.turns import TurnService
from tests.helpers.turns import make_turn_snapshot
from tests.unit.sessions.test_deep_dive_schemas import completed_state

NOW = datetime(2026, 12, 14, tzinfo=UTC)


def data(**changes):
    return {"kind": "deep_dive", "display_name": "Lan", "house_id": "house_r", "house_name": "House R",
            "rating_sum": 31, "item_count": 9, "mean": 3.44, "level": "medium", "message": "Content.",
            "is_demo": True} | changes


def snapshot(**changes):
    view = {"result_id": "result-1", "result_revision": 1, "validity": "valid", "schema_version": 1,
            "conversation_id": "c1", "activity_id": "a1", "activity_type": "personality_deep_dive",
            "experience_release_id": "e1", "created_at": NOW, "data": data()}
    evidence = {"projection_version": "deep_dive.v1", "experience_release_id": "e1",
                "definition_hash": "sha256:" + "a" * 64, "definition_id": "riasec_deep_house_r_vi",
                "definition_version": "1.0.0", "engine_version": "career-assessment-v1",
                "algorithm_profile": "riasec.deepdive.mean.v1",
                "answers": [{"question_id": "q1", "option_id": "q1_opt_3", "rating": 3}]}
    return {"result_id": "result-1", "activity_id": "a1", "result_revision": 1, "source_activity_revision": 9,
            "result_projection": view, "card_projection": data(), "share_projection": {}, "evidence": evidence} | changes


def bundle():
    value = snapshot()
    return CompletionBundle(result_id="result-1", result_revision=1, source_activity_revision=9,
                            card=value["card_projection"], share={}, evidence=value["evidence"])


def test_deep_dive_snapshot_has_no_share_card():
    parsed = contracts.ResultSnapshotInput.model_validate(snapshot())
    assert isinstance(parsed.card_projection, contracts.DeepDiveResultData)
    assert isinstance(parsed.share_projection, contracts.NoShare)
    assert isinstance(parsed.evidence, contracts.DeepDiveEvidence)
    assert parsed.share_projection.model_dump(mode="json") == {}


@pytest.mark.parametrize("mutation", ["card", "generation", "release"])
def test_deep_dive_projection_consistency(mutation):
    value = snapshot()
    # First establish that this is an otherwise valid deep-dive snapshot.
    contracts.ResultSnapshotInput.model_validate(value)
    if mutation == "card":
        value["card_projection"] = data(level="high")
    elif mutation == "generation":
        value["result_projection"]["result_revision"] = 2
    else:
        value["evidence"]["experience_release_id"] = "different"
    with pytest.raises(ValidationError):
        contracts.ResultSnapshotInput.model_validate(value)


@pytest.mark.parametrize("message", ["", "x" * 4001])
def test_deep_dive_message_bounds(message):
    with pytest.raises(ValidationError):
        contracts.DeepDiveResultData.model_validate(data(message=message))


def test_completion_renders_markdown_and_builds_a_deep_dive_result(valid_v1_doc):
    draft = TurnDraft(next_state=completed_state(), completion=bundle())
    activity = SimpleNamespace(id="a1")
    block = activity_block(activity, draft)
    assert (block.type, block.schema_version, block.content) == ("markdown", 1, "Content.")
    captured = SimpleNamespace(activity=activity, parent=SimpleNamespace(id="c1"),
                               release=SimpleNamespace(release_id="e1"))
    stored = _new_result(captured, draft, NOW)
    assert stored.result_projection.activity_type == "personality_deep_dive"
    assert stored.result_projection.data == stored.card_projection == draft.completion.card
    context = CompletionContext(snapshot=make_turn_snapshot(valid_v1_doc), answers=draft.next_state.answers,
                                next_activity_revision=9)
    assert context.selection is None


def test_completed_deep_dive_never_projects_personality_or_invalidates_primary():
    draft = TurnDraft(next_state=completed_state(), completion=bundle())
    calls = []
    profile = SimpleNamespace(record_personality=calls.append)
    begun = SimpleNamespace(snapshot=SimpleNamespace(activity=SimpleNamespace(
        state=SimpleNamespace(current_result_id="primary-result")), next_result_revision=2))
    response = SimpleNamespace(status="completed", completed_at=NOW)
    TurnService._record_projections(SimpleNamespace(_project=TurnService._project), begun,
                                    None, draft, response, profile)
    assert calls == []


def test_message_snapshot_hides_deep_dive_from_explanation_and_workflow():
    stored = contracts.StoredResult(**snapshot(), validity="valid", created_at=NOW)
    activity = SimpleNamespace(id="a1", state=SimpleNamespace(type="personality_deep_dive",
        current_result_id="result-1"), experience_snapshot=SimpleNamespace(release_id="e1"), revision=9)
    agent_release = SimpleNamespace(content={"greeting_text": "Hello", "allowed_activity_profiles": []},
                                    content_hash="sha256:" + "a" * 64)
    store = SimpleNamespace(
        _latest_blocks=lambda session, conversation_id: {},
        snapshots=SimpleNamespace(get=lambda session, pin: agent_release),
        activities=SimpleNamespace(get=lambda *args: activity),
        results=SimpleNamespace(latest_revision=lambda *args: 1, get=lambda *args: stored),
        messages=SimpleNamespace(recent=lambda *args: (), count_user=lambda *args: 0),
        access=SimpleNamespace(clock=SimpleNamespace(now=lambda session: NOW)))
    parent = SimpleNamespace(id="c1", active_activity_id="a1", agent_snapshot=None)
    captured = TurnStore._message_snapshot(store, None, parent)
    assert captured.result_card is None and captured.current_result is None
    assert captured.activity is activity and captured.next_result_revision == 2
