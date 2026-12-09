"""profile_ask: pick the next (at most two) missing Student Profile fields and ask for them (FR-010..FR-015).

The rules are code, the wording is the chatflow's: required fields of ``step`` (by ``ask_order``) come first, then
the agent's ``profile.enrichment_order``; a field that has a value, that the student skipped in this conversation, or
that already waits in a proposal is never asked; personality fields are read-only and never asked. Form-kind fields
become a ``profile_form`` block (Product builds the inputs); text-kind fields are asked in words by a later llm/answer
node, which reads this node's ``fields``/``labels``, and are remembered in ``conv.profile_pending_fields`` so the
next turn's ``profile_propose`` knows what to extract.
"""
from collections.abc import Mapping, Sequence
from typing import Annotated, Any, Literal

from pydantic import Field, ValidationError, field_validator

from agent_runtime.sessions.schemas.activity import ProfileFormBlock
from agent_runtime.sessions.schemas.common import ContractModel
from agent_runtime.sessions.schemas.release import (
    PROFILE_ASK_KINDS,
    PROFILE_FIELD_LABELS,
    PROFILE_READ_ONLY_KEYS,
    ProfileFieldKey,
    ProfileStep,
)
from agent_runtime.workflow.effects import AssignConv
from agent_runtime.workflow.expressions import ExpressionError, evaluate, parse
from agent_runtime.workflow.nodes.base import NodeContext, NodeResult, NodeSpec
from agent_runtime.workflow.registry import register
from agent_runtime.workflow.templates import render
from agent_runtime.workflow.variables import value_fits

PENDING_VARIABLE = "profile_pending_fields"
# FR-010's default order, used when the agent snapshot configures none.
DEFAULT_ENRICHMENT_ORDER: tuple[str, ...] = (
    "display_name", "entry_level", "home_province", "school_name", "favorite_subjects", "strong_subjects",
    "interested_career_groups", "study_destination", "budget_tier", "gpa_latest", "language_certificates")
# A turn that already asks for contact details asks nothing else (one request per turn).
_CONTACT_BLOCKS = frozenset({"contact_invite", "contact_form"})
DEFAULT_REASON = "để mình tư vấn sát với bạn hơn"
# Fields only a form can capture (too structured to ask in one sentence); chat mode never asks them.
FORM_ONLY_KEYS = frozenset({"subject_scores"})
_HINT = ("Nếu hợp ngữ cảnh, cuối câu trả lời hỏi thêm MỘT câu tự nhiên để biết: {labels}. Gắn với lý do đang nói, không liệt kê, "
         "không hỏi lại điều bạn đã kể; bạn đang lo lắng hay hỏi chuyện khác thì đừng hỏi.")


class ProfileAskConfig(ContractModel):
    step: ProfileStep | None = None
    mode: Literal["form", "chat"] = "form"  # chat: every field is asked in words (see ``hint``), never as a form
    max_fields: Annotated[int, Field(strict=True, ge=1, le=2)] = 2
    exclude: Annotated[tuple[ProfileFieldKey, ...], Field(max_length=30)] = ()
    reason: Annotated[str, Field(min_length=1, max_length=300)] = DEFAULT_REASON  # template; the form's "why"
    # JSONLogic like if_else's condition; true means "not this turn" (e.g. a turn the chatflow flagged sensitive).
    skip_if: dict[str, Any] | None = Field(default=None, json_schema_extra={"x-widget": "condition_builder"})

    @field_validator("skip_if")
    @classmethod
    def safe(cls, value: dict[str, Any] | None) -> dict[str, Any] | None:
        if value is not None:
            try:
                parse(value)
            except ExpressionError as error:
                raise ValueError(f"{error.code}: {error}") from None
        return value


def _present(value: Any) -> bool:
    return value is not None and value != "" and value != [] and value != {}


def _keys(value: Any) -> set[str]:
    return {item for item in value if isinstance(item, str)} if isinstance(value, list | tuple) else set()


