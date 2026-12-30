"""Adapter between a turn (message or handled interaction) and the workflow engine: scope, ports and plan."""
from dataclasses import replace
from typing import Any

from agent_runtime.agent.model import AssistantMessage
from agent_runtime.agent.prompt import known_profile, pending_profile
from agent_runtime.sessions.schemas.result import PersonalityCardData
from agent_runtime.sessions.schemas.turn import MessageTurnInput, ProfileEventInteraction, SelectMajorsInteraction
from agent_runtime.sessions.schemas.turn_execution import TurnDraft
from agent_runtime.sessions.schemas.workflow import Workflow
from agent_runtime.sessions.services.message_turns import (
    EXPLAIN_REQUEST_TEXT,
    PROFILE_EVENT_ACK_TEXT,
    PROFILE_EVENT_TEXTS,
    SELECTION_ACK_TEXT,
    MessagePlan,
    MessageSnapshot,
    agent_context,
    chat_history,
    explain_fallback,
    interaction_summary,
    plain_text,
)
from agent_runtime.tools.knowledge import KnowledgeShowParams
from agent_runtime.tools.toolbox import settle
from agent_runtime.workflow.budget import Budget
from agent_runtime.workflow.constants import EXPLAIN_OUTCOME, INTERACTION_OUTCOMES
from agent_runtime.workflow.executor import WorkflowRun, run_workflow
from agent_runtime.workflow.flows import RunGraph, compile_chatflow
from agent_runtime.workflow.implicit import implicit_workflow
from agent_runtime.workflow.names import typed_name
from agent_runtime.workflow.phones import find_phones, redact_phones
from agent_runtime.workflow.ports import NullProfilePort, Ports, ProfilePort
from agent_runtime.workflow.scope import Scope
from agent_runtime.workflow.validator import knowledge_base_ids


def _last_reply(history) -> str:
    for message in reversed(chat_history(history)):
        if isinstance(message, AssistantMessage) and message.text:
            return message.text[:500]
    return ""


def interaction_outcome(request, draft) -> str:
    """``sys.interaction_outcome`` of a handled interaction: what the fixed handler just did."""
    if draft.completion is not None:
        return "assessment_completed"
    return INTERACTION_OUTCOMES.get(request.action, "none")


def knowledge_base_ids_of(agent) -> set[str]:
    """Every knowledge base a turn of this agent may read: the knowledge.search binding's and the graph's nodes'."""
    search = agent.tool("knowledge.search")
    ids = {search.params["knowledge_base_id"]} if search and isinstance(search.params.get("knowledge_base_id"),
                                                                        str) else set()
    if agent.workflow is not None:
        ids.update(knowledge_base_ids(agent.workflow.model_dump(mode="json")))
    return ids


def post_handler(chat: MessageSnapshot, draft: TurnDraft) -> MessageSnapshot:
    """The snapshot an interaction's graph sees: the state after the fixed handler ran."""
    return replace(chat, activity=chat.activity.model_copy(update={"state": draft.next_state}))


def _result_of(snapshot: MessageSnapshot) -> dict | None:
    card = snapshot.result_card
    if card is None or snapshot.current_result is None:
        return None
    return {"house_id": card["house"]["house_id"], "career_groups": card["career_groups"],
            "revision": snapshot.current_result[1]}


