"""Pure-stdlib HTTP/HTTPS client for Number One Bridge.

Supports gzip request/response compression, bounded response reading, SSRF/scheme validation,
Bearer token and CLI credential exchange auth, zero-duplicate tenant/group/repo matching,
and idempotent lightweight event ingestion attributed to Hermes.
"""

from __future__ import annotations

import gzip
import ipaddress
import json
import socket
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import zlib
from dataclasses import dataclass
from typing import Any, Mapping

from .config import PluginSettings, normalize_bridge_url
from .redaction import (
    canonicalize_slug,
    normalize_entity_name_key,
    normalize_remote_url_key,
    redact_object,
    redact_secrets,
)

MAX_RESPONSE_BYTES = 8 * 1024 * 1024  # 8 MiB decompressed cap
GZIP_REQUEST_THRESHOLD_BYTES = 1024
_REPO_CACHE_TTL_SECS = 60.0


class BridgeClientError(Exception):
    """Structured Bridge HTTP/validation error with redacted message."""

    def __init__(self, message: str, *, status: int | None = None, code: str | None = None):
        super().__init__(redact_secrets(message))
        self.status = status
        self.code = code


def is_private_or_loopback_host(hostname: str) -> bool:
    """Return True for loopback, private, link-local, or local-domain hosts."""
    host = hostname.strip().lower().strip("[]")
    if not host:
        return True
    if host in ("localhost", "ip6-localhost", "ip6-loopback") or host.endswith(".local"):
        return True
    try:
        ip = ipaddress.ip_address(host)
        return (
            ip.is_private
            or ip.is_loopback
            or ip.is_link_local
            or ip.is_multicast
            or ip.is_reserved
            or ip.is_unspecified
        )
    except ValueError:
        pass
    # Also resolve host to verify DNS does not point to metadata/private IPs when disallowed
    try:
        infos = socket.getaddrinfo(host, None, type=socket.SOCK_STREAM)
        for info in infos:
            addr = info[4][0]
            try:
                ip = ipaddress.ip_address(addr)
                if (
                    ip.is_private
                    or ip.is_loopback
                    or ip.is_link_local
                    or ip.is_multicast
                    or ip.is_reserved
                    or ip.is_unspecified
                ):
                    return True
            except ValueError:
                continue
    except OSError:
        # Unresolvable host will fail cleanly at connect time
        pass
    return False


def validate_bridge_base_url(raw_url: str | None, *, allow_private_hosts: bool) -> str:
    """Validate scheme, absence of embedded credentials, and SSRF/HTTPS policy."""
    normalized = normalize_bridge_url(raw_url)
    if not normalized:
        raise BridgeClientError(
            "Invalid or missing Number One Bridge URL. Configure bridge_url or N1_BRIDGE_URL."
        )
    parsed = urllib.parse.urlsplit(normalized)
    hostname = (parsed.hostname or "").lower()
    is_private = is_private_or_loopback_host(hostname)
    if is_private and not allow_private_hosts:
        raise BridgeClientError(
            f"Blocked private/loopback Bridge host '{hostname}'. "
            "Enable allow_private_hosts or set N1_ALLOW_PRIVATE_HOSTS=1 for local/LAN Bridges."
        )
    if parsed.scheme != "https" and not allow_private_hosts:
        raise BridgeClientError(
            "Cleartext HTTP is disallowed for remote Bridges. Use https:// or enable allow_private_hosts."
        )
    return normalized


