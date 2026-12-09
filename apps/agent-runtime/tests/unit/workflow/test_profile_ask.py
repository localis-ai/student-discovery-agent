"""profile_ask: which missing profile fields a turn asks for, and how (FR-010..FR-015)."""
import pytest
from pydantic import ValidationError

from agent_runtime.sessions.schemas.activity import ContactInviteBlock
from agent_runtime.workflow.effects import AssignConv
from agent_runtime.workflow.nodes.base import RunState
from agent_runtime.workflow.nodes.profile_ask import DEFAULT_ENRICHMENT_ORDER
from agent_runtime.workflow.ports import InMemoryProfilePort
from tests.unit.workflow.helpers import agent, run_node, scope_for, workflow

PENDING = {"name": "profile_pending_fields", "type": "string_list", "default": []}
SETTINGS = {
    "requirements": {"university_match": [
        {"field_key": "budget_tier", "need": "required", "ask_order": 2},
        {"field_key": "home_province", "need": "required", "ask_order": 1},
        {"field_key": "study_mode", "need": "preferred", "ask_order": 3}]},
    "enrichment_order": ["display_name", "entry_level", "home_province", "school_name", "budget_tier"]}


def ask(config=None, *, profile=None, conv=None, settings=SETTINGS, variables=(PENDING,), state=None, port=None):
    node = {"id": "ask", "type": "profile_ask", "config": config or {}}
    wf = workflow([node], [], variables=list(variables))
    scope = scope_for(wf, profile=profile, conv=conv)
    _, result, scope, _ = run_node(node, wf, scope=scope, state=state, profile=port or InMemoryProfilePort(),
                                   snapshot=agent(profile=settings) if settings is not None else agent())
    return result, scope


def asked(result):
    return [*result.output["form_fields"], *result.output["fields"]]


def test_enrichment_order_decides_without_a_step():
    result, scope = ask()
    assert result.handle == "asked"
    # display_name is text (asked in words), entry_level is a form field
    assert {k: v for k, v in result.output.items() if k != "hint"} == {
        "fields": ["display_name"], "labels": ["Tên gọi"], "form_fields": ["entry_level"]}
    assert "Tên gọi" in result.output["hint"]
    form = result.blocks[0]
    assert form.type == "profile_form" and [f.field_key for f in form.fields] == ["entry_level"]
    assert form.reason == "để mình tư vấn sát với bạn hơn" and form.schema_version == 1
    assert scope.get("conv.profile_pending_fields") == ["display_name"]
    assert result.effects == (AssignConv("profile_pending_fields", ["display_name"]),)


def test_required_fields_of_the_step_come_first_in_ask_order():
    result, _ = ask({"step": "university_match"}, profile={"display_name": "Ngân"})
    assert result.reason["asked"] == ["home_province", "budget_tier"]
    assert result.output["fields"] == ["home_province"] and result.output["form_fields"] == ["budget_tier"]


def test_preferred_fields_of_a_step_are_not_promoted():
    result, _ = ask({"step": "university_match", "max_fields": 2},
                    profile={"home_province": "dong_thap", "budget_tier": "under_15m"})
    assert asked(result) == ["entry_level", "display_name"]  # back to enrichment order, study_mode not promoted


def test_at_most_max_fields_and_never_more_than_two():
    result, _ = ask({"max_fields": 1})
    assert asked(result) == ["display_name"]
    with pytest.raises(ValidationError):
        ask({"max_fields": 3})


def test_present_skipped_pending_excluded_and_read_only_fields_are_never_asked():
    settings = {"enrichment_order": ["house", "display_name", "entry_level", "home_province", "school_name",
                                     "budget_tier", "study_mode"]}
    result, _ = ask({"exclude": ["budget_tier"]}, settings=settings, profile={
        "display_name": "Ngân", "entry_level": "", "skipped": ["entry_level"],
        "pending_proposal_fields": ["home_province"], "school_name": None})
    assert result.reason["asked"] == ["school_name", "study_mode"]


