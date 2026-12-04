# Tenant, Categories & NumberOne Bridge Auto-Provisioning Contract

When you initialize Number One (`n1 attach` or `n1 init`), Number One automatically configures a **Tenant**, **Categories** (mapping 1:1 to **NumberOne Bridge Groups**), and **Stream Registration Metadata**, and writes an atomically sealed, SHA-256 digest-verified bootstrap manifest at:

```text
.numberone/bridge/manifest.json
```

When **NumberOne Bridge** (`@shadow-software-platform/numberone-bridge`) connects to or discovers the workspace, it can read `.numberone/bridge/manifest.json` (or `GET /manifest` on the local Bridge HTTP server, or `numberone://bridge-manifest` over MCP, or the genesis `workspace.attached` stream event) and seamlessly **auto-create the Tenant, Groups, and Repo Stream** with **zero manual tenant configuration**.

---

## Quick Start

### 1. One-Liner Initialization with Tenant & Categories

```bash
n1 init . \
  --tenant acme-corp \
  --tenant-name "Acme Corp" \
  --owner user:raul \
  --category "core-platform:Core Platform:Shared runtime and APIs" \
  --category "security-governance:Security & Governance:DevSecOps controls" \
  --primary-category core-platform \
  --bridge-url http://127.0.0.1:8080 \
  --save-profile --default-tenant
```

Or using comma-separated slugs:

```bash
n1 attach . --tenant acme-corp --categories core-platform,security-governance
```

### 2. Create Once, Reuse Across Every Repository (`~/.numberone/profile.json`)

```bash
# Configure your default Tenant & Categories once per developer machine / org:
n1 tenant create acme-corp \
  --name "Acme Corp" \
  --owner user:raul \
  --categories core-platform,security-governance,frontend \
  --default-category core-platform \
  --bridge-url http://127.0.0.1:8080 \
  --default

# Every newly initialized repository now inherits the Tenant & Categories automatically:
cd ~/repos/payments-api && n1 init .
cd ~/repos/policy-guard && n1 init . --category security-governance
```

### 3. CI / Container / Scripted Initialization via Environment Variables

```bash
export N1_TENANT=acme-corp
export N1_TENANT_NAME="Acme Corp"
export N1_CATEGORIES="core-platform,security-governance"
export N1_PRIMARY_CATEGORY=core-platform
export N1_OWNER=user:ci-bot
export N1_BRIDGE_URL=http://127.0.0.1:8080

n1 attach .
```

### 4. Interactive Wizard (Opt-In)

```bash
n1 init . --interactive
# or: n1 attach . -i
```

---

## Resolution Precedence

During `n1 attach` / `n1 init`, Tenant and Category topology is resolved deterministically in strict order:

1. **Explicit CLI flags / programmatic `AttachOptions`** (`--tenant`, `--categories`, `--category`, `--primary-category`, `--owner`, `--bridge-url`)
2. **Existing workspace `.numberone/config.json`** (preserves established topology on re-attach unless explicitly overridden)
3. **Environment variables** (`N1_TENANT`, `N1_TENANT_NAME`, `N1_TENANT_DESCRIPTION`, `N1_CATEGORIES`, `N1_PRIMARY_CATEGORY`, `N1_OWNER`, `N1_BRIDGE_URL`)
4. **User-level profile** (`~/.numberone/profile.json`, overridable via `N1_PROFILE_DIR` or `--profile-dir`)
5. **Credential-free Git `origin` organization inference** (e.g. `https://github.com/Acme-Org/service` -> tenant `acme-org`)
6. **Zero-config fallback** (`tenant: "default"`, `category: "general"`) — ensuring every initialized Number One workspace always emits a valid Bridge bootstrap manifest

---

## CLI Reference

### Initialization
- `n1 attach [path]` / `n1 init [path]`
  - `--tenant <slug>` — Tenant slug or name (auto-slugified to Bridge `SlugSchema`)
  - `--tenant-name <name>` — Human-readable Tenant display name
  - `--tenant-desc <text>` — Tenant description
  - `--categories <a,b,...>` / `--category <spec>` (repeatable; supports `slug`, `Name`, `slug:Name`, or `slug:Name:Description`)
  - `--primary-category <slug>` — Primary category (the NumberOne Bridge Group that owns this repo stream)
  - `--owner <principalId>` — Owner principal ID (e.g. `user:raul`, `service:ci`)
  - `--repo-slug <slug>` / `--repo-desc <text>` / `--stream-tags <t1,t2>`
  - `--bridge-url <url>` — Optional target NumberOne Bridge control-plane URL
  - `--save-profile` / `--default-tenant` / `--profile-dir <path>`
  - `--interactive` / `-i` — Launch interactive setup wizard