class _NoRedirectHandler(urllib.request.HTTPRedirectHandler):
    """Never follow HTTP redirects automatically (prevents SSRF redirect bypass and auth leakage)."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):  # type: ignore[override]
        raise urllib.error.HTTPError(
            req.full_url, code, f"Redirect blocked ({code})", headers, fp
        )


def _decode_response_body(raw: bytes, content_encoding: str | None) -> bytes:
    enc = (content_encoding or "").strip().lower()
    if not raw or not enc or enc == "identity":
        return raw
    if "gzip" in enc:
        decompressor = zlib.decompressobj(16 + zlib.MAX_WBITS)
        out = decompressor.decompress(raw, MAX_RESPONSE_BYTES + 1)
        if len(out) > MAX_RESPONSE_BYTES:
            raise BridgeClientError("Bridge response exceeded maximum allowed decompressed size.")
        return out
    if "deflate" in enc:
        decompressor = zlib.decompressobj()
        out = decompressor.decompress(raw, MAX_RESPONSE_BYTES + 1)
        if len(out) > MAX_RESPONSE_BYTES:
            raise BridgeClientError("Bridge response exceeded maximum allowed decompressed size.")
        return out
    return raw


@dataclass(frozen=True)
class ResolvedBridgeTarget:
    repo_id: str
    tenant_id: str | None
    group_id: str | None
    repo_slug: str
    repo_name: str
    source: str  # "explicit" | "workspace_manifest" | "existing_hermes" | "provisioned_hermes"


class HermesBridgeClient:
    """Thread-safe pure-stdlib client for Number One Bridge."""

    def __init__(self, settings: PluginSettings):
        self._settings = settings
        self._lock = threading.RLock()
        self._resolve_lock = threading.Lock()
        self._compression_supported: bool | None = None
        self._repo_cache: dict[str, tuple[float, ResolvedBridgeTarget]] = {}
        self._opener = urllib.request.build_opener(_NoRedirectHandler())

    @property
    def settings(self) -> PluginSettings:
        return self._settings

    def update_settings(self, settings: PluginSettings) -> None:
        with self._lock:
            self._settings = settings
            self._compression_supported = None
            self._repo_cache.clear()

    def _base_url(self) -> str:
        return validate_bridge_base_url(
            self._settings.bridge_url,
            allow_private_hosts=self._settings.allow_private_hosts,
        )

    def _build_headers(self, *, include_auth: bool = True, content_type: str | None = None) -> dict[str, str]:
        headers: dict[str, str] = {
            "Accept": "application/json",
            "Accept-Encoding": "gzip, deflate",
            "User-Agent": self._settings.user_agent,
            "X-NumberOne-Harness": self._settings.harness_name,
        }
        if content_type:
            headers["Content-Type"] = content_type
        if include_auth:
            if self._settings.bridge_token:
                headers["Authorization"] = f"Bearer {self._settings.bridge_token}"
            elif self._settings.bridge_principal:
                headers["X-Bridge-Principal"] = self._settings.bridge_principal
        return headers

    def request_json(
        self,
        method: str,
        api_path: str,
        *,
        body: Any = None,
        query: Mapping[str, Any] | None = None,
        include_auth: bool = True,
        compress: bool = True,
        timeout: float | None = None,
    ) -> tuple[int, dict[str, Any]]:
        """Execute a bounded JSON HTTP request against Number One Bridge."""
        base = self._base_url()
        clean_path = api_path if api_path.startswith("/") else f"/{api_path}"
        url = f"{base}{clean_path}"
        if query:
            filtered = {str(k): str(v) for k, v in query.items() if v is not None and str(v) != ""}
            if filtered:
                url = f"{url}?{urllib.parse.urlencode(filtered)}"

        raw_body: bytes | None = None
        gzip_body: bytes | None = None
        if body is not None:
            raw_body = json.dumps(body, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
            if (
                compress
                and len(raw_body) >= GZIP_REQUEST_THRESHOLD_BYTES
                and self._compression_supported is not False
            ):
                candidate = gzip.compress(raw_body, compresslevel=6)
                if len(candidate) < len(raw_body):
                    gzip_body = candidate

        eff_timeout = timeout if timeout is not None else self._settings.timeout_seconds

        def _send(use_gzip: bool) -> tuple[int, dict[str, Any]]:
            headers = self._build_headers(
                include_auth=include_auth,
                content_type="application/json" if raw_body is not None else None,
            )
            payload = raw_body
            if use_gzip and gzip_body is not None:
                headers["Content-Encoding"] = "gzip"
                payload = gzip_body

            req = urllib.request.Request(url, data=payload, headers=headers, method=method.upper())
            try:
                with self._opener.open(req, timeout=eff_timeout) as resp:
                    status = int(getattr(resp, "status", resp.getcode()))
                    raw_bytes = resp.read(MAX_RESPONSE_BYTES + 1)
                    if len(raw_bytes) > MAX_RESPONSE_BYTES:
                        raise BridgeClientError("Bridge response exceeded maximum allowed size.")
                    decoded = _decode_response_body(raw_bytes, resp.headers.get("Content-Encoding"))
                    data = self._parse_json_dict(decoded)
                    return status, data
            except urllib.error.HTTPError as exc:
                err_bytes = b""
                try:
                    err_bytes = exc.read(65536)
                except Exception:
                    pass
                decoded = _decode_response_body(err_bytes, exc.headers.get("Content-Encoding") if exc.headers else None)
                data = self._parse_json_dict(decoded)
                return int(exc.code), data
            except (urllib.error.URLError, TimeoutError, OSError) as exc:
                raise BridgeClientError(f"Bridge connection failed: {exc}") from exc

        status, data = _send(gzip_body is not None)
        if gzip_body is not None and (
            status == 415 or (status == 400 and _extract_error_code(data) == "INVALID_JSON")
        ):
            with self._lock:
                self._compression_supported = False
            status, data = _send(False)

        return status, data

    @staticmethod
    def _parse_json_dict(raw: bytes) -> dict[str, Any]:
        text = raw.decode("utf-8", errors="replace").strip()
        if not text:
            return {}
        try:
            parsed = json.loads(text)
            return parsed if isinstance(parsed, dict) else {"data": parsed}
        except ValueError:
            return {"raw": redact_secrets(text[:400])}

    @staticmethod
    def _raise_if_error(status: int, data: dict[str, Any], action: str) -> None:
        if 200 <= status < 300:
            return
        err = data.get("error")
        code = None
        msg = ""
        if isinstance(err, dict):
            code = str(err.get("code") or "") or None
            msg = str(err.get("message") or "")
        elif isinstance(err, str):
            msg = err
        elif isinstance(data.get("raw"), str):
            msg = data["raw"]
        detail = f"{code} — {msg}" if code and msg else (msg or code or f"HTTP {status}")
        raise BridgeClientError(f"{action} failed (HTTP {status}: {detail})", status=status, code=code)

    # ---- Bridge REST API Methods ----

    def health(self) -> dict[str, Any]:
        status, data = self.request_json("GET", "/api/v1/health", include_auth=False)
        self._raise_if_error(status, data, "Bridge health check")
        caps = data.get("capabilities")
        if isinstance(caps, dict) and "compression" in caps:
            with self._lock:
                self._compression_supported = bool(caps.get("compression"))
        return data

    def whoami(self) -> dict[str, Any]:
        status, data = self.request_json("GET", "/api/v1/me")
        self._raise_if_error(status, data, "Bridge authentication check")
        return data

    def list_tenants(self, *, include_archived: bool = False) -> list[dict[str, Any]]:
        status, data = self.request_json(
            "GET",
            "/api/v1/tenants",
            query={"includeArchived": "true"} if include_archived else None,
        )
        self._raise_if_error(status, data, "List Bridge tenants")
        tenants = data.get("tenants")
        return tenants if isinstance(tenants, list) else []

    def list_groups(self, tenant_id: str | None = None) -> list[dict[str, Any]]:
        path = f"/api/v1/tenants/{urllib.parse.quote(tenant_id, safe='')}/groups" if tenant_id else "/api/v1/groups"
        status, data = self.request_json("GET", path)
        self._raise_if_error(status, data, "List Bridge groups")
        groups = data.get("groups")
        return groups if isinstance(groups, list) else []

    def list_repos(
        self,
        *,
        tenant_id: str | None = None,
        group_id: str | None = None,
        compact: bool = True,
    ) -> list[dict[str, Any]]:
        status, data = self.request_json(
            "GET",
            "/api/v1/repos",
            query={
                "tenantId": tenant_id,
                "groupId": group_id,
                "compact": "true" if compact else None,
            },
        )
        self._raise_if_error(status, data, "List Bridge repositories")
        repos = data.get("repos")
        return repos if isinstance(repos, list) else []

    def get_repo(self, repo_id: str) -> dict[str, Any]:
        status, data = self.request_json("GET", f"/api/v1/repos/{urllib.parse.quote(repo_id, safe='')}")
        self._raise_if_error(status, data, f"Get Bridge repo {repo_id}")
        repo = data.get("repo")
        return repo if isinstance(repo, dict) else data

    def get_aggregations(
        self,
        *,
        group_by: str = "tenant",
        search: str | None = None,
        compact: bool = True,
    ) -> dict[str, Any]:
        gb = group_by if group_by in ("tenant", "group", "owner") else "tenant"
        status, data = self.request_json(
            "GET",
            "/api/v1/aggregations",
            query={
                "groupBy": gb,
                "search": search,
                "compact": "true" if compact else None,
            },
        )
        self._raise_if_error(status, data, "Fetch Bridge aggregations")
        return data

    def query_repo_events(
        self,
        repo_id: str,
        *,
        since_seq: int | None = None,
        event_type: str | None = None,
        harness: str | None = None,
        limit: int = 50,
    ) -> list[dict[str, Any]]:
        bounded_limit = max(1, min(200, int(limit)))
        status, data = self.request_json(
            "GET",
            f"/api/v1/repos/{urllib.parse.quote(repo_id, safe='')}/streams/events",
            query={
                "sinceSeq": since_seq,
                "type": event_type,
                "harness": harness,
                "limit": bounded_limit,
            },
        )
        self._raise_if_error(status, data, f"Query stream events for {repo_id}")
        events = data.get("events")
        return events if isinstance(events, list) else []

    def create_tenant(self, *, slug: str, name: str, description: str = "") -> dict[str, Any]:
        status, data = self.request_json(
            "POST",
            "/api/v1/tenants",
            body={"slug": slug, "name": name, "description": description},
        )
        self._raise_if_error(status, data, f"Create Bridge tenant {slug}")
        return data

    def create_group(self, tenant_id: str, *, slug: str, name: str, description: str = "") -> dict[str, Any]:
        status, data = self.request_json(
            "POST",
            f"/api/v1/tenants/{urllib.parse.quote(tenant_id, safe='')}/groups",
            body={"slug": slug, "name": name, "description": description},
        )
        self._raise_if_error(status, data, f"Create Bridge group {slug}")
        return data

    def register_repo(
        self,
        group_id: str,
        *,
        slug: str,
        name: str,
        description: str = "",
        default_branch: str = "main",
        tags: list[str] | None = None,
        workspace_id: str | None = None,
        remote_url: str | None = None,
    ) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "slug": slug,
            "name": name,
            "description": description,
            "defaultBranch": default_branch,
            "tags": tags or [self._settings.harness_name, "ai-agent"],
        }
        if workspace_id:
            payload["workspaceId"] = workspace_id
        if remote_url:
            payload["remoteUrl"] = remote_url
        status, data = self.request_json(
            "POST",
            f"/api/v1/groups/{urllib.parse.quote(group_id, safe='')}/repos",
            body=payload,
        )
        self._raise_if_error(status, data, f"Register Bridge repo {slug}")
        return data

    def ingest_events(self, repo_id: str, events: list[dict[str, Any]]) -> dict[str, Any]:
        """Ingest one or more redacted Number One stream events into a Bridge repo."""
        if not events:
            return {"acceptedCount": 0, "duplicateCount": 0}
        sanitized_events = [redact_object(ev) for ev in events[:500]]
        status, data = self.request_json(
            "POST",
            f"/api/v1/repos/{urllib.parse.quote(repo_id, safe='')}/streams/events",
            body={"events": sanitized_events},
        )
        self._raise_if_error(status, data, f"Ingest stream events into {repo_id}")
        return data

    def exchange_cli_credentials(
        self,
        *,
        device_key: str | None = None,
        email: str | None = None,
        password: str | None = None,
        label: str | None = None,
    ) -> dict[str, Any]:
        """Exchange a Bridge device key or email+password for a revocable API token."""
        body: dict[str, Any] = {
            "label": label or f"hermes-plugin:{socket.gethostname() or 'host'}",
        }
        if device_key:
            body["deviceKey"] = device_key.strip()
        elif email and password:
            body["email"] = email.strip()
            body["password"] = password
        else:
            raise BridgeClientError("Provide either device_key or email + password for CLI exchange.")
        status, data = self.request_json(
            "POST",
            "/api/v1/auth/cli/exchange",
            body=body,
            include_auth=False,
        )
        self._raise_if_error(status, data, "Bridge CLI credential exchange")
        return data

    # ---- Zero-Duplicate Target Stream Resolution ----

    def resolve_target_repo(
        self,
        *,
        workspace_manifest: Mapping[str, Any] | None = None,
        explicit_repo_id: str | None = None,
        allow_provision: bool | None = None,
    ) -> ResolvedBridgeTarget:
        """Resolve which Bridge repo stream should receive Hermes events without creating duplicates.

        Resolution precedence:
          1. Explicit repo_id override (argument or plugin setting)
          2. Active workspace `.numberone/bridge/manifest.json` matched against visible Bridge repos
          3. Existing or auto-provisioned dedicated Hermes stream (`<tenant>/<group>/<repo_slug>`)
        """
        eff_repo_id = explicit_repo_id or self._settings.explicit_repo_id
        if eff_repo_id:
            return ResolvedBridgeTarget(
                repo_id=eff_repo_id,
                tenant_id=None,
                group_id=None,
                repo_slug=eff_repo_id,
                repo_name=eff_repo_id,
                source="explicit",
            )

        manifest_ws_id = _extract_manifest_workspace_id(workspace_manifest)
        cache_key = f"{self._settings.bridge_url or ''}|{manifest_ws_id or 'default'}|{self._settings.tenant_slug}/{self._settings.group_slug}/{self._settings.repo_slug}"
        now = time.monotonic()
        with self._lock:
            cached = self._repo_cache.get(cache_key)
            if cached and (now - cached[0]) < _REPO_CACHE_TTL_SECS:
                return cached[1]

        # Serialize discovery and idempotent provisioning across concurrent threads (e.g. background emitter + tools)
        with self._resolve_lock:
            now = time.monotonic()
            with self._lock:
                cached = self._repo_cache.get(cache_key)
                if cached and (now - cached[0]) < _REPO_CACHE_TTL_SECS:
                    return cached[1]

            repos = self.list_repos(compact=True)

            # 2. Match active workspace manifest against existing repos
            if workspace_manifest:
                matched = _match_repo_for_manifest(repos, workspace_manifest)
                if matched is not None:
                    target = ResolvedBridgeTarget(
                        repo_id=str(matched["repoId"]),
                        tenant_id=str(matched.get("tenantId") or "") or None,
                        group_id=str(matched.get("groupId") or "") or None,
                        repo_slug=str(matched.get("slug") or ""),
                        repo_name=str(matched.get("name") or ""),
                        source="workspace_manifest",
                    )
                    with self._lock:
                        self._repo_cache[cache_key] = (now, target)
                    return target

            # 3. Match existing dedicated Hermes stream by canonical slug
            wanted_tenant_key = canonicalize_slug(self._settings.tenant_slug)
            wanted_group_key = canonicalize_slug(self._settings.group_slug)
            wanted_repo_key = canonicalize_slug(self._settings.repo_slug)

            for repo in repos:
                if repo.get("status") != "active":
                    continue
                r_slug = canonicalize_slug(repo.get("slug"))
                t_slug = canonicalize_slug(repo.get("tenantSlug"))
                if r_slug == wanted_repo_key and (not wanted_tenant_key or t_slug == wanted_tenant_key):
                    target = ResolvedBridgeTarget(
                        repo_id=str(repo["repoId"]),
                        tenant_id=str(repo.get("tenantId") or "") or None,
                        group_id=str(repo.get("groupId") or "") or None,
                        repo_slug=str(repo.get("slug") or wanted_repo_key),
                        repo_name=str(repo.get("name") or "Hermes Agent"),
                        source="existing_hermes",
                    )
                    with self._lock:
                        self._repo_cache[cache_key] = (now, target)
                    return target

            should_provision = self._settings.auto_provision if allow_provision is None else allow_provision
            if not should_provision:
                raise BridgeClientError(
                    f"No matching Bridge stream found for '{self._settings.repo_slug}' and auto_provision is disabled."
                )

            # 4. Provision tenant -> group -> Hermes stream idempotently (safe under concurrent processes too)
            tenants = [t for t in self.list_tenants() if t.get("status") == "active"]
            tenant = next(
                (t for t in tenants if canonicalize_slug(t.get("slug")) == wanted_tenant_key),
                None,
            )
            if tenant is None:
                if tenants:
                    tenant = tenants[0]
                else:
                    try:
                        created_t = self.create_tenant(
                            slug=self._settings.tenant_slug,
                            name=self._settings.tenant_slug.replace("-", " ").title(),
                            description="Auto-provisioned by Hermes Number One plugin",
                        )
                        tenant = created_t.get("tenant") or created_t
                    except BridgeClientError as exc:
                        if exc.status == 409:
                            tenants = [t for t in self.list_tenants() if t.get("status") == "active"]
                            tenant = next(
                                (t for t in tenants if canonicalize_slug(t.get("slug")) == wanted_tenant_key),
                                tenants[0] if tenants else None,
                            )
                        if tenant is None:
                            raise

            tenant_id = str(tenant["tenantId"])
            groups = [g for g in self.list_groups(tenant_id) if g.get("status") == "active"]
            group = next(
                (g for g in groups if canonicalize_slug(g.get("slug")) == wanted_group_key),
                None,
            )
            if group is None:
                try:
                    created_g = self.create_group(
                        tenant_id,
                        slug=self._settings.group_slug,
                        name=self._settings.group_slug.replace("-", " ").title(),
                        description="Autonomous AI agent telemetry streams",
                    )
                    group = created_g.get("group") or created_g
                except BridgeClientError as exc:
                    if exc.status == 409:
                        groups = [g for g in self.list_groups(tenant_id) if g.get("status") == "active"]
                        group = next(
                            (g for g in groups if canonicalize_slug(g.get("slug")) == wanted_group_key),
                            None,
                        )
                    if group is None:
                        raise

            group_id = str(group["groupId"])
            try:
                created_r = self.register_repo(
                    group_id,
                    slug=self._settings.repo_slug,
                    name=f"{self._settings.agent_name} Agent",
                    description="Live Number One event stream emitted by Hermes Agent",
                    default_branch="main",
                    tags=[self._settings.harness_name, "ai-agent", "hermes-plugin"],
                )
                repo_obj = created_r.get("repo") or created_r
            except BridgeClientError as exc:
                if exc.status == 409:
                    fresh_repos = self.list_repos(tenant_id=tenant_id, group_id=group_id, compact=True)
                    repo_obj = next(
                        (r for r in fresh_repos if canonicalize_slug(r.get("slug")) == wanted_repo_key),
                        None,
                    )
                    if repo_obj is None:
                        all_tenant_repos = self.list_repos(tenant_id=tenant_id, compact=True)
                        repo_obj = next(
                            (r for r in all_tenant_repos if canonicalize_slug(r.get("slug")) == wanted_repo_key),
                            None,
                        )
                    if repo_obj is None:
                        raise
                else:
                    raise

            target = ResolvedBridgeTarget(
                repo_id=str(repo_obj["repoId"]),
                tenant_id=tenant_id,
                group_id=group_id,
                repo_slug=str(repo_obj.get("slug") or self._settings.repo_slug),
                repo_name=str(repo_obj.get("name") or f"{self._settings.agent_name} Agent"),
                source="provisioned_hermes",
            )
            with self._lock:
                self._repo_cache[cache_key] = (now, target)
            return target


def _extract_error_code(data: Mapping[str, Any]) -> str:
    err = data.get("error")
    if isinstance(err, Mapping):
        return str(err.get("code") or "")
    return ""


def _extract_manifest_workspace_id(manifest: Mapping[str, Any] | None) -> str | None:
    if not manifest:
        return None
    ws = manifest.get("workspace")
    if isinstance(ws, Mapping) and isinstance(ws.get("workspaceId"), str) and ws["workspaceId"].strip():
        return ws["workspaceId"].strip()
    stream = manifest.get("stream")
    if isinstance(stream, Mapping) and isinstance(stream.get("workspaceId"), str) and stream["workspaceId"].strip():
        return stream["workspaceId"].strip()
    return None


def _match_repo_for_manifest(
    repos: list[dict[str, Any]],
    manifest: Mapping[str, Any],
) -> dict[str, Any] | None:
    active_repos = [r for r in repos if r.get("status") == "active"]
    ws_id = _extract_manifest_workspace_id(manifest)
    if ws_id:
        for repo in active_repos:
            if repo.get("workspaceId") == ws_id:
                return repo

    stream = manifest.get("stream") if isinstance(manifest.get("stream"), Mapping) else {}
    tenant = manifest.get("tenant") if isinstance(manifest.get("tenant"), Mapping) else {}
    remote_key = normalize_remote_url_key(stream.get("remoteUrl"))
    if remote_key:
        for repo in active_repos:
            if normalize_remote_url_key(repo.get("remoteUrl")) == remote_key:
                return repo

    repo_slug_key = canonicalize_slug(stream.get("slug"))
    tenant_slug_key = canonicalize_slug(tenant.get("slug"))
    repo_name_key = normalize_entity_name_key(stream.get("name"))
    for repo in active_repos:
        if tenant_slug_key and canonicalize_slug(repo.get("tenantSlug")) != tenant_slug_key:
            continue
        if repo_slug_key and canonicalize_slug(repo.get("slug")) == repo_slug_key:
            return repo
        if repo_name_key and normalize_entity_name_key(repo.get("name")) == repo_name_key:
            return repo
    return None
