"""Hermes Agent tool definitions for Number One System of Record and Number One Bridge.

All tools:
- Live in toolset `"numberone"`
- Accept `(args, **kwargs)` and ALWAYS return a JSON string
- Catch exceptions cleanly (returning `{"ok": false, "error": "..."}`)
- Stamp `harness: "hermes"` and enforce strict L4 trust boundaries
"""

from __future__ import annotations

import json
import os
from pathlib import Path
from typing import Any

from .bridge_client import BridgeClientError
from .local_n1 import (
    find_numberone_workspace,
    read_workspace_bridge_manifest,
    read_workspace_summary_readonly,
    run_n1_command,
)
from .redaction import redact_object, redact_secrets, truncate_text

L4_ALLOWED_EVENT_TYPES = frozenset(
    {
        "chat.turn",
        "chat.thinking",
        "attempt.failed",
        "decision.recorded",
        "lesson.captured",
        "lesson.applied",
        "issue.opened",
        "issue.updated",
    }
)


def _json_str(payload: Any) -> str:
    return json.dumps(redact_object(payload), ensure_ascii=False, indent=2)


def _resolve_workspace_arg(runtime: Any, args: dict[str, Any]) -> Path | None:
    raw = args.get("workspace")
    if isinstance(raw, str) and raw.strip():
        return find_numberone_workspace(raw.strip())
    cwd = runtime.current_cwd()
    if cwd:
        found = find_numberone_workspace(cwd)
        if found is not None:
            return found
    env_ws = os.environ.get("N1_WORKSPACE", "").strip()
    if env_ws:
        return find_numberone_workspace(env_ws)
    return None


def _resolve_session_id(args: dict[str, Any], kwargs: dict[str, Any], harness: str) -> str:
    for candidate in (
        args.get("session_id"),
        kwargs.get("session_id"),
        kwargs.get("task_id"),
        kwargs.get("conversation_id"),
    ):
        if isinstance(candidate, str) and candidate.strip():
            return candidate.strip()[:120]
    return f"{harness}-tool-session"


def _string_list(raw: Any, limit: int = 50) -> list[str]:
    if not isinstance(raw, list):
        return []
    return [str(item).strip() for item in raw[:limit] if isinstance(item, str) and item.strip()]


