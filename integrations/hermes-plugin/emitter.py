"""Non-blocking background event emitter shipping redacted Hermes events to Number One Bridge.

Guarantees:
- Never stalls Hermes's agent loop or tool execution (bounded in-memory queue, drop-oldest).
- Deduplicates idempotently via deterministic `sourceEventId`.
- Always stamps `harness: "hermes"` and `actor: {kind: "ai-agent", id: "agent:hermes", name: "Hermes"}`.
- Redacts all secrets before leaving the host.
- Flushes cleanly on session end and plugin unload.
"""

from __future__ import annotations

import logging
import queue
import threading
import time
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Mapping

from .bridge_client import BridgeClientError, HermesBridgeClient, ResolvedBridgeTarget
from .config import PluginSettings
from .local_n1 import find_numberone_workspace, read_workspace_bridge_manifest
from .redaction import redact_object, redact_secrets, sanitize_tag, stable_event_id, truncate_text

logger = logging.getLogger("hermes_plugins.numberone.emitter")

MAX_QUEUE_SIZE = 500
MAX_BATCH_SIZE = 25
FLUSH_INTERVAL_SECS = 0.75
MAX_SUMMARY_LEN = 900


def utc_now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


@dataclass(frozen=True)
class _QueuedEvent:
    event: dict[str, Any]
    workspace_hint: str | None
    repo_id: str | None


