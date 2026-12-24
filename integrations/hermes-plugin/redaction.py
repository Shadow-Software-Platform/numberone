"""Deterministic secret redaction and safe identifier helpers for the Number One Hermes plugin.

Zero external dependencies. Mirrors Number One's redaction boundaries so tokens, keys,
passwords, and URL credentials never leave the host in Bridge payloads or tool responses.
"""

from __future__ import annotations

import hashlib
import re
from typing import Any
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

_SAFE_ID_CHARS = frozenset("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._:-")
_SAFE_TAG_CHARS = frozenset("abcdefghijklmnopqrstuvwxyz0123456789._:/-")

_SENSITIVE_QUERY_KEYS = frozenset(
    {
        "token",
        "access_token",
        "refresh_token",
        "api_key",
        "apikey",
        "key",
        "secret",
        "password",
        "passwd",
        "auth",
        "authorization",
        "sig",
        "signature",
        "client_secret",
        "bearer",
    }
)

_SENSITIVE_FIELD_NAMES = frozenset(
    {
        "token",
        "api_key",
        "apikey",
        "secret",
        "password",
        "passwd",
        "authorization",
        "bridge_token",
        "device_key",
        "devicekey",
        "client_secret",
        "private_key",
        "access_token",
        "refresh_token",
    }
)

# Linear-time patterns (no nested quantifiers or lookarounds).
_SECRET_PATTERNS: tuple[tuple[re.Pattern[str], str], ...] = (
    (re.compile(r"-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----[\s\S]{0,8192}?-----END [A-Z0-9 ]{0,40}PRIVATE KEY-----"), "[REDACTED:PRIVATE_KEY]"),
    (re.compile(r"-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----[^\r\n]*"), "[REDACTED:PRIVATE_KEY]"),
    (re.compile(r"\bn1b_dkey_[A-Za-z0-9_-]{8,256}\b"), "[REDACTED:N1_DEVICE_KEY]"),
    (re.compile(r"\bn1b_[A-Za-z0-9_-]{8,256}\b"), "[REDACTED:N1_BRIDGE_TOKEN]"),
    (re.compile(r"\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,255}\b"), "[REDACTED:GITHUB_TOKEN]"),
    (re.compile(r"\bgithub_pat_[A-Za-z0-9_]{20,255}\b"), "[REDACTED:GITHUB_PAT]"),
    (re.compile(r"\bglpat-[A-Za-z0-9_-]{16,128}\b"), "[REDACTED:GITLAB_TOKEN]"),
    (re.compile(r"\bnpm_[A-Za-z0-9]{20,128}\b"), "[REDACTED:NPM_TOKEN]"),
    (re.compile(r"\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{16,256}\b"), "[REDACTED:API_KEY]"),
    (re.compile(r"\bAIza[0-9A-Za-z_-]{20,64}\b"), "[REDACTED:GOOGLE_API_KEY]"),
    (re.compile(r"\b(?:AKIA|ASIA)[0-9A-Z]{16}\b"), "[REDACTED:AWS_ACCESS_KEY]"),
    (re.compile(r"\bxox[baprs]-[0-9A-Za-z-]{10,256}\b"), "[REDACTED:SLACK_TOKEN]"),
    (re.compile(r"(?i)\bBearer\s+[A-Za-z0-9._~+/=-]{8,512}"), "Bearer [REDACTED]"),
    (re.compile(r"(?i)\bBasic\s+[A-Za-z0-9+/=]{8,512}"), "Basic [REDACTED]"),
    (
        re.compile(
            r'(?i)(["\']?(?:api[_-]?key|secret|password|passwd|access[_-]?token|refresh[_-]?token|bridge[_-]?token|device[_-]?key|client[_-]?secret)["\']?\s*[:=]\s*)(["\']?)([^\s"\',;}{]{6,256})\2'
        ),
        r"\1\2[REDACTED]\2",
    ),
)

_URL_CANDIDATE_RE = re.compile(r"https?://[^\s\"'<>)\]]{4,1024}")


def _redact_url_match(match: re.Match[str]) -> str:
    raw = match.group(0)
    try:
        parts = urlsplit(raw)
    except ValueError:
        return raw
    changed = False
    netloc = parts.netloc
    if "@" in netloc:
        _, hostpart = netloc.rsplit("@", 1)
        netloc = f"[REDACTED]@{hostpart}"
        changed = True
    query = parts.query
    if query:
        pairs = parse_qsl(query, keep_blank_values=True)
        new_pairs: list[tuple[str, str]] = []
        for k, v in pairs:
            if k.lower() in _SENSITIVE_QUERY_KEYS and v:
                new_pairs.append((k, "[REDACTED]"))
                changed = True
            else:
                new_pairs.append((k, v))
        if changed:
            query = urlencode(new_pairs)
    if not changed:
        return raw
    return urlunsplit((parts.scheme, netloc, parts.path, query, parts.fragment))


