# Subprocess Enrichment, Agents, Task Streams & Transparent Bridge Propagation

Whenever an AI harness, CLI workflow, build script, or parent agent spawns **any subprocess** (or starts a fresh **chat / subagent**), Number One (`n1`) can automatically:

1. **Enrich the starting subprocess or chat with Number One System of Record (SoR) data** — injecting canonical `N1_*` environment variables, writing atomic `0o600` JSON & Markdown context bundles under `.numberone/bridge/context/`, and returning a compact `promptPreamble` containing active directives, relevant lessons learned, known dead ends, active decisions, and active sibling agents/task streams.
2. **Track every Agent / Subagent and correlated Task Stream** — preserving multi-hop parent-child lineage (`parentAgentId`, `rootAgentId`, `parentTaskStreamId`, `rootTaskStreamId`, `depth`) deterministically in `.numberone/stream/events/` and `WorkspaceProjection` (`PROJECTION_VERSION = 6`).
3. **Produce seamlessly and transparently to Bridge** — updating local `StreamBridge` real-time feeds (`live-agents.json`, `live-tasks.json`, `feed.md`), Unix domain sockets, HTTP routes (`GET /agents`, `GET /tasks`, `GET /enrichment`), MCP push notifications/resources, and (when configured) incremental `O(delta)` remote `numberone-bridge` ingestion with 100% core event-type compatibility and intact SHA-256 hash chaining.

---

## Four Integration Modes

Pick whichever integration mode matches your AI harness or automation — or combine them:

### Mode 1: Zero-Code Transparent Node.js Subprocess Interception (`--import` Preload)

Works with **any Node.js-based AI harness, agent runner, or script** without changing a single line of harness code:

```bash
# Export Number One enrichment + Node.js preload interceptor in the current shell:
eval "$(n1 hook env --intercept)"

# Launch your harness normally — every child_process spawn/exec/execFile/fork/spawnSync/execSync/execFileSync
# (including multi-hop grandchildren!) is transparently enriched and streamed to Bridge:
claude
# or: codex / node my-agent-harness.mjs / npm test
```

Or attach the preload directly via `NODE_OPTIONS`:

```bash
NODE_OPTIONS="--import=@shadow-software-platform/numberone/preload" \
N1_HARNESS="my-harness" \
node my-agent-harness.mjs
```

Or install programmatically inside any Node.js process:

```ts
import { installSubprocessInterceptor } from '@shadow-software-platform/numberone';

const interceptor = installSubprocessInterceptor({
  harness: 'my-orchestrator',
  propagateInterception: true, // automatically chains preload to grandchildren
  maxDepth: 8,
  pushToBridge: true // best-effort incremental push to remote Bridge when configured
});

// ...any child_process calls here are automatically enriched & streamed...

interceptor.uninstall();
```

**Safety guarantees of the interceptor:**
- **Zero stdio interference**: attaches passive `close` / `error` lifecycle listeners only; never consumes `child.stdout` or `child.stderr` pipes.
- **Re-entrancy & recursion guards**: internal Number One spawns (`N1_INTERNAL_SPAWN=1` or `withSubprocessInterceptorBypass(...)`) are skipped, and recursive nesting is bounded by `N1_SUBPROCESS_MAX_DEPTH` (default `8`).
- **Instant kill switch**: set `N1_SUBPROCESS_INTERCEPT=0` in the process or child `env` to bypass interception completely.

---

### Mode 2: Declarative Harness Lifecycle Hooks (`n1 hook`)

For harnesses with native lifecycle hooks (such as **Claude Code** `SessionStart`, `SubagentStart`, `SubagentStop`, `TaskCompleted`, or custom shell/IDE harnesses):

```bash
# Install non-destructive Claude Code lifecycle hooks into .claude/settings.json:
n1 hook install --harness claude-code

# Or install shims + Claude hooks together:
n1 shims --with-hooks
```

