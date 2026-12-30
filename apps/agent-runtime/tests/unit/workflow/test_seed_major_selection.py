"""The shipped graph: a saved major pick is confirmed by chon_nganh, not read as a new assessment result."""
import pytest

from agent_runtime.sessions.schemas.activity import MajorChoicesBlock, OccupationListBlock
from agent_runtime.tools.kit import Answered, Refused
from agent_runtime.workflow.ports import InMemoryProfilePort
from tests.unit.workflow.test_seed_deep_dive_offer import run_seed


def test_a_saved_pick_is_confirmed_without_calling_the_model():
    saved = {"interested_career_groups": ["Công nghệ thông tin", "Kế toán"]}
    run = run_seed(outcome="selection_made", house="house_i", profile=saved, port=InMemoryProfilePort(saved),
                   sys={"interaction": "select_majors"})
    assert run.status == "completed", run
    assert "occ_lists" in run.path and "agent_pick" not in run.path
    assert "Công nghệ thông tin, Kế toán" in run.blocks[0].content


class Tools:
    """career.suggest_majors answers with a list, or refuses; the agent node offers no tool."""

    def __init__(self, outcome):
        self.outcome, self.calls = outcome, []

    def offer(self, names):
        return ()

    def call(self, name, arguments, *, via="model", **kwargs):
        self.calls.append((name, arguments, via))
        return self.outcome


BLOCK = MajorChoicesBlock(
    block_id="majors", type="major_choices", schema_version=1, title="Chọn ngành", max_select=3,
    items=[{"major_id": "maj_cntt", "name": "Công nghệ thông tin", "summary": "", "ihrd_offered": True,
            "origin": "house", "document_id": "maj_cntt", "revision": 1}])


@pytest.mark.parametrize("outcome,shown", [
    (Answered({"shown": []}, blocks=(BLOCK,)), True),
    (Refused({"error": "catalog_empty"}), False),
])
def test_the_major_list_follows_the_result_explanation(outcome, shown):
    tools = Tools(outcome)
    run = run_seed(outcome="explain_requested", house="house_i", tools=tools)
    assert run.status == "completed", run
    assert tools.calls == [("career.suggest_majors", {"mode": "from_result"}, "node")]
    types = [block.type for block in run.blocks]
    assert ("major_choices" in types) is shown
    assert types[-1] == "suggestions"


LIST = OccupationListBlock(
    block_id="jobs", type="occupation_list", schema_version=1, major_id="maj_cntt", title="Nghề", max_select=10,
    items=[{"occupation_id": "occ_ai", "name": "AI Engineer", "one_liner": "", "document_id": "occ_ai",
            "revision": 1}])


def test_a_saved_pick_is_followed_by_the_occupations_of_the_saved_majors():
    saved = {"interested_career_groups": ["Công nghệ thông tin"]}
    tools = Tools(Answered({"shown": [], "missing_note": ""}, blocks=(LIST,)))
    run = run_seed(outcome="selection_made", house="house_i", profile=saved, port=InMemoryProfilePort(saved),
                   sys={"interaction": "select_majors"}, tools=tools)
    assert run.status == "completed" and run.path[-1] == "pick_saved", run
    assert tools.calls == [("career.list_occupations", {"majors": ["Công nghệ thông tin"]}, "node")]
    assert [block.type for block in run.blocks][1:] == ["occupation_list", "suggestions"]