def redact_secrets(text: Any) -> str:
    """Redact credentials, tokens, private keys, and URL secrets from arbitrary text."""
    if text is None:
        return ""
    s = text if isinstance(text, str) else str(text)
    if not s:
        return ""
    out = _URL_CANDIDATE_RE.sub(_redact_url_match, s)
    for pattern, replacement in _SECRET_PATTERNS:
        out = pattern.sub(replacement, out)
    return out


def redact_object(value: Any, *, max_depth: int = 12, max_str_len: int = 8000) -> Any:
    """Recursively redact strings and sensitive-named fields inside JSON-compatible structures."""
    if max_depth <= 0:
        return "[TRUNCATED]"
    if value is None or isinstance(value, (bool, int, float)):
        return value
    if isinstance(value, str):
        redacted = redact_secrets(value)
        if len(redacted) > max_str_len:
            return redacted[: max(1, max_str_len - 1)] + "…"
        return redacted
    if isinstance(value, (list, tuple)):
        return [redact_object(item, max_depth=max_depth - 1, max_str_len=max_str_len) for item in value[:200]]
    if isinstance(value, dict):
        result: dict[str, Any] = {}
        for idx, (raw_k, raw_v) in enumerate(value.items()):
            if idx >= 200:
                break
            k = str(raw_k)
            if k in ("__proto__", "prototype", "constructor"):
                continue
            if k.lower() in _SENSITIVE_FIELD_NAMES and raw_v:
                result[k] = "[REDACTED]"
            else:
                result[k] = redact_object(raw_v, max_depth=max_depth - 1, max_str_len=max_str_len)
        return result
    return redact_secrets(str(value))[:max_str_len]


def sanitize_identifier(raw: Any, fallback: str, max_len: int = 96) -> str:
    """Normalize an identifier to safe ASCII characters."""
    text = redact_secrets(raw).strip() if raw is not None else ""
    out_chars: list[str] = []
    for ch in text:
        if len(out_chars) >= max_len:
            break
        out_chars.append(ch if ch in _SAFE_ID_CHARS else "-")
    cleaned = "".join(out_chars).strip("-")
    if not cleaned or cleaned in (".", ".."):
        return fallback
    return cleaned


def sanitize_tag(raw: Any, max_len: int = 56) -> str | None:
    """Normalize a Number One tag to lowercase safe characters."""
    text = redact_secrets(raw).strip().lower() if raw is not None else ""
    out_chars: list[str] = []
    prev_dash = False
    for ch in text:
        if len(out_chars) >= max_len:
            break
        if ch in _SAFE_TAG_CHARS:
            out_chars.append(ch)
            prev_dash = ch == "-"
        elif out_chars and not prev_dash:
            out_chars.append("-")
            prev_dash = True
    cleaned = "".join(out_chars).strip("-")
    return cleaned or None


def canonicalize_slug(raw: Any, max_len: int = 64) -> str:
    """Mirror Number One Bridge's canonicalizeBridgeSlug (`-`, `_`, `.` collapsed to `-`)."""
    lower = str(raw or "").strip().lower()
    out: list[str] = []
    prev_dash = False
    for ch in lower:
        if len(out) >= max_len:
            break
        if ("a" <= ch <= "z") or ("0" <= ch <= "9"):
            out.append(ch)
            prev_dash = False
        elif out and not prev_dash:
            out.append("-")
            prev_dash = True
    while out and out[-1] == "-":
        out.pop()
    return "".join(out)


def normalize_entity_name_key(raw: Any) -> str:
    return " ".join(str(raw or "").strip().lower().split())


def normalize_remote_url_key(raw: Any) -> str:
    if not isinstance(raw, str) or not raw.strip():
        return ""
    trimmed = raw.strip()
    try:
        parsed = urlsplit(trimmed)
        host = (parsed.hostname or "").lower()
        pathname = parsed.path.lower().rstrip("/")
        if pathname.endswith(".git"):
            pathname = pathname[:-4].rstrip("/")
        return f"{host}{pathname}" if host and pathname else ""
    except ValueError:
        return trimmed.lower()


def stable_event_id(prefix: str, *parts: Any) -> str:
    """Build a deterministic deduplication sourceEventId."""
    h = hashlib.sha256()
    for p in parts:
        h.update(str(p or "").encode("utf-8", errors="replace"))
        h.update(b"\x00")
    safe_prefix = sanitize_identifier(prefix, "hermes", max_len=24).lower()
    return f"{safe_prefix}-{h.hexdigest()[:24]}"


def truncate_text(text: str, max_len: int) -> str:
    if len(text) <= max_len:
        return text
    return text[: max(1, max_len - 1)].rstrip() + "…"
