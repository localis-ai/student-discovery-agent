"""Turn input parsing, display-name policy and canonical replay identity. No DB, no IDs."""
import re
import unicodedata

from pydantic import TypeAdapter, ValidationError

from agent_runtime.sessions.errors import RuntimeSessionError
from agent_runtime.sessions.schemas.common import JsonObject
from agent_runtime.sessions.schemas.responses import InteractionPart, MessageInput
from agent_runtime.sessions.schemas.turn import (
    CATALOG_ACTIONS,
    PROFILE_EVENT_ACTIONS,
    ConversationTurnInput,
    MessageTurnInput,
    ProfileEventInteraction,
    SelectMajorsInteraction,
    SelectOccupationsInteraction,
    SetNameInteraction,
    ViewOccupationInteraction,
)
from agent_runtime.sessions.services.activity import request_fingerprint

MAX_DISPLAY_NAME = 50
_TURN_INPUT = TypeAdapter(ConversationTurnInput)
# Unicode whitespace runs, excluding the C0 separators U+001C..U+001F that str.isspace() also accepts.
_WHITESPACE = re.compile(r"[^\S\x1c-\x1f]+")
# Lead-ins a student puts before the name, longest first so "mình tên là" wins over "mình tên".
_NAME_PREFIXES = sorted((
    "mình tên là", "mình tên", "tên mình là", "tên mình", "em tên là", "em tên", "tên em là", "tên em",
    "tôi tên là", "tôi tên", "tên tôi là", "tên tôi", "tớ tên là", "tớ tên", "tên tớ là", "tên tớ",
    "cứ gọi mình là", "gọi mình là", "mình là", "em là", "tôi là", "tớ là", "tên là", "tên",
), key=len, reverse=True)
_NAME_SUFFIXES = frozenset({"nha", "nhé", "nhe", "ạ", "á", "nè", "đó", "ha"})


def parse_turn_input(value: JsonObject) -> ConversationTurnInput:
    """Structural parse only; semantic name/state validation runs after guards."""
    try:
        return _TURN_INPUT.validate_python(value)
    except ValidationError:
        raise RuntimeSessionError(422, "INVALID_INPUT") from None


_MESSAGE_INPUT = TypeAdapter(MessageInput)


def parse_message_input(value: JsonObject) -> ConversationTurnInput:
    """Wire /messages body -> the internal turn union; structural errors are 422 INVALID_INPUT."""
    try:
        message = _MESSAGE_INPUT.validate_python(value)
    except ValidationError:
        raise RuntimeSessionError(422, "INVALID_INPUT") from None
    (part,) = message.content
    base = {"schema_version": message.schema_version, "expected_revision": message.expected_revision,
            "idempotency_key": message.idempotency_key}
    if isinstance(part, InteractionPart) and part.action == "explain_result":
        if part.expected_activity_revision is not None:
            raise RuntimeSessionError(422, "INVALID_INPUT")
        turn = {**base, "type": "message", "explain": {"activity_id": part.activity_id, **part.payload}}
    elif isinstance(part, InteractionPart) and part.action in CATALOG_ACTIONS:
        # Belongs to no activity; an activity id or guard the client may still send names nothing here.
        turn = {**base, "type": "interaction", "action": part.action, "payload": part.payload}
    elif isinstance(part, InteractionPart) and part.action in PROFILE_EVENT_ACTIONS:
        # Product wrote the profile already; an activity id the client may still send names nothing here.
        # The payload keeps only Product's non-PII echo (ProfileEvent): a submitted phone never goes further.
        turn = {**base, "type": "interaction", "action": part.action, "payload": part.payload}
    elif isinstance(part, InteractionPart):
        turn = {**base, "type": "interaction", **part.model_dump(mode="json", exclude={"type"}, exclude_unset=True)}
    else:
        turn = {**base, "type": "message", "content": {"text": part.text}}
    return parse_turn_input(turn)


def to_message_body(request: ConversationTurnInput) -> dict:
    """Inverse of parse_message_input; used by tests and replay tooling."""
    data = request.model_dump(mode="json", exclude_unset=True)
    base = {key: data.pop(key) for key in ("expected_revision", "idempotency_key") if key in data}
    data.pop("schema_version", None)
    kind = data.pop("type")
    if kind == "message" and "explain" in data:
        explain = data["explain"]
        part = {"type": "interaction", "activity_id": explain["activity_id"], "action": "explain_result",
                "payload": {"result_id": explain["result_id"], "result_revision": explain["result_revision"]}}
    elif kind == "message":
        part = {"type": "text", "text": data["content"]["text"]}
    else:
        part = {"type": "interaction", **data}
    return {**base, "content": [part]}


def is_profile_event(request: ConversationTurnInput) -> bool:
    return isinstance(request, ProfileEventInteraction)


def runs_as_message(request: ConversationTurnInput) -> bool:
    """Turns that need no activity take the message path (snapshot, plan, commit): messages, profile events and
    presses on a catalog block."""
    return isinstance(request, MessageTurnInput | ProfileEventInteraction | SelectMajorsInteraction
                      | SelectOccupationsInteraction | ViewOccupationInteraction)


def normalize_display_name(value: str) -> str:
    return _WHITESPACE.sub(" ", unicodedata.normalize("NFC", value)).strip(" ")


def validate_display_name(value: str) -> str:
    """1..50 code points after NFC/whitespace normalization; letters, attached marks and spaces only."""
    name = normalize_display_name(value)
    if not 1 <= len(name) <= MAX_DISPLAY_NAME:
        raise RuntimeSessionError(422, "INVALID_INPUT")
    previous = None
    for char in name:
        category = unicodedata.category(char)
        if char == " ":
            pass
        elif category.startswith("M"):
            if previous is None or previous == " ":
                raise RuntimeSessionError(422, "INVALID_INPUT")
        elif not category.startswith("L"):
            raise RuntimeSessionError(422, "INVALID_INPUT")
        previous = char
    return name


def without_name_lead_ins(value: str) -> str:
    """The reply to "what's your name" without the words around the name: "Mình tên là Lan nha" reads "Lan".

    Normalized like a display name; empty when the reply is only a lead-in ("mình tên"). Validation is the
    caller's: this decides nothing about whether the rest is a name.
    """
    text = normalize_display_name(value).rstrip(".!~ ")
    lowered, led_in = text.casefold(), False
    for prefix in _NAME_PREFIXES:
        if lowered == prefix or lowered.startswith(prefix + " "):
            text, led_in = text[len(prefix):].strip(), True
            break
    words = text.split(" ") if text else []
    # A lone particle is kept as typed ("Á" may be a name); after a lead-in nothing of it is the name.
    while words and (len(words) > 1 or led_in) and words[-1].casefold() in _NAME_SUFFIXES:
        words.pop()
    return " ".join(words)


def display_name_from_reply(value: str) -> str:
    """The display name a student's reply gives, without lead-ins; INVALID_INPUT when none is left."""
    return validate_display_name(without_name_lead_ins(value))


def turn_fingerprint(request: ConversationTurnInput) -> str:
    """Hash the normalized original request; the key itself is part of the replay identity."""
    canonical = request.model_dump(mode="json", exclude={"idempotency_key"}, exclude_unset=True)
    canonical["schema_version"] = 1
    if isinstance(request, SetNameInteraction):
        canonical["payload"] = {"display_name": normalize_display_name(request.payload.display_name)}
    return request_fingerprint(canonical)
