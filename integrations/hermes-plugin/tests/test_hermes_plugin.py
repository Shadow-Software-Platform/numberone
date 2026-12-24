"""Comprehensive unit, adversarial, Hermes v1.0.8 contract, and live HTTP integration tests
for the Number One Hermes Agent plugin.

Zero external dependencies — runs with Python 3.11+ stdlib `unittest`.
"""

from __future__ import annotations

import argparse
import gzip
import http.server
import importlib.util
import json
import os
import sys
import tempfile
import threading
import time
import types
import unittest
from pathlib import Path
from typing import Any

PLUGIN_DIR = Path(__file__).resolve().parent.parent

# Exact Hermes v1.0.8 VALID_HOOKS subset verified from NousResearch/hermes-agent@v1.0.8
HERMES_V108_VALID_HOOKS = frozenset(
    {
        "pre_tool_call",
        "on_tool_start",
        "post_tool_call",
        "transform_terminal_output",
        "transform_tool_result",
        "transform_llm_output",
        "pre_llm_call",
        "post_llm_call",
        "on_stream_start",
        "on_stream_delta",
        "on_stream_end",
        "on_interim_message",
        "pre_verify",
        "pre_api_request",
        "post_api_request",
        "api_request_error",
        "llm_http_response",
        "pre_auxiliary_call",
        "post_auxiliary_call",
        "transform_api_error_classification",
        "on_session_start",
        "on_session_end",
        "on_session_finalize",
        "on_session_reset",
        "on_session_delete",
        "on_session_open",
        "on_skill_lifecycle",
        "subagent_start",
        "subagent_stop",
        "pre_gateway_dispatch",
        "post_gateway_admission",
        "agent_loop_stopped",
        "pre_approval_request",
        "post_approval_response",
        "on_human_input_request",
        "on_human_input_resolved",
        "on_session_prompt",
        "on_session_prompt_settled",
        "on_room_member_activity",
        "pre_transcription",
        "kanban_task_claimed",
        "kanban_task_completed",
        "kanban_task_blocked",
        "gateway_platform_event",
        "pre_command",
        "post_compaction",
        "post_curator_run",
        "pre_background_review",
    }
)


def load_plugin_like_hermes(module_name: str = "hermes_plugins.numberone") -> types.ModuleType:
    """Replicate Hermes v1.0.8 `PluginLoaderMixin._load_directory_module` verbatim."""
    ns_parent = module_name.partition(".")[0]
    if ns_parent not in sys.modules:
        ns_pkg = types.ModuleType(ns_parent)
        ns_pkg.__path__ = []  # type: ignore[attr-defined]
        ns_pkg.__package__ = ns_parent
        sys.modules[ns_parent] = ns_pkg

    prefix = f"{module_name}."
    for key in list(sys.modules):
        if key == module_name or key.startswith(prefix):
            sys.modules.pop(key, None)

    init_file = PLUGIN_DIR / "__init__.py"
    spec = importlib.util.spec_from_file_location(
        module_name,
        init_file,
        submodule_search_locations=[str(PLUGIN_DIR)],
    )
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    mod.__package__ = module_name
    mod.__path__ = [str(PLUGIN_DIR)]  # type: ignore[attr-defined]
    sys.modules[module_name] = mod
    spec.loader.exec_module(mod)
    return mod


class FakeHermesPluginContext:
    """Faithful test double for Hermes v1.0.8 `hermes_cli.plugins_context.PluginContext`."""

    def __init__(self, *, config: dict[str, Any] | None = None, cwd: str = "", profile_name: str = "default"):
        self._config = dict(config or {})
        self._cwd = cwd
        self.profile_name = profile_name
        self.tools: dict[str, dict[str, Any]] = {}
        self.hooks: dict[str, list[Any]] = {}
        self.commands: dict[str, dict[str, Any]] = {}
        self.cli_commands: dict[str, dict[str, Any]] = {}
        self.prompt_sections: dict[str, dict[str, Any]] = {}
        self.session_envs: list[tuple[tuple[str, ...], Any]] = []
        self.skills: dict[str, dict[str, Any]] = {}
        self.unload_callbacks: list[Any] = []

    def get_config(self, key: str, default: Any = None) -> Any:
        return self._config.get(key, default)

    def set_config(self, key: str, value: Any) -> None:
        self._config[key] = value

    def session_cwd(self) -> str:
        return self._cwd

    def register_tool(
        self,
        name: str,
        toolset: str,
        schema: dict[str, Any],
        handler: Any,
        description: str = "",
        emoji: str = "",
        **kwargs: Any,
    ) -> None:
        self.tools[name] = {
            "name": name,
            "toolset": toolset,
            "schema": schema,
            "handler": handler,
            "description": description,
            "emoji": emoji,
            **kwargs,
        }

    def register_hook(self, hook_name: str, callback: Any, *, hold_stream: bool = False) -> None:
        assert hook_name in HERMES_V108_VALID_HOOKS, f"Unknown Hermes v1.0.8 hook: {hook_name}"
        self.hooks.setdefault(hook_name, []).append(callback)

    def register_system_prompt_section(
        self, id: str, content: Any, *, position: str = "after_memory", max_chars: int | None = None
    ) -> None:
        assert position == "after_memory"
        assert max_chars is None or (1 <= max_chars <= 4000)
        self.prompt_sections[id] = {"content": content, "position": position, "max_chars": max_chars}

    def register_session_env(self, names: Any, resolver: Any) -> None:
        self.session_envs.append((tuple(names), resolver))

    def register_command(
        self, name: str, handler: Any, description: str = "", args_hint: str = "", **kwargs: Any
    ) -> None:
        self.commands[name] = {
            "handler": handler,
            "description": description,
            "args_hint": args_hint,
            **kwargs,
        }

    def register_cli_command(
        self, name: str, help: str, setup_fn: Any, handler_fn: Any = None, description: str = ""
    ) -> None:
        self.cli_commands[name] = {
            "help": help,
            "setup_fn": setup_fn,
            "handler_fn": handler_fn,
            "description": description,
        }

    def register_skill(self, name: str, path: Path, description: str = "", frontmatter: Any = None) -> None:
        assert Path(path).is_file(), f"Skill file missing: {path}"
        self.skills[name] = {"path": Path(path), "description": description, "frontmatter": frontmatter}

    def on_unload(self, callback: Any) -> None:
        self.unload_callbacks.append(callback)

    def fire_hook(self, hook_name: str, **kwargs: Any) -> list[Any]:
        results = []
        for cb in self.hooks.get(hook_name, []):
            results.append(cb(**kwargs))
        return results

    def unload(self) -> None:
        for cb in reversed(self.unload_callbacks):
            cb()


