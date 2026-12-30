"""Student Profile over studio-api's internal routes: the runtime reads and proposes, Product owns every write.

One ``HttpProfilePort`` serves one turn: it signs each request for that turn's owner and conversation
(``purpose=student_profile``), reads the snapshot once and caches it, and after the first dependency failure
(network error, timeout, 5xx, unreadable body) behaves like ``NullProfilePort`` for the rest of the turn, so a
slow or down Product costs the turn at most one timeout. Logs name the route and status only: never a profile
value, a phone number or an owner id.
"""
import json
import logging
import time
from collections.abc import Mapping, Sequence
from typing import Any
from urllib.parse import urlencode

import httpx

from agent_runtime.infrastructure.product.delivery import sign_internal_request
from agent_runtime.workflow.ports import NullProfilePort

logger = logging.getLogger(__name__)

TIMEOUT_SECONDS = 2.0
PURPOSE = "student_profile"
_PROFILE = "/api/v1/internal/student-profile"
_CLAIM = "/api/v1/internal/contact-invitations:claim"
INVALID_VALUE = "VAL_INVALID_PROFILE_VALUE"
# Snapshot keys that are not profile fields; field values are flattened next to them (profile.<field_key>).
_META = ("profile_revision", "skipped", "pending_proposal_fields", "pending_proposals", "contact", "personality", "consent")
_NULL = NullProfilePort()


class _Down(Exception):
    """Product failed this turn; every later call answers like NullProfilePort."""


class _Rejected(Exception):
    def __init__(self, status: int, code: str | None):
        super().__init__(status, code)
        self.status, self.code = status, code


