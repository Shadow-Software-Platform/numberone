"""Safe local `.numberone/` read-only inspection and shell-free `n1` CLI wrapper.

Respects the Blacknoah / read-only workspace guardrail:
- Pure read inspection NEVER mutates `.numberone/` and never follows symlinks.
- Mutating `n1` CLI commands are refused unless `settings.local_write_mode` is explicitly True.
- All `n1` invocations pass `N1_HARNESS=<harness>` and `shell=False`.
"""

from __future__ import annotations

import json
import os
import shutil
import stat
import subprocess
from pathlib import Path
from typing import Any, Mapping, Sequence

from .config import PluginSettings
from .redaction import redact_secrets, truncate_text

MAX_LOCAL_JSON_BYTES = 2 * 1024 * 1024
MAX_CLI_OUTPUT_BYTES = 1 * 1024 * 1024


def _is_initialized_workspace_dir(candidate: Path) -> bool:
    try:
        n1_dir = candidate / ".numberone"
        if n1_dir.is_symlink() or not n1_dir.is_dir():
            return False
        cfg = n1_dir / "config.json"
        events = n1_dir / "stream" / "events"
        return (
            not cfg.is_symlink()
            and cfg.is_file()
            and not events.is_symlink()
            and events.is_dir()
        )
    except OSError:
        return False


def find_numberone_workspace(start_dir: str | Path | None = None) -> Path | None:
    """Walk upward from start_dir (without following symlinks) to find an attached `.numberone/` root."""
    if not start_dir:
        return None
    try:
        current = Path(start_dir).expanduser().resolve()
    except OSError:
        return None
    if current.is_file():
        current = current.parent
    for _ in range(24):
        if _is_initialized_workspace_dir(current):
            return current
        parent = current.parent
        if parent == current:
            break
        current = parent
    return None


def _read_confined_json(root: Path, rel_parts: Sequence[str]) -> dict[str, Any] | None:
    try:
        resolved_root = root.resolve()
        target = resolved_root.joinpath(*rel_parts)
        if target.is_symlink():
            return None
        resolved_target = target.resolve()
        if resolved_root not in resolved_target.parents:
            return None
        flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0)
        fd = os.open(str(resolved_target), flags)
    except OSError:
        return None
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode) or st.st_size > MAX_LOCAL_JSON_BYTES:
            return None
        data = os.read(fd, st.st_size)
        parsed = json.loads(data.decode("utf-8"))
        return parsed if isinstance(parsed, dict) else None
    except (OSError, UnicodeDecodeError, ValueError):
        return None
    finally:
        os.close(fd)


def read_workspace_config(workspace_root: Path) -> dict[str, Any] | None:
    return _read_confined_json(workspace_root, (".numberone", "config.json"))


def read_workspace_bridge_manifest(workspace_root: Path) -> dict[str, Any] | None:
    return _read_confined_json(workspace_root, (".numberone", "bridge", "manifest.json"))


def read_workspace_head(workspace_root: Path) -> dict[str, Any] | None:
    return _read_confined_json(workspace_root, (".numberone", "stream", "head.json"))


def read_workspace_projection(workspace_root: Path) -> dict[str, Any] | None:
    return _read_confined_json(workspace_root, (".numberone", "cache", "projection.json"))


def read_workspace_summary_readonly(workspace_root: Path) -> dict[str, Any]:
    """Read-only summary directly from `.numberone/` files without invoking any write path."""
    cfg = read_workspace_config(workspace_root) or {}
    manifest = read_workspace_bridge_manifest(workspace_root)
    head = read_workspace_head(workspace_root) or {}
    proj = read_workspace_projection(workspace_root) or {}

    directives = proj.get("directives") if isinstance(proj.get("directives"), dict) else {}
    lessons = proj.get("lessons") if isinstance(proj.get("lessons"), dict) else {}
    decisions = proj.get("decisions") if isinstance(proj.get("decisions"), dict) else {}
    failed_attempts = proj.get("failedAttempts") if isinstance(proj.get("failedAttempts"), list) else []

    active_directives = [
        {
            "id": d.get("id"),
            "title": redact_secrets(d.get("title", "")),
            "directive": redact_secrets(d.get("directive", "")),
            "severity": d.get("severity", "advisory"),
        }
        for d in directives.values()
        if isinstance(d, dict) and d.get("active") is True
    ][:10]

    active_lessons = [
        {
            "id": l.get("id"),
            "title": redact_secrets(l.get("title", "")),
            "preventionRule": redact_secrets(l.get("preventionRule", "")),
            "severity": l.get("severity", "medium"),
            "verified": bool(l.get("verified", False)),
        }
        for l in lessons.values()
        if isinstance(l, dict) and not l.get("supersededBy")
    ][-10:]

    active_decisions = [
        {
            "id": d.get("id"),
            "title": redact_secrets(d.get("title", "")),
            "decision": redact_secrets(d.get("decision", "")),
        }
        for d in decisions.values()
        if isinstance(d, dict) and d.get("status") == "active"
    ][-8:]

    return {
        "workspaceRoot": str(workspace_root),
        "workspaceId": cfg.get("workspaceId"),
        "workspaceName": cfg.get("workspaceName") or workspace_root.name,
        "tenant": cfg.get("tenant"),
        "stream": cfg.get("stream"),
        "bridgeRemoteUrl": (cfg.get("bridge") or {}).get("remoteUrl") if isinstance(cfg.get("bridge"), dict) else None,
        "lastSeq": head.get("lastSeq", proj.get("lastSeq", 0)),
        "lastHash": head.get("lastHash", proj.get("lastEventHash")),
        "branch": proj.get("currentBranch"),
        "activeDirectives": active_directives,
        "recentLessons": active_lessons,
        "activeDecisions": active_decisions,
        "recentDeadEndsCount": len(failed_attempts),
        "hasBridgeManifest": manifest is not None,
    }


