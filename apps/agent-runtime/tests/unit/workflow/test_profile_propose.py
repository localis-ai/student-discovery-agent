"""profile_propose with Product proposals: template fields, catalog hints, a profile_confirmation block."""
import json
from pathlib import Path

import pytest
from pydantic import ValidationError

from agent_runtime.agent.model import FakeModel, ModelReply
from agent_runtime.workflow.effects import AssignConv, ProfileProposal
from agent_runtime.workflow.nodes.profile_propose import HINTS
from agent_runtime.workflow.ports import InMemoryProfilePort, NullProfilePort
from tests.unit.workflow.helpers import run_node, scope_for, workflow

PENDING = {"name": "profile_pending_fields", "type": "string_list", "default": []}
TEMPLATE = {"id": "p", "type": "profile_propose",
            "config": {"fields": "{{conv.profile_pending_fields}}", "target_step": "university_match"}}
CATALOG = Path(__file__).resolve().parents[5] / "contracts/catalogs/profile-fields.v1.json"


class Recording(InMemoryProfilePort):
    def __init__(self, answer=None):
        super().__init__()
        self.calls = []
        self.answer = answer

    def propose(self, fields, target_step, response_id):
        self.calls.append((dict(fields), target_step, response_id))
        if self.answer is not None:
            return self.answer
        return {"proposal_id": "prp_9", "fields": [
            {"field_key": "entry_level", "label": "Trình độ hiện tại", "value": "thpt_grade_11",
             "display": "Đang học lớp 11", "input": {"kind": "enum"}},
            {"field_key": "home_province", "label": "Tỉnh/thành quê quán", "value": "dong_thap",
             "display": "Đồng Tháp", "attributes": {"home_area": "Cái Bè"}, "input": {"kind": "province"}}]}


def propose(node=TEMPLATE, *, said='{"entry_level": "thpt_grade_11", "home_province": "Tiền Giang"}',
            pending=("entry_level", "home_province"), port=None, query="em lớp 11a ở Tiền Giang"):
    wf = workflow([node], [], variables=[PENDING])
    scope = scope_for(wf, query=query, conv={"profile_pending_fields": list(pending)})
    model = FakeModel(ModelReply(text=said))
    _, result, scope, _ = run_node(node, wf, model=model, scope=scope, profile=port or Recording())
    return result, scope, model


def test_template_fields_are_extracted_proposed_and_shown_as_a_confirmation():
    port = Recording()
    result, scope, _ = propose(port=port)
    assert port.calls == [({"entry_level": "thpt_grade_11", "home_province": "Tiền Giang"}, "university_match", "")]
    assert result.handle == "proposed"
    assert result.output == {"proposal_id": "prp_9", "fields": ["entry_level", "home_province"]}
    block = result.blocks[0]
    assert block.type == "profile_confirmation" and block.schema_version == 1 and block.proposal_id == "prp_9"
    assert [(f.field_key, f.value, f.display) for f in block.fields] == [
        ("entry_level", "thpt_grade_11", "Đang học lớp 11"), ("home_province", "dong_thap", "Đồng Tháp")]
    assert block.fields[1].attributes == {"home_area": "Cái Bè"}
    # the normalized values, not the model's raw ones, and the pending list cleared for what was proposed
    assert result.effects == (
        ProfileProposal((("entry_level", "thpt_grade_11"), ("home_province", "dong_thap")), "university_match"),
        AssignConv("profile_pending_fields", []))
    assert scope.get("conv.profile_pending_fields") == []


def test_only_proposed_keys_leave_the_pending_list():
    answer = {"proposal_id": "prp_1", "fields": [{"field_key": "entry_level", "label": "Trình độ hiện tại",
                                                  "value": "thpt_grade_11", "display": "Lớp 11",
                                                  "input": {"kind": "enum"}}]}
    result, scope, _ = propose(said='{"entry_level": "thpt_grade_11"}', port=Recording(answer))
    assert result.output["fields"] == ["entry_level"]
    assert scope.get("conv.profile_pending_fields") == ["home_province"]


def test_nothing_pending_makes_no_model_call():
    result, _, model = propose(pending=())
    assert result.handle == "none" and result.reason == {"skipped": "no_fields"} and model.calls == []


def test_product_rejecting_the_values_is_none_without_a_block():
    for port in (Recording({}), NullProfilePort(), Recording({"proposal_id": "prp_1", "fields": []})):
        result, scope, _ = propose(port=port)
        assert result.handle == "none" and result.blocks == () and result.effects == ()
        assert scope.get("conv.profile_pending_fields") == ["entry_level", "home_province"]


