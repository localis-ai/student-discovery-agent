# ruff: noqa: F811  (fixtures are imported from test_turn_completion and used as arguments)
"""Over signed internal HTTP and real PostgreSQL: opening an occupation card and saving ticked occupations."""
from datetime import UTC, datetime

import pytest

from agent_runtime.sessions.schemas.activity import NewMessage
from agent_runtime.sessions.services.turn_input import parse_turn_input
from agent_runtime.workflow.ports import InMemoryProfilePort
from tests.helpers.turns import current_state, post_turn
from tests.integration.test_major_selection_turn import finished
from tests.integration.test_turn_completion import capped_definition, completion_http  # noqa: F401

pytestmark = pytest.mark.integration


def job_list(block_id):
    return {"block_id": block_id, "type": "occupation_list", "schema_version": 1, "major_id": "maj_cntt",
            "title": "Nghề", "max_select": 10,
            "items": [{"occupation_id": "occ_ai", "name": "AI Engineer", "one_liner": "", "document_id": "occ_ai",
                       "revision": 1, "niches": [{"niche_id": "nic_cv", "name": "Computer Vision"}]}]}


def show(rig, block_id):
    message = NewMessage(message_id=f"m-{block_id}", turn_id=f"t-{block_id}", role="assistant",
                         blocks=(job_list(block_id),))
    with rig.uow.begin() as session:
        rig.service.store.messages.append(session, rig.conversation_id, current_state(rig)[0], (message,),
                                          datetime.now(UTC))


def press(rig, action, payload, *, key):
    return parse_turn_input({"type": "interaction", "action": action, "payload": payload,
                             "expected_revision": current_state(rig)[0], "idempotency_key": key})


def test_ticked_occupations_are_saved_only_from_the_newest_list(completion_http):
    client, rig = finished(completion_http)
    show(rig, "jobs-old")
    show(rig, "jobs-new")
    stale = press(rig, "select_occupations", {"occupation_ids": ["occ_ai"], "block_id": "jobs-old"}, key="s-1")
    assert post_turn(client, rig, stale).status_code == 422
    fresh = press(rig, "select_occupations", {"occupation_ids": ["occ_ai"], "block_id": "jobs-new"}, key="s-2")
    data = post_turn(client, rig, fresh).json()["data"]
    assert data["status"] == "completed", data.get("error")
    assert "AI Engineer" in data["output"]["blocks"][0]["content"]
    assert rig.service.profile.snapshot()["interested_occupations"] == ["AI Engineer"]


@pytest.mark.parametrize("occupation_id,status", [("nic_cv", 200), ("occ_other", 422)])
def test_a_card_opens_only_for_an_entry_the_block_names(completion_http, occupation_id, status):
    client, rig = finished(completion_http)
    rig.service.profile = InMemoryProfilePort(initial_revision=1)
    show(rig, "jobs-1")
    request = press(rig, "view_occupation", {"occupation_id": occupation_id, "block_id": "jobs-1"}, key="v-1")
    response = post_turn(client, rig, request)
    assert response.status_code == status, response.json()
    if status == 200:  # this release binds no career tool, so the card is reported as not openable
        assert response.json()["data"]["status"] == "completed"
    assert rig.service.profile.revision == 1
