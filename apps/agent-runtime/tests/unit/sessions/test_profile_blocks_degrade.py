"""profile_confirmation / profile_form / contact_invite / contact_form degrade to text v1."""
from pydantic import TypeAdapter

from agent_runtime.sessions.schemas.activity import CapabilitySnapshot, SupportedBlock, TypedBlock
from agent_runtime.sessions.services.blocks import project_blocks

_BLOCK = TypeAdapter(TypedBlock)
_TEXT_ONLY = CapabilitySnapshot(supported_blocks=(SupportedBlock(type="text", schema_versions=(1,)),))
_ALL = CapabilitySnapshot(supported_blocks=tuple(
    SupportedBlock(type=kind, schema_versions=(1,)) for kind in
    ("text", "profile_confirmation", "profile_form", "contact_invite", "contact_form")))

CONFIRMATION = {"type": "profile_confirmation", "schema_version": 1, "block_id": "blk_1", "proposal_id": "prp_1",
                "fields": [{"field_key": "entry_level", "label": "Trình độ", "value": "thpt_grade_11",
                            "display": "Đang học lớp 11", "input": {"kind": "enum", "options": []}},
                           {"field_key": "home_province", "label": "Tỉnh", "value": "dong_thap",
                            "display": "Đồng Tháp", "attributes": {"home_area": "Cao Lãnh"},
                            "input": {"kind": "province"}}],
                "actions": ["confirm", "edit", "skip"]}
FORM = {"type": "profile_form", "schema_version": 1, "block_id": "blk_2", "form_id": "frm_1",
        "reason": "để mình gợi ý trường hợp với bạn",
        "fields": [{"field_key": "budget_tier", "label": "Học phí dự kiến mỗi năm", "input": {"kind": "enum"},
                    "attributes": [{"key": "budget_is_hard_limit", "label": "Đây là mức tối đa", "kind": "boolean"}]}],
        "actions": ["submit", "skip"]}
INVITE = {"type": "contact_invite", "schema_version": 1, "block_id": "blk_3", "invitation_id": "inv_1",
          "benefit": "Tư vấn viên IHRD gửi bạn học phí", "actions": ["open_form", "dismiss"]}
CONTACT = {"type": "contact_form", "schema_version": 1, "block_id": "blk_4", "invitation_id": "inv_1",
           "prefill_phone": "0901234567",
           "policy": {"policy_version": "2026-12-01", "summary": "x", "scopes": ["contact", "profile"]},
           "age_groups": ["under_16", "16_17", "18_plus"]}


def project(raw, capability):
    return project_blocks([_BLOCK.validate_python(raw)], capability)[0]


def test_blocks_pass_through_when_supported():
    for raw in (CONFIRMATION, FORM, INVITE, CONTACT):
        assert project(raw, _ALL).type == raw["type"]


def test_all_degrade_to_text_with_same_block_id():
    for raw in (CONFIRMATION, FORM, INVITE, CONTACT):
        block = project(raw, _TEXT_ONLY)
        assert (block.type, block.block_id) == ("text", raw["block_id"])


def test_confirmation_fallback_text():
    assert project(CONFIRMATION, _TEXT_ONLY).content == "Mình ghi lại: Đang học lớp 11 · Đồng Tháp (Cao Lãnh). Đúng không?"


def test_contact_form_fallback_never_leaks_phone():
    assert "0901234567" not in project(CONTACT, _TEXT_ONLY).content



def test_unset_optional_keys_are_omitted_not_null():
    """typed-blocks.yaml / web-ui declare attributes, invitation_id and prefill_phone absent-able, not nullable."""
    typed_phone = {key: value for key, value in CONTACT.items() if key not in ("invitation_id", "prefill_phone")}
    for raw in (CONFIRMATION, FORM, typed_phone):
        dumped = _BLOCK.dump_python(_BLOCK.validate_python(raw), mode="json")
        assert not list(_nulls(dumped)), raw["type"]
        assert _BLOCK.validate_python(dumped) == _BLOCK.validate_python(raw)


def _nulls(node):
    if isinstance(node, dict):
        for value in node.values():
            if value is None:
                yield value
            yield from _nulls(value)
    elif isinstance(node, list):
        for item in node:
            yield from _nulls(item)


REVIEW = {"type": "profile_review", "schema_version": 1, "block_id": "blk_5", "step": "career_explore",
          "lead": "Mình ghi lại những điều bạn kể nè:",
          "items": [{"proposal_id": "prp_1", "field_key": "home_province", "label": "Tỉnh/thành quê quán",
                     "value": "hue", "display": "Huế", "input": {"kind": "province"}},
                    {"proposal_id": "prp_2", "field_key": "entry_level", "label": "Trình độ", "value": "g11",
                     "display": "Lớp 11", "input": {"kind": "enum", "options": []}}],
          "actions": ["confirm", "edit"]}


def test_review_validates_and_rejects_empty_items():
    import pytest
    from pydantic import ValidationError
    assert _BLOCK.validate_python(REVIEW).type == "profile_review"
    with pytest.raises(ValidationError):
        _BLOCK.validate_python({**REVIEW, "items": []})


def test_review_degrades_to_a_text_list():
    capability = CapabilitySnapshot(supported_blocks=(SupportedBlock(type="text", schema_versions=(1,)),))
    block = project(REVIEW, capability)
    assert (block.type, block.block_id) == ("text", "blk_5")
    assert block.content == "Mình ghi lại những điều bạn kể nè:\n- Tỉnh/thành quê quán: Huế\n- Trình độ: Lớp 11"


def test_review_event_action_and_stored_label():
    from agent_runtime.sessions.schemas.turn import PROFILE_EVENT_ACTIONS
    from agent_runtime.sessions.services.message_turns import PROFILE_EVENT_TEXTS
    assert "confirm_profile_review" in PROFILE_EVENT_ACTIONS
    assert PROFILE_EVENT_TEXTS["confirm_profile_review"] == "[Học sinh đã xác nhận bảng hồ sơ]"
