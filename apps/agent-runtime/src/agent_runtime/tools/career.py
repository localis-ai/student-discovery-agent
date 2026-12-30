"""The career tools: majors, the occupations of a major and one occupation, all from the catalog knowledge base.

The catalog is read whole, not searched: which majors to offer is a rule over their metadata, and a major the
catalog does not hold is never shown. One state per turn, so two calls build one conversation-long "already offered".
"""
from collections.abc import Callable, Iterator, Mapping
from typing import Annotated, Any, Literal
from uuid import uuid4

from pydantic import Field, StringConstraints, model_validator
from pydantic_core import PydanticCustomError

from agent_runtime.career.catalog import (
    Major,
    Occupation,
    Origin,
    chosen_entries,
    find_entry,
    niches_of,
    occupations_of,
    parse_majors,
    parse_occupations,
    suggest,
)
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


MAX_MAJOR_LISTS = 3  # one occupation_list per chosen major
MAX_OCCUPATIONS = 30  # OccupationListBlock


class ListOccupationsParams(ContractModel):
    catalog_knowledge_base_id: OpaqueId
    max_selected: Annotated[int, Field(strict=True, ge=1, le=10)] = 10  # how many occupations the profile keeps


class ShowOccupationParams(ContractModel):
    catalog_knowledge_base_id: OpaqueId


class ListOccupationsArguments(ContractModel):
    majors: Annotated[tuple[Annotated[str, StringConstraints(max_length=200)], ...],
                      Field(max_length=MAX_MAJOR_LISTS)] = Field(
        default=(), description="Tên hoặc major_id của ngành. Để trống: các ngành học sinh đã lưu.")


class ShowOccupationArguments(ContractModel):
    occupation: Annotated[str, StringConstraints(min_length=1, max_length=200)] = Field(
        description="Tên hoặc id của nghề hay ngách nghề.")


class ProposeInterestParams(ContractModel):
    catalog_knowledge_base_id: OpaqueId
    max_majors: Annotated[int, Field(strict=True, ge=1, le=3)] = 3
    max_occupations: Annotated[int, Field(strict=True, ge=1, le=10)] = 10


