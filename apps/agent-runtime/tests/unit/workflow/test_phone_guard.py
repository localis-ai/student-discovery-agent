"""phone_guard: a typed phone number only prefills the contact form; it is never read from the scope (FR-023, FR-027)."""
import pytest

from agent_runtime.workflow.phones import find_phones, redact_phones
from agent_runtime.workflow.ports import InMemoryProfilePort
from tests.unit.workflow.helpers import run_node, scope_for, workflow

CONSENT = {"policy_version": "2026-12-01", "summary": "IHRD dùng thông tin để tư vấn.", "scopes": ["contact"]}


class NoWritesPort(InMemoryProfilePort):
    """Any write or claim during phone_guard is a bug: the student submits the form themselves."""

    def __getattribute__(self, name):
        if name.startswith(("record_", "claim_", "propose", "accept")):
            raise AssertionError(f"phone_guard called {name}")
        return super().__getattribute__(name)


def guard(phones, *, profile=None):
    node = {"id": "pg", "type": "phone_guard"}
    wf = workflow([node], [])
    scope = scope_for(wf, query="sđt em [SĐT]", profile={"consent": CONSENT} if profile is None else profile)
    _, result, _, _ = run_node(node, wf, scope=scope, profile=NoWritesPort(), phones=phones)
    return result


def test_a_found_number_prefills_the_form_without_an_invitation_and_calls_no_write():
    result = guard(("0901234567",))
    assert result.handle == "phone_found" and result.output == {"found": True}
    block = result.blocks[0]
    assert block.type == "contact_form" and block.prefill_phone == "0901234567" and block.invitation_id is None
    assert block.policy.policy_version == "2026-12-01"
    assert "0901234567" not in repr(result.output) + repr(result.reason)


def test_no_number_is_none():
    result = guard(())
    assert result.handle == "none" and not result.blocks


def test_a_number_without_consent_text_shows_no_form():
    result = guard(("0901234567",), profile={})
    assert result.handle == "none" and result.reason == {"skipped": "no_consent"} and not result.blocks


@pytest.mark.parametrize("text, found", [
    ("sđt em 0901 234 567", "0901234567"), ("+84 901 234 567", "0901234567"), ("84901234567", "0901234567"),
    ("gọi 0901.234.567 nhé", "0901234567"), ("0912-345-678", "0912345678"), ("0356789012", "0356789012")])
def test_vietnamese_mobile_formats_are_found_in_national_form_and_redacted(text, found):
    assert find_phones(text) == (found,)
    redacted = redact_phones(text)
    assert "[SĐT]" in redacted and not any(ch.isdigit() for ch in redacted.replace("[SĐT]", "").replace("em", ""))


@pytest.mark.parametrize("text", ["0123456789", "mã 09012345678", "năm 2024 2025", "012 345 678", "điểm 8.5 và 9.0"])
def test_other_digit_runs_are_not_phones(text):
    assert find_phones(text) == () and redact_phones(text) == text


def test_every_distinct_number_is_found_once_in_order():
    assert find_phones("0901234567 hoặc +84912345678, lại 0901 234 567") == ("0901234567", "0912345678")