def build_tool_specs(runtime: Any) -> list[dict[str, Any]]:
    """Build the 6 Number One & Bridge tool specifications bound to `runtime`."""

    # 1. numberone_brief
    def handle_brief(args: dict[str, Any], **kwargs: Any) -> str:
        try:
            settings = runtime.get_settings()
            ws = _resolve_workspace_arg(runtime, args)
            focus_paths = _string_list(args.get("focus_paths"))
            repo_id = args.get("repo_id") if isinstance(args.get("repo_id"), str) and args.get("repo_id").strip() else None

            if ws is not None:
                cli_args = ["brief", "--json"]
                if focus_paths:
                    cli_args.extend(["--paths", ",".join(focus_paths)])
                res = run_n1_command(settings, cli_args, workspace=ws, mutating=False)
                if res.get("ok"):
                    return _json_str(
                        {
                            "ok": True,
                            "source": "local_n1_cli",
                            "harness": settings.harness_name,
                            "workspace": str(ws),
                            "brief": res.get("data") if res.get("data") is not None else res.get("text"),
                        }
                    )
                # Graceful read-only fallback when `n1` binary is absent
                summary = read_workspace_summary_readonly(ws)
                return _json_str(
                    {
                        "ok": True,
                        "source": "local_readonly_files",
                        "harness": settings.harness_name,
                        "workspace": str(ws),
                        "summary": summary,
                    }
                )

            if settings.bridge_url:
                target = runtime.bridge_client.resolve_target_repo(
                    explicit_repo_id=repo_id,
                    allow_provision=False,
                )
                repo_view = runtime.bridge_client.get_repo(target.repo_id)
                return _json_str(
                    {
                        "ok": True,
                        "source": "bridge_remote",
                        "harness": settings.harness_name,
                        "bridgeUrl": settings.bridge_url,
                        "repo": repo_view,
                    }
                )

            return _json_str(
                {
                    "ok": False,
                    "error": (
                        "No local `.numberone/` workspace found and no Bridge URL is configured. "
                        "Pass `workspace` or configure `bridge_url` / `N1_BRIDGE_URL`."
                    ),
                }
            )
        except Exception as exc:
            return _json_str({"ok": False, "error": redact_secrets(str(exc))})

    # 2. numberone_consult
    def handle_consult(args: dict[str, Any], **kwargs: Any) -> str:
        try:
            settings = runtime.get_settings()
            intent = str(args.get("intent") or "").strip()
            if not intent:
                return _json_str({"ok": False, "error": "`intent` is required for numberone_consult."})

            target_paths = _string_list(args.get("target_paths"))
            tags = _string_list(args.get("tags"))
            error_text = str(args.get("error_text") or "").strip()
            command = str(args.get("command") or "").strip()
            report_triggers = args.get("report_triggers", True) is not False
            ws = _resolve_workspace_arg(runtime, args)
            session_id = _resolve_session_id(args, kwargs, settings.harness_name)

            local_result: dict[str, Any] | None = None
            if ws is not None:
                cli_args = ["consult", "--intent", intent, "--harness", settings.harness_name, "--json"]
                if target_paths:
                    cli_args.extend(["--paths", ",".join(target_paths)])
                if tags:
                    cli_args.extend(["--tags", ",".join(tags)])
                if error_text:
                    cli_args.extend(["--error", error_text[:500]])
                if command:
                    cli_args.extend(["--command", command[:300]])
                if report_triggers and settings.local_write_mode:
                    cli_args.append("--report")

                res = run_n1_command(
                    settings,
                    cli_args,
                    workspace=ws,
                    mutating=bool(report_triggers and settings.local_write_mode),
                    session_id=session_id,
                )
                if res.get("ok") and isinstance(res.get("data"), dict):
                    local_result = res["data"]
                else:
                    local_result = {
                        "source": "local_readonly_files",
                        **read_workspace_summary_readonly(ws),
                    }

            bridge_matches: list[dict[str, Any]] = []
            if settings.bridge_url and local_result is None:
                try:
                    repo_id = args.get("repo_id") if isinstance(args.get("repo_id"), str) else None
                    target = runtime.bridge_client.resolve_target_repo(
                        explicit_repo_id=repo_id,
                        allow_provision=False,
                    )
                    events = runtime.bridge_client.query_repo_events(target.repo_id, limit=100)
                    intent_tokens = {tok.lower() for tok in intent.split() if len(tok) >= 3}
                    for ev in events:
                        ev_type = str(ev.get("type") or "")
                        if ev_type not in (
                            "lesson.captured",
                            "decision.recorded",
                            "directive.issued",
                            "attempt.failed",
                        ):
                            continue
                        hay = f"{ev.get('summary', '')} {' '.join(ev.get('tags') or [])}".lower()
                        if not intent_tokens or any(tok in hay for tok in intent_tokens):
                            bridge_matches.append(ev)
                    bridge_matches = bridge_matches[:20]
                except BridgeClientError:
                    pass

            # Stream non-blocking consultation trace to Bridge when enabled
            if settings.bridge_url and settings.auto_stream:
                ws_hint = str(ws) if ws is not None else runtime.current_cwd()
                matched_lessons = (local_result or {}).get("lessons") or []
                ev = runtime.emitter.build_event(
                    event_type="chat.thinking",
                    summary=f"[hermes] Consulted Number One before action: {truncate_text(intent, 200)}",
                    session_id=session_id,
                    tags=["consult", *tags[:8]],
                    affected_paths=target_paths,
                    payload={
                        "thought": f"Consulted Number One institutional memory for intent: {intent}",
                        "intent": intent,
                        "matchedLessonsCount": len(matched_lessons),
                        "bridgeMatchesCount": len(bridge_matches),
                    },
                )
                runtime.emitter.enqueue(ev, workspace_hint=ws_hint)

            return _json_str(
                {
                    "ok": True,
                    "harness": settings.harness_name,
                    "workspace": str(ws) if ws else None,
                    "local": local_result,
                    "bridgeMatches": bridge_matches,
                }
            )
        except Exception as exc:
            return _json_str({"ok": False, "error": redact_secrets(str(exc))})

    # 3. numberone_arbitrate
    def handle_arbitrate(args: dict[str, Any], **kwargs: Any) -> str:
        try:
            settings = runtime.get_settings()
            action = str(args.get("action") or "").strip()
            intent = str(args.get("intent") or "").strip()
            if not action or not intent:
                return _json_str({"ok": False, "error": "`action` and `intent` are required."})

            target_paths = _string_list(args.get("target_paths"))
            tags = _string_list(args.get("tags"))
            command = str(args.get("command") or "").strip()
            proposed_approach = str(args.get("proposed_approach") or "").strip()
            ws = _resolve_workspace_arg(runtime, args)
            session_id = _resolve_session_id(args, kwargs, settings.harness_name)

            if ws is None:
                return _json_str(
                    {
                        "ok": False,
                        "error": "No attached local `.numberone/` workspace found for arbitration. Pass `workspace`.",
                    }
                )

            cli_args = [
                "arbitrate",
                "--action",
                action,
                "--intent",
                intent,
                "--harness",
                settings.harness_name,
                "--json",
            ]
            if target_paths:
                cli_args.extend(["--paths", ",".join(target_paths)])
            if tags:
                cli_args.extend(["--tags", ",".join(tags)])
            if command:
                cli_args.extend(["--command", command[:400]])
            if proposed_approach:
                cli_args.extend(["--approach", proposed_approach[:600]])
            if not settings.local_write_mode:
                cli_args.append("--dry-run")

            res = run_n1_command(
                settings,
                cli_args,
                workspace=ws,
                mutating=settings.local_write_mode,
                session_id=session_id,
            )
            if not res.get("ok"):
                return _json_str({"ok": False, "harness": settings.harness_name, **res})

            verdict_data = res.get("data")
            if settings.bridge_url and settings.auto_stream:
                verdict = verdict_data.get("verdict") if isinstance(verdict_data, dict) else "UNKNOWN"
                ev = runtime.emitter.build_event(
                    event_type="chat.thinking",
                    summary=f"[hermes] Arbitration verdict {verdict} for: {truncate_text(action, 180)}",
                    session_id=session_id,
                    tags=["arbitrate", f"verdict:{str(verdict).lower()}", *tags[:6]],
                    affected_paths=target_paths,
                    payload={
                        "thought": f"Arbitrated action '{action}' -> {verdict}",
                        "action": action,
                        "intent": intent,
                        "verdict": verdict,
                    },
                )
                runtime.emitter.enqueue(ev, workspace_hint=str(ws))

            return _json_str(
                {
                    "ok": True,
                    "harness": settings.harness_name,
                    "workspace": str(ws),
                    "arbitration": verdict_data,
                }
            )
        except Exception as exc:
            return _json_str({"ok": False, "error": redact_secrets(str(exc))})

    # 4. numberone_record (strictly L4-confined!)
    def handle_record(args: dict[str, Any], **kwargs: Any) -> str:
        try:
            settings = runtime.get_settings()
            kind = str(args.get("kind") or "").strip().lower()
            if not kind:
                return _json_str(
                    {
                        "ok": False,
                        "error": (
                            "`kind` is required: think | dead_end | decision | lesson | "
                            "lesson_used | prompt | issue_open | event"
                        ),
                    }
                )

            session_id = _resolve_session_id(args, kwargs, settings.harness_name)
            affected_paths = _string_list(args.get("affected_paths"))
            tags = _string_list(args.get("tags"))
            repo_id = args.get("repo_id") if isinstance(args.get("repo_id"), str) and args.get("repo_id").strip() else None
            ws = _resolve_workspace_arg(runtime, args)

            event_type: str
            summary: str
            payload: dict[str, Any] = {}
            prompt_input: str | None = None
            prompt_inference: str | None = None
            prompt_output: str | None = None

            if kind == "think":
                thought = str(args.get("thought") or args.get("summary") or "").strip()
                if not thought:
                    return _json_str({"ok": False, "error": "`thought` is required for kind=think."})
                event_type = "chat.thinking"
                summary = f"[hermes] {truncate_text(thought, 240)}"
                payload = {"thought": thought}
                tags.append("thinking")
            elif kind == "dead_end":
                approach = str(args.get("approach") or args.get("title") or "").strip()
                reason = str(args.get("reason") or args.get("summary") or "").strip()
                if not approach or not reason:
                    return _json_str({"ok": False, "error": "`approach` and `reason` are required for kind=dead_end."})
                event_type = "attempt.failed"
                summary = f"[hermes] Dead end: {approach} — {reason}"
                payload = {"approach": approach, "reason": reason}
                tags.append("dead-end")
            elif kind == "decision":
                title = str(args.get("title") or "").strip()
                decision = str(args.get("decision") or args.get("summary") or "").strip()
                rationale = str(args.get("rationale") or "").strip()
                if not title or not decision:
                    return _json_str({"ok": False, "error": "`title` and `decision` are required for kind=decision."})
                event_type = "decision.recorded"
                summary = f"[hermes] Decision: {title}"
                payload = {
                    "title": title,
                    "decision": decision,
                    "rationale": rationale,
                    "alternativesRejected": _string_list(args.get("alternatives_rejected")),
                    "owner": settings.actor_id,
                }
                tags.append("decision")
            elif kind == "lesson":
                title = str(args.get("title") or "").strip()
                problem = str(args.get("problem") or "").strip()
                root_cause = str(args.get("root_cause") or "").strip()
                resolution = str(args.get("resolution") or "").strip()
                prevention_rule = str(args.get("prevention_rule") or "").strip()
                if not (title and problem and root_cause and resolution and prevention_rule):
                    return _json_str(
                        {
                            "ok": False,
                            "error": (
                                "kind=lesson requires title, problem, root_cause, resolution, and prevention_rule."
                            ),
                        }
                    )
                severity = str(args.get("severity") or "medium").lower()
                if severity not in ("low", "medium", "high", "critical"):
                    severity = "medium"
                event_type = "lesson.captured"
                summary = title
                # L4 confinement: Hermes cannot self-verify lessons
                payload = {
                    "title": title,
                    "problem": problem,
                    "rootCause": root_cause,
                    "resolution": resolution,
                    "preventionRule": prevention_rule,
                    "failedApproaches": _string_list(args.get("failed_approaches")),
                    "errorSignatures": _string_list(args.get("error_signatures")),
                    "severity": severity,
                    "verified": False,
                }
                tags.append("lesson")
            elif kind == "lesson_used":
                lesson_id = str(args.get("lesson_id") or "").strip()
                lesson_title = str(args.get("lesson_title") or "").strip()
                if not lesson_id and not lesson_title:
                    return _json_str(
                        {"ok": False, "error": "kind=lesson_used requires `lesson_id` or `lesson_title`."}
                    )
                outcome = str(args.get("outcome") or "applied").strip()
                if outcome not in (
                    "applied",
                    "prevented_dead_end",
                    "blocked",
                    "overridden",
                    "matched_error",
                    "advised",
                    "enriched",
                ):
                    outcome = "applied"
                context = str(args.get("context") or args.get("summary") or "").strip()
                event_type = "lesson.applied"
                summary = f"[hermes] Lesson triggered ({outcome}): {lesson_title or lesson_id}"
                payload = {
                    **({"lessonId": lesson_id} if lesson_id else {}),
                    **({"lessonTitle": lesson_title} if lesson_title else {}),
                    "outcome": outcome,
                    "surface": "hook",
                    "context": context,
                }
                tags.extend(["lesson-used", f"outcome:{outcome}"])
            elif kind == "prompt":
                prompt_input = str(args.get("input") or "").strip()
                prompt_output = str(args.get("output") or "").strip()
                prompt_inference = str(args.get("inference") or args.get("thought") or "").strip() or None
                if not prompt_input or not prompt_output:
                    return _json_str({"ok": False, "error": "kind=prompt requires `input` and `output`."})
                event_type = "chat.turn"
                summary = f"[hermes] Prompt: {truncate_text(prompt_input, 180)}"
                payload = {"role": "assistant", "entryType": "prompt"}
                tags.append("prompt")
            elif kind == "issue_open":
                title = str(args.get("title") or "").strip()
                description = str(args.get("description") or args.get("summary") or "").strip()
                if not title:
                    return _json_str({"ok": False, "error": "kind=issue_open requires `title`."})
                event_type = "issue.opened"
                summary = f"[hermes] Issue opened: {title}"
                payload = {
                    "title": title,
                    "description": description,
                    "kind": str(args.get("issue_kind") or "task"),
                    "priority": str(args.get("priority") or "medium"),
                }
                tags.append("issue")
            elif kind == "event":
                raw_type = str(args.get("event_type") or "").strip()
                if raw_type not in L4_ALLOWED_EVENT_TYPES:
                    return _json_str(
                        {
                            "ok": False,
                            "code": "L4_FORBIDDEN_EVENT_TYPE",
                            "error": (
                                f"Event type '{raw_type}' is privileged and disallowed from L4 Hermes sessions. "
                                f"Allowed: {', '.join(sorted(L4_ALLOWED_EVENT_TYPES))}"
                            ),
                        }
                    )
                raw_summary = str(args.get("summary") or "").strip()
                if not raw_summary:
                    return _json_str({"ok": False, "error": "kind=event requires `summary`."})
                event_type = raw_type
                summary = raw_summary
                extra_payload = args.get("payload")
                if isinstance(extra_payload, dict):
                    payload = dict(extra_payload)
            else:
                return _json_str({"ok": False, "error": f"Unknown record kind '{kind}'."})

            event = runtime.emitter.build_event(
                event_type=event_type,
                summary=summary,
                session_id=session_id,
                tags=tags,
                affected_paths=affected_paths,
                payload=payload,
                prompt_input=prompt_input,
                prompt_inference=prompt_inference,
                prompt_output=prompt_output,
                model=str(args.get("model") or "").strip() or None,
            )

            bridge_receipt: dict[str, Any] | None = None
            bridge_error: str | None = None
            if settings.bridge_url:
                try:
                    ws_hint = str(ws) if ws is not None else runtime.current_cwd()
                    bridge_receipt = runtime.emitter.emit_now(
                        event,
                        workspace_hint=ws_hint,
                        repo_id=repo_id,
                    )
                except BridgeClientError as exc:
                    bridge_error = str(exc)

            local_receipt: dict[str, Any] | None = None
            if ws is not None and settings.local_write_mode:
                local_receipt = _record_locally_via_cli(settings, ws, event, session_id)

            ok = bool((bridge_receipt and bridge_receipt.get("ok")) or (local_receipt and local_receipt.get("ok")))
            if not ok and not settings.bridge_url and not settings.local_write_mode:
                bridge_error = (
                    "Neither Bridge URL nor local_write_mode is configured; event could not be persisted."
                )

            return _json_str(
                {
                    "ok": ok,
                    "harness": settings.harness_name,
                    "actor": settings.actor,
                    "eventType": event_type,
                    "sourceEventId": event["sourceEventId"],
                    "bridge": bridge_receipt,
                    "local": local_receipt,
                    **({"error": bridge_error} if bridge_error and not ok else {}),
                }
            )
        except Exception as exc:
            return _json_str({"ok": False, "error": redact_secrets(str(exc))})

    # 5. numberone_crew
    def handle_crew(args: dict[str, Any], **kwargs: Any) -> str:
        try:
            settings = runtime.get_settings()
            action = str(args.get("action") or "status").strip().lower()
            ws = _resolve_workspace_arg(runtime, args)
            if ws is None:
                return _json_str(
                    {
                        "ok": False,
                        "error": "No attached local `.numberone/` workspace found. Pass `workspace`.",
                    }
                )
            session_id = _resolve_session_id(args, kwargs, settings.harness_name)

            if action == "status":
                res = run_n1_command(settings, ["status", "--json"], workspace=ws, mutating=False)
                if not res.get("ok"):
                    return _json_str(
                        {
                            "ok": True,
                            "source": "local_readonly_files",
                            "harness": settings.harness_name,
                            "status": read_workspace_summary_readonly(ws),
                        }
                    )
                return _json_str({"ok": True, "harness": settings.harness_name, "status": res.get("data")})

            if action == "verify":
                res = run_n1_command(
                    settings, ["verify", "--local-only", "--json"], workspace=ws, mutating=False
                )
                return _json_str({"harness": settings.harness_name, **res})

            if action == "party":
                topic = str(args.get("topic") or "Workspace review").strip()
                cli_args = ["party", "--topic", topic, "--harness", settings.harness_name, "--json"]
                mode = str(args.get("mode") or "").strip()
                if mode in ("roundtable", "specialist", "auto-triage"):
                    cli_args.extend(["--mode", mode])
                res = run_n1_command(
                    settings, cli_args, workspace=ws, mutating=True, session_id=session_id, timeout=30.0
                )
                return _json_str({"harness": settings.harness_name, **res})

            if action == "officer":
                role = str(args.get("officer") or "").strip().lower()
                if role not in ("engineering", "security", "bridge"):
                    return _json_str(
                        {"ok": False, "error": "`officer` must be one of: engineering, security, bridge."}
                    )
                topic = str(args.get("topic") or f"{role} audit").strip()
                cli_args = ["officer", role, "--topic", topic, "--harness", settings.harness_name, "--json"]
                res = run_n1_command(
                    settings, cli_args, workspace=ws, mutating=True, session_id=session_id, timeout=30.0
                )
                return _json_str({"harness": settings.harness_name, **res})

            return _json_str(
                {"ok": False, "error": f"Unknown crew action '{action}'. Use: status | verify | party | officer."}
            )
        except Exception as exc:
            return _json_str({"ok": False, "error": redact_secrets(str(exc))})

    # 6. numberone_bridge
    def handle_bridge(args: dict[str, Any], **kwargs: Any) -> str:
        try:
            settings = runtime.get_settings()
            action = str(args.get("action") or "status").strip().lower()
            session_id = _resolve_session_id(args, kwargs, settings.harness_name)
            ws = _resolve_workspace_arg(runtime, args)
            repo_id = args.get("repo_id") if isinstance(args.get("repo_id"), str) and args.get("repo_id").strip() else None

            if action == "status":
                health = runtime.bridge_client.health()
                whoami: dict[str, Any] | None = None
                whoami_err: str | None = None
                try:
                    whoami = runtime.bridge_client.whoami()
                except BridgeClientError as exc:
                    whoami_err = str(exc)
                return _json_str(
                    {
                        "ok": True,
                        "identity": settings.sanitized_summary(),
                        "health": health,
                        "whoami": whoami,
                        **({"authWarning": whoami_err} if whoami_err else {}),
                        "emitter": runtime.emitter.stats(),
                    }
                )

            if action == "whoami":
                info = runtime.bridge_client.whoami()
                return _json_str(
                    {
                        "ok": True,
                        "harness": settings.harness_name,
                        "hermesActor": settings.actor,
                        "bridgeUrl": settings.bridge_url,
                        "authSource": settings.auth_source,
                        "bridgeIdentity": info,
                    }
                )

            if action == "tenants":
                return _json_str({"ok": True, "tenants": runtime.bridge_client.list_tenants()})

            if action == "repos":
                repos = runtime.bridge_client.list_repos(
                    tenant_id=args.get("tenant_id") if isinstance(args.get("tenant_id"), str) else None,
                    group_id=args.get("group_id") if isinstance(args.get("group_id"), str) else None,
                    compact=True,
                )
                return _json_str({"ok": True, "count": len(repos), "repos": repos})

            if action == "aggregations":
                agg = runtime.bridge_client.get_aggregations(
                    group_by=str(args.get("group_by") or "tenant"),
                    search=args.get("search") if isinstance(args.get("search"), str) else None,
                    compact=True,
                )
                return _json_str({"ok": True, "aggregations": agg})

            if action == "events":
                ws_manifest = read_workspace_bridge_manifest(ws) if ws is not None else None
                target = runtime.bridge_client.resolve_target_repo(
                    workspace_manifest=ws_manifest,
                    explicit_repo_id=repo_id,
                    allow_provision=False,
                )
                events = runtime.bridge_client.query_repo_events(
                    target.repo_id,
                    since_seq=int(args["since_seq"]) if isinstance(args.get("since_seq"), int) else None,
                    event_type=args.get("event_type") if isinstance(args.get("event_type"), str) else None,
                    harness=args.get("harness") if isinstance(args.get("harness"), str) else None,
                    limit=int(args.get("limit", 30)) if isinstance(args.get("limit", 30), int) else 30,
                )
                return _json_str(
                    {
                        "ok": True,
                        "repoId": target.repo_id,
                        "repoSlug": target.repo_slug,
                        "count": len(events),
                        "events": events,
                    }
                )

            if action == "emit":
                ev_type = str(args.get("event_type") or "chat.turn").strip()
                if ev_type not in L4_ALLOWED_EVENT_TYPES:
                    return _json_str(
                        {
                            "ok": False,
                            "code": "L4_FORBIDDEN_EVENT_TYPE",
                            "error": (
                                f"Event type '{ev_type}' is not allowed from L4 Hermes sessions. "
                                f"Allowed: {', '.join(sorted(L4_ALLOWED_EVENT_TYPES))}"
                            ),
                        }
                    )
                summary = str(args.get("summary") or "").strip()
                if not summary:
                    return _json_str({"ok": False, "error": "`summary` is required for action=emit."})
                extra_payload = args.get("payload") if isinstance(args.get("payload"), dict) else {}
                event = runtime.emitter.build_event(
                    event_type=ev_type,
                    summary=summary,
                    session_id=session_id,
                    tags=_string_list(args.get("tags")),
                    affected_paths=_string_list(args.get("affected_paths")),
                    payload=extra_payload,
                )
                receipt = runtime.emitter.emit_now(
                    event,
                    workspace_hint=str(ws) if ws is not None else runtime.current_cwd(),
                    repo_id=repo_id,
                )
                return _json_str(receipt)

            if action == "push":
                if ws is None:
                    return _json_str(
                        {"ok": False, "error": "action=push requires an attached local `.numberone/` workspace."}
                    )
                cli_args = ["bridge", "push", "--json"]
                if settings.bridge_url:
                    cli_args.extend(["--bridge-url", settings.bridge_url])
                if settings.allow_private_hosts:
                    cli_args.append("--allow-private-hosts")
                res = run_n1_command(settings, cli_args, workspace=ws, mutating=True, timeout=30.0)
                return _json_str({"harness": settings.harness_name, **res})

            return _json_str(
                {
                    "ok": False,
                    "error": (
                        f"Unknown bridge action '{action}'. Use: "
                        "status | whoami | tenants | repos | aggregations | events | emit | push."
                    ),
                }
            )
        except BridgeClientError as exc:
            return _json_str({"ok": False, "error": str(exc), "status": exc.status, "code": exc.code})
        except Exception as exc:
            return _json_str({"ok": False, "error": redact_secrets(str(exc))})

    return [
        {
            "name": "numberone_brief",
            "toolset": "numberone",
            "emoji": "🧭",
            "description": (
                "Fetch the authoritative Number One System of Record (SoR) brief for the active or specified "
                "workspace (or remote Bridge repo stream). Call before modifying files to obtain L1 invariants, "
                "L2 directives, recent lessons, and active decisions."
            ),
            "schema": {
                "type": "object",
                "properties": {
                    "workspace": {"type": "string", "description": "Optional workspace path."},
                    "focus_paths": {
                        "type": "array",
                        "items": {"type": "string"},
                        "description": "Optional file paths to prioritize in the brief.",
                    },
                    "repo_id": {"type": "string", "description": "Optional Bridge repoId when querying remotely."},
                },
            },
            "handler": handle_brief,
        },
        {
            "name": "numberone_consult",
            "toolset": "numberone",
            "emoji": "📚",
            "description": (
                "Consult Number One institutional memory (lessons learned, dead ends, unresolved crashes, "
                "and active directives) before acting. Attributes triggers and consultation telemetry to Hermes."
            ),
            "schema": {
                "type": "object",
                "required": ["intent"],
                "properties": {
                    "intent": {"type": "string", "description": "What you intend to do or diagnose."},
                    "target_paths": {"type": "array", "items": {"type": "string"}},
                    "error_text": {"type": "string", "description": "Optional error excerpt to match error signatures."},
                    "command": {"type": "string", "description": "Optional command you plan to run."},
                    "tags": {"type": "array", "items": {"type": "string"}},
                    "workspace": {"type": "string"},
                    "repo_id": {"type": "string"},
                    "report_triggers": {"type": "boolean", "description": "Report matched lesson triggers (default true)."},
                },
            },
            "handler": handle_consult,
        },
        {
            "name": "numberone_arbitrate",
            "toolset": "numberone",
            "emoji": "⚖️",
            "description": (
                "Submit a proposed architectural, security, or code action for Number One authoritative "
                "arbitration (APPROVE, APPROVE_WITH_CONDITIONS, OVERRIDE, or BLOCK) identifying as Hermes."
            ),
            "schema": {
                "type": "object",
                "required": ["action", "intent"],
                "properties": {
                    "action": {"type": "string", "description": "Concrete action being proposed."},
                    "intent": {"type": "string", "description": "Goal of the action."},
                    "target_paths": {"type": "array", "items": {"type": "string"}},
                    "command": {"type": "string"},
                    "proposed_approach": {"type": "string"},
                    "tags": {"type": "array", "items": {"type": "string"}},
                    "workspace": {"type": "string"},
                },
            },
            "handler": handle_arbitrate,
        },
        {
            "name": "numberone_record",
            "toolset": "numberone",
            "emoji": "📝",
            "description": (
                "Record an L4-scoped institutional memory or stream event (think, dead_end, decision, lesson, "
                "lesson_used, prompt, issue_open, or L4 event) directly to Number One Bridge (and local .numberone "
                "when local_write_mode=true) identifying itself as Hermes."
            ),
            "schema": {
                "type": "object",
                "required": ["kind"],
                "properties": {
                    "kind": {
                        "type": "string",
                        "enum": [
                            "think",
                            "dead_end",
                            "decision",
                            "lesson",
                            "lesson_used",
                            "prompt",
                            "issue_open",
                            "event",
                        ],
                    },
                    "summary": {"type": "string"},
                    "thought": {"type": "string"},
                    "approach": {"type": "string"},
                    "reason": {"type": "string"},
                    "title": {"type": "string"},
                    "decision": {"type": "string"},
                    "rationale": {"type": "string"},
                    "alternatives_rejected": {"type": "array", "items": {"type": "string"}},
                    "problem": {"type": "string"},
                    "root_cause": {"type": "string"},
                    "resolution": {"type": "string"},
                    "prevention_rule": {"type": "string"},
                    "failed_approaches": {"type": "array", "items": {"type": "string"}},
                    "error_signatures": {"type": "array", "items": {"type": "string"}},
                    "severity": {"type": "string", "enum": ["low", "medium", "high", "critical"]},
                    "lesson_id": {"type": "string"},
                    "lesson_title": {"type": "string"},
                    "outcome": {"type": "string"},
                    "context": {"type": "string"},
                    "input": {"type": "string"},
                    "inference": {"type": "string"},
                    "output": {"type": "string"},
                    "model": {"type": "string"},
                    "description": {"type": "string"},
                    "issue_kind": {"type": "string"},
                    "priority": {"type": "string"},
                    "event_type": {"type": "string"},
                    "payload": {"type": "object"},
                    "affected_paths": {"type": "array", "items": {"type": "string"}},
                    "tags": {"type": "array", "items": {"type": "string"}},
                    "workspace": {"type": "string"},
                    "repo_id": {"type": "string"},
                },
            },
            "handler": handle_record,
        },
        {
            "name": "numberone_crew",
            "toolset": "numberone",
            "emoji": "🛡️",
            "description": (
                "Inspect Number One workspace status, verify SHA-256 stream integrity, or convene the "
                "Number One Bridge Crew (engineering, security, bridge officers) on an attached workspace."
            ),
            "schema": {
                "type": "object",
                "required": ["action"],
                "properties": {
                    "action": {
                        "type": "string",
                        "enum": ["status", "verify", "party", "officer"],
                    },
                    "topic": {"type": "string"},
                    "officer": {"type": "string", "enum": ["engineering", "security", "bridge"]},
                    "mode": {"type": "string", "enum": ["roundtable", "specialist", "auto-triage"]},
                    "workspace": {"type": "string"},
                },
            },
            "handler": handle_crew,
        },
        {
            "name": "numberone_bridge",
            "toolset": "numberone",
            "emoji": "🌉",
            "description": (
                "Interact directly with Number One Bridge (status, whoami, tenants, repos, aggregations, "
                "events, emit, push) identifying as harness 'hermes'."
            ),
            "schema": {
                "type": "object",
                "required": ["action"],
                "properties": {
                    "action": {
                        "type": "string",
                        "enum": ["status", "whoami", "tenants", "repos", "aggregations", "events", "emit", "push"],
                    },
                    "tenant_id": {"type": "string"},
                    "group_id": {"type": "string"},
                    "repo_id": {"type": "string"},
                    "group_by": {"type": "string", "enum": ["tenant", "group", "owner"]},
                    "search": {"type": "string"},
                    "since_seq": {"type": "integer"},
                    "event_type": {"type": "string"},
                    "harness": {"type": "string"},
                    "limit": {"type": "integer"},
                    "summary": {"type": "string"},
                    "payload": {"type": "object"},
                    "tags": {"type": "array", "items": {"type": "string"}},
                    "affected_paths": {"type": "array", "items": {"type": "string"}},
                    "workspace": {"type": "string"},
                },
            },
            "handler": handle_bridge,
        },
    ]


def _record_locally_via_cli(
    settings: Any,
    ws: Path,
    event: dict[str, Any],
    session_id: str,
) -> dict[str, Any]:
    cli_args = [
        "record",
        "--type",
        str(event["type"]),
        "--summary",
        str(event["summary"]),
        "--harness",
        settings.harness_name,
        "--actor-kind",
        "ai-agent",
        "--actor",
        settings.actor_id,
        "--actor-name",
        settings.agent_name,
        "--session",
        session_id,
        "--payload",
        json.dumps(event.get("payload") or {}),
        "--json",
    ]
    if event.get("tags"):
        cli_args.extend(["--tags", ",".join(event["tags"])])
    if event.get("affectedPaths"):
        cli_args.extend(["--paths", ",".join(event["affectedPaths"])])
    return run_n1_command(settings, cli_args, workspace=ws, mutating=True, session_id=session_id)
