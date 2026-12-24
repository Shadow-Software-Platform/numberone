"""Slash command (`/numberone`) and CLI subcommand (`hermes numberone ...`) handlers."""

from __future__ import annotations

import argparse
import json
import shlex
from typing import Any

from .bridge_client import BridgeClientError
from .local_n1 import find_numberone_workspace, read_workspace_summary_readonly, run_n1_command
from .redaction import redact_object, redact_secrets


def handle_slash_command(runtime: Any, raw_args: str = "", **kwargs: Any) -> str:
    """In-session `/numberone [status|whoami|brief|repos|flush|test]` command."""
    try:
        tokens = shlex.split(raw_args or "")
    except ValueError:
        tokens = (raw_args or "").split()
    sub = tokens[0].lower() if tokens else "status"
    settings = runtime.get_settings(refresh=True)

    if sub in ("help", "-h", "--help"):
        return (
            "Number One Hermes Plugin (`/numberone`):\n"
            "- `/numberone status` — Show Hermes identity, Bridge connectivity, and queue stats\n"
            "- `/numberone whoami` — Verify authenticated principal on Number One Bridge\n"
            "- `/numberone brief`  — Show authoritative SoR summary for current workspace\n"
            "- `/numberone repos`  — List visible Number One Bridge streams\n"
            "- `/numberone flush`  — Flush queued Hermes telemetry to Bridge\n"
            "- `/numberone test`   — Emit a verified Hermes heartbeat event to Bridge"
        )

    if sub == "status":
        summary = settings.sanitized_summary()
        health: dict[str, Any] | str = "not configured"
        if settings.bridge_url:
            try:
                h = runtime.bridge_client.health()
                health = f"{h.get('status')} (v{h.get('version')}, seq #{(h.get('journal') or {}).get('lastSeq', '?')})"
            except BridgeClientError as exc:
                health = f"unreachable ({exc})"
        stats = runtime.emitter.stats()
        return (
            f"Number One Plugin v{summary['pluginVersion']}\n"
            f"- Identity: harness=`{summary['harness']}`, actor=`{summary['actor']['id']}` ({summary['actor']['name']})\n"
            f"- Bridge: `{summary['bridgeUrl'] or 'unset'}` -> {health}\n"
            f"- Auth: `{summary['authSource']}` | autoStream=`{summary['autoStream']}` | localWrite=`{summary['localWriteMode']}`\n"
            f"- Emitter: shipped={stats['shipped']} queued={stats['queued']} dup={stats['duplicates']} err={stats['errors']}"
        )

    if sub == "whoami":
        if not settings.bridge_url:
            return "Number One Bridge URL is not configured. Set `bridge_url` or `N1_BRIDGE_URL`."
        try:
            me = runtime.bridge_client.whoami()
            actor = me.get("actor") or {}
            return (
                f"Bridge: `{settings.bridge_url}`\n"
                f"- Principal: `{actor.get('principalId')}` ({actor.get('displayName')}, method={actor.get('authMethod')})\n"
                f"- Hermes Identity: harness=`{settings.harness_name}`, actor=`{settings.actor_id}`\n"
                f"- Visible: {me.get('visibleTenantCount', 0)} tenants, {me.get('visibleGroupCount', 0)} groups, {me.get('visibleRepoCount', 0)} repos"
            )
        except BridgeClientError as exc:
            return f"Bridge authentication check failed: {exc}"

    if sub == "brief":
        ws = find_numberone_workspace(runtime.current_cwd())
        if ws is None:
            return f"No `.numberone/` workspace found from `{runtime.current_cwd()}`."
        info = read_workspace_summary_readonly(ws)
        return (
            f"Workspace `{info['workspaceName']}` (seq #{info['lastSeq']}, branch={info.get('branch') or 'unknown'})\n"
            f"- Directives: {len(info['activeDirectives'])} | Lessons: {len(info['recentLessons'])} | Decisions: {len(info['activeDecisions'])}"
        )

    if sub == "repos":
        if not settings.bridge_url:
            return "Number One Bridge URL is not configured."
        try:
            repos = runtime.bridge_client.list_repos(compact=True)
            if not repos:
                return "No visible streams on Bridge."
            lines = [f"Bridge Streams ({len(repos)}):"]
            for r in repos[:15]:
                m = r.get("metrics") or {}
                lines.append(
                    f"- `{r.get('tenantSlug')}/{r.get('groupSlug')}/{r.get('slug')}` (`{r.get('repoId')}`) — {m.get('totalEvents', 0)} ev [{m.get('chainIntegrity', '?')}]"
                )
            return "\n".join(lines)
        except BridgeClientError as exc:
            return f"Failed to list Bridge streams: {exc}"

    if sub == "flush":
        drained = runtime.emitter.flush(timeout=3.0)
        stats = runtime.emitter.stats()
        return f"Flush {'completed' if drained else 'timed out'}: shipped={stats['shipped']} queued={stats['queued']} errors={stats['errors']}"

    if sub == "test":
        if not settings.bridge_url:
            return "Number One Bridge URL is not configured."
        try:
            sid = str(kwargs.get("session_id") or f"{settings.harness_name}-slash-test")
            ev = runtime.emitter.build_event(
                event_type="chat.thinking",
                summary=f"[{settings.agent_name}] Connectivity check from Hermes plugin",
                session_id=sid,
                tags=["connectivity-check"],
                payload={"thought": "Verified Hermes -> Number One Bridge link"},
            )
            receipt = runtime.emitter.emit_now(ev, workspace_hint=runtime.current_cwd())
            return (
                f"Verified Hermes -> Bridge delivery!\n"
                f"- Repo: `{receipt['repoSlug']}` (`{receipt['repoId']}`)\n"
                f"- Harness: `{receipt['harness']}` | Event: `{receipt['sourceEventId']}`"
            )
        except BridgeClientError as exc:
            return f"Bridge connectivity test failed: {exc}"

    return f"Unknown `/numberone` subcommand `{sub}`. Run `/numberone help`."


