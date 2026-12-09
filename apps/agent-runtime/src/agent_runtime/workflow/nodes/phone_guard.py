"""phone_guard: a phone number typed in chat is never kept; it only prefills the contact form (FR-023, FR-027).

The runtime redacts every number to ``[SĐT]`` before the turn runs (the stored message, ``sys.query``, the model's
history and the trace), so no node can read one. The numbers found before redaction ride on ``ports.phones``, which
only this node reads. It calls no write API: the student checks the form and submits it themselves.
"""
from agent_runtime.sessions.schemas.common import ContractModel
from agent_runtime.workflow.nodes.base import NodeContext, NodeResult, NodeSpec
from agent_runtime.workflow.nodes.contact_support import consent_policy, contact_form
from agent_runtime.workflow.registry import register


class PhoneGuardConfig(ContractModel):
    pass


def run(ctx: NodeContext, config: PhoneGuardConfig) -> NodeResult:
    if not ctx.ports.phones:
        return NodeResult("none", {"found": False})
    policy = consent_policy(ctx)
    if policy is None:  # no consent text, no form: the number is still not kept
        return NodeResult("none", {"found": False}, reason={"skipped": "no_consent"})
    block = contact_form(ctx, policy, prefill_phone=ctx.ports.phones[0])
    return NodeResult("phone_found", {"found": True}, blocks=(block,))


register(NodeSpec("phone_guard", PhoneGuardConfig, lambda config: ("phone_found", "none"),
                  {"type": "object", "properties": {"found": {"type": "boolean"}}}, run))
