"""FR-PRF-10: a returning student is greeted by the saved name and offered it when an assessment asks for one."""
from types import SimpleNamespace

import pytest

from agent_runtime.sessions.schemas.release import AgentTemplates
from agent_runtime.sessions.services.conversations import ConversationService, greeting_for
from agent_runtime.sessions.services.message_turns import KNOWN_NAME_CHIP, known_display_name
from agent_runtime.tools.assessment import TOOLS, StartArguments, StartAssessmentParams
from agent_runtime.tools.kit import Handoff, Settle
from agent_runtime.workflow.ports import InMemoryProfilePort, NullProfilePort

PROD_GREETING = "Chào bạn! Mình là IHRD Mentor, trợ lý AI giúp bạn tìm ra hướng học hợp với chính mình 👋"


@pytest.mark.parametrize(("text", "name", "expected"), [
    ("Chào {{display_name}}! Mình là IHRD Mentor.", "Ngân", "Chào Ngân! Mình là IHRD Mentor."),
    ("Chào {{ display_name }}! Mình là IHRD Mentor.", None, "Chào bạn! Mình là IHRD Mentor."),
    (PROD_GREETING, "Kim Ngân", PROD_GREETING.replace("Chào bạn", "Chào Kim Ngân", 1)),
    ("Xin chào bạn, mình là Mentor.", "Ngân", "Xin chào Ngân, mình là Mentor."),
    (PROD_GREETING, None, PROD_GREETING),
    ("Hello! Mình là Mentor, giúp bạn chọn ngành.", "Ngân", "Hello! Mình là Mentor, giúp bạn chọn ngành."),
])
def test_greeting_addresses_the_saved_name(text, name, expected):
    assert greeting_for(text, name) == expected


@pytest.mark.parametrize(("profile", "expected"), [
    ({"display_name": "  Kim   Ngân "}, "Kim Ngân"), ({"display_name": "Ngân123"}, None),
    ({"display_name": "Mình tên là Kim Ngân"}, "Kim Ngân"),  # saved before set_name dropped lead-ins
    ({"display_name": ""}, None), ({"display_name": 7}, None), ({}, None), (None, None)])
def test_only_a_name_set_name_would_accept_is_known(profile, expected):
    assert known_display_name(profile) == expected


class Ports:
    def __init__(self, port=None, error=None):
        self.port, self.error, self.calls = port, error, []

    def __call__(self, owner_id, conversation_id):
        self.calls.append((owner_id, conversation_id))
        if self.error:
            raise self.error
        return self.port


def _bare(profiles):
    svc = ConversationService.__new__(ConversationService)  # _saved_name needs nothing but the factory
    svc.profiles = profiles
    return svc


def test_the_greeting_name_read_is_best_effort():
    ports = Ports(InMemoryProfilePort({"display_name": "Ngân"}))
    assert _bare(ports)._saved_name("own_1", "conv_1") == "Ngân" and ports.calls == [("own_1", "conv_1")]
    assert _bare(Ports(NullProfilePort()))._saved_name("own_1", "conv_1") is None
    assert _bare(Ports(error=RuntimeError("down")))._saved_name("own_1", "conv_1") is None
    assert _bare(None)._saved_name("own_1", "conv_1") is None


def start_plan(name):
    tool = next(item for item in TOOLS if item.name == "assessment.start")
    params = StartAssessmentParams.model_validate(
        {"experiences": [{"experience_id": "riasec", "algorithm_profile": "p", "label": "Bài khám phá"}]})
    snapshot = SimpleNamespace(parent=None, agent=SimpleNamespace(templates=AgentTemplates()),
                               profile_display_name=name)
    persistence = SimpleNamespace(resolve_experience=lambda parent, experience_id, profile: "release")
    handoff = Handoff("assessment.start", StartArguments(experience_id="riasec"), {"status": "started"})
    return tool.settle(Settle(handoff, params, snapshot, (), None, None, persistence))


def test_an_assessment_start_offers_the_saved_name_as_a_quick_reply():
    plan = start_plan("Ngân")
    text, chips = plan.blocks
    assert "Ngân" in text.content and plan.start.experience_id == "riasec"
    assert chips.type == "suggestions"
    assert [(item.label, item.message_text) for item in chips.items] == [(KNOWN_NAME_CHIP, "Ngân")]


def test_without_a_saved_name_the_start_asks_for_one():
    (ask,) = start_plan(None).blocks
    assert ask.content == AgentTemplates().ask_name