def test_nothing_missing_is_none():
    profile = {key: "x" for key in SETTINGS["enrichment_order"]}
    result, scope = ask(profile=profile)
    assert result.handle == "none" and result.blocks == () and result.effects == ()
    assert scope.get("conv.profile_pending_fields") == []


def test_default_order_when_the_snapshot_configures_none():
    result, _ = ask(settings=None, profile={"display_name": "Ngân"})
    assert result.reason["asked"] == list(DEFAULT_ENRICHMENT_ORDER[1:3])


def test_a_turn_that_already_invites_contact_asks_nothing():
    invite = ContactInviteBlock(block_id="b1", type="contact_invite", schema_version=1, invitation_id="inv_1",
                                benefit="Tư vấn viên gửi học phí chi tiết")
    result, _ = ask(state=RunState(blocks_by_node=[("invite", (invite,))]))
    assert result.handle == "none" and result.reason == {"skipped": "contact_asked"}


def test_skip_if_true_asks_nothing():
    result, _ = ask({"skip_if": {"==": [{"var": "sys.query"}, "xin chào"]}})
    assert result.handle == "none" and result.reason == {"skipped": "skip_if"}
    result, _ = ask({"skip_if": {"==": [{"var": "sys.query"}, "khác"]}})
    assert result.handle == "asked"


def test_reason_is_a_template():
    result, _ = ask({"reason": "để gợi ý trường hợp túi tiền của {{profile.display_name}}", "max_fields": 1},
                    settings={"enrichment_order": ["budget_tier"]}, profile={"display_name": "Ngân"})
    assert result.blocks[0].reason == "để gợi ý trường hợp túi tiền của Ngân"


def test_text_fields_without_a_declared_variable_are_still_output_but_not_saved():
    result, scope = ask({"max_fields": 1}, variables=())
    assert result.handle == "asked" and result.output["fields"] == ["display_name"]
    assert result.effects == () and result.reason["pending_saved"] is False


class NoForms(InMemoryProfilePort):
    def request_form(self, field_keys, target_step):
        return {}


def test_a_refused_form_drops_the_form_fields_but_keeps_text_ones():
    result, _ = ask(port=NoForms())
    assert result.handle == "asked" and result.blocks == () and asked(result) == ["display_name"]
    only_form, _ = ask(port=NoForms(), settings={"enrichment_order": ["budget_tier"]})
    assert only_form.handle == "none" and only_form.reason == {"skipped": "form_unavailable"}


def test_unknown_config_values_are_rejected():
    for config in ({"step": "nope"}, {"exclude": ["not_a_field"]}, {"skip_if": {"bogus": []}}):
        with pytest.raises(ValidationError):
            ask(config)


class _RecordingPort(InMemoryProfilePort):
    def __init__(self):
        super().__init__()
        self.form_calls = []

    def request_form(self, field_keys, target_step):
        self.form_calls.append(list(field_keys))
        return super().request_form(field_keys, target_step)


def test_chat_mode_asks_a_form_field_in_words_without_a_form():
    port = _RecordingPort()
    result, _ = ask({"mode": "chat", "max_fields": 1}, settings={"enrichment_order": ["entry_level"]}, port=port)
    assert result.handle == "asked" and result.blocks == () and port.form_calls == []
    assert result.output["fields"] == ["entry_level"] and result.output["form_fields"] == []
    assert "Trình độ hiện tại" in result.output["hint"] and "MỘT câu" in result.output["hint"]


def test_chat_mode_skips_form_only_fields():
    result, _ = ask({"mode": "chat", "max_fields": 1}, settings={"enrichment_order": ["subject_scores"]})
    assert result.handle == "none"


def test_no_question_gives_an_empty_hint():
    profile = {key: "x" for key in SETTINGS["enrichment_order"]}
    result, _ = ask({"mode": "chat"}, profile=profile)
    assert result.output["hint"] == ""
    result, _ = ask(profile=profile)
    assert result.output["hint"] == ""
