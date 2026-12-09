"""Immutable Product delivery descriptors, separate from definition versions."""
from typing import Annotated, Literal

from pydantic import AfterValidator, Field, StringConstraints, ValidationError, model_validator
from pydantic_core import PydanticCustomError

from agent_runtime.agent.model import ModelSettings, worst_case_ms
from agent_runtime.agent.placeholders import PLACEHOLDER, PROMPT_VARIABLES, SUPPORTED_MODEL_PROVIDERS

from .common import ContentHash, ContractModel, JsonObject, NonEmptyText, OpaqueId
from .persona import PersonaCase
from .workflow import Chatflow


def _known_variables(text: str) -> str:
    unknown = set(PLACEHOLDER.findall(text)) - PROMPT_VARIABLES
    if unknown:
        raise PydanticCustomError("unknown_placeholder", "unknown prompt variables: {names}",
                                  {"names": ", ".join(sorted(unknown))})
    leftover = PLACEHOLDER.sub("", text)
    if "{{" in leftover or "}}" in leftover:  # e.g. {{display-name}} would reach students verbatim
        raise PydanticCustomError("malformed_placeholder", "malformed prompt placeholder")
    return text


def _unique(items: tuple) -> tuple:
    if len(set(items)) != len(items):
        raise PydanticCustomError("duplicate_items", "items must be unique")
    return items


PromptText = Annotated[str, StringConstraints(min_length=1, max_length=8000, pattern=r"\S"),
                       AfterValidator(_known_variables)]
TemplateText = Annotated[str, StringConstraints(min_length=1, max_length=500, pattern=r"\S"),
                         AfterValidator(_known_variables)]
Label = Annotated[str, StringConstraints(min_length=1, max_length=60, pattern=r"\S")]
Labels = Annotated[tuple[Label, ...], Field(max_length=4), AfterValidator(_unique)]


class ReleaseKey(ContractModel):
    environment: NonEmptyText
    kind: Literal["agent", "experience"]
    release_id: OpaqueId


class AgentPersona(ContractModel):
    name: Label = "IHRD Mentor"
    language: Literal["vi"] = "vi"
    system_prompt: PromptText = ("Vai trò: người đồng hành hướng nghiệp thân thiện cho học sinh THPT. "
                                 "Trả lời ngắn gọn bằng tiếng Việt.")


class AgentModelConfig(ContractModel):
    # provider/model_id; the model id may itself contain slashes and colons (e.g. openrouter/google/gemini-2.0-flash-exp:free)
    ref: Annotated[str, StringConstraints(pattern=r"^[a-z0-9-]+(/[A-Za-z0-9._:-]+)+$")]
    temperature: Annotated[float, Field(strict=True, ge=0, le=2)] = 0.4
    max_output_tokens: Annotated[int, Field(strict=True, ge=1, le=4096)] = 800
    timeout_ms: Annotated[int, Field(strict=True, ge=10000, le=30000)] = 10000  # Gemini rejects deadlines < 10s
    max_retries: Annotated[int, Field(strict=True, ge=0, le=3)] = 1

    @property
    def provider(self) -> str:
        return self.ref.split("/", 1)[0]

    @property
    def model_id(self) -> str:
        return self.ref.split("/", 1)[1]

    def settings(self) -> ModelSettings:
        return ModelSettings(model_id=self.model_id, temperature=self.temperature,
                             max_output_tokens=self.max_output_tokens, timeout_ms=self.timeout_ms,
                             max_retries=self.max_retries)

    @model_validator(mode="after")
    def supported_provider(self) -> "AgentModelConfig":
        if self.provider not in SUPPORTED_MODEL_PROVIDERS:
            raise PydanticCustomError("unsupported_provider", "unsupported model provider", {"field": "ref"})
        return self


class AgentLimits(ContractModel):
    max_tool_steps: Annotated[int, Field(strict=True, ge=1, le=8)] = 4
    turn_timeout_ms: Annotated[int, Field(strict=True, ge=1000, le=30000)] = 25000
    history_messages: Annotated[int, Field(strict=True, ge=0, le=50)] = 20
    max_input_chars: Annotated[int, Field(strict=True, ge=1, le=4000)] = 1000


class AgentToolBinding(ContractModel):
    name: NonEmptyText
    version: Annotated[int, Field(strict=True, ge=1)]
    params: JsonObject = Field(default_factory=dict)
    description: Annotated[str, StringConstraints(min_length=1, max_length=1000, pattern=r"\S")] | None = None

    @model_validator(mode="after")
    def declared(self) -> "AgentToolBinding":
        from agent_runtime.tools.registry import find  # lazy: tool modules import this schema module

        tool = find(self.name, self.version)
        if tool is None:
            raise PydanticCustomError("tool_not_declared", "tool is not declared in the runtime catalog")
        try:
            tool.params.model_validate(self.params)
        except ValidationError as error:
            problems = "; ".join(f"{'.'.join(map(str, item['loc'])) or '<root>'}: {item['msg']}"
                                 for item in error.errors())
            raise ValueError(f"invalid params for {self.name}@{self.version}: {problems}") from error
        return self


