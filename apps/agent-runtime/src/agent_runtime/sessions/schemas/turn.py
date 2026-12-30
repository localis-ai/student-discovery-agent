"""Structured conversation turn inputs and the committed turn result.

The input grammar mirrors the public ConversationTurnInput union so well-formed but
unsupported branches can be rejected after guards instead of as malformed input.
"""
from typing import Annotated, Literal

from pydantic import Field, field_validator, model_validator

from .activity import ActivityView, TypedBlock
from .common import ContractModel, IdempotencyKey, JsonSafeInt, NonEmptyText, OpaqueId, PositiveRevision, UtcDatetime
from .conversation import InputVersion


class _TurnBase(ContractModel):
    expected_revision: JsonSafeInt
    idempotency_key: IdempotencyKey
    schema_version: InputVersion = 1


class MessageContent(ContractModel):
    text: Annotated[str, Field(strict=True, min_length=1, pattern=r"\S")]


class ExplainResult(ContractModel):
    """Yêu cầu Agent giải thích kết quả hiện hành; chạy qua agent loop như một lượt message."""
    activity_id: OpaqueId
    result_id: OpaqueId
    result_revision: PositiveRevision


class MessageTurnInput(_TurnBase):
    type: Literal["message"]
    content: MessageContent | None = None
    explain: ExplainResult | None = None

    @model_validator(mode="after")
    def exactly_one_input(self):
        if (self.content is None) == (self.explain is None):
            raise ValueError("a message turn carries exactly one of content or explain")
        return self


class _InteractionBase(_TurnBase):
    type: Literal["interaction"]
    activity_id: OpaqueId
    # Optional guard: omission is semantically distinct from any value, so explicit null is rejected.
    expected_activity_revision: JsonSafeInt | None = None

    @field_validator("expected_activity_revision", mode="before")
    @classmethod
    def present_means_integer(cls, value):
        if value is None:
            raise ValueError("expected_activity_revision must be an integer when present")
        return value


class SetNamePayload(ContractModel):
    # No raw max length: the 50 code point limit applies after normalization.
    display_name: Annotated[str, Field(strict=True, min_length=1)]


class OptionAnswerPayload(ContractModel):
    question_id: OpaqueId
    option_id: OpaqueId


class TextAnswerPayload(ContractModel):
    question_id: OpaqueId
    text: Annotated[str, Field(strict=True, min_length=1, pattern=r"\S")]


class ConfirmAnswerPayload(ContractModel):
    proposal_id: OpaqueId
    question_id: OpaqueId
    candidate_id: OpaqueId


class SetNameInteraction(_InteractionBase):
    action: Literal["set_name"]
    payload: SetNamePayload


class SubmitAnswerInteraction(_InteractionBase):
    action: Literal["submit_answer"]
    payload: OptionAnswerPayload | TextAnswerPayload


class ConfirmAnswerInteraction(_InteractionBase):
    action: Literal["confirm_answer"]
    payload: ConfirmAnswerPayload


class EditAnswerInteraction(_InteractionBase):
    action: Literal["edit_answer"]
    payload: OptionAnswerPayload


MAX_SELECTED_MAJORS = 3  # DEC-26: the student ranks their top three majors


class SelectMajorsPayload(ContractModel):
    # Ordered by the student's ranking. Ids are matched against the major_choices block named by block_id.
    major_ids: Annotated[tuple[Annotated[NonEmptyText, Field(max_length=64)], ...],
                         Field(min_length=1, max_length=MAX_SELECTED_MAJORS)]
    block_id: OpaqueId  # the major_choices block the choice was made in


class SelectMajorsInteraction(_TurnBase):
    """A pick from a major_choices block. It saves to the profile and belongs to no activity."""
    type: Literal["interaction"]
    action: Literal["select_majors"]
    payload: SelectMajorsPayload


MAX_SELECTED_OCCUPATIONS = 10  # the interested_occupations profile field
CatalogEntryId = Annotated[NonEmptyText, Field(max_length=64)]


