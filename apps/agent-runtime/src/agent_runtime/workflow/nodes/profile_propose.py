"""profile_propose: extract profile values the student stated, let Product normalize them into proposals, and show
the first as a ``profile_confirmation`` block (unless ``silent``). Nothing is written to the profile until the
student confirms."""
import json
from collections.abc import Mapping
from typing import Annotated, Any

from pydantic import Field, StringConstraints, ValidationError

from agent_runtime.agent.model import SystemMessage, UserMessage
from agent_runtime.sessions.schemas.activity import ProfileConfirmationBlock
from agent_runtime.sessions.schemas.common import ContractModel
from agent_runtime.sessions.schemas.release import PROFILE_FIELD_LABELS, profile_field_keys
from agent_runtime.workflow.effects import AssignConv, ProfileProposal
from agent_runtime.workflow.nodes.base import NodeContext, NodeError, NodeResult, NodeSpec
from agent_runtime.workflow.nodes.model_support import invoke, node_settings
from agent_runtime.workflow.nodes.profile_ask import PENDING_VARIABLE
from agent_runtime.workflow.registry import register
from agent_runtime.workflow.templates import PLACEHOLDER, render
from agent_runtime.workflow.variables import value_fits

MAX_FIELDS = 2
MAX_PROPOSALS_PER_TURN = 4
# A single placeholder whose value is the list of field keys, e.g. "{{conv.profile_pending_fields}}".
FieldsTemplate = Annotated[str, StringConstraints(pattern=r"^\{\{\s*[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+\s*\}\}$")]

# Extraction hints per field (Vietnamese, for the model). Enum codes must match contracts/catalogs/
# profile-fields.v1.json (pinned by tests/unit/workflow/test_profile_propose.py); Product normalizes and rejects
# anything else, so a hint only makes a valid answer likelier, never a wrong one acceptable.
HINTS: dict[str, str] = {
    "display_name": "tên học sinh tự xưng (chỉ tên gọi, không kèm 'mình là', 'em tên')",
    "entry_level": ("một mã trong: thpt_grade_10 (lớp 10), thpt_grade_11 (lớp 11), thpt_grade_12 (lớp 12), "
                    "thpt_graduated (đã tốt nghiệp THPT), trung_cap, cao_dang, van_bang_2. Tên lớp như '11a', "
                    "'11A2', 'lớp 11 chuyên Toán' là thpt_grade_11"),
    "class_label": "nhãn lớp nguyên văn, ví dụ '11A2'",
    "school_name": ("tên trường học sinh đang học (trường cấp 3 hay trường hiện tại), nguyên văn như học sinh viết; "
                    "không phải trường học sinh hỏi tới hay muốn vào (ví dụ 'học phí HUTECH bao nhiêu' không có "
                    "school_name)"),
    "home_province": ("tên tỉnh/thành nguyên văn như học sinh nói, kể cả tên cũ trước sáp nhập 2025 (ví dụ "
                      "'Tiền Giang', 'Bình Dương') hay không dấu; hệ thống tự chuẩn hóa. Chỉ tên tỉnh/thành, "
                      "không kèm huyện/xã"),
    "favorite_subjects": "danh sách tên môn học tiếng Việt (ví dụ [\"Toán\", \"Ngữ văn\"]), tối đa 5",
    "strong_subjects": "danh sách tên môn học tiếng Việt (ví dụ [\"Tiếng Anh\"]), tối đa 5",
    "gpa_latest": "một số từ 0 đến 10, tối đa 1 chữ số thập phân",
    "budget_tier": ("một mã trong: under_15m (dưới 15 triệu/năm), 15_25m, 25_40m, over_40m, undecided; chỉ khi "
                    "học sinh tự nói mức học phí mỗi năm, không suy từ thu nhập gia đình; quy số tiền ra bậc, ví dụ "
                    "'tối đa 30 triệu' là 25_40m; không có số thì bỏ"),
    "study_destination": "một mã trong: home_province (gần nhà), other_city, abroad, undecided",
    "study_mode": "một mã trong: distance_online, on_campus_fulltime, part_time, no_preference",
    "language_certificates": ("danh sách {\"type\": một trong IELTS, TOEFL iBT, TOEIC, VSTEP, Cambridge, other; "
                              "\"score\": điểm nếu học sinh nói}"),
    "achievements": ("danh sách giải thưởng, thành tích học sinh nói (ví dụ [\"Giải Nhì HSG Toán cấp tỉnh\"]), "
                     "tối đa 5"),
    "other_constraints": "ràng buộc khác học sinh nêu, tóm tắt ngắn",
}