class AgentGuardrails(ContractModel):
    enabled: bool = False  # off for now: topic refusals over-triggered on in-scope requests
    blocked_topics: Annotated[tuple[Label, ...], Field(max_length=20)] = ()
    refusal_text: TemplateText = "Mình chỉ hỗ trợ các chủ đề học tập và hướng nghiệp nhé."


Domain = Annotated[str, StringConstraints(max_length=253, pattern=r"^[a-z0-9-]+(\.[a-z0-9-]+)+$")]


class AgentLinks(ContractModel):
    """https links the agent may show; a domain also allows its subdomains. Empty: links render as plain text."""
    allowed_domains: Annotated[tuple[Domain, ...], Field(max_length=20), AfterValidator(_unique)] = ()


class AgentTemplates(ContractModel):
    unknown_message: TemplateText = "Mình chưa hiểu ý bạn. Bạn thử chọn một gợi ý bên dưới nhé."
    busy_message: TemplateText = "Hệ thống đang hơi bận, bạn gửi lại câu hỏi sau ít phút nhé."
    fallback_suggestions: Labels = ("Làm bài khám phá",)
    next_question: TemplateText = "Câu tiếp theo nhé, {{display_name}}!"
    completed: TemplateText = "Đây là kết quả của bạn!"
    clarification: TemplateText = "Bạn chọn ý nào dưới đây?"
    ask_name: TemplateText = "Trước khi bắt đầu, bạn cho mình biết tên của bạn nhé?"


# Vendored from contracts/catalogs/profile-fields.v1.json: the runtime images are built without contracts/, so the
# keys live in the package. tests/unit/sessions/test_release_profile_config.py pins this tuple to the catalog file.
PROFILE_FIELD_KEYS: tuple[str, ...] = (
    "display_name", "entry_level", "school_name", "class_label", "home_province", "house", "strengths", "traits",
    "result_ref", "gpa_latest", "subject_scores", "strong_subjects", "favorite_subjects", "language_certificates",
    "other_certificates", "achievements", "interested_career_groups", "interested_occupations",
    "shortlisted_programs", "budget_tier", "study_destination", "study_mode", "other_constraints")
# How profile_ask asks each field (catalog ``ask_kind``) and the label it names it by (``label_vi``); vendored and
# pinned to the catalog the same way. ``form`` fields get a profile_form block, ``text`` fields are asked in words.
PROFILE_ASK_KINDS: dict[str, Literal["form", "text"]] = {
    "display_name": "text", "entry_level": "form", "school_name": "text", "class_label": "text",
    "home_province": "text", "house": "form", "strengths": "form", "traits": "form", "result_ref": "form",
    "gpa_latest": "form", "subject_scores": "form", "strong_subjects": "text", "favorite_subjects": "text",
    "language_certificates": "form", "other_certificates": "form", "achievements": "form",
    "interested_career_groups": "form", "interested_occupations": "form", "shortlisted_programs": "form",
    "budget_tier": "form", "study_destination": "form", "study_mode": "form", "other_constraints": "text"}
PROFILE_FIELD_LABELS: dict[str, str] = {
    "display_name": "Tên gọi", "entry_level": "Trình độ hiện tại", "school_name": "Tên trường", "class_label": "Lớp",
    "home_province": "Tỉnh/thành quê quán", "house": "Hệ", "strengths": "Điểm mạnh", "traits": "Đặc điểm",
    "result_ref": "Kết quả đánh giá", "gpa_latest": "Điểm trung bình năm gần nhất", "subject_scores": "Điểm theo môn",
    "strong_subjects": "Môn học mạnh", "favorite_subjects": "Môn học yêu thích",
    "language_certificates": "Chứng chỉ ngoại ngữ", "other_certificates": "Chứng chỉ khác",
    "achievements": "Thành tích", "interested_career_groups": "Nhóm ngành quan tâm",
    "interested_occupations": "Nghề quan tâm", "shortlisted_programs": "Chương trình đã lưu",
    "budget_tier": "Học phí dự kiến mỗi năm", "study_destination": "Nơi muốn học", "study_mode": "Hình thức học",
    "other_constraints": "Ràng buộc khác"}
# Catalog ``read_only`` keys (the personality group): written only from an assessment result, never asked.
PROFILE_READ_ONLY_KEYS: frozenset[str] = frozenset({"house", "strengths", "traits", "result_ref"})
ProfileStep = Literal["career_explore", "university_match", "report", "handoff"]


def profile_field_keys() -> frozenset[str]:
    """Keys of the profile-fields v1 catalog."""
    return _PROFILE_FIELD_KEYS


_PROFILE_FIELD_KEYS = frozenset(PROFILE_FIELD_KEYS)


def _known_field(key: str) -> str:
    if key not in profile_field_keys():
        raise PydanticCustomError("unknown_profile_field", "unknown profile field_key: {key}", {"key": key})
    return key


ProfileFieldKey = Annotated[str, StringConstraints(min_length=1, max_length=60), AfterValidator(_known_field)]