class SelectOccupationsPayload(ContractModel):
    occupation_ids: Annotated[tuple[CatalogEntryId, ...], Field(min_length=1, max_length=MAX_SELECTED_OCCUPATIONS)]
    block_id: OpaqueId  # the occupation_list block the choice was made in


class SelectOccupationsInteraction(_TurnBase):
    """A pick from an occupation_list block. It saves to the profile; no activity, no model."""
    type: Literal["interaction"]
    action: Literal["select_occupations"]
    payload: SelectOccupationsPayload


class ViewOccupationPayload(ContractModel):
    occupation_id: CatalogEntryId  # an occupation or a niche the named block lists
    block_id: OpaqueId  # an occupation_list or occupation_card block


class ViewOccupationInteraction(_TurnBase):
    """Open an occupation card. No activity, no model."""
    type: Literal["interaction"]
    action: Literal["view_occupation"]
    payload: ViewOccupationPayload


# Profile events: studio-api already wrote the Student Profile (proposal, form, contact, consent, invitation) before
# forwarding the turn. The runtime writes nothing and touches no activity; the graph only hears what happened.
CATALOG_ACTIONS = frozenset({"select_majors", "select_occupations", "view_occupation"})  # no activity
ProfileEventAction = Literal["confirm_profile", "confirm_profile_review", "skip_profile", "submit_profile_form", "submit_contact",
                             "dismiss_contact_invite"]
PROFILE_EVENT_ACTIONS: frozenset[str] = frozenset(ProfileEventAction.__args__)
_MAX_FIELDS_WRITTEN = 30


class ProfileEvent(ContractModel):
    """The non-PII echo of what Product wrote; every other payload key (values, phone, consent) is dropped at parse."""
    fields_written: Annotated[tuple[Annotated[NonEmptyText, Field(max_length=60)], ...],
                              Field(max_length=_MAX_FIELDS_WRITTEN)] = ()
    profile_revision: JsonSafeInt | None = None

    @model_validator(mode="before")
    @classmethod
    def keep_only_the_echo(cls, value):
        """Read Product's echo from ``payload.result`` (or the payload itself); ignore everything else."""
        if not isinstance(value, dict):
            return value
        source = value.get("result") if isinstance(value.get("result"), dict) else value
        written = source.get("fields_written")
        revision = source.get("profile_revision")
        return {"fields_written": tuple(key for key in written if isinstance(key, str) and key.strip()
                                        and len(key) <= 60)[:_MAX_FIELDS_WRITTEN]
                if isinstance(written, list | tuple) else (),
                "profile_revision": revision if isinstance(revision, int) and not isinstance(revision, bool)
                and revision >= 0 else None}


class ProfileEventInteraction(_TurnBase):
    """No activity: runs the graph like a message turn with ``sys.event``; never moves an activity."""
    type: Literal["interaction"]
    action: ProfileEventAction
    payload: ProfileEvent


InteractionTurnInput = Annotated[
    SetNameInteraction
    | SubmitAnswerInteraction
    | ConfirmAnswerInteraction
    | EditAnswerInteraction
    | SelectMajorsInteraction
    | SelectOccupationsInteraction
    | ViewOccupationInteraction
    | ProfileEventInteraction,
    Field(discriminator="action"),
]
ConversationTurnInput = Annotated[MessageTurnInput | InteractionTurnInput, Field(discriminator="type")]
# B-02 executes only these shapes; SubmitAnswerInteraction must carry an option payload.
SupportedInteraction = SetNameInteraction | SubmitAnswerInteraction


class ConversationTurnResult(ContractModel):
    conversation_id: OpaqueId
    schema_version: Literal[1] = 1
    revision: JsonSafeInt
    turn_id: OpaqueId
    message_id: OpaqueId
    committed_at: UtcDatetime
    activity: ActivityView | None
    blocks: Annotated[tuple[TypedBlock, ...], Field(min_length=1)]
