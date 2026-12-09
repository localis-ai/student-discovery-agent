"""profile_review: before a step that needs the profile, show every pending proposal once as one profile_review block."""
from collections.abc import Mapping
from typing import Annotated, Any

from pydantic import Field, ValidationError

from agent_runtime.sessions.schemas.activity import ProfileReviewBlock
from agent_runtime.sessions.schemas.common import ContractModel
from agent_runtime.sessions.schemas.release import ProfileStep
from agent_runtime.workflow.effects import AssignConv
from agent_runtime.workflow.nodes.base import NodeContext, NodeResult, NodeSpec
from agent_runtime.workflow.registry import register
from agent_runtime.workflow.templates import render
from agent_runtime.workflow.variables import value_fits

REVIEWED_VARIABLE = "profile_reviewed_steps"
_CONTACT_BLOCKS = frozenset({"contact_invite", "contact_form"})
_WHY = {"university_match": "trước khi mình gợi ý trường", "handoff": "trước khi mình gửi thông tin cho tư vấn viên",
        "career_explore": "trước khi mình gợi ý ngành", "report": "trước khi mình làm bản tổng kết"}


class ProfileReviewConfig(ContractModel):
    step: ProfileStep
    lead: Annotated[str, Field(max_length=300)] = ""  # template; empty uses the default for the step


def _lead(ctx: NodeContext, config: ProfileReviewConfig) -> str:
    custom = render(config.lead, ctx.scope.get).strip()
    if custom:
        return custom
    name = ctx.scope.get("profile.display_name")
    who = name.strip() if isinstance(name, str) and name.strip() else "Bạn"
    return f"{who} ơi, {_WHY[config.step]}, bạn xem mình nhớ đúng chưa nha 👇"


def _items(pending: Any) -> list[dict[str, Any]]:
    items = []
    for proposal in pending if isinstance(pending, list | tuple) else ():
        if not isinstance(proposal, Mapping):
            continue
        for field in proposal.get("fields") or ():
            if isinstance(field, Mapping):
                items.append({**field, "proposal_id": proposal.get("proposal_id")})
    return items[:20]


def run(ctx: NodeContext, config: ProfileReviewConfig) -> NodeResult:
    none = NodeResult("none", {"proposal_ids": [], "count": 0})
    reviewed = ctx.scope.get(f"conv.{REVIEWED_VARIABLE}")
    reviewed = list(reviewed) if isinstance(reviewed, list | tuple) else []
    if config.step in reviewed:
        return none
    if any(block.type in _CONTACT_BLOCKS for _, group in ctx.state.blocks_by_node for block in group):
        return none
    items = _items(ctx.scope.get("profile.pending_proposals"))
    if not items:
        return none
    try:
        block = ProfileReviewBlock.model_validate({"block_id": ctx.new_id(), "type": "profile_review",
                                                    "schema_version": 1, "step": config.step,
                                                    "lead": _lead(ctx, config), "items": items})
    except ValidationError:
        return none
    effects: tuple[AssignConv, ...] = ()
    variable = ctx.scope.variable(REVIEWED_VARIABLE)
    updated = [*reviewed, config.step]
    if variable is not None and value_fits(variable.type, updated, variable.values, variable.limits):
        ctx.scope.assign(REVIEWED_VARIABLE, updated)
        effects = (AssignConv(REVIEWED_VARIABLE, updated),)
    ids = list(dict.fromkeys(item.proposal_id for item in block.items))
    return NodeResult("shown", {"proposal_ids": ids, "count": len(block.items)}, effects=effects, blocks=(block,))


register(NodeSpec("profile_review", ProfileReviewConfig, lambda config: ("shown", "none"),
                  {"type": "object", "properties": {"proposal_ids": {"type": "array", "items": {"type": "string"}},
                                                    "count": {"type": "integer"}}}, run))
