"""Public result/card projections plus the internal scoring evidence stored beside them."""
from typing import Annotated, Literal

from pydantic import Field, model_validator

from agent_runtime.engine.schemas.scoring import AssessmentScoringResult

from .common import ContentHash, ContractModel, NonEmptyText, OpaqueId, PositiveRevision, UtcDatetime


class HouseIdentity(ContractModel):
    house_id: OpaqueId
    name: NonEmptyText
    theme_ref: OpaqueId
    mascot_ref: OpaqueId


class PersonalityCardData(ContractModel):
    display_name: NonEmptyText
    house: HouseIdentity
    strengths: tuple[NonEmptyText, ...]
    tendencies: tuple[NonEmptyText, ...]
    career_groups: tuple[NonEmptyText, ...]
    quote: NonEmptyText
    is_demo: bool

    @model_validator(mode="after")
    def nonempty_lists(self) -> "PersonalityCardData":
        if not self.strengths or not self.tendencies or not self.career_groups:
            raise ValueError("card lists must not be empty")
        return self


class ShareBranding(ContractModel):
    brand_ref: OpaqueId
    label: NonEmptyText


class DeepDiveResultData(ContractModel):
    kind: Literal["deep_dive"] = "deep_dive"
    display_name: NonEmptyText
    house_id: OpaqueId
    house_name: NonEmptyText
    rating_sum: int
    item_count: int
    mean: float
    level: Literal["low", "medium", "high"]
    message: Annotated[str, Field(min_length=1, max_length=4000)]
    is_demo: bool


class DeepDiveAnswer(ContractModel):
    question_id: OpaqueId
    option_id: OpaqueId
    rating: Annotated[int, Field(strict=True, ge=1, le=5)]


class DeepDiveEvidence(ContractModel):
    projection_version: Literal["deep_dive.v1"] = "deep_dive.v1"
    experience_release_id: OpaqueId
    definition_hash: ContentHash
    definition_id: NonEmptyText
    definition_version: NonEmptyText
    engine_version: NonEmptyText
    algorithm_profile: NonEmptyText
    answers: tuple[DeepDiveAnswer, ...]


class NoShare(ContractModel):
    """A stored empty projection for results without a share card."""


class ShareCard(ContractModel):
    schema_version: Literal[1] = 1
    projection_version: Literal["summary.v1"] = "summary.v1"
    result_id: OpaqueId
    result_revision: PositiveRevision
    activity_id: OpaqueId
    display_name: NonEmptyText
    house: HouseIdentity
    branding: ShareBranding
    is_demo: bool
    demo_label: NonEmptyText | None
    template_ref: OpaqueId

    @model_validator(mode="after")
    def demo_requires_label(self) -> "ShareCard":
        if self.is_demo and self.demo_label is None:
            raise ValueError("demo share card requires demo label")
        return self


class CurrentResultRef(ContractModel):
    result_id: OpaqueId
    result_revision: PositiveRevision
    validity: Literal["valid"] = "valid"


class ResultView(CurrentResultRef):
    schema_version: Literal[1] = 1
    conversation_id: OpaqueId
    activity_id: OpaqueId
    activity_type: Literal["personality_assessment", "personality_assessment_adaptive", "personality_deep_dive"]
    experience_release_id: OpaqueId
    created_at: UtcDatetime
    data: PersonalityCardData | DeepDiveResultData


class ResultEvidence(ContractModel):
    """Internal FR-ENG-04 evidence: which pin, rules and exact scores produced a result. Never public."""
    schema_version: Literal[1] = 1
    projection_version: Literal["summary.v1"] = "summary.v1"
    experience_release_id: OpaqueId
    definition_hash: ContentHash
    definition_id: NonEmptyText
    definition_version: NonEmptyText
    engine_version: NonEmptyText
    algorithm_profile: NonEmptyText | None
    rule_refs: dict[str, NonEmptyText]
    scoring: AssessmentScoringResult

    @model_validator(mode="after")
    def complete_scoring(self) -> "ResultEvidence":
        if not self.scoring.is_complete:
            raise ValueError("evidence requires a completed scoring result")
        return self


class ResultSnapshotInput(ContractModel):
    result_id: OpaqueId
    activity_id: OpaqueId
    result_revision: PositiveRevision
    source_activity_revision: PositiveRevision
    result_projection: ResultView
    card_projection: PersonalityCardData | DeepDiveResultData
    share_projection: ShareCard | NoShare
    evidence: ResultEvidence | DeepDiveEvidence

    @model_validator(mode="after")
    def consistent_generation(self) -> "ResultSnapshotInput":
        projections = (self.result_projection,)
        if isinstance(self.share_projection, ShareCard):
            projections += (self.share_projection,)
        for projection in projections:
            if (projection.result_id, projection.activity_id, projection.result_revision) != (
                self.result_id, self.activity_id, self.result_revision
            ):
                raise ValueError("result projection references a different generation")
        if self.result_projection.data != self.card_projection:
            raise ValueError("card and result projections disagree")
        if isinstance(self.card_projection, PersonalityCardData):
            if not isinstance(self.share_projection, ShareCard) or (
                self.share_projection.display_name, self.share_projection.house, self.share_projection.is_demo
            ) != (self.card_projection.display_name, self.card_projection.house, self.card_projection.is_demo):
                raise ValueError("share and card projections disagree")
        if self.evidence.experience_release_id != self.result_projection.experience_release_id:
            raise ValueError("evidence references a different release")
        return self


class StoredResult(ResultSnapshotInput):
    validity: Literal["valid", "superseded"]
    created_at: UtcDatetime
