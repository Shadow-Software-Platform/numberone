# Number One Plugin for Hermes Agent

Zero-dependency Python plugin connecting **Hermes Agent** (`v1.0.8+` and `v1.1.0+`) to **Number One** (System of Record & Bridge Crew) and **Number One Bridge**, identifying all sessions, subagents, prompt traces, tool telemetry, and recorded lessons as `harness: "hermes"`.

## Quick Install

### Option A: Via Number One CLI (Recommended)
```bash
n1 hermes install-plugin --bridge-url https://your-bridge.example.com --enable
```

### Option B: Manual Directory Install
1. Copy this directory to `~/.hermes/plugins/numberone/`.
2. Enable it in Hermes:
   ```bash
   hermes plugins enable numberone
   ```
3. Configure Bridge access (uses `~/.numberone/credentials.json` from `n1 bridge login`, `N1_BRIDGE_URL` + `N1_BRIDGE_TOKEN`, or `~/.hermes/config.yaml`):
   ```yaml
   plugins:
     enabled:
       - numberone
     entries:
       numberone:
         settings:
           bridge_url: "https://your-bridge.example.com"
           harness_name: "hermes"
           agent_name: "Hermes"
           tenant_slug: "shadow-software-platform"
           group_slug: "agents"
           repo_slug: "hermes-agent"
           auto_stream: true
           local_write_mode: false
   ```

## Provided Capabilities
- **Tools (`toolset: numberone`):** `numberone_brief`, `numberone_consult`, `numberone_arbitrate`, `numberone_record`, `numberone_crew`, `numberone_bridge`.
- **Lifecycle Hooks:** `on_session_open`, `on_session_start`, `pre_llm_call`, `post_llm_call`, `post_tool_call`, `subagent_start`, `subagent_stop`, `post_compaction`, `on_session_end`, `on_session_finalize`.
- **Session Context & Env:** Cache-safe `numberone.context` system prompt section + `N1_HARNESS=hermes`, `N1_AGENT_NAME=Hermes`, `N1_AGENT_ID`, `N1_SESSION_ID`, `N1_BRIDGE_URL`, `N1_WORKSPACE` exported into Hermes subprocesses.
- **Commands & Skill:** `/numberone [status|whoami|brief|repos|flush|test]`, `hermes numberone <subcommand>`, and `numberone:numberone` skill.

## Verification
```bash
python -m unittest discover -s tests -v
```
