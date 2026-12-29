"""Execute the shipped graph: deep-dive consent precedes contact invitations."""
import json
from dataclasses import replace
from datetime import date
from pathlib import Path

import pytest

from agent_runtime.agent.model import FakeModel, ModelReply
from agent_runtime.agent.prompt import AgentContext
from agent_runtime.sessions.schemas.release import AgentSnapshotV1
from agent_runtime.tools.kit import Refused
from agent_runtime.workflow.executor import run_workflow
from agent_runtime.workflow.expressions import evaluate, parse
from agent_runtime.workflow.flows import compile_chatflow
from agent_runtime.workflow.ports import InMemoryProfilePort
from tests.unit.workflow.helpers import budget_for, ports_for, scope_for
from tests.unit.workflow.test_contact_invite import CONSENT
from tests.unit.workflow.test_profile_review import PENDING

SEED = json.loads((Path(__file__).resolve().parents[5] / "infra/local-releases/agent.json").read_text(encoding="utf-8"))


class ExplanationTools:
    def offer(self, names):
        return ()

    def call(self, name, arguments, *, via="model", **kwargs):
        return Refused({"error": "catalog_empty"})  # no catalog here: the major list is simply left out


def run_seed(query="", *, outcome="none", house="house_r", status="completed", port=None, profile=None, tools=None,
             event=None, conv=None, flow=None, turn=20, sys=None):
    snapshot = AgentSnapshotV1.model_validate(SEED)
    graph = compile_chatflow(snapshot.workflow)
    if flow is not None:
        graph = replace(graph, entry=next(f.entry for f in snapshot.workflow.flows if f.id == flow))
    scope = scope_for(graph, query=query, outcome=outcome, result={"house_id": house} if house else None,
                      profile=profile, conv=conv, sys={"activity_status": status, "turn_index": turn, "event": event, **(sys or {})})
    return run_workflow(graph, scope, ports_for(snapshot=snapshot, profile=port or InMemoryProfilePort(),
                                               tools=tools or ExplanationTools(),
                                               agent_context=AgentContext(today=date(2026, 12, 15)),
                                               model=FakeModel(ModelReply(text="Giải thích kết quả."),
                                                               ModelReply(text="{}"))),
                        budget=budget_for(graph), reply_required=False)


def labels(run):
    return [item.label for block in run.blocks if block.type == "suggestions" for item in block.items]


@pytest.mark.parametrize("profile", [{}, {"pending_proposals": PENDING}])
def test_primary_explanation_offers_both_choices_without_claiming_contact(profile):
    port = InMemoryProfilePort()
    run = run_seed(outcome="explain_requested", profile=profile, port=port)
    assert run.status == "completed", run
    assert {"Làm thêm 9 câu", "Để lúc khác"} <= set(labels(run))
    assert any("sơ bộ" in getattr(block, "content", "") for block in run.blocks)
    assert not any(block.type == "contact_invite" for block in run.blocks)
    assert port.claim_invitation(20, "assessment_completed")["allowed"]
    assert ("kp_rv" in run.path)
    if profile:
        assert any(block.type == "profile_review" for block in run.blocks)


@pytest.mark.parametrize("house", [f"house_{h}" for h in "riasec"])
def test_accept_routes_before_broad_assessment_flow_and_resolves_top_house(house):
    class Tools:
        def __init__(self):
            self.calls = []

        def call(self, name, arguments, *, via):
            from agent_runtime.tools.assessment import StartArguments
            from agent_runtime.tools.kit import HandedOff, Handoff
            self.calls.append((name, arguments, via))
            return HandedOff(Handoff(name, StartArguments.model_validate(arguments), {"activity_id": "deep_1"}))

    tools = Tools()
    offered = run_seed(outcome="explain_requested", house=house)
    run = run_seed("Làm thêm 9 câu", house=house, tools=tools, conv=offered.conv)
    assert run.status == "completed", run
    assert tools.calls == [("assessment.start", {"experience_id": f"exp_riasec_deep_{house}"}, "node")]
    assert run.path[-1] == "ks_opened"
    assert run.handoff is not None and run.handoff.result["activity_id"] == "deep_1"
    assert run.conv.get("deep_dive_pending") is True
    assert not labels(run)


@pytest.mark.parametrize("decline", [True, False])
@pytest.mark.parametrize("dismissed", [True, False])
def test_decline_or_deep_completion_invites_contact_through_the_claim_gate(decline, dismissed):
    port = InMemoryProfilePort()
    if dismissed:
        port.dismiss_invitation()
    run = run_seed("Để lúc khác" if decline else "", outcome="none" if decline else "assessment_completed",
                   house="house_r" if decline else None, port=port)
    assert run.status == "completed", run
    assert any(block.type == "contact_invite" for block in run.blocks) is (not dismissed)
    assert "Làm thêm 9 câu" not in labels(run)
    assert "kp_done" not in run.path
    assert any(record.type == "contact_invite" for record in run.records)


def test_deep_nonfinal_answer_stays_silent():
    run = run_seed(outcome="answer_recorded", house=None, status="in_progress")
    assert run.status == "completed" and not run.blocks


def test_deep_result_cannot_repeat_the_primary_explanation_offer():
    run = run_seed(outcome="explain_requested", house=None)
    assert "kp_explain" not in run.path and not labels(run)