def _execute(snapshot: MessageSnapshot, *, query: str, interaction: str | None, outcome: str, explain: bool,
             result: dict | None, user_text: str, model, toolbox, knowledge_port,
             profile: ProfilePort | None, emit, should_stop, deadline, clock,
             knowledge_fields: dict | None, reply_required: bool = True,
             profile_overlay: dict[str, Any] | None = None, event: dict[str, Any] | None = None) -> tuple[WorkflowRun, Budget, Workflow | RunGraph]:
    """``mode = agent`` runs the implicit start -> agent -> answer graph, keeping the agent's own fallbacks.

    Returns the run, the Budget it used (its counters feed the trace) and the workflow that ran.
    """
    # FR-023/FR-027: a number the student typed reaches no node, model or trace; only phone_guard may read it.
    phones = find_phones(query) or find_phones(user_text)
    query, user_text = redact_phones(query), redact_phones(user_text)
    agent = snapshot.agent
    implicit = agent.mode == "agent"
    workflow = implicit_workflow(agent) if implicit else compile_chatflow(agent.workflow)
    profile = profile or NullProfilePort()
    activity = snapshot.activity
    sys_values: dict[str, Any] = {
        "query": query, "typed_name": typed_name(query), "interaction": interaction, "interaction_outcome": outcome,
        "turn_index": snapshot.user_turns, "last_reply": _last_reply(snapshot.history),
        "client_blocks": [block.type for block in snapshot.parent.capability_snapshot.supported_blocks],
        "activity_status": activity.state.status if activity else None,
        "event": event}
    profile_values = {**profile.snapshot(), **(profile_overlay or {})}
    scope = Scope(sys=sys_values, conv=snapshot.parent.conv_vars, profile=profile_values, result=result,
                  variables=workflow.variables)
    show = agent.tool("knowledge.show")
    ports = Ports(agent=agent, model=model, tools=toolbox, knowledge=knowledge_port,
                  knowledge_fields=dict(knowledge_fields or {}),
                  show_params=KnowledgeShowParams.model_validate(show.params) if show else None, profile=profile,
                  agent_context=replace(agent_context(snapshot, explain=explain),
                                        known_profile=known_profile(profile_values) or None,
                                        pending_profile=pending_profile(profile_values) or None), history=chat_history(snapshot.history),
                  user_text=user_text, phones=phones)
    budget = Budget(workflow.budget, clock=clock, deadline=deadline)
    run = run_workflow(workflow, scope, ports, budget=budget, on_event=emit, should_stop=should_stop,
                       implicit=implicit, reply_required=reply_required)
    return run, budget, workflow


def run_message_turn(snapshot: MessageSnapshot, request: MessageTurnInput, *, model, toolbox, knowledge_port,
                     knowledge_fields: dict | None = None, profile: ProfilePort | None = None,
                     emit=None, should_stop=None, deadline=None,
                     clock) -> tuple[WorkflowRun, Budget, Workflow | RunGraph]:
    explain = request.explain is not None
    return _execute(snapshot, query="" if explain else request.content.text,
                    interaction="explain_result" if explain else None,
                    outcome=EXPLAIN_OUTCOME if explain else "none", explain=explain, result=_result_of(snapshot),
                    user_text=EXPLAIN_REQUEST_TEXT if explain else request.content.text, model=model,
                    toolbox=toolbox, knowledge_port=knowledge_port, profile=profile,
                    emit=emit, should_stop=should_stop, deadline=deadline, clock=clock,
                    knowledge_fields=knowledge_fields)


def run_event_turn(snapshot: MessageSnapshot, request: ProfileEventInteraction, *, model, toolbox, knowledge_port,
                   knowledge_fields: dict | None = None, profile: ProfilePort | None = None, emit=None,
                   should_stop=None, deadline=None, clock) -> tuple[WorkflowRun, Budget, Workflow | RunGraph]:
    """A profile event: Product already wrote the profile; the graph hears ``sys.event`` and talks on.

    The student typed nothing (``sys.query`` is empty); the model's user turn is the code-owned event text.
    """
    # studio-api forwards the body unchanged, so the echo is usually absent: the revision then comes from the
    # snapshot read after Product's write (cached for the turn, so this is the same read the scope uses).
    revision = request.payload.profile_revision
    if revision is None:
        fresh = (profile or NullProfilePort()).snapshot().get("profile_revision")
        revision = fresh if isinstance(fresh, int) and not isinstance(fresh, bool) else None
    event = {"action": request.action, "fields_written": list(request.payload.fields_written),
             "profile_revision": revision}
    return _execute(snapshot, query="", interaction=request.action, outcome="none", explain=False,
                    result=_result_of(snapshot), user_text=PROFILE_EVENT_TEXTS[request.action], model=model,
                    toolbox=toolbox, knowledge_port=knowledge_port, profile=profile, emit=emit,
                    should_stop=should_stop, deadline=deadline, clock=clock, knowledge_fields=knowledge_fields,
                    event=event)


