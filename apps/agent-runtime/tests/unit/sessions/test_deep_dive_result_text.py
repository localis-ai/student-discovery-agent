"""Deep-dive markdown uses the pinned level and safely includes visible text."""
import pytest

from agent_runtime.engine.services.deep_dive import score
from agent_runtime.sessions.services.releases import validate_snapshot_integrity
from tests.helpers.builders import experience_release
from tests.helpers.deep_dive import valid_deep_dive_doc


def result(rating, *, name="Lan", document=None):
    from agent_runtime.sessions.services.deep_dive_result import build_result

    document = document or valid_deep_dive_doc()
    release = validate_snapshot_integrity(experience_release(document))
    scored = score(document, [(f"q_deep_r_{n:02d}", f"q_deep_r_{n:02d}_opt_{rating}") for n in range(1, 10)])
    return build_result(release, name, scored)


@pytest.mark.parametrize("rating,lead", [(4, "Lan ơi, bạn nổi trội"), (3, "Lan ơi, bạn có khá nhiều nét")])
def test_results_read_the_level_template_and_list_the_house(rating, lead):
    card = result(rating)
    assert card.message.startswith(lead)
    assert "Người Kể Chuyện" in card.message and "Khéo tay" in card.message
    assert "Thích thực hành" in card.message and "Kỹ thuật xây dựng" in card.message


def test_a_low_result_invites_to_redo_the_assessment():
    text = result(1).message
    assert "làm lại bài khám phá" in text
    assert "**Điểm mạnh**" not in text and "**Ngành gợi ý:**" not in text


def test_message_fits_the_markdown_block_and_has_no_html():
    document = valid_deep_dive_doc()
    document["house"]["name"] = "<i>Nhóm</i>"
    document["house"]["strengths"] = ["<script>alert(1)</script>"]
    document["templates"]["level_high"] += " <b>Nhóm</b>"
    card = result(4, name="<b>Lan</b>", document=document)
    assert len(card.message) <= 4000 and "<" not in card.message
    assert card.display_name == "<b>Lan</b>"


def test_markdown_characters_in_values_are_literal():
    assert r"\[Lan\]\(url\)" in result(4, name="[Lan](url)").message