def setup_cli_parser(parser: argparse.ArgumentParser) -> None:
    """Register `hermes numberone <subcommand>` CLI argparse options."""
    subparsers = parser.add_subparsers(dest="n1_action")

    p_status = subparsers.add_parser("status", help="Show Hermes Number One identity and Bridge status")
    p_status.add_argument("--json", action="store_true", dest="as_json")

    p_whoami = subparsers.add_parser("whoami", help="Verify Bridge authentication")
    p_whoami.add_argument("--json", action="store_true", dest="as_json")

    p_brief = subparsers.add_parser("brief", help="Show workspace Number One brief")
    p_brief.add_argument("--workspace", default=None)
    p_brief.add_argument("--json", action="store_true", dest="as_json")

    p_test = subparsers.add_parser("test", help="Emit a live Hermes test event to Number One Bridge")
    p_test.add_argument("--repo-id", default=None)
    p_test.add_argument("--json", action="store_true", dest="as_json")

    p_push = subparsers.add_parser("push", help="Push a local .numberone/ workspace to Bridge via n1")
    p_push.add_argument("--workspace", default=None)
    p_push.add_argument("--json", action="store_true", dest="as_json")


def handle_cli_command(runtime: Any, args: argparse.Namespace) -> int:
    action = getattr(args, "n1_action", None) or "status"
    as_json = bool(getattr(args, "as_json", False))
    settings = runtime.get_settings(refresh=True)

    def _emit_out(data: dict[str, Any]) -> None:
        if as_json:
            print(json.dumps(redact_object(data), indent=2))
        else:
            print(json.dumps(redact_object(data), indent=2))

    try:
        if action == "status":
            health = runtime.bridge_client.health() if settings.bridge_url else None
            _emit_out(
                {
                    "ok": True,
                    "settings": settings.sanitized_summary(),
                    "health": health,
                    "emitter": runtime.emitter.stats(),
                }
            )
            return 0

        if action == "whoami":
            me = runtime.bridge_client.whoami()
            _emit_out({"ok": True, "harness": settings.harness_name, "whoami": me})
            return 0

        if action == "brief":
            ws = find_numberone_workspace(getattr(args, "workspace", None) or runtime.current_cwd())
            if ws is None:
                _emit_out({"ok": False, "error": "No attached .numberone/ workspace found."})
                return 1
            _emit_out({"ok": True, "summary": read_workspace_summary_readonly(ws)})
            return 0

        if action == "test":
            ev = runtime.emitter.build_event(
                event_type="chat.thinking",
                summary=f"[{settings.agent_name}] CLI connectivity check",
                session_id=f"{settings.harness_name}-cli-test",
                tags=["cli-test"],
                payload={"thought": "CLI connectivity verification from Hermes plugin"},
            )
            receipt = runtime.emitter.emit_now(
                ev,
                workspace_hint=runtime.current_cwd(),
                repo_id=getattr(args, "repo_id", None),
            )
            _emit_out(receipt)
            return 0

        if action == "push":
            ws = find_numberone_workspace(getattr(args, "workspace", None) or runtime.current_cwd())
            if ws is None:
                _emit_out({"ok": False, "error": "No attached .numberone/ workspace found."})
                return 1
            cli_args = ["bridge", "push", "--json"]
            if settings.bridge_url:
                cli_args.extend(["--bridge-url", settings.bridge_url])
            if settings.allow_private_hosts:
                cli_args.append("--allow-private-hosts")
            res = run_n1_command(settings, cli_args, workspace=ws, mutating=True, timeout=30.0)
            _emit_out(res)
            return 0 if res.get("ok") else 1

        _emit_out({"ok": False, "error": f"Unknown subcommand: {action}"})
        return 1
    except BridgeClientError as exc:
        _emit_out({"ok": False, "error": str(exc), "status": exc.status, "code": exc.code})
        return 1
    except Exception as exc:
        _emit_out({"ok": False, "error": redact_secrets(str(exc))})
        return 1
