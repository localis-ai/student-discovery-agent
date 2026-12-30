"""Turn begin (in-progress Response) and guarded commit. Engine/agent work happens between the two transactions."""
from collections.abc import Mapping
from dataclasses import dataclass, field, replace
from datetime import timedelta
from time import monotonic_ns
from typing import Any
from uuid import uuid4

from agent_runtime.infrastructure.auth.caller import VerifiedCaller
from agent_runtime.sessions.errors import RuntimeSessionError
from agent_runtime.sessions.repositories.activities import ActivityRepository
from agent_runtime.sessions.repositories.messages import MessageRepository
from agent_runtime.sessions.repositories.responses import ResponseRepository
from agent_runtime.sessions.repositories.results import ResultRepository
from agent_runtime.sessions.repositories.snapshots import SnapshotRepository
from agent_runtime.sessions.schemas.activity import (
    CommitPatch,
    ContactFormBlock,
    NewMessage,
    StoredInteraction,
    TypedBlock,
)
from agent_runtime.sessions.schemas.common import ServiceResponse
from agent_runtime.sessions.schemas.conversation import ConversationRecord
from agent_runtime.sessions.schemas.release import AgentSnapshotV1
from agent_runtime.sessions.schemas.responses import ActivitySummary, ResponseError, ResponseOutput, TurnResponse
from agent_runtime.sessions.schemas.turn import (
    CATALOG_ACTIONS,
    ConversationTurnInput,
    ConversationTurnResult,
    MessageTurnInput,
    ProfileEventInteraction,
    SelectMajorsInteraction,
    SelectOccupationsInteraction,
    SupportedInteraction,
    ViewOccupationInteraction,
)
from agent_runtime.sessions.schemas.turn_execution import TurnDraft, TurnSnapshot
from agent_runtime.sessions.services.access import AccessPolicy
from agent_runtime.sessions.services.activity import ActivityPersistence
from agent_runtime.sessions.services.blocks import project_blocks
from agent_runtime.sessions.services.conversations import ConversationService
from agent_runtime.sessions.services.interaction_kinds import is_supported
from agent_runtime.sessions.services.message_turns import (
    PROFILE_EVENT_TEXTS,
    MessagePlan,
    MessageSnapshot,
    check_explain,
    check_occupation_press,
    check_selection,
)
from agent_runtime.sessions.services.results import is_current_result
from agent_runtime.sessions.services.turn_input import runs_as_message, turn_fingerprint
from agent_runtime.sessions.services.turn_response import finalize_turn
from agent_runtime.workflow.phones import redact_phones

OPEN_STATES = {"collecting_name", "in_progress"}


class TurnCancelled(Exception):
    """The response left in_progress (cancelled or abandoned) before this commit."""


@dataclass(frozen=True)
class Begun:
    response: TurnResponse
    request: ConversationTurnInput
    snapshot: TurnSnapshot | MessageSnapshot
    fingerprint: str
    owner_id: str
    started_ns: int = field(default_factory=monotonic_ns)  # trace latency spans begin..terminal state
    chatflow: MessageSnapshot | None = None  # only for an interaction of a chatflow conversation


def _stale_after(agent: AgentSnapshotV1) -> timedelta:
    """An in-progress row older than the agent's turn budget + 30s belongs to a dead process."""
    return timedelta(milliseconds=agent.limits.turn_timeout_ms) + timedelta(seconds=30)


def _without_prefill(blocks: tuple[TypedBlock, ...]) -> tuple[TypedBlock, ...]:
    """A phone typed in chat only rides back on the live response's contact_form (FR-023): never stored."""
    return tuple(block.model_copy(update={"prefill_phone": None})
                 if isinstance(block, ContactFormBlock) and block.prefill_phone is not None else block
                 for block in blocks)


def _storable(response: TurnResponse) -> TurnResponse:
    if response.output is None:
        return response
    return response.model_copy(update={"output": response.output.model_copy(
        update={"blocks": _without_prefill(response.output.blocks)})})


