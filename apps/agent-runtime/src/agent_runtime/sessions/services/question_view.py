"""Project a pinned definition item into its public question view."""
from pydantic import ValidationError

from agent_runtime.sessions.errors import RuntimeSessionError
from agent_runtime.sessions.schemas.activity import AssessmentQuestion
from agent_runtime.sessions.schemas.common import JsonObject


def _view_question(question: JsonObject | None) -> AssessmentQuestion:
    """Display content comes verbatim from the pinned definition: prompt -> title, choices -> options."""
    try:
        return AssessmentQuestion(question_id=question["question_id"], title=question["prompt"], options=tuple(
            {"id": choice["option_id"], "label": choice["label"]} for choice in question["choices"]))
    except (ValidationError, KeyError, TypeError):
        raise RuntimeSessionError(422, "ENGINE_FAILURE") from None
