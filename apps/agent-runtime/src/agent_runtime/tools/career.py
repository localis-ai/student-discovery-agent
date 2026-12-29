"""career.suggest_majors: majors from the catalog knowledge base as a list the student ticks (select_majors).

The catalog is read whole, not searched: which majors to offer is a rule over their metadata, and a major the
catalog does not hold is never shown. One state per turn, so two calls build one conversation-long "already offered".
"""
from collections.abc import Callable, Iterator, Mapping
from typing import Annotated, Any, Literal
from uuid import uuid4

from pydantic import Field, StringConstraints, model_validator
from pydantic_core import PydanticCustomError

from agent_runtime.career.catalog import Major, Origin, chosen_majors, parse_majors, suggest
from agent_runtime.knowledge.schemas import KnowledgeUnavailable
from agent_runtime.sessions.schemas.common import ContractModel, OpaqueId
from agent_runtime.tools.kit import Answered, Call, Group, Ref, RefPorts, Tool, ToolError, TurnWorld

CATALOG_FIELDS = ("entry_type", "entry_id")
MAX_ITEMS = 16  # MajorChoicesBlock
MAX_SEEN = 500
_EMPTY = {"from_result": "no_major_for_result", "more": "no_more_candidates", "by_name": "major_not_in_catalog"}


class SuggestMajorsParams(ContractModel):
    catalog_knowledge_base_id: OpaqueId
    max_items: Annotated[int, Field(strict=True, ge=1, le=6)] = 4  # new majors per list
    max_selected: Annotated[int, Field(strict=True, ge=1, le=3)] = 3  # how many the student may keep


class SuggestMajorsArguments(ContractModel):
    mode: Literal["from_result", "more", "by_name"] = Field(
        description="from_result: ngành hợp với kết quả khám phá; more: ngành khác với những ngành đã đưa; "
                    "by_name: ngành học sinh vừa nêu tên.")
    query: Annotated[str, StringConstraints(max_length=100)] = Field(
        default="", description="Chỉ dùng cho by_name: tên ngành học sinh nêu.")
    exclude_major_ids: Annotated[tuple[str, ...], Field(max_length=20)] = Field(
        default=(), description="major_id học sinh nói không thích.")

    @model_validator(mode="after")
    def by_name_needs_a_name(self) -> "SuggestMajorsArguments":
        if self.mode == "by_name" and not self.query.strip():
            raise PydanticCustomError("query_required", "by_name cần query là tên ngành")
        return self


def _house_id(view: Any) -> str | None:
    """The house of the newest personality result: the current card, else the last one shown in this conversation
    (a deep dive hides the current card)."""
    stored = getattr(view, "latest_blocks", {}).get("personality_card")
    for card in (view.result_card, stored.get("data") if stored else None):
        if not card:
            continue
        house = card.get("house")
        found = house.get("house_id") if isinstance(house, Mapping) else card.get("house_id")
        if found:
            return found
    return None


