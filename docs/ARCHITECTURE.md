# Number One — Architecture & Operations Runbook

## 1. Event-Sourced Stream Architecture

Number One stores every workspace occurrence as an immutable, discrete JSON file in `.numberone/stream/events/<00000001>-<ULID>.json`.

```
.numberone/
├── config.json                 # Workspace config, bridge, persistence backends, crew settings
├── stream/
│   ├── head.json               # Current sequence number & chain tip hash
│   ├── events/
│   │   ├── 00000001-<ULID>.json
│   │   └── 00000002-<ULID>.json
│   └── blobs/
│       └── <sha256>            # Content-addressed fallback/overflow store
├── bridge/                     # Mode 0o700 — Real-time harness propagation hub & live feeds
│   ├── bridge.sock             # Mode 0o600 — Owner-only Unix domain socket (NDJSON)
│   ├── endpoint.json           # Mode 0o600 — Live bridge discovery (socket/SSE URL + Bearer token)
│   ├── manifest.json           # Mode 0o600 — SHA-256 sealed Bridge Auto-Provisioning Manifest (v1)
│   ├── remote-sync.json        # Mode 0o600 — Remote Bridge sync cursor & verified sequence parity
│   ├── clients/                # Live connected harness presence records (PID + startTicks bound)
│   ├── context/                # Materialized enrichment bundles for spawned subprocesses & chats
│   ├── lesson-consumer.json    # Continuous lesson consumer watermark & trigger telemetry
│   ├── live-agents.json        # Mode 0o600 — Active agent/subagent lineage feed
│   ├── live-lessons.json       # Mode 0o600 — Atomically synced active Lessons Learned feed
│   ├── live-prompts.json       # Mode 0o600 — Atomically synced prompt input/inference/output traces
│   ├── live-tasks.json         # Mode 0o600 — Active subprocess & subtask stream feed
│   ├── live-updates.json       # Mode 0o600 — Atomically synced Number One release updates feed
│   └── feed.md                 # Mode 0o600 — Concise Markdown feed for file-based harnesses
├── sync/
│   └── ledger.json             # Cross-store mapping (eventId <-> GitHub/Jira refs + fallback fields)
└── projections/
    └── state.json              # Rebuildable deterministic WorkspaceProjection snapshot
```

### Cryptographic Hash Chaining
Every event computes `hash = SHA256(canonicalJson(immutableFields + prevHash))`.
Mutable distributed sync metadata (`storageManifest.remotes`) is intentionally excluded from the immutable event hash so mirroring to GitHub or Jira after local capture never invalidates the local hash chain.

## 2. Distributed Yet Integral Persistence

| Event Category | `.numberone/` Local Stream | Git Stream Ref (`refs/numberone/stream`) | GitHub Issues / Projects v2 Adapter | Jira Scrum Adapter |
|---|---|---|---|---|
| `issue.opened`, `issue.updated`, `issue.resolved`, `issue.reopened` | Canonical event + hash chain | Persisted natively in Git via `git fast-import` (zero working-tree / branch changes) | Issue + Labels + Milestone + Projects v2 item + Threaded Comments / Close / Reopen (strictly capped at 65,536 chars with overflow blobs in `.numberone`) | Epic/Story/Bug/Task + Active Sprint + Officer Component + `numberone.event` Entity Property + Issue Links |
| `lesson.*`, `decision.recorded`, `directive.*`, `crew.*`, `git.*`, `exec.*`, `workspace.*`, `chat.*` | Canonical event + hash chain | Persisted natively in Git (`streams/<workspaceId>/events/...`) & pushed to remote ref | Reserved for `issue.*` by default (`issueSyncMode: 'issues-only'`, preventing Issue tracker pollution; optional `governance` opt-in) | Synced per Jira adapter mapping |
| `fs.*`, raw unified diffs, full stdout/stderr, binary dumps | Canonical event + content-addressed `n1://fallback/<sha256>` blob | Persisted natively in Git (`streams/<workspaceId>/blobs/...`, bounded by `maxBlobBytes`) | Referenced via `n1://fallback/<sha256>` pointers | Referenced via `n1://fallback/<sha256>` pointers in Entity Properties |

## 3. Real-Time Bridge Propagation (Lessons & Number One Updates)

`StreamBridge` (`src/bridge/stream-bridge.ts`) paired with `StreamTailWatcher` (`src/bridge/stream-tailer.ts`), `ReleaseUpdateMonitor` (`src/bridge/release-monitor.ts`), and `NumberOneMcpServer` (`src/harness/mcp-server.ts`) propagates newly produced **Lessons Learned** (`lesson.captured`, `lesson.verified`, `lesson.applied`, `lesson.superseded`) and **Number One Release Updates** (`release.published`, `release.applied`) to every connected harness immediately as soon as they enter `.numberone/stream/`:

