#!/usr/bin/env python3
"""Do SC-001, SC-002, SC-003, SC-005 của tính năng student profile capture.

Chỉ đọc (SELECT). Chỉ in số tổng hợp, không in SĐT hay owner_id.
Chỉ dùng stdlib; Python 3.11+.

Phạm vi thời gian: cuộc trò chuyện (execution.conversations.created_at) trong [--from, --to).
Bảng nguồn:
  execution.conversations / execution.messages   (runtime; role='user' là một lượt của học sinh)
  product.student_profile_fields, consent_records, contact_invitations, profile_proposals
Giả định: runtime schema `execution` và `product` nằm trong cùng một database (cùng URL).

Chỉ số:
  SC-001  Cuộc trò chuyện có >=10 tin user mà chủ sở hữu có >=6 trường đã xác nhận
          (source student_confirmed/student_form, không tính nhóm personality) / số cuộc có >=10 tin user.
          Hồ sơ tính theo trạng thái hiện tại của owner, không theo thời điểm cuộc trò chuyện.
  SC-002  Cuộc trò chuyện có consent_records(kind='grant', scopes chứa 'contact', conversation_id = cuộc đó)
          / tất cả cuộc trò chuyện trong kỳ.
  SC-003  (XẤP XỈ) Lời mời liên hệ (outcome 'shown') và đề xuất hồ sơ (profile_proposals) mà sau đó
          học sinh không gửi tin nào nữa trong cuộc trò chuyện / tổng lời mời + đề xuất.
          Xấp xỉ vì: 'shown' có thể là học sinh đã xem nhưng đóng tab; tin sau đó có thể chỉ là
          thao tác giao diện; không phân biệt "rời đi" với "kết thúc tự nhiên".
  SC-005  Số vi phạm (mong đợi 0): cuộc có >2 lời mời chủ động; lời mời tạo sau khi một lời mời
          cùng cuộc đã bị 'dismissed' (so resolved_at); lượt (response_id) có >2 trường hồ sơ được hỏi.
          Mục "agent xin SĐT trong lời chat" không đo được bằng SQL, cần kiểm mẫu thủ công.

Cách chạy (chọn một):
  --psql-url URL          dùng lệnh `psql` (-At -F tab), không cần driver Python.
  --neon-http-url URL     POST {"query","params":[]} tới endpoint /sql của Neon, header
                          Neon-Connection-String lấy từ biến môi trường NEON_CONNECTION_STRING.
                          Tôn trọng HTTPS_PROXY/HTTP_PROXY.
  --dry-run               chỉ in SQL, không kết nối.

Ví dụ:
  python3 scripts/profile-capture-metrics.py --from 2026-12-01 --to 2026-12-15 --dry-run
  python3 scripts/profile-capture-metrics.py --from 2026-12-01 --to 2026-12-15 --psql-url "$DATABASE_URL" --json
  NEON_CONNECTION_STRING=... python3 scripts/profile-capture-metrics.py --from 2026-12-01 \\
      --to 2026-12-15 --neon-http-url https://<host>/sql
"""
from __future__ import annotations

import argparse
import datetime as dt
import json
import subprocess
import sys
import urllib.error
import urllib.request
from pathlib import Path

CATALOG = Path(__file__).resolve().parent.parent / "contracts" / "catalogs" / "profile-fields.v1.json"
MIN_USER_TURNS = 10
MIN_FIELDS = 6


def non_personality_keys() -> list[str]:
    fields = json.loads(CATALOG.read_text(encoding="utf-8"))["fields"]
    keys = [f["key"] for f in fields if f.get("group") != "personality"]
    if not all(k.replace("_", "").isalnum() for k in keys):
        raise SystemExit("catalog chứa field key không hợp lệ")
    return keys


