"""contact_invite: invite the student to leave contact details at a chosen moment (FR-020..FR-022).

The limits (two a conversation, five turns apart, never on turn one, never after "Để sau", never once a phone is
on file) are Product's, enforced by ``claim_invitation``; this node only asks and obeys. A student's own request
(``student_requested``) always gets the form. A turn that already asks about the profile never also invites.
"""
from typing import Annotated, Literal

from pydantic import Field, ValidationError

from agent_runtime.sessions.schemas.activity import ContactInviteBlock
from agent_runtime.sessions.schemas.common import ContractModel
from agent_runtime.workflow.nodes.base import NodeContext, NodeResult, NodeSpec
from agent_runtime.workflow.nodes.contact_support import asked_profile_this_turn, consent_policy, contact_form
from agent_runtime.workflow.registry import register
from agent_runtime.workflow.templates import render

Trigger = Literal["assessment_completed", "school_suggested", "fee_answered", "repeated_interest",
                  "student_requested"]


class ContactInviteConfig(ContractModel):
    trigger: Trigger
    benefit: Annotated[str, Field(min_length=1, max_length=300)]  # template; what the student gets from leaving contact


def _denied(why: str) -> NodeResult:
    return NodeResult("denied", {"invitation_id": None}, reason={"skipped": why})


def run(ctx: NodeContext, config: ContactInviteConfig) -> NodeResult:
    if asked_profile_this_turn(ctx):
        return _denied("profile_asked")
    requested = config.trigger == "student_requested"
    policy = consent_policy(ctx) if requested else None
    if requested and policy is None:
        return _denied("no_consent")
    claim = ctx.ports.profile.claim_invitation(ctx.scope.get("sys.turn_index") or 0, config.trigger)
    invitation_id = claim.get("invitation_id")
    if claim.get("allowed") is not True or not isinstance(invitation_id, str):
        reason = claim.get("reason")
        return _denied(reason if isinstance(reason, str) else "denied")
    try:
        if requested:
            block = contact_form(ctx, policy, invitation_id=invitation_id)
        else:
            benefit = render(config.benefit, ctx.scope.get).strip()
            block = ContactInviteBlock(block_id=ctx.new_id(), type="contact_invite", schema_version=1,
                                       invitation_id=invitation_id, benefit=benefit)
    except ValidationError:  # an unusable id or an empty/overlong benefit: no invitation rather than a bad block
        return _denied("invalid_block")
    return NodeResult("shown", {"invitation_id": invitation_id}, blocks=(block,), reason={"asked": [config.trigger]})


register(NodeSpec("contact_invite", ContactInviteConfig, lambda config: ("shown", "denied"),
                  {"type": "object", "properties": {"invitation_id": {"type": ["string", "null"]}}}, run))
