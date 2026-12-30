"""Message turns: what a turn captured (snapshot), what commit writes (plan), and the code-owned texts.

Pure; no DB access. Tools live in agent_runtime.tools; a handoff's plan comes from tools.toolbox.settle.
"""
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
from datetime import date
from typing import Any
from uuid import uuid4

from agent_runtime.agent.model import AssistantMessage, ChatMessage, UserMessage
from agent_runtime.agent.prompt import AgentContext, AssessmentPhase
from agent_runtime.sessions.errors import RuntimeSessionError
from agent_runtime.sessions.schemas.activity import ActivityRecord, TextBlock, TypedBlock
from agent_runtime.sessions.schemas.conversation import ConversationRecord
from agent_runtime.sessions.schemas.history import MessageView
from agent_runtime.sessions.schemas.release import AgentSnapshotV1, ValidatedRelease
from agent_runtime.sessions.schemas.turn import (
    ExplainResult,
    SelectMajorsInteraction,
    SelectOccupationsInteraction,
    ViewOccupationInteraction,
)
from agent_runtime.sessions.schemas.turn_execution import TurnDraft
from agent_runtime.sessions.services.interaction_kinds import summarize
from agent_runtime.sessions.services.turn_input import display_name_from_reply
from agent_runtime.workflow.phones import redact_phones

# The stored user turn of a profile event: what happened, never what was submitted (no values, no phone).
PROFILE_EVENT_TEXTS: dict[str, str] = {
    "confirm_profile": "[Học sinh đã xác nhận thông tin hồ sơ]",
    "confirm_profile_review": "[Học sinh đã xác nhận bảng hồ sơ]",
    "skip_profile": "[Học sinh đã bỏ qua câu hỏi hồ sơ]",
    "submit_profile_form": "[Học sinh đã gửi thông tin hồ sơ]",
    "submit_contact": "[Học sinh đã gửi thông tin liên hệ]",
    "dismiss_contact_invite": "[Học sinh đã từ chối lời mời liên hệ]",
}
SELECTION_ACK_TEXT = "Mình đã ghi lại ngành bạn chọn."
OCCUPATIONS_SAVED_TEXT = "Mình lưu rồi nha. Nghề bạn đang quan tâm: {names} 🎯"
OCCUPATION_GONE_TEXT = "Mục này hiện chưa mở được trong danh mục. Bạn thử lại sau hoặc hỏi tư vấn viên nha."
PROFILE_EVENT_ACK_TEXT = "Mình ghi nhận rồi nhé!"  # only when an event's graph ended in a handoff with no reply
# FR-PRF-10: a returning student is offered the saved name when an assessment asks for it; the chip sends the name
# as the student's reply, which the assessment then takes through set_name as usual.
KNOWN_NAME_TEXT = "Mình gọi bạn là {name} như lần trước nhé? Đúng thì bấm “Đúng rồi”, hoặc nhập tên khác bên dưới."
KNOWN_NAME_CHIP = "Đúng rồi"
PROPOSAL_TEXT = "Có phải ý bạn là “{label}”? Bạn bấm chọn đáp án bên dưới để xác nhận nhé."
EXPLAIN_REQUEST_TEXT = "[Hệ thống yêu cầu giải thích kết quả]"
EXPLAIN_FALLBACK = ("Thẻ **{house}** là nhóm tính cách nổi bật nhất của {name}.\n\n"
                    "**Điểm mạnh:** {strengths}.\n\n**Xu hướng:** {tendencies}.\n\n"
                    "**Nhóm ngành gợi ý:** {career_groups}.\n\n> {quote}\n\n"
                    "Bạn muốn tìm hiểu thêm về ngành nào thì cứ hỏi mình nhé!")


