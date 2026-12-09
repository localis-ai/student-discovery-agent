"""Vietnamese mobile numbers typed in chat (FR-023, FR-027): found for the contact form's prefill, redacted everywhere else.

A phone number only ever enters through the contact form. A number the student types is never stored, traced or
sent to a model: ``redact_phones`` replaces it before the turn runs, and ``find_phones`` hands the national form to
``phone_guard`` (the only reader) so the form can be prefilled for the student to check.
"""
import re

REDACTED = "[SĐT]"
# 0 / 84 / +84, a mobile prefix digit (3|5|7|8|9), then 8 more digits; spaces, dots and dashes may separate them.
_PHONE = re.compile(r"(?<![\d+])(?:\+?84|0)[\s.\-]*[35789](?:[\s.\-]*\d){8}(?!\d)")


def national(match: str) -> str:
    """``+84 901 234 567`` / ``0901.234.567`` -> ``0901234567``."""
    digits = re.sub(r"\D", "", match)
    return "0" + digits[2:] if digits.startswith("84") else digits


def find_phones(text: str) -> tuple[str, ...]:
    """Every distinct number in the text, in national form, in order of appearance."""
    return tuple(dict.fromkeys(national(found.group()) for found in _PHONE.finditer(text or "")))


def redact_phones(text: str) -> str:
    return _PHONE.sub(REDACTED, text) if text else text