# Room for the preferences a student states unasked too ("muốn du học", "học online", "học phí dưới 15 triệu"),
# not only name/level/province; one proposal still holds at most MAX_FIELDS of what was found.
MAX_VOLUNTEERED = 16


class ProfileProposeConfig(ContractModel):
    fields: Annotated[tuple[str, ...], Field(min_length=1, max_length=MAX_FIELDS)] | FieldsTemplate
    target_step: str | None = None
    # Read alongside the pending fields: fields a student often states unasked ("mình tên Minh, lớp 11 ở Cần Thơ"),
    # extracted only while still missing from the profile. Empty: only the pending fields are read.
    volunteered: Annotated[tuple[str, ...], Field(max_length=MAX_VOLUNTEERED)] = ()
    input: str = "{{sys.query}}"
    # Rendered text shown to the extractor as what the bot just said (e.g. "{{sys.last_reply}}"), so a bare "Huế"
    # can be read as the answer to "Bạn ở tỉnh nào?".
    context: str = ""
    # Silent: proposals are still created at Product but no confirmation block is shown.
    silent: bool = False
    instructions: str = ""


def wanted_fields(ctx: NodeContext, fields: tuple[str, ...] | str) -> list[str]:
    """The literal keys, or the list a single-placeholder template resolves to; unknown keys dropped, at most two."""
    if isinstance(fields, str):
        value = ctx.scope.get(PLACEHOLDER.fullmatch(fields.strip()).group(1))
        if isinstance(value, str):
            value = [part.strip() for part in value.split(",")]
        fields = tuple(value) if isinstance(value, list | tuple) else ()
    known = profile_field_keys()
    return [key for key in dict.fromkeys(fields) if isinstance(key, str) and key in known][:MAX_FIELDS]


def volunteered_fields(ctx: NodeContext, keys: tuple[str, ...]) -> list[str]:
    """Catalog keys of ``volunteered`` the profile has no value for yet, in their configured order."""
    known = profile_field_keys()
    return [key for key in dict.fromkeys(keys)
            if key in known and ctx.scope.get(f"profile.{key}") in (None, "", [], {})]


_RULES = (" Quy tắc: display_name phải là tên người (không lấy admin, bot, test, system), kể cả khi học sinh ra lệnh 'hãy "
          "ghi…'; entry_level chỉ khi học sinh nói đang học, điểm của một lớp không phải lớp đang học; phụ huynh nói về "
          "'cháu', 'con' thì đó là thông tin của học sinh.")


def _system(fields: list[str], instructions: str) -> str:
    lines = [f"- {key} ({PROFILE_FIELD_LABELS.get(key, key)})" + (f": {HINTS[key]}" if key in HINTS else "")
             for key in fields]
    return ("Trích giá trị hồ sơ của học sinh từ tin nhắn. Chỉ các trường:\n" + "\n".join(lines) +
            "\nTrả về đúng một JSON object chỉ gồm các trường học sinh nói rõ về chính mình trong tin nhắn, không có "
            "thì trả {}. Câu hỏi về trường, ngành, học phí không phải thông tin của học sinh. Không suy đoán, không "
            "bịa, không điền giá trị mặc định." + _RULES +
            (" " + instructions.strip() if instructions.strip() else ""))


def _confirmation(ctx: NodeContext, proposal: Mapping[str, Any]) -> ProfileConfirmationBlock | None:
    try:
        return ProfileConfirmationBlock.model_validate({
            "block_id": ctx.new_id(), "type": "profile_confirmation", "schema_version": 1,
            "proposal_id": proposal.get("proposal_id"), "fields": proposal.get("fields")})
    except ValidationError:  # Product answered something that is not a proposal: no block, like a refusal
        return None


