"""Deep-dive contracts, projection, capability negotiation and immutable release checks."""
from datetime import UTC, datetime, timedelta

import pytest
from pydantic import TypeAdapter, ValidationError

from agent_runtime.evaluations.services.validator import ExperienceValidator
from agent_runtime.sessions.errors import RuntimeSessionError
from agent_runtime.sessions.schemas import activity
from agent_runtime.sessions.schemas.conversation import ConversationRecord
from agent_runtime.sessions.schemas.release import ReleaseKey
from agent_runtime.sessions.schemas.responses import ActivitySummary
from agent_runtime.sessions.services.releases import validate_release, validate_snapshot_integrity
from agent_runtime.sessions.services.turn_response import project_activity
from agent_runtime.sessions.trace import TraceEvent
from tests.helpers.builders import adaptive_capabilities, experience_release
from tests.helpers.deep_dive import valid_deep_dive_doc

PROFILE = "riasec.deepdive.mean.v1"
QUESTION = {"question_id": "q_deep_r_01", "title": "Question?",
            "options": [{"id": f"o{n}", "label": f"L{n}"} for n in range(1, 6)]}


def state(**changes):
    return {"state_schema_version": 3, "schema_version": 3, "type": "personality_deep_dive",
            "algorithm_profile": PROFILE, "house_id": "house_r", "status": "in_progress",
            "display_name": "Lan", "current_question": QUESTION, "clarification": None, "answers": [],
            "progress": {"completed": 0, "total": 9}, "current_result_id": None} | changes


def capabilities(versions=(1, 2, 3), profiles=(PROFILE,)):
    return activity.CapabilitySnapshot(accepted_activity_profiles=profiles, legacy_enabled=False,
        supported_blocks=[{"type": kind, "schema_versions": supported} for kind, supported in (
            ("text", [1]), ("assessment_question", versions), ("assessment_clarification", [1, 2]),
            ("personality_card", [1]))])


def test_deep_dive_starts_with_name_and_nine_items():
    parsed = TypeAdapter(activity.ActivityState).validate_python(state())
    assert parsed.state_schema_version == 3
    assert parsed.progress == activity.AssessmentProgressDeepDive(completed=0)
    assert activity.DEEP_DIVE_PROFILE == PROFILE


@pytest.mark.parametrize("changes", [
    {"status": "collecting_name", "display_name": None, "current_question": None},
    {"display_name": None}, {"display_name": "   "}, {"status": "ended", "display_name": None,
                                                          "current_question": None},
    {"house_id": "house_x"}, {"algorithm_profile": "riasec.mean.bounds.v2"}, {"schema_version": 2},
    {"progress": {"completed": 0, "total": 6}}, {"progress": {"completed": 10, "total": 9}},
    {"progress": {"completed": True, "total": 9}}, {"progress": {"completed": 1, "total": 9}},
    {"current_question": None}, {"current_result_id": "result-1"},
    {"status": "completed", "current_question": None, "current_result_id": "result-1"},
])
def test_invalid_deep_dive_states_are_rejected(changes):
    with pytest.raises(ValidationError):
        TypeAdapter(activity.ActivityState).validate_python(state(**changes))


def completed_state():
    answers = []
    for n in range(1, 10):
        question = QUESTION | {"question_id": f"q_deep_r_{n:02d}"}
        answers.append({"answer_id": f"answer-{n}", "question_id": question["question_id"], "option_id": "o1",
                        "ordinal": n, "accepted_activity_revision": n, "source": "option", "question": question})
    return state(status="completed", answers=answers, progress={"completed": 9, "total": 9},
                 current_question=None, current_result_id="result-1")


def test_deep_dive_completion_requires_all_nine_answers():
    parsed = TypeAdapter(activity.ActivityState).validate_python(completed_state())
    assert len(parsed.answers) == parsed.progress.completed == 9


@pytest.mark.parametrize("mutation", ["duplicate", "ordinal", "in_progress", "result_before_completion"])
def test_deep_dive_progress_and_answer_invariants(mutation):
    value = completed_state()
    if mutation == "duplicate":
        value["answers"][1] = value["answers"][0]
    elif mutation == "ordinal":
        value["answers"][0]["ordinal"] = 2
    elif mutation == "in_progress":
        value.update(status="in_progress", current_result_id=None, current_question=QUESTION)
    else:
        value.update(status="ended", answers=[], progress={"completed": 0, "total": 9})
    with pytest.raises(ValidationError):
        TypeAdapter(activity.ActivityState).validate_python(value)