def test_confirming_primary_profile_review_does_not_claim_contact_before_deep_decision():
    port = InMemoryProfilePort()
    run = run_seed(event={"action": "confirm_profile_review"}, conv={"profile_reviewed_steps": ["career_explore"]},
                   port=port)
    assert run.status == "completed", run
    assert "ev_rv_ok" in run.path
    assert not any(block.type == "contact_invite" for block in run.blocks)
    assert port.claim_invitation(20, "assessment_completed")["allowed"]


@pytest.mark.parametrize("flow,query", [
    ("hoc_phi", "Học phí các trường"), ("viec_lam", "Cơ hội việc làm"), ("hoi_dap", "Trường nào có ngành CNTT?"),
])
@pytest.mark.parametrize("status", ["completed", "in_progress"])
def test_automatic_contact_stays_blocked_after_offer_and_during_deep(flow, query, status):
    offered = run_seed(outcome="explain_requested")
    port = InMemoryProfilePort()
    run = run_seed(query, flow=flow, conv=offered.conv, status=status, port=port)
    assert run.status == "completed", run
    assert not any(block.type == "contact_invite" for block in run.blocks)
    assert port.claim_invitation(20, "fee_answered")["allowed"]


@pytest.mark.parametrize("decline", [True, False])
@pytest.mark.parametrize("flow", ["hoc_phi", "viec_lam", "hoi_dap"])
def test_automatic_contact_resumes_after_decline_or_deep_completion(decline, flow):
    offered = run_seed(outcome="explain_requested")
    port = InMemoryProfilePort()
    decided = run_seed("Để lúc khác" if decline else "", outcome="none" if decline else "assessment_completed",
                       house="house_r" if decline else None, conv=offered.conv, port=port)
    assert decided.status == "completed", decided
    assert any(block.type == "contact_invite" for block in decided.blocks)
    run = run_seed("Học phí và việc làm", flow=flow, conv=decided.conv, port=port, turn=26)
    assert run.status == "completed", run
    assert any(block.type == "contact_invite" for block in run.blocks)


@pytest.mark.parametrize("status", ["completed", "in_progress"])
def test_student_requested_contact_is_preserved_while_deep_pending(status):
    offered = run_seed(outcome="explain_requested")
    run = run_seed("Gặp tư vấn viên", flow="lien_he", conv=offered.conv, status=status, profile={"consent": CONSENT})
    assert run.status == "completed", run
    assert any(block.type == "contact_form" for block in run.blocks)


@pytest.mark.parametrize("flow", ["hoc_phi", "viec_lam", "hoi_dap"])
@pytest.mark.parametrize("turn,allowed", [(3, False), (4, True)])
def test_no_offer_keeps_existing_automatic_invitation_timing(flow, turn, allowed):
    run = run_seed("Học phí và việc làm", flow=flow, turn=turn)
    assert run.status == "completed", run
    assert any(block.type == "contact_invite" for block in run.blocks) is allowed


@pytest.mark.parametrize("query,status,house", [
    ("Làm thêm 9 câu", "in_progress", "house_r"),
    ("Để lúc khác", "collecting_name", "house_r"),
    ("Làm thêm 9 câu", "completed", None),
    ("học phí bao nhiêu", "completed", "house_r"),
])
def test_offer_flow_does_not_capture_ineligible_or_unrelated_messages(query, status, house):
    snapshot = AgentSnapshotV1.model_validate(SEED)
    graph = compile_chatflow(snapshot.workflow)
    scope = scope_for(graph, query=query, result={"house_id": house} if house else None,
                      sys={"activity_status": status})
    flow = next(f for f in snapshot.workflow.flows if f.id == "bai_kham_pha")
    assert not evaluate(parse(flow.trigger), scope.get).matched


def test_all_deep_profiles_are_shipped_and_llm_is_told_not_to_start_them():
    experiences = next(t for t in SEED["tools"] if t["name"] == "assessment.start")["params"]["experiences"]
    assert {f"exp_riasec_deep_house_{h}" for h in "riasec"} <= {e["experience_id"] for e in experiences}
    assert all(e["algorithm_profile"] == "riasec.deepdive.mean.v1" for e in experiences if "deep" in e["experience_id"])
    assert "riasec.deepdive.mean.v1" in SEED["allowed_activity_profiles"]
    picker = next(n for f in SEED["workflow"]["flows"] for n in f["nodes"] if n["id"] == "agent_pick")
    assert "exp_riasec_deep_" in picker["config"]["instructions"]


def test_confirming_the_review_while_the_offer_is_open_offers_the_deep_dive_again():
    run = run_seed(event={"action": "confirm_profile_review"}, conv={"profile_reviewed_steps": ["career_explore"],
                                                                      "deep_dive_pending": True})
    assert run.status == "completed", run
    assert "ev_rv_ok_offer" in run.path and "ev_rv_ok" not in run.path
    assert "Làm thêm 9 câu" in labels(run) and "Để lúc khác" in labels(run)
    assert not any(block.type == "contact_invite" for block in run.blocks)


def test_a_deep_dive_that_failed_to_open_stops_blocking_the_contact_invite():
    flow = next(f for f in SEED["workflow"]["flows"] if f["id"] == "bai_kham_pha")
    nodes = {n["id"]: n for n in flow["nodes"]}
    error_edge = next(e for e in flow["edges"] if e["source"] == "ks_open" and e["source_handle"] == "error")
    cleared = nodes[error_edge["target"]]
    assert cleared["type"] == "assign"
    assert cleared["config"]["assignments"] == [{"variable": "conv.deep_dive_pending", "operation": "set", "value": False}]
    assert any(e["source"] == cleared["id"] and e["target"] == "ks_open_err" for e in flow["edges"])
