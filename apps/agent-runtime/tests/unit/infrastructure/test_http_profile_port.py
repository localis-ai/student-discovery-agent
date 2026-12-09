"""HttpProfilePort against httpx.MockTransport: signing, envelopes, per-turn caching and degrade-to-null."""
import hashlib
import json
import logging

import httpx
import jwt
import pytest

from agent_runtime.infrastructure.product.profile import HttpProfilePorts, flatten_snapshot

KEY = b"k" * 32
NOW = 1_800_000_000
PHONE = "0901234567"


def ok(data, status=200):
    return httpx.Response(status, json={"status": status, "success": True, "data": data, "error": None})


def err(code, status):
    return httpx.Response(status, json={"status": status, "success": False, "data": None,
                                        "error": {"code": code, "message": "x"}})


class Recorder:
    def __init__(self, *responses):
        self.responses = list(responses)
        self.requests: list[httpx.Request] = []

    def __call__(self, request: httpx.Request):
        self.requests.append(request)
        response = self.responses.pop(0) if len(self.responses) > 1 else self.responses[0]
        if isinstance(response, Exception):
            raise response
        return response


def port(handler, response_id="resp_1"):
    client = httpx.Client(transport=httpx.MockTransport(handler), base_url="http://studio-api:3001")
    return HttpProfilePorts("http://studio-api:3001", KEY, "runtime", client=client, clock=lambda: NOW).for_turn(
        "own_1", "conv_1", response_id)


def claims(request: httpx.Request) -> dict:
    token = request.headers["x-caller-context"]
    assert jwt.get_unverified_header(token) == {"alg": "HS256", "typ": "sda-internal+jwt", "kid": "runtime"}
    return jwt.decode(token, KEY, algorithms=["HS256"], audience="sda-studio-api", issuer="sda-agent-runtime",
                      options={"verify_iat": False, "verify_exp": False})


SNAPSHOT = {"profile_revision": 4, "fields": {"entry_level": "thpt_grade_11", "home_province": "dong_thap"},
            "skipped": ["budget_tier"], "pending_proposal_fields": [], "contact": {"present": True},
            "personality": {"status": "current"}}


def test_snapshot_is_signed_for_the_turn_and_read_once():
    recorder = Recorder(ok(SNAPSHOT))
    profile = port(recorder)
    first = profile.snapshot()
    assert profile.snapshot() is first
    assert len(recorder.requests) == 1
    request = recorder.requests[0]
    assert (request.method, request.url.raw_path.decode()) == ("GET", "/api/v1/internal/student-profile")
    assert request.headers["x-internal-caller"] == "sda-agent-runtime"
    assert claims(request) == {
        "iss": "sda-agent-runtime", "aud": "sda-studio-api", "caller_type": "runtime_service",
        "purpose": "student_profile", "owner_id": "own_1", "conversation_id": "conv_1", "iat": NOW,
        "exp": NOW + 60, "method": "GET", "request_target": "/api/v1/internal/student-profile",
        "body_sha256": hashlib.sha256(b"").hexdigest()}
    assert first == {"entry_level": "thpt_grade_11", "home_province": "dong_thap", "profile_revision": 4,
                     "skipped": ["budget_tier"], "pending_proposal_fields": [], "contact": {"present": True},
                     "personality": {"status": "current"}}


def test_flat_snapshot_is_kept_as_is():
    assert flatten_snapshot({"profile_revision": 2, "display_name": "An"}) == {"profile_revision": 2,
                                                                               "display_name": "An"}


def test_body_hash_covers_the_exact_bytes_sent():
    recorder = Recorder(ok({"profile_revision": 5}))
    assert port(recorder).record_display_name("Lan Anh") == 5
    request = recorder.requests[0]
    assert request.method == "PUT" and request.url.path == "/api/v1/internal/student-profile/display-name"
    assert json.loads(request.content) == {"display_name": "Lan Anh"}
    token = claims(request)
    assert token["body_sha256"] == hashlib.sha256(request.content).hexdigest()
    assert token["method"] == "PUT" and token["request_target"] == "/api/v1/internal/student-profile/display-name"


def test_propose_returns_the_normalized_proposal():
    proposal = {"proposal_id": "prp_1", "fields": [{"field_key": "entry_level", "value": "thpt_grade_11",
                                                    "label": "Trình độ", "display": "Đang học lớp 11"}]}
    recorder = Recorder(ok(proposal, 201))
    assert port(recorder).propose({"entry_level": "lớp 11"}, "university_match", "resp_9") == proposal
    assert json.loads(recorder.requests[0].content) == {
        "response_id": "resp_9", "fields": [{"field_key": "entry_level", "value": "lớp 11"}],
        "target_step": "university_match"}


