"""profile_review: one table of every pending proposal, once per step, before a step that needs the profile."""
import json
from pathlib import Path

from agent_runtime.agent.model import FakeModel
from agent_runtime.sessions.schemas.activity import ContactInviteBlock
from agent_runtime.workflow.effects import AssignConv
from agent_runtime.workflow.expressions import evaluate, parse
from agent_runtime.workflow.nodes.base import RunState
from tests.unit.workflow.helpers import run_node, scope_for, workflow

REVIEWED = {"name": "profile_reviewed_steps", "type": "string_list", "default": []}
NODE = {"id": "rv", "type": "profile_review", "config": {"step": "university_match"}}
PENDING = [
    {"proposal_id": "prp_1", "fields": [
        {"field_key": "entry_level", "label": "Trình độ hiện tại", "value": "thpt_grade_12",
         "display": "Đang học lớp 12", "input": {"kind": "enum"}}]},
    {"proposal_id": "prp_2", "fields": [
        {"field_key": "home_province", "label": "Tỉnh/thành quê quán", "value": "hue", "display": "Huế",
         "input": {"kind": "province"}}]}]


def review(profile, conv=None, state=None):
    wf = workflow([NODE], [], variables=[REVIEWED])
    scope = scope_for(wf, query="học phí bao nhiêu", conv=conv or {"profile_reviewed_steps": []}, profile=profile)
    _, result, scope, _ = run_node(NODE, wf, model=FakeModel(), scope=scope, state=state)
    return result


def test_pending_proposals_become_one_review_block():
    result = review({"pending_proposals": PENDING, "display_name": "Linh"})
    assert result.handle == "shown"
    block = result.blocks[0]
    assert block.type == "profile_review" and block.step == "university_match"
    assert [(i.proposal_id, i.display) for i in block.items] == [("prp_1", "Đang học lớp 12"), ("prp_2", "Huế")]
    assert block.lead.startswith("Linh ơi, trước khi mình gợi ý trường")
    assert AssignConv("profile_reviewed_steps", ["university_match"]) in result.effects
    assert result.output == {"proposal_ids": ["prp_1", "prp_2"], "count": 2}


def test_no_pending_no_block():
    assert review({"pending_proposals": []}).handle == "none"


def test_shown_once_per_step():
    result = review({"pending_proposals": PENDING}, conv={"profile_reviewed_steps": ["university_match"]})
    assert result.handle == "none" and result.blocks == ()


def test_lead_without_a_name_says_ban():
    assert review({"pending_proposals": PENDING}).blocks[0].lead.startswith("Bạn ơi")


def test_custom_lead_is_rendered():
    node = {**NODE, "config": {"step": "report", "lead": "Xem lại nhé {{profile.display_name}}"}}
    wf = workflow([node], [], variables=[REVIEWED])
    scope = scope_for(wf, conv={"profile_reviewed_steps": []},
                      profile={"pending_proposals": PENDING, "display_name": "Linh"})
    _, result, _, _ = run_node(node, wf, model=FakeModel(), scope=scope)
    assert result.blocks[0].lead == "Xem lại nhé Linh"


def test_not_in_the_same_turn_as_a_contact_block():
    invite = ContactInviteBlock(block_id="b1", type="contact_invite", schema_version=1, invitation_id="inv_1",
                              benefit="Tư vấn viên gửi học phí chi tiết")
    result = review({"pending_proposals": PENDING}, state=RunState(blocks_by_node=[("invite", (invite,))]))
    assert result.handle == "none"


SEED = json.loads((Path(__file__).resolve().parents[5] / "infra/local-releases/agent.json").read_text(encoding="utf-8"))
NODES = {n["id"]: (f["id"], n) for f in SEED["workflow"]["flows"] for n in f["nodes"]}


def test_seed_captures_silently_everywhere():
    props = [n for _, n in NODES.values() if n["type"] == "profile_propose"]
    assert {f for f, n in NODES.values() if n["type"] == "profile_propose"} >= {"hoi_dap", "hoc_phi", "viec_lam",
                                                                               "tu_van_nhu_cau", "chao_mung"}
    assert all(n["config"]["silent"] and n["config"]["context"] == "{{sys.last_reply}}" for n in props)


def test_seed_reviews_before_school_and_handoff_steps():
    reviews = {(f, n["config"]["step"]) for f, n in NODES.values() if n["type"] == "profile_review"}
    assert reviews == {("hoi_dap", "university_match"), ("hoc_phi", "university_match"), ("lien_he", "handoff"),
                       ("bai_kham_pha", "career_explore")}
    assert any(v["name"] == "profile_reviewed_steps" and v["type"] == "string_list"
               for v in SEED["workflow"]["variables"])


def test_seed_asks_in_words_only():
    asks = [n for _, n in NODES.values() if n["type"] == "profile_ask" and n["id"] != "ev_ask"]
    assert asks and all(n["config"].get("mode") == "chat" and n["config"].get("max_fields") == 1 for n in asks)
    assert "hd_q" not in NODES and "fee_q" not in NODES and "job_q" not in NODES


def test_seed_thanks_the_student_for_a_confirmed_review():
    _, done = NODES["ev_rv_ok"]
    assert done["config"]["text"] == "Xong rồi nè, mình lưu vào hồ sơ của bạn rồi ✓"
    assert {"ev_ask", "ev_rst", "ev_txt", "ev_q", "ev_form"}.isdisjoint(NODES)


def test_seed_offers_the_counselor_after_a_confirmed_review():
    _, done = NODES["ev_rv_ok"]
    suggestions = next(b for b in done["config"]["blocks"] if b["type"] == "suggestions")
    assert "Gặp tư vấn viên" in suggestions["items"]
    # Contact invitations wait for the deep dive or its decline, even after a profile review.
    assert "ev_rv_inv" not in NODES


def test_seed_invites_to_leave_contact_only_from_the_fourth_turn():
    flows = {f["id"]: f for f in SEED["workflow"]["flows"]}
    for flow, prop, gate, invite in (("hoi_dap", "hd_prop", "hd_gate", "hd_inv"), ("hoc_phi", "fee_prop", "fee_gate", "fee_inv"),
                                     ("viec_lam", "job_prop", "job_gate", "job_inv")):
        _, node = NODES[gate]
        for turn, pending, allowed in ((3, False, False), (4, False, True), (20, True, False)):
            values = {"sys.turn_index": turn, "conv.deep_dive_pending": pending}
            assert evaluate(parse(node["config"]["condition"]), values.get).matched is allowed
        edges = {(e["source"], e["source_handle"]): e["target"] for e in flows[flow]["edges"]}
        assert edges[(prop, "none")] == gate and edges[(prop, "error")] == gate
        assert edges[(gate, "true")] == invite


def test_seed_answers_who_the_bot_is_in_questions_and_answers():
    instructions = SEED["workflow"]["router"]["instructions"]
    assert "hỏi bot là ai, là AI hay người thật thuộc hoi_dap" in instructions
    assert "hoặc hỏi bot là ai" not in instructions


def test_seed_looks_up_scholarships_before_saying_there_is_nothing():
    for node_id in ("agent_fee", "agent_general", "agent_need"):
        assert "học bổng hỗ trợ học phí" in NODES[node_id][1]["config"]["instructions"]


def test_seed_fits_the_draft_body_limit():
    body = json.dumps({"content": SEED, "expected_revision": 0}, ensure_ascii=False, separators=(",", ":")).encode()
    assert len(body) < 256 * 1024
