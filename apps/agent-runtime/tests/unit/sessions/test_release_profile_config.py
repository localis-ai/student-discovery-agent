"""agent.snapshot.v1 optional profile block: field keys come from the profile-fields catalog."""
import pytest
from pydantic import ValidationError

from agent_runtime.sessions.schemas.release import AgentSnapshotV1


def snapshot(**profile):
    return {"greeting_text": "Chào", "allowed_activity_profiles": ["riasec.mean.bounds.v2"], "profile": profile}


def test_snapshot_without_profile_stays_valid():
    assert AgentSnapshotV1.model_validate({"greeting_text": "Chào", "allowed_activity_profiles": []}).profile is None


def test_valid_profile_block():
    agent = AgentSnapshotV1.model_validate(snapshot(
        requirements={"university_match": [{"field_key": "interested_career_groups", "need": "required",
                                            "ask_order": 1}]},
        enrichment_order=["display_name", "entry_level", "home_province"]))
    assert agent.profile.enrichment_order[1] == "entry_level"
    assert agent.profile.requirements["university_match"][0].need == "required"


@pytest.mark.parametrize("profile", [
    {"enrichment_order": ["not_a_field"]},
    {"enrichment_order": ["display_name", "display_name"]},
    {"requirements": {"unknown_step": []}},
    {"requirements": {"report": [{"field_key": "nope", "need": "required", "ask_order": 1}]}},
    {"requirements": {"report": [{"field_key": "entry_level", "need": "maybe", "ask_order": 1}]}},
    {"requirements": {"report": [{"field_key": "entry_level", "need": "required", "ask_order": 0}]}},
    {"requirements": {"report": [{"field_key": "entry_level", "need": "required", "ask_order": 1},
                                 {"field_key": "entry_level", "need": "preferred", "ask_order": 2}]}},
])
def test_invalid_profile_block_is_rejected(profile):
    with pytest.raises(ValidationError):
        AgentSnapshotV1.model_validate(snapshot(**profile))


def test_vendored_field_keys_match_the_contracts_catalog():
    """The images ship without contracts/, so release.py vendors the keys; they must not drift from the catalog."""
    import json
    from pathlib import Path

    from agent_runtime.sessions.schemas.release import PROFILE_FIELD_KEYS

    catalog = Path(__file__).resolve().parents[5] / "contracts/catalogs/profile-fields.v1.json"
    keys = [item["key"] for item in json.loads(catalog.read_text(encoding="utf-8"))["fields"]]
    assert list(PROFILE_FIELD_KEYS) == keys


def test_vendored_ask_metadata_matches_the_contracts_catalog():
    """profile_ask reads ask_kind, label and read_only from the vendored maps; they must equal the catalog's."""
    import json
    from pathlib import Path

    from agent_runtime.sessions.schemas.release import (
        PROFILE_ASK_KINDS,
        PROFILE_FIELD_KEYS,
        PROFILE_FIELD_LABELS,
        PROFILE_READ_ONLY_KEYS,
    )

    catalog = Path(__file__).resolve().parents[5] / "contracts/catalogs/profile-fields.v1.json"
    fields = json.loads(catalog.read_text(encoding="utf-8"))["fields"]
    assert PROFILE_ASK_KINDS == {item["key"]: item["ask_kind"] for item in fields}
    assert PROFILE_FIELD_LABELS == {item["key"]: item["label_vi"] for item in fields}
    assert PROFILE_READ_ONLY_KEYS == {item["key"] for item in fields if item.get("read_only")}
    assert list(PROFILE_ASK_KINDS) == list(PROFILE_FIELD_KEYS)