def test_accept_maps_to_propose_and_returns_accepted_values():
    recorder = Recorder(ok({"proposal_id": "prp_1", "fields": [{"field_key": "entry_level",
                                                                "value": "thpt_grade_11"}]}))
    assert port(recorder).accept({"entry_level": "lớp 11"}) == {"entry_level": "thpt_grade_11"}
    assert json.loads(recorder.requests[0].content)["response_id"] == "resp_1"


def test_invalid_value_is_none_and_does_not_degrade(caplog):
    caplog.set_level(logging.WARNING)
    recorder = Recorder(err("VAL_INVALID_PROFILE_VALUE", 422), ok({"profile_revision": 3}))
    profile = port(recorder)
    assert profile.accept({"gpa_latest": "11"}) == {}
    assert not profile.degraded
    assert profile.record_career_groups(["cntt"]) == 3
    assert caplog.records == []


def test_request_form_sends_fields_without_values():
    recorder = Recorder(ok({"form_id": "frm_1", "fields": [{"field_key": "budget_tier"}]}))
    assert port(recorder).request_form(["budget_tier"], None)["form_id"] == "frm_1"
    assert json.loads(recorder.requests[0].content) == {"response_id": "resp_1",
                                                        "fields": [{"field_key": "budget_tier"}]}


def test_claim_invitation_passes_product_decision_through():
    recorder = Recorder(ok({"allowed": True, "invitation_id": "inv_1"}), ok({"allowed": False, "reason": "too_soon"}))
    profile = port(recorder)
    assert profile.claim_invitation(3, "profile_complete") == {"allowed": True, "invitation_id": "inv_1"}
    assert profile.claim_invitation(4, "profile_complete") == {"allowed": False, "reason": "too_soon"}
    assert recorder.requests[0].url.path == "/api/v1/internal/contact-invitations:claim"
    assert json.loads(recorder.requests[0].content) == {"turn_index": 3, "trigger": "profile_complete"}


@pytest.mark.parametrize("failure", [
    httpx.ConnectTimeout("slow"), httpx.ConnectError("down"),
    httpx.Response(503, json={"success": False}), httpx.Response(200, content=b"not json"),
    httpx.Response(200, json={"success": False, "data": None}),
])
def test_dependency_failure_degrades_to_null_for_the_rest_of_the_turn(failure, caplog):
    caplog.set_level(logging.WARNING, logger="agent_runtime.infrastructure.product.profile")
    recorder = Recorder(failure)
    profile = port(recorder)
    assert profile.snapshot() == {}
    assert profile.degraded
    assert profile.propose({"entry_level": "x"}, None, "resp_1") == {}
    assert profile.accept({"entry_level": "x"}) == {}
    assert profile.request_form(["budget_tier"], None) == {}
    assert profile.record_career_groups(["cntt"]) == 0
    assert profile.record_display_name("An") == 0
    assert profile.record_personality({"result_id": "r"}) == 0
    assert profile.claim_invitation(5, "profile_complete") == {"allowed": False, "reason": "unavailable"}
    assert len(recorder.requests) == 1  # one timeout per turn at most
    assert len(caplog.records) == 1


def test_a_new_turn_tries_again():
    recorder = Recorder(httpx.ConnectError("down"), ok(SNAPSHOT))
    client = httpx.Client(transport=httpx.MockTransport(recorder), base_url="http://studio-api:3001")
    ports = HttpProfilePorts("http://studio-api:3001", KEY, "runtime", client=client, clock=lambda: NOW)
    assert ports.for_turn("own_1", "conv_1").snapshot() == {}
    assert ports.for_turn("own_1", "conv_1").snapshot()["profile_revision"] == 4


def test_logs_never_carry_profile_values_or_phone(caplog):
    caplog.set_level(logging.DEBUG)
    recorder = Recorder(err("AUTHZ_FORBIDDEN", 403), httpx.Response(500, text=f"boom {PHONE} Lan Anh"))
    profile = port(recorder)
    assert profile.record_display_name("Lan Anh") == 0
    assert profile.propose({"entry_level": PHONE}, None, "resp_1") == {}
    text = " ".join(record.getMessage() for record in caplog.records)
    assert "AUTHZ_FORBIDDEN" in text and "500" in text
    assert PHONE not in text and "Lan Anh" not in text and "own_1" not in text


def test_default_client_uses_two_second_timeout_and_no_proxy_env():
    ports = HttpProfilePorts("http://studio-api:3001", KEY, "runtime")
    assert ports._client.timeout == httpx.Timeout(2.0)
    assert ports._client._trust_env is False


def test_flatten_snapshot_passes_pending_proposals_through():
    from agent_runtime.infrastructure.product.profile import flatten_snapshot
    pending = [{"proposal_id": "p1", "expires_at": "2026-12-10T00:00:00Z", "fields": []}]
    flat = flatten_snapshot({"profile_revision": 1, "fields": {"entry_level": "x"}, "pending_proposals": pending})
    assert flat["pending_proposals"] == pending and flat["entry_level"] == "x"
