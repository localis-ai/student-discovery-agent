# ruff: noqa: F811  (fixtures are imported from test_turn_completion and used as arguments)
"""T031 over signed internal HTTP and real PostgreSQL: a committed set_name and a completed assessment are projected
into the Student Profile after the commit, best-effort (a failing port never fails the turn)."""
import pytest

from agent_runtime.workflow.ports import InMemoryProfilePort
from tests.integration.test_turn_completion import capped_definition, completion_http, favour, name, run_answers  # noqa: F401

pytestmark = pytest.mark.integration


class CapturingPort(InMemoryProfilePort):
    def __init__(self, *, fail: bool = False):
        super().__init__(initial_revision=1)
        self.names: list[str] = []
        self.fail = fail

    def record_display_name(self, name):
        if self.fail:
            raise RuntimeError("product down")
        self.names.append(name)
        return super().record_display_name(name)

    def record_personality(self, event):
        if self.fail:
            raise RuntimeError("product down")
        return super().record_personality(event)


def test_name_and_valid_personality_are_projected_after_commit(completion_http):
    client, rig, _ = completion_http
    rig.service.profile = port = CapturingPort()
    name(client, rig)
    assert len(port.names) == 1 and port.names[0]
    assert port.personality_events == []
    run_answers(client, rig, favour("r"), 12)
    assert len(port.personality_events) == 1
    event = port.personality_events[0]
    assert event["status"] == "valid" and event["result_revision"] == 1
    assert event["result_id"] and event["house_id"] and event["house_name"] and event["strengths"]
    assert event["completed_at"].endswith(("Z", "+00:00"))


def test_a_failing_profile_port_never_fails_the_turn(completion_http):
    client, rig, _ = completion_http
    rig.service.profile = CapturingPort(fail=True)
    name(client, rig)
    run_answers(client, rig, favour("r"), 12)  # run_answers asserts each turn completed
