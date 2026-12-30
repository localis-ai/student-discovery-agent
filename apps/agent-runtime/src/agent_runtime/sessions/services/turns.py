"""Turn orchestration: begin UoW, engine/agent work outside transactions, guarded commit UoW."""
import logging
import time
from collections.abc import Callable
from dataclasses import replace
from datetime import UTC, datetime
from functools import partial
from time import monotonic_ns
from typing import Literal

from agent_runtime.agent.loop import TextDelta, ToolCallStarted
from agent_runtime.agent.model import ModelPort, UnconfiguredModel
from agent_runtime.career.catalog import profile_after_selection
from agent_runtime.infrastructure.auth.caller import VerifiedCaller
from agent_runtime.infrastructure.diagnostics import log_unexpected
from agent_runtime.sessions.errors import RuntimeSessionError
from agent_runtime.sessions.schemas.common import ServiceResponse
from agent_runtime.sessions.schemas.release import AgentSnapshotV1
from agent_runtime.sessions.schemas.responses import TurnResponse
from agent_runtime.sessions.schemas.result import PersonalityCardData
from agent_runtime.sessions.schemas.turn import (
    ConversationTurnInput,
    MessageTurnInput,
    SelectMajorsInteraction,
    SelectOccupationsInteraction,
    SetNameInteraction,
    ViewOccupationInteraction,
)
from agent_runtime.sessions.schemas.turn_execution import TurnDraft
from agent_runtime.sessions.schemas.workflow import Workflow
from agent_runtime.sessions.services.chatflow_turns import (
    knowledge_base_ids_of,
    plan_from_run,
    post_handler,
    run_event_turn,
    run_interaction_turn,
    run_message_turn,
    run_selection_turn,
)
from agent_runtime.sessions.services.message_turns import (
    OCCUPATION_GONE_TEXT,
    OCCUPATIONS_SAVED_TEXT,
    SELECTION_ACK_TEXT,
    MessagePlan,
    MessageSnapshot,
    known_display_name,
    plain_text,
)
from agent_runtime.sessions.services.responses import ResponseService
from agent_runtime.sessions.services.turn_handlers import TurnHandler
from agent_runtime.sessions.services.turn_input import is_profile_event, runs_as_message
from agent_runtime.sessions.services.turn_store import Begun, TurnCancelled, TurnStore
from agent_runtime.sessions.trace import describe_metadata, emit_trace
from agent_runtime.tools.kit import Answered, TurnWorld
from agent_runtime.tools.knowledge import KnowledgePort
from agent_runtime.tools.toolbox import Toolbox, open_turn
from agent_runtime.workflow.budget import Budget
from agent_runtime.workflow.executor import WorkflowRun
from agent_runtime.workflow.flows import RunGraph
from agent_runtime.workflow.ports import ProfilePort
from agent_runtime.workflow.trace import Redaction, build_trace

__all__ = ["CANCEL_POLL_SECONDS", "Begun", "StreamEvent", "TurnCancelled", "TurnService", "describe_response",
           "describe_turn"]

logger = logging.getLogger(__name__)

TRACE_ACTION = "conversation.turn"

CANCEL_POLL_SECONDS = 0.5
StreamEvent = tuple[Literal["delta"], str] | tuple[Literal["tool_call"], str]


def describe_turn(response: ServiceResponse) -> dict:
    """A replayed Response's identifiers and revisions; result_id is set once the activity completed."""
    data = response.data
    activity = data.get("activity") or {}
    return {"conversation_id": data["conversation_id"], "activity_id": activity.get("id"),
            "result_id": (activity.get("result") or {}).get("result_id"),
            "before_revision": data["revision"], "after_revision": data["revision"],
            "experience_release_id": None, "algorithm_profile": activity.get("algorithm_profile")}


def describe_response(subject: tuple[Begun, TurnResponse]) -> dict:
    """A terminal Response's identifiers; the release is the activity's pinned one captured at begin."""
    begun, response = subject
    activity = response.activity or begun.response.activity
    release = getattr(begun.snapshot, "release", None)
    return {"conversation_id": response.conversation_id, "activity_id": activity.id if activity else None,
            "result_id": activity.result.result_id if activity and activity.result else None,
            "before_revision": begun.response.revision, "after_revision": response.revision,
            "experience_release_id": release.release_id if release else None,
            "algorithm_profile": activity.algorithm_profile if activity else None}