### Tenant & Category Management
- `n1 tenant show [--json]` — Inspect active workspace Tenant, Categories, Stream, and manifest verification status
- `n1 tenant set [--tenant ...] [--categories ...] [--primary-category ...] [--replace-categories] [--save-profile]` — Update workspace topology, regenerate manifest, and append an immutable `workspace.attached` (`topology.updated`) stream event
- `n1 tenant create <slug> [--name ...] [--desc ...] [--owner ...] [--categories ...] [--default-category ...] [--bridge-url ...] [--default]` — Create/update reusable Tenant & Categories in `~/.numberone/profile.json`
- `n1 tenant list [--json]` — List saved profile Tenants and active workspace Tenant
- `n1 tenant use <slug> [--category <cat>] [--default]` — Bind the workspace (or global profile default) to a saved Tenant
- `n1 tenant manifest [--out <file>]` — Print or export `.numberone/bridge/manifest.json`
- `n1 category list [--tenant <slug>] [--json]` — List Categories for the workspace (or profile Tenant)
- `n1 category add <spec> [--name ...] [--desc ...] [--owner ...] [--tags ...] [--primary] [--save-profile]`
- `n1 category remove <slug> [--save-profile]`
- `n1 category set-primary <slug>`

---

## Bridge Auto-Provisioning Manifest Contract (`numberone-bridge-bootstrap/v1`)

File location: `.numberone/bridge/manifest.json` (`0o600`, atomic temp-file + `fsync` + `rename`, symlink-confined).
Also served at `GET /manifest` by the local `StreamBridge` HTTP server and at `numberone://bridge-manifest` (and `get_bridge_manifest`) by `NumberOneMcpServer`.

```json
{
  "schemaVersion": 1,
  "contract": "numberone-bridge-bootstrap/v1",
  "generatedAt": "2026-12-01T19:00:00.000Z",
  "manifestDigest": "<64-char canonical SHA-256 hex digest>",
  "workspace": {
    "workspaceId": "01J...",
    "workspaceName": "payments-api",
    "workspaceRoot": "/path/to/payments-api",
    "eventsDir": ".numberone/stream/events",
    "headPath": ".numberone/stream/head.json",
    "configPath": ".numberone/config.json"
  },
  "tenant": {
    "slug": "acme-corp",
    "name": "Acme Corp",
    "description": "Enterprise payment systems",
    "ownerId": "user:raul"
  },
  "categories": [
    {
      "slug": "core-platform",
      "name": "Core Platform",
      "description": "Shared runtime and APIs",
      "ownerId": "user:raul",
      "tags": ["core-platform"]
    }
  ],
  "stream": {
    "slug": "payments-api",
    "name": "payments-api",
    "description": "",
    "ownerId": "user:raul",
    "workspaceId": "01J...",
    "primaryCategory": "core-platform",
    "categories": ["core-platform"],
    "defaultBranch": "main",
    "remoteUrl": "https://github.com/acme-corp/payments-api",
    "tags": ["core-platform", "tenant:acme-corp"]
  },
  "bridgeBootstrap": {
    "autoCreateTenant": true,
    "autoCreateGroups": true,
    "autoRegisterRepo": true,
    "bridgeUrl": "http://127.0.0.1:8080",
    "tenant": {
      "slug": "acme-corp",
      "name": "Acme Corp",
      "description": "Enterprise payment systems",
      "ownerId": "user:raul"
    },
    "groups": [
      {
        "slug": "core-platform",
        "name": "Core Platform",
        "description": "Shared runtime and APIs",
        "ownerId": "user:raul"
      }
    ],
    "repo": {
      "groupSlug": "core-platform",
      "slug": "payments-api",
      "name": "payments-api",
      "description": "",
      "ownerId": "user:raul",
      "workspaceId": "01J...",
      "defaultBranch": "main",
      "remoteUrl": "https://github.com/acme-corp/payments-api",
      "tags": ["core-platform", "tenant:acme-corp"]
    }
  }
}
```

### 1-to-1 Consumer Handshake for `Shadow-Software-Platform/numberone-bridge`

Every field in `bridgeBootstrap` is validated against NumberOne Bridge's exact Zod schemas (`SlugSchema`, `PrincipalIdSchema`, `CreateTenantInputSchema`, `CreateGroupInputSchema`, `RegisterRepoInputSchema`):

1. **Verify integrity**: Recompute canonical SHA-256 over the manifest body (omitting `manifestDigest` and `generatedAt`) and confirm it matches `manifestDigest`.
2. **Ensure Tenant**: Look up tenant by `bridgeBootstrap.tenant.slug`; if absent and `autoCreateTenant === true`, submit `bridgeBootstrap.tenant` to `POST /api/v1/tenants` (or `engine.createTenant`).
3. **Ensure Groups (Categories)**: For each entry in `bridgeBootstrap.groups`, look up group by `slug` within the tenant; if absent and `autoCreateGroups === true`, submit to `POST /api/v1/tenants/:tenantId/groups` (or `engine.createGroup`).
4. **Ensure Repo Stream**: Look up repo by `workspaceId` (or `slug` under the group matching `bridgeBootstrap.repo.groupSlug`); if absent and `autoRegisterRepo === true`, submit `bridgeBootstrap.repo` (excluding `groupSlug`) to `POST /api/v1/groups/:groupId/repos` (or `engine.registerRepo`).
5. **Consume Stream**: Point `NumberOneWorkspaceConnector` at `workspace.eventsDir` (`.numberone/stream/events`). All lifecycle & topology events use canonical `workspace.attached` events inside NumberOne Bridge's `NUMBERONE_EVENT_TYPES` enum with intact SHA-256 hash chaining.

