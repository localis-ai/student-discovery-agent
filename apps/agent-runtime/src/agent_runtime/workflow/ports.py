"""Everything a node may call. Nothing here touches the database."""
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any, Protocol

from agent_runtime.agent.model import ChatMessage, ModelPort, UnconfiguredModel
from agent_runtime.agent.prompt import AgentContext
from agent_runtime.knowledge.schemas import MetadataField
from agent_runtime.sessions.schemas.release import AgentSnapshotV1
from agent_runtime.tools.knowledge import KnowledgePort, KnowledgeShowParams

if TYPE_CHECKING:
    from agent_runtime.tools.toolbox import Toolbox


class ProfilePort(Protocol):
    def snapshot(self) -> Mapping[str, Any]:
        """The Student Profile as captured at preflight; fields not set are absent."""

    def accept(self, fields: Mapping[str, Any]) -> Mapping[str, Any]:
        """The subset of model-extracted values that are valid profile values (at most two)."""

    def record_career_groups(self, major_ids: Sequence[str]) -> int:
        """Record ordered career groups into the profile. Returns the resulting profile_revision."""

    def record_occupations(self, occupations: Sequence[str]) -> int:
        """Record the occupations the student ticked. Returns the resulting profile_revision."""

    def record_display_name(self, name: str) -> int:
        """Record the student's display name. Returns the resulting profile_revision."""

    def record_personality(self, event: Mapping[str, Any]) -> int:
        """Record a personality result event. Returns the resulting profile_revision."""

    def propose(self, fields: Mapping[str, Any], target_step: str | None, response_id: str) -> Mapping[str, Any]:
        """Ask Product to turn extracted values into a confirmation proposal.

        Returns {proposal_id, fields: [{field_key, label, value, display, attributes?, input}]}, or {} if rejected.
        """

    def request_form(self, field_keys: Sequence[str], target_step: str | None) -> Mapping[str, Any]:
        """Returns {form_id, fields: [...]} for the given field keys."""

    def claim_invitation(self, turn_index: int, trigger: str) -> Mapping[str, Any]:
        """Returns {allowed: bool, invitation_id?, reason?}; Product enforces the invitation frequency rules."""


class NullProfilePort:
    """No Student Profile exists in the runtime yet: nothing is known and nothing is accepted."""

    def snapshot(self) -> Mapping[str, Any]:
        return {}

    def accept(self, fields: Mapping[str, Any]) -> Mapping[str, Any]:
        return {}

    def record_career_groups(self, major_ids: Sequence[str]) -> int:
        return 0

    def record_occupations(self, occupations: Sequence[str]) -> int:
        return 0

    def record_display_name(self, name: str) -> int:
        return 0

    def record_personality(self, event: Mapping[str, Any]) -> int:
        return 0

    def propose(self, fields: Mapping[str, Any], target_step: str | None, response_id: str) -> Mapping[str, Any]:
        return {}

    def request_form(self, field_keys: Sequence[str], target_step: str | None) -> Mapping[str, Any]:
        return {}

    def claim_invitation(self, turn_index: int, trigger: str) -> Mapping[str, Any]:
        return {"allowed": False, "reason": "unavailable"}


def rank_career_groups(major_ids: Sequence[str], limit: int = 3) -> tuple[str, ...]:
    """Clean, dedupe keeping first occurrence, and keep the top ``limit`` (DEC-26: order is the ranking)."""
    cleaned = [m.strip() for m in major_ids if isinstance(m, str) and m.strip()]
    return tuple(dict.fromkeys(cleaned))[:limit]


