"""Deep dives inherit the conversation name and start on the first fixed item."""
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace

import pytest

from agent_runtime.sessions.errors import RuntimeSessionError
from agent_runtime.sessions.schemas.activity import DEEP_DIVE_PROFILE
from agent_runtime.sessions.schemas.conversation import ConversationRecord
from agent_runtime.sessions.schemas.release import ReleaseKey
from agent_runtime.sessions.services.activity import ActivityPersistence
from agent_runtime.sessions.services.releases import validate_snapshot_integrity
from tests.helpers.builders import experience_release
from tests.helpers.deep_dive import valid_deep_dive_doc
from tests.unit.sessions.test_deep_dive_schemas import capabilities


def release():
    document = valid_deep_dive_doc()
    document["questions"].reverse()  # storage order must not override item_order
    return validate_snapshot_integrity(experience_release(document, algorithm_profile=DEEP_DIVE_PROFILE))


def parent(name="Lan"):
    now = datetime(2026, 12, 15, tzinfo=UTC)
    return ConversationRecord(id="conv1", owner_id="owner", environment="demo", status="active", revision=0,
        agent_snapshot=ReleaseKey(environment="demo", kind="agent", release_id="agent1"),
        capability_snapshot=capabilities(),
        created_at=now, expires_at=now + timedelta(hours=1), content_retention_seconds=86400, display_name=name)


def persistence():
    """Keep the insert path real; replace only transaction-backed repositories and guards."""
    records = {}
    svc = ActivityPersistence(None, None, None)
    svc._permission = lambda *args: None
    svc.access = SimpleNamespace(check_open=lambda session, caller, parent: parent.created_at)
    svc.snapshots = SimpleNamespace(store=lambda session, value: ReleaseKey(
        environment=value.environment, kind=value.kind, release_id=value.release_id))
    svc.activities = SimpleNamespace(insert=lambda session, record: records.update(activity=record))
    svc.conversations = SimpleNamespace(save=lambda session, record: records.update(parent=record))
    return svc, records


@pytest.mark.parametrize("activity_id", [None, "preallocated-deep-dive"])
def test_insert_deep_dive_starts_named_on_first_item_with_real_id(activity_id):
    svc, stored = persistence()
    kwargs = {} if activity_id is None else {"activity_id": activity_id}
    activity, updated, _ = svc.insert_activity(None, None, parent(), release(), "exp_riasec_deep_house_r",
                                             DEEP_DIVE_PROFILE, **kwargs)
    assert stored["activity"] == activity
    assert stored["parent"] == updated
    assert activity.id and updated.active_activity_id == activity.id
    if activity_id:
        assert activity.id == activity_id
    state = activity.state
    assert state.status == "in_progress" and state.display_name == "Lan"
    assert state.schema_version == state.state_schema_version == 3
    assert state.house_id == "house_r" and state.algorithm_profile == DEEP_DIVE_PROFILE
    assert state.current_question.question_id == "q_deep_r_01"
    assert len(state.current_question.options) == 5
    assert state.answers == () and state.clarification is None and state.current_result_id is None
    assert state.progress.completed == 0 and state.progress.total == 9


def test_insert_deep_dive_refuses_missing_conversation_name():
    svc, stored = persistence()
    with pytest.raises(RuntimeSessionError) as error:
        svc.insert_activity(None, None, parent(None), release(), "exp_riasec_deep_house_r", DEEP_DIVE_PROFILE)
    assert (error.value.status, error.value.code) == (422, "INVALID_ACTIVITY_TRANSITION")
    assert stored == {}
