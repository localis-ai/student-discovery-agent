"""career.suggest_majors through the Toolbox, over the catalog files shipped in infra/local-releases/catalog."""
from pathlib import Path
from types import SimpleNamespace

import pytest

from agent_runtime.career.catalog import parse_majors
from agent_runtime.knowledge.schemas import KnowledgeDocument, KnowledgeUnavailable
from agent_runtime.tools.kit import Answered, Refused, TurnWorld
from agent_runtime.tools.toolbox import Toolbox, check
from agent_runtime.workflow.ports import InMemoryProfilePort
from tests.unit.workflow.helpers import agent as demo_agent

CATALOG = Path(__file__).resolve().parents[5] / "infra/local-releases/catalog"
LISTS = {"parent_ids", "aliases", "house_ids", "related_major_ids"}


def document(path: Path) -> KnowledgeDocument:
    _, front, body = path.read_text(encoding="utf-8").split("---\n", 2)
    metadata = dict(line.split(": ", 1) for line in front.strip().splitlines())
    for name in LISTS & set(metadata):
        metadata[name] = metadata[name].split(";")
    return KnowledgeDocument(document_id=path.stem, revision=1, title=metadata["display_name"], body=body.strip(),
                             metadata=metadata)


DOCUMENTS = tuple(document(path) for path in sorted(CATALOG.glob("*.md")))


class Port:
    def __init__(self, documents=DOCUMENTS):
        self.found = documents

    def documents(self, kb_id):
        return self.found


def agent():
    binding = {"name": "career.suggest_majors", "version": 1,
               "params": {"catalog_knowledge_base_id": "catalog", "max_items": 2}}
    return demo_agent(tools=[binding])


def box(*, house="house_i", saved=(), blocks=None, port=None, card=True):
    latest = dict(blocks or {})
    if card and house:
        latest["personality_card"] = {"type": "personality_card", "data": {"house": {"house_id": house}}}
    view = SimpleNamespace(agent=agent(), activity=None, result_card=None, latest_blocks=latest)
    profile = InMemoryProfilePort({"interested_career_groups": list(saved)} if saved else {})
    return Toolbox(TurnWorld(view, knowledge=port or Port(), profile=profile))


def suggest(toolbox, **arguments):
    return toolbox.call("career.suggest_majors", arguments)


def listed(outcome):
    assert isinstance(outcome, Answered), outcome
    (block,) = outcome.blocks
    return block, [item.major_id for item in block.items]


def test_every_major_of_the_shipped_catalog_is_read_with_a_summary():
    majors = parse_majors(DOCUMENTS)
    assert len(majors) == 10 and all(major.summary for major in majors)


def test_from_result_lists_the_majors_of_the_house():
    block, ids = listed(suggest(box(), mode="from_result"))
    assert ids == ["maj_cntt", "maj_cnsh"]
    assert block.max_select == 3 and block.selected_ids == () and block.seen_ids == tuple(ids)


def test_from_result_without_a_result_shows_no_list():
    assert suggest(box(house=None), mode="from_result") == Refused({"error": "no_personality_result"})


def test_more_skips_what_an_earlier_turn_offered_then_runs_out():
    first, _ = listed(suggest(box(), mode="from_result"))
    seen = list(first.seen_ids)
    while True:
        outcome = suggest(box(blocks={"major_choices": {"seen_ids": seen}}), mode="more")
        if isinstance(outcome, Refused):
            break
        block, ids = listed(outcome)
        assert ids and not set(ids) & set(seen)
        assert all(item.ihrd_offered for item in block.items)
        seen = list(block.seen_ids)
    assert outcome == Refused({"error": "no_more_candidates"})


def test_saved_majors_are_listed_preselected_and_their_saved_spelling_is_replaced():
    block, ids = listed(suggest(box(saved=["CNTT", "Du lịch"]), mode="from_result"))
    assert ids == ["maj_cntt", "maj_cnsh"]
    assert block.items[0].origin == "chosen" and block.selected_ids == ("maj_cntt",)
    assert block.replaces == ("CNTT",)


def test_an_excluded_major_is_not_offered():
    _, ids = listed(suggest(box(), mode="from_result", exclude_major_ids=["maj_cntt"]))
    assert ids == ["maj_cnsh"]


@pytest.mark.parametrize("query", ["CNTT", "cong nghe thong tin", "Mình muốn học ngành Công nghệ thông tin"])
def test_a_named_major_is_found_by_name_or_alias(query):
    _, ids = listed(suggest(box(house=None), mode="by_name", query=query))
    assert ids == ["maj_cntt"]


def test_a_major_the_catalog_lacks_shows_nothing():
    assert suggest(box(), mode="by_name", query="Y đa khoa") == Refused({"error": "major_not_in_catalog"})


def test_a_major_ihrd_does_not_run_is_marked_and_comes_with_its_related_major():
    block, ids = listed(suggest(box(), mode="by_name", query="Kiến trúc"))
    assert ids == ["maj_kientruc", "maj_ktxd"]
    assert [item.ihrd_offered for item in block.items] == [False, True]


