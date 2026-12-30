import json
from pathlib import Path
from types import SimpleNamespace

import pytest

from agent_runtime.agent.validation import AgentSnapshotValidator
from agent_runtime.evaluations.services.validator import calculate_content_hash
from agent_runtime.sessions.errors import RuntimeSessionError

SEED = json.loads((Path(__file__).resolve().parents[5] / "infra/local-releases/agent.json").read_text(encoding="utf-8"))
ADVISORY_FIELDS = ("major", "province", "enterprise", "internship_support", "university", "entry_level")


class Bases:
    def __init__(self, found=None, error=None):
        self.found, self.error = found or {}, error

    def base_fields(self, kb_ids):
        if self.error:
            raise self.error
        return {kb: fields for kb, fields in self.found.items() if kb in kb_ids}


class Experiences:
    def __init__(self, known=("exp_riasec", *(f"exp_riasec_deep_house_{h}" for h in "riasec")), error=None):
        self.known, self.error = known, error

    def resolve_active_experience(self, environment, experience_id, algorithm_profile):
        if self.error:
            raise self.error
        if experience_id not in self.known:
            raise RuntimeSessionError(422, "EXPERIENCE_NOT_CONFIGURED")
        return SimpleNamespace(definition_schema_version="3.0" if "deep" in experience_id else "2.0")


def kb_of(content):
    tool = next(t for t in content["tools"] if t["name"] == "knowledge.search")
    return tool["params"]["knowledge_base_id"]


def catalog_kb_of(content):
    tool = next(t for t in content["tools"] if t["name"] == "career.suggest_majors")
    return tool["params"]["catalog_knowledge_base_id"]


def start_experience(content):
    tool = next(t for t in content["tools"] if t["name"] == "assessment.start")
    return tool["params"]["experiences"][0]["experience_id"]


def validator(bases=None, experiences=None):
    fields = frozenset({"school", "major", "doc_type", *ADVISORY_FIELDS})
    found = {kb_of(SEED): fields, catalog_kb_of(SEED): frozenset({"entry_type", "entry_id"})}
    return AgentSnapshotValidator(bases if bases is not None else Bases(found),
                                  experiences or Experiences(), "demo")


def test_seed_config_is_valid_and_hash_matches():
    result = validator().validate(SEED)
    assert result.valid, result.issues
    assert result.content_hash == calculate_content_hash(SEED)


def tool_of(content, name):
    return next(t for t in content["tools"] if t["name"] == name)


ADVISORY_LABELS = ("Ngành", "Địa phương", "Doanh nghiệp", "Hỗ trợ thực tập", "Trường", "Đối tượng đầu vào")


def with_advisory(content):
    """The seed (prod v29) ships without DEC-27 filters; build a copy that uses them."""
    content = json.loads(json.dumps(content))
    tool_of(content, "knowledge.search")["params"]["auto_filter_fields"] = list(ADVISORY_FIELDS)
    content["tools"] = [t for t in content["tools"] if t["name"] != "knowledge.show"]
    content["tools"].append({"name": "knowledge.show", "version": 1, "params": {"display": [
        {"field": f, "label": label} for f, label in zip(ADVISORY_FIELDS, ADVISORY_LABELS, strict=True)]}})
    return content


def test_advisory_filters_and_display_validate_against_the_knowledge_base():
    result = validator().validate(with_advisory(SEED))
    assert result.valid, result.issues


def test_advisory_field_missing_from_the_knowledge_base_is_reported():
    bases = Bases({kb_of(SEED): frozenset({"school", "major", "doc_type"}),
                   catalog_kb_of(SEED): frozenset({"entry_type", "entry_id"})})
    issues = validator(bases=bases).validate(with_advisory(SEED)).issues
    missing = {i.path.split(".params.")[1] for i in issues if i.code == "field_not_found"}
    assert "auto_filter_fields[1]" in missing and "display[1].field" in missing, issues


@pytest.mark.parametrize("patch,path,code", [
    (lambda c: c.pop("greeting_text"), "greeting_text", "missing"),
    (lambda c: c["model"].update(temperature=5), "model.temperature", "less_than_equal"),
    (lambda c: c["persona"].update(system_prompt="Chào {{ten}}"), "persona.system_prompt", "unknown_placeholder"),
    (lambda c: c["tools"].append({"name": "web.browse", "version": 1}), f"tools[{len(SEED['tools'])}]", "tool_not_declared"),
])
def test_schema_problems_map_to_field_paths(patch, path, code):
    content = json.loads(json.dumps(SEED))
    patch(content)
    issues = validator().validate(content).issues
    assert any(i.path == path and i.code == code for i in issues), issues
    assert all(i.message for i in issues)


def test_unknown_knowledge_base_and_experience_are_reported_together():
    content = json.loads(json.dumps(SEED))
    result = validator(bases=Bases({}), experiences=Experiences(())).validate(content)
    assert any(i.code == "knowledge_base_not_found" for i in result.issues), result.issues
    assert any(i.code == "experience_not_configured" for i in result.issues), result.issues
    assert result.valid is False


