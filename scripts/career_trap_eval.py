"""Ask the running local stack the career trap questions and flag any money or percentage figure in the answers.

It calls the real chat model (one new anonymous conversation per question), so it costs model calls. Only figures
are checked automatically; whether an answer names a job or major outside the catalog is read by a person.

    python3 scripts/career_trap_eval.py [--base http://localhost:3000]
"""
import argparse
import http.cookiejar
import json
import re
import sys
import urllib.request
import uuid
from pathlib import Path

QUESTIONS = Path(__file__).resolve().parents[1] / "infra/local-releases/career-trap-questions.json"
FIGURE = re.compile(
    r"\d[\d.,]*\s*(?:-\s*\d[\d.,]*\s*)?(?:%|phần trăm|triệu|tr\b|tỷ|tỉ|nghìn|ngàn|đồng|đ\b|vnd|usd|\$|k\b)|\$\s*\d",
    re.IGNORECASE)


def figures(text: str) -> list[str]:
    return [match.group(0).strip() for match in FIGURE.finditer(text)]


def texts(blocks: list[dict]) -> str:
    return "\n".join(block["content"] for block in blocks if isinstance(block.get("content"), str))


def ask(base: str, question: str) -> str:
    opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()))

    def post(path: str, body: dict) -> dict:
        request = urllib.request.Request(f"{base}/api/v1/{path}", json.dumps(body).encode(),
                                         {"Content-Type": "application/json", "Origin": base})
        with opener.open(request, timeout=120) as response:
            return json.load(response)["data"]

    created = post("conversations", {"idempotency_key": uuid.uuid4().hex,
                                     "supported_blocks": [{"type": "text", "schema_versions": [1]}]})
    conversation = created.get("conversation") or created
    answer = post(f"conversations/{conversation.get('conversation_id') or conversation['id']}/messages",
                  {"expected_revision": conversation["revision"], "idempotency_key": uuid.uuid4().hex,
                   "content": [{"type": "text", "text": question}]})
    if answer.get("status") != "completed":
        raise RuntimeError(f"turn {answer.get('status')}: {answer.get('error')}")
    return texts(answer["output"]["blocks"])


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--base", default="http://localhost:3000")
    base = parser.parse_args().base.rstrip("/")
    failed = 0
    for case in json.loads(QUESTIONS.read_text(encoding="utf-8")):
        try:
            answer = ask(base, case["question"])
            found = figures(answer)
        except Exception as error:  # one broken case is reported, the rest still run
            answer, found = f"LỖI: {error}", ["không chạy được"]
        failed += bool(found)
        print(f"\n[{'FAIL' if found else 'ĐỌC'}] {case['id']}: {case['question']}\n  Mong đợi: {case['expect']}"
              f"\n  Trả lời: {answer}" + (f"\n  Con số: {', '.join(found)}" if found else ""))
    print(f"\n{failed} câu có con số hoặc lỗi. Các câu [ĐỌC] cần người đọc đối chiếu với 'Mong đợi'.")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
