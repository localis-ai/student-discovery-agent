"""Profile events: activity-less interactions whose writes Product already made. The runtime only runs the graph."""
import json

import pytest
from sqlalchemy import select

from agent_runtime.agent.model import ModelReply, ToolCall
from agent_runtime.infrastructure.db.tables import activities as activities_table
from agent_runtime.infrastructure.db.tables import messages, runtime_traces
from agent_runtime.infrastructure.db.trace import DatabaseTraceSink
from agent_runtime.sessions.errors import RuntimeSessionError
from agent_runtime.sessions.services.message_turns import PROFILE_EVENT_TEXTS
from agent_runtime.workflow.ports import InMemoryProfilePort
from tests.helpers.chat import EXPERIENCE, build_chat
from tests.helpers.chatflow import chatflow_content

pytestmark = pytest.mark.integration

PHONE = "0901234567"
FLOW = {
    "entry": "start", "variables": [],
    "nodes": [{"id": "start", "type": "start"},
              {"id": "reply", "type": "answer", "config": {
                  "text": "ev={{sys.event.action}} rev={{sys.event.profile_revision}} q=[{{sys.query}}]"}}],
    "edges": [{"id": "e1", "source": "start", "source_handle": "next", "target": "reply"}]}

PAYLOADS = {
    "confirm_profile": {"proposal_id": "prp_1", "values": {"entry_level": "thpt_grade_11"},
                        "expected_profile_revision": 3},
    "skip_profile": {"proposal_id": "prp_1", "field_keys": ["budget_tier"]},
    "submit_profile_form": {"form_id": "frm_1", "values": {"budget_tier": "under_20m"}, "expected_profile_revision": 3},
    "submit_contact": {"invitation_id": "inv_1", "phone": PHONE, "age_group": "16_17", "guardian_confirmed": False,
                       "consent": {"policy_version": "2026-12-01", "scopes": ["contact", "profile"]}},
    "dismiss_contact_invite": {"invitation_id": "inv_1"},
}


class LateSink:
    sink = None

    def emit(self, event):
        self.sink.emit(event)


@pytest.fixture
def chat(test_database, valid_v2_doc, validator):
    sink = LateSink()
    made = build_chat(test_database, valid_v2_doc, validator, agent_content=chatflow_content(FLOW), trace_sink=sink)
    sink.sink = DatabaseTraceSink(made.uow)
    made.service.profile = InMemoryProfilePort(initial_revision=7)
    yield made
    made.dispose()


def activity_rows(chat):
    with chat.uow.begin() as session:
        return [dict(row) for row in session.execute(select(activities_table).where(
            activities_table.c.conversation_id == chat.conversation_id)).mappings()]


def stored(chat):
    with chat.uow.begin() as session:
        rows = session.execute(select(messages.c.role, messages.c.text, messages.c.interaction, messages.c.blocks)
                               .where(messages.c.conversation_id == chat.conversation_id)
                               .order_by(messages.c.ordinal)).mappings()
        return [dict(row) for row in rows]


def traces(chat):
    with chat.uow.begin() as session:
        return [dict(row) for row in session.execute(select(runtime_traces).where(
            runtime_traces.c.conversation_id == chat.conversation_id)).mappings()]


@pytest.mark.parametrize("action", list(PAYLOADS))
def test_each_event_runs_the_graph_with_sys_event_and_no_activity(chat, action):
    data = chat.send({"action": action, "payload": PAYLOADS[action]}, revision=0, key="e1").data
    assert data["status"] == "completed"
    assert data["activity"] is None and activity_rows(chat) == []
    # profile_revision comes from the snapshot read after Product's write (the payload carries no echo).
    assert data["output"]["blocks"][0]["content"] == f"ev={action} rev=7 q=[]"
    user, assistant = stored(chat)[-2:]  # after the greeting
    assert user == {"role": "user", "text": PROFILE_EVENT_TEXTS[action], "interaction": None, "blocks": []}
    assert assistant["role"] == "assistant"
    assert chat.revision() == 1


def test_an_echo_from_product_wins_over_the_snapshot(chat):
    payload = {**PAYLOADS["confirm_profile"], "result": {"fields_written": ["entry_level"], "profile_revision": 9}}
    data = chat.send({"action": "confirm_profile", "payload": payload}, revision=0, key="e1").data
    assert data["output"]["blocks"][0]["content"] == "ev=confirm_profile rev=9 q=[]"


def test_an_event_leaves_an_open_activity_untouched(test_database, valid_v2_doc, validator):
    """Typed text may start an assessment through the agent; a later profile event must not move it."""
    flow = {"entry": "start", "variables": [],
            "nodes": [{"id": "start", "type": "start"},
                      {"id": "typed", "type": "if_else", "config": {"condition": {"!=": [{"var": "sys.query"}, ""]}}},
                      {"id": "assist", "type": "agent", "config": {"tools": ["assessment.start"]}},
                      {"id": "plain", "type": "answer", "config": {"blocks": [{"type": "upstream"}]}},
                      {"id": "reply", "type": "answer", "config": {"text": "ev={{sys.event.action}}"}}],
            "edges": [{"id": "e1", "source": "start", "source_handle": "next", "target": "typed"},
                      {"id": "e2", "source": "typed", "source_handle": "true", "target": "assist"},
                      {"id": "e3", "source": "typed", "source_handle": "false", "target": "reply"},
                      {"id": "e4", "source": "assist", "source_handle": "success", "target": "plain"},
                      {"id": "e5", "source": "assist", "source_handle": "handoff", "target": "plain"}]}
    chat = build_chat(test_database, valid_v2_doc, validator, agent_content=chatflow_content(flow))
    try:
        chat.model._outcomes.append(ModelReply(text="", tool_calls=(
            ToolCall("c1", "assessment.start", {"experience_id": EXPERIENCE}),)))
        activity = chat.send("mình muốn làm bài", revision=0, key="m1").data["activity"]
        before = activity_rows(chat)
        assert activity and len(before) == 1
        data = chat.send({"action": "skip_profile", "activity_id": activity["id"], "payload": {}},
                         revision=1, key="e1").data
        assert data["status"] == "completed" and data["output"]["blocks"][0]["content"] == "ev=skip_profile"
        assert activity_rows(chat) == before  # same revision, same state
        assert data["activity"]["id"] == activity["id"] and data["activity"]["revision"] == activity["revision"]
    finally:
        chat.dispose()


def test_submit_contact_phone_never_reaches_messages_or_traces(chat):
    chat.send({"action": "submit_contact", "payload": PAYLOADS["submit_contact"]}, revision=0, key="c1")
    assert PHONE not in json.dumps(stored(chat), ensure_ascii=False, default=str)
    rows = traces(chat)
    assert rows and PHONE not in json.dumps(rows, ensure_ascii=False, default=str)


def test_same_key_replays_without_running_again(chat):
    body = {"action": "dismiss_contact_invite", "payload": PAYLOADS["dismiss_contact_invite"]}
    first = chat.send(body, revision=0, key="d1")
    again = chat.send(body, revision=0, key="d1")
    assert again.replayed and again.data["id"] == first.data["id"] and chat.message_count() == 3  # greeting + one turn


def test_activity_actions_still_need_an_activity_id(chat):
    with pytest.raises(RuntimeSessionError) as error:
        chat.send({"action": "set_name", "payload": {"display_name": "Ngân"}}, revision=0, key="s1")
    assert error.value.code == "INVALID_INPUT"