def completed(pending: TurnResponse, result: ConversationTurnResult, now) -> TurnResponse:
    return pending.model_copy(update={
        "status": "completed", "revision": result.revision, "completed_at": now,
        "output": ResponseOutput(message_id=result.message_id, blocks=result.blocks),
        "activity": ActivitySummary.from_view(result.activity) if result.activity else None})


class TurnStore:
    def __init__(self, uow, activity_persistence: ActivityPersistence, conversations: ConversationService, *,
                 clock=None):
        self.uow = uow
        self.persistence = activity_persistence
        self.conversations = conversations
        self.access = AccessPolicy(clock=clock)
        self.activities = ActivityRepository()
        self.snapshots = SnapshotRepository()
        self.results = ResultRepository()
        self.responses = ResponseRepository()
        self.messages = MessageRepository()

    def _lock_and_replay(self, session, caller, conversation_id, request, fingerprint):
        # Owner + lifecycle win before any stored content can be replayed.
        parent = self.access.lock_open(session, caller, conversation_id, write=True)
        # A dead process's row becomes failed TURN_ABANDONED first, so a same-key retry replays that outcome.
        if self.responses.active(session, parent.id) is not None:
            agent = AgentSnapshotV1.model_validate(self.snapshots.get(session, parent.agent_snapshot).content)
            self.responses.expire_stale(session, parent.id, now=self.access.clock.now(session),
                                        older_than=_stale_after(agent))
        replay = self.responses.find_by_key(session, caller.owner_id, parent.id, request.idempotency_key,
                                            request_hash=fingerprint)
        if replay is not None and replay.status == "in_progress":
            raise RuntimeSessionError(409, "TURN_IN_PROGRESS", {"response_id": replay.id})
        return parent, (ServiceResponse(status=200, data=replay.model_dump(mode="json"), replayed=True)
                        if replay is not None else None)

    def _conflict(self, session, parent: ConversationRecord, resource_kind: str, expected: int, actual: int):
        """Readable snapshots built under the same parent lock that observed the conflict."""
        view = self.conversations.view_in_session(session, parent)
        return RuntimeSessionError(409, "REVISION_CONFLICT", {
            "kind": "revision_conflict", "resource_kind": resource_kind, "expected_revision": expected,
            "actual_revision": actual, "conversation": view.model_dump(mode="json"),
            "activity": view.active_activity.model_dump(mode="json") if view.active_activity else None})

    def begin(self, caller: VerifiedCaller, conversation_id: str,
              request: ConversationTurnInput) -> ServiceResponse | Begun:
        """Tx#1: guards, then an in_progress Response row; a finished same-key Response replays."""
        fingerprint = turn_fingerprint(request)
        with self.uow.begin() as session:
            parent, replay = self._lock_and_replay(session, caller, conversation_id, request, fingerprint)
            if replay is not None:
                return replay
            if parent.revision != request.expected_revision:
                raise self._conflict(session, parent, "conversation", request.expected_revision, parent.revision)
            snapshot = self._snapshot(session, parent, request)
            now = self.access.clock.now(session)
            running = self.responses.active(session, parent.id)
            if running is not None:
                raise RuntimeSessionError(409, "TURN_IN_PROGRESS", {"response_id": running.id})
            if isinstance(request, SelectMajorsInteraction):
                check_selection(snapshot, request)
            if isinstance(request, SelectOccupationsInteraction | ViewOccupationInteraction):
                snapshot = self._with_pressed_block(session, snapshot, request)
            if isinstance(request, MessageTurnInput):  # a profile event has no text and no activity to check
                if request.explain is not None:
                    check_explain(snapshot, request.explain)
                elif len(request.content.text) > snapshot.agent.limits.max_input_chars:
                    raise RuntimeSessionError(422, "INVALID_INPUT")
            view = self.conversations.view_in_session(session, parent)
            response = TurnResponse(id=f"resp_{uuid4().hex}", conversation_id=parent.id, status="in_progress",
                revision=parent.revision, input_message_id=uuid4().hex, created_at=now,
                activity=ActivitySummary.from_view(view.active_activity) if view.active_activity else None)
            self.responses.insert(session, response=response, owner_id=caller.owner_id,
                idempotency_key=request.idempotency_key, request_hash=fingerprint, base_revision=parent.revision)
            chatflow = None if runs_as_message(request) else self._chatflow_snapshot(session, parent)
            return Begun(response, request, snapshot, fingerprint, caller.owner_id, chatflow=chatflow)

    def _chatflow_snapshot(self, session, parent: ConversationRecord) -> MessageSnapshot | None:
        """An interaction of a chatflow conversation also runs the graph, so it needs the message-turn view."""
        release = self.snapshots.get(session, parent.agent_snapshot)
        if AgentSnapshotV1.model_validate(release.content).mode != "chatflow":
            return None
        return self._message_snapshot(session, parent)

    def _snapshot(self, session, parent: ConversationRecord,
                  request: ConversationTurnInput) -> TurnSnapshot | MessageSnapshot:
        if runs_as_message(request):
            return self._message_snapshot(session, parent)
        activity = self.activities.get(session, parent.id, request.activity_id)
        if activity is None:
            raise RuntimeSessionError(404, "RESOURCE_NOT_FOUND")
        if parent.active_activity_id != activity.id:
            raise RuntimeSessionError(422, "INVALID_ACTIVITY_TRANSITION")
        # Absent optional guard stays absent: the server still captures and rechecks the revision at commit.
        if request.expected_activity_revision is not None and request.expected_activity_revision != activity.revision:
            raise self._conflict(session, parent, "activity", request.expected_activity_revision,
                                 activity.revision)
        if activity.state.status not in OPEN_STATES or not is_supported(request):
            raise RuntimeSessionError(422, "INVALID_ACTIVITY_TRANSITION")
        release = self.snapshots.get(session, activity.experience_snapshot)
        return TurnSnapshot(parent=parent, activity=activity, release=release,
                            next_result_revision=self.results.latest_revision(session, activity.id) + 1)

    def _lock_running(self, session, caller: VerifiedCaller, begun: Begun) -> ConversationRecord:
        """Tx#2 guard: under the parent lock (shared with cancel) the Response must still be in_progress."""
        parent = self.access.lock_open(session, caller, begun.response.conversation_id, write=True)
        row = self.responses.get(session, begun.response.id, owner_id=caller.owner_id, for_update=True)
        if row is None or row.status != "in_progress":
            raise TurnCancelled()
        return parent

    def commit(self, caller: VerifiedCaller, begun: Begun, draft: TurnDraft, *,
               lead_blocks: tuple[TypedBlock, ...] = (), conv_vars: Mapping[str, Any] | None = None) -> TurnResponse:
        """One atomic write of the handler's draft, a chatflow graph's lead-in blocks and its conversation variables."""
        request: SupportedInteraction = begun.request
        snapshot: TurnSnapshot = begun.snapshot
        with self.uow.begin() as session:
            parent = self._lock_running(session, caller, begun)
            if parent.revision != snapshot.parent.revision:
                raise self._conflict(session, parent, "conversation", snapshot.parent.revision, parent.revision)
            current = self.activities.get(session, parent.id, snapshot.activity.id)
            if current is None or parent.active_activity_id != current.id or current.revision != snapshot.activity.revision:
                raise self._conflict(session, parent, "activity", snapshot.activity.revision,
                                     current.revision if current else snapshot.activity.revision)
            release = self.snapshots.get(session, current.experience_snapshot)
            if (current.experience_snapshot != snapshot.activity.experience_snapshot
                    or release.content_hash != snapshot.release.content_hash
                    or self.results.latest_revision(session, current.id) + 1 != snapshot.next_result_revision):
                raise RuntimeSessionError(500, "INTERNAL_ERROR")
            now = self.access.check_open(session, caller, parent)
            finalized = finalize_turn(snapshot, request, draft, now,
                                      input_message_id=begun.response.input_message_id, lead_blocks=lead_blocks)
            try:
                self.persistence.apply_patch(session, caller, parent, current, finalized.patch, now=now)
            except RuntimeSessionError as error:
                # Shared validation reports caller-supplied patches as 400; here the patch is server-owned.
                if error.status == 400:
                    raise RuntimeSessionError(500, "INTERNAL_ERROR") from None
                raise
            if conv_vars is not None and dict(conv_vars) != parent.conv_vars:
                self.conversations.conversations.save_conv_vars(session, parent.id, parent.owner_id, dict(conv_vars))
            done = completed(begun.response, finalized.result, now)
            self.responses.finish(session, done)
        return done

    def _with_pressed_block(self, session, snapshot: MessageSnapshot, request) -> MessageSnapshot:
        conversation_id = snapshot.parent.id
        block = self.messages.find_block(session, conversation_id, {"block_id": request.payload.block_id})
        latest = None
        if block is not None and block["type"] == "occupation_list":
            latest = self.messages.find_block(session, conversation_id,
                                              {"type": "occupation_list", "major_id": block["major_id"]})
        check_occupation_press(block, latest, request)
        return replace(snapshot, pressed_block=block)

    def _latest_blocks(self, session, conversation_id: str) -> dict:
        found = {kind: self.messages.latest_block(session, conversation_id, kind)
                 for kind in ("personality_card", "major_choices")}
        return {kind: block for kind, block in found.items() if block is not None}

    def _message_snapshot(self, session, parent: ConversationRecord) -> MessageSnapshot:
        agent_release = self.snapshots.get(session, parent.agent_snapshot)
        agent = AgentSnapshotV1.model_validate(agent_release.content)
        activity = release = card = current = None
        next_result_revision = 1
        if parent.active_activity_id is not None:
            activity = self.activities.get(session, parent.id, parent.active_activity_id)
            if activity is None:
                raise RuntimeSessionError(500, "INTERNAL_ERROR")
            release = self.snapshots.get(session, activity.experience_snapshot)
            next_result_revision = self.results.latest_revision(session, activity.id) + 1
            if activity.state.current_result_id is not None:
                result = self.results.get(session, activity.id, activity.state.current_result_id)
                if not is_current_result(parent, activity, result):
                    raise RuntimeSessionError(500, "INTERNAL_ERROR")
                if activity.state.type != "personality_deep_dive":
                    card = result.card_projection.model_dump(mode="json")
                    current = (result.result_id, result.result_revision)
        limit = agent.limits.history_messages
        history = tuple(self.messages.recent(session, parent.id, limit)) if limit else ()
        return MessageSnapshot(parent=parent, agent=agent, activity=activity, release=release, result_card=card,
                               history=history, next_result_revision=next_result_revision,
                               today=self.access.clock.now(session).date(), current_result=current,
                               agent_content_hash=agent_release.content_hash,
                               user_turns=self.messages.count_user(session, parent.id),
                               latest_blocks=self._latest_blocks(session, parent.id))

    def commit_message(self, caller: VerifiedCaller, begun: Begun, plan: MessagePlan) -> TurnResponse:
        """One atomic write: user + assistant messages, the planned activity change and the completed Response.

        A profile event stores only its code-owned event text as the user message: never its payload. A major
        selection stores the chosen ids. Neither changes an activity.
        """
        request: ConversationTurnInput = begun.request
        snapshot: MessageSnapshot = begun.snapshot
        with self.uow.begin() as session:
            parent = self._lock_running(session, caller, begun)
            # Every activity change bumps the parent revision, so it alone guards the captured state.
            if parent.revision != snapshot.parent.revision:
                raise self._conflict(session, parent, "conversation", snapshot.parent.revision, parent.revision)
            turn_id = uuid4().hex
            event = isinstance(request, ProfileEventInteraction)
            selection = getattr(request, "action", None) in CATALOG_ACTIONS  # a press on a catalog block
            explain = None if event or selection else request.explain
            text = interaction = None
            if event:
                text = PROFILE_EVENT_TEXTS[request.action]
            elif selection:
                payload = request.payload
                viewed = getattr(payload, "occupation_id", None)
                interaction = StoredInteraction(
                    action=request.action, question_id=None, option_id=None,
                    major_ids=getattr(payload, "major_ids", None),
                    occupation_ids=(viewed,) if viewed else getattr(payload, "occupation_ids", None))
            elif explain is not None:
                interaction = StoredInteraction(
                    activity_id=explain.activity_id, action="explain_result", question_id=None, option_id=None,
                    result_id=explain.result_id, result_revision=explain.result_revision)
            else:
                text = redact_phones(request.content.text)
            user = NewMessage(message_id=begun.response.input_message_id, turn_id=turn_id, role="user", blocks=(),
                              text=text, interaction=interaction)
            assistant = NewMessage(message_id=uuid4().hex, turn_id=turn_id, role="assistant",
                                   blocks=_without_prefill(plan.blocks))
            if plan.draft is not None and not (event or selection):
                current = self.activities.get(session, parent.id, snapshot.activity.id)
                if current is None or current.revision != snapshot.activity.revision:
                    raise RuntimeSessionError(500, "INTERNAL_ERROR")
                now = self.access.check_open(session, caller, parent)
                self.persistence.apply_patch(session, caller, parent, current, CommitPatch(
                    request_input=request.model_dump(mode="json", exclude_unset=True), activity_id=current.id,
                    expected_activity_revision=current.revision, next_state=plan.draft.next_state,
                    append_messages=(user, assistant), new_result=None, invalidate_result_ids=(),
                    response_data={}), now=now)
                parent = parent.model_copy(update={"revision": parent.revision + 1,
                                                   "display_name": plan.draft.next_state.display_name})
            else:
                if plan.start is not None and not (event or selection):
                    start = plan.start
                    _, parent, now = self.persistence.insert_activity(session, caller, parent, start.release,
                        start.experience_id, start.algorithm_profile, activity_id=start.activity_id)
                else:
                    now = self.access.check_open(session, caller, parent)
                    parent = parent.model_copy(update={"revision": parent.revision + 1})
                    self.conversations.conversations.save(session, parent)
                self.messages.append(session, parent.id, parent.revision, (user, assistant), now)
            if plan.conv_vars is not None and dict(plan.conv_vars) != parent.conv_vars:
                self.conversations.conversations.save_conv_vars(session, parent.id, parent.owner_id,
                                                                dict(plan.conv_vars))
            view = self.conversations.view_in_session(session, parent)
            result = ConversationTurnResult(conversation_id=parent.id, revision=parent.revision, turn_id=turn_id,
                message_id=assistant.message_id, committed_at=now, activity=view.active_activity,
                blocks=project_blocks(plan.blocks, parent.capability_snapshot))
            done = completed(begun.response, result, now)
            # Stored (replay, GET /responses, history) without the prefill; this live response still carries it.
            self.responses.finish(session, _storable(done))
        return done

    def fail(self, begun: Begun, code: str) -> TurnResponse:
        """Small transaction after a post-begin error; nothing else was written."""
        with self.uow.begin() as session:
            now = self.access.clock.now(session)
            failed = begun.response.model_copy(update={"status": "failed", "error": ResponseError(code=code),
                                                       "completed_at": now})
            if not self.responses.finish(session, failed):  # cancelled or abandoned first: report that state
                return self.responses.get(session, begun.response.id, owner_id=begun.owner_id) or failed
        return failed
