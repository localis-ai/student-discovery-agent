# ruff: noqa: F811  (fixtures are imported from test_turn_completion and used as arguments)
"""Over signed internal HTTP and real PostgreSQL: a pick from a shown major_choices block is validated, written to the
profile before anything answers it, and stored on the student's message (DEC-26)."""
from datetime import UTC, datetime

import pytest
from sqlalchemy import select

from agent_runtime.infrastructure.db.tables import messages
from agent_runtime.sessions.schemas.activity import NewMessage
from agent_runtime.sessions.services.turn_input import parse_turn_input
from agent_runtime.workflow.ports import InMemoryProfilePort, NullProfilePort
from tests.helpers.turns import current_state, post_turn
from tests.integration.test_turn_completion import capped_definition, completion_http, favour, name, run_answers  # noqa: F401

pytestmark = pytest.mark.integration

MAJORS = ["maj_cntt", "maj_kt", "maj_tlh"]
NAMES = ["Công nghệ thông tin", "Kế toán", "Tâm lý học"]
BLOCK = {"block_id": "majors-1", "type": "major_choices", "schema_version": 1, "title": "Chọn ngành", "max_select": 3,
         "items": [{"major_id": major_id, "name": name, "summary": "", "ihrd_offered": True, "origin": "house",
                    "document_id": major_id, "revision": 1} for major_id, name in zip(MAJORS, NAMES, strict=True)]}


def show_list(rig):
    """What a career.suggest_majors turn leaves behind: an assistant message holding the list."""
    message = NewMessage(message_id="m-majors", turn_id="t-majors", role="assistant", blocks=(BLOCK,))
    with rig.uow.begin() as session:
        rig.service.store.messages.append(session, rig.conversation_id, current_state(rig)[0], (message,),
                                          datetime.now(UTC))


def selection(rig, major_ids, *, key, revision=None, block_id="majors-1"):
    return parse_turn_input({
        "type": "interaction", "action": "select_majors", "payload": {"major_ids": major_ids, "block_id": block_id},
        "expected_revision": revision or current_state(rig)[0], "idempotency_key": key})


def finished(completion_http):
    client, rig, _ = completion_http
    name(client, rig)
    run_answers(client, rig, favour("r"), 12)
    assert current_state(rig)[2]["status"] == "completed"
    rig.service.profile = InMemoryProfilePort(initial_revision=1)
    show_list(rig)
    return client, rig


def test_selection_is_saved_and_stored_with_the_message(completion_http):
    client, rig = finished(completion_http)
    before = current_state(rig)[0]
    response = post_turn(client, rig, selection(rig, MAJORS, key="pick-1"))
    assert response.status_code == 200, response.json()
    data = response.json()["data"]
    assert data["status"] == "completed", data.get("error")
    assert data["output"]["blocks"][0]["type"] == "text"
    assert current_state(rig)[0] == before + 1
    with rig.uow.begin() as session:
        stored = session.scalars(select(messages.c.interaction).where(
            messages.c.conversation_id == rig.conversation_id, messages.c.role == "user")
            .order_by(messages.c.ordinal.desc()).limit(1)).one()
    assert stored["action"] == "select_majors" and stored["major_ids"] == MAJORS
    assert rig.service.profile.snapshot()["interested_career_groups"] == NAMES
    assert rig.service.profile.revision == 2


@pytest.mark.parametrize("changes,status", [({"revision": 1}, 409), ({"block_id": "other"}, 422)])
def test_a_rejected_selection_never_reaches_the_profile(completion_http, changes, status):
    client, rig = finished(completion_http)
    assert post_turn(client, rig, selection(rig, MAJORS, key="pick-bad", **changes)).status_code == status
    assert rig.service.profile.revision == 1
    assert "interested_career_groups" not in rig.service.profile.snapshot()


def test_a_profile_that_refuses_the_write_fails_the_turn(completion_http):
    client, rig = finished(completion_http)
    rig.service.profile = NullProfilePort()
    data = post_turn(client, rig, selection(rig, MAJORS, key="pick-down")).json()["data"]
    assert data["status"] == "failed" and data["error"]["code"] == "SYS_UNAVAILABLE"