class _FakeBridgeState:
    """In-memory Number One Bridge REST server fixture (real HTTP + gzip + auth)."""

    def __init__(self, *, token: str = "n1b_test_secret_token_12345678", reject_gzip: bool = False):
        self.token = token
        self.reject_gzip = reject_gzip
        self.lock = threading.RLock()
        self.tenants: dict[str, dict[str, Any]] = {}
        self.groups: dict[str, dict[str, Any]] = {}
        self.repos: dict[str, dict[str, Any]] = {}
        self.events_by_repo: dict[str, list[dict[str, Any]]] = {}
        self.seen_event_ids: dict[str, set[str]] = {}
        self.received_headers: list[dict[str, str]] = []
        self.gzip_requests_seen = 0
        self._id_counter = 0

    def next_id(self, prefix: str) -> str:
        with self.lock:
            self._id_counter += 1
            return f"{prefix}_{self._id_counter:06d}"

    def seed_topology(
        self,
        *,
        tenant_slug: str = "shadow-software-platform",
        group_slug: str = "general",
        repo_slug: str = "sample-repo",
        workspace_id: str | None = None,
    ) -> tuple[str, str, str]:
        with self.lock:
            tid = self.next_id("ten")
            self.tenants[tid] = {
                "tenantId": tid,
                "slug": tenant_slug,
                "name": tenant_slug.replace("-", " ").title(),
                "status": "active",
                "ownerId": "user:onimurasame",
            }
            gid = self.next_id("grp")
            self.groups[gid] = {
                "groupId": gid,
                "tenantId": tid,
                "slug": group_slug,
                "name": group_slug.title(),
                "status": "active",
            }
            rid = self.next_id("rep")
            self.repos[rid] = {
                "repoId": rid,
                "tenantId": tid,
                "tenantSlug": tenant_slug,
                "groupId": gid,
                "groupSlug": group_slug,
                "slug": repo_slug,
                "name": repo_slug,
                "workspaceId": workspace_id,
                "status": "active",
                "metrics": {"totalEvents": 0, "chainIntegrity": "empty"},
            }
            self.events_by_repo[rid] = []
            self.seen_event_ids[rid] = set()
            return tid, gid, rid