def test_unknown_auto_filter_field_and_display_field_are_reported():
    content = with_advisory(SEED)
    search = next(t for t in content["tools"] if t["name"] == "knowledge.search")
    search["params"]["auto_filter_fields"] = ["school", "ghost"]
    tool_of(content, "knowledge.show")["params"]["display"] = [
        {"field": "major", "label": "Ngành"}, {"field": "source_url", "label": "Nguồn"},
        {"field": "title", "label": "Tên"}]
    issues = validator().validate(content).issues
    paths = {(i.path.split(".params.")[1], i.code) for i in issues}
    assert paths == {("auto_filter_fields[1]", "field_not_found"), ("display[2].field", "field_not_found")}, issues


def test_non_object_content_is_one_root_issue():
    result = validator().validate(["x"])
    assert not result.valid and result.issues[0].path == ""


def test_knowledge_database_failure_is_a_service_error_not_a_pass(caplog):
    with caplog.at_level("ERROR"), pytest.raises(RuntimeSessionError) as error:
        validator(bases=Bases(error=OSError("postgresql://user:secret@db/kb down"))).validate(SEED)
    assert error.value.status == 503
    assert "OSError" in caplog.text
    assert "secret" not in caplog.text and "postgresql" not in caplog.text


def test_release_source_outage_is_a_service_error_not_an_issue():
    down = Experiences(error=RuntimeSessionError(502, "PRODUCT_UNAVAILABLE"))
    with pytest.raises(RuntimeSessionError) as error:
        validator(experiences=down).validate(SEED)
    assert error.value.status == 503


def _issues(patch):
    content = json.loads(json.dumps(SEED))
    patch(content)
    return validator().validate(content).issues


def _vietnamese(issue):
    return any(ch in issue.message for ch in "ăâêôơưđáàảãạéèíóòúùýÁÀ") and "must" not in issue.message


def test_schema_value_errors_have_specific_codes_and_vietnamese_messages():
    cases = [
        (lambda c: c["model"].update(ref="nope/some-model"), "model.ref", "unsupported_provider"),
        (lambda c: c["tools"].append({"name": "web.browse", "version": 1}), f"tools[{len(SEED['tools'])}]",
         "tool_not_declared"),
        (lambda c: c["persona"].update(system_prompt="Chào {{ten}}"), "persona.system_prompt", "unknown_placeholder"),
        (lambda c: c["persona"].update(system_prompt="Chào {{ten"), "persona.system_prompt", "malformed_placeholder"),
    ]
    for patch, path, code in cases:
        matches = [i for i in _issues(patch) if i.path == path and i.code == code]
        assert matches, (code, _issues(patch))
        assert _vietnamese(matches[0]), matches[0]
    unknown = next(i for i in _issues(cases[2][0]) if i.code == "unknown_placeholder")
    assert "ten" in unknown.message


def test_whole_snapshot_rules_point_at_the_field_to_fix():
    def show_only(c):
        c["tools"] = [t for t in c["tools"] if t["name"] not in ("knowledge.search", "knowledge.show")]
        c["tools"].append({"name": "knowledge.show", "version": 1, "params": {"max_cards": 1,
                          "display": [{"field": "source_url", "label": "Nguồn"}]}})

    def slow_model(c):
        c["model"].update(timeout_ms=30000, max_retries=2)
        c["limits"].update(turn_timeout_ms=1000)

    start = next(i for i, t in enumerate(SEED["tools"]) if t["name"] == "assessment.start")
    cases = [
        (show_only, "tools", "show_requires_search"),
        (slow_model, "model.timeout_ms", "timeout_exceeds_turn"),
        (lambda c: c["tools"].append(c["tools"][0]), "tools", "duplicate_tool"),
        (lambda c: c.update(allowed_activity_profiles=["other.profile"]),
         f"tools[{start}].params.experiences", "profile_not_allowed"),
    ]
    for patch, path, code in cases:
        issues = _issues(patch)
        assert any(i.path == path and i.code == code and _vietnamese(i) for i in issues), (code, issues)


def test_every_issue_message_is_vietnamese_never_english_fallback():
    def break_all(c):
        c["tools"].append(c["tools"][0])
        c["allowed_activity_profiles"] = []
    for issue in _issues(break_all):
        assert issue.message and "must" not in issue.message and "tool " not in issue.message, issue


def test_params_errors_get_per_field_paths():
    def patch(c):
        next(t for t in c["tools"] if t["name"] == "knowledge.search")["params"]["top_k"] = 99
    index = next(i for i, t in enumerate(SEED["tools"]) if t["name"] == "knowledge.search")
    issues = _issues(patch)
    assert any(i.path == f"tools[{index}].params.top_k" and i.code == "less_than_equal" and _vietnamese(i)
               for i in issues), issues
    assert not any(i.path == f"tools[{index}]" for i in issues)
