"""Configuration, credential store, and identity resolution for the Number One Hermes plugin.

Reads credentials safely from:
  1. Explicit call / plugin settings (`plugins.entries.numberone.settings.*`)
  2. Environment variables (`N1_BRIDGE_URL`, `N1_BRIDGE_TOKEN`, `N1_BRIDGE_PRINCIPAL`, etc.)
  3. Host Number One credential & profile files (`~/.numberone/credentials.json`, `~/.numberone/profile.json`)

Security invariant: saved `allowPrivateHosts: true` in `~/.numberone/credentials.json` is ONLY
honored for the exact normalized URL that entry was saved under — never for arbitrary URLs.
"""

from __future__ import annotations

import json
import os
import stat
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Mapping
from urllib.parse import urlsplit

from .redaction import canonicalize_slug, sanitize_identifier

PLUGIN_VERSION = "1.0.0"
DEFAULT_HARNESS_NAME = "hermes"
DEFAULT_AGENT_NAME = "Hermes"
DEFAULT_TENANT_SLUG = "shadow-software-platform"
DEFAULT_GROUP_SLUG = "agents"
DEFAULT_REPO_SLUG = "hermes-agent"

_TRUTHY = frozenset({"1", "true", "yes", "on"})
_FALSY = frozenset({"0", "false", "no", "off"})


def normalize_bridge_url(raw: str | None) -> str | None:
    """Normalize an HTTP/HTTPS Bridge base URL (origin + clean path, no trailing slash, no credentials)."""
    if not isinstance(raw, str):
        return None
    trimmed = raw.strip()
    if not trimmed:
        return None
    try:
        parsed = urlsplit(trimmed)
    except ValueError:
        return None
    if parsed.scheme not in ("http", "https"):
        return None
    if not parsed.hostname:
        return None
    if parsed.username is not None or parsed.password is not None:
        return None
    if parsed.query or parsed.fragment:
        return None
    host = parsed.hostname.lower()
    if ":" in host and not host.startswith("["):
        host = f"[{host}]"
    port_suffix = f":{parsed.port}" if parsed.port is not None else ""
    clean_path = parsed.path.rstrip("/")
    if clean_path == "/":
        clean_path = ""
    return f"{parsed.scheme}://{host}{port_suffix}{clean_path}"


def resolve_n1_profile_dir(
    override_dir: str | Path | None = None,
    env: Mapping[str, str] | None = None,
) -> Path:
    effective_env = env if env is not None else os.environ
    if override_dir:
        return Path(override_dir).expanduser().resolve()
    env_dir = (effective_env.get("N1_PROFILE_DIR") or "").strip()
    if env_dir:
        return Path(env_dir).expanduser().resolve()
    return (Path.home() / ".numberone").resolve()


def _read_regular_json_safe(file_path: Path, max_bytes: int = 512_000) -> dict[str, Any] | None:
    """Read a regular non-symlink JSON file bounded by max_bytes using O_NOFOLLOW when available."""
    try:
        parent = file_path.parent
        if parent.is_symlink() or not parent.is_dir():
            return None
        flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0)
        fd = os.open(str(file_path), flags)
    except OSError:
        return None
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode) or st.st_size > max_bytes:
            return None
        chunks: list[bytes] = []
        total = 0
        while total <= max_bytes:
            chunk = os.read(fd, min(65536, max_bytes - total + 1))
            if not chunk:
                break
            chunks.append(chunk)
            total += len(chunk)
            if total > max_bytes:
                return None
        raw = b"".join(chunks).decode("utf-8")
        parsed = json.loads(raw)
        return parsed if isinstance(parsed, dict) else None
    except (OSError, UnicodeDecodeError, ValueError):
        return None
    finally:
        os.close(fd)