When Claude Code (or any harness) invokes a hook:
- `SessionStart` / `chat-start` and `SubagentStart` / `subprocess-start` register the Agent & Task Stream, materialize `.numberone/bridge/context/<taskStreamId>.{json,md}`, and emit Claude-compatible JSON (`hookSpecificOutput.additionalContext`) containing Number One's authoritative brief, directives, lessons, and active sibling tasks.
- `SubagentStop` / `subprocess-end` / `task-completed` / `session-end` complete the Agent & Task Stream and transparently trigger local Bridge feed sync + optional remote Bridge auto-push.

Manual hook dispatch (reads optional JSON payload from stdin):

```bash
echo '{"agent_id":"reviewer-1","agent_type":"code-reviewer","prompt":"Audit auth middleware"}' \
  | n1 hook dispatch --harness claude-code --event subagent-start --json
```

---

### Mode 3: Explicit Enriched Subprocess & Command Spawning (`n1 spawn` / `n1 exec`)

Spawn any process with full Number One enrichment, live output streaming into the Task Stream, structured inline progress markers, and Bridge propagation:

```bash
# Explicit enriched spawn with agent metadata & live task stream:
n1 spawn \
  --agent db-migrator \
  --role migration-specialist \
  --kind subagent \
  --task "Validate database migrations" \
  --intent "database shutdown migration" \
  --intercept \
  --push-bridge \
  -- node scripts/migrate.mjs

# Upgraded `n1 exec` also automatically enriches the child with N1_* + context bundle
# and correlates crash -> edit -> fix cycles into verified Lessons Learned:
n1 exec -- npm test
```

**Structured Inline Progress Markers (`::n1-task::`)**:
Any spawned subprocess can emit single-line JSON markers on stdout/stderr to report structured progress directly into its Task Stream and Bridge:

```text
::n1-task::{"phase":"progress","progressPct":50,"summary":"Schema checks passed"}
::n1-task::{"phase":"artifact","summary":"Generated migration report","paths":["reports/migration.md"]}
```

**Inspect enrichment, agents, and task streams from CLI:**

```bash
# Inspect or materialize the enrichment pack for a starting chat or worker:
n1 enrich --intent "refactor auth token validator" --paths src/auth.ts --write

# List tracked agents/subagents with parent-child lineage:
n1 agents --status all --json

# List correlated subprocess & subagent task streams:
n1 tasks --status active --json
```

---

### Mode 4: MCP Tools & Real-Time Subscribable Resources (`n1 mcp`)

When connected over MCP (`n1 mcp`), any AI client can enrich chats, register subagents, emit task-stream progress, and subscribe to live updates:

- **Tools**:
  - `get_enrichment_context` — compiles & optionally materializes a `SubprocessEnrichmentPack` (`promptPreamble`, directives, lessons, dead ends, active agents/tasks, Bridge endpoints).
  - `register_agent` — registers a starting chat, subagent, or worker and opens its correlated Task Stream (enforcing L4 unprivileged trust boundaries).
  - `emit_task_stream_event` — appends progress, milestone, handoff, completion, or failure events to a Task Stream.
  - `list_agents_and_tasks` — queries active/completed agents and task streams with lineage filters.
  - `poll_bridge_updates` — supports topics `lessons`, `updates`, `directives`, `agents`, `tasks`, `stream`.
- **Subscribable Resources**:
  - `numberone://agents`
  - `numberone://task-streams`
  - `numberone://enrichment`

---

## What Starting Subprocesses & Chats Receive

Every enriched subprocess receives:

1. **Atomic `0o600` Context Bundles** (symlink-confined under `.numberone/bridge/context/` and automatically secret-redacted before persisting):
   - `.numberone/bridge/context/<taskStreamId>.json` (full `SubprocessEnrichmentPack`, schema `numberone-subprocess-enrichment/v1`)
   - `.numberone/bridge/context/<taskStreamId>.md` (`promptPreamble` + full `authoritativeBrief`)
   - `.numberone/bridge/context/latest.json` and `.numberone/bridge/context/latest.md`
2. **Canonical `N1_*` Environment Variables**:

