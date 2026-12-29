"""The major catalog read from a knowledge base, and which majors to put in front of a student. Pure: no DB, no model.

An entry is a knowledge document whose metadata names ``entry_type`` and ``entry_id`` (Studio validates the shape on
save). The profile keeps major names, so a saved choice is matched back to the catalog by name or alias.
"""
import re
import unicodedata
from collections.abc import Collection, Iterable, Mapping, Sequence
from dataclasses import dataclass
from typing import Any, Literal

from agent_runtime.knowledge.schemas import KnowledgeDocument

SUMMARY_HEADING = "Ngành học gì"
SUMMARY_CHARS = 300
_UNORDERED = float("inf")

Origin = Literal["house", "more", "by_name", "related", "chosen"]


@dataclass(frozen=True)
class Major:
    major_id: str
    name: str
    aliases: tuple[str, ...]
    house_ids: tuple[str, ...]
    offered: bool  # IHRD runs this major; one it does not run is shown as such, with its related majors
    related_ids: tuple[str, ...]
    summary: str
    order: float
    document_id: str
    revision: int


def _strings(value: Any) -> tuple[str, ...]:
    items = value if isinstance(value, list) else str(value).split(";") if value else []
    return tuple(item.strip() for item in items if isinstance(item, str) and item.strip())


def _number(value: Any) -> float:
    try:
        return float(value)
    except (TypeError, ValueError):
        return _UNORDERED


def _section(body: str, heading: str) -> str:
    """The first paragraph under ``## heading``, on one line."""
    match = re.search(rf"^##[ \t]+{re.escape(heading)}[ \t]*\n+(.*?)(?=\n[ \t]*\n|^#|\Z)", body, re.M | re.S)
    return " ".join(match.group(1).split()) if match else ""


def _summary(body: str) -> str:
    text = _section(body.replace("\r\n", "\n"), SUMMARY_HEADING)
    return text if len(text) <= SUMMARY_CHARS else text[:SUMMARY_CHARS - 1].rstrip() + "…"


def parse_majors(documents: Iterable[KnowledgeDocument]) -> tuple[Major, ...]:
    majors: dict[str, Major] = {}
    for document in documents:
        metadata = document.metadata
        entry_id, name = str(metadata.get("entry_id") or "").strip(), str(metadata.get("display_name") or "").strip()
        if metadata.get("entry_type") != "major" or not entry_id or not (name or document.title):
            continue
        majors.setdefault(entry_id, Major(
            major_id=entry_id[:64], name=(name or document.title)[:200], aliases=_strings(metadata.get("aliases")),
            house_ids=_strings(metadata.get("house_ids")),
            offered=str(metadata.get("ihrd_offered") or "").strip().lower() != "no",
            related_ids=_strings(metadata.get("related_major_ids")), summary=_summary(document.body),
            order=_number(metadata.get("sort_order")), document_id=document.document_id, revision=document.revision))
    return tuple(sorted(majors.values(), key=lambda major: (major.order, major.name)))


def _fold(value: str) -> str:
    return " ".join(unicodedata.normalize("NFC", value).casefold().split())


def _unaccented(value: str) -> str:
    decomposed = unicodedata.normalize("NFD", _fold(value).replace("đ", "d"))
    return "".join(char for char in decomposed if not unicodedata.combining(char))


def find_by_name(majors: Sequence[Major], query: str) -> tuple[Major, ...]:
    """Majors the query names, by display name or alias only: a major the catalog lacks matches nothing.

    The whole query may drop its accents ("cong nghe thong tin"); a name inside a longer sentence keeps them, or
    short aliases would match ordinary words.
    """
    names = {major.major_id: (major.name, *major.aliases) for major in majors}
    exact = tuple(major for major in majors
                  if _unaccented(query) in {_unaccented(name) for name in names[major.major_id]})
    if exact:
        return exact
    text = _fold(query)
    return tuple(major for major in majors
                 if any(re.search(rf"(?<!\w){re.escape(_fold(name))}(?!\w)", text)
                        for name in names[major.major_id]))


def chosen_majors(majors: Sequence[Major], profile_names: Iterable[str]) -> tuple[Major, ...]:
    """The catalog majors behind the names a profile holds, in the student's order."""
    by_name = {_fold(name): major for major in majors for name in (major.name, *major.aliases)}
    found = (by_name.get(_fold(name)) for name in profile_names if isinstance(name, str))
    return tuple(dict.fromkeys(major for major in found if major is not None))


def suggest(majors: Sequence[Major], mode: Literal["from_result", "more", "by_name"], *, house_id: str | None,
            seen: Collection[str], excluded: Collection[str], chosen: Sequence[Major], query: str,
            limit: int) -> list[tuple[Major, Origin]]:
    """The new majors of one suggestion; an empty list means there is nothing to show for this request."""
    in_house = [major for major in majors if house_id in major.house_ids]
    if mode == "by_name":
        named = find_by_name(majors, query)[:limit]
        by_id = {major.major_id: major for major in majors}
        related = dict.fromkeys(by_id[other] for major in named if not major.offered
                                for other in major.related_ids if other in by_id and by_id[other] not in named)
        return [(major, "by_name") for major in named] + [(major, "related") for major in list(related)[:limit]]
    taken = {major.major_id for major in chosen} | set(excluded)
    if mode == "from_result":
        return [(major, "house") for major in in_house if major.major_id not in taken][:limit]
    ordered = [*in_house, *(major for major in majors if major.offered and major not in in_house)]
    return [(major, "more") for major in ordered if major.major_id not in taken and major.major_id not in seen][:limit]


def profile_after_selection(block: Mapping[str, Any], major_ids: Sequence[str],
                            current: Iterable[Any]) -> list[str]:
    """The major names the profile holds after a pick from a major_choices block.

    The pick comes first, in the student's order; saved values the block did not list are kept while there is room.
    """
    names = {item["major_id"]: item["name"] for item in block["items"]}
    picked = [names[major_id] for major_id in major_ids]
    listed = {_fold(name) for name in (*names.values(), *block.get("replaces", ()))}
    kept = [name for name in current if isinstance(name, str) and _fold(name) not in listed]
    return list(dict.fromkeys([*picked, *kept]))[:block["max_select"]]