class CareerTools:
    def __init__(self, world: TurnWorld, params: SuggestMajorsParams, *,
                 new_id: Callable[[], str] = lambda: uuid4().hex):
        self._world, self._params, self._new_id = world, params, new_id
        self._majors: tuple[Major, ...] | None = None
        previous = getattr(world.view, "latest_blocks", {}).get("major_choices")
        self._seen: list[str] = list(previous.get("seen_ids", ())) if previous else []

    def _catalog(self) -> tuple[Major, ...]:
        if self._majors is None:
            if self._world.knowledge is None:
                raise ToolError("knowledge_unavailable")
            documents = self._world.knowledge.documents(self._params.catalog_knowledge_base_id)
            if isinstance(documents, KnowledgeUnavailable):
                raise ToolError("knowledge_unavailable")
            self._majors = parse_majors(documents)
            if not self._majors:
                raise ToolError("catalog_empty")
        return self._majors

    def suggest_majors(self, arguments: SuggestMajorsArguments) -> Answered:
        majors = self._catalog()
        profile = self._world.profile.snapshot() if self._world.profile is not None else {}
        saved = [name for name in profile.get("interested_career_groups") or () if isinstance(name, str)]
        excluded = set(arguments.exclude_major_ids)
        chosen = [major for major in chosen_majors(majors, saved) if major.major_id not in excluded]
        house = _house_id(self._world.view)
        if arguments.mode == "from_result" and house is None:
            raise ToolError("no_personality_result")
        new = suggest(majors, arguments.mode, house_id=house, seen=set(self._seen), excluded=excluded,
                      chosen=chosen, query=arguments.query, limit=self._params.max_items)
        if not new:
            raise ToolError(_EMPTY[arguments.mode])
        items: dict[str, tuple[Major, Origin]] = {major.major_id: (major, "chosen") for major in chosen}
        for major, origin in new:
            items.setdefault(major.major_id, (major, origin))
        listed = list(items.values())[:MAX_ITEMS]
        ids = [major.major_id for major, _ in listed]
        self._seen = list(dict.fromkeys([*self._seen, *ids, *arguments.exclude_major_ids]))[-MAX_SEEN:]
        return Answered(self._result(listed), blocks=(self._block(listed, chosen, saved),))

    def _block(self, listed: list[tuple[Major, Origin]], chosen: list[Major], saved: list[str]):
        from agent_runtime.sessions.schemas.activity import MajorChoicesBlock  # activity imports the tool modules

        limit = self._params.max_selected
        names = {name.casefold() for major in chosen for name in (major.name, *major.aliases)}
        return MajorChoicesBlock(
            block_id=self._new_id(), type="major_choices", schema_version=1,
            title=f"Chọn tối đa {limit} ngành bạn quan tâm",
            items=[{"major_id": major.major_id, "name": major.name, "summary": major.summary,
                    "ihrd_offered": major.offered, "origin": origin, "document_id": major.document_id,
                    "revision": major.revision} for major, origin in listed],
            max_select=limit, selected_ids=tuple(major.major_id for major in chosen)[:limit],
            seen_ids=tuple(self._seen), replaces=tuple(name for name in saved if name.casefold() in names))

    @staticmethod
    def _result(listed: list[tuple[Major, Origin]]) -> dict[str, Any]:
        return {"shown": [{"major_id": major.major_id, "name": major.name, "summary": major.summary,
                           "ihrd_offered": major.offered, "origin": origin} for major, origin in listed],
                "note": "Danh sách đã hiển thị cho học sinh. Chỉ viết một câu dẫn, không liệt kê lại."}


def _open(world: TurnWorld) -> CareerTools | None:
    binding = world.view.agent.tool("career.suggest_majors")
    return None if binding is None else CareerTools(world, SuggestMajorsParams.model_validate(binding.params))


CAREER = Group("career", _open, unavailable="career_unavailable")


def _suggest_majors(call: Call) -> Answered:
    if call.state is None:
        raise ToolError("career_unavailable")
    return call.state.suggest_majors(call.arguments)


def _refs(params: SuggestMajorsParams, ports: RefPorts, agent: Any) -> Iterator[Ref]:
    known = ports.kb_fields(params.catalog_knowledge_base_id)
    if known is None:
        yield Ref("catalog_knowledge_base_id", "knowledge_base_not_found",
                  f"Không tìm thấy knowledge base '{params.catalog_knowledge_base_id}'.")
        return
    for name in CATALOG_FIELDS:
        if name not in known:
            yield Ref("catalog_knowledge_base_id", "field_not_found", f"Knowledge base không có trường '{name}'.")


TOOLS: tuple[Tool, ...] = (
    Tool(name="career.suggest_majors", version=1, kind="query", group=CAREER, label="Gợi ý ngành",
         summary="Danh sách ngành từ catalog để học sinh tích chọn.",
         description="Hiển thị danh sách ngành trong catalog của IHRD để học sinh tích chọn. Dùng khi học sinh muốn "
                     "xem ngành phù hợp, muốn thêm ngành khác, hoặc nêu tên một ngành muốn chọn. Nếu trả về lỗi, "
                     "nói thật là chưa có trong danh mục và không tự kể tên ngành thay.",
         params=SuggestMajorsParams, arguments=SuggestMajorsArguments, run=_suggest_majors, refs=_refs),
)