1. **MCP Stdio Push (`n1 mcp`, 27 Tools & 13 Resources)**: Supports MCP `resources/subscribe` (`numberone://lessons`, `numberone://lesson-usage`, `numberone://prompts`, `numberone://updates`, `numberone://agents`, `numberone://task-streams`, `numberone://enrichment`, `numberone://brief`, `numberone://bridge-status`, `numberone://bridge-manifest`, `numberone://state`), `logging/setLevel`, `notifications/resources/updated`, and `notifications/message` across independent MCP processes with zero daemon required.
2. **Owner-Only Unix Socket IPC (`bridge.sock`, `0o600`)**: Sub-second NDJSON fan-out with monotonic `sinceSeq` catch-up replay and cursor `ack` frames.
3. **Optional Loopback HTTP + SSE (`GET /events`, `GET /manifest`, `POST /releases/announce`)**: Standard Server-Sent Events with `Last-Event-ID` catch-up and constant-time Bearer-token authenticated CI/release announcement webhook.
4. **Live Disk Feeds (`.numberone/bridge/feed.md`, `live-lessons.json`, `live-prompts.json`, `live-agents.json`, `live-tasks.json`, `live-updates.json`)**: Atomically updated (`0o600`) for file-based and non-MCP harnesses.
5. **Remote `numberone-bridge` Compressed Sync & Update-Proof Auth (`n1 bridge login|push|verify-flow|deduplicate`)**: Uses persistent host credentials (`~/.numberone/credentials.json`, mode `0o600`), compressed HTTP/SSE transport (`gzip`/`br`/`deflate`), adaptive byte-budget batching up to `32 MiB` decompressed payloads, tenant-wide deduplication, and live subprocess/subtask forwarding.
6. **Continuous Lesson Consumption & Core Invariants (`n1 lesson watch|used|report`)**: Aggregates workspace, global, core (`n1-core-test-suites-required-before-release`), and remote Bridge lessons continuously and records triggered/applied usage telemetry.
7. **Continuous Release Monitoring**: Polls npm registry, GitHub Releases, or custom/air-gapped `release-manifest.json` feeds with ETag caching, SSRF validation, and idempotent `release.published` recording so connected harnesses receive new Number One versions immediately upon release.

## 4. Authoritative Precedence Ladder

1. **`L1_SOR_INVARIANT`**: Verified historical lessons learned and recorded dead-ends.
2. **`L2_NUMBER_ONE_DIRECTIVE`**: Explicit rulings and directives issued by Number One.
3. **`L3_OFFICER_GATE`**: Mandatory gates enforced by Engineering, Security, or Bridge Officers.
4. **`L4_SESSION_CONTEXT`**: Ephemeral chat or harness assumptions (lowest precedence; superseded on conflict).

## 5. Bridge Crew Officers & Main KPIs

| Officer | Mandate | Main KPI |
|---|---|---|
| **Engineering Officer** | Complete infrastructure, runtime pinning, env/secrets, IAM/accesses, health probes & runbooks for target runtime | `runtime_readiness_score` (0–100) |
| **Security Officer** | Vulnerability-free Architecture, Infrastructure, Code/Quality, and Dependencies/Supply Chain | `security_posture_score` (0–100) |
| **Bridge Officer** | Relentless Continuous Delivery across code, tests, infra, pipelines, controls, and DORA metrics | `continuous_delivery_score` (0–100) |

## 6. Operations & Recovery Runbook

- **Run health & integrity diagnostics**: `n1 doctor`
- **Start live watcher**: `n1 watch` (background daemon) or `n1 watch --foreground`
- **Start real-time Bridge (lessons + Number One release updates)**: `n1 bridge start [--foreground] [--http-port 47101]`
- **Sign in once to remote `numberone-bridge` (survives all updates)**: `n1 bridge login --bridge-url <url>` (`n1 bridge whoami`, `n1 bridge logout`)
- **Push, verify, and deduplicate remote Bridge streams**: `n1 bridge push`, `n1 bridge verify-flow --live-probe`, `n1 bridge deduplicate`
- **Consume lessons continuously & report triggered usage**: `n1 lesson watch`, `n1 lesson used --id <ID>`, `n1 lesson report`
- **Enrich spawned subprocesses & stream subtasks live to Bridge**: `n1 spawn --push-bridge -- <cmd>`, `eval "$(n1 hook env --intercept)"`
- **Subscribe a harness/terminal to live lessons & updates**: `n1 bridge subscribe [--topics lessons,updates] [--since-seq 0]`
- **Check, announce, or safely apply Number One updates**: `n1 bridge check-updates`, `n1 bridge announce-update --version <semver>`, `n1 bridge apply-update [--dry-run]`
- **Inspect connected harnesses & Bridge status**: `n1 bridge status`
- **Catch offline manual changes & renames**: `n1 reconcile`
- **Verify local hash chain, blobs & remote mirrors**: `n1 verify`
- **Rebuild corrupted projection**: Delete `.numberone/projections/state.json` and run `n1 replay`
- **Audit or revert evolved officer practices**: `n1 evolve audit <officer>` or `n1 evolve revert <officer> <practiceId> --reason "..."`
- **Roll back a published release**: `./scripts/rollback.sh --good-version <semver> --bad-version <semver> [--dry-run]`
