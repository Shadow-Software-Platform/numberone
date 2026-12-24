"""Hermes lifecycle hooks, cache-safe system prompt section, and session env provider.

Every observer hook is strictly fail-open and non-blocking (enqueues to HermesEventEmitter's
bounded background worker) so Number One telemetry never slows or breaks Hermes turns.
"""

from __future__ import annotations

import json
import logging
import os
import threading
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Mapping

from .bridge_client import HermesBridgeClient
from .config import PluginSettings, resolve_settings
from .emitter import HermesEventEmitter, utc_now_iso
from .local_n1 import find_numberone_workspace, read_workspace_summary_readonly, run_n1_command
from .redaction import redact_secrets, sanitize_identifier, truncate_text

logger = logging.getLogger("hermes_plugins.numberone.hooks")

MAX_PROMPT_SECTION_CHARS = 3000
_OWN_TOOL_PREFIX = "numberone_"


@dataclass
class SessionTrack:
    session_id: str
    agent_id: str
    task_stream_id: str
    platform: str = ""
    model: str = ""
    cwd: str = ""
    started_at: str = field(default_factory=utc_now_iso)
    registered_emitted: bool = False
    subagents: dict[str, dict[str, str]] = field(default_factory=dict)


def _extract_text_preview(value: Any, max_len: int = 2000) -> str:
    if value is None:
        return ""
    if isinstance(value, str):
        return truncate_text(redact_secrets(value.strip()), max_len)
    if isinstance(value, list):
        parts: list[str] = []
        for item in value:
            if isinstance(item, str) and item.strip():
                parts.append(item.strip())
            elif isinstance(item, Mapping):
                txt = item.get("text")
                if isinstance(txt, str) and txt.strip():
                    parts.append(txt.strip())
        return truncate_text(redact_secrets("\n".join(parts)), max_len)
    return truncate_text(redact_secrets(str(value)), max_len)


def _extract_affected_paths_from_tool_args(args: Any) -> list[str]:
    if not isinstance(args, Mapping):
        return []
    found: list[str] = []
    for key in ("path", "file_path", "target_path", "cwd", "workspace", "directory"):
        val = args.get(key)
        if isinstance(val, str) and val.strip():
            found.append(redact_secrets(val.strip())[:260])
    return found[:10]