def read_n1_credentials_store(
    profile_dir: str | Path | None = None,
    env: Mapping[str, str] | None = None,
) -> dict[str, Any] | None:
    pdir = resolve_n1_profile_dir(profile_dir, env)
    data = _read_regular_json_safe(pdir / "credentials.json")
    if not data or data.get("schemaVersion") != 1:
        return None
    bridges_raw = data.get("bridges")
    if not isinstance(bridges_raw, dict):
        return None
    clean_bridges: dict[str, dict[str, Any]] = {}
    for k, entry in bridges_raw.items():
        if not isinstance(entry, dict):
            continue
        key = normalize_bridge_url(entry.get("bridgeUrl")) or normalize_bridge_url(k)
        token = entry.get("token")
        if not key or not isinstance(token, str) or not token.strip():
            continue
        clean_bridges[key] = {**entry, "bridgeUrl": key, "token": token.strip()}
    default_url = normalize_bridge_url(data.get("defaultBridgeUrl"))
    if default_url not in clean_bridges:
        default_url = None
    return {
        "schemaVersion": 1,
        "defaultBridgeUrl": default_url,
        "bridges": clean_bridges,
    }


def read_n1_profile(
    profile_dir: str | Path | None = None,
    env: Mapping[str, str] | None = None,
) -> dict[str, Any]:
    pdir = resolve_n1_profile_dir(profile_dir, env)
    return _read_regular_json_safe(pdir / "profile.json") or {}


def _coerce_bool(value: Any, default: bool) -> bool:
    if isinstance(value, bool):
        return value
    if isinstance(value, str):
        low = value.strip().lower()
        if low in _TRUTHY:
            return True
        if low in _FALSY:
            return False
    return default


def _coerce_float(value: Any, default: float, *, low: float = 1.0, high: float = 60.0) -> float:
    if isinstance(value, bool):
        return default
    try:
        num = float(value)
    except (TypeError, ValueError):
        return default
    if num != num:  # NaN
        return default
    return max(low, min(high, num))


def _ctx_get(ctx: Any, key: str, default: Any = None) -> Any:
    if ctx is None:
        return default
    getter = getattr(ctx, "get_config", None)
    if callable(getter):
        try:
            val = getter(key, default)
            return default if val is None else val
        except Exception:
            return default
    return default


def _ctx_profile_name(ctx: Any) -> str:
    if ctx is None:
        return "default"
    try:
        raw = getattr(ctx, "profile_name", "default")
        name = raw() if callable(raw) else raw
        if isinstance(name, str) and name.strip():
            return sanitize_identifier(name.strip(), "default", max_len=48)
    except Exception:
        pass
    return "default"


@dataclass(frozen=True)
class PluginSettings:
    """Resolved immutable runtime settings for the Hermes Number One plugin."""

    bridge_url: str | None
    bridge_token: str | None
    bridge_principal: str | None
    auth_source: str  # "settings" | "env" | "credentials" | "none"
    allow_private_hosts: bool
    harness_name: str
    agent_name: str
    actor_id: str
    profile_name: str
    tenant_slug: str
    group_slug: str
    repo_slug: str
    explicit_repo_id: str | None
    auto_provision: bool
    auto_stream: bool
    auto_consult: bool
    local_write_mode: bool
    n1_bin: str | None
    timeout_seconds: float
    profile_dir: Path

    @property
    def actor(self) -> dict[str, str]:
        return {
            "kind": "ai-agent",
            "id": self.actor_id,
            "name": self.agent_name,
        }

    @property
    def user_agent(self) -> str:
        return f"numberone-hermes-plugin/{PLUGIN_VERSION} (hermes-agent; harness={self.harness_name})"

    def sanitized_summary(self) -> dict[str, Any]:
        return {
            "pluginVersion": PLUGIN_VERSION,
            "harness": self.harness_name,
            "actor": self.actor,
            "profile": self.profile_name,
            "bridgeUrl": self.bridge_url,
            "authSource": self.auth_source,
            "hasToken": bool(self.bridge_token),
            "allowPrivateHosts": self.allow_private_hosts,
            "defaultTopology": {
                "tenantSlug": self.tenant_slug,
                "groupSlug": self.group_slug,
                "repoSlug": self.repo_slug,
                "explicitRepoId": self.explicit_repo_id,
            },
            "autoProvision": self.auto_provision,
            "autoStream": self.auto_stream,
            "autoConsult": self.auto_consult,
            "localWriteMode": self.local_write_mode,
            "timeoutSeconds": self.timeout_seconds,
        }


