"""Shared by the two nodes that can open the contact form: the consent policy and the form block."""
from pydantic import ValidationError

from agent_runtime.sessions.schemas.activity import ContactFormBlock, ContactPolicy
from agent_runtime.workflow.nodes.base import NodeContext

# A turn that already asks for profile details asks for nothing else (FR-021: one request per turn).
PROFILE_BLOCKS = frozenset({"profile_form", "profile_confirmation", "profile_review"})


def asked_profile_this_turn(ctx: NodeContext) -> bool:
    return any(block.type in PROFILE_BLOCKS for _, group in ctx.state.blocks_by_node for block in group)


def consent_policy(ctx: NodeContext) -> ContactPolicy | None:
    """The consent text Product put in the profile snapshot; absent or malformed means no form (never a guessed one)."""
    consent = ctx.scope.get("profile.consent")
    if not isinstance(consent, dict):
        return None
    try:
        return ContactPolicy.model_validate({key: consent.get(key) for key in ("policy_version", "summary", "scopes")})
    except ValidationError:
        return None


def contact_form(ctx: NodeContext, policy: ContactPolicy, *, invitation_id: str | None = None,
                 prefill_phone: str | None = None) -> ContactFormBlock:
    return ContactFormBlock(block_id=ctx.new_id(), type="contact_form", schema_version=1, invitation_id=invitation_id,
                            prefill_phone=prefill_phone, policy=policy)