def test_values_for_fields_not_asked_are_dropped_before_product_sees_them():
    port = Recording()
    propose(said='{"entry_level": "thpt_grade_11", "budget_tier": "under_15m", "home_province": ""}',
            port=port)
    assert port.calls[0][0] == {"entry_level": "thpt_grade_11"}


def test_the_prompt_carries_catalog_hints_and_forbids_guessing():
    _, _, model = propose()
    system = model.calls[0][0][0].text
    assert "thpt_grade_11" in system and "'11a'" in system  # class names map to the grade
    assert "tên cũ" in system  # old province names are fine, Product normalizes
    assert "không bịa" in system.lower()


def test_unknown_keys_in_the_pending_list_are_ignored_and_capped_at_two():
    port = Recording()
    propose(pending=("nope", "entry_level", "home_province", "budget_tier"), port=port,
            said='{"entry_level": "thpt_grade_11", "home_province": "x", "budget_tier": "under_15m"}')
    assert set(port.calls[0][0]) == {"entry_level", "home_province"}


def test_a_fields_template_must_be_a_single_placeholder():
    node = {**TEMPLATE, "config": {"fields": "hỏi {{conv.profile_pending_fields}}"}}
    with pytest.raises(ValidationError):
        propose(node)


def test_enum_codes_in_the_hints_exist_in_the_catalog():
    fields = {item["key"]: item for item in json.loads(CATALOG.read_text(encoding="utf-8"))["fields"]}
    assert set(HINTS) <= set(fields)
    for key in ("entry_level", "budget_tier", "study_destination", "study_mode", "language_certificates"):
        for code in fields[key]["enum_labels_vi"]:
            assert code in HINTS[key], (key, code)


VOLUNTEER = {"id": "p", "type": "profile_propose",
             "config": {"fields": "{{conv.profile_pending_fields}}", "target_step": None,
                        "volunteered": ["display_name", "entry_level", "home_province"]}}


def volunteer(*, profile=None, said='{"display_name": "Minh", "home_province": "Cần Thơ"}',
              query="mình tên Minh, học lớp 11 ở Cần Thơ", port=None):
    wf = workflow([VOLUNTEER], [], variables=[PENDING])
    scope = scope_for(wf, query=query, conv={"profile_pending_fields": []}, profile=profile)
    model = FakeModel(ModelReply(text=said))
    port = port or Recording()
    _, result, _, _ = run_node(VOLUNTEER, wf, model=model, scope=scope, profile=port)
    return result, model, port


def test_unasked_volunteered_fields_are_extracted_when_nothing_is_pending():
    result, model, port = volunteer()
    assert result.handle == "proposed"
    asked = model.calls[0][0][0].text
    assert "display_name" in asked and "entry_level" in asked and "home_province" in asked
    assert port.calls[0][0] == {"display_name": "Minh", "home_province": "Cần Thơ"}


def test_volunteered_fields_already_in_the_profile_are_not_asked_for():
    result, model, _ = volunteer(profile={"display_name": "Minh", "entry_level": "thpt_grade_11"},
                                 said='{"home_province": "Cần Thơ"}')
    asked = model.calls[0][0][0].text
    assert "- home_province (" in asked and "- display_name (" not in asked and "- entry_level (" not in asked


def test_a_complete_profile_makes_no_model_call():
    result, model, _ = volunteer(profile={"display_name": "Minh", "entry_level": "thpt_grade_11",
                                          "home_province": "can_tho"})
    assert result.handle == "none" and model.calls == []


def test_at_most_two_volunteered_values_go_into_one_proposal():
    _, _, port = volunteer(said='{"display_name": "Minh", "entry_level": "thpt_grade_11", "home_province": "Cần Thơ"}')
    assert list(port.calls[0][0]) == ["display_name", "entry_level"]


PREFERENCES = ("display_name", "entry_level", "home_province", "school_name", "favorite_subjects", "strong_subjects",
               "gpa_latest", "language_certificates", "budget_tier", "study_destination", "study_mode")


def test_volunteered_is_bounded():
    from agent_runtime.workflow.nodes.profile_propose import MAX_VOLUNTEERED, ProfileProposeConfig
    ProfileProposeConfig(fields=("display_name",), volunteered=PREFERENCES)
    with pytest.raises(ValidationError):
        ProfileProposeConfig(fields=("display_name",), volunteered=tuple(f"k{i}" for i in range(MAX_VOLUNTEERED + 1)))


def test_a_stated_study_wish_is_proposed_not_dropped():
    node = {**VOLUNTEER, "config": {**VOLUNTEER["config"], "volunteered": list(PREFERENCES)}}
    wf = workflow([node], [], variables=[PENDING])
    scope = scope_for(wf, query="Em muốn đi du học Hàn Quốc, hoặc học online ở Việt Nam cũng được",
                      conv={"profile_pending_fields": []}, profile=None)
    model = FakeModel(ModelReply(text='{"study_destination": "abroad", "study_mode": "distance_online"}'))
    port = Recording()
    _, result, _, _ = run_node(node, wf, model=model, scope=scope, profile=port)
    asked = model.calls[0][0][0].text
    assert "study_destination" in asked and "abroad" in asked and "study_mode" in asked
    assert result.handle == "proposed"
    assert port.calls[0][0] == {"study_destination": "abroad", "study_mode": "distance_online"}