@dataclass(frozen=True)
class MessageSnapshot:
    """Detached state captured under the preflight parent lock; commit compares the parent revision."""
    parent: ConversationRecord
    agent: AgentSnapshotV1
    activity: ActivityRecord | None
    release: ValidatedRelease | None  # the activity's pinned experience
    result_card: Mapping[str, Any] | None  # current valid card of a completed activity
    history: tuple[MessageView, ...]
    next_result_revision: int
    today: date
    current_result: tuple[str, int] | None = None  # (result_id, result_revision) of result_card
    agent_content_hash: str | None = None  # content hash of the agent release this turn runs
    user_turns: int = 0  # committed student messages, counted in storage (the history window may be shorter)
    profile_display_name: str | None = None  # the Student Profile's saved name, valid as a set_name (FR-PRF-10)
    # The newest stored block of a type, however old (the history window is short and a deep dive hides the card).
    latest_blocks: Mapping[str, Mapping[str, Any]] = field(default_factory=dict)
    pressed_block: Mapping[str, Any] | None = None  # the block an occupation press names, already checked


@dataclass(frozen=True)
class StartPlan:
    release: ValidatedRelease
    experience_id: str
    algorithm_profile: str | None
    activity_id: str | None = None


@dataclass(frozen=True)
class MessagePlan:
    """What commit writes: assistant blocks plus at most one activity change."""
    blocks: tuple[TypedBlock, ...]
    start: StartPlan | None = None
    draft: TurnDraft | None = None  # set_name transition of the snapshot's activity
    conv_vars: Mapping[str, Any] | None = None  # chatflow variables after the turn; None leaves them untouched


def known_display_name(profile: Mapping[str, Any] | None) -> str | None:
    """The profile's saved name when it would pass set_name; anything else is no name (never a failed turn)."""
    name = (profile or {}).get("display_name")
    if not isinstance(name, str):
        return None
    try:
        return display_name_from_reply(name)
    except RuntimeSessionError:
        return None


def phase(snapshot: MessageSnapshot) -> AssessmentPhase:
    status = snapshot.activity.state.status if snapshot.activity else None
    if status in {"collecting_name", "in_progress", "completed"}:
        return status
    return "not_started"


def agent_context(snapshot: MessageSnapshot, *, explain: bool = False) -> AgentContext:
    state = snapshot.activity.state if snapshot.activity else None
    question = state.current_question if state and state.status == "in_progress" else None
    return AgentContext(today=snapshot.today, phase=phase(snapshot),
                        display_name=(state.display_name if state else None) or snapshot.parent.display_name,
                        current_question=question.model_dump(mode="json") if question else None,
                        explain_result=explain)


def _block_text(block) -> str | None:
    if block.type in {"text", "markdown"}:
        return block.content
    if block.type == "assessment_question":
        return f"[Hệ thống hiển thị câu hỏi: {block.title}]"
    if block.type == "assessment_clarification":
        return "[Hệ thống hỏi lại để xác nhận đáp án]"
    if block.type == "personality_card":
        return f"[Hệ thống hiển thị thẻ kết quả: {block.data.house.name}]"
    if block.type == "major_choices":
        return f"[Hệ thống hiển thị danh sách ngành để chọn: {', '.join(item.name for item in block.items)}]"
    if block.type == "occupation_list":
        return f"[Hệ thống hiển thị {block.title}: {', '.join(item.name for item in block.items)}]"
    if block.type == "occupation_card":
        return f"[Hệ thống hiển thị thẻ nghề: {block.title}]"
    if block.type == "knowledge_card":
        return f"[Hệ thống hiển thị: {block.title}]"
    return None  # suggestions are UI affordances, not conversation


def interaction_summary(action: str, *, display_name: str | None = None, option_id: str | None = None,
                        major_ids: Sequence[str] | None = None,
                        occupation_ids: Sequence[str] | None = None) -> str:
    """The user turn a model sees for a button press: one source for history and an interaction's graph."""
    if action == "explain_result":
        return EXPLAIN_REQUEST_TEXT
    if action in PROFILE_EVENT_TEXTS:
        return PROFILE_EVENT_TEXTS[action]
    return summarize(action, display_name=display_name, option_id=option_id, major_ids=major_ids,
                     occupation_ids=occupation_ids)