class ProposeInterestArguments(ContractModel):
    majors: Annotated[tuple[Annotated[str, StringConstraints(max_length=200)], ...], Field(max_length=3)] = Field(
        default=(), description="Tên ngành học sinh nói mình thích hoặc muốn theo.")
    occupations: Annotated[tuple[Annotated[str, StringConstraints(max_length=200)], ...], Field(max_length=10)] = Field(
        default=(), description="Tên nghề hoặc ngách học sinh nói mình thích hoặc muốn theo.")

    @model_validator(mode="after")
    def names_something(self) -> "ProposeInterestArguments":
        if not self.majors and not self.occupations:
            raise PydanticCustomError("interest_required", "cần ít nhất một ngành hoặc nghề")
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
    def __init__(self, world: TurnWorld, params: SuggestMajorsParams | None = None, *,
                 list_params: ListOccupationsParams | None = None, show_params: ShowOccupationParams | None = None,
                 propose_params: ProposeInterestParams | None = None,
                 new_id: Callable[[], str] = lambda: uuid4().hex):
        self._world, self._params, self._new_id = world, params, new_id
        self._list_params, self._show_params = list_params, show_params
        self._propose_params = propose_params
        self._documents: dict[str, list] = {}
        previous = getattr(world.view, "latest_blocks", {}).get("major_choices")
        self._seen: list[str] = list(previous.get("seen_ids", ())) if previous else []

    def _read(self, params) -> list:
        """Every active document of the tool's catalog, read once per turn."""
        if params is None or self._world.knowledge is None:
            raise ToolError("knowledge_unavailable")
        kb_id = params.catalog_knowledge_base_id
        if kb_id not in self._documents:
            documents = self._world.knowledge.documents(kb_id)
            if isinstance(documents, KnowledgeUnavailable):
                raise ToolError("knowledge_unavailable")
            self._documents[kb_id] = documents
        return self._documents[kb_id]

    def _majors(self, params) -> tuple[Major, ...]:
        majors = parse_majors(self._read(params))
        if not majors:
            raise ToolError("catalog_empty")
        return majors

    def _saved(self, field: str) -> list[str]:
        profile = self._world.profile.snapshot() if self._world.profile is not None else {}
        return [name for name in profile.get(field) or () if isinstance(name, str)]

    def suggest_majors(self, arguments: SuggestMajorsArguments) -> Answered:
        majors = self._majors(self._params)
        saved = self._saved("interested_career_groups")
        excluded = set(arguments.exclude_major_ids)
        chosen = [major for major in chosen_entries(majors, saved) if major.major_id not in excluded]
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

    def list_occupations(self, arguments: ListOccupationsArguments) -> Answered:
        majors = self._majors(self._list_params)
        occupations = parse_occupations(self._read(self._list_params))
        if arguments.majors:
            wanted = [find_entry(majors, name, key="major_id") for name in arguments.majors]
        else:
            wanted = list(chosen_entries(majors, self._saved("interested_career_groups")))
            if not wanted:
                raise ToolError("no_major_chosen")
        if None in wanted:
            raise ToolError("major_not_in_catalog")
        wanted = list({major.major_id: major for major in wanted}.values())[:MAX_MAJOR_LISTS]
        saved = self._saved("interested_occupations")
        blocks, shown, missing = [], [], []
        for major in wanted:
            listed = occupations_of(occupations, major.major_id)[:MAX_OCCUPATIONS]
            if not listed:
                missing.append(major.name)
                continue
            blocks.append(self._list_block(major, listed, occupations, saved))
            shown.append({"major": major.name, "occupations": [item.name for item in listed]})
        if not blocks:
            raise ToolError("no_occupation_for_major")
        note = f"Ngành {', '.join(missing)} chưa có nội dung nghề trong danh mục." if missing else ""
        return Answered({"shown": shown, "missing_note": note,
                         "note": "Danh sách nghề đã hiển thị cho học sinh. Không chép lại danh sách."},
                        blocks=tuple(blocks))

    def _list_block(self, major: Major, listed: tuple[Occupation, ...], occupations: tuple[Occupation, ...],
                    saved: list[str]):
        from agent_runtime.sessions.schemas.activity import OccupationListBlock

        chosen = chosen_entries(listed, saved)
        names = {name.casefold() for item in chosen for name in (item.name, *item.aliases)}
        limit = self._list_params.max_selected
        return OccupationListBlock(
            block_id=self._new_id(), type="occupation_list", schema_version=1, major_id=major.major_id,
            title=f"Nghề của ngành {major.name}"[:300], max_select=limit,
            items=[{"occupation_id": item.occupation_id, "name": item.name, "one_liner": item.one_liner,
                    "niches": [{"niche_id": niche.occupation_id, "name": niche.name}
                               for niche in niches_of(occupations, item.occupation_id)[:20]],
                    "document_id": item.document_id, "revision": item.revision} for item in listed],
            selected_ids=tuple(item.occupation_id for item in chosen)[:limit],
            replaces=tuple(name for name in saved if name.casefold() in names))

    def show_occupation(self, arguments: ShowOccupationArguments) -> Answered:
        from agent_runtime.sessions.schemas.activity import OccupationCardBlock

        documents = self._read(self._show_params)
        occupations = parse_occupations(documents)
        entry = find_entry(occupations, arguments.occupation, key="occupation_id")
        if entry is None:
            raise ToolError("occupation_not_in_catalog")
        if entry.niche:
            parents = [item.name for item in occupations if item.occupation_id in entry.parent_ids]
        else:
            parents = [major.name for major in parse_majors(documents) if major.major_id in entry.parent_ids]
        niches = () if entry.niche else niches_of(occupations, entry.occupation_id)[:20]
        block = OccupationCardBlock(
            block_id=self._new_id(), type="occupation_card", schema_version=1, occupation_id=entry.occupation_id,
            title=entry.name, parents=tuple(parents[:20]),
            sections=[{"key": key, "label": label, "markdown": text} for key, label, text in entry.sections],
            niches=[{"niche_id": niche.occupation_id, "name": niche.name} for niche in niches],
            notice=entry.notice, document_id=entry.document_id, revision=entry.revision)
        return Answered({"name": entry.name, "parents": parents, "niches": [niche.name for niche in niches],
                         "sections": {label: text for _, label, text in entry.sections},
                         "note": "Thẻ nghề đã hiển thị cho học sinh. Tóm tắt 2–3 câu đúng điều học sinh hỏi, chỉ "
                                 "dùng nội dung này, không thêm lương hay số liệu."},
                        blocks=(block,))

    def propose_interest(self, arguments: ProposeInterestArguments) -> Answered:
        """What the student said they like, checked against the catalog, as a proposal they confirm. New values come
        first and saved ones are kept while there is room, so the card shows the list exactly as it would be saved."""
        from agent_runtime.sessions.schemas.activity import ProfileConfirmationBlock

        params = self._propose_params
        majors = self._majors(params)
        occupations = parse_occupations(self._read(params))
        profile = self._world.profile
        if profile is None or not hasattr(profile, "propose"):
            raise ToolError("profile_unavailable")
        fields: dict[str, list[str]] = {}
        for field, names, entries, key, limit, unknown in (
                ("interested_career_groups", arguments.majors, majors, "major_id", params.max_majors,
                 "major_not_in_catalog"),
                ("interested_occupations", arguments.occupations, occupations, "occupation_id",
                 params.max_occupations, "occupation_not_in_catalog")):
            if not names:
                continue
            found = [find_entry(entries, name, key=key) for name in names]
            if None in found:
                raise ToolError(unknown)
            saved = self._saved(field)
            held = {entry.name for entry in chosen_entries(entries, saved)}
            new = [entry.name for entry in found if entry.name not in held]
            if new:
                fields[field] = list(dict.fromkeys([*new, *saved]))[:limit]
        if not fields:
            raise ToolError("already_saved")
        proposal = profile.propose(fields, "career_explore", "") or {}
        if not proposal.get("proposal_id"):
            raise ToolError("proposal_rejected")
        block = ProfileConfirmationBlock.model_validate({
            "block_id": self._new_id(), "type": "profile_confirmation", "schema_version": 1,
            "proposal_id": proposal["proposal_id"], "fields": proposal.get("fields")})
        return Answered({"proposed": fields,
                         "note": "Chưa lưu. Thẻ xác nhận đã hiển thị; chỉ viết một câu mời học sinh xác nhận, không "
                                 "nói là đã lưu."}, blocks=(block,))


