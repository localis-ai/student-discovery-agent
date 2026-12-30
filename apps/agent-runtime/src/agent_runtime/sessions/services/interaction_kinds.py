"""What each interaction kind is, in one place: which shapes B-02 executes on an activity, and how the model's history words the button press. Pure: no DB, no IDs.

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
    occupation_ids: Sequence[str] | None = None


@dataclass(frozen=True)
class InteractionKind:
    action: str
    summary: Callable[[InteractionFacts], str]
    runs: Callable[[ConversationTurnInput], bool]  # the shapes of this action that B-02 executes on an activity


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


def _chose_occupations(facts: InteractionFacts) -> str:
    return f"[Học sinh chọn nghề: {', '.join(facts.occupation_ids or ())}]"


def _viewed_occupation(facts: InteractionFacts) -> str:
    return f"[Học sinh mở thẻ nghề: {', '.join(facts.occupation_ids or ())}]"


_KINDS = (
    InteractionKind("set_name", _typed_name, _always),
    InteractionKind("submit_answer", _chose_option, _option_answer),
    # Declared, not executable yet (B-04, B-05); their history wording must not change when they become so.
    InteractionKind("confirm_answer", _chose_option, _never),
    InteractionKind("edit_answer", _chose_option, _never),
    # A profile choice, not an activity step (it takes the message path); declared for its history wording.
    InteractionKind("select_majors", _chose_majors, _never),
    InteractionKind("select_occupations", _chose_occupations, _never),
    InteractionKind("view_occupation", _viewed_occupation, _never),
)
INTERACTION_KINDS: Mapping[str, InteractionKind] = {kind.action: kind for kind in _KINDS}


def _kind_of(request: ConversationTurnInput) -> InteractionKind | None:
    return INTERACTION_KINDS.get(getattr(request, "action", ""))


def is_supported(request: ConversationTurnInput) -> bool:
    kind = _kind_of(request)
    return kind is not None and kind.runs(request)


def summarize(action: str, *, display_name: str | None = None, option_id: str | None = None,
              major_ids: Sequence[str] | None = None,
              occupation_ids: Sequence[str] | None = None) -> str:
    """The user turn a model sees for a press. An action no kind declares reads as an option choice, as before."""
    facts = InteractionFacts(display_name=display_name, option_id=option_id, major_ids=major_ids,
                             occupation_ids=occupation_ids)
    return INTERACTION_KINDS.get(action, INTERACTION_KINDS["submit_answer"]).summary(facts)
