#!/usr/bin/env python3
"""Local receiver for the student-profile partner webhook (specs/002-student-profile-capture/contracts/webhook.md).

Stdlib only. Verifies X-SDA-Signature (v1=hex(HMAC-SHA256(secret, f"{timestamp}.{raw_body}"))) in constant time and a
timestamp skew of at most 300 s, prints one line per request (event, delivery_id, Idempotency-Key, verification
result, masked phone) and answers with the next status of --status (the last one repeats), so retry, permanent
failure and recovery paths can be exercised by hand.

Usage:
  python3 scripts/profile-webhook-receiver.py --secret "$PROFILE_WEBHOOK_SECRET"
  python3 scripts/profile-webhook-receiver.py --secret whsec_xxx --port 9911 --status 503,503,200

studio-api side (.env): PROFILE_WEBHOOK_ENABLED=true, PROFILE_WEBHOOK_URL=http://127.0.0.1:9911/hook,
PROFILE_WEBHOOK_KEY_ID=<any>, PROFILE_WEBHOOK_SECRET=<same as --secret, >= 32 bytes>.

--status examples: "200" always accepts; "503,503,200" fails twice (retryable) then accepts; "400" is a permanent
failure (the delivery becomes `failed`, retry it from the admin page). A bad signature or skew always gets 401, which
studio-api also treats as permanent.

The phone number is never printed in full (+8490***4567). The body is not logged.
"""
import argparse
import hashlib
import hmac
import json
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

MAX_SKEW_SECONDS = 300


def mask_phone(phone: str) -> str:
    return "***" if len(phone) < 8 else f"{phone[:5]}***{phone[-4:]}"


def verify(secret: str, timestamp: str, signature: str, raw_body: bytes, now: float | None = None) -> str:
    """Returns 'ok' or the reason the request is rejected."""
    try:
        ts = int(timestamp)
    except (TypeError, ValueError):
        return "bad_timestamp"
    if abs((now if now is not None else time.time()) - ts) > MAX_SKEW_SECONDS:
        return "timestamp_skew"
    expected = "v1=" + hmac.new(secret.encode(), timestamp.encode() + b"." + raw_body, hashlib.sha256).hexdigest()
    return "ok" if hmac.compare_digest(expected, signature or "") else "bad_signature"


def describe(body: bytes) -> str:
    """Event-specific summary without personal data beyond the masked phone."""
    try:
        doc = json.loads(body)
    except ValueError:
        return "body=not-json"
    data = doc.get("data") or {}
    parts = [f"student_ref={data.get('student_ref')}"]
    if "profile_revision" in data:
        parts.append(f"profile_revision={data['profile_revision']}")
    phone = (data.get("contact") or {}).get("phone")
    if isinstance(phone, str):
        parts.append(f"phone={mask_phone(phone)}")
    if "consent_id" in data:
        parts.append(f"consent_id={data['consent_id']}")
    return " ".join(parts)


class Receiver(ThreadingHTTPServer):
    def __init__(self, address, secret: str, statuses: list[int]):
        super().__init__(address, Handler)
        self.secret = secret
        self.statuses = statuses
        self.count = 0
        self.lock = threading.Lock()

    def next_status(self) -> int:
        with self.lock:
            status = self.statuses[min(self.count, len(self.statuses) - 1)]
            self.count += 1
            return status


class Handler(BaseHTTPRequestHandler):
    server: Receiver

    def do_POST(self) -> None:  # noqa: N802 (http.server naming)
        raw = self.rfile.read(int(self.headers.get("Content-Length") or 0))
        result = verify(self.server.secret, self.headers.get("X-SDA-Timestamp", ""), self.headers.get("X-SDA-Signature", ""), raw)
        status = 401 if result != "ok" else self.server.next_status()
        print(
            f"{time.strftime('%H:%M:%S')} event={self.headers.get('X-SDA-Event')} "
            f"delivery_id={self.headers.get('Idempotency-Key')} key_id={self.headers.get('X-SDA-Key-Id')} "
            f"signature={result} {describe(raw) if result == 'ok' else ''} -> {status}",
            flush=True,
        )
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(b'{"ok":true}' if status < 300 else b'{"ok":false}')

    def log_message(self, *_args) -> None:  # silence the default access log (it would repeat the path only)
        pass


def parse_statuses(raw: str) -> list[int]:
    try:
        statuses = [int(s) for s in raw.split(",") if s.strip()]
    except ValueError:
        statuses = []
    if not statuses or any(not 100 <= s <= 599 for s in statuses):
        raise argparse.ArgumentTypeError("--status must be HTTP codes like 200 or 503,503,200")
    return statuses


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--port", type=int, default=9911)
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--secret", required=True, help="Same value as PROFILE_WEBHOOK_SECRET")
    parser.add_argument("--status", type=parse_statuses, default=[200], help='Response sequence, e.g. "503,503,200" (last repeats)')
    args = parser.parse_args(argv)
    server = Receiver((args.host, args.port), args.secret, args.status)
    print(f"listening on http://{args.host}:{args.port}/ statuses={args.status}", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    return 0


if __name__ == "__main__":
    sys.exit(main())
