"""What each interaction kind is, in one place: which shapes B-02 executes, whether the kind needs an open activity,
and how the model's history words the button press. Pure: no DB, no IDs.

A kind declared here without a runner (``confirm_answer``, ``edit_answer``) is rejected like any unsupported shape;
declaring it keeps the grammar and this table in step (see ``test_interaction_kinds``).
"""
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass

from agent_runtime.sessions.schemas.turn import ConversationTurnInput, OptionAnswerPayload


@dataclass(frozen=True)
class InteractionFacts:
    """What a history line may say about the press; each kind reads only its own part."""
    display_name: str | None = None
    option_id: str | None = None
    major_ids: Sequence[str] | None = None


@dataclass(frozen=True)
class InteractionKind:
    action: str
    summary: Callable[[InteractionFacts], str]
    runs: Callable[[ConversationTurnInput], bool]  # the shapes of this action that B-02 executes
    needs_open_activity: bool = True


def _always(_request: ConversationTurnInput) -> bool:
    return True


def _never(_request: ConversationTurnInput) -> bool:
    return False


def _option_answer(request: ConversationTurnInput) -> bool:
    return isinstance(getattr(request, "payload", None), OptionAnswerPayload)


def _chose_option(facts: InteractionFacts) -> str:
    return f"[Học sinh chọn đáp án {facts.option_id}]"


def _typed_name(facts: InteractionFacts) -> str:
    return f"[Học sinh nhập tên: {facts.display_name}]"


def _chose_majors(facts: InteractionFacts) -> str:
    if not facts.major_ids:
        raise ValueError("select_majors needs at least one major")
    return f"[Học sinh chọn ngành: {', '.join(facts.major_ids)}]"


_KINDS = (
    InteractionKind("set_name", _typed_name, _always),
    InteractionKind("submit_answer", _chose_option, _option_answer),
    # Declared, not executable yet (B-04, B-05); their history wording must not change when they become so.
    InteractionKind("confirm_answer", _chose_option, _never),
    InteractionKind("edit_answer", _chose_option, _never),
    # A major selection is a profile choice, not an assessment step: it is also valid once the activity is done.
    InteractionKind("select_majors", _chose_majors, _always, needs_open_activity=False),
)
INTERACTION_KINDS: Mapping[str, InteractionKind] = {kind.action: kind for kind in _KINDS}


def _kind_of(request: ConversationTurnInput) -> InteractionKind | None:
    return INTERACTION_KINDS.get(getattr(request, "action", ""))


def is_supported(request: ConversationTurnInput) -> bool:
    kind = _kind_of(request)
    return kind is not None and kind.runs(request)


def needs_open_activity(request: ConversationTurnInput) -> bool:
    kind = _kind_of(request)
    return kind is None or kind.needs_open_activity


def summarize(action: str, *, display_name: str | None = None, option_id: str | None = None,
              major_ids: Sequence[str] | None = None) -> str:
    """The user turn a model sees for a press. An action no kind declares reads as an option choice, as before."""
    facts = InteractionFacts(display_name=display_name, option_id=option_id, major_ids=major_ids)
    return INTERACTION_KINDS.get(action, INTERACTION_KINDS["submit_answer"]).summary(facts)
