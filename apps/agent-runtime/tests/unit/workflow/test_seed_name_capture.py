"""Seed chatflow: while the assessment waits for the name, only a message that reads as a name enters bai_kham_pha."""
import json
from pathlib import Path

import pytest

from agent_runtime.workflow.expressions import evaluate, parse
from agent_runtime.workflow.names import typed_name

SEED = json.loads((Path(__file__).resolve().parents[5] / "infra/local-releases/agent.json").read_text(encoding="utf-8"))
FLOW = next(f for f in SEED["workflow"]["flows"] if f["id"] == "bai_kham_pha")


def triggers(query: str) -> bool:
    sys = {"query": query, "typed_name": typed_name(query), "interaction": None, "interaction_outcome": "none",
           "activity_status": "collecting_name"}
    return evaluate(parse(FLOW["trigger"]), lambda path: sys.get(path.removeprefix("sys."))).matched


@pytest.mark.parametrize("query", ["Lan", "mình tên Minh", "Nguyễn Văn Trung nha"])
def test_a_typed_name_enters_the_assessment(query):
    assert triggers(query)


@pytest.mark.parametrize("query", ["học phí bao nhiêu vậy", "ngành CNTT học gì?", "cho mình hỏi chút"])
def test_a_question_goes_to_the_router_instead(query):
    assert not triggers(query)


def test_the_name_tool_takes_the_cleaned_name():
    tool = next(n for n in FLOW["nodes"] if n["id"] == "kp_name")
    assert tool["config"]["arguments"]["display_name"] == "{{sys.typed_name}}"