class ProfileRequirement(ContractModel):
    field_key: ProfileFieldKey
    need: Literal["required", "preferred"]
    ask_order: Annotated[int, Field(strict=True, ge=1, le=100)]


class AgentProfileConfig(ContractModel):
    """Which Student Profile fields each step needs, and the order of progressive enrichment."""
    requirements: dict[ProfileStep, tuple[ProfileRequirement, ...]] = Field(default_factory=dict)
    enrichment_order: Annotated[tuple[ProfileFieldKey, ...], Field(max_length=50), AfterValidator(_unique)] = ()

    @model_validator(mode="after")
    def unique_requirements(self) -> "AgentProfileConfig":
        for step, items in self.requirements.items():
            if len({item.field_key for item in items}) != len(items):
                raise PydanticCustomError("duplicate_items", "requirement field_keys must be unique per step",
                                          {"field": f"profile.requirements.{step}"})
        return self


class AgentSnapshotV1(ContractModel):
    """agent.snapshot.v1: whole agent config. Defaults mean "no LLM, no tools", so a greeting-only snapshot is valid."""
    greeting_text: NonEmptyText
    allowed_activity_profiles: tuple[NonEmptyText, ...]
    greeting_suggestions: Labels = ()
    persona: AgentPersona = AgentPersona()
    model: AgentModelConfig | None = None
    limits: AgentLimits = AgentLimits()
    tools: tuple[AgentToolBinding, ...] = ()
    guardrails: AgentGuardrails = AgentGuardrails()
    links: AgentLinks = AgentLinks()
    templates: AgentTemplates = AgentTemplates()
    mode: Literal["agent", "chatflow"] = "agent"
    workflow: Chatflow | None = None
    persona_cases: Annotated[tuple[PersonaCase, ...], Field(max_length=30)] = ()
    profile: AgentProfileConfig | None = None

    def tool(self, name: str) -> AgentToolBinding | None:
        return next((binding for binding in self.tools if binding.name == name), None)

    @model_validator(mode="after")
    def consistent(self) -> "AgentSnapshotV1":
        from agent_runtime.tools.assessment import StartAssessmentParams  # lazy: tool modules import this schema
        # Whole-snapshot rules have no location of their own; ctx "field" names the one the admin should fix.
        if self.mode == "chatflow" and self.workflow is None:
            raise PydanticCustomError("workflow_required", "chatflow mode requires a workflow",
                                      {"field": "workflow"})
        if self.mode == "agent" and self.workflow is not None:
            raise PydanticCustomError("workflow_not_allowed", "agent mode cannot carry a workflow",
                                      {"field": "workflow"})
        if len(set(self.allowed_activity_profiles)) != len(self.allowed_activity_profiles):
            raise PydanticCustomError("duplicate_items", "activity profiles must be unique",
                                      {"field": "allowed_activity_profiles"})
        if len({binding.name for binding in self.tools}) != len(self.tools):
            raise PydanticCustomError("duplicate_tool", "a tool can be bound once", {"field": "tools"})
        start = self.tool("assessment.start")
        if start and any(item.algorithm_profile not in self.allowed_activity_profiles
                         for item in StartAssessmentParams.model_validate(start.params).experiences):
            raise PydanticCustomError("profile_not_allowed",
                                      "assessment.start experiences must use allowed activity profiles",
                                      {"field": f"tools.{self.tools.index(start)}.params.experiences"})
        if self.model and worst_case_ms(self.model.timeout_ms, self.model.max_retries) > self.limits.turn_timeout_ms:
            raise PydanticCustomError("timeout_exceeds_turn",
                                      "model timeouts and retry backoff must fit within limits.turn_timeout_ms",
                                      {"field": "model.timeout_ms"})
        if self.tool("knowledge.show") and not self.tool("knowledge.search"):
            raise PydanticCustomError("show_requires_search", "knowledge.show requires knowledge.search",
                                      {"field": "tools"})
        return self


class ReleaseDescriptor(ReleaseKey):
    content_hash: ContentHash
    delivery_schema_version: NonEmptyText
    content: JsonObject
    is_demo: bool
    definition_schema_version: NonEmptyText | None = None
    algorithm_profile: NonEmptyText | None = None
    engine_version: NonEmptyText | None = None

    @model_validator(mode="after")
    def validate_kind_metadata(self) -> "ReleaseDescriptor":
        if self.kind == "agent":
            if self.delivery_schema_version != "agent.snapshot.v1":
                raise PydanticCustomError("unsupported_schema", "unsupported agent delivery schema",
                                          {"field": "delivery_schema_version"})
            if any((self.definition_schema_version, self.algorithm_profile, self.engine_version)):
                raise ValueError("agent snapshot cannot carry experience metadata")
            AgentSnapshotV1.model_validate(self.content)
        elif self.definition_schema_version is None or self.engine_version is None:
            raise ValueError("experience requires definition and engine metadata")
        return self


class ValidatedRelease(ReleaseDescriptor):
    """Descriptor after hash/registry/policy validation by the release importer.

    Construction validates structure only; callers must use the importer for trust.
    """
