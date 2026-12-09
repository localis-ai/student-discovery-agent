"""Profile-event interactions: no activity_id, payload reduced to Product's non-PII echo, per-turn profile wiring."""
import base64
import json
from datetime import datetime
from types import SimpleNamespace

import pytest
from pydantic import SecretStr

from agent_runtime.api.internal.dependencies import _build_profiles
from agent_runtime.config.settings import Settings
from agent_runtime.infrastructure.auth.caller import VerifiedCaller
from agent_runtime.infrastructure.product.profile import HttpProfilePorts
from agent_runtime.sessions.errors import RuntimeSessionError
from agent_runtime.sessions.schemas.turn import ProfileEventInteraction
from agent_runtime.sessions.services.turn_input import parse_message_input, turn_fingerprint
from agent_runtime.sessions.services.turns import TurnService

PHONE = "0901234567"


def parse(part):
    return parse_message_input({"expected_revision": 3, "idempotency_key": "k1", "content": [part]})


@pytest.mark.parametrize("action", ["confirm_profile", "skip_profile", "submit_profile_form", "submit_contact",
                                    "dismiss_contact_invite"])
def test_profile_actions_need_no_activity(action):
    request = parse({"type": "interaction", "action": action, "payload": {}})
    assert isinstance(request, ProfileEventInteraction) and request.action == action
    assert request.payload.fields_written == () and request.payload.profile_revision is None


def test_submit_contact_keeps_only_the_echo_never_the_phone():
    request = parse({"type": "interaction", "action": "submit_contact", "activity_id": "act_1",
                     "expected_activity_revision": 2,
                     "payload": {"phone": PHONE, "age_group": "16_17", "consent": {"scopes": ["contact"]},
                                 "result": {"fields_written": ["contact"], "profile_revision": 5}}})
    dumped = json.dumps(request.model_dump(mode="json"))
    assert PHONE not in dumped and "act_1" not in dumped
    assert request.payload.fields_written == ("contact",) and request.payload.profile_revision == 5
    assert turn_fingerprint(request) == turn_fingerprint(parse(
        {"type": "interaction", "action": "submit_contact", "payload": {"phone": "0912345678",
                                                                        "fields_written": ["contact"],
                                                                        "profile_revision": 5}}))


@pytest.mark.parametrize("bad", [{"profile_revision": True}, {"profile_revision": -1}, {"fields_written": "x"},
                                 {"fields_written": [1, "", "a" * 61]}])
def test_a_malformed_echo_is_ignored_not_rejected(bad):
    request = parse({"type": "interaction", "action": "confirm_profile", "payload": bad})
    assert request.payload.fields_written == () and request.payload.profile_revision is None


@pytest.mark.parametrize("part", [
    {"type": "interaction", "action": "set_name", "payload": {"display_name": "An"}},
    {"type": "interaction", "action": "select_majors", "payload": {"major_ids": ["cntt"]}},
    {"type": "interaction", "action": "confirm_profile", "activity_id": None, "payload": {}},
    {"type": "interaction", "action": "confirm_profile", "payload": []},
])
def test_activity_actions_still_require_an_activity(part):
    with pytest.raises(RuntimeSessionError) as error:
        parse(part)
    assert error.value.code == "INVALID_INPUT"


def test_turn_service_builds_the_profile_port_from_the_verified_caller():
    seen = []
    service = TurnService(SimpleNamespace(uow=None, access=SimpleNamespace(clock=None)), handler=None,
                          responses=object(), profiles=lambda *args: seen.append(args) or "port")
    caller = VerifiedCaller("own_" + "a" * 32, "sda-product-bff", datetime(2030, 1, 1))
    begun = SimpleNamespace(response=SimpleNamespace(conversation_id="conv_1", id="resp_1"))
    assert service._profile_for(caller, begun) == "port"
    assert seen == [("own_" + "a" * 32, "conv_1", "resp_1")]


def test_turn_service_without_a_factory_uses_its_fixed_port():
    service = TurnService(SimpleNamespace(uow=None, access=SimpleNamespace(clock=None)), handler=None,
                          responses=object(), profile="fixed")
    assert service._profile_for(None, None) == "fixed"


def _settings(**overrides):
    values = dict(RUNTIME_PRODUCT_URL="http://studio-api:3001",
                  RUNTIME_PRODUCT_SIGNING_KEY=SecretStr(base64.b64encode(b"d" * 32).decode()))
    return Settings(_env_file=None, **{**values, **overrides})


def test_profiles_are_built_with_product_config_even_for_local_releases():
    assert isinstance(_build_profiles(_settings(RUNTIME_AGENT_RELEASE_SOURCE="local"), {}), HttpProfilePorts)


@pytest.mark.parametrize("overrides", [{"RUNTIME_PRODUCT_URL": None}, {"RUNTIME_PRODUCT_SIGNING_KEY": None},
                                       {"RUNTIME_PRODUCT_SIGNING_KEY": SecretStr("nope")}])
def test_no_product_config_means_null_profile(overrides):
    assert _build_profiles(_settings(**overrides), {}) is None
