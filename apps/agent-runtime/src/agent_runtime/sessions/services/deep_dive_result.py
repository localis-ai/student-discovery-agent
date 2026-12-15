"""Render a pinned deep-dive level template and its house's guidance as markdown."""
from html import escape

from agent_runtime.engine.services.deep_dive import DeepDiveScore
from agent_runtime.sessions.schemas.release import ValidatedRelease
from agent_runtime.sessions.schemas.result import DeepDiveResultData
from agent_runtime.sessions.services.blocks import escape_markdown


def build_result(release: ValidatedRelease, display_name: str, score: DeepDiveScore) -> DeepDiveResultData:
    doc = release.content
    house = doc["house"]
    lead = doc["templates"][f"level_{score.level}"].replace(
        "{display_name}", escape_markdown(display_name)).replace("{house_name}", escape_markdown(house["name"]))
    parts = [lead]
    if score.level != "low":
        parts += [
            "**Điểm mạnh**\n" + "\n".join(f"- {escape_markdown(value)}" for value in house["strengths"]),
            "**Xu hướng**\n" + "\n".join(f"- {escape_markdown(value)}" for value in house["tendencies"]),
            "**Ngành gợi ý:** " + ", ".join(escape_markdown(value) for value in house["suggested_fields"]),
        ]
    # Apply HTML escaping to templates as well as interpolated values, only in this renderer.
    message = escape("\n\n".join(parts), quote=False)[:4000]
    return DeepDiveResultData(display_name=display_name, house_id=house["house_id"], house_name=house["name"],
                              rating_sum=score.rating_sum, item_count=score.item_count, mean=float(score.mean),
                              level=score.level, message=message, is_demo=release.is_demo)