def test_seed_propose_nodes_volunteer_study_preferences():
    seed = json.loads((CATALOG.parents[2] / "infra/local-releases/agent.json").read_text(encoding="utf-8"))
    nodes = [n for f in seed["workflow"]["flows"] for n in f["nodes"] if n["type"] == "profile_propose"]
    for n in nodes:
        assert {"study_destination", "study_mode", "budget_tier", "gpa_latest"} <= set(n["config"]["volunteered"]), n["id"]


def test_a_question_about_a_school_is_not_the_students_school():
    _, _, model = propose(pending=("school_name",), said="{}", query="học phí HUTECH ngành CNTT bao nhiêu?")
    system = model.calls[0][0][0].text
    assert "không phải trường học sinh hỏi tới" in system
    assert "Câu hỏi về trường, ngành, học phí không phải thông tin của học sinh" in system


def test_seed_propose_nodes_carry_the_school_name_instruction():
    seed = json.loads((CATALOG.parents[2] / "infra/local-releases/agent.json").read_text(encoding="utf-8"))
    nodes = [n for f in seed["workflow"]["flows"] for n in f["nodes"] if n["type"] == "profile_propose"]
    assert nodes and all("school_name" in n["config"]["instructions"] for n in nodes)


def test_silent_proposals_show_no_block():
    node = {**VOLUNTEER, "config": {**VOLUNTEER["config"], "silent": True}}
    wf = workflow([node], [], variables=[PENDING])
    scope = scope_for(wf, query="mình tên Minh", conv={"profile_pending_fields": []})
    _, result, _, _ = run_node(node, wf, model=FakeModel(ModelReply(text='{"display_name": "Minh"}')), scope=scope, profile=Recording())
    assert result.handle == "proposed" and result.blocks == ()


def test_volunteered_fields_are_read_even_while_a_field_is_pending():
    node = {**VOLUNTEER, "config": {**VOLUNTEER["config"], "volunteered": ["gpa_latest", "language_certificates"]}}
    wf = workflow([node], [], variables=[PENDING])
    scope = scope_for(wf, query="GPA em 8.9, IELTS 7.0", conv={"profile_pending_fields": ["home_province"]})
    model = FakeModel(ModelReply(text='{"gpa_latest": 8.9}'))
    run_node(node, wf, model=model, scope=scope, profile=Recording())
    asked = model.calls[0][0][0].text
    assert "home_province" in asked and "gpa_latest" in asked and "language_certificates" in asked


def test_more_than_two_values_become_several_proposals():
    port = Recording()
    node = {**VOLUNTEER, "config": {**VOLUNTEER["config"], "silent": True, "volunteered": list(PREFERENCES)}}
    wf = workflow([node], [], variables=[PENDING])
    scope = scope_for(wf, query="...", conv={"profile_pending_fields": []})
    said = '{"display_name": "Hà", "entry_level": "thpt_grade_12", "school_name": "Chu Văn An", "home_province": "Hà Nội", "strong_subjects": ["Toán"]}'
    _, result, _, _ = run_node(node, wf, model=FakeModel(ModelReply(text=said)), scope=scope, profile=port)
    assert [list(c[0]) for c in port.calls] == [["display_name", "entry_level"], ["school_name", "home_province"], ["strong_subjects"]]
    assert result.handle == "proposed"


def test_context_is_given_to_the_extractor():
    node = {**VOLUNTEER, "config": {**VOLUNTEER["config"], "context": "{{sys.last_reply}}"}}
    wf = workflow([node], [], variables=[PENDING])
    scope = scope_for(wf, query="Huế", conv={"profile_pending_fields": []}, sys={"last_reply": "Bạn ở tỉnh nào nè?"})
    model = FakeModel(ModelReply(text='{"home_province": "Huế"}'))
    run_node(node, wf, model=model, scope=scope, profile=Recording())
    user = model.calls[0][0][1].text
    assert "Bạn ở tỉnh nào nè?" in user and "Huế" in user


def test_extraction_rules_guard_names_levels_and_parents():
    _, _, model = propose(pending=("display_name", "entry_level"), said="{}", query="x")
    system = model.calls[0][0][0].text
    assert "tên người" in system and "admin" in system.lower()
    assert "điểm của một lớp không phải lớp đang học" in system
    assert "cháu" in system and "con" in system