def test_an_unreadable_or_empty_catalog_is_said_so():
    down = Port(KnowledgeUnavailable("dependency_down"))
    assert suggest(box(port=down), mode="from_result") == Refused({"error": "knowledge_unavailable"})
    assert suggest(box(port=Port(())), mode="from_result") == Refused({"error": "catalog_empty"})


def test_release_check_needs_a_catalog_knowledge_base():
    ports = SimpleNamespace(kb_fields=lambda kb_id: None)
    assert [issue.code for issue in check(agent(), ports)] == ["knowledge_base_not_found"]
    ports = SimpleNamespace(kb_fields=lambda kb_id: frozenset({"entry_type"}))
    assert [issue.code for issue in check(agent(), ports)] == ["field_not_found"]


def occupation_box(*, saved_majors=(), saved_jobs=()):
    bindings = [{"name": name, "version": 1, "params": {"catalog_knowledge_base_id": "catalog"}}
                for name in ("career.list_occupations", "career.show_occupation")]
    view = SimpleNamespace(agent=demo_agent(tools=bindings), activity=None, result_card=None, latest_blocks={})
    profile = InMemoryProfilePort({"interested_career_groups": list(saved_majors),
                                   "interested_occupations": list(saved_jobs)})
    return Toolbox(TurnWorld(view, knowledge=Port(), profile=profile))


def test_the_saved_majors_each_get_a_list_and_a_major_without_jobs_is_named():
    outcome = occupation_box(saved_majors=["Công nghệ thông tin", "Kiến trúc"], saved_jobs=["AI Engineer"]).call(
        "career.list_occupations", {})
    assert isinstance(outcome, Answered), outcome
    (block,) = outcome.blocks
    assert block.major_id == "maj_cntt" and len(block.items) == 6 and block.selected_ids == ("occ_ai_engineer",)
    niches = next(item.niches for item in block.items if item.occupation_id == "occ_ai_engineer")
    assert [niche.niche_id for niche in niches] == ["nic_computer_vision", "nic_nlp_llm"]
    assert "Kiến trúc" in outcome.result["missing_note"]


@pytest.mark.parametrize("arguments,error", [
    ({"majors": ["Kiến trúc"]}, "no_occupation_for_major"), ({"majors": ["Phi công"]}, "major_not_in_catalog"),
    ({}, "no_major_chosen")])
def test_nothing_to_list_is_an_error(arguments, error):
    outcome = occupation_box().call("career.list_occupations", arguments)
    assert isinstance(outcome, Refused) and outcome.error["error"] == error


@pytest.mark.parametrize("query", ["occ_ai_engineer", "AI Engineer", "kỹ sư AI"])
def test_the_card_holds_the_catalog_content(query):
    outcome = occupation_box().call("career.show_occupation", {"occupation": query})
    assert isinstance(outcome, Answered), outcome
    (block,) = outcome.blocks
    assert block.title == "AI Engineer" and block.parents == ("Công nghệ thông tin",) and block.notice
    assert [section.key for section in block.sections] == ["what", "daily", "skills", "study", "trends", "examples"]
    assert len(block.niches) == 2


def test_a_niche_card_names_its_occupation_and_an_unknown_job_has_none():
    (block,) = occupation_box().call("career.show_occupation", {"occupation": "Computer Vision"}).blocks
    assert block.parents == ("AI Engineer",) and block.niches == ()
    refused = occupation_box().call("career.show_occupation", {"occupation": "Phi công"})
    assert isinstance(refused, Refused) and refused.error["error"] == "occupation_not_in_catalog"


def propose_box(**saved):
    binding = {"name": "career.propose_interest", "version": 1, "params": {"catalog_knowledge_base_id": "catalog"}}
    view = SimpleNamespace(agent=demo_agent(tools=[binding]), activity=None, result_card=None, latest_blocks={})
    profile = InMemoryProfilePort(dict(saved))
    return Toolbox(TurnWorld(view, knowledge=Port(), profile=profile)), profile


def test_what_the_student_says_becomes_a_proposal_that_keeps_the_saved_values():
    toolbox, profile = propose_box(interested_occupations=["Data Engineer"])
    outcome = toolbox.call("career.propose_interest", {"occupations": ["kỹ sư AI"], "majors": ["CNTT"]})
    assert isinstance(outcome, Answered), outcome
    (block,) = outcome.blocks
    assert block.type == "profile_confirmation"
    assert {item.field_key: item.value for item in block.fields} == {
        "interested_career_groups": ["Công nghệ thông tin"],
        "interested_occupations": ["AI Engineer", "Data Engineer"]}
    assert profile.snapshot()["interested_occupations"] == ["Data Engineer"]  # nothing is written


@pytest.mark.parametrize("arguments,error", [
    ({"occupations": ["Phi công"]}, "occupation_not_in_catalog"), ({"majors": ["Hàng không"]}, "major_not_in_catalog"),
    ({"occupations": ["Data Engineer"]}, "already_saved")])
def test_nothing_is_proposed_for_an_unknown_or_saved_value(arguments, error):
    toolbox, _ = propose_box(interested_occupations=["Data Engineer"])
    outcome = toolbox.call("career.propose_interest", arguments)
    assert isinstance(outcome, Refused) and outcome.error["error"] == error