class HermesEventEmitter:
    """Thread-safe non-blocking event shipper with synchronous `emit_now` support."""

    def __init__(self, settings: PluginSettings, client: HermesBridgeClient):
        self._settings = settings
        self._client = client
        self._queue: queue.Queue[_QueuedEvent] = queue.Queue(maxsize=MAX_QUEUE_SIZE)
        self._wake = threading.Event()
        self._stop = threading.Event()
        self._lock = threading.RLock()
        self._worker: threading.Thread | None = None
        self._flush_done = threading.Event()
        self._flush_done.set()
        self._in_flight = 0

        # Telemetry counters
        self._enqueued = 0
        self._shipped = 0
        self._duplicates = 0
        self._dropped = 0
        self._errors = 0
        self._last_error: str | None = None
        self._last_repo_id: str | None = None
        self._last_shipped_at: str | None = None
        self._seq_counter = 0

    def update_settings(self, settings: PluginSettings) -> None:
        with self._lock:
            self._settings = settings
        self._client.update_settings(settings)

    def stats(self) -> dict[str, Any]:
        with self._lock:
            return {
                "running": bool(self._worker and self._worker.is_alive()),
                "queued": self._queue.qsize(),
                "enqueued": self._enqueued,
                "shipped": self._shipped,
                "duplicates": self._duplicates,
                "dropped": self._dropped,
                "errors": self._errors,
                "lastError": self._last_error,
                "lastRepoId": self._last_repo_id,
                "lastShippedAt": self._last_shipped_at,
            }

    def build_event(
        self,
        *,
        event_type: str,
        summary: str,
        session_id: str,
        source_event_id: str | None = None,
        tags: list[str] | None = None,
        affected_paths: list[str] | None = None,
        payload: Mapping[str, Any] | None = None,
        correlation_id: str | None = None,
        causation_id: str | None = None,
        prompt_id: str | None = None,
        prompt_input: str | None = None,
        prompt_inference: str | None = None,
        prompt_output: str | None = None,
        model: str | None = None,
        latency_ms: int | float | None = None,
        timestamp: str | None = None,
    ) -> dict[str, Any]:
        """Construct a Bridge LightweightStreamEvent stamped with canonical Hermes identity."""
        with self._lock:
            self._seq_counter += 1
            local_seq = self._seq_counter
            settings = self._settings

        ts = timestamp or utc_now_iso()
        safe_summary = truncate_text(redact_secrets(summary).strip() or event_type, MAX_SUMMARY_LEN)

        tag_list: list[str] = []
        seen_tags: set[str] = set()
        for raw_tag in (settings.harness_name, *(tags or [])):
            cleaned = sanitize_tag(raw_tag)
            if cleaned and cleaned not in seen_tags and len(tag_list) < 32:
                seen_tags.add(cleaned)
                tag_list.append(cleaned)

        clean_paths: list[str] = []
        seen_paths: set[str] = set()
        for p in affected_paths or []:
            if isinstance(p, str) and p.strip():
                redacted_p = redact_secrets(p.strip())[:260]
                if redacted_p not in seen_paths and len(clean_paths) < 100:
                    seen_paths.add(redacted_p)
                    clean_paths.append(redacted_p)

        event_id = source_event_id or stable_event_id(
            settings.harness_name,
            session_id,
            event_type,
            ts,
            local_seq,
            safe_summary[:120],
        )

        event: dict[str, Any] = {
            "sourceEventId": event_id,
            "type": event_type,
            "summary": safe_summary,
            "actor": dict(settings.actor),
            "harness": settings.harness_name,
            "sessionId": session_id[:120] if session_id else f"{settings.harness_name}-session",
            "tags": tag_list,
            "affectedPaths": clean_paths,
            "payload": redact_object(dict(payload or {})),
            "timestamp": ts,
        }
        if correlation_id:
            event["correlationId"] = str(correlation_id)[:120]
        if causation_id:
            event["causationId"] = str(causation_id)[:120]
        if prompt_id:
            event["promptId"] = str(prompt_id)[:120]
        if prompt_input:
            event["input"] = truncate_text(redact_secrets(prompt_input), 8000)
        if prompt_inference:
            event["inference"] = truncate_text(redact_secrets(prompt_inference), 8000)
        if prompt_output:
            event["output"] = truncate_text(redact_secrets(prompt_output), 8000)
        if model:
            event["model"] = str(model).strip()[:120]
        if isinstance(latency_ms, (int, float)) and latency_ms >= 0:
            event["latencyMs"] = min(3_600_000, round(float(latency_ms)))

        return event

    def _ensure_worker(self) -> None:
        with self._lock:
            if self._stop.is_set():
                return
            if self._worker is not None and self._worker.is_alive():
                return
            worker = threading.Thread(
                target=self._run_loop,
                name="numberone-hermes-emitter",
                daemon=True,
            )
            self._worker = worker
            worker.start()

    def enqueue(
        self,
        event: dict[str, Any],
        *,
        workspace_hint: str | None = None,
        repo_id: str | None = None,
    ) -> bool:
        """Non-blocking enqueue for background shipping to Number One Bridge."""
        with self._lock:
            if self._stop.is_set() or not self._settings.bridge_url:
                return False

        self._ensure_worker()
        item = _QueuedEvent(event=event, workspace_hint=workspace_hint, repo_id=repo_id)

        with self._lock:
            self._flush_done.clear()
            try:
                self._queue.put_nowait(item)
            except queue.Full:
                # Drop oldest item to preserve bounded memory under prolonged outages
                try:
                    self._queue.get_nowait()
                    self._dropped += 1
                except queue.Empty:
                    pass
                try:
                    self._queue.put_nowait(item)
                except queue.Full:
                    self._dropped += 1
                    if self._queue.empty() and self._in_flight == 0:
                        self._flush_done.set()
                    return False
            self._enqueued += 1
        self._wake.set()
        return True

    def emit_now(
        self,
        event: dict[str, Any],
        *,
        workspace_hint: str | None = None,
        repo_id: str | None = None,
    ) -> dict[str, Any]:
        """Synchronously resolve target Bridge stream and ship one event, returning a verified receipt."""
        target = self._resolve_target(workspace_hint=workspace_hint, repo_id=repo_id)
        res = self._client.ingest_events(target.repo_id, [event])
        accepted = int(res.get("acceptedCount", 1))
        duplicate = int(res.get("duplicateCount", 0))
        now_iso = utc_now_iso()
        with self._lock:
            self._shipped += accepted
            self._duplicates += duplicate
            self._last_repo_id = target.repo_id
            self._last_shipped_at = now_iso
            self._last_error = None
        return {
            "ok": True,
            "repoId": target.repo_id,
            "repoSlug": target.repo_slug,
            "repoName": target.repo_name,
            "targetSource": target.source,
            "sourceEventId": event.get("sourceEventId"),
            "harness": event.get("harness"),
            "acceptedCount": accepted,
            "duplicateCount": duplicate,
        }

    def flush(self, timeout: float = 3.0) -> bool:
        """Wake worker and wait up to `timeout` seconds for queued events to drain."""
        with self._lock:
            worker = self._worker
        if worker is None or not worker.is_alive():
            return self._queue.empty()
        self._wake.set()
        return self._flush_done.wait(timeout=max(0.05, timeout))

    def stop(self, timeout: float = 2.0) -> None:
        """Flush pending events cleanly and stop the background thread."""
        self.flush(timeout=min(timeout, 1.5))
        self._stop.set()
        self._wake.set()
        with self._lock:
            worker = self._worker
        if worker is not None and worker.is_alive():
            worker.join(timeout=max(0.1, timeout))

    def _resolve_target(
        self,
        *,
        workspace_hint: str | None,
        repo_id: str | None,
    ) -> ResolvedBridgeTarget:
        manifest: Mapping[str, Any] | None = None
        if workspace_hint and not repo_id:
            ws = find_numberone_workspace(workspace_hint)
            if ws is not None:
                manifest = read_workspace_bridge_manifest(ws)
        return self._client.resolve_target_repo(
            workspace_manifest=manifest,
            explicit_repo_id=repo_id,
        )

    def _drain_batch(self) -> list[_QueuedEvent]:
        batch: list[_QueuedEvent] = []
        while len(batch) < MAX_BATCH_SIZE:
            try:
                batch.append(self._queue.get_nowait())
            except queue.Empty:
                break
        return batch

    def _ship_grouped_batch(self, items: list[_QueuedEvent]) -> None:
        groups: dict[tuple[str | None, str | None], list[dict[str, Any]]] = {}
        for item in items:
            key = (item.repo_id, item.workspace_hint)
            groups.setdefault(key, []).append(item.event)

        for (explicit_repo_id, workspace_hint), events in groups.items():
            try:
                target = self._resolve_target(
                    workspace_hint=workspace_hint,
                    repo_id=explicit_repo_id,
                )
                res = self._client.ingest_events(target.repo_id, events)
                accepted = int(res.get("acceptedCount", len(events)))
                duplicate = int(res.get("duplicateCount", 0))
                with self._lock:
                    self._shipped += accepted
                    self._duplicates += duplicate
                    self._last_repo_id = target.repo_id
                    self._last_shipped_at = utc_now_iso()
                    self._last_error = None
            except BridgeClientError as exc:
                with self._lock:
                    self._errors += 1
                    self._last_error = str(exc)
                logger.debug("numberone-hermes emitter failed to ship batch: %s", exc)
            except Exception as exc:  # pragma: no cover - defensive guard
                with self._lock:
                    self._errors += 1
                    self._last_error = redact_secrets(str(exc))
                logger.debug("numberone-hermes emitter unexpected error: %s", exc)

    def _run_loop(self) -> None:
        while True:
            self._wake.wait(timeout=FLUSH_INTERVAL_SECS)
            self._wake.clear()
            while True:
                with self._lock:
                    batch = self._drain_batch()
                    if not batch:
                        if self._in_flight == 0 and self._queue.empty():
                            self._flush_done.set()
                        break
                    self._in_flight += 1
                try:
                    self._ship_grouped_batch(batch)
                finally:
                    with self._lock:
                        self._in_flight = max(0, self._in_flight - 1)
                        if self._in_flight == 0 and self._queue.empty():
                            self._flush_done.set()
            if self._stop.is_set() and self._queue.empty():
                break