---

## One-Time Bridge Sign-In (`n1 bridge login` — Survives All `n1` Updates!)

Sign in **once per machine** so `n1 bridge push`, `n1 bridge verify-flow`, `n1 lesson consume`, `n1 spawn --push-bridge`, and `n1-bridge connect` authenticate automatically with **zero manual `--token` flags** across every `n1` upgrade:

```bash
# 1. Interactive browser approval (approves using your Bridge Google OAuth, 1-Click Device Key, or Local Auth session):
n1 bridge login --bridge-url http://192.168.1.50:8080 --allow-private-hosts

# Or headless sign-in using a Portable Device Security Key file (.n1b-device-key.json):
n1 bridge login --bridge-url http://192.168.1.50:8080 --allow-private-hosts --key-file ~/my-device.n1b-device-key.json

# Inspect saved Bridge login or sign out (and revoke CLI token on Bridge):
n1 bridge whoami
n1 bridge logout
```

Credentials are stored atomically in **`~/.numberone/credentials.json`** (mode `0600`, symlink-protected, outside any repository and outside the npm install directory). Host-scoped `--allow-private-hosts` is remembered strictly for the exact normalized Bridge URL you signed into.

---

## Multi-Project Push & Flow Verification (`n1 bridge push` / `n1 bridge verify-flow`)

Once signed in via `n1 bridge login`, you can verify that **every initialized Number One project** across your local directories auto-provisions its Tenant, Categories (Bridge Groups), and Repo Stream and flows cleanly into your LAN or remote `numberone-bridge` server **without passing `--token` or `--bridge-url`**:

```bash
# Push and verify ALL projects under ~/projects using saved ~/.numberone/credentials.json:
n1 bridge verify-flow --projects-dir ~/projects --live-probe

# Or pass explicit flags / env vars when scripting in CI:
n1 bridge push \
  --bridge-url http://192.168.1.50:8080 \
  --token "$N1_BRIDGE_TOKEN" \
  --project ~/projects/numberone \
  --project ~/projects/vectorux-framework \
  --allow-private-hosts

# Read-only verification (no local events pushed; checks health, aggregations & SSE snapshot):
n1 bridge verify-flow --projects-dir ~/projects --no-push --json
```

What `n1 bridge verify-flow` checks for every discovered `.numberone/` project:
- Remote Bridge `/api/v1/health` and `/api/v1/me` authentication (automatically respects non-admin token ownership rules).
- Idempotent auto-provisioning of the Tenant, all Categories (Bridge Groups), and the Repo Stream directly from `.numberone/bridge/manifest.json`.
- Batched hash-chained stream ingestion (`POST /api/v1/repos/:repoId/streams/events`), with graceful compatibility reporting if an older Bridge does not yet recognize newer v1.1/v1.2 event types (`whitepaper.*`, `release.*`).
- Remote SHA-256 chain integrity (`chainIntegrity: "verified"`), visibility in `GET /api/v1/aggregations?groupBy=tenant`, and presence in the live `GET /api/v1/sse` `snapshot` frame.
- With `--live-probe`: emits a live `sync.pushed` probe event per project and asserts real-time `event: stream.growth` SSE delivery over the wire.

### Deduplicating Existing Bridge Entities (`n1 bridge deduplicate`)

Number One prevents duplicate Tenants, Categories (Bridge Groups), Streams (Repos), and echoed Lessons via canonical slug/name matching, cross-tenant `workspaceId`/`remoteUrl` adoption, per-workspace push serialization, and `globalSeq` + `eventId` lesson deduplication. If a remote Bridge already contains pre-existing duplicates, inspect or consolidate them atomically with:

```bash
# Preview consolidation plan without mutating the remote Bridge:
n1 bridge deduplicate \
  --bridge-url http://192.168.1.50:8080 \
  --token "$N1_BRIDGE_TOKEN" \
  --allow-private-hosts \
  --dry-run

# Apply atomic merges for duplicate tenants, streams, and categories:
n1 bridge deduplicate \
  --bridge-url http://192.168.1.50:8080 \
  --token "$N1_BRIDGE_TOKEN" \
  --allow-private-hosts \
  --json
```

### Transparent Subprocess, Agent & Task Stream Auto-Push

Once a workspace is linked to a remote `numberone-bridge` URL (`bridge.remoteUrl` or `N1_BRIDGE_URL`) with `bridge.autoPushRemote: true` or `N1_AUTO_BRIDGE_PUSH=1` (or `n1 spawn --push-bridge` / `n1 hook env --intercept --push-bridge`), Number One transparently pushes newly produced Agent and Task Stream events incrementally (`O(delta)` via `.numberone/bridge/remote-sync.json`) using 100% core `NUMBERONE_EVENT_TYPES` with intact SHA-256 hash chaining. See **[Subprocess Enrichment, Agents & Task Streams](./SUBPROCESS_AND_TASK_STREAMS.md)** for full details.
