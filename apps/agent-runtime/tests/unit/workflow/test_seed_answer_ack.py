"""Seed chatflow: an answered question that is not the last one gets no acknowledgement text.

The next question already shows the answer was taken; a fixed "ghi lại rồi" after each of up to 15 answers reads
as spam (QA feedback).
"""
import json
from pathlib import Path

SEED = json.loads((Path(__file__).resolve().parents[5] / "infra/local-releases/agent.json").read_text(encoding="utf-8"))
FLOW = next(f for f in SEED["workflow"]["flows"] if f["id"] == "bai_kham_pha")
NODES = {node["id"]: node for node in FLOW["nodes"]}


def _reached_from(node_id: str, handle: str) -> list[dict]:
    """Every node a turn can pass through after leaving ``node_id`` by ``handle``."""
    seen, todo = [], [e["target"] for e in FLOW["edges"] if e["source"] == node_id and e["source_handle"] == handle]
    while todo:
        current = todo.pop()
        if current in seen:
            continue
        seen.append(current)
        todo.extend(e["target"] for e in FLOW["edges"] if e["source"] == current)
    return [NODES[n] for n in seen]


def test_an_answer_before_the_last_question_says_nothing():
    replies = [node for node in _reached_from("kp_is_done", "false") if node["type"] == "answer"]
    assert replies, "the not-done branch should still end in an answer node"
    assert all(not node["config"].get("text") and not node["config"].get("blocks") for node in replies)
