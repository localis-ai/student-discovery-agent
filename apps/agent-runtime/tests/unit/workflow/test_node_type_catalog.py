import json
from pathlib import Path

from agent_runtime.workflow import registry
from agent_runtime.workflow.catalog import HANDLE_SPECS, ORDER, TITLES, node_type_catalog
from agent_runtime.workflow.rules import INTERNAL_NODE_TYPES, NODE_TYPES

GOLDEN = Path(__file__).resolve().parents[5] / "contracts/fixtures/workflow-node-types.json"


def test_catalog_covers_every_node_type_once_and_in_the_golden_order():
    catalog = node_type_catalog()
    assert [item["type"] for item in catalog["node_types"]] == [
        "start", "if_else", "intent_classifier", "llm", "agent", "knowledge_retrieval", "tool", "profile_ask",
        "profile_propose", "profile_review", "contact_invite", "phone_guard", "assign", "answer", "goto_flow"]
    assert {item["type"] for item in catalog["node_types"]} == NODE_TYPES == set(registry.REGISTRY) - INTERNAL_NODE_TYPES


def test_catalog_matches_the_golden_fixture():
    assert node_type_catalog() == json.loads(GOLDEN.read_text(encoding="utf-8"))


SAMPLES = {
    "start": {}, "if_else": {"condition": {"==": [{"var": "conv.x"}, 1]}},
    "intent_classifier": {"labels": [{"id": "a", "description": "x"}, {"id": "b", "description": "y"}]},
    "llm": {"prompt": "x"}, "agent": {}, "tool": {"tool": "assessment.start"},
    "knowledge_retrieval": {"knowledge_base_id": "kb", "query": "q"}, "profile_ask": {},
    "profile_propose": {"fields": ["a"]},
    "profile_review": {"step": "university_match"},
    "contact_invite": {"trigger": "fee_answered", "benefit": "x"}, "phone_guard": {},
    "assign": {"assignments": [{"variable": "conv.x", "operation": "clear"}]}, "answer": {"text": ""},
    "goto_flow": {"flow": "hoc_phi"}}


def test_every_registered_node_type_is_in_the_hand_kept_catalog_tables():
    # A new node type must be added to ORDER, TITLES and HANDLE_SPECS (and SAMPLES below), then the golden
    # regenerated: python -m agent_runtime.workflow.catalog > contracts/fixtures/workflow-node-types.json
    registered = set(registry.REGISTRY) - INTERNAL_NODE_TYPES  # the router is built by the runtime, never authored
    assert len(ORDER) == len(set(ORDER))
    assert set(ORDER) == registered and set(TITLES) == registered and set(HANDLE_SPECS) == registered
    assert set(SAMPLES) == registered


def test_handle_specs_agree_with_what_each_node_reports_for_a_real_config():
    for node_type, spec in registry.REGISTRY.items():
        if node_type in INTERNAL_NODE_TYPES:
            continue
        config = spec.config_model.model_validate(SAMPLES[node_type])
        handles = HANDLE_SPECS[node_type]
        expected = list(handles.get("static", ()))
        if "from_config" in handles:  # handles named by the config, e.g. the classifier's label ids
            source = handles["from_config"]
            expected += [getattr(item, source["id_field"]) for item in getattr(config, source["array"])]
        assert sorted(spec.handles(config)) == sorted(expected), node_type


def test_x_widgets_mark_the_fields_that_need_a_custom_widget():
    by_type = {item["type"]: item["config_schema"]["properties"] for item in node_type_catalog()["node_types"]}
    assert by_type["if_else"]["condition"]["x-widget"] == "condition_builder"
    assert by_type["knowledge_retrieval"]["knowledge_base_id"]["x-widget"] == "kb_picker"
    assert by_type["tool"]["tool"]["x-widget"] == "tool_picker"
    assert by_type["agent"]["tools"]["x-widget"] == "tool_picker"


def test_new_fields_are_published_in_the_catalog():
    by_type = {item["type"]: item["config_schema"]["properties"] for item in node_type_catalog()["node_types"]}
    assert "history_messages" in by_type["intent_classifier"] and "history_messages" in by_type["llm"]
    assert "operation" in by_type["assign"]["assignments"]["items"]["properties"]
    outputs = {item["type"]: item["output_schema"]["properties"] for item in node_type_catalog()["node_types"]}
    assert "error_type" in outputs["llm"] and "error_type" in outputs["tool"]


def _static(namespace, name):
    from agent_runtime.workflow.catalog import node_type_catalog as build
    spaces = {item["name"]: item for item in build()["namespaces"]}
    return next(v for v in spaces[namespace]["variables"] if v["name"] == name)


def test_every_static_variable_has_a_description():
    for space in node_type_catalog()["namespaces"]:
        for variable in space.get("variables", []):
            assert variable.get("description"), f"{space['name']}.{variable['name']}"


def test_fixed_value_sets_come_from_the_code_that_produces_them():
    from typing import get_args

    from agent_runtime.sessions.schemas.activity import ActivityStatus, StoredInteraction
    from agent_runtime.sessions.schemas.turn import ProfileEventAction
    from agent_runtime.workflow.constants import OUTCOME_VALUES

    assert _static("sys", "interaction")["values"] == [
        *get_args(StoredInteraction.model_fields["action"].annotation), *get_args(ProfileEventAction)]
    assert _static("sys", "event.action")["values"] == list(get_args(ProfileEventAction))
    assert _static("sys", "activity_status")["values"] == list(get_args(ActivityStatus))
    assert _static("sys", "interaction_outcome")["values"] == list(OUTCOME_VALUES)
    assert "values" not in _static("sys", "query")


def test_three_node_types_are_renamed():
    titles = {item["type"]: item["title"] for item in node_type_catalog()["node_types"]}
    assert titles["llm"] == "Gọi LLM"
    assert titles["knowledge_retrieval"] == "Tra cứu Knowledge base"
    assert titles["profile_propose"] == "Đề xuất cập nhật hồ sơ"
    assert titles["if_else"] == "Rẽ nhánh" and titles["assign"] == "Gán biến"


def test_executor_flags_are_declared_on_each_node_spec():
    # A node that makes no external call still runs after the deadline; a new node type declares it, the executor
    # never lists types by name.
    no_deadline = {kind for kind, spec in registry.REGISTRY.items() if not spec.checks_deadline}
    assert no_deadline == {"start", "if_else", "assign", "answer", "goto_flow"}
    assert {kind for kind, spec in registry.REGISTRY.items() if spec.streams_reply} == {"agent", "llm"}