def test_deep_dive_view_projection_and_response_summary():
    now = datetime(2026, 12, 15, tzinfo=UTC)
    release = validate_snapshot_integrity(experience_release(valid_deep_dive_doc(), algorithm_profile=PROFILE))
    key = ReleaseKey(environment="demo", kind="experience", release_id=release.release_id)
    parent = ConversationRecord(id="conv1", owner_id="owner", environment="demo", status="active", revision=0,
        agent_snapshot=ReleaseKey(environment="demo", kind="agent", release_id="agent1"),
        capability_snapshot=capabilities(), created_at=now, expires_at=now + timedelta(hours=1),
        content_retention_seconds=86400)
    record = activity.ActivityRecord(id="act1", conversation_id=parent.id, experience_id="exp1",
        experience_snapshot=key, engine_version=release.engine_version, revision=0, state=state(), created_at=now)
    view = project_activity(parent, record, release, None)
    assert view.type == "personality_deep_dive"
    assert view.house_id == "house_r" and view.progress.total == 9
    assert TypeAdapter(activity.ActivityView).validate_python(view.model_dump()) == view
    summary = ActivitySummary.from_view(view)
    assert summary.schema_version == 3 and summary.progress.total == 9 and summary.algorithm_profile == PROFILE
    with pytest.raises(ValidationError):
        TypeAdapter(activity.ActivityView).validate_python(view.model_dump() | {"display_name": None})


def test_deep_dive_question_block_is_a_public_typed_block():
    block = {"block_id": "block1", "type": "assessment_question", "schema_version": 3,
             "activity_id": "act1", **QUESTION, "progress": {"completed": 0, "total": 9}}
    assert TypeAdapter(activity.TypedBlock).validate_python(block).model_dump(mode="json") == block
    with pytest.raises(ValidationError):
        TypeAdapter(activity.TypedBlock).validate_python(block | {"progress": {"completed": 0, "total": 6}})


def test_deep_dive_requires_question_block_v3():
    assert capabilities().accepted_activity_profiles == (PROFILE,)
    with pytest.raises(ValidationError):
        capabilities(versions=(1, 2))


def test_mixed_profiles_retain_adaptive_full_manifest_requirement():
    assert capabilities(profiles=(activity.ADAPTIVE_PROFILE, PROFILE))
    with pytest.raises(ValidationError):
        activity.CapabilitySnapshot(accepted_activity_profiles=(activity.ADAPTIVE_PROFILE, PROFILE),
            legacy_enabled=False, supported_blocks=[{"type": "assessment_question", "schema_versions": [3]}])


def test_clarification_block_does_not_advertise_version_three():
    with pytest.raises(ValidationError):
        activity.SupportedBlock(type="assessment_clarification", schema_versions=(3,))


def test_deep_dive_release_is_validated_and_pinned_with_its_profile():
    descriptor = experience_release(valid_deep_dive_doc(), algorithm_profile=PROFILE)
    assert validate_snapshot_integrity(descriptor).algorithm_profile == PROFILE
    assert validate_release(descriptor, environment="demo", capabilities=capabilities(),
                            validator=ExperienceValidator()).algorithm_profile == PROFILE


@pytest.mark.parametrize("caps", [activity.CapabilitySnapshot(), adaptive_capabilities()])
def test_deep_dive_release_requires_negotiated_profile(caps):
    descriptor = experience_release(valid_deep_dive_doc(), algorithm_profile=PROFILE)
    with pytest.raises(RuntimeSessionError) as error:
        validate_release(descriptor, environment="demo", capabilities=caps, validator=ExperienceValidator())
    assert error.value.code == "INCOMPATIBLE_SCHEMA"


@pytest.mark.parametrize("profile", [None, activity.ADAPTIVE_PROFILE])
def test_deep_dive_snapshot_rejects_mismatched_profile(profile):
    with pytest.raises(RuntimeSessionError) as error:
        validate_snapshot_integrity(experience_release(valid_deep_dive_doc(), algorithm_profile=profile))
    assert error.value.code == "INCOMPATIBLE_RELEASE"


def test_trace_accepts_deep_dive_profile_metadata():
    event = TraceEvent(event_id="a" * 32, request_id="00000000-0000-4000-8000-000000000000",
        action="activity.start", step="complete", outcome="success", algorithm_profile=PROFILE,
        timestamp=datetime(2026, 12, 15, tzinfo=UTC))
    assert event.algorithm_profile == PROFILE
