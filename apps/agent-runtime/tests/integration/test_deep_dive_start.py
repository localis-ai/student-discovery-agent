"""The first deep-dive block references the actual persisted activity, including replay."""
import pytest

from agent_runtime.agent.model import ModelReply, ToolCall
from agent_runtime.sessions.repositories.activities import ActivityRepository
from agent_runtime.sessions.repositories.conversations import ConversationRepository
from agent_runtime.sessions.schemas.activity import ADAPTIVE_PROFILE, DEEP_DIVE_PROFILE
from agent_runtime.sessions.schemas.conversation import CreateConversationInput
from agent_runtime.sessions.services.turn_input import parse_message_input
from tests.helpers.builders import experience_release
from tests.helpers.chat import _agent_content, build_chat
from tests.helpers.deep_dive import valid_deep_dive_doc
from tests.unit.sessions.test_deep_dive_schemas import capabilities

pytestmark = pytest.mark.integration


def test_deep_dive_message_start_persists_the_question_activity_id_and_replays(test_database, valid_v2_doc, validator):
    experience_id = "exp_riasec_deep_house_r"
    content = _agent_content()
    content["allowed_activity_profiles"].append(DEEP_DIVE_PROFILE)
    binding = next(item for item in content["tools"] if item["name"] == "assessment.start")
    binding["params"]["experiences"].append({"experience_id": experience_id,
        "algorithm_profile": DEEP_DIVE_PROFILE, "label": "Deep dive"})
    rig = build_chat(test_database, valid_v2_doc, validator, agent_content=content)
    try:
        caps = capabilities(profiles=(ADAPTIVE_PROFILE, DEEP_DIVE_PROFILE))
        created = rig.conversations.create(rig.caller, CreateConversationInput(idempotency_key="create-deep",
            accepted_activity_profiles=caps.accepted_activity_profiles, supported_blocks=caps.supported_blocks))
        conversation_id = created.data["conversation"]["id"]
        rig.service.store.persistence.product.experiences[(experience_id, DEEP_DIVE_PROFILE)] = experience_release(
            valid_deep_dive_doc(), release_id="deep-release", algorithm_profile=DEEP_DIVE_PROFILE)
        with rig.uow.begin() as session:
            repo = ConversationRepository()
            parent = repo.get(session, conversation_id, rig.caller.owner_id)
            repo.save(session, parent.model_copy(update={"display_name": "Lan"}))
        rig.model._outcomes.append(ModelReply(text="", tool_calls=(ToolCall(id="deep", name="assessment.start",
            arguments={"experience_id": experience_id}),)))
        request = parse_message_input({"expected_revision": 0, "idempotency_key": "deep-start",
                                       "content": [{"type": "text", "text": "deep dive"}]})
        first = rig.service.submit(rig.caller, conversation_id, request)
        data = first.data
        assert data["status"] == "completed", data.get("error")
        assert data["activity"]["status"] == "in_progress"
        assert data["activity"]["display_name"] == "Lan"
        question = next(block for block in data["output"]["blocks"] if block["type"] == "assessment_question")
        assert question["activity_id"] == data["activity"]["id"]
        with rig.uow.begin() as session:
            stored = ActivityRepository().get(session, conversation_id, question["activity_id"])
            assert stored.state.current_question.question_id == question["question_id"] == "q_deep_r_01"
            assert stored.state.progress.completed == 0
        replay = rig.service.submit(rig.caller, conversation_id, request)
        assert replay.replayed and replay.data == first.data and len(rig.model.calls) == 1
    finally:
        rig.dispose()