| Variable | Purpose |
|---|---|
| `N1_ENRICHED` | Set to `1` when Number One enrichment is active |
| `N1_WORKSPACE`, `N1_WORKSPACE_ID` | Attached Number One workspace root and ULID |
| `N1_TENANT`, `N1_PRIMARY_CATEGORY` | Resolved Bridge Tenant slug and primary Category (Group) |
| `N1_AGENT_ID`, `N1_AGENT_NAME`, `N1_AGENT_ROLE`, `N1_AGENT_KIND` | Current agent/subagent/subprocess identity |
| `N1_PARENT_AGENT_ID`, `N1_ROOT_AGENT_ID` | Multi-hop parent & root agent lineage |
| `N1_TASK_STREAM_ID`, `N1_PARENT_TASK_STREAM_ID`, `N1_ROOT_TASK_STREAM_ID` | Correlated Task Stream lineage |
| `N1_SESSION_ID`, `N1_HARNESS` | Session identifier and originating harness name |
| `N1_CONTEXT_FILE`, `N1_BRIEF_FILE` | Absolute paths to the materialized `.json` and `.md` context bundles |
| `N1_ENRICHMENT_DIGEST`, `N1_STREAM_HEAD_SEQ` | Canonical SHA-256 digest & stream head sequence at spawn time |
| `N1_BRIDGE_MANIFEST`, `N1_BRIDGE_SOCKET`, `N1_BRIDGE_HTTP_URL`, `N1_BRIDGE_URL` | Local & remote Bridge discovery endpoints |
| `N1_SUBPROCESS_INTERCEPT`, `N1_SUBPROCESS_DEPTH`, `N1_SUBPROCESS_MAX_DEPTH`, `N1_INTERNAL_SPAWN` | Transparent Node.js interceptor propagation & safety bounds |
| `N1_AUTO_BRIDGE_PUSH` | Set to `1` to enable automatic incremental remote Bridge pushes |

---

## Seamless & Transparent Bridge Production

### Local `StreamBridge` (`n1 bridge start`)
- **Topics**: `lessons`, `updates`, `directives`, `agents`, `tasks`, `stream`.
- **Live Feed Files** (atomically updated in `.numberone/bridge/`):
  - `live-agents.json` — active & recent agents with lineage
  - `live-tasks.json` — active & recent task streams with enrichment metadata and progress entries
  - `feed.md` — combined human/AI-readable feed including Active Agents & Task Streams
- **HTTP Endpoints** (loopback-only):
  - `GET /agents` — live agent registry (supports `?status=active` or any agent status)
  - `GET /tasks` — live task stream registry (supports `?status=active&agentId=...`)
  - `GET /enrichment` — fresh enrichment snapshot (supports `?intent=...&paths=a,b`)
  - `GET /events` (SSE) & Unix domain socket NDJSON push carry `envelope.agent`, `envelope.agentAction`, `envelope.taskStream`, and `envelope.taskAction`.

### Remote `numberone-bridge` Compatibility & `O(delta)` Auto-Push
- **100% Core Event Compatibility**: Agent and Task Stream lifecycle updates are encoded inside canonical core event types (`exec.started`, `exec.completed`, `exec.failed`, `exec.crashed`, `harness.switched`, `chat.turn`) with structured `payload.agent`, `payload.taskStream`, and `payload.enrichment` fields and `correlationId = taskStreamId`. Remote `Shadow-Software-Platform/numberone-bridge` servers ingest 100% of events with `chainIntegrity: "verified"` and zero skipped event types.
- **Incremental `O(delta)` Push**: Once a workspace has synced to a remote Bridge, `.numberone/bridge/remote-sync.json` caches the remote `repoId` and `lastPushedSeq` so subsequent subprocess completions push **only newly appended events** in a single batch (`pushIncrementalToRemoteBridge`), falling back automatically to full Tenant/Group/Repo auto-provisioning if needed.
- **Enable Transparent Auto-Push**:
  - Per command: `n1 spawn --push-bridge -- ...` or `n1 hook env --intercept --push-bridge`
  - Via environment: `N1_BRIDGE_URL=http://127.0.0.1:8080 N1_BRIDGE_TOKEN=... N1_AUTO_BRIDGE_PUSH=1`
  - Via workspace config: set `bridge.autoPushRemote: true` and `bridge.remoteUrl` in `.numberone/config.json`.