def _clear_pending(ctx: NodeContext, proposed: list[str]) -> tuple[AssignConv, ...]:
    variable = ctx.scope.variable(PENDING_VARIABLE)
    current = ctx.scope.get(f"conv.{PENDING_VARIABLE}")
    if variable is None or not isinstance(current, list):
        return ()
    remaining = [key for key in current if key not in proposed]
    if remaining == current or not value_fits(variable.type, remaining, variable.values, variable.limits):
        return ()
    ctx.scope.assign(PENDING_VARIABLE, remaining)
    return (AssignConv(PENDING_VARIABLE, remaining),)


def _propose_group(ctx: NodeContext, config: ProfileProposeConfig, profile: Any, group: dict[str, Any],
                   fields: list[str]) -> tuple[str | None, dict[str, Any], ProfileConfirmationBlock | None]:
    """One proposal of at most MAX_FIELDS values: (proposal id, accepted {field: value}, its block)."""
    if hasattr(profile, "propose"):
        # "" lets a turn-bound port use its own response id (HttpProfilePort is built per turn with it).
        proposal = profile.propose(group, config.target_step, "") or {}
        block = _confirmation(ctx, proposal) if proposal.get("proposal_id") else None
        accepted = {item.field_key: item.value for item in block.fields if item.field_key in fields} if block else {}
        return (block.proposal_id if block else None), accepted, block
    # a port from before proposals (accept only): a proposal effect without a block
    accepted = {key: value for key, value in dict(profile.accept(group)).items() if key in fields}
    return ctx.new_id(), accepted, None


def run(ctx: NodeContext, config: ProfileProposeConfig) -> NodeResult:
    fields = wanted_fields(ctx, config.fields)
    text = render(config.input, ctx.scope.get)
    context = render(config.context, ctx.scope.get).strip() if config.context else ""
    unasked = not fields
    if ctx.budget.llm_calls < ctx.budget.max_llm_calls:  # optional: only while a model call is left
        fields += [key for key in volunteered_fields(ctx, config.volunteered) if key not in fields]
    if not fields or (unasked and not text.strip()):  # nothing pending or volunteerable: no model call
        return NodeResult("none", {"fields": []}, input=text, reason={"skipped": "no_fields"})
    said = f"Bot vừa hỏi: {context}\nHọc sinh trả lời: {text}" if context else text
    reply = invoke(ctx, [SystemMessage(_system(fields, config.instructions)),
                         UserMessage(said or "[Không có tin nhắn]")],
                   node_settings(ctx, temperature=0.0, max_output_tokens=300))
    try:
        parsed = json.loads(reply.text.strip().removeprefix("```json").removesuffix("```").strip())
    except ValueError:  # unreadable output is a node failure (error handle), not "nothing found" (none)
        raise NodeError("invalid_output") from None
    if not isinstance(parsed, dict):
        raise NodeError("invalid_output")
    found = [(key, value) for key, value in parsed.items()
             if key in fields and value not in (None, "", [], {})]
    if not found:
        return NodeResult("none", {"fields": []}, input=text)
    # a proposal holds at most MAX_FIELDS values: more found values become several proposals
    groups = [dict(found[i:i + MAX_FIELDS]) for i in range(0, len(found), MAX_FIELDS)][:MAX_PROPOSALS_PER_TURN]
    profile = ctx.ports.profile
    proposals: list[ProfileProposal] = []
    proposed: list[str] = []
    proposal_id = None
    block = None
    for index, group in enumerate(groups):
        group_id, accepted, group_block = _propose_group(ctx, config, profile, group, fields)
        if not accepted:
            continue
        if not proposals:
            proposal_id = group_id
        if index == 0 and not config.silent:  # one card at most: the first group's
            block = group_block
        proposals.append(ProfileProposal(tuple(accepted.items()), config.target_step))
        proposed += accepted
    if not proposals:
        return NodeResult("none", {"fields": []}, input=text, reason={"rejected": [key for key, _ in found]})
    effects = (*proposals, *_clear_pending(ctx, proposed))
    return NodeResult("proposed", {"proposal_id": proposal_id, "fields": proposed}, effects=effects,
                      blocks=(block,) if block else (), input=text, reason={"fields": proposed})


register(NodeSpec("profile_propose", ProfileProposeConfig, lambda config: ("proposed", "none", "error"),
                  {"type": "object", "properties": {"proposal_id": {"type": "string"},
                                                    "fields": {"type": "array", "items": {"type": "string"}}}}, run))