def find_n1_executable(settings: PluginSettings) -> str | None:
    """Locate the `n1` / `numberone` CLI binary safely without shell expansion."""
    candidates: list[str] = []
    if settings.n1_bin:
        candidates.append(settings.n1_bin)
    for name in ("n1", "numberone"):
        found = shutil.which(name)
        if found:
            candidates.append(found)
    local_bin = Path.home() / ".local" / "bin"
    for name in ("n1", "numberone"):
        p = local_bin / name
        if p.is_file():
            candidates.append(str(p))

    for cand in candidates:
        p = Path(cand)
        if p.is_file():
            return str(p)
    return None


def run_n1_command(
    settings: PluginSettings,
    args: Sequence[str],
    *,
    workspace: Path | None = None,
    mutating: bool = False,
    session_id: str | None = None,
    timeout: float | None = None,
) -> dict[str, Any]:
    """Run an `n1` CLI command safely with shell=False and N1_HARNESS=<harness>."""
    if mutating and not settings.local_write_mode:
        return {
            "ok": False,
            "code": "LOCAL_WRITE_DISABLED",
            "error": (
                "Local `.numberone/` mutation is disabled (local_write_mode=false). "
                "Events are streamed directly to Number One Bridge instead, or enable "
                "plugins.entries.numberone.settings.local_write_mode=true for local writes."
            ),
        }

    exe = find_n1_executable(settings)
    if not exe:
        return {
            "ok": False,
            "code": "N1_CLI_NOT_FOUND",
            "error": "Number One CLI (`n1`) is not installed on PATH or ~/.local/bin.",
        }

    cmd = [exe, *args]
    if workspace is not None and "--workspace" not in args:
        cmd.extend(["--workspace", str(workspace)])

    child_env = os.environ.copy()
    child_env["N1_HARNESS"] = settings.harness_name
    child_env["N1_AGENT_NAME"] = settings.agent_name
    if session_id:
        child_env["N1_SESSION_ID"] = session_id
    if settings.bridge_url and not child_env.get("N1_BRIDGE_URL"):
        child_env["N1_BRIDGE_URL"] = settings.bridge_url
    if settings.bridge_token and not child_env.get("N1_BRIDGE_TOKEN"):
        child_env["N1_BRIDGE_TOKEN"] = settings.bridge_token
    if settings.allow_private_hosts:
        child_env["N1_ALLOW_PRIVATE_HOSTS"] = "1"

    eff_timeout = timeout if timeout is not None else settings.timeout_seconds
    try:
        proc = subprocess.run(
            cmd,
            cwd=str(workspace) if workspace is not None else None,
            env=child_env,
            capture_output=True,
            text=True,
            timeout=eff_timeout,
            shell=False,
            check=False,
        )
    except subprocess.TimeoutExpired:
        return {
            "ok": False,
            "code": "N1_CLI_TIMEOUT",
            "error": f"n1 command timed out after {eff_timeout:g}s.",
        }
    except OSError as exc:
        return {
            "ok": False,
            "code": "N1_CLI_SPAWN_ERROR",
            "error": redact_secrets(f"Failed to execute n1 CLI: {exc}"),
        }

    stdout = redact_secrets(proc.stdout or "")[:MAX_CLI_OUTPUT_BYTES]
    stderr = redact_secrets(proc.stderr or "")[:MAX_CLI_OUTPUT_BYTES]

    parsed_json: Any = None
    stripped = stdout.strip()
    if stripped.startswith("{") or stripped.startswith("["):
        try:
            parsed_json = json.loads(stripped)
        except ValueError:
            parsed_json = None

    if proc.returncode != 0:
        err_msg = stderr.strip() or (
            parsed_json.get("error") if isinstance(parsed_json, dict) else ""
        ) or truncate_text(stripped, 400) or f"n1 exited with code {proc.returncode}"
        return {
            "ok": False,
            "exitCode": proc.returncode,
            "error": str(err_msg),
            "stdout": truncate_text(stdout, 4000),
            "stderr": truncate_text(stderr, 2000),
            "data": parsed_json,
        }

    return {
        "ok": True,
        "exitCode": 0,
        "data": parsed_json,
        "text": stdout if parsed_json is None else None,
    }