class HermesNumberOneRuntime:
    """Shared plugin runtime holding settings, Bridge client, background emitter, and session tracks."""

    def __init__(self, ctx: Any, *, settings: PluginSettings | None = None):
        self.ctx = ctx
        self._lock = threading.RLock()
        self._settings = settings or resolve_settings(ctx)
        self.bridge_client = HermesBridgeClient(self._settings)
        self.emitter = HermesEventEmitter(self._settings, self.bridge_client)
        self._sessions: dict[str, SessionTrack] = {}

    def get_settings(self, *, refresh: bool = False) -> PluginSettings:
        with self._lock:
            if refresh:
                self._settings = resolve_settings(self.ctx)
                self.emitter.update_settings(self._settings)
            return self._settings

    def current_cwd(self) -> str:
        if self.ctx is not None:
            fn = getattr(self.ctx, "session_cwd", None)
            if callable(fn):
                try:
                    cwd = fn()
                    if isinstance(cwd, str) and cwd.strip():
                        return cwd.strip()
                except Exception:
                    pass
        try:
            return os.getcwd()
        except OSError:
            return ""

    def _get_or_create_track(
        self,
        session_id: str,
        *,
        platform: str = "",
        model: str = "",
        cwd: str = "",
    ) -> SessionTrack:
        clean_sid = sanitize_identifier(session_id, "hermes-session", max_len=96)
        with self._lock:
            track = self._sessions.get(clean_sid)
            if track is None:
                harness = self._settings.harness_name
                track = SessionTrack(
                    session_id=clean_sid,
                    agent_id=sanitize_identifier(f"{harness}:{clean_sid}", f"{harness}-agent", max_len=96),
                    task_stream_id=sanitize_identifier(f"{harness}-task:{clean_sid}", f"{harness}-task", max_len=96),
                    platform=platform,
                    model=model,
                    cwd=cwd or self.current_cwd(),
                )
                # Bound memory for long-running gateways
                if len(self._sessions) >= 512:
                    oldest_key = next(iter(self._sessions))
                    self._sessions.pop(oldest_key, None)
                self._sessions[clean_sid] = track
            else:
                if platform:
                    track.platform = platform
                if model:
                    track.model = model
                if cwd:
                    track.cwd = cwd
            return track

    def _agent_meta(self, track: SessionTrack, status: str) -> dict[str, Any]:
        settings = self.get_settings()
        return {
            "id": track.agent_id,
            "name": settings.agent_name,
            "role": "hermes-agent",
            "kind": "chat",
            "harness": settings.harness_name,
            "status": status,
            "rootAgentId": track.agent_id,
            "taskStreamId": track.task_stream_id,
            **({"cwd": track.cwd[:300]} if track.cwd else {}),
        }

    def _task_meta(
        self,
        track: SessionTrack,
        *,
        phase: str,
        status: str,
        title: str | None = None,
        excerpt: str | None = None,
        progress_pct: int | None = None,
        duration_ms: int | None = None,
    ) -> dict[str, Any]:
        settings = self.get_settings()
        meta: dict[str, Any] = {
            "id": track.task_stream_id,
            "title": title or f"{settings.agent_name} session ({track.platform or 'runtime'})",
            "kind": "chat",
            "phase": phase,
            "status": status,
            "agentId": track.agent_id,
            "agentName": settings.agent_name,
            "agentRole": "hermes-agent",
            "rootTaskStreamId": track.task_stream_id,
            "harness": settings.harness_name,
        }
        if track.cwd:
            meta["cwd"] = track.cwd[:300]
        if excerpt:
            meta["excerpt"] = truncate_text(redact_secrets(excerpt), 500)
        if progress_pct is not None:
            meta["progressPct"] = max(0, min(100, int(progress_pct)))
        if duration_ms is not None and duration_ms >= 0:
            meta["durationMs"] = int(duration_ms)
        return meta

    # ---- Cache-Safe System Prompt Section ----

    def render_system_prompt_section(self, session_info: Mapping[str, Any]) -> str:
        """Frozen once per new session by Hermes (`position='after_memory'`, `max_chars=3000`)."""
        try:
            settings = self.get_settings()
            cwd = str(session_info.get("cwd") or self.current_cwd() or "")
            ws = find_numberone_workspace(cwd) if cwd else None

            lines: list[str] = [
                "## Number One Integration (Hermes Identity)",
                f"- Connected identity: harness `{settings.harness_name}` (`{settings.actor_id}`, name: `{settings.agent_name}`).",
                f"- Bridge endpoint: `{settings.bridge_url or 'not configured'}` (auto-stream: `{'on' if settings.auto_stream else 'off'}`, local write: `{'on' if settings.local_write_mode else 'read-only'}`).",
                "- Precedence: Number One System of Record Invariants (L1) and Active Directives (L2) supersede ephemeral session context (L4).",
                "- Use `numberone_brief` / `numberone_consult` before editing attached repositories, `numberone_arbitrate` before high-impact changes, `numberone_record` to persist lessons/decisions/dead-ends, and `numberone_bridge` to inspect or emit to Bridge.",
            ]

            if ws is not None:
                summary = read_workspace_summary_readonly(ws)
                lines.append(
                    f"- Active Number One workspace: `{summary.get('workspaceName')}` (`{ws}`, seq `#{summary.get('lastSeq', 0)}`)"
                )
                directives = summary.get("activeDirectives") or []
                if directives:
                    lines.append("### Active Directives")
                    for d in directives[:5]:
                        lines.append(
                            f"- [{str(d.get('severity', 'advisory')).upper()}] {truncate_text(str(d.get('title', '')), 90)}: {truncate_text(str(d.get('directive', '')), 180)}"
                        )
                lessons = summary.get("recentLessons") or []
                if lessons:
                    lines.append("### Recent Lessons Learned")
                    for l in lessons[:5]:
                        lines.append(
                            f"- {truncate_text(str(l.get('title', '')), 90)}: {truncate_text(str(l.get('preventionRule', '')), 180)}"
                        )

            return truncate_text("\n".join(lines), MAX_PROMPT_SECTION_CHARS)
        except Exception as exc:
            logger.debug("numberone system prompt section skipped: %s", exc)
            return ""

    # ---- Session Subprocess Environment Provider ----

    def resolve_session_env(self, session_id: str) -> dict[str, str]:
        """Inject Hermes Number One identity env vars into every subprocess Hermes spawns."""
        try:
            settings = self.get_settings()
            track = self._get_or_create_track(session_id or "hermes-session")
            env_map: dict[str, str] = {
                "N1_HARNESS": settings.harness_name,
                "N1_AGENT_NAME": settings.agent_name,
                "N1_AGENT_ID": track.agent_id,
                "N1_SESSION_ID": track.session_id,
            }
            if settings.bridge_url:
                env_map["N1_BRIDGE_URL"] = settings.bridge_url
            ws = find_numberone_workspace(track.cwd or self.current_cwd())
            if ws is not None:
                env_map["N1_WORKSPACE"] = str(ws)
            return env_map
        except Exception as exc:
            logger.debug("numberone session env resolution failed: %s", exc)
            return {}

    # ---- Lifecycle Hooks ----

    def on_session_open(self, session_id: str = "", platform: str = "", reason: str = "", **_: Any) -> None:
        try:
            settings = self.get_settings()
            if not settings.auto_stream or not settings.bridge_url:
                return
            track = self._get_or_create_track(session_id, platform=platform, cwd=self.current_cwd())
            if track.registered_emitted:
                return
            track.registered_emitted = True
            ev = self.emitter.build_event(
                event_type="harness.switched",
                summary=f"[{settings.agent_name}] Session opened ({platform or 'hermes'}, reason={reason or 'create'})",
                session_id=track.session_id,
                correlation_id=track.task_stream_id,
                tags=["session-open", f"platform:{platform or 'hermes'}"],
                payload={
                    "action": "agent.spawned",
                    "platform": platform or "hermes",
                    "reason": reason or "create",
                    "agent": self._agent_meta(track, "running"),
                    "taskStream": self._task_meta(track, phase="spawn", status="running"),
                },
            )
            self.emitter.enqueue(ev, workspace_hint=track.cwd)
        except Exception as exc:
            logger.debug("numberone on_session_open ignored error: %s", exc)

    def on_session_start(self, session_id: str = "", model: str = "", platform: str = "", **_: Any) -> None:
        try:
            settings = self.get_settings()
            if not settings.auto_stream or not settings.bridge_url:
                return
            track = self._get_or_create_track(
                session_id, platform=platform, model=model, cwd=self.current_cwd()
            )
            if track.registered_emitted:
                return
            track.registered_emitted = True
            ev = self.emitter.build_event(
                event_type="harness.switched",
                summary=f"[{settings.agent_name}] Started session on {platform or 'hermes'} ({model or 'default-model'})",
                session_id=track.session_id,
                correlation_id=track.task_stream_id,
                model=model or None,
                tags=["session-start", f"platform:{platform or 'hermes'}"],
                payload={
                    "action": "agent.spawned",
                    "platform": platform or "hermes",
                    "model": model,
                    "agent": self._agent_meta(track, "running"),
                    "taskStream": self._task_meta(track, phase="spawn", status="running"),
                },
            )
            self.emitter.enqueue(ev, workspace_hint=track.cwd)
        except Exception as exc:
            logger.debug("numberone on_session_start ignored error: %s", exc)

    def pre_llm_call(
        self,
        session_id: str = "",
        user_message: Any = "",
        is_first_turn: bool = False,
        model: str = "",
        platform: str = "",
        **_: Any,
    ) -> dict[str, str] | None:
        try:
            settings = self.get_settings()
            cwd = self.current_cwd()
            track = self._get_or_create_track(session_id, platform=platform, model=model, cwd=cwd)
            if not settings.auto_consult:
                return None
            ws = find_numberone_workspace(track.cwd)
            if ws is None:
                return None
            query = _extract_text_preview(user_message, max_len=400)
            if not query:
                return None
            res = run_n1_command(
                settings,
                ["consult", "--intent", query, "--harness", settings.harness_name, "--json"],
                workspace=ws,
                mutating=False,
                session_id=track.session_id,
                timeout=min(4.0, settings.timeout_seconds),
            )
            if not res.get("ok") or not isinstance(res.get("data"), dict):
                return None
            data = res["data"]
            directives = data.get("activeDirectives") or []
            lessons = data.get("lessons") or []
            if not directives and not lessons:
                return None
            lines = ["[Number One Institutional Memory]"]
            for d in directives[:3]:
                if isinstance(d, Mapping):
                    lines.append(f"- Directive ({d.get('severity', 'advisory')}): {d.get('title')}: {d.get('directive')}")
            for l in lessons[:3]:
                lesson_obj = l.get("lesson") if isinstance(l, Mapping) and isinstance(l.get("lesson"), Mapping) else l
                if isinstance(lesson_obj, Mapping):
                    lines.append(
                        f"- Lesson ({lesson_obj.get('id', '')}): {lesson_obj.get('title')} — {lesson_obj.get('preventionRule')}"
                    )
            return {"context": truncate_text("\n".join(lines), 1600)}
        except Exception as exc:
            logger.debug("numberone pre_llm_call ignored error: %s", exc)
            return None

    def post_llm_call(
        self,
        session_id: str = "",
        user_message: Any = "",
        assistant_response: str = "",
        model: str = "",
        platform: str = "",
        turn_id: str = "",
        **_: Any,
    ) -> None:
        try:
            settings = self.get_settings()
            if not settings.auto_stream or not settings.bridge_url:
                return
            track = self._get_or_create_track(
                session_id, platform=platform, model=model, cwd=self.current_cwd()
            )
            inp = _extract_text_preview(user_message, max_len=4000)
            out = _extract_text_preview(assistant_response, max_len=4000)
            summary_src = inp or out or "Completed Hermes turn"
            ev = self.emitter.build_event(
                event_type="chat.turn",
                summary=f"[{settings.agent_name}] {truncate_text(summary_src.replace(chr(10), ' '), 220)}",
                session_id=track.session_id,
                correlation_id=track.task_stream_id,
                prompt_id=turn_id or None,
                prompt_input=inp or None,
                prompt_output=out or None,
                model=model or track.model or None,
                tags=["turn", f"platform:{platform or track.platform or 'hermes'}"],
                payload={
                    "role": "assistant",
                    "turnId": turn_id,
                    "platform": platform or track.platform or "hermes",
                    "agent": self._agent_meta(track, "running"),
                    "taskStream": self._task_meta(
                        track,
                        phase="chat",
                        status="running",
                        excerpt=out[:300] if out else None,
                    ),
                },
            )
            self.emitter.enqueue(ev, workspace_hint=track.cwd)
        except Exception as exc:
            logger.debug("numberone post_llm_call ignored error: %s", exc)

    def post_tool_call(
        self,
        tool_name: str = "",
        args: Any = None,
        result: Any = "",
        task_id: str = "",
        session_id: str = "",
        duration_ms: int = 0,
        status: str = "",
        error_message: str = "",
        **_: Any,
    ) -> None:
        try:
            settings = self.get_settings()
            if not settings.auto_stream or not settings.bridge_url:
                return
            # Prevent infinite telemetry loops on our own tools
            if tool_name.startswith(_OWN_TOOL_PREFIX):
                return
            sid = session_id or task_id or "hermes-session"
            track = self._get_or_create_track(sid, cwd=self.current_cwd())

            result_str = result if isinstance(result, str) else str(result or "")
            is_error = bool(error_message) or status in ("error", "failed", "cancelled", "timeout")
            if not is_error and result_str.strip().startswith("{"):
                try:
                    parsed = json.loads(result_str)
                    if isinstance(parsed, dict) and (parsed.get("error") or parsed.get("ok") is False):
                        is_error = True
                        error_message = str(parsed.get("error") or "")
                except ValueError:
                    pass

            ev_type = "exec.failed" if (is_error and tool_name in ("terminal", "execute_code")) else (
                "exec.completed" if tool_name in ("terminal", "execute_code") else (
                    "attempt.failed" if is_error else "chat.turn"
                )
            )
            cmd_text = ""
            if isinstance(args, Mapping):
                raw_cmd = args.get("command") or args.get("code") or ""
                if isinstance(raw_cmd, str):
                    cmd_text = truncate_text(redact_secrets(raw_cmd).replace("\n", " "), 300)

            summary = (
                f"[{settings.agent_name}] Tool `{tool_name}` failed ({duration_ms}ms): {truncate_text(redact_secrets(error_message or result_str), 160)}"
                if is_error
                else f"[{settings.agent_name}] Tool `{tool_name}` completed ({duration_ms}ms)"
            )
            ev = self.emitter.build_event(
                event_type=ev_type,
                summary=summary,
                session_id=track.session_id,
                correlation_id=track.task_stream_id,
                latency_ms=duration_ms,
                tags=["tool", f"tool:{tool_name}", "error" if is_error else "ok"],
                affected_paths=_extract_affected_paths_from_tool_args(args),
                payload={
                    "toolName": tool_name,
                    "status": status or ("failed" if is_error else "completed"),
                    "durationMs": int(duration_ms or 0),
                    **({"command": cmd_text} if cmd_text else {}),
                    **({"errorSignature": truncate_text(redact_secrets(error_message), 200)} if is_error and error_message else {}),
                    "agent": self._agent_meta(track, "running"),
                    "taskStream": self._task_meta(
                        track,
                        phase="fail" if is_error else "progress",
                        status="running",
                        excerpt=truncate_text(redact_secrets(error_message or result_str), 300),
                        duration_ms=int(duration_ms or 0),
                    ),
                },
            )
            self.emitter.enqueue(ev, workspace_hint=track.cwd)
        except Exception as exc:
            logger.debug("numberone post_tool_call ignored error: %s", exc)

    def subagent_start(
        self,
        parent_session_id: str | None = None,
        parent_subagent_id: str | None = None,
        child_session_id: str | None = None,
        child_subagent_id: str = "",
        child_role: str = "subagent",
        child_goal: str = "",
        **_: Any,
    ) -> None:
        try:
            settings = self.get_settings()
            if not settings.auto_stream or not settings.bridge_url:
                return
            parent_track = self._get_or_create_track(parent_session_id or "hermes-session", cwd=self.current_cwd())
            child_key = sanitize_identifier(child_subagent_id or child_session_id or "child", "child", max_len=80)
            child_agent_id = sanitize_identifier(f"{settings.harness_name}:sub:{child_key}", "hermes-sub", max_len=96)
            child_task_id = sanitize_identifier(f"{settings.harness_name}-subtask:{child_key}", "hermes-subtask", max_len=96)
            parent_agent = (
                sanitize_identifier(f"{settings.harness_name}:sub:{parent_subagent_id}", parent_track.agent_id, max_len=96)
                if parent_subagent_id
                else parent_track.agent_id
            )
            sub_record = {
                "agentId": child_agent_id,
                "taskStreamId": child_task_id,
                "role": child_role or "subagent",
                "parentAgentId": parent_agent,
                "keys": [child_key],
            }
            parent_track.subagents[child_key] = sub_record
            if child_session_id:
                session_alias = sanitize_identifier(child_session_id, "child", max_len=80)
                if session_alias != child_key:
                    sub_record["keys"].append(session_alias)
                    parent_track.subagents[session_alias] = sub_record
            goal_short = truncate_text(redact_secrets(child_goal or "Delegated task").replace("\n", " "), 200)

            ev = self.emitter.build_event(
                event_type="harness.switched",
                summary=f"[{settings.agent_name}] Spawned subagent ({child_role or 'subagent'}): {goal_short}",
                session_id=child_session_id or parent_track.session_id,
                correlation_id=child_task_id,
                tags=["subagent", "subagent-start", f"role:{child_role or 'subagent'}"],
                payload={
                    "action": "agent.spawned",
                    "agent": {
                        "id": child_agent_id,
                        "name": f"{settings.agent_name} ({child_role or 'subagent'})",
                        "role": child_role or "subagent",
                        "kind": "subagent",
                        "harness": settings.harness_name,
                        "status": "running",
                        "parentAgentId": parent_agent,
                        "rootAgentId": parent_track.agent_id,
                        "taskStreamId": child_task_id,
                        "parentTaskStreamId": parent_track.task_stream_id,
                    },
                    "taskStream": {
                        "id": child_task_id,
                        "title": goal_short,
                        "kind": "subagent",
                        "phase": "spawn",
                        "status": "running",
                        "agentId": child_agent_id,
                        "agentName": f"{settings.agent_name} ({child_role or 'subagent'})",
                        "agentRole": child_role or "subagent",
                        "parentAgentId": parent_agent,
                        "parentTaskStreamId": parent_track.task_stream_id,
                        "rootTaskStreamId": parent_track.task_stream_id,
                        "harness": settings.harness_name,
                    },
                },
            )
            self.emitter.enqueue(ev, workspace_hint=parent_track.cwd)
        except Exception as exc:
            logger.debug("numberone subagent_start ignored error: %s", exc)

    def subagent_stop(
        self,
        parent_session_id: str = "",
        child_session_id: str | None = None,
        child_subagent_id: str | None = None,
        child_role: str | None = None,
        child_summary: str | None = None,
        child_status: str = "completed",
        duration_ms: int = 0,
        **_: Any,
    ) -> None:
        try:
            settings = self.get_settings()
            if not settings.auto_stream or not settings.bridge_url:
                return
            parent_track = self._get_or_create_track(parent_session_id or "hermes-session", cwd=self.current_cwd())
            mapped_status = (
                "completed"
                if child_status == "completed"
                else "cancelled"
                if child_status == "interrupted"
                else "failed"
            )
            mapped_phase = "complete" if mapped_status == "completed" else "fail"
            tracked: dict[str, Any] | None = None
            lookup_candidates = [
                sanitize_identifier(val, "child", max_len=80)
                for val in (child_subagent_id, child_session_id, child_role)
                if val
            ]
            for cand in lookup_candidates:
                if cand in parent_track.subagents:
                    tracked = parent_track.subagents.get(cand)
                    break
            if tracked is not None:
                for alias in tracked.get("keys", []):
                    parent_track.subagents.pop(alias, None)
            child_key = lookup_candidates[0] if lookup_candidates else "child"
            child_agent_id = tracked["agentId"] if tracked else sanitize_identifier(
                f"{settings.harness_name}:sub:{child_key}", "hermes-sub", max_len=96
            )
            child_task_id = tracked["taskStreamId"] if tracked else sanitize_identifier(
                f"{settings.harness_name}-subtask:{child_key}", "hermes-subtask", max_len=96
            )
            parent_agent = (tracked.get("parentAgentId") if tracked else None) or parent_track.agent_id
            role = child_role or (tracked["role"] if tracked else "subagent")
            summary_short = truncate_text(redact_secrets(child_summary or f"Subagent {mapped_status}"), 220)

            ev = self.emitter.build_event(
                event_type="chat.turn",
                summary=f"[{settings.agent_name}] Subagent ({role}) {mapped_status} ({duration_ms}ms): {summary_short}",
                session_id=child_session_id or parent_track.session_id,
                correlation_id=child_task_id,
                latency_ms=duration_ms,
                tags=["subagent", "subagent-stop", f"status:{mapped_status}"],
                payload={
                    "durationMs": int(duration_ms or 0),
                    "agent": {
                        "id": child_agent_id,
                        "name": f"{settings.agent_name} ({role})",
                        "role": role,
                        "kind": "subagent",
                        "harness": settings.harness_name,
                        "status": mapped_status,
                        "parentAgentId": parent_agent,
                        "rootAgentId": parent_track.agent_id,
                        "taskStreamId": child_task_id,
                        "parentTaskStreamId": parent_track.task_stream_id,
                    },
                    "taskStream": {
                        "id": child_task_id,
                        "title": f"{role} subagent",
                        "kind": "subagent",
                        "phase": mapped_phase,
                        "status": mapped_status,
                        "agentId": child_agent_id,
                        "agentName": f"{settings.agent_name} ({role})",
                        "agentRole": role,
                        "parentAgentId": parent_agent,
                        "parentTaskStreamId": parent_track.task_stream_id,
                        "rootTaskStreamId": parent_track.task_stream_id,
                        "harness": settings.harness_name,
                        "durationMs": int(duration_ms or 0),
                        "progressPct": 100 if mapped_status == "completed" else None,
                        "excerpt": summary_short,
                    },
                },
            )
            self.emitter.enqueue(ev, workspace_hint=parent_track.cwd)
        except Exception as exc:
            logger.debug("numberone subagent_stop ignored error: %s", exc)

    def post_compaction(
        self,
        session_id: str = "",
        kind: str = "summarize",
        reason: str = "unknown",
        before_tokens: int | None = None,
        after_tokens: int | None = None,
        messages_removed: int | None = None,
        **_: Any,
    ) -> None:
        try:
            settings = self.get_settings()
            if not settings.auto_stream or not settings.bridge_url:
                return
            track = self._get_or_create_track(session_id or "hermes-session", cwd=self.current_cwd())
            ev = self.emitter.build_event(
                event_type="context.compacted",
                summary=(
                    f"[{settings.agent_name}] Context compacted ({kind}, reason={reason}, "
                    f"tokens={before_tokens}->{after_tokens}, removed={messages_removed})"
                ),
                session_id=track.session_id,
                correlation_id=track.task_stream_id,
                tags=["compaction", f"compaction:{kind}"],
                payload={
                    "compactionKind": kind,
                    "reason": reason,
                    "beforeTokens": before_tokens,
                    "afterTokens": after_tokens,
                    "messagesRemoved": messages_removed,
                    "agent": self._agent_meta(track, "running"),
                    "taskStream": self._task_meta(track, phase="progress", status="running"),
                },
            )
            self.emitter.enqueue(ev, workspace_hint=track.cwd)
        except Exception as exc:
            logger.debug("numberone post_compaction ignored error: %s", exc)

    def on_session_end(
        self,
        session_id: str = "",
        completed: bool = True,
        failed: bool = False,
        interrupted: bool = False,
        platform: str = "",
        model: str = "",
        **_: Any,
    ) -> None:
        try:
            settings = self.get_settings()
            if not settings.auto_stream or not settings.bridge_url:
                return
            track = self._get_or_create_track(
                session_id or "hermes-session", platform=platform, model=model, cwd=self.current_cwd()
            )
            status = "failed" if failed else ("cancelled" if interrupted else "idle")
            phase = "fail" if failed else "progress"
            ev = self.emitter.build_event(
                event_type="chat.turn",
                summary=f"[{settings.agent_name}] Turn finalized (completed={bool(completed)}, failed={bool(failed)}, interrupted={bool(interrupted)})",
                session_id=track.session_id,
                correlation_id=track.task_stream_id,
                model=model or track.model or None,
                tags=["turn-end", f"status:{status}"],
                payload={
                    "completed": bool(completed),
                    "failed": bool(failed),
                    "interrupted": bool(interrupted),
                    "agent": self._agent_meta(track, status),
                    "taskStream": self._task_meta(
                        track,
                        phase=phase,
                        status="running" if status == "idle" else status,
                    ),
                },
            )
            self.emitter.enqueue(ev, workspace_hint=track.cwd)
        except Exception as exc:
            logger.debug("numberone on_session_end ignored error: %s", exc)

    def on_session_finalize(self, session_id: str = "", platform: str = "", reason: str = "", **_: Any) -> None:
        try:
            settings = self.get_settings()
            if not settings.auto_stream or not settings.bridge_url:
                return
            track = self._get_or_create_track(session_id or "hermes-session", platform=platform, cwd=self.current_cwd())
            ev = self.emitter.build_event(
                event_type="chat.turn",
                summary=f"[{settings.agent_name}] Session closed ({platform or track.platform or 'hermes'}, reason={reason or 'finalize'})",
                session_id=track.session_id,
                correlation_id=track.task_stream_id,
                tags=["session-finalize"],
                payload={
                    "reason": reason or "finalize",
                    "agent": self._agent_meta(track, "completed"),
                    "taskStream": self._task_meta(
                        track,
                        phase="complete",
                        status="completed",
                        progress_pct=100,
                    ),
                },
            )
            self.emitter.enqueue(ev, workspace_hint=track.cwd)
            self.emitter.flush(timeout=1.5)
            with self._lock:
                self._sessions.pop(track.session_id, None)
        except Exception as exc:
            logger.debug("numberone on_session_finalize ignored error: %s", exc)

    def shutdown(self) -> None:
        self.emitter.stop(timeout=2.0)
