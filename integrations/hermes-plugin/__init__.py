"""Number One System of Record & Bridge plugin for Hermes Agent.

Compatible with Hermes Agent v1.0.8+ (and v1.1.0+) via `register(ctx)`.
Zero external pip dependencies; zero network I/O during `register(ctx)` (<5ms load time).
"""

from __future__ import annotations

import logging
from pathlib import Path
from typing import Any

from .commands import handle_cli_command, handle_slash_command, setup_cli_parser
from .hooks import HermesNumberOneRuntime, MAX_PROMPT_SECTION_CHARS
from .tools import build_tool_specs

logger = logging.getLogger("hermes_plugins.numberone")

_SESSION_ENV_VARS: tuple[str, ...] = (
    "N1_HARNESS",
    "N1_AGENT_NAME",
    "N1_AGENT_ID",
    "N1_SESSION_ID",
    "N1_BRIDGE_URL",
    "N1_WORKSPACE",
)


def register(ctx: Any) -> HermesNumberOneRuntime:
    """Register Number One tools, lifecycle hooks, prompt section, env, commands, and skill."""
    runtime = HermesNumberOneRuntime(ctx)

    # 1. Register tools in toolset "numberone"
    for spec in build_tool_specs(runtime):
        ctx.register_tool(
            name=spec["name"],
            toolset=spec["toolset"],
            schema=spec["schema"],
            handler=spec["handler"],
            description=spec["description"],
            emoji=spec.get("emoji", ""),
        )

    # 2. Register fail-open lifecycle hooks
    hook_bindings = (
        ("on_session_open", runtime.on_session_open),
        ("on_session_start", runtime.on_session_start),
        ("pre_llm_call", runtime.pre_llm_call),
        ("post_llm_call", runtime.post_llm_call),
        ("post_tool_call", runtime.post_tool_call),
        ("subagent_start", runtime.subagent_start),
        ("subagent_stop", runtime.subagent_stop),
        ("post_compaction", runtime.post_compaction),
        ("on_session_end", runtime.on_session_end),
        ("on_session_finalize", runtime.on_session_finalize),
    )
    for hook_name, callback in hook_bindings:
        ctx.register_hook(hook_name, callback)

    # 3. Register cache-safe session system prompt section (optional on older hosts)
    reg_prompt = getattr(ctx, "register_system_prompt_section", None)
    if callable(reg_prompt):
        try:
            reg_prompt(
                "numberone.context",
                runtime.render_system_prompt_section,
                position="after_memory",
                max_chars=MAX_PROMPT_SECTION_CHARS,
            )
        except Exception as exc:
            logger.debug("numberone system prompt section registration skipped: %s", exc)

    # 4. Register session subprocess environment variables (`N1_HARNESS=hermes`, etc.)
    reg_env = getattr(ctx, "register_session_env", None)
    if callable(reg_env):
        try:
            reg_env(_SESSION_ENV_VARS, runtime.resolve_session_env)
        except Exception as exc:
            logger.debug("numberone session env registration skipped: %s", exc)

    # 5. Register slash command (`/numberone`)
    reg_cmd = getattr(ctx, "register_command", None)
    if callable(reg_cmd):
        reg_cmd(
            "numberone",
            lambda raw_args="", **kw: handle_slash_command(runtime, raw_args, **kw),
            description="Inspect Number One SoR & Bridge connectivity as Hermes",
            args_hint="[status|whoami|brief|repos|flush|test]",
        )

    # 6. Register CLI subcommand (`hermes numberone ...`)
    reg_cli = getattr(ctx, "register_cli_command", None)
    if callable(reg_cli):
        reg_cli(
            "numberone",
            "Number One System of Record & Bridge commands (harness: hermes)",
            setup_cli_parser,
            lambda args: handle_cli_command(runtime, args),
            description="Interact with Number One and Number One Bridge identifying as Hermes.",
        )

    # 7. Register bundled skill (`numberone:numberone`)
    reg_skill = getattr(ctx, "register_skill", None)
    skill_path = Path(__file__).resolve().parent / "skills" / "numberone" / "SKILL.md"
    if callable(reg_skill) and skill_path.is_file():
        try:
            reg_skill(
                "numberone",
                skill_path,
                description="Use Number One System of Record, Bridge Crew governance, and Bridge telemetry as Hermes.",
            )
        except Exception as exc:
            logger.debug("numberone skill registration skipped: %s", exc)

    # 8. Flush and close background emitter cleanly on unload
    on_unload = getattr(ctx, "on_unload", None)
    if callable(on_unload):
        on_unload(runtime.shutdown)

    return runtime