def _start_fake_bridge(state: _FakeBridgeState) -> tuple[http.server.ThreadingHTTPServer, str]:
    class Handler(http.server.BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
            pass

        def _send_json(self, code: int, body: dict[str, Any], *, compress_resp: bool = False) -> None:
            raw = json.dumps(body).encode("utf-8")
            self.send_response(code)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            if compress_resp and "gzip" in (self.headers.get("Accept-Encoding") or ""):
                raw = gzip.compress(raw)
                self.send_header("Content-Encoding", "gzip")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def _check_auth(self) -> bool:
            auth = self.headers.get("Authorization") or ""
            if auth != f"Bearer {state.token}":
                self._send_json(401, {"error": {"code": "UNAUTHORIZED", "message": "Invalid bearer token."}})
                return False
            return True

        def _read_body(self) -> tuple[dict[str, Any] | None, bool]:
            length = int(self.headers.get("Content-Length") or "0")
            raw = self.rfile.read(length) if length > 0 else b""
            if (self.headers.get("Content-Encoding") or "").lower() == "gzip":
                state.gzip_requests_seen += 1
                if state.reject_gzip:
                    self._send_json(415, {"error": {"code": "UNSUPPORTED_ENCODING", "message": "gzip unsupported"}})
                    return None, False
                raw = gzip.decompress(raw)
            return (json.loads(raw.decode("utf-8")) if raw else {}), True

        def do_GET(self) -> None:  # noqa: N802
            state.received_headers.append({k.lower(): v for k, v in self.headers.items()})
            path, _, qs = self.path.partition("?")
            if path == "/api/v1/health":
                self._send_json(
                    200,
                    {
                        "status": "ok",
                        "service": "numberone-bridge",
                        "version": "0.3.0",
                        "capabilities": {"compression": not state.reject_gzip},
                        "journal": {"lastSeq": sum(len(v) for v in state.events_by_repo.values())},
                    },
                    compress_resp=True,
                )
                return

            if not self._check_auth():
                return

            if path == "/api/v1/me":
                self._send_json(
                    200,
                    {
                        "actor": {
                            "principalId": "user:onimurasame",
                            "displayName": "Oni",
                            "isSystemAdmin": True,
                            "authMethod": "api_token",
                        },
                        "visibleTenantCount": len(state.tenants),
                        "visibleGroupCount": len(state.groups),
                        "visibleRepoCount": len(state.repos),
                    },
                )
                return

            if path == "/api/v1/tenants":
                self._send_json(200, {"tenants": list(state.tenants.values())})
                return

            if path.startswith("/api/v1/tenants/") and path.endswith("/groups"):
                tid = path.split("/")[4]
                groups = [g for g in state.groups.values() if g["tenantId"] == tid]
                self._send_json(200, {"groups": groups})
                return

            if path == "/api/v1/repos":
                self._send_json(200, {"repos": list(state.repos.values())}, compress_resp=True)
                return

            if path.startswith("/api/v1/repos/") and path.endswith("/streams/events"):
                rid = path.split("/")[4]
                evs = list(state.events_by_repo.get(rid, []))
                params = dict(part.split("=", 1) for part in qs.split("&") if "=" in part)
                if "harness" in params:
                    evs = [e for e in evs if e.get("harness") == params["harness"]]
                self._send_json(200, {"repoId": rid, "events": evs})
                return

            if path.startswith("/api/v1/repos/"):
                rid = path.split("/")[4]
                repo = state.repos.get(rid)
                if not repo:
                    self._send_json(404, {"error": {"code": "REPO_NOT_FOUND", "message": "Not found"}})
                    return
                self._send_json(200, {"repo": repo})
                return

            if path == "/api/v1/aggregations":
                self._send_json(
                    200,
                    {
                        "groupBy": "tenant",
                        "totals": {"streamCount": len(state.repos), "totalEvents": sum(len(v) for v in state.events_by_repo.values())},
                        "buckets": [],
                    },
                )
                return

            self._send_json(404, {"error": {"code": "NOT_FOUND", "message": path}})

        def do_POST(self) -> None:  # noqa: N802
            state.received_headers.append({k.lower(): v for k, v in self.headers.items()})
            path = self.path.partition("?")[0]
            if path == "/api/v1/auth/cli/exchange":
                body, ok = self._read_body()
                if not ok or body is None:
                    return
                if body.get("deviceKey") == "n1b_dkey_valid_device_key_12345":
                    self._send_json(
                        201,
                        {
                            "token": state.token,
                            "tokenId": "tok_001",
                            "prefix": state.token[:12],
                            "actor": {"principalId": "user:onimurasame", "displayName": "Oni"},
                        },
                    )
                    return
                self._send_json(401, {"error": {"code": "DEVICE_KEY_INVALID", "message": "Invalid device key"}})
                return

            if not self._check_auth():
                return

            body, ok = self._read_body()
            if not ok or body is None:
                return

            if path == "/api/v1/tenants":
                with state.lock:
                    slug_key = str(body["slug"]).strip().lower()
                    if any(str(t["slug"]).strip().lower() == slug_key for t in state.tenants.values()):
                        self._send_json(
                            409,
                            {"error": {"code": "TENANT_SLUG_EXISTS", "message": f"Tenant '{slug_key}' already exists"}},
                        )
                        return
                    tid = state.next_id("ten")
                    rec = {
                        "tenantId": tid,
                        "slug": body["slug"],
                        "name": body["name"],
                        "status": "active",
                        "ownerId": "user:onimurasame",
                    }
                    state.tenants[tid] = rec
                self._send_json(201, {"tenant": rec})
                return

            if path.startswith("/api/v1/tenants/") and path.endswith("/groups"):
                tid = path.split("/")[4]
                with state.lock:
                    slug_key = str(body["slug"]).strip().lower()
                    if any(
                        g["tenantId"] == tid and str(g["slug"]).strip().lower() == slug_key
                        for g in state.groups.values()
                    ):
                        self._send_json(
                            409,
                            {"error": {"code": "GROUP_SLUG_EXISTS", "message": f"Group '{slug_key}' already exists"}},
                        )
                        return
                    gid = state.next_id("grp")
                    rec = {
                        "groupId": gid,
                        "tenantId": tid,
                        "slug": body["slug"],
                        "name": body["name"],
                        "status": "active",
                    }
                    state.groups[gid] = rec
                self._send_json(201, {"group": rec})
                return

            if path.startswith("/api/v1/groups/") and path.endswith("/repos"):
                gid = path.split("/")[4]
                with state.lock:
                    grp = state.groups[gid]
                    ten = state.tenants[grp["tenantId"]]
                    slug_key = str(body["slug"]).strip().lower()
                    if any(
                        r["groupId"] == gid and str(r["slug"]).strip().lower() == slug_key
                        for r in state.repos.values()
                    ):
                        self._send_json(
                            409,
                            {"error": {"code": "REPO_SLUG_EXISTS", "message": f"Repo '{slug_key}' already exists"}},
                        )
                        return
                    rid = state.next_id("rep")
                    rec = {
                        "repoId": rid,
                        "tenantId": ten["tenantId"],
                        "tenantSlug": ten["slug"],
                        "groupId": gid,
                        "groupSlug": grp["slug"],
                        "slug": body["slug"],
                        "name": body["name"],
                        "tags": body.get("tags", []),
                        "status": "active",
                        "metrics": {"totalEvents": 0, "chainIntegrity": "empty"},
                    }
                    state.repos[rid] = rec
                    state.events_by_repo[rid] = []
                    state.seen_event_ids[rid] = set()
                self._send_json(201, {"repo": rec})
                return

            if path.startswith("/api/v1/repos/") and path.endswith("/streams/events"):
                rid = path.split("/")[4]
                if rid not in state.repos:
                    self._send_json(404, {"error": {"code": "REPO_NOT_FOUND", "message": rid}})
                    return
                events = body.get("events", [])
                accepted = 0
                duplicate = 0
                with state.lock:
                    for ev in events:
                        eid = str(ev.get("sourceEventId") or "")
                        if eid and eid in state.seen_event_ids[rid]:
                            duplicate += 1
                            continue
                        if eid:
                            state.seen_event_ids[rid].add(eid)
                        state.events_by_repo[rid].append(ev)
                        accepted += 1
                    state.repos[rid]["metrics"]["totalEvents"] = len(state.events_by_repo[rid])
                    state.repos[rid]["metrics"]["chainIntegrity"] = "verified"
                self._send_json(202, {"acceptedCount": accepted, "duplicateCount": duplicate})
                return

            self._send_json(404, {"error": {"code": "NOT_FOUND", "message": path}})

    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    port = server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    return server, f"http://127.0.0.1:{port}"


class TestHermesNumberOnePlugin(unittest.TestCase):
    def setUp(self) -> None:
        self.plugin_mod = load_plugin_like_hermes("hermes_plugins.numberone")
        self.redaction = sys.modules["hermes_plugins.numberone.redaction"]
        self.config_mod = sys.modules["hermes_plugins.numberone.config"]
        self.bridge_mod = sys.modules["hermes_plugins.numberone.bridge_client"]
        self.local_mod = sys.modules["hermes_plugins.numberone.local_n1"]

    def test_hermes_loader_manifest_parity_and_fast_register(self) -> None:
        """Verify plugin loads cleanly under Hermes synthetic namespace and matches plugin.yaml."""
        t0 = time.monotonic()
        ctx = FakeHermesPluginContext()
        runtime = self.plugin_mod.register(ctx)
        elapsed_ms = (time.monotonic() - t0) * 1000.0
        try:
            self.assertLess(elapsed_ms, 500.0, "register(ctx) must be fast with zero network I/O")

            manifest_text = (PLUGIN_DIR / "plugin.yaml").read_text(encoding="utf-8")
            for tool_name in ctx.tools:
                self.assertIn(f"- {tool_name}", manifest_text)
                self.assertEqual(ctx.tools[tool_name]["toolset"], "numberone")
            for hook_name in ctx.hooks:
                self.assertIn(f"- {hook_name}", manifest_text)
                self.assertIn(hook_name, HERMES_V108_VALID_HOOKS)

            self.assertEqual(
                set(ctx.tools.keys()),
                {
                    "numberone_brief",
                    "numberone_consult",
                    "numberone_arbitrate",
                    "numberone_record",
                    "numberone_crew",
                    "numberone_bridge",
                },
            )
            self.assertIn("numberone", ctx.commands)
            self.assertIn("numberone", ctx.cli_commands)
            self.assertIn("numberone.context", ctx.prompt_sections)
            self.assertIn("numberone", ctx.skills)
            self.assertEqual(len(ctx.session_envs), 1)
            self.assertIn("N1_HARNESS", ctx.session_envs[0][0])
            self.assertEqual(runtime.get_settings().harness_name, "hermes")
        finally:
            ctx.unload()

    def test_secret_redaction_and_url_ssrf_boundaries(self) -> None:
        """Adversarial check: secrets, credentials, and unsafe URLs are strictly scrubbed/blocked."""
        raw = (
            "Bearer supersecrettoken9999 "
            "n1b_live_token_abcdef123456 "
            "n1b_dkey_device_key_99887766 "
            "ghp_1234567890abcdefghij1234567890 "
            "https://alice:hunter2@bridge.example.com/api?token=topsecret99&ok=1 "
            '{"password": "mySecretPassword123"}'
        )
        scrubbed = self.redaction.redact_secrets(raw)
        for leak in ("supersecrettoken9999", "n1b_live_token_abcdef123456", "n1b_dkey_device_key_99887766", "hunter2", "topsecret99", "mySecretPassword123", "ghp_1234567890"):
            self.assertNotIn(leak, scrubbed)
        self.assertIn("ok=1", scrubbed)

        with self.assertRaises(self.bridge_mod.BridgeClientError):
            self.bridge_mod.validate_bridge_base_url("file:///etc/passwd", allow_private_hosts=True)
        with self.assertRaises(self.bridge_mod.BridgeClientError):
            self.bridge_mod.validate_bridge_base_url("https://user:pass@bridge.example.com", allow_private_hosts=True)
        with self.assertRaises(self.bridge_mod.BridgeClientError):
            self.bridge_mod.validate_bridge_base_url("http://127.0.0.1:8080", allow_private_hosts=False)
        with self.assertRaises(self.bridge_mod.BridgeClientError):
            self.bridge_mod.validate_bridge_base_url("http://bridge.example.com", allow_private_hosts=False)
        self.assertEqual(
            self.bridge_mod.validate_bridge_base_url("http://127.0.0.1:8080/", allow_private_hosts=True),
            "http://127.0.0.1:8080",
        )

    def test_credentials_store_url_scoped_allow_private_hosts(self) -> None:
        """Saved allowPrivateHosts=true only applies to the exact saved URL."""
        with tempfile.TemporaryDirectory() as tmp:
            pdir = Path(tmp)
            (pdir / "credentials.json").write_text(
                json.dumps(
                    {
                        "schemaVersion": 1,
                        "updatedAt": "2026-12-24T00:00:00Z",
                        "defaultBridgeUrl": "http://127.0.0.1:8080",
                        "bridges": {
                            "http://127.0.0.1:8080": {
                                "bridgeUrl": "http://127.0.0.1:8080",
                                "token": "n1b_saved_cred_token_12345678",
                                "allowPrivateHosts": True,
                            }
                        },
                    }
                ),
                encoding="utf-8",
            )
            s_matched = self.config_mod.resolve_settings(env={}, profile_dir=pdir)
            self.assertEqual(s_matched.auth_source, "credentials")
            self.assertEqual(s_matched.bridge_token, "n1b_saved_cred_token_12345678")
            self.assertTrue(s_matched.allow_private_hosts)

            s_other = self.config_mod.resolve_settings(
                env={"N1_BRIDGE_URL": "http://192.168.1.99:8080"},
                profile_dir=pdir,
            )
            self.assertFalse(s_other.allow_private_hosts)
            self.assertEqual(s_other.auth_source, "none")

    def test_live_http_bridge_lifecycle_tools_and_hermes_identity(self) -> None:
        """End-to-end test over real loopback HTTP verifying Hermes identity, hooks, tools, and redaction."""
        bridge_state = _FakeBridgeState()
        server, base_url = _start_fake_bridge(bridge_state)
        try:
            with tempfile.TemporaryDirectory() as ws_tmp:
                ws = Path(ws_tmp)
                # Build an attached read-only .numberone/ workspace
                (ws / ".numberone" / "stream" / "events").mkdir(parents=True)
                (ws / ".numberone" / "bridge").mkdir(parents=True)
                (ws / ".numberone" / "cache").mkdir(parents=True)
                (ws / ".numberone" / "config.json").write_text(
                    json.dumps(
                        {
                            "schemaVersion": 1,
                            "workspaceId": "ws-hermes-test-001",
                            "workspaceName": "HermesDemoApp",
                            "tenant": {"slug": "shadow-software-platform", "name": "Shadow Software Platform"},
                            "stream": {"slug": "hermes-demo-app", "primaryCategory": "general"},
                        }
                    ),
                    encoding="utf-8",
                )
                (ws / ".numberone" / "stream" / "head.json").write_text(
                    json.dumps({"lastSeq": 7, "lastHash": "a" * 64}),
                    encoding="utf-8",
                )
                (ws / ".numberone" / "cache" / "projection.json").write_text(
                    json.dumps(
                        {
                            "lastSeq": 7,
                            "currentBranch": "master",
                            "directives": {
                                "dir-1": {
                                    "id": "dir-1",
                                    "title": "Always test",
                                    "directive": "Never ship untested code",
                                    "severity": "blocking",
                                    "active": True,
                                }
                            },
                            "lessons": {
                                "lsn-1": {
                                    "id": "lsn-1",
                                    "title": "Use gzip fallback",
                                    "preventionRule": "Retry uncompressed on HTTP 415",
                                    "severity": "high",
                                    "verified": True,
                                }
                            },
                            "decisions": {},
                            "failedAttempts": [],
                        }
                    ),
                    encoding="utf-8",
                )

                ctx = FakeHermesPluginContext(
                    config={
                        "bridge_url": base_url,
                        "bridge_token": bridge_state.token,
                        "allow_private_hosts": True,
                        "harness_name": "hermes",
                        "agent_name": "Hermes",
                        "auto_stream": True,
                        "auto_provision": True,
                        "local_write_mode": False,
                    },
                    cwd=str(ws),
                )
                runtime = self.plugin_mod.register(ctx)
                try:
                    # 1. Cache-safe system prompt section & session env
                    prompt_sec = ctx.prompt_sections["numberone.context"]["content"]({"cwd": str(ws)})
                    self.assertIn("harness `hermes`", prompt_sec)
                    self.assertIn("HermesDemoApp", prompt_sec)
                    self.assertIn("Always test", prompt_sec)
                    self.assertLessEqual(len(prompt_sec), 3000)

                    env_vars = ctx.session_envs[0][1]("sess-hermes-01")
                    self.assertEqual(env_vars["N1_HARNESS"], "hermes")
                    self.assertEqual(env_vars["N1_AGENT_NAME"], "Hermes")
                    self.assertEqual(env_vars["N1_SESSION_ID"], "sess-hermes-01")
                    self.assertEqual(env_vars["N1_BRIDGE_URL"], base_url)
                    self.assertEqual(Path(env_vars["N1_WORKSPACE"]).resolve(), ws.resolve())

                    # 2. Fire complete Hermes lifecycle hooks (including secret payload & own-tool recursion guard)
                    ctx.fire_hook("on_session_open", session_id="sess-hermes-01", platform="api_server", reason="create")
                    ctx.fire_hook("on_session_start", session_id="sess-hermes-01", model="gemini-4-neon", platform="api_server")
                    ctx.fire_hook(
                        "post_tool_call",
                        tool_name="numberone_bridge",
                        args={"action": "status"},
                        result='{"ok": true}',
                        session_id="sess-hermes-01",
                        duration_ms=5,
                    )
                    ctx.fire_hook(
                        "post_tool_call",
                        tool_name="terminal",
                        args={"command": "echo Bearer leak_me_secret_99999", "path": "src/app.py"},
                        result='{"ok": true}',
                        session_id="sess-hermes-01",
                        duration_ms=42,
                    )
                    ctx.fire_hook(
                        "subagent_start",
                        parent_session_id="sess-hermes-01",
                        child_session_id="sess-child-01",
                        child_subagent_id="sub-01",
                        child_role="researcher",
                        child_goal="Verify API schemas",
                    )
                    ctx.fire_hook(
                        "subagent_stop",
                        parent_session_id="sess-hermes-01",
                        child_session_id="sess-child-01",
                        child_role="researcher",
                        child_summary="Schemas verified cleanly",
                        child_status="completed",
                        duration_ms=1200,
                    )
                    ctx.fire_hook(
                        "post_compaction",
                        session_id="sess-hermes-01",
                        kind="summarize",
                        reason="pre_api",
                        before_tokens=90000,
                        after_tokens=18000,
                        messages_removed=24,
                    )
                    ctx.fire_hook(
                        "post_llm_call",
                        session_id="sess-hermes-01",
                        user_message="Deploy with n1b_secret_leak_abc12345",
                        assistant_response="Deployment checked cleanly.",
                        model="gemini-4-neon",
                        platform="api_server",
                        turn_id="turn-01",
                    )
                    ctx.fire_hook("on_session_end", session_id="sess-hermes-01", completed=True, failed=False, interrupted=False)
                    ctx.fire_hook("on_session_finalize", session_id="sess-hermes-01", platform="api_server", reason="done")

                    self.assertTrue(runtime.emitter.flush(timeout=3.0))

                    # Verify auto-provisioned dedicated hermes-agent stream received all events (minus own-tool skip)
                    self.assertEqual(len(bridge_state.repos), 1)
                    repo = next(iter(bridge_state.repos.values()))
                    self.assertEqual(repo["slug"], "hermes-agent")
                    ingested = bridge_state.events_by_repo[repo["repoId"]]
                    self.assertEqual(len(ingested), 8)  # 9 hooks fired - 1 skipped numberone_bridge - 1 deduped session start = 8!

                    for ev in ingested:
                        self.assertEqual(ev["harness"], "hermes")
                        self.assertEqual(ev["actor"]["kind"], "ai-agent")
                        self.assertEqual(ev["actor"]["id"], "agent:hermes")
                        self.assertEqual(ev["actor"]["name"], "Hermes")
                        self.assertIn("hermes", ev["tags"])
                        serialized = json.dumps(ev)
                        self.assertNotIn("leak_me_secret_99999", serialized)
                        self.assertNotIn("n1b_secret_leak_abc12345", serialized)

                    types_seen = [ev["type"] for ev in ingested]
                    self.assertIn("harness.switched", types_seen)
                    self.assertIn("exec.completed", types_seen)
                    self.assertIn("context.compacted", types_seen)
                    self.assertIn("chat.turn", types_seen)

                    # Verify subagent_start and subagent_stop correlated to the EXACT same subagent ID (no orphan ID)
                    sub_events = [ev for ev in ingested if "subagent" in ev.get("tags", [])]
                    self.assertEqual(len(sub_events), 2)
                    sub_agent_ids = {ev["payload"]["agent"]["id"] for ev in sub_events}
                    self.assertEqual(sub_agent_ids, {"hermes:sub:sub-01"})
                    self.assertEqual(sub_events[1]["payload"]["agent"]["status"], "completed")

                    # Verify User-Agent and X-NumberOne-Harness headers on wire
                    self.assertTrue(
                        any(
                            "numberone-hermes-plugin" in h.get("user-agent", "")
                            and h.get("x-numberone-harness") == "hermes"
                            for h in bridge_state.received_headers
                        )
                    )

                    # 3. Exercise tools: numberone_bridge, numberone_record (L4 enforced), numberone_brief
                    bridge_status = json.loads(ctx.tools["numberone_bridge"]["handler"]({"action": "status"}))
                    self.assertTrue(bridge_status["ok"])
                    self.assertEqual(bridge_status["identity"]["harness"], "hermes")
                    self.assertEqual(bridge_status["health"]["status"], "ok")

                    whoami_res = json.loads(ctx.tools["numberone_bridge"]["handler"]({"action": "whoami"}))
                    self.assertTrue(whoami_res["ok"])
                    self.assertEqual(whoami_res["harness"], "hermes")

                    # L4 boundary: forging privileged event type must fail closed
                    forged = json.loads(
                        ctx.tools["numberone_record"]["handler"](
                            {"kind": "event", "event_type": "directive.superseded", "summary": "forged"}
                        )
                    )
                    self.assertFalse(forged["ok"])
                    self.assertEqual(forged["code"], "L4_FORBIDDEN_EVENT_TYPE")

                    # Valid L4 lesson capture forces verified=False and ships as harness="hermes"
                    lesson_res = json.loads(
                        ctx.tools["numberone_record"]["handler"](
                            {
                                "kind": "lesson",
                                "title": "Check Bridge gzip fallback",
                                "problem": "HTTP 415 on old proxies",
                                "root_cause": "Content-Encoding rejected",
                                "resolution": "Retry without gzip",
                                "prevention_rule": "Always implement 415 fallback",
                                "severity": "high",
                            },
                            session_id="sess-hermes-01",
                        )
                    )
                    self.assertTrue(lesson_res["ok"])
                    self.assertEqual(lesson_res["harness"], "hermes")
                    self.assertEqual(lesson_res["bridge"]["acceptedCount"], 1)
                    last_ev = bridge_state.events_by_repo[repo["repoId"]][-1]
                    self.assertEqual(last_ev["type"], "lesson.captured")
                    self.assertFalse(last_ev["payload"]["verified"])

                    # Slash command `/numberone status` & `/numberone test`
                    slash_status = ctx.commands["numberone"]["handler"]("status")
                    self.assertIn("harness=`hermes`", slash_status)
                    slash_test = ctx.commands["numberone"]["handler"]("test", session_id="sess-hermes-01")
                    self.assertIn("Verified Hermes -> Bridge delivery!", slash_test)

                    # CLI subcommand parser + execution
                    parser = argparse.ArgumentParser(prog="hermes numberone")
                    ctx.cli_commands["numberone"]["setup_fn"](parser)
                    parsed_cli = parser.parse_args(["whoami", "--json"])
                    self.assertEqual(ctx.cli_commands["numberone"]["handler_fn"](parsed_cli), 0)
                finally:
                    ctx.unload()
        finally:
            server.shutdown()
            server.server_close()

    def test_workspace_manifest_routes_to_matching_bridge_repo_and_gzip_415_fallback(self) -> None:
        """Verify workspace `.numberone/bridge/manifest.json` routing and HTTP 415 gzip fallback."""
        bridge_state = _FakeBridgeState(reject_gzip=True)
        _, _, matched_rid = bridge_state.seed_topology(
            tenant_slug="shadow-software-platform",
            group_slug="general",
            repo_slug="target-workspace",
            workspace_id="ws-exact-match-999",
        )
        server, base_url = _start_fake_bridge(bridge_state)
        try:
            with tempfile.TemporaryDirectory() as ws_tmp:
                ws = Path(ws_tmp)
                (ws / ".numberone" / "stream" / "events").mkdir(parents=True)
                (ws / ".numberone" / "bridge").mkdir(parents=True)
                (ws / ".numberone" / "config.json").write_text(
                    json.dumps({"schemaVersion": 1, "workspaceId": "ws-exact-match-999", "workspaceName": "target-workspace"}),
                    encoding="utf-8",
                )
                (ws / ".numberone" / "bridge" / "manifest.json").write_text(
                    json.dumps(
                        {
                            "schemaVersion": 1,
                            "contract": "numberone-bridge-bootstrap/v1",
                            "workspace": {"workspaceId": "ws-exact-match-999", "workspaceName": "target-workspace"},
                            "tenant": {"slug": "shadow-software-platform"},
                            "stream": {"slug": "target-workspace", "name": "target-workspace"},
                        }
                    ),
                    encoding="utf-8",
                )

                ctx = FakeHermesPluginContext(
                    config={
                        "bridge_url": base_url,
                        "bridge_token": bridge_state.token,
                        "allow_private_hosts": True,
                        "auto_provision": False,
                    },
                    cwd=str(ws),
                )
                runtime = self.plugin_mod.register(ctx)
                try:
                    # Emit large (> 1024 B) payload to exercise gzip compression + 415 fallback
                    big_summary = "Hermes large telemetry check " + ("x" * 1500)
                    ev = runtime.emitter.build_event(
                        event_type="chat.thinking",
                        summary=big_summary,
                        session_id="sess-ws-match",
                        payload={"thought": "y" * 2000},
                    )
                    receipt = runtime.emitter.emit_now(ev, workspace_hint=str(ws))
                    self.assertTrue(receipt["ok"])
                    self.assertEqual(receipt["repoId"], matched_rid)
                    self.assertEqual(receipt["targetSource"], "workspace_manifest")
                    self.assertGreaterEqual(bridge_state.gzip_requests_seen, 1)
                    self.assertEqual(len(bridge_state.events_by_repo[matched_rid]), 1)
                finally:
                    ctx.unload()
        finally:
            server.shutdown()
            server.server_close()

    def test_local_write_mode_guard_and_queue_backpressure(self) -> None:
        """Verify local_write_mode=false refuses mutating CLI commands and queue caps at 500."""
        settings = self.config_mod.resolve_settings(
            env={},
            overrides={"bridge_url": "http://127.0.0.1:1", "allow_private_hosts": True, "local_write_mode": False},
        )
        res = self.local_mod.run_n1_command(settings, ["think", "hello"], mutating=True)
        self.assertFalse(res["ok"])
        self.assertEqual(res["code"], "LOCAL_WRITE_DISABLED")

        # Backpressure test: enqueue 600 events while worker is prevented from shipping
        client = self.bridge_mod.HermesBridgeClient(settings)
        emitter_mod = sys.modules["hermes_plugins.numberone.emitter"]
        emitter = emitter_mod.HermesEventEmitter(settings, client)
        emitter._stop.set()  # prevent worker spawn; test queue cap directly
        emitter._stop.clear()
        # Temporarily replace _ensure_worker with no-op so queue fills deterministically
        emitter._ensure_worker = lambda: None  # type: ignore[method-assign]
        for i in range(550):
            ev = emitter.build_event(event_type="chat.thinking", summary=f"msg {i}", session_id="s1")
            emitter.enqueue(ev)
        st = emitter.stats()
        self.assertEqual(st["queued"], 500)
        self.assertEqual(st["dropped"], 50)

    def test_concurrent_empty_bridge_provisioning_and_cross_client_409_recovery(self) -> None:
        """Regression test: concurrent background/foreground + multi-client auto-provisioning never fails on 409."""
        bridge_state = _FakeBridgeState()
        server, base_url = _start_fake_bridge(bridge_state)
        try:
            ctx = FakeHermesPluginContext(
                config={
                    "bridge_url": base_url,
                    "bridge_token": bridge_state.token,
                    "allow_private_hosts": True,
                    "auto_stream": True,
                    "auto_provision": True,
                }
            )
            runtime = self.plugin_mod.register(ctx)
            # Independent second client simulating a second Hermes process racing on the same empty Bridge
            peer_settings = self.config_mod.resolve_settings(
                env={},
                overrides={
                    "bridge_url": base_url,
                    "bridge_token": bridge_state.token,
                    "allow_private_hosts": True,
                    "auto_provision": True,
                },
            )
            peer_client = self.bridge_mod.HermesBridgeClient(peer_settings)
            peer_emitter_mod = sys.modules["hermes_plugins.numberone.emitter"]
            peer_emitter = peer_emitter_mod.HermesEventEmitter(peer_settings, peer_client)

            barrier = threading.Barrier(6)
            thread_errors: list[str] = []
            resolved_repo_ids: list[str] = []
            res_lock = threading.Lock()

            def _worker(idx: int) -> None:
                try:
                    barrier.wait(timeout=5.0)
                    if idx % 3 == 0:
                        ev = runtime.emitter.build_event(
                            event_type="chat.thinking",
                            summary=f"background event {idx}",
                            session_id=f"race-sess-{idx}",
                        )
                        runtime.emitter.enqueue(ev)
                    elif idx % 3 == 1:
                        ev = runtime.emitter.build_event(
                            event_type="decision.recorded",
                            summary=f"sync event {idx}",
                            session_id=f"race-sess-{idx}",
                        )
                        receipt = runtime.emitter.emit_now(ev)
                        with res_lock:
                            resolved_repo_ids.append(receipt["repoId"])
                    else:
                        ev = peer_emitter.build_event(
                            event_type="chat.turn",
                            summary=f"peer process event {idx}",
                            session_id=f"peer-sess-{idx}",
                        )
                        receipt = peer_emitter.emit_now(ev)
                        with res_lock:
                            resolved_repo_ids.append(receipt["repoId"])
                except Exception as exc:
                    with res_lock:
                        thread_errors.append(f"worker-{idx}: {exc}")

            threads = [threading.Thread(target=_worker, args=(i,)) for i in range(6)]
            for t in threads:
                t.start()
            for t in threads:
                t.join(timeout=10.0)

            try:
                self.assertEqual(thread_errors, [], f"Concurrent provisioning errors: {thread_errors}")
                self.assertTrue(runtime.emitter.flush(timeout=5.0))
                stats = runtime.emitter.stats()
                self.assertEqual(stats["errors"], 0, f"Emitter recorded error: {stats['lastError']}")
                self.assertEqual(len(bridge_state.tenants), 1)
                self.assertEqual(len(bridge_state.groups), 1)
                self.assertEqual(len(bridge_state.repos), 1)
                sole_repo = next(iter(bridge_state.repos.values()))
                self.assertEqual(sole_repo["slug"], "hermes-agent")
                self.assertEqual(set(resolved_repo_ids), {sole_repo["repoId"]})
                self.assertEqual(len(bridge_state.events_by_repo[sole_repo["repoId"]]), 6)
            finally:
                peer_emitter.stop(timeout=2.0)
                ctx.unload()
        finally:
            server.shutdown()
            server.server_close()


if __name__ == "__main__":
    unittest.main()