def build_sql(start: dt.date, end: dt.date) -> str:
    keys = ", ".join(f"'{k}'" for k in non_personality_keys())
    return f"""
WITH convs AS (
  SELECT id, owner_id FROM execution.conversations
  WHERE created_at >= '{start.isoformat()}'::timestamptz AND created_at < '{end.isoformat()}'::timestamptz
),
user_turns AS (
  SELECT c.id, c.owner_id, count(*) AS n
  FROM convs c JOIN execution.messages m ON m.conversation_id = c.id AND m.role = 'user'
  GROUP BY c.id, c.owner_id
),
long_convs AS (SELECT id, owner_id FROM user_turns WHERE n >= {MIN_USER_TURNS}),
rich_owners AS (
  SELECT owner_id FROM product.student_profile_fields
  WHERE source IN ('student_confirmed', 'student_form') AND field_key IN ({keys})
  GROUP BY owner_id HAVING count(*) >= {MIN_FIELDS}
),
consent_convs AS (
  SELECT DISTINCT conversation_id FROM product.consent_records
  WHERE kind = 'grant' AND 'contact' = ANY(scopes) AND conversation_id IS NOT NULL
),
prompts AS (
  SELECT i.conversation_id, i.created_at FROM product.contact_invitations i
  WHERE i.outcome = 'shown' AND i.conversation_id IN (SELECT id FROM convs)
  UNION ALL
  SELECT p.conversation_id, p.created_at FROM product.profile_proposals p
  WHERE p.conversation_id IN (SELECT id FROM convs)
),
prompt_flags AS (
  SELECT NOT EXISTS (
    SELECT 1 FROM execution.messages m
    WHERE m.conversation_id = p.conversation_id AND m.role = 'user' AND m.committed_at > p.created_at
  ) AS abandoned
  FROM prompts p
),
proactive_over AS (
  SELECT conversation_id FROM product.contact_invitations
  WHERE proactive AND conversation_id IN (SELECT id FROM convs)
  GROUP BY conversation_id HAVING count(*) > 2
),
after_dismiss AS (
  SELECT i.invitation_id FROM product.contact_invitations i
  WHERE i.conversation_id IN (SELECT id FROM convs) AND EXISTS (
    SELECT 1 FROM product.contact_invitations d
    WHERE d.conversation_id = i.conversation_id AND d.outcome = 'dismissed'
      AND d.resolved_at IS NOT NULL AND i.created_at > d.resolved_at)
),
turn_fields AS (
  SELECT response_id, sum(jsonb_array_length(fields)) AS n FROM product.profile_proposals
  WHERE conversation_id IN (SELECT id FROM convs) GROUP BY response_id
)
SELECT 'SC-001 long convs with >={MIN_FIELDS} confirmed fields' AS metric,
       (SELECT count(*) FROM long_convs WHERE owner_id IN (SELECT owner_id FROM rich_owners))::bigint AS num,
       (SELECT count(*) FROM long_convs)::bigint AS den
UNION ALL SELECT 'SC-002 convs with contact+grant consent',
       (SELECT count(*) FROM convs WHERE id IN (SELECT conversation_id FROM consent_convs))::bigint,
       (SELECT count(*) FROM convs)::bigint
UNION ALL SELECT 'SC-003 prompts with no later user message (approx)',
       (SELECT count(*) FROM prompt_flags WHERE abandoned)::bigint, (SELECT count(*) FROM prompt_flags)::bigint
UNION ALL SELECT 'SC-005 convs with >2 proactive invitations (want 0)',
       (SELECT count(*) FROM proactive_over)::bigint, (SELECT count(*) FROM convs)::bigint
UNION ALL SELECT 'SC-005 invitations after a dismissed one (want 0)',
       (SELECT count(*) FROM after_dismiss)::bigint,
       (SELECT count(*) FROM product.contact_invitations WHERE conversation_id IN (SELECT id FROM convs))::bigint
UNION ALL SELECT 'SC-005 turns asking >2 profile fields (want 0)',
       (SELECT count(*) FROM turn_fields WHERE n > 2)::bigint, (SELECT count(*) FROM turn_fields)::bigint
""".strip()


def run_psql(url: str, sql: str) -> list[tuple[str, int, int]]:
    proc = subprocess.run(
        ["psql", url, "-X", "-v", "ON_ERROR_STOP=1", "-At", "-F", "\t", "-c", sql],
        capture_output=True, text=True, check=False,
    )
    if proc.returncode != 0:
        raise SystemExit(f"psql lỗi (exit {proc.returncode}): {proc.stderr.strip()[:500]}")
    rows = []
    for line in proc.stdout.splitlines():
        parts = line.split("\t")
        if len(parts) == 3:
            rows.append((parts[0], int(parts[1]), int(parts[2])))
    return rows


def run_neon_http(url: str, conn: str, sql: str) -> list[tuple[str, int, int]]:
    req = urllib.request.Request(
        url, data=json.dumps({"query": sql, "params": []}).encode(), method="POST",
        headers={"Content-Type": "application/json", "Neon-Connection-String": conn},
    )
    try:
        with urllib.request.urlopen(req, timeout=60) as resp:  # honours HTTPS_PROXY via env
            body = json.load(resp)
    except urllib.error.HTTPError as e:
        raise SystemExit(f"Neon HTTP {e.code}: {e.read().decode(errors='replace')[:300]}")
    except urllib.error.URLError as e:
        raise SystemExit(f"Neon HTTP không kết nối được: {e.reason}")
    out = []
    for r in body.get("rows", []):
        vals = list(r.values()) if isinstance(r, dict) else r
        out.append((str(vals[0]), int(vals[1]), int(vals[2])))
    return out


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--from", dest="start", required=True, type=dt.date.fromisoformat, help="YYYY-MM-DD (gồm)")
    ap.add_argument("--to", dest="end", required=True, type=dt.date.fromisoformat, help="YYYY-MM-DD (không gồm)")
    ap.add_argument("--psql-url", help="connection string cho lệnh psql")
    ap.add_argument("--neon-http-url", help="URL endpoint /sql của Neon; cần env NEON_CONNECTION_STRING")
    ap.add_argument("--json", action="store_true", help="in JSON thay vì bảng")
    ap.add_argument("--dry-run", action="store_true", help="chỉ in SQL")
    a = ap.parse_args()
    if a.end <= a.start:
        ap.error("--to phải sau --from")
    sql = build_sql(a.start, a.end)
    if a.dry_run:
        print(sql)
        return 0
    if bool(a.psql_url) == bool(a.neon_http_url):
        ap.error("chọn đúng một trong --psql-url hoặc --neon-http-url (hoặc --dry-run)")
    if a.psql_url:
        rows = run_psql(a.psql_url, sql)
    else:
        import os
        conn = os.environ.get("NEON_CONNECTION_STRING")
        if not conn:
            ap.error("thiếu biến môi trường NEON_CONNECTION_STRING")
        rows = run_neon_http(a.neon_http_url, conn, sql)
    result = [{"metric": m, "numerator": n, "denominator": d,
               "ratio": round(n / d, 4) if d else None} for m, n, d in rows]
    if a.json:
        print(json.dumps({"from": a.start.isoformat(), "to": a.end.isoformat(), "metrics": result}, ensure_ascii=False, indent=2))
    else:
        print(f"{'metric':<60} {'num':>7} {'den':>7} {'ratio':>8}")
        for r in result:
            ratio = "n/a" if r["ratio"] is None else f"{r['ratio']:.1%}"
            print(f"{r['metric']:<60} {r['numerator']:>7} {r['denominator']:>7} {ratio:>8}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