class InMemoryProfilePort:
    """In-memory student profile with ordered interested_career_groups and revision tracking (DEC-26)."""

    def __init__(self, initial_profile: Mapping[str, Any] | None = None, initial_revision: int = 1):
        self._profile = dict(initial_profile or {})
        self._revision = initial_revision
        self._proposals = 0
        self._forms = 0
        self._invitations: list[int] = []  # turn_index of each granted proactive invitation
        self._dismissed = False
        self.personality_events: list[Mapping[str, Any]] = []

    @property
    def revision(self) -> int:
        return self._revision

    def snapshot(self) -> Mapping[str, Any]:
        return {"profile_revision": self._revision, **self._profile}

    def accept(self, fields: Mapping[str, Any]) -> Mapping[str, Any]:
        return {}

    def record_occupations(self, occupations: Sequence[str]) -> int:
        picked = list(dict.fromkeys(occupations))
        if list(self._profile.get("interested_occupations") or ()) != picked:
            self._profile["interested_occupations"] = picked
            self._revision += 1
        return self._revision

    def record_career_groups(self, major_ids: Sequence[str]) -> int:
        """Rank top 3 career groups, deduplicating preserving order (DEC-26).

        Order is semantic data: changing order increments profile_revision.
        Preserving order does not increment profile_revision.
        """
        deduped = rank_career_groups(major_ids)
        current = tuple(self._profile.get("interested_career_groups") or ())
        if current != deduped:
            self._profile["interested_career_groups"] = list(deduped)
            self._revision += 1
        return self._revision

    def record_display_name(self, name: str) -> int:
        name = name.strip()
        if name and self._profile.get("display_name") != name:
            self._profile["display_name"] = name
            self._revision += 1
        return self._revision

    def record_personality(self, event: Mapping[str, Any]) -> int:
        self.personality_events.append(dict(event))
        self._revision += 1
        return self._revision

    def propose(self, fields: Mapping[str, Any], target_step: str | None, response_id: str) -> Mapping[str, Any]:
        if not fields:
            return {}
        self._proposals += 1
        return {"proposal_id": f"prp_{self._proposals}",
                "fields": [{"field_key": key, "label": key, "value": value, "display": str(value),
                            "input": {"kind": "text"}} for key, value in fields.items()]}

    def request_form(self, field_keys: Sequence[str], target_step: str | None) -> Mapping[str, Any]:
        if not field_keys:
            return {}
        self._forms += 1
        return {"form_id": f"frm_{self._forms}",
                "fields": [{"field_key": key, "label": key, "input": {"kind": "text"}} for key in field_keys]}

    def dismiss_invitation(self) -> None:
        self._dismissed = True

    def claim_invitation(self, turn_index: int, trigger: str) -> Mapping[str, Any]:
        """FR-021: student-requested always; proactive at most twice, turn >= 2, 5+ turns apart, never after dismiss."""
        if trigger != "student_requested":
            if self._dismissed:
                return {"allowed": False, "reason": "dismissed"}
            if turn_index <= 1:
                return {"allowed": False, "reason": "too_early"}
            if len(self._invitations) >= 2:
                return {"allowed": False, "reason": "limit_reached"}
            if self._invitations and turn_index - self._invitations[-1] < 5:
                return {"allowed": False, "reason": "too_soon"}
            self._invitations.append(turn_index)
        return {"allowed": True, "invitation_id": f"inv_{len(self._invitations) or 0}_{turn_index}"}


@dataclass(frozen=True)
class Ports:
    agent: AgentSnapshotV1
    model: ModelPort = UnconfiguredModel()
    model_for: Callable[[str], ModelPort] | None = None  # per node id; debug runs stub model nodes here
    tools: "Toolbox | None" = None
    knowledge: KnowledgePort | None = None
    knowledge_fields: Mapping[str, tuple[MetadataField, ...]] = field(default_factory=dict)
    show_params: KnowledgeShowParams | None = None
    profile: ProfilePort = NullProfilePort()
    agent_context: AgentContext | None = None
    history: Sequence[ChatMessage] = ()
    user_text: str = ""
    # Numbers the student typed (national form), found before the text was redacted: read only by phone_guard (FR-023).
    phones: tuple[str, ...] = ()

    def model_of(self, node_id: str) -> ModelPort:
        return self.model_for(node_id) if self.model_for else self.model