def candidates(ctx: NodeContext, config: ProfileAskConfig) -> list[str]:
    """Every askable missing field in asking order (the caller keeps the first ``max_fields``)."""
    settings = ctx.ports.agent.profile
    required = sorted((item for item in (settings.requirements.get(config.step, ()) if settings and config.step
                                         else ()) if item.need == "required"), key=lambda item: item.ask_order)
    order = [item.field_key for item in required] + list(
        settings.enrichment_order if settings and settings.enrichment_order else DEFAULT_ENRICHMENT_ORDER)
    blocked = (_keys(ctx.scope.get("profile.skipped")) | _keys(ctx.scope.get("profile.pending_proposal_fields"))
               | set(config.exclude) | PROFILE_READ_ONLY_KEYS)
    if config.mode == "chat":
        blocked |= FORM_ONLY_KEYS
    return [key for key in dict.fromkeys(order)
            if key not in blocked and key in PROFILE_ASK_KINDS and not _present(ctx.scope.get(f"profile.{key}"))]


def _form(ctx: NodeContext, keys: Sequence[str], config: ProfileAskConfig) -> ProfileFormBlock | None:
    """Product builds the form's inputs; a refused or malformed answer is no form (the turn goes on)."""
    data: Mapping[str, Any] = ctx.ports.profile.request_form(list(keys), config.step) or {}
    reason = render(config.reason, ctx.scope.get).strip() or DEFAULT_REASON
    try:
        return ProfileFormBlock.model_validate({"block_id": ctx.new_id(), "type": "profile_form", "schema_version": 1,
                                                "form_id": data.get("form_id"), "reason": reason,
                                                "fields": data.get("fields")})
    except ValidationError:
        return None


def _none(why: str) -> NodeResult:
    return NodeResult("none", {"fields": [], "labels": [], "form_fields": [], "hint": ""}, reason={"skipped": why})


def run(ctx: NodeContext, config: ProfileAskConfig) -> NodeResult:
    if config.skip_if is not None and evaluate(parse(config.skip_if), ctx.scope.get).matched:
        return _none("skip_if")
    if any(block.type in _CONTACT_BLOCKS for _, group in ctx.state.blocks_by_node for block in group):
        return _none("contact_asked")
    chosen = candidates(ctx, config)[:config.max_fields]
    if not chosen:
        return _none("nothing_missing")
    chat = config.mode == "chat"
    form_keys = [] if chat else [key for key in chosen if PROFILE_ASK_KINDS[key] == "form"]
    text_keys = list(chosen) if chat else [key for key in chosen if PROFILE_ASK_KINDS[key] == "text"]
    form = _form(ctx, form_keys, config) if form_keys else None
    if form is None:
        form_keys = []
    if not form_keys and not text_keys:
        return _none("form_unavailable")
    effects = []
    variable = ctx.scope.variable(PENDING_VARIABLE)
    pending_saved = variable is not None and value_fits(variable.type, text_keys, variable.values, variable.limits)
    if pending_saved:
        ctx.scope.assign(PENDING_VARIABLE, list(text_keys))
        effects.append(AssignConv(PENDING_VARIABLE, list(text_keys)))
    output = {"fields": text_keys, "labels": [PROFILE_FIELD_LABELS[key] for key in text_keys],
              "form_fields": form_keys,
              "hint": _HINT.format(labels=", ".join(PROFILE_FIELD_LABELS[key] for key in text_keys)) if text_keys else ""}
    return NodeResult("asked", output, effects=tuple(effects), blocks=(form,) if form else (),
                      reason={"asked": [key for key in chosen if key in form_keys or key in text_keys],
                              "pending_saved": pending_saved})


register(NodeSpec("profile_ask", ProfileAskConfig, lambda config: ("asked", "none"),
                  {"type": "object", "properties": {
                      "fields": {"type": "array", "items": {"type": "string"}},
                      "labels": {"type": "array", "items": {"type": "string"}},
                      "form_fields": {"type": "array", "items": {"type": "string"}},
                      "hint": {"type": "string"}}}, run))