def _open(world: TurnWorld) -> CareerTools | None:
    def params(name: str, model):
        binding = world.view.agent.tool(name)
        return None if binding is None else model.model_validate(binding.params)

    suggest_params = params("career.suggest_majors", SuggestMajorsParams)
    list_params = params("career.list_occupations", ListOccupationsParams)
    show_params = params("career.show_occupation", ShowOccupationParams)
    propose_params = params("career.propose_interest", ProposeInterestParams)
    if not any((suggest_params, list_params, show_params, propose_params)):
        return None
    return CareerTools(world, suggest_params, list_params=list_params, show_params=show_params,
                       propose_params=propose_params)


CAREER = Group("career", _open, unavailable="career_unavailable")


def _run(method: str) -> Callable[[Call], Answered]:
    def run(call: Call) -> Answered:
        if call.state is None:
            raise ToolError("career_unavailable")
        return getattr(call.state, method)(call.arguments)

    return run


def _refs(params: Any, ports: RefPorts, agent: Any) -> Iterator[Ref]:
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
         params=SuggestMajorsParams, arguments=SuggestMajorsArguments, run=_run("suggest_majors"), refs=_refs),
    Tool(name="career.list_occupations", version=1, kind="query", group=CAREER, label="Nghề theo ngành",
         summary="Danh sách nghề và ngách của ngành từ catalog.",
         description="Hiển thị các nghề và ngách nghề của ngành để học sinh xem và chọn. Dùng khi học sinh hỏi ngành "
                     "đó làm nghề gì. Nếu trả về lỗi, nói thật là danh mục chưa có và không tự kể tên nghề thay.",
         params=ListOccupationsParams, arguments=ListOccupationsArguments, run=_run("list_occupations"), refs=_refs),
    Tool(name="career.show_occupation", version=1, kind="query", group=CAREER, label="Thẻ nghề",
         summary="Thẻ nội dung một nghề hoặc ngách từ catalog.",
         description="Hiển thị thẻ của một nghề hoặc ngách nghề. Dùng khi học sinh hỏi một nghề cụ thể làm gì, cần "
                     "kỹ năng gì, học gì. Nếu trả về lỗi, nói thật là danh mục chưa có nghề này.",
         params=ShowOccupationParams, arguments=ShowOccupationArguments, run=_run("show_occupation"), refs=_refs),
    Tool(name="career.propose_interest", version=1, kind="query", group=CAREER, label="Đề xuất ngành, nghề quan tâm",
         summary="Thẻ xác nhận ngành/nghề học sinh nói bằng lời.",
         description="Khi học sinh tự nói mình thích hoặc muốn theo một ngành hay nghề, hiện thẻ để học sinh xác "
                     "nhận lưu. Không dùng khi học sinh chỉ hỏi thông tin. Nếu trả về lỗi not_in_catalog, nói thật "
                     "là danh mục chưa có mục đó.",
         params=ProposeInterestParams, arguments=ProposeInterestArguments, run=_run("propose_interest"), refs=_refs),
)
