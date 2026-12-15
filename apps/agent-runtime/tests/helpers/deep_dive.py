"""A valid deep-dive (definition 3.0) document for tests."""

from copy import deepcopy

LABELS = ("Hoàn toàn không", "Không lắm", "Bình thường", "Khá thích", "Rất thích")


def valid_deep_dive_doc(house_id: str = "house_r") -> dict:
    letter = house_id[-1]
    questions = [
        {
            "question_id": f"q_deep_{letter}_{n:02d}",
            "house_id": house_id,
            "item_order": n,
            "prompt": f"Câu {n} của nhóm {letter.upper()}?",
            "choices": [
                {"option_id": f"q_deep_{letter}_{n:02d}_opt_{r}", "label": LABELS[r - 1], "rating": r}
                for r in range(1, 6)
            ],
        }
        for n in range(1, 10)
    ]
    return deepcopy(
        {
            "schema_version": "3.0",
            "definition_id": f"riasec_deep_{house_id}_vi",
            "definition_version": "1.0.0",
            "engine_version": "career-assessment-v1",
            "is_demo": True,
            "house": {
                "house_id": house_id,
                "name": "Người Kể Chuyện",
                "strengths": ["Khéo tay"],
                "tendencies": ["Thích thực hành"],
                "suggested_fields": ["Kỹ thuật xây dựng"],
                "quote": "Bàn tay khéo léo.",
            },
            "questions": questions,
            "scoring": {
                "algorithm": "mean_rating",
                "rating_scale": [1, 5],
                "level_thresholds": {"medium_from": 2.5, "high_from": 3.5},
            },
            "templates": {
                "intro": "Chín câu về nhóm {house_name}.",
                "level_high": "{display_name} ơi, bạn nổi trội ở nhóm {house_name}.",
                "level_medium": "{display_name} ơi, bạn có khá nhiều nét của nhóm {house_name}.",
                "level_low": "{display_name} ơi, lần này chưa thấy rõ nét của nhóm {house_name}; bạn có thể làm lại bài khám phá.",
            },
        }
    )
