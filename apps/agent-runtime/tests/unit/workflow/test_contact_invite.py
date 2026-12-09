"""contact_invite: a proactive invitation or, on the student's own request, the contact form (FR-020..FR-022)."""
import pytest
from pydantic import ValidationError

from agent_runtime.sessions.schemas.activity import ProfileFormBlock
from agent_runtime.workflow.nodes.base import RunState
from agent_runtime.workflow.ports import InMemoryProfilePort
from agent_runtime.workflow.scope import Scope
from tests.unit.workflow.helpers import run_node, workflow

CONSENT = {"policy_version": "2026-12-01", "summary": "IHRD dùng thông tin để tư vấn.", "scopes": ["contact", "profile"]}


def invite(trigger="fee_answered", *, turn=3, profile=None, port=None, state=None, benefit="Nhận {{profile.display_name}} học phí"):
    node = {"id": "inv", "type": "contact_invite", "config": {"trigger": trigger, "benefit": benefit}}
    wf = workflow([node], [])
    scope = Scope(sys={"query": "", "interaction": None, "interaction_outcome": "none", "turn_index": turn,
                       "client_blocks": [], "activity_status": None},
                  conv={}, profile=profile if profile is not None else {"display_name": "Ngân", "consent": CONSENT},
                  result=None, variables=wf.variables)
    _, result, _, _ = run_node(node, wf, scope=scope, state=state, profile=port or InMemoryProfilePort())
    return result


def test_proactive_trigger_shows_an_invite_with_the_rendered_benefit():
    result = invite()
    assert result.handle == "shown"
    block = result.blocks[0]
    assert block.type == "contact_invite" and block.schema_version == 1
    assert block.benefit == "Nhận Ngân học phí" and block.actions == ("open_form", "dismiss")
    assert block.invitation_id == result.output["invitation_id"] == "inv_1_3"


def test_the_first_turn_is_denied_by_the_claim():
    result = invite(turn=1)
    assert result.handle == "denied" and not result.blocks and result.reason == {"skipped": "too_early"}


def test_a_refusal_after_dismissal_or_the_limit_is_denied():
    port = InMemoryProfilePort()
    assert invite(turn=2, port=port).handle == "shown"
    assert invite(turn=4, port=port).reason == {"skipped": "too_soon"}
    assert invite(turn=7, port=port).handle == "shown"
    assert invite(turn=20, port=port).reason == {"skipped": "limit_reached"}
    port2 = InMemoryProfilePort()
    port2.dismiss_invitation()
    assert invite(port=port2).reason == {"skipped": "dismissed"}


def test_a_student_request_shows_the_form_with_the_consent_policy_and_no_limits():
    port = InMemoryProfilePort()
    port.dismiss_invitation()
    result = invite("student_requested", turn=0, port=port)
    assert result.handle == "shown"
    block = result.blocks[0]
    assert block.type == "contact_form" and block.invitation_id and block.prefill_phone is None
    assert block.policy.policy_version == "2026-12-01" and block.policy.scopes == ("contact", "profile")
    assert block.age_groups == ("under_16", "16_17", "18_plus")


@pytest.mark.parametrize("consent", [None, {}, {"policy_version": "v1"}, "text"])
def test_a_student_request_without_usable_consent_is_denied_and_claims_nothing(consent):
    port = InMemoryProfilePort()
    result = invite("student_requested", profile={"consent": consent}, port=port)
    assert result.handle == "denied" and result.reason == {"skipped": "no_consent"} and not result.blocks
    assert port.claim_invitation(5, "fee_answered")["invitation_id"] == "inv_1_5"  # nothing was consumed


class DownPort(InMemoryProfilePort):
    def claim_invitation(self, turn_index, trigger):
        return {"allowed": False, "reason": "unavailable"}


def test_a_product_failure_is_denied():
    assert invite(port=DownPort()).handle == "denied"
    assert invite("student_requested", port=DownPort()).handle == "denied"


def test_a_turn_that_already_asked_about_the_profile_is_never_also_an_invitation():
    port = InMemoryProfilePort()
    form = ProfileFormBlock.model_validate({
        "block_id": "b0", "type": "profile_form", "schema_version": 1, "form_id": "frm_1", "reason": "r",
        "fields": [{"field_key": "entry_level", "label": "Trình độ", "input": {"kind": "text", "max_length": 10}}]})
    state = RunState(blocks_by_node=[("ask", (form,))])
    result = invite(port=port, state=state)
    assert result.handle == "denied" and result.reason == {"skipped": "profile_asked"}
    assert invite("student_requested", port=port, state=state).handle == "denied"
    assert port.claim_invitation(3, "fee_answered")["allowed"]  # no invitation was claimed


def test_config_requires_a_known_trigger_and_a_benefit():
    for config in ({"benefit": "x"}, {"trigger": "whenever", "benefit": "x"}, {"trigger": "fee_answered"},
                   {"trigger": "fee_answered", "benefit": ""}, {"trigger": "fee_answered", "benefit": "x", "z": 1}):
        with pytest.raises(ValidationError):
            run_node({"id": "i", "type": "contact_invite", "config": config})


def test_an_empty_benefit_after_rendering_is_no_block():
    result = invite(benefit="{{profile.missing_field}}")
    assert result.handle == "denied" and result.reason == {"skipped": "invalid_block"}
