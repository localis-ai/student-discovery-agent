"""T045 (FR-023, FR-027) over real PostgreSQL: a phone number typed in chat is stored, traced and sent to the model
as [SĐT]; only the contact form's prefill carries it back to the student, and nothing is written for it."""
import json

import pytest
from sqlalchemy import select

from agent_runtime.agent.model import ModelReply
from agent_runtime.infrastructure.db.tables import messages, responses, runtime_traces
from agent_runtime.infrastructure.db.trace import DatabaseTraceSink
from agent_runtime.workflow.ports import InMemoryProfilePort
from tests.helpers.chat import build_chat
from tests.helpers.chatflow import chatflow_content
from tests.integration.test_chatflow_trace import LateSink

pytestmark = pytest.mark.integration

CONSENT = {"policy_version": "2026-12-01", "summary": "IHRD dùng thông tin để tư vấn.", "scopes": ["contact"]}
TEXT = "sđt em 0901 234 567"
DIGITS = ("0901 234 567", "0901234567", "901 234 567")
GRAPH = {
    "entry": "start", "variables": [],
    "nodes": [{"id": "start", "type": "start"}, {"id": "guard", "type": "phone_guard"},
              {"id": "say", "type": "llm", "config": {"prompt": "Học sinh nói: {{sys.query}}"}},
              {"id": "reply", "type": "answer", "config": {"text": "{{say.text}}", "blocks": [{"type": "upstream"}]}}],
    "edges": [{"id": "e1", "source": "start", "source_handle": "next", "target": "guard"},
              {"id": "e2", "source": "guard", "source_handle": "phone_found", "target": "say"},
              {"id": "e3", "source": "guard", "source_handle": "none", "target": "say"},
              {"id": "e4", "source": "say", "source_handle": "success", "target": "reply"},
              {"id": "e5", "source": "say", "source_handle": "error", "target": "reply"}]}


def test_a_typed_phone_is_redacted_in_the_stored_message_trace_and_model_input(test_database, valid_v2_doc, validator):
    sink = LateSink()
    rig = build_chat(test_database, valid_v2_doc, validator, trace_sink=sink, agent_content=chatflow_content(GRAPH),
                     extra_blocks=("contact_form",))
    sink.sink = DatabaseTraceSink(rig.uow)
    rig.service.profile = port = InMemoryProfilePort({"consent": CONSENT})
    try:
        rig.model._outcomes.append(ModelReply(text="Mình đã nhận được nhé"))
        data = rig.send(TEXT, revision=0, key="m1").data
        assert data["status"] == "completed", data.get("error")
        form = next(block for block in data["output"]["blocks"] if block["type"] == "contact_form")
        assert form["prefill_phone"] == "0901234567" and not form.get("invitation_id")
        assert form["policy"]["policy_version"] == "2026-12-01"
        with rig.uow.begin() as session:
            stored_text = session.scalars(select(messages.c.text).where(
                messages.c.conversation_id == rig.conversation_id, messages.c.role == "user")).one()
            traces = [json.dumps({k: str(v) for k, v in row.items()}, ensure_ascii=False)
                      for row in session.execute(select(runtime_traces)).mappings()]
            # The prefill rides only on the live response: the stored assistant blocks and Response drop it.
            stored_blocks = json.dumps(session.scalars(select(messages.c.blocks).where(
                messages.c.conversation_id == rig.conversation_id)).all(), ensure_ascii=False)
            stored_responses = json.dumps(session.scalars(select(responses.c.response_data).where(
                responses.c.conversation_id == rig.conversation_id)).all(), ensure_ascii=False)
        assert stored_text == "sđt em [SĐT]"
        assert "contact_form" in stored_blocks and "contact_form" in stored_responses
        sent = json.dumps([str(message) for call in rig.model.calls for message in call], ensure_ascii=False)
        assert "[SĐT]" in sent
        assert traces
        for haystack in (stored_text, stored_blocks, stored_responses, sent, *traces):
            assert not any(digits in haystack for digits in DIGITS)
        assert port.revision == 1  # no write API was called for the number
    finally:
        rig.dispose()


def test_redacted_history_is_what_the_next_turn_sends_to_the_model(test_database, valid_v2_doc, validator):
    graph = {**GRAPH, "nodes": [GRAPH["nodes"][0], GRAPH["nodes"][1],
                                {"id": "say", "type": "llm", "config": {"prompt": "Nói tiếp", "history_messages": 4}},
                                GRAPH["nodes"][3]]}
    rig = build_chat(test_database, valid_v2_doc, validator, agent_content=chatflow_content(graph),
                     extra_blocks=("contact_form",))
    rig.service.profile = InMemoryProfilePort({"consent": CONSENT})
    try:
        rig.model._outcomes += [ModelReply(text="ok"), ModelReply(text="ok")]
        rig.send(TEXT, revision=0, key="m1")
        rig.send("cảm ơn", revision=1, key="m2")
        history = json.dumps([str(message) for message in rig.model.calls[-1]], ensure_ascii=False)
        assert "[SĐT]" in history and not any(digits in history for digits in DIGITS)
    finally:
        rig.dispose()