class TurnService:
    def __init__(self, store: TurnStore, handler: TurnHandler, *, models: Callable[[str], ModelPort] | None = None,
                 responses: ResponseService | None = None, knowledge: KnowledgePort | None = None,
                 trace_sink=None, clock=time.monotonic, profile: ProfilePort | None = None,
                 profiles: Callable[[str, str, str], ProfilePort] | None = None):
        self.store = store
        self.profile = profile  # one port for every turn (tests, local); ``profiles`` wins when set
        self.profiles = profiles  # (owner_id, conversation_id, response_id) -> a port bound to that turn
        self.handler = handler
        self.models = models or (lambda provider: UnconfiguredModel())
        # Cancel polling reads the same rows the store writes.
        self.responses = responses or ResponseService(store.uow, clock=store.access.clock)
        self.knowledge = knowledge
        self.trace_sink = trace_sink
        self._clock = clock

    def begin(self, caller: VerifiedCaller, conversation_id: str,
              request: ConversationTurnInput) -> ServiceResponse | Begun:
        """Traces rejections and replays here; a begun turn is traced once, by ``finish``."""
        start = monotonic_ns()
        try:
            begun = self.store.begin(caller, conversation_id, request)
        except Exception:
            emit_trace(self.trace_sink, TRACE_ACTION, "failure", {}, start)
            raise
        if isinstance(begun, ServiceResponse):
            emit_trace(self.trace_sink, TRACE_ACTION, "replayed", describe_metadata(describe_turn, begun), start)
            return begun
        return replace(begun, started_ns=start)

    def submit(self, caller: VerifiedCaller, conversation_id: str, request: ConversationTurnInput) -> ServiceResponse:
        """JSON mode: begin + finish (each traces its own outcome); a finished same-key Response replays."""
        begun = self.begin(caller, conversation_id, request)
        if isinstance(begun, ServiceResponse):
            return begun
        return ServiceResponse(status=200, data=self.finish(caller, begun).model_dump(mode="json"))

    def finish(self, caller: VerifiedCaller, begun: Begun,
               on_event: Callable[[StreamEvent], None] | None = None) -> TurnResponse:
        """Never raises after begin: every outcome is a terminal Response, traced exactly once."""
        observed: dict = {}  # agent metadata of this turn; validated apart so a bad item never drops the identifiers
        response = self._settle(caller, begun, on_event, observed)
        metadata = describe_metadata(describe_response, (begun, response)) | describe_metadata(dict, observed)
        emit_trace(self.trace_sink, TRACE_ACTION, "failure" if response.status == "failed" else "success",
                   metadata, begun.started_ns)
        return response

    def _settle(self, caller: VerifiedCaller, begun: Begun, on_event, observed: dict) -> TurnResponse:
        try:
            return self._run(caller, begun, on_event, observed)
        except TurnCancelled:
            return self.responses.read_model(caller, begun.response.id)
        except RuntimeSessionError as error:
            return self.store.fail(begun, error.code)
        except Exception as error:  # a bug in a turn (chatflow, tools, engine): the Response says INTERNAL_ERROR
            log_unexpected(logger, "turn failed", error)
            return self.store.fail(begun, "INTERNAL_ERROR")

    def _should_stop(self, caller: VerifiedCaller, response_id: str) -> Callable[[], bool]:
        """At most one status read per CANCEL_POLL_SECONDS."""
        last = [self._clock()]

        def check() -> bool:
            if self._clock() - last[0] < CANCEL_POLL_SECONDS:
                return False
            last[0] = self._clock()
            return self.responses.is_finished(caller, response_id)
        return check

    def _read_fields(self, knowledge_base_id: str) -> dict:
        """No knowledge error may fail a turn: unreadable fields degrade to none."""
        if self.knowledge is None:
            return {}
        try:
            return self.knowledge.fields([knowledge_base_id])
        except Exception as error:
            logger.warning("knowledge fields unavailable: %s", type(error).__name__)
            return {}

    def _fields(self, agent: AgentSnapshotV1) -> dict:
        """Metadata fields of every knowledge base this turn may read: once, outside any session transaction."""
        merged: dict = {}
        for kb_id in sorted(knowledge_base_ids_of(agent)):
            merged.update(self._read_fields(kb_id))
        return merged

    def _emitter(self, on_event):
        if on_event is None:
            return None

        def emit(event):
            if isinstance(event, TextDelta):
                on_event(("delta", event.text))
            elif isinstance(event, ToolCallStarted):
                on_event(("tool_call", event.name))
        return emit

    def _observe(self, observed: dict, run: WorkflowRun, used: Budget, workflow: Workflow | RunGraph,
                 snapshot: MessageSnapshot,
                 response_id: str, toolbox: Toolbox, *, activity_conflict: bool = False) -> None:
        observed.update(agent_steps=run.agent_steps, input_tokens=run.usage.input_tokens,
                        output_tokens=run.usage.output_tokens, fallback=run.fallback is not None,
                        fallback_reason=run.fallback)
        observed["response_id"] = response_id
        try:  # a trace that cannot be built is dropped; it never fails the turn
            # Redacted for production: no student text, rendered prompt or profile value reaches the stored trace.
            observed["workflow"] = build_trace(
                run, redaction=Redaction("production", {variable.name: variable for variable in workflow.variables}),
                agent_release_id=snapshot.parent.agent_snapshot.release_id,
                content_hash=snapshot.agent_content_hash, mode=snapshot.agent.mode, budget=used,
                activity_conflict=activity_conflict, flow_of=getattr(workflow, "flow_of", None))
        except Exception as error:
            logger.warning("workflow trace dropped: %s", type(error).__name__)
        searches = (*toolbox.trace(), *run.knowledge)[:8]
        if searches:
            observed["knowledge"] = searches

    def _profile_for(self, caller: VerifiedCaller, begun: Begun) -> ProfilePort | None:
        """This turn's profile port: owner from the verified caller context, never from the request or the model."""
        if self.profiles is None:
            return self.profile
        try:
            return self.profiles(caller.owner_id, begun.response.conversation_id, begun.response.id)
        except Exception as error:  # a port that cannot be built is no profile, never a failed turn
            logger.warning("student profile port unavailable: %s", type(error).__name__)
            return None

    def _run(self, caller: VerifiedCaller, begun: Begun, on_event, observed: dict) -> TurnResponse:
        request, snapshot = begun.request, begun.snapshot
        profile = self._profile_for(caller, begun)
        if not runs_as_message(request):
            # begin returns a snapshot only for supported interactions.
            draft = self.handler.prepare(snapshot, request)  # a rejected interaction raises here; no graph runs
            if begun.chatflow is None:  # mode = agent: a button press never calls the model
                response = self.store.commit(caller, begun, draft)
            else:
                response = self._run_interaction(caller, begun, draft, on_event, observed, profile)
            self._record_projections(begun, request, draft, response, profile)
            return response
        if isinstance(request, SelectOccupationsInteraction):
            return self._pick_occupations(caller, begun, profile)
        if isinstance(request, ViewOccupationInteraction):
            return self._open_occupation(caller, begun, profile)
        selected = None
        if isinstance(request, SelectMajorsInteraction):
            selected = self._save_selection(request, snapshot, profile)
            if snapshot.agent.mode == "agent":  # a button press never calls the model
                return self.store.commit_message(caller, begun, MessagePlan((plain_text(SELECTION_ACK_TEXT),)))
        if profile is not None:  # the cached per-turn read; an assessment start offers the saved name (FR-PRF-10)
            snapshot = replace(snapshot, profile_display_name=known_display_name(profile.snapshot()))
        agent = snapshot.agent
        if agent.model:
            observed["provider"] = agent.model.provider
        model = self.models(agent.model.provider) if agent.model else UnconfiguredModel()
        deadline = self._clock() + agent.limits.turn_timeout_ms / 1000  # field reads count against the turn budget
        fields = self._fields(agent)
        toolbox = open_turn(TurnWorld(snapshot, self.knowledge, fields, profile))
        # A profile event (Product already wrote the profile) runs like a message: no activity, sys.event set.
        run_turn = run_event_turn if is_profile_event(request) else run_message_turn
        if selected is not None:
            run_turn = partial(run_selection_turn, majors=selected)
        run, used, workflow = run_turn(
            snapshot, request, model=model, toolbox=toolbox, knowledge_port=self.knowledge, knowledge_fields=fields,
            profile=profile, emit=self._emitter(on_event),
            should_stop=self._should_stop(caller, begun.response.id), deadline=deadline, clock=self._clock)
        self._observe(observed, run, used, workflow, snapshot, begun.response.id, toolbox,
                      activity_conflict=not isinstance(request, MessageTurnInput) and run.handoff is not None)
        if run.status == "cancelled":
            raise TurnCancelled()
        plan = plan_from_run(snapshot, run, request, handler=self.handler, persistence=self.store.persistence)
        return self.store.commit_message(caller, begun, plan)

    def _pick_occupations(self, caller: VerifiedCaller, begun: Begun, profile: ProfilePort | None) -> TurnResponse:
        """Save the ticked occupations; a fixed reply, no graph and no model."""
        current = profile.snapshot().get("interested_occupations") if profile else None
        names = profile_after_selection(begun.snapshot.pressed_block, begun.request.payload.occupation_ids,
                                        current or (), key="occupation_id")
        if profile is not None and not profile.record_occupations(names):
            raise RuntimeSessionError(503, "SERVICE_UNAVAILABLE")
        reply = plain_text(OCCUPATIONS_SAVED_TEXT.format(names=", ".join(names)))
        return self.store.commit_message(caller, begun, MessagePlan((reply,)))

    def _open_occupation(self, caller: VerifiedCaller, begun: Begun, profile: ProfilePort | None) -> TurnResponse:
        """Open a card through the same tool the agent uses, so both show the same catalog revision; no model."""
        snapshot = begun.snapshot
        toolbox = open_turn(TurnWorld(snapshot, self.knowledge, self._fields(snapshot.agent), profile))
        outcome = toolbox.call("career.show_occupation", {"occupation": begun.request.payload.occupation_id},
                               via="node")
        blocks = outcome.blocks if isinstance(outcome, Answered) else None
        plan = MessagePlan(tuple(blocks) if blocks else (plain_text(OCCUPATION_GONE_TEXT),))
        return self.store.commit_message(caller, begun, plan)

    @staticmethod
    def _save_selection(request: SelectMajorsInteraction, snapshot: MessageSnapshot,
                        profile: ProfilePort | None) -> list[str]:
        """Write the pick to the profile before anything answers it; a pick the profile refused fails the turn.

        Without a configured profile there is nothing to write: the pick is still recorded on the message.
        """
        current = profile.snapshot().get("interested_career_groups") if profile else None
        majors = profile_after_selection(snapshot.latest_blocks["major_choices"], request.payload.major_ids,
                                         current or ())
        if profile is not None and not profile.record_career_groups(majors):
            raise RuntimeSessionError(503, "SERVICE_UNAVAILABLE")
        return majors

    def _record_projections(self, begun: Begun, request, draft: TurnDraft, response: TurnResponse,
                            profile: ProfilePort | None) -> None:
        """Project the committed handler outcome into the profile (display name, personality validity).

        Best-effort like the selection projection: the turn is already durable, a failure is logged (no values)
        and Product's own reads stay the source of truth.
        """
        if profile is None or response.status != "completed":
            return
        if draft.completion is not None and not isinstance(draft.completion.card, PersonalityCardData):
            return
        if isinstance(request, SetNameInteraction) and draft.next_state.display_name:
            self._project("display name", lambda: profile.record_display_name(draft.next_state.display_name))
        completed_at = (response.completed_at or datetime.now(UTC)).isoformat()
        bundle = draft.completion
        if bundle is not None:
            card = bundle.card
            self._project("personality", lambda: profile.record_personality({
                "result_id": bundle.result_id, "result_revision": bundle.result_revision, "status": "valid",
                "house_id": card.house.house_id, "house_name": card.house.name,
                "strengths": list(card.strengths), "completed_at": completed_at}))
        previous = begun.snapshot.activity.state.current_result_id
        if previous is not None and previous != draft.next_state.current_result_id:
            revision = begun.snapshot.next_result_revision - 1  # the result the handler replaced
            self._project("personality", lambda: profile.record_personality({
                "result_id": previous, "result_revision": revision, "status": "invalidated",
                "completed_at": completed_at}))

    @staticmethod
    def _project(what: str, call: Callable[[], object]) -> None:
        try:
            call()
        except Exception as error:
            logger.warning("profile projection of %s failed: %s", what, type(error).__name__)

    def _run_interaction(self, caller: VerifiedCaller, begun: Begun, draft: TurnDraft, on_event,
                         observed: dict, profile: ProfilePort | None) -> TurnResponse:
        """Handler first, then the graph over the post-handler state; both land in the handler's one commit.

        A handoff the graph asks for is dropped (the handler already moved the activity) and only flagged in the
        trace; the graph contributes its blocks (before the handler's block) and its conversation variables.
        """
        chat = begun.chatflow
        agent = chat.agent
        if agent.model:
            observed["provider"] = agent.model.provider
        model = self.models(agent.model.provider) if agent.model else UnconfiguredModel()
        deadline = self._clock() + agent.limits.turn_timeout_ms / 1000
        fields = self._fields(agent)
        toolbox = open_turn(TurnWorld(post_handler(chat, draft), self.knowledge, fields, profile))
        run, used, workflow = run_interaction_turn(
            chat, begun.request, draft, model=model, toolbox=toolbox, knowledge_port=self.knowledge,
            profile=profile, emit=self._emitter(on_event),
            should_stop=self._should_stop(caller, begun.response.id), deadline=deadline, clock=self._clock,
            knowledge_fields=fields)
        self._observe(observed, run, used, workflow, chat, begun.response.id, toolbox,
                      activity_conflict=run.handoff is not None)
        if run.status == "cancelled":
            raise TurnCancelled()
        return self.store.commit(caller, begun, draft, lead_blocks=run.blocks, conv_vars=run.conv)