def resolve_settings(
    ctx: Any = None,
    *,
    env: Mapping[str, str] | None = None,
    profile_dir: str | Path | None = None,
    overrides: Mapping[str, Any] | None = None,
) -> PluginSettings:
    """Resolve effective settings from overrides, Hermes plugin config, env, and ~/.numberone/."""
    effective_env = env if env is not None else os.environ
    ov = overrides or {}
    pdir = resolve_n1_profile_dir(profile_dir, effective_env)
    creds_store = read_n1_credentials_store(pdir, effective_env)
    profile = read_n1_profile(pdir, effective_env)

    profile_name = _ctx_profile_name(ctx)

    # Harness & actor identity (always defaults to Hermes)
    raw_harness = (
        ov.get("harness_name")
        or _ctx_get(ctx, "harness_name", None)
        or effective_env.get("N1_HARNESS")
        or DEFAULT_HARNESS_NAME
    )
    harness_name = canonicalize_slug(raw_harness, max_len=48) or DEFAULT_HARNESS_NAME

    raw_agent_name = (
        ov.get("agent_name")
        or _ctx_get(ctx, "agent_name", None)
        or effective_env.get("N1_HERMES_AGENT_NAME")
        or (DEFAULT_AGENT_NAME if profile_name == "default" else f"{DEFAULT_AGENT_NAME} ({profile_name})")
    )
    agent_name = str(raw_agent_name).strip()[:120] or DEFAULT_AGENT_NAME
    actor_id = (
        f"agent:{harness_name}"
        if profile_name == "default"
        else f"agent:{harness_name}:{sanitize_identifier(profile_name, 'default', max_len=32)}"
    )

    # Bridge URL resolution
    raw_url = (
        ov.get("bridge_url")
        or _ctx_get(ctx, "bridge_url", None)
        or effective_env.get("N1_BRIDGE_URL")
        or (creds_store or {}).get("defaultBridgeUrl")
        or profile.get("defaultBridgeUrl")
    )
    bridge_url = normalize_bridge_url(raw_url)
    matched_cred = (creds_store or {}).get("bridges", {}).get(bridge_url) if bridge_url else None

    # Token & principal resolution
    setting_token = ov.get("bridge_token") or _ctx_get(ctx, "bridge_token", None)
    env_token = (effective_env.get("N1_BRIDGE_TOKEN") or "").strip()
    cred_token = matched_cred.get("token") if isinstance(matched_cred, dict) else None

    bridge_token: str | None = None
    auth_source = "none"
    if isinstance(setting_token, str) and setting_token.strip():
        bridge_token = setting_token.strip()
        auth_source = "settings"
    elif env_token:
        bridge_token = env_token
        auth_source = "env"
    elif isinstance(cred_token, str) and cred_token.strip():
        bridge_token = cred_token.strip()
        auth_source = "credentials"

    raw_principal = (
        ov.get("bridge_principal")
        or _ctx_get(ctx, "bridge_principal", None)
        or effective_env.get("N1_BRIDGE_PRINCIPAL")
    )
    bridge_principal = str(raw_principal).strip()[:128] if raw_principal else None

    # allowPrivateHosts: only honor saved credential allowPrivateHosts for the exact matched URL
    saved_allow_private = bool(
        isinstance(matched_cred, dict)
        and bridge_url == matched_cred.get("bridgeUrl")
        and matched_cred.get("allowPrivateHosts") is True
    )
    allow_private_hosts = (
        _coerce_bool(ov.get("allow_private_hosts"), False)
        or _coerce_bool(_ctx_get(ctx, "allow_private_hosts", False), False)
        or _coerce_bool(effective_env.get("N1_ALLOW_PRIVATE_HOSTS"), False)
        or saved_allow_private
    )

    # Default Bridge topology when not inside a mapped workspace
    default_tenant = (
        ov.get("tenant_slug")
        or _ctx_get(ctx, "tenant_slug", None)
        or effective_env.get("N1_HERMES_TENANT")
        or profile.get("defaultTenant")
        or DEFAULT_TENANT_SLUG
    )
    tenant_slug = canonicalize_slug(default_tenant, max_len=64) or DEFAULT_TENANT_SLUG

    default_group = (
        ov.get("group_slug")
        or _ctx_get(ctx, "group_slug", None)
        or effective_env.get("N1_HERMES_GROUP")
        or DEFAULT_GROUP_SLUG
    )
    group_slug = canonicalize_slug(default_group, max_len=64) or DEFAULT_GROUP_SLUG

    default_repo = (
        ov.get("repo_slug")
        or _ctx_get(ctx, "repo_slug", None)
        or effective_env.get("N1_HERMES_REPO")
        or DEFAULT_REPO_SLUG
    )
    repo_slug = canonicalize_slug(default_repo, max_len=64) or DEFAULT_REPO_SLUG

    raw_repo_id = (
        ov.get("repo_id")
        or _ctx_get(ctx, "repo_id", None)
        or effective_env.get("N1_HERMES_REPO_ID")
    )
    explicit_repo_id = (
        sanitize_identifier(raw_repo_id, "", max_len=128) if isinstance(raw_repo_id, str) and raw_repo_id.strip() else None
    )

    auto_provision = _coerce_bool(
        ov.get("auto_provision", _ctx_get(ctx, "auto_provision", effective_env.get("N1_HERMES_AUTO_PROVISION", True))),
        True,
    )
    auto_stream = _coerce_bool(
        ov.get("auto_stream", _ctx_get(ctx, "auto_stream", effective_env.get("N1_HERMES_AUTO_STREAM", True))),
        True,
    )
    auto_consult = _coerce_bool(
        ov.get("auto_consult", _ctx_get(ctx, "auto_consult", effective_env.get("N1_HERMES_AUTO_CONSULT", False))),
        False,
    )
    local_write_mode = _coerce_bool(
        ov.get("local_write_mode", _ctx_get(ctx, "local_write_mode", effective_env.get("N1_HERMES_LOCAL_WRITE", False))),
        False,
    )

    raw_n1_bin = ov.get("n1_bin") or _ctx_get(ctx, "n1_bin", None) or effective_env.get("N1_BIN")
    n1_bin = str(raw_n1_bin).strip() if isinstance(raw_n1_bin, str) and raw_n1_bin.strip() else None

    timeout_seconds = _coerce_float(
        ov.get("timeout_seconds", _ctx_get(ctx, "timeout_seconds", effective_env.get("N1_HERMES_TIMEOUT_SECONDS", 10.0))),
        10.0,
        low=1.0,
        high=60.0,
    )

    return PluginSettings(
        bridge_url=bridge_url,
        bridge_token=bridge_token,
        bridge_principal=bridge_principal,
        auth_source=auth_source,
        allow_private_hosts=allow_private_hosts,
        harness_name=harness_name,
        agent_name=agent_name,
        actor_id=actor_id,
        profile_name=profile_name,
        tenant_slug=tenant_slug,
        group_slug=group_slug,
        repo_slug=repo_slug,
        explicit_repo_id=explicit_repo_id,
        auto_provision=auto_provision,
        auto_stream=auto_stream,
        auto_consult=auto_consult,
        local_write_mode=local_write_mode,
        n1_bin=n1_bin,
        timeout_seconds=timeout_seconds,
        profile_dir=pdir,
    )