def run_interaction_turn(chat: MessageSnapshot, request, draft: TurnDraft, *, model, toolbox, knowledge_port,
                         profile: ProfilePort | None = None, emit=None, should_stop=None, deadline=None,
                         clock, knowledge_fields: dict | None = None) -> tuple[WorkflowRun, Budget, Workflow | RunGraph]:
    """The graph sees the state after the fixed handler ran; the handler's own blocks are never its business."""
    post = post_handler(chat, draft)
    result = _result_of(chat)
    if draft.completion is not None:
        card = draft.completion.card
        result = ({"house_id": card.house.house_id, "career_groups": list(card.career_groups),
                   "revision": draft.completion.result_revision} if isinstance(card, PersonalityCardData) else None)
    # sys.query stays empty (the student typed nothing); the model's user turn is the code-owned summary.
    summary = interaction_summary(request.action, display_name=draft.next_state.display_name,
                                  option_id=getattr(getattr(request, "payload", None), "option_id", None))
    return _execute(post, query="", interaction=request.action, outcome=interaction_outcome(request, draft),
                    explain=False, result=result, user_text=summary, model=model,
                    toolbox=toolbox, knowledge_port=knowledge_port, profile=profile, emit=emit, should_stop=should_stop,
                    deadline=deadline, clock=clock, knowledge_fields=knowledge_fields,
                    reply_required=False)  # the handler's own block is the reply


def run_selection_turn(snapshot: MessageSnapshot, request: SelectMajorsInteraction, majors: list[str], *, model,
                       toolbox, knowledge_port, knowledge_fields: dict | None = None,
                       profile: ProfilePort | None = None, emit=None, should_stop=None, deadline=None,
                       clock) -> tuple[WorkflowRun, Budget, Workflow | RunGraph]:
    """A pick from a major_choices block: the profile already holds ``majors``; the graph talks on."""
    # The port's snapshot was cached before the write, so the graph sees the new choice through an overlay.
    return _execute(snapshot, query="", interaction=request.action, outcome=INTERACTION_OUTCOMES[request.action],
                    explain=False, result=_result_of(snapshot),
                    user_text=interaction_summary(request.action, major_ids=majors), model=model,
                    toolbox=toolbox, knowledge_port=knowledge_port, profile=profile, emit=emit,
                    should_stop=should_stop, deadline=deadline, clock=clock, knowledge_fields=knowledge_fields,
                    profile_overlay={"interested_career_groups": majors})


def plan_from_run(snapshot: MessageSnapshot, run: WorkflowRun,
                  request: MessageTurnInput | ProfileEventInteraction | SelectMajorsInteraction,
                  *, handler, persistence) -> MessagePlan:
    """What commit writes for a finished (completed or fallback) run; a cancelled run is never committed.

    A profile event or a major selection never changes an activity: a handoff its graph asks for is dropped
    (flagged in the trace).
    """
    if isinstance(request, SelectMajorsInteraction):
        # The choice is saved: a failed graph still confirms it instead of saying the assistant is busy.
        reply = () if run.fallback is not None else run.blocks
        plan = MessagePlan(reply or (plain_text(SELECTION_ACK_TEXT),))
    elif isinstance(request, ProfileEventInteraction):
        plan = MessagePlan(run.blocks or (plain_text(PROFILE_EVENT_ACK_TEXT),))
    elif request.explain is not None and run.fallback is not None:
        plan = MessagePlan((explain_fallback(snapshot.result_card, snapshot.activity.state.display_name),))
    else:
        plan = settle(snapshot, run.handoff, run.blocks, request, handler=handler, persistence=persistence)
    # mode = agent has no conversation variables: its plan never writes them.
    return replace(plan, conv_vars=None if snapshot.agent.mode == "agent" else run.conv)