def chat_history(views: Sequence[MessageView]) -> list[ChatMessage]:
    """Committed messages as model context; interactions are summarised, never replayed as tool calls."""
    history: list[ChatMessage] = []
    for view in views:
        if view.role == "user":
            if view.text and view.interaction is None:
                history.append(UserMessage(redact_phones(view.text)))
            elif view.interaction:
                history.append(UserMessage(interaction_summary(
                    view.interaction.action, display_name=view.text,
                    option_id=view.interaction.option_id,
                    major_ids=getattr(view.interaction, "major_ids", None),
                    occupation_ids=getattr(view.interaction, "occupation_ids", None))))
        elif view.role == "assistant":
            parts = [text for text in map(_block_text, view.blocks) if text]
            if parts:
                history.append(AssistantMessage("\n".join(parts)))
    return history


def plain_text(content: str) -> TextBlock:
    return TextBlock(block_id=uuid4().hex, type="text", schema_version=1, content=content)


def check_explain(snapshot: MessageSnapshot, explain: ExplainResult) -> None:
    """Only the current result of a completed activity is explained, and only once."""
    activity, current = snapshot.activity, snapshot.current_result
    if (activity is None or activity.id != explain.activity_id or activity.state.status != "completed"
            or current is None or current != (explain.result_id, explain.result_revision)):
        raise RuntimeSessionError(422, "INVALID_ACTIVITY_TRANSITION")
    for view in snapshot.history:
        done = view.interaction
        if done is not None and done.action == "explain_result" and (done.result_id, done.result_revision) == current:
            raise RuntimeSessionError(422, "INVALID_ACTIVITY_TRANSITION")


def check_selection(snapshot: MessageSnapshot, request: SelectMajorsInteraction) -> None:
    """A pick must come from the newest major_choices block and stay within its items and limit."""
    block = snapshot.latest_blocks.get("major_choices")
    ids = request.payload.major_ids
    if (block is None or block["block_id"] != request.payload.block_id or len(set(ids)) != len(ids)
            or len(ids) > block["max_select"] or not set(ids) <= {item["major_id"] for item in block["items"]}):
        raise RuntimeSessionError(422, "INVALID_INPUT")


def check_occupation_press(block: Mapping[str, Any] | None, latest: Mapping[str, Any] | None,
                           request: SelectOccupationsInteraction | ViewOccupationInteraction) -> None:
    """A card opens from any list or card of this conversation that names the entry; a pick is only taken from
    the newest list of its major."""
    if isinstance(request, SelectOccupationsInteraction):
        ids = request.payload.occupation_ids
        if (block is None or block["type"] != "occupation_list" or latest is None
                or latest["block_id"] != block["block_id"] or len(set(ids)) != len(ids)
                or len(ids) > block["max_select"]
                or not set(ids) <= {item["occupation_id"] for item in block["items"]}):
            raise RuntimeSessionError(422, "INVALID_INPUT")
        return
    if block is None or block["type"] not in ("occupation_list", "occupation_card"):
        raise RuntimeSessionError(422, "INVALID_INPUT")
    named = {niche["niche_id"] for niche in block.get("niches", ())}
    for item in block.get("items", ()):
        named |= {item["occupation_id"], *(niche["niche_id"] for niche in item.get("niches", ()))}
    if request.payload.occupation_id not in named:
        raise RuntimeSessionError(422, "INVALID_INPUT")


def explain_fallback(card: Mapping[str, Any], display_name: str | None) -> TextBlock:
    """Card-only explanation when the model is unavailable: the student always gets one."""
    return plain_text(EXPLAIN_FALLBACK.format(house=card["house"]["name"], name=display_name or "bạn",
                                              strengths=", ".join(card["strengths"]),
                                              tendencies=", ".join(card["tendencies"]),
                                              career_groups=", ".join(card["career_groups"]), quote=card["quote"]))