class HttpProfilePort:
    def __init__(self, client: httpx.Client, key: bytes, kid: str, *, owner_id: str, conversation_id: str,
                 response_id: str | None = None, clock=time.time):
        self._client, self._key, self._kid, self._clock = client, key, kid, clock
        self._claims = {"owner_id": owner_id, "conversation_id": conversation_id}
        self._response_id = response_id
        self._snapshot: Mapping[str, Any] | None = None
        self._down = False

    @property
    def degraded(self) -> bool:
        return self._down

    def _call(self, method: str, path: str, body: Mapping[str, Any] | None = None,
              query: Mapping[str, str] | None = None) -> Any:
        """The envelope's ``data`` of a 2xx; ``_Rejected`` for a 4xx; ``_Down`` for anything else."""
        if self._down:
            raise _Down()
        target = path + (f"?{urlencode(query)}" if query else "")
        content = b"" if body is None else json.dumps(body, ensure_ascii=False, separators=(",", ":")).encode()
        headers = {"x-internal-caller": "sda-agent-runtime",
                   "x-caller-context": sign_internal_request(
                       self._key, self._kid, purpose=PURPOSE, method=method, target=target, body=content,
                       now=int(self._clock()), claims=self._claims)}
        if body is not None:
            headers["content-type"] = "application/json"
        try:
            response = self._client.request(method, target, content=content or None, headers=headers)
        except httpx.HTTPError as error:
            return self._fail(method, path, type(error).__name__)
        try:
            envelope = response.json()
        except ValueError:
            envelope = None
        if 400 <= response.status_code < 500:
            error = envelope.get("error") if isinstance(envelope, dict) else None
            raise _Rejected(response.status_code, error.get("code") if isinstance(error, dict) else None)
        if (response.status_code >= 300 or not isinstance(envelope, dict) or envelope.get("success") is not True
                or not isinstance(envelope.get("data"), dict)):
            return self._fail(method, path, f"status {response.status_code}")
        return envelope["data"]

    def _fail(self, method: str, path: str, reason: str):
        self._down = True
        logger.warning("student profile unavailable for this turn: %s %s failed (%s)", method, path, reason)
        raise _Down()

    @staticmethod
    def _rejected(method: str, path: str, error: _Rejected) -> None:
        if error.code != INVALID_VALUE:
            logger.warning("student profile request rejected: %s %s -> %s %s", method, path, error.status,
                           error.code or "unknown")

    def _revision(self, method: str, path: str, body: Mapping[str, Any]) -> int:
        try:
            data = self._call(method, path, body)
        except _Down:
            return 0
        except _Rejected as error:
            self._rejected(method, path, error)
            return 0
        revision = data.get("profile_revision")
        return revision if isinstance(revision, int) and not isinstance(revision, bool) else 0

    def snapshot(self) -> Mapping[str, Any]:
        """Read once per turn; a failure is cached as the empty profile too (no retry within the turn)."""
        if self._snapshot is None:
            try:
                self._snapshot = flatten_snapshot(self._call("GET", _PROFILE))
            except _Down:
                self._snapshot = _NULL.snapshot()
            except _Rejected as error:
                self._rejected("GET", _PROFILE, error)
                self._snapshot = _NULL.snapshot()
        return self._snapshot

    def _proposals(self, fields: Sequence[Mapping[str, Any]], target_step: str | None,
                   response_id: str | None) -> Mapping[str, Any]:
        body: dict[str, Any] = {"response_id": response_id or self._response_id, "fields": list(fields)}
        if target_step is not None:
            body["target_step"] = target_step
        try:
            return self._call("POST", _PROFILE + "/proposals", body)
        except _Down:
            return {}
        except _Rejected as error:  # VAL_INVALID_PROFILE_VALUE: the model's value is not a profile value -> none
            self._rejected("POST", _PROFILE + "/proposals", error)
            return {}

    def propose(self, fields: Mapping[str, Any], target_step: str | None, response_id: str) -> Mapping[str, Any]:
        if not fields:
            return {}
        data = self._proposals([{"field_key": key, "value": value} for key, value in fields.items()],
                               target_step, response_id)
        return data if data.get("proposal_id") else {}

    def accept(self, fields: Mapping[str, Any]) -> Mapping[str, Any]:
        """``propose`` for the legacy profile_propose node: the normalized values Product accepted, by field_key."""
        proposal = self.propose(fields, None, self._response_id or "")
        return {item["field_key"]: item.get("value") for item in proposal.get("fields") or ()
                if isinstance(item, Mapping) and isinstance(item.get("field_key"), str)}

    def request_form(self, field_keys: Sequence[str], target_step: str | None) -> Mapping[str, Any]:
        if not field_keys:
            return {}
        data = self._proposals([{"field_key": key} for key in field_keys], target_step, None)
        return data if data.get("form_id") else {}

    def record_career_groups(self, major_ids: Sequence[str]) -> int:
        return self._revision("PUT", _PROFILE + "/career-groups", {"major_ids": list(major_ids)})

    def record_occupations(self, occupations: Sequence[str]) -> int:
        return self._revision("PUT", _PROFILE + "/career-occupations", {"occupation_ids": list(occupations)})

    def record_display_name(self, name: str) -> int:
        return self._revision("PUT", _PROFILE + "/display-name", {"display_name": name})

    def record_personality(self, event: Mapping[str, Any]) -> int:
        return self._revision("PUT", _PROFILE + "/personality", dict(event))

    def claim_invitation(self, turn_index: int, trigger: str) -> Mapping[str, Any]:
        """Any failure is a refusal: the student is never invited on a guess."""
        try:
            data = self._call("POST", _CLAIM, {"turn_index": turn_index, "trigger": trigger})
        except _Down:
            return _NULL.claim_invitation(turn_index, trigger)
        except _Rejected as error:
            self._rejected("POST", _CLAIM, error)
            return _NULL.claim_invitation(turn_index, trigger)
        if data.get("allowed") is True and isinstance(data.get("invitation_id"), str):
            return {"allowed": True, "invitation_id": data["invitation_id"]}
        return {"allowed": False, "reason": data.get("reason") if isinstance(data.get("reason"), str) else "denied"}


def flatten_snapshot(data: Mapping[str, Any]) -> Mapping[str, Any]:
    """Product's ``{profile_revision, fields: {k: v}, skipped, ...}`` -> the flat ``profile.*`` scope.

    Field values sit at the top level (``profile.entry_level``) like the in-memory port and the select_majors
    overlay; the meta keys keep their names. A phone number is never part of the snapshot (Product strips it).
    """
    fields = data.get("fields")
    flat: dict[str, Any] = dict(fields) if isinstance(fields, Mapping) else {
        key: value for key, value in data.items() if key not in _META}
    flat.update({key: data[key] for key in _META if key in data})
    return flat


class HttpProfilePorts:
    """One shared connection pool; ``for_turn`` builds the per-turn port bound to that turn's verified caller."""

    def __init__(self, base_url: str, key: bytes, kid: str, *, client: httpx.Client | None = None, clock=time.time):
        self._key, self._kid, self._clock = key, kid, clock
        # trust_env=False: studio-api is on the internal network; never route it through an outbound proxy.
        self._client = client or httpx.Client(base_url=base_url, timeout=TIMEOUT_SECONDS, trust_env=False)

    def for_turn(self, owner_id: str, conversation_id: str, response_id: str | None = None) -> HttpProfilePort:
        return HttpProfilePort(self._client, self._key, self._kid, owner_id=owner_id,
                               conversation_id=conversation_id, response_id=response_id, clock=self._clock)
